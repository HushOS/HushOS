import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { drizzle } from 'drizzle-orm/node-postgres';
import { readMigrationFiles } from 'drizzle-orm/migrator';
import { migrate } from 'drizzle-orm/pg-core';
import { Client } from 'pg';
import { afterAll, beforeAll, expect, test } from 'vitest';

/*
 * What the migration makes of the outbox as the version before it wrote it, on a database of its own:
 * a row for the very key that an object has by now would delete that object's file, and goes. One for
 * another key still has bytes to delete, and is told apart from the object by an id of its own.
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

test('a deletion of the key a file has goes, and one of another key gets an id of its own', async () => {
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
    // Of other bytes, under another key.
    await deletion(used.overElsewhere, true, elsewhere);
    await deletion(used.dueElsewhere, false, elsewhere);
    const [over, due] = [randomUUID(), randomUUID()];
    await deletion(over, true);
    await deletion(due, false);

    await migrate(all, scratch, { migrationsFolder });

    const { rows } = await client.query<{ object_id: string; object_key: string; open: boolean }>(
        `select object_id, object_key, done_at is null and primary_deleted_at is null as open
         from drive_object_deletions order by object_key`,
    );
    const key = (id: string, workspace = here) => `ws/${workspace}/${id}`;
    const ids = new Map(rows.map((row) => [row.object_key, row.object_id]));
    expect(rows.map(({ object_key, open }) => [object_key, open])).toEqual(
        [
            [key(over), false],
            [key(due), true],
            [key(used.overElsewhere, elsewhere), false],
            [key(used.dueElsewhere, elsewhere), true],
        ].sort(([a], [b]) => (a! < b! ? -1 : 1)),
    );
    expect([ids.get(key(over)), ids.get(key(due))]).toEqual([over, due]);
    // No row has the id of an object there is.
    expect(Object.values(used).filter((id) => [...ids.values()].includes(id))).toEqual([]);
    const { rows: objects } = await client.query('select id from drive_objects');
    expect(objects).toHaveLength(4);
}, 60_000);
