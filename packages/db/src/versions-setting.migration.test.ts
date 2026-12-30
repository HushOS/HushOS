import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { drizzle } from 'drizzle-orm/node-postgres';
import { readMigrationFiles } from 'drizzle-orm/migrator';
import { migrate } from 'drizzle-orm/pg-core';
import { Client } from 'pg';
import { afterAll, beforeAll, expect, test } from 'vitest';

/*
 * The migration takes families' rows, how long earlier versions are kept and drives' space, on a database of its own,
 * while the server of the release before goes on beside it. As for 20261229120624_versions_space: a request between two
 * of them gets its answer, and the migration ends.
 */
const SETTING = '20261229183316_versions_setting';
const migrationsFolder = fileURLToPath(new URL('../drizzle', import.meta.url));
const all = readMigrationFiles({ migrationsFolder });

const scratchUrl = new URL(process.env.DATABASE_URL!);
const scratchName = `${scratchUrl.pathname.slice(1)}_setting`;
scratchUrl.pathname = `/${scratchName}`;

async function scratchDatabase(action: 'create' | 'drop') {
    // The name is built from the test database's; refuse anything that is not that shape.
    if (!/^[a-z0-9_]+_test_[a-z0-9]+_setting$/.test(scratchName))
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
        all.filter((migration) => (migration.name ?? '') < SETTING),
        scratch,
        { migrationsFolder },
    );
}, 60_000);
afterAll(async () => {
    await Promise.all([request.end(), watcher.end(), deploy.end()]);
    await scratch.$client.end();
    await scratchDatabase('drop');
}, 60_000);

/* The migration in a transaction that is undone, and what `look` finds after it. */
async function migrated<T>(look: () => Promise<T>) {
    await deploy.query('begin');
    try {
        for (const statement of all.find((migration) => migration.name === SETTING)!.sql)
            await deploy.query(statement);
        return await look();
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

const family = 'update groups set updated_at = updated_at where false';
const setting = 'select keep from drive_version_settings limit 1';
const space = 'update workspace_storage set used_bytes = used_bytes where false';
test.each([
    ['a change to a family, then its members’ space', family, space],
    ['a drive’s space, then its family', space, family],
    ['how long versions are kept, then the family', setting, family],
    ['a drive’s space, then how long versions are kept', space, setting],
])(
    'neither is ended for the other: %s',
    async (_, first, second) => {
        const waiting = await waits();
        await request.query('begin');
        await request.query(first);
        const ending = migrated(async () => 'migrated').catch((error: unknown) => String(error));
        await waiting();
        const answered = await request
            .query(second)
            .then(() => 'answered')
            .catch((error: unknown) => String(error));
        await request.query('rollback');
        expect([answered, await ending]).toEqual(['answered', 'migrated']);
    },
    60_000,
);

test('what the older server wrote down nothing of, as somebody left, isn’t known; what is written down stays', async () => {
    const group = randomUUID();
    await request.query(
        `insert into groups (id, id_seed, kind, name, creator_user_id, first_ed25519_public_key, first_ml_dsa_public_key,
            roster_version, roster_digest, group_key_version)
         values ($1, 'AAAAAAAAAAAAAAAAAAAAAA', 'family', 'F', $1, sha256('a'), decode(repeat('00', 1952), 'hex'), 1, sha256('a'), 1)`,
        [group],
    );
    await request.query(
        `insert into group_billing_subscriptions (id, group_id, provider, product_id, product_name, status,
            recurring_interval, units, included_members, quota_bytes, current_period_start, current_period_end)
         values ('s', $1, 'polar', 'p', 'P', 'active', 'month', 1, 1, 1, now(), now())`,
        [group],
    );
    const member = async (email: string, left: boolean, record: [string, number] | null) => {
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
            `insert into workspace_storage (workspace_id, base_quota_bytes, family_until, family_space) values ($1, 1, $2, $3)`,
            [own, ...(record ?? [null, null])],
        );
        const then = `now() - interval '9 days'`;
        await request.query(
            `insert into group_memberships (group_id, user_id, state, created_at, accepted_at, admitted_at, left_at)
             values ($1, $2, $3, ${then}, ${then}, ${then}, ${left ? `'2026-12-20T00:00:00Z'` : 'null'})`,
            [group, user, left ? 'left' : 'active'],
        );
    };
    await member('left unseen', true, null);
    await member('left and written down', true, ['2026-12-21T00:00:00Z', 7]);
    await member('still there', false, null);
    const records = await migrated(async () => {
        const { rows } = await deploy.query<{ email: string; until: Date; family_space: string }>(
            `select u.email, s.family_until as until, s.family_space from workspace_storage s
             join personal_workspaces p using (workspace_id) join users u on u.id = p.user_id
             where s.family_until is not null order by u.email`,
        );
        return rows.map((row) => [
            row.email,
            row.until.toISOString().slice(0, 10),
            row.family_space,
        ]);
    });
    expect(records).toEqual([
        ['left and written down', '2026-12-21', '7'],
        ['left unseen', '2026-12-20', null],
    ]);
}, 60_000);
