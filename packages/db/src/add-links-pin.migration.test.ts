import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { drizzle } from 'drizzle-orm/node-postgres';
import { readMigrationFiles } from 'drizzle-orm/migrator';
import { migrate } from 'drizzle-orm/pg-core';
import { Client } from 'pg';
import { afterAll, beforeAll, expect, test } from 'vitest';

/*
 * The links of before their address named whose folder they are on, as today's server wrote them, taken
 * through the migration that ends them: on a database of its own, as two-step.migration.test.ts has it.
 */
const PIN = '20261229040710_add_links_pin';
const migrationsFolder = fileURLToPath(new URL('../drizzle', import.meta.url));
const scratchUrl = new URL(process.env.DATABASE_URL!);
const scratchName = `${scratchUrl.pathname.slice(1)}_pin`;
scratchUrl.pathname = `/${scratchName}`;
const scratch = drizzle(scratchUrl.toString());
const client = new Client({ connectionString: scratchUrl.toString() });

async function scratchDatabase(action: 'create' | 'drop') {
    // The name is built from the test database's; refuse anything that is not that shape.
    if (!/^[a-z0-9_]+_test_[a-z0-9]+_pin$/.test(scratchName))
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

/*
 * A link's row and nothing it hangs on: its foreign keys are away meanwhile, for a role that may not
 * switch them off, and every check is on.
 */
async function link(sizes: { box: number; record: number }, waiting = 0) {
    const id = randomUUID();
    const record = randomBytes(sizes.record);
    const bytes = [32, 32, 16, sizes.box, 442].map((size) => randomBytes(size));
    const { rows: keys } = await client.query<{ name: string; rule: string }>(
        `select conname as name, replace(pg_get_constraintdef(oid), ' NOT VALID', '') as rule from pg_constraint
         where conrelid = 'drive_add_links'::regclass and contype = 'f'`,
    );
    for (const { name } of keys)
        await client.query(`alter table drive_add_links drop constraint "${name}"`);
    try {
        await client.query(
            `insert into drive_add_links (id, workspace_id, node_id, maker_user_id, generation, token_hash,
                 pass_hash, salt, box, title, maker_record, expires_at, waiting)
             values ($1, $1, $1, $1, 3, $2, $3, $4, $5, $6, $7, now() + interval '1 day', $8)`,
            [id, ...bytes, record, waiting],
        );
    } finally {
        for (const { name, rule } of keys)
            await client.query(
                `alter table drive_add_links add constraint "${name}" ${rule} not valid`,
            );
    }
    return { id, record };
}
const BEFORE = { box: 1672, record: 168 };
const NOW = { box: 1704, record: 200 };

test('every link of before ends, and what opens the files that wait for one stays', async () => {
    const all = readMigrationFiles({ migrationsFolder });
    const earlier = all.filter((migration) => (migration.name ?? '') < PIN);
    await migrate(earlier, scratch, { migrationsFolder });
    const [quiet, waited] = [await link(BEFORE), await link(BEFORE, 2)];
    await migrate(
        all.filter((migration) => (migration.name ?? '') <= PIN),
        scratch,
        { migrationsFolder },
    );

    const { rows } = await client.query(
        `select id, revoked_at is not null as ended, generation, maker_record,
                num_nonnulls(token_hash, pass_hash, salt, box, title, expires_at)::int as kept
         from drive_add_links order by waiting`,
    );
    expect(rows).toEqual([
        { id: quiet.id, ended: true, generation: 1, maker_record: null, kept: 0 },
        // Of its generation still: the record opens for no other.
        { id: waited.id, ended: true, generation: 3, maker_record: waited.record, kept: 0 },
    ]);
    // One is made as today's devices make it, and in no form of before: no page would open it.
    await link(NOW);
    await expect(link({ ...NOW, record: 168 })).rejects.toThrow('drive_add_links_live');
    await expect(link({ ...NOW, box: 1672 })).rejects.toThrow('drive_add_links_live');
}, 120_000);
