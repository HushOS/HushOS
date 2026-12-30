import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { drizzle } from 'drizzle-orm/node-postgres';
import { readMigrationFiles } from 'drizzle-orm/migrator';
import { migrate } from 'drizzle-orm/pg-core';
import { Client } from 'pg';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { affiliatesStats, type Executor } from './growth';

/*
 * The affiliates and earnings of before anyone could have others below them, taken through the
 * migration on a database of its own, as add-links-pin.migration.test.ts has it.
 */
const TREE = 'affiliate_tree';
const migrationsFolder = fileURLToPath(new URL('../drizzle', import.meta.url));
const scratchUrl = new URL(process.env.DATABASE_URL!);
const scratchName = `${scratchUrl.pathname.slice(1)}_tree`;
scratchUrl.pathname = `/${scratchName}`;
const scratch = drizzle(scratchUrl.toString());
const client = new Client({ connectionString: scratchUrl.toString() });

async function scratchDatabase(action: 'create' | 'drop') {
    // The name is built from the test database's; refuse anything that is not that shape.
    if (!/^[a-z0-9_]+_test_[a-z0-9]+_tree$/.test(scratchName))
        throw new Error(`Refusing to touch database "${scratchName}".`);
    const admin = new Client({ connectionString: process.env.DATABASE_URL });
    await admin.connect();
    try {
        await admin.query(`drop database if exists "${scratchName}" with (force)`);
        if (action === 'create') await admin.query(`create database "${scratchName}"`);
    } finally {
        await admin.end();
    }
}
beforeAll(async () => {
    await scratchDatabase('create');
    await client.connect();
}, 60_000);
afterAll(async () => {
    await client.end();
    await scratch.$client.end();
    await scratchDatabase('drop');
}, 60_000);

/* An affiliate and an earning of theirs, as a server from before this writes them. */
async function enrolled(code: string) {
    const id = randomUUID();
    await client.query(
        `insert into affiliates (id, name, slug, code, percent_off, duration, commission_bps)
         values ($1, $2, lower($2), $2, 20, 'forever', 2500)`,
        [id, code],
    );
    return id;
}
const earned = (affiliateId: string, orderId: string, amount: number, on = client) =>
    on.query(
        `insert into affiliate_earnings (affiliate_id, order_id, currency, net_amount, commission_amount, created_at)
         values ($1, $2, 'usd', $3, $4, '2026-12-01T10:00:00Z')`,
        [affiliateId, orderId, amount * 4, amount],
    );

test('everyone there is at the top of a tree of their own, with what they earned, while an order is being recorded', async () => {
    const all = readMigrationFiles({ migrationsFolder });
    const own = all.find((migration) => migration.name?.endsWith(TREE))!.name!;
    await migrate(
        all.filter((migration) => (migration.name ?? '') < own),
        scratch,
        { migrationsFolder },
    );
    const [nia, ben] = [await enrolled('NIA20'), await enrolled('BEN20')];
    await earned(nia, 'order_1', 250);

    // An order stopped between the two tables while the migration waits for both.
    const order = new Client({ connectionString: scratchUrl.toString() });
    await order.connect();
    await order.query('begin');
    await order.query('select 1 from affiliates where id = $1 for key share', [nia]);
    const migrated = migrate(
        all.filter((migration) => (migration.name ?? '') <= own),
        scratch,
        { migrationsFolder },
    );
    migrated.catch(() => {});
    await new Promise((resolve) => setTimeout(resolve, 400));
    await earned(nia, 'order_2', 100, order);
    await order.query('commit');
    await order.end();
    await migrated;

    const { rows } = await client.query(
        `select id, level, parent_id, tree_id, may_bring_in, ended_at, commission_bps from affiliates order by code desc`,
    );
    const top = { level: 1, parent_id: null, may_bring_in: false, ended_at: null };
    expect(rows).toEqual([
        { ...top, id: nia, tree_id: nia, commission_bps: 2500 },
        { ...top, id: ben, tree_id: ben, commission_bps: 2500 },
    ]);
    const earnings = await client.query(
        'select order_id, depth, commission_amount, rate_bps, order_paid_at from affiliate_earnings order by order_id',
    );
    // Paid when it was recorded, which is as close as those rows know.
    const before = { depth: 0, rate_bps: null, order_paid_at: new Date('2026-12-01T10:00:00Z') };
    expect(earnings.rows).toEqual([
        { ...before, order_id: 'order_1', commission_amount: 250 },
        { ...before, order_id: 'order_2', commission_amount: 100 },
    ]);
    // Which is also what they are paid out by: ready 30 days after it, not a moment before.
    await migrate(all, scratch, { migrationsFolder });
    const stats = async (at: string) =>
        (await affiliatesStats([nia], new Date(at), scratch as unknown as Executor))(nia).earnings;
    expect(await stats('2026-12-31T09:59:59.999Z')).toEqual({
        usd: { waiting: 350, nextReadyAt: new Date('2026-12-31T10:00:00Z'), ready: 0, paid: 0 },
    });
    expect(await stats('2026-12-31T10:00:00Z')).toEqual({
        usd: { waiting: 0, nextReadyAt: null, ready: 350, paid: 0 },
    });
    // Still one seller an order.
    await expect(earned(ben, 'order_1', 5)).rejects.toThrow('affiliate_earnings_order_key');
}, 120_000);
