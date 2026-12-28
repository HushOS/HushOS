import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { drizzle } from 'drizzle-orm/node-postgres';
import { readMigrationFiles } from 'drizzle-orm/migrator';
import { migrate } from 'drizzle-orm/pg-core';
import { Client } from 'pg';
import { afterAll, beforeAll, expect, test } from 'vitest';

/*
 * What the migration makes of the outbox as the version before it wrote it, on a database of its own:
 * a row whose id another object has by now would delete that object's file, and goes.
 */

const MARKS = '20261228063226_copy_marks';
const migrationsFolder = fileURLToPath(new URL('../drizzle', import.meta.url));
const all = readMigrationFiles({ migrationsFolder });

const scratchUrl = new URL(process.env.DATABASE_URL!);
const scratchName = `${scratchUrl.pathname.slice(1)}_marks`;
scratchUrl.pathname = `/${scratchName}`;

async function scratchDatabase(action: 'create' | 'drop') {
    // The name is built from the test database's; refuse anything that is not that shape.
    if (!/^[a-z0-9_]+_test_[a-z0-9]+_marks$/.test(scratchName))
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

const scratch = drizzle(scratchUrl.toString());
const client = new Client({ connectionString: scratchUrl.toString() });
beforeAll(async () => {
    await scratchDatabase('create');
    await client.connect();
}, 60_000);
afterAll(async () => {
    await client.end();
    await scratch.$client.end();
    await scratchDatabase('drop');
}, 60_000);

test('a deletion whose id another object has by now goes, and every other stays as it was', async () => {
    await migrate(
        all.filter((migration) => (migration.name ?? '') < MARKS),
        scratch,
        { migrationsFolder },
    );
    const [here, elsewhere] = [randomUUID(), randomUUID()];
    await client.query('insert into workspaces (id) values ($1), ($2)', [here, elsewhere]);
    const object = async (id: string, workspace = here) =>
        client.query(
            `insert into drive_objects (id, workspace_id, object_key, content_suite, chunk_size,
                chunk_count, content_nonce, ciphertext_size, status)
             values ($1, $2, $3, 3, 1000, 1, $4, 1000, 'ready')`,
            [id, workspace, `ws/${workspace}/${id}`, randomBytes(16)],
        );
    const deletion = async (id: string, done: boolean, workspace = here) =>
        client.query(
            `insert into drive_object_deletions (object_id, workspace_id, object_key, published,
                replicated, primary_deleted_at, done_at)
             values ($1, $2, $3, true, true, ${done ? 'now(), now()' : 'null, null'})`,
            [id, workspace, `ws/${workspace}/${id}`],
        );
    const used = {
        over: randomUUID(),
        due: randomUUID(),
        overElsewhere: randomUUID(),
        dueElsewhere: randomUUID(),
    };
    for (const id of Object.values(used)) await object(id);
    await deletion(used.over, true);
    await deletion(used.due, false);
    await deletion(used.overElsewhere, true, elsewhere);
    // Of other bytes, under another key, which still have to go.
    await deletion(used.dueElsewhere, false, elsewhere);
    const [over, due] = [randomUUID(), randomUUID()];
    await deletion(over, true);
    await deletion(due, false);

    await migrate(all, scratch, { migrationsFolder });

    const { rows } = await client.query<{ object_id: string }>(
        'select object_id from drive_object_deletions',
    );
    expect(rows.map((row) => row.object_id).sort()).toEqual([used.dueElsewhere, over, due].sort());
    const { rows: objects } = await client.query('select id from drive_objects');
    expect(objects).toHaveLength(4);
}, 60_000);
