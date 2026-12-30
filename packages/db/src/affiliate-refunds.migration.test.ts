import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { asc } from 'drizzle-orm';
import { readMigrationFiles } from 'drizzle-orm/migrator';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/pg-core';
import { Client } from 'pg';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { due, paidOut, refundsOfOrder } from './affiliate-due';
import { affiliateEarnings, affiliateOrderRefunds } from './schema';

/*
 * Commissions paid out before amounts were kept with them, taken through the migration on a database
 * of its own, as affiliate-tree.migration.test.ts has it: nobody is paid twice or charged twice.
 */
const OWN = 'affiliate_refunds';
const migrationsFolder = fileURLToPath(new URL('../drizzle', import.meta.url));
const scratchUrl = new URL(process.env.DATABASE_URL!);
const scratchName = `${scratchUrl.pathname.slice(1)}_refunds`;
scratchUrl.pathname = `/${scratchName}`;
const scratch = drizzle(scratchUrl.toString());

async function scratchDatabase(action: 'create' | 'drop') {
    // The name is built from the test database's; refuse anything that is not that shape.
    if (!/^[a-z0-9_]+_test_[a-z0-9]+_refunds$/.test(scratchName))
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
beforeAll(() => scratchDatabase('create'), 60_000);
afterAll(async () => {
    await scratch.$client.end();
    await scratchDatabase('drop');
}, 60_000);

test('of what was paid out before nothing is due, also where operators settled its refund', async () => {
    const all = readMigrationFiles({ migrationsFolder });
    const own = all.find((migration) => migration.name?.endsWith(OWN))!.name!;
    const upTo = (some: (name: string) => boolean) =>
        migrate(
            all.filter((migration) => some(migration.name ?? '')),
            scratch,
            { migrationsFolder },
        );
    await upTo((name) => name < own);
    const id = randomUUID();
    await scratch.$client.query(
        `insert into affiliates (id, name, slug, code, percent_off, duration, commission_bps)
         values ($1, 'nia', 'nia', 'NIA', 20, 'forever', 2500)`,
        [id],
    );
    await scratch.$client.query(
        `insert into affiliate_earnings
            (affiliate_id, order_id, currency, net_amount, commission_amount, paid_at, order_refunded_at)
         values ($1, 'a_paid', 'usd', 1000, 250, now(), null),
            ($1, 'b_settled', 'usd', 1000, 250, now(), now()),
            ($1, 'c_unpaid', 'usd', 1000, 250, null, null)`,
        [id],
    );
    await upTo((name) => name <= own);
    // The first reading finds what an operator has settled long ago.
    await scratch.$client.query(
        `insert into affiliate_order_refunds (order_id, refunded) values ('b_settled', '{"usd": 400}')`,
    );
    const rows = await scratch
        .select({ order: affiliateEarnings.orderId, paidOut, due })
        .from(affiliateEarnings)
        .leftJoin(affiliateOrderRefunds, refundsOfOrder)
        .orderBy(asc(affiliateEarnings.orderId));
    expect(rows).toEqual([
        { order: 'a_paid', paidOut: 250, due: 0 },
        { order: 'b_settled', paidOut: 0, due: 0 },
        { order: 'c_unpaid', paidOut: 0, due: 250 },
    ]);
}, 60_000);
