import { fileURLToPath } from 'node:url';
import { drizzle } from 'drizzle-orm/node-postgres';
import { readMigrationFiles } from 'drizzle-orm/migrator';
import { migrate } from 'drizzle-orm/pg-core';
import { Client } from 'pg';
import { afterAll, beforeAll, expect, test } from 'vitest';

/*
 * The migration locks three tables that requests go on using while a new version of the server is deployed, on a
 * database of its own. A request that is between two of them must get its answer, and the migration must end:
 * Postgres ends one of two that wait for each other, and either would be missed.
 */

const VERSIONS = '20261228164900_versions_index';
const migrationsFolder = fileURLToPath(new URL('../drizzle', import.meta.url));
const all = readMigrationFiles({ migrationsFolder });

const scratchUrl = new URL(process.env.DATABASE_URL!);
const scratchName = `${scratchUrl.pathname.slice(1)}_versions`;
scratchUrl.pathname = `/${scratchName}`;

async function scratchDatabase(action: 'create' | 'drop') {
    // The name is built from the test database's; refuse anything that is not that shape.
    if (!/^[a-z0-9_]+_test_[a-z0-9]+_versions$/.test(scratchName))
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
const [request, watcher, deploy] = [0, 1, 2].map(
    () => new Client({ connectionString: scratchUrl.toString() }),
) as [Client, Client, Client];
beforeAll(async () => {
    await scratchDatabase('create');
    await Promise.all([request.connect(), watcher.connect(), deploy.connect()]);
    await migrate(
        all.filter((migration) => (migration.name ?? '') < VERSIONS),
        scratch,
        { migrationsFolder },
    );
}, 60_000);
afterAll(async () => {
    await Promise.all([request.end(), watcher.end(), deploy.end()]);
    await scratch.$client.end();
    await scratchDatabase('drop');
}, 60_000);

/* The migration in a transaction that is undone, so that each test meets the schema from before it. */
async function migrated() {
    await deploy.query('begin');
    try {
        for (const statement of all.find((migration) => migration.name === VERSIONS)!.sql)
            await deploy.query(statement);
        const { rows } = await deploy.query(
            `select 1 from information_schema.columns
             where table_name = 'drive_nodes' and column_name = 'version_changes'`,
        );
        return rows.length === 1;
    } finally {
        await deploy.query('rollback');
    }
}
/* Until the migration waits for the request, for a lock or between two tries. */
async function waits() {
    const { rows } = await deploy.query<{ pid: number }>('select pg_backend_pid() as pid');
    return async () => {
        for (let i = 0; i < 400; i++) {
            const { rows: now } = await watcher.query(
                `select 1 from pg_stat_activity where pid = $1 and state = 'active'
                 and (wait_event_type = 'Lock' or wait_event = 'PgSleep')`,
                [rows[0]!.pid],
            );
            if (now.length) return;
            await new Promise((done) => setTimeout(done, 10));
        }
        throw new Error('The migration never waited.');
    };
}

test.each([
    ['a file’s history: the item, then its versions', 'drive_nodes', 'file_versions'],
    ['an upload that begins: the item, then the uploads', 'drive_nodes', 'drive_uploads'],
    ['one that ends: the upload, then the item', 'drive_uploads', 'drive_nodes'],
])(
    'neither is ended for the other: %s',
    async (_, first, second) => {
        const waiting = await waits();
        await request.query('begin');
        await request.query(`select id from ${first} limit 1`);
        const ending = migrated().catch((error: unknown) => String(error));
        await waiting();
        const answered = await request
            .query(`select id from ${second} limit 1`)
            .then(() => 'answered')
            .catch((error: unknown) => String(error));
        await request.query('rollback');
        expect([answered, await ending]).toEqual(['answered', true]);
    },
    60_000,
);
