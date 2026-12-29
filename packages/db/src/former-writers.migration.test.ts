import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { drizzle } from 'drizzle-orm/node-postgres';
import { readMigrationFiles } from 'drizzle-orm/migrator';
import { migrate } from 'drizzle-orm/pg-core';
import { Client } from 'pg';
import { afterAll, beforeAll, expect, test } from 'vitest';

/*
 * What the migration makes of files as the version before it left them, on a database of its own: a version's writer
 * who is gone already is forgotten, but not in a family's folder; and from then on an account that goes is too. And it
 * locks four tables that requests go on using while a new version of the server is deployed.
 */

const HERE = '20261228230500_former_writers';
const migrationsFolder = fileURLToPath(new URL('../drizzle', import.meta.url));
const all = readMigrationFiles({ migrationsFolder });

const scratchUrl = new URL(process.env.DATABASE_URL!);
const scratchName = `${scratchUrl.pathname.slice(1)}_writers`;
scratchUrl.pathname = `/${scratchName}`;

async function scratchDatabase(action: 'create' | 'drop') {
    // The name is built from the test database's; refuse anything that is not that shape.
    if (!/^[a-z0-9_]+_test_[a-z0-9]+_writers$/.test(scratchName))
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
const [client, request, deploy] = [0, 1, 2].map(
    () => new Client({ connectionString: scratchUrl.toString() }),
) as [Client, Client, Client];
beforeAll(async () => {
    await scratchDatabase('create');
    await Promise.all([client.connect(), request.connect(), deploy.connect()]);
    await migrate(
        all.filter((migration) => (migration.name ?? '') < HERE),
        scratch,
        { migrationsFolder },
    );
}, 60_000);
afterAll(async () => {
    await Promise.all([client.end(), request.end(), deploy.end()]);
    await scratch.$client.end();
    await scratchDatabase('drop');
}, 60_000);

const account = async () => {
    const id = randomUUID();
    await client.query(
        `insert into users (id, name, email, normalized_email, email_verified_at) values ($1, 'x', $2, $2, now())`,
        [id, `${id}@hushos.test`],
    );
    return id;
};
/* A file with one version, in itself so that it needs no folder: only who is said to have written them counts here. */
async function written(workspace: string, by: string, signer: string | null = by) {
    const id = randomUUID();
    await client.query('begin');
    await client.query('set local session_replication_role = replica');
    await client.query(
        `insert into drive_nodes (id, parent_id, workspace_id, kind, key_epoch, parent_key_epoch, key_envelope,
            metadata_envelope, metadata_signer, metadata_signature)
         values ($1, $1, $2, 'file', 1, 1, $3, $4, $5, $6)`,
        [id, workspace, randomBytes(72), randomBytes(100), signer, randomBytes(64)],
    );
    await client.query(
        `insert into file_versions (id, node_id, workspace_id, object_id, content_key_envelope, signer, signature,
            status, ready_at, written_by)
         values ($1, $1, $2, $1, $3, $4, $5, 'ready', now(), $6)`,
        [id, workspace, randomBytes(84), signer, randomBytes(64), by],
    );
    await client.query('commit');
    return id;
}

/*
 * The migration in a transaction that is undone. Resolves with how many versions had a writer at its end, and gives
 * `waiting`: until it waits for a request, for a lock or between two tries.
 */
async function deploying() {
    const { rows } = await deploy.query<{ pid: number }>('select pg_backend_pid() as pid');
    async function run() {
        await deploy.query('begin');
        try {
            for (const statement of all.find((migration) => migration.name === HERE)!.sql)
                await deploy.query(statement);
            const { rows: left } = await deploy.query<{ id: string }>(
                'select id from file_versions where written_by is not null',
            );
            return left.map(({ id }) => id);
        } finally {
            await deploy.query('rollback');
        }
    }
    async function waiting() {
        for (let tries = 0; tries < 400; tries++) {
            const { rows: now } = await client.query(
                `select 1 from pg_stat_activity where pid = $1 and state = 'active'
                 and (wait_event_type = 'Lock' or wait_event = 'PgSleep')`,
                [rows[0]!.pid],
            );
            if (now.length) return;
            await new Promise((done) => setTimeout(done, 10));
        }
        throw new Error('The migration never waited.');
    }
    return { run, waiting };
}

/* Postgres ends one of two that wait for each other: the request would fail, or the deploy. */
test.each([
    ['an account that is deleted: the person, then their files', 'users', 'drive_nodes'],
    ['a write that names its writer: the item, then the person', 'drive_nodes', 'users'],
    ['a version: its row, then the person', 'file_versions', 'users'],
    ['a history: the item, then its versions', 'drive_nodes', 'file_versions'],
    ['the weekly job: the keys kept, then who is named', 'drive_former_sealers', 'drive_nodes'],
])(
    'neither the migration nor a request is ended for the other: %s',
    async (_, first, second) => {
        const { run, waiting } = await deploying();
        await request.query('begin');
        await request.query(`select 1 from ${first} limit 1`);
        const ending = run().catch((error: unknown) => String(error));
        await waiting();
        const answered = await request
            .query(`select 1 from ${second} limit 1`)
            .then(() => 'answered')
            .catch((error: unknown) => String(error));
        await request.query('rollback');
        expect([answered, await ending]).toEqual(['answered', []]);
    },
    60_000,
);

test('somebody whose account goes while the migration waits for its locks is forgotten too, also with a first version sent just then', async () => {
    const [leaves, stays, own] = [await account(), await account(), randomUUID()];
    await client.query('insert into workspaces (id) values ($1)', [own]);
    const [his, hers] = [await written(own, leaves), await written(own, stays)];
    const { run, waiting } = await deploying();
    await request.query('begin');
    await request.query('select id from drive_nodes limit 1');
    const ending = run();
    await waiting();
    // Through the connection that waits for nothing: a server from before this, which leaves the writer there.
    await client.query('delete from users where id = $1', [leaves]);
    const { rows } = await client.query('select written_by from file_versions where id = $1', [
        his,
    ]);
    expect(rows).toEqual([{ written_by: leaves }]);
    // And one of whom there was nothing yet as it began.
    const late = await account();
    await written(own, late);
    await client.query('delete from users where id = $1', [late]);
    await request.query('rollback');
    expect(await ending).toEqual([hers]);
    await client.query('delete from drive_nodes');
}, 60_000);

test('who is gone already is forgotten outside families’ folders, and who goes from then on', async () => {
    const [ben, cleo, gone] = [await account(), await account(), randomUUID()];
    const [own, family, group] = [randomUUID(), randomUUID(), randomUUID()];
    await client.query('insert into workspaces (id) values ($1)', [own]);
    await client.query(
        `insert into groups (id, id_seed, kind, name, creator_user_id, first_ed25519_public_key,
            first_ml_dsa_public_key, roster_version, roster_digest, group_key_version)
         values ($1, $2, 'family', 'x', $3, $4, $5, 1, $4, 1)`,
        [group, 'A'.repeat(22), cleo, randomBytes(32), randomBytes(1952)],
    );
    await client.query(
        `insert into workspaces (id, owner_kind, group_id, area_kind, id_seed) values ($1, 'group', $2, 'shared', $3)`,
        [family, group, 'A'.repeat(22)],
    );
    const files = new Map<string | undefined, string>();
    for (const [where, workspace] of [
        ['own', own],
        ['family', family],
    ] as const)
        for (const [who, id] of [
            ['ben', ben],
            ['cleo', cleo],
            ['gone', gone],
        ] as const)
            files.set(await written(workspace, id, id === gone ? null : id), `${where}, ${who}`);
    const names = new Map<string, string>([
        [ben, 'ben'],
        [cleo, 'cleo'],
        [gone, 'gone'],
    ]);
    async function state() {
        const { rows } = await client.query<Record<'id' | 'name' | 'signer' | 'writer', string>>(
            `select n.id, n.metadata_signer as name, v.signer, v.written_by as writer
             from drive_nodes n join file_versions v on v.node_id = n.id`,
        );
        const said = (id: string | null) => (id ? names.get(id) : null);
        return Object.fromEntries(
            rows.map((row) => [
                files.get(row.id),
                [said(row.name), said(row.signer), said(row.writer)],
            ]),
        );
    }
    // Kept for a share so far: one who had replaced their keys, one who hadn't.
    for (const links of ['[{"newKeyVersion": 2}]', '[]'])
        await client.query(
            `insert into drive_former_sealers (user_id, version, key_version, encryption_public_key, signing_public_key,
                ml_dsa_public_key, kem_public_key, keys_signature, links)
             values (gen_random_uuid(), 2, 1, $1, $1, '', '', '', $2)`,
            [randomBytes(32), links],
        );
    const before = await state();
    expect(before['own, gone']).toEqual([null, null, 'gone']);

    await migrate(all, scratch, { migrationsFolder });

    expect(await state()).toEqual({ ...before, 'own, gone': [null, null, null] });
    const { rows: kept } = await client.query(
        'select jsonb_array_length(links) as links, signed from drive_former_sealers order by links',
    );
    expect(kept).toEqual([
        { links: 0, signed: false },
        { links: 1, signed: true },
    ]);
    // As a server of the previous release deletes an account: the row, and nothing said of what it wrote.
    await client.query('delete from users where id = $1', [ben]);
    expect(await state()).toEqual({
        'own, ben': [null, null, null],
        'own, cleo': ['cleo', 'cleo', 'cleo'],
        'own, gone': [null, null, null],
        'family, ben': ['ben', 'ben', 'ben'],
        'family, cleo': ['cleo', 'cleo', 'cleo'],
        'family, gone': [null, null, 'gone'],
    });
}, 60_000);
