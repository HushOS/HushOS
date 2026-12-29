import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { drizzle } from 'drizzle-orm/node-postgres';
import { readMigrationFiles } from 'drizzle-orm/migrator';
import { migrate } from 'drizzle-orm/pg-core';
import { Client } from 'pg';
import { afterAll, beforeAll, expect, test } from 'vitest';

/*
 * The migration locks four tables that requests go on using while a new version of the server is deployed, on a
 * database of its own. A request that is between two of them must get its answer, and the migration must end:
 * Postgres ends one of two that wait for each other, and either would be missed.
 */

const SPACE = '20261229120624_versions_space';
const [BEFORE, NOW] = [randomUUID(), randomUUID()];
const migrationsFolder = fileURLToPath(new URL('../drizzle', import.meta.url));
const all = readMigrationFiles({ migrationsFolder });

const scratchUrl = new URL(process.env.DATABASE_URL!);
const scratchName = `${scratchUrl.pathname.slice(1)}_space`;
scratchUrl.pathname = `/${scratchName}`;

async function scratchDatabase(action: 'create' | 'drop') {
    // The name is built from the test database's; refuse anything that is not that shape.
    if (!/^[a-z0-9_]+_test_[a-z0-9]+_space$/.test(scratchName))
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
        all.filter((migration) => (migration.name ?? '') < SPACE),
        scratch,
        { migrationsFolder },
    );
    await request.query(`insert into workspaces (id, owner_kind) values ('${BEFORE}', 'personal')`);
    await request.query(
        `insert into workspace_storage (workspace_id, base_quota_bytes, used_bytes) values ('${BEFORE}', 9, 5)`,
    );
}, 60_000);
afterAll(async () => {
    await Promise.all([request.end(), watcher.end(), deploy.end()]);
    await scratch.$client.end();
    await scratchDatabase('drop');
}, 60_000);

let whoLeft: string[] = [];
/* The migration in a transaction that is undone, so that each test meets the schema from before it. */
async function migrated() {
    await deploy.query('begin');
    try {
        for (const statement of all.find((migration) => migration.name === SPACE)!.sql)
            await deploy.query(statement);
        // A drive from before isn't counted yet, one from now on begins with nothing in it.
        await deploy.query(`insert into workspaces (id, owner_kind) values ('${NOW}', 'personal')`);
        await deploy.query(
            `insert into workspace_storage (workspace_id, base_quota_bytes) values ('${NOW}', 1)`,
        );
        const { rows } = await deploy.query<{ workspace_id: string; present_bytes: string | null }>(
            'select workspace_id, present_bytes from workspace_storage where workspace_id = any($1)',
            [[BEFORE, NOW]],
        );
        const { rows: left } = await deploy.query<{ email: string }>(
            `select u.email from workspace_storage s join personal_workspaces p using (workspace_id)
             join users u on u.id = p.user_id where s.family_until is not null and s.family_space is null
             order by u.email`,
        );
        whoLeft = left.map((row) => row.email);
        return Object.fromEntries(rows.map((row) => [row.workspace_id, row.present_bytes]));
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

/* What requests take of each table: a write of a row, or a look at some. */
const drive = 'update workspaces set change_seq = change_seq where false';
const family = 'update group_memberships set updated_at = updated_at where false';
const files = 'update drive_nodes set change_seq = change_seq where false';
const space = 'select used_bytes from workspace_storage limit 1';
const deletions = 'select object_id from drive_object_deletions limit 1';
test.each([
    ['an upload: the drive, then its space', drive, space],
    ['a drive’s space that is read, then a write to the drive', space, drive],
    ['a save: the file, then the drive’s space', files, space],
    ['the space of a family’s drive, then its members', space, family],
    ['a deletion: the file, then what is to be deleted at the store', files, deletions],
    ['what is to be deleted, then the drive', deletions, drive],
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
        expect([answered, await ending]).toEqual(['answered', { [BEFORE]: null, [NOW]: '0' }]);
    },
    60_000,
);

test('it waits in line for what a vacuum holds, which has Postgres end an autovacuum in its way', async () => {
    for (const table of ['drive_nodes', 'workspace_storage']) {
        const { rows } = await deploy.query<{ pid: number }>('select pg_backend_pid() as pid');
        await request.query('begin');
        // What a vacuum has of its table.
        await request.query(`lock table ${table} in share update exclusive mode`);
        const ending = migrated();
        let inLine = false;
        for (let i = 0; i < 100 && !inLine; i++) {
            const { rows: now } = await watcher.query(
                'select 1 where cardinality(pg_blocking_pids($1)) > 0',
                [rows[0]!.pid],
            );
            inLine = now.length > 0;
            await new Promise((done) => setTimeout(done, 10));
        }
        await request.query('rollback');
        await ending;
        expect(inLine, table).toBe(true);
    }
}, 60_000);

test('nobody knows what a plan gave those who have left its family, whether they wait again or not', async () => {
    const [paid, never] = [randomUUID(), randomUUID()];
    for (const id of [paid, never])
        await request.query(
            `insert into groups (id, id_seed, kind, name, creator_user_id, first_ed25519_public_key, first_ml_dsa_public_key,
                roster_version, roster_digest, group_key_version)
             values ($1, 'AAAAAAAAAAAAAAAAAAAAAA', 'family', 'F', $1, sha256('a'), decode(repeat('00', 1952), 'hex'), 1, sha256('a'), 1)`,
            [id],
        );
    await request.query(
        `insert into group_billing_subscriptions (id, group_id, provider, product_id, product_name, status,
                recurring_interval, units, included_members, quota_bytes, current_period_start, current_period_end)
         values ('s', $1, 'polar', 'p', 'P', 'canceled', 'month', 1, 1, 1, now(), now())`,
        [paid],
    );
    const member = async (email: string, groupId: string, state: string, what: string) => {
        const [user, own] = [randomUUID(), randomUUID()];
        await request.query(
            `insert into users (id, name, email, normalized_email, email_verified_at) values ($1, 'T', $2, $2, now())`,
            [user, email],
        );
        await request.query(`insert into workspaces (id, owner_kind) values ($1, 'personal')`, [
            own,
        ]);
        await request.query(
            `insert into personal_workspaces (user_id, workspace_id) values ($1, $2)`,
            [user, own],
        );
        await request.query(
            `insert into workspace_storage (workspace_id, base_quota_bytes) values ($1, 1)`,
            [own],
        );
        await request.query(
            `insert into group_memberships (group_id, user_id, state, created_at, accepted_at, admitted_at, left_at)
             values ($1, $2, $3, now() - interval '9 days', ${what})`,
            [groupId, user, state],
        );
    };
    const [then, now] = [`now() - interval '9 days'`, 'now()'];
    await member('active', paid, 'active', `${then}, ${then}, null`);
    await member('again', paid, 'accepted', `${now}, null, null`);
    await member('declined', paid, 'removed', `${then}, null, ${now}`);
    await member('left', paid, 'left', `${then}, ${then}, ${now}`);
    await member('no plan', never, 'left', `${then}, ${then}, ${now}`);
    await member('removed', paid, 'removed', `${then}, ${then}, ${now}`);
    await member('waiting', paid, 'accepted', `${then}, null, null`);
    await migrated();
    expect(whoLeft).toEqual(['again', 'left', 'removed']);
}, 60_000);
