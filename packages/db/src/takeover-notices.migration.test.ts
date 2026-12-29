import { fileURLToPath } from 'node:url';
import { drizzle } from 'drizzle-orm/node-postgres';
import { readMigrationFiles } from 'drizzle-orm/migrator';
import { migrate } from 'drizzle-orm/pg-core';
import { Client } from 'pg';
import { afterAll, beforeAll, expect, test } from 'vitest';

/*
 * The migration of group_takeover_notices locks four tables that requests go on using while a new version of the
 * server is deployed: on a database of its own, a request that is between two of them gets its answer, and the
 * migration ends. And what a server from before it left can still be told of.
 */

const NOTICES = '20261229185504_takeover_notices';
const migrationsFolder = fileURLToPath(new URL('../drizzle', import.meta.url));
const all = readMigrationFiles({ migrationsFolder });

const scratchUrl = new URL(process.env.DATABASE_URL!);
const scratchName = `${scratchUrl.pathname.slice(1)}_notices`;
scratchUrl.pathname = `/${scratchName}`;

async function scratchDatabase(action: 'create' | 'drop') {
    // The name is built from the test database's; refuse anything that is not that shape.
    if (!/^[a-z0-9_]+_test_[a-z0-9]+_notices$/.test(scratchName))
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
        all.filter((migration) => (migration.name ?? '') < NOTICES),
        scratch,
        { migrationsFolder },
    );
}, 60_000);
afterAll(async () => {
    await Promise.all([request.end(), watcher.end(), deploy.end()]);
    await scratch.$client.end();
    await scratchDatabase('drop');
}, 60_000);

/* The migration in a transaction that is undone, so that each case meets the schema from before it. */
async function migrated() {
    await deploy.query('begin');
    try {
        for (const statement of all.find((migration) => migration.name === NOTICES)!.sql)
            await deploy.query(statement);
        const { rows } = await deploy.query(
            `select 1 from information_schema.tables where table_name = 'group_takeover_notices'`,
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

const WRITES_FAMILY = 'update groups set id = id where false';
const WRITES_USER = 'update users set id = id where false';
const READS_TAKEOVER = 'select 1 from group_takeovers';
const READS_EVENTS = 'select 1 from notification_events';
test.each([
    ['a family that changes, then an account in it', WRITES_FAMILY, WRITES_USER],
    ['an account that changes, then its family', WRITES_USER, WRITES_FAMILY],
    ['a family that changes, then who takes it over', WRITES_FAMILY, READS_TAKEOVER],
    ['who takes a family over, then the family', READS_TAKEOVER, WRITES_FAMILY],
    ['an account that changes, then its notices', WRITES_USER, READS_EVENTS],
    ['an account’s notices, then the account', READS_EVENTS, WRITES_USER],
])(
    'neither is ended for the other: %s',
    async (_, first, second) => {
        const waiting = await waits();
        await request.query('begin');
        await request.query(first);
        const ending = migrated().catch((error: unknown) => String(error));
        await waiting();
        const answered = await request
            .query(second)
            .then(() => 'answered')
            .catch((error: unknown) => String(error));
        await request.query('rollback');
        expect([answered, await ending]).toEqual(['answered', true]);
    },
    60_000,
);

test('a take-over that runs already is still owed its reminders', async () => {
    await deploy.query('begin');
    try {
        // Without its family: only the row that is there already matters.
        await deploy.query('set local session_replication_role = replica');
        await deploy.query(
            `insert into group_takeovers (group_id, began_at, ready_at)
             values (gen_random_uuid(), now() - interval '30 days', now())`,
        );
        await deploy.query('set local session_replication_role = origin');
        for (const statement of all.find((migration) => migration.name === NOTICES)!.sql)
            await deploy.query(statement);
        expect((await deploy.query('select reminded from group_takeovers')).rows).toEqual([
            { reminded: 0 },
        ]);
    } finally {
        await deploy.query('rollback');
    }
});
