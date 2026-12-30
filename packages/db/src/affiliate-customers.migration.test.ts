import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { drizzle } from 'drizzle-orm/node-postgres';
import { readMigrationFiles } from 'drizzle-orm/migrator';
import { migrate } from 'drizzle-orm/pg-core';
import { Client } from 'pg';
import { afterAll, beforeAll, expect, test } from 'vitest';

/*
 * Orders recorded before a customer was kept, taken through the migration on a database of its own,
 * as affiliate-tree.migration.test.ts has it.
 */
const migrationsFolder = fileURLToPath(new URL('../drizzle', import.meta.url));
const scratchUrl = new URL(process.env.DATABASE_URL!);
const scratchName = `${scratchUrl.pathname.slice(1)}_customers`;
scratchUrl.pathname = `/${scratchName}`;
const scratch = drizzle(scratchUrl.toString());
const client = new Client({ connectionString: scratchUrl.toString() });

async function scratchDatabase(action: 'create' | 'drop') {
    // The name is built from the test database's; refuse anything that is not that shape.
    if (!/^[a-z0-9_]+_test_[a-z0-9]+_customers$/.test(scratchName))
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

async function enrolled(code: string) {
    const id = randomUUID();
    await client.query(
        `insert into affiliates (id, name, slug, code, percent_off, duration, commission_bps)
         values ($1, $2, lower($2), $2, 20, 'forever', 2500)`,
        [id, code],
    );
    return id;
}
async function account(name: string) {
    const id = randomUUID();
    await client.query(
        `insert into users (id, name, email, normalized_email, email_verified_at)
         values ($1, $2, $2 || '@example.com', $2 || '@example.com', now())`,
        [id, name],
    );
    return id;
}

test('each order of before is kept for whoever sold it, but for one they signed up through or who has been in a family', async () => {
    const all = readMigrationFiles({ migrationsFolder });
    const own = all.find((migration) => migration.name?.endsWith('affiliate_customers'))!.name!;
    await migrate(
        all.filter((migration) => (migration.name ?? '') < own),
        scratch,
        { migrationsFolder },
    );
    const [ada, ben, top] = [
        await enrolled('ADA20'),
        await enrolled('BEN20'),
        await enrolled('TOP20'),
    ];
    const [moved, joined, both, family] = [
        await account('moved'),
        await account('joined'),
        await account('both'),
        await account('family'),
    ];
    const sold = (orderId: string, by: string, to: string | null, on: number, depth = 0) =>
        client.query(
            `insert into affiliate_earnings (affiliate_id, order_id, depth, user_id, currency, net_amount, commission_amount, order_paid_at)
             values ($1, $2, $3, $4, 'usd', 100, 25, $5)`,
            [by, orderId, depth, to, new Date(Date.UTC(2026, 11, on))],
        );
    // What those above earned isn't who sold it.
    await sold('o2', top, moved, 2, 1);
    await sold('o2', ben, moved, 2);
    await sold('o1', ada, moved, 1);
    await sold('o3', ada, null, 3);
    for (const user of [joined, both])
        await client.query(
            `insert into referrals (referred_user_id, kind, affiliate_id, code) values ($1, 'affiliate', $2, 'ADA20')`,
            [user, ada],
        );
    await sold('o4', ada, joined, 4);
    await sold('o5', ben, both, 5);
    await sold('o6', ada, both, 6);
    // They may only have paid for the family when its order came, not used the code.
    await sold('o7', ada, family, 7);
    const { rows: made } = await client.query(
        `insert into groups (id, id_seed, kind, name, creator_user_id, first_ed25519_public_key,
            first_ml_dsa_public_key, roster_version, roster_digest, group_key_version)
         values (gen_random_uuid(), repeat('a', 22), 'family', 'Family', $1, decode(repeat('00', 32), 'hex'),
            decode(repeat('00', 1952), 'hex'), 1, decode(repeat('00', 32), 'hex'), 1) returning id`,
        [family],
    );
    await client.query(
        `insert into group_memberships (group_id, group_kind, user_id, state, left_at)
         values ($1, 'family', $2, 'left', now())`,
        [made[0]!.id, family],
    );
    await migrate(all, scratch, { migrationsFolder });

    const { rows } = await client.query(
        'select user_id, affiliate_id, order_id, order_paid_at from affiliate_customers order by order_id',
    );
    expect(rows).toEqual([
        {
            user_id: moved,
            affiliate_id: ada,
            order_id: 'o1',
            order_paid_at: new Date(Date.UTC(2026, 11, 1)),
        },
        {
            user_id: moved,
            affiliate_id: ben,
            order_id: 'o2',
            order_paid_at: new Date(Date.UTC(2026, 11, 2)),
        },
        {
            user_id: both,
            affiliate_id: ben,
            order_id: 'o5',
            order_paid_at: new Date(Date.UTC(2026, 11, 5)),
        },
    ]);
}, 120_000);
