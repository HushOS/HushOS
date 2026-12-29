import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { drizzle } from 'drizzle-orm/node-postgres';
import { readMigrationFiles } from 'drizzle-orm/migrator';
import { migrate } from 'drizzle-orm/pg-core';
import { Client } from 'pg';
import { afterAll, beforeAll, expect, test } from 'vitest';

/*
 * The migration locks three tables that requests go on using while a new version of the server is deployed, on a
 * database of its own, as edit-links.migration.test.ts has it: a request that is between two of them gets its
 * answer, and the migration ends. What was there before it stays as it was, but for a family's live links.
 */

const FAMILY = '20261229102310_add_links_family';
const migrationsFolder = fileURLToPath(new URL('../drizzle', import.meta.url));
const all = readMigrationFiles({ migrationsFolder });

const scratchUrl = new URL(process.env.DATABASE_URL!);
const scratchName = `${scratchUrl.pathname.slice(1)}_add_family`;
scratchUrl.pathname = `/${scratchName}`;

async function scratchDatabase(action: 'create' | 'drop') {
    // The name is built from the test database's; refuse anything that is not that shape.
    if (!/^[a-z0-9_]+_test_[a-z0-9]+_add_family$/.test(scratchName))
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
        all.filter((migration) => (migration.name ?? '') < FAMILY),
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
        for (const statement of all.find((migration) => migration.name === FAMILY)!.sql)
            await deploy.query(statement);
        const { rows } = await deploy.query(
            `select 1 from information_schema.columns
             where table_name = 'drive_sent_files' and column_name = 'taken_at'`,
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

const READS_USER = 'select id from users limit 1';
const WRITES_USER = 'update users set id = id where false';
const WRITES_LINKS = 'update drive_add_links set id = id where false';
const READS_LINKS = 'select id from drive_add_links limit 1';
const WRITES_FILES = 'update drive_sent_files set id = id where false';
test.each([
    ['a file that is sent: the link, then the file', WRITES_LINKS, WRITES_FILES],
    ['one that is taken in: the file, then its link', WRITES_FILES, WRITES_LINKS],
    ['a list of links, then an account that changes', READS_LINKS, WRITES_USER],
    ['an account that is deleted: the person, then their links', WRITES_USER, WRITES_LINKS],
    ['a person who is looked up, then their link', READS_USER, WRITES_LINKS],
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

/* Rows of before, with no drive they hang on: all foreign keys but the maker's are away, and every check is on. */
async function rowsOfBefore() {
    for (const table of ['drive_add_links', 'drive_sent_files', 'workspaces', 'users']) {
        const { rows } = await request.query<{ name: string }>(
            `select conname as name from pg_constraint
             where conrelid = $1::regclass and contype = 'f' and conname not like '%maker_user_id%'`,
            [table],
        );
        for (const { name } of rows)
            await request.query(`alter table ${table} drop constraint "${name}"`);
    }
    const maker = randomUUID();
    await request.query(
        `insert into users (id, name, email, normalized_email, email_verified_at)
         values ($1, 'Maya', $2, $2, now())`,
        [maker, `${maker}@hushos.test`],
    );
    const [own, family] = [randomUUID(), randomUUID()];
    await request.query('insert into workspaces (id) values ($1)', [own]);
    await request.query(
        `insert into workspaces (id, owner_kind, group_id, area_kind, id_seed)
         values ($1, 'group', $1, 'shared', $2)`,
        [family, 'A'.repeat(22)],
    );
    const link = async (drive: string, record: number, waiting: number) => {
        const id = randomUUID();
        await request.query(
            `insert into drive_add_links (id, workspace_id, node_id, maker_user_id, generation, token_hash,
                 pass_hash, salt, box, title, maker_record, expires_at, waiting)
             values ($1, $9, $1, $2, 3, $3, $3, $4, $5, $6, $7, now() + interval '1 day', $8)`,
            [
                id,
                maker,
                ...[32, 16, 1704, 442, record].map((size) => randomBytes(size)),
                waiting,
                drive,
            ],
        );
        return id;
    };
    const [live, over, waited] = [
        await link(own, 200, 0),
        await link(own, 200, 0),
        await link(own, 200, 2),
    ];
    const [familys, familysWaited] = [await link(family, 200, 0), await link(family, 200, 2)];
    await request.query('update drive_add_links set revoked_at = now() where id = any($1)', [
        [over, waited],
    ]);
    // Of before the pin, ended by its migration.
    await request.query('update drive_add_links set maker_record = $1 where id = $2', [
        randomBytes(168),
        waited,
    ]);
    return { maker, live, over, waited, familys, familysWaited };
}

test('the links of before stay as they were in My files, and end in a family’s folder, with what waits there', async () => {
    const { maker, live, over, waited, familys, familysWaited } = await rowsOfBefore();
    const read = async (more = '') =>
        new Map(
            (
                await request.query<Record<string, unknown>>(
                    `select id, maker_user_id, maker_record, generation, waiting, token_hash,
                            revoked_at is not null as ended${more} from drive_add_links`,
                )
            ).rows.map((row) => [row.id, row]),
        );
    const before = await read();
    await migrate(
        all.filter((migration) => (migration.name ?? '') <= FAMILY),
        scratch,
        { migrationsFolder },
    );
    const now = await read();
    for (const id of [live, over, waited]) expect(now.get(id)).toEqual(before.get(id));
    // No document has their entry, so nobody but their maker could ever open what they'd bring.
    expect(now.get(familys)).toMatchObject({ ended: true, token_hash: null, maker_record: null });
    // What waits is their maker's to take in as it was: under the record, of the password it is of.
    expect(now.get(familysWaited)).toEqual({
        ...before.get(familysWaited),
        ended: true,
        token_hash: null,
    });
    const titles = await read(', title_by');
    expect(titles.get(live)).toMatchObject({ title_by: maker });
    for (const id of [over, waited, familys, familysWaited])
        expect(titles.get(id)).toMatchObject({ title_by: null });

    await request.query('delete from users where id = $1', [maker]);
    const after = await read(', title_by');
    for (const id of [live, over, waited])
        expect(after.get(id)).toMatchObject({
            maker_user_id: null,
            maker_record: null,
            title_by: null,
        });
    expect(after.get(live)).toMatchObject({ ended: false, generation: 3 });
    expect(after.get(waited)).toMatchObject({ ended: true, waiting: 2 });
}, 120_000);
