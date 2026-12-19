import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from 'pg';

import type { TestProject } from 'vitest/node';

/*
 * Runs once per test run. Creates a throwaway database beside the configured one
 * (`<name>_test_<package>`, or beside TEST_DATABASE_URL) if it is missing, applies the
 * checked-in migrations with drizzle-kit, and copies it once for each worker, so tests
 * exercise the same schema as production and never touch dev data.
 */
const root = new URL('../../../', import.meta.url);

function readEnv(checkout: string, key: string) {
    try {
        const text = readFileSync(join(checkout, '.env'), 'utf8');
        const line = text
            .split(/\r?\n/)
            .map((entry) => entry.replace(/^export\s+/, ''))
            .find((entry) => entry.startsWith(`${key}=`));
        // An empty value (`KEY=`, as in .env.example) counts as unset.
        return (
            line
                ?.slice(key.length + 1)
                .trim()
                .replace(/^["']|["']$/g, '') || undefined
        );
    } catch {
        return undefined;
    }
}

/* The base database a checkout's tests use when nothing is set in the shell. */
function baseFor(checkout: string) {
    return readEnv(checkout, 'TEST_DATABASE_URL') ?? readEnv(checkout, 'DATABASE_URL');
}

/* Port and database name; 127.0.0.1 and localhost reach the same local server. */
function databaseKey(url: string) {
    try {
        const parsed = new URL(url);
        const name = decodeURIComponent(parsed.pathname).replace(/^\/+|\/+$/g, '');
        return `${parsed.port || '5432'}/${name}`;
    } catch {
        // Never echo the value: it holds a password. An unreadable URL matches nothing.
        return undefined;
    }
}

/* Every other checkout of this repository, or none when this is not a linked worktree. */
function otherCheckouts(here: string) {
    // A linked worktree has a `.git` file pointing at the main repository; the main checkout has a
    // directory. Only linked worktrees are checked, so a worktree with a copied .env can never stop
    // the main checkout's own tests.
    try {
        if (!statSync(join(here, '.git')).isFile()) return [];
    } catch {
        return [];
    }
    const listed = spawnSync('git', ['worktree', 'list', '--porcelain'], {
        cwd: here,
        encoding: 'utf8',
    });
    const own = realpathSync(here);
    return (listed.stdout ?? '')
        .split('\n')
        .filter((line) => line.startsWith('worktree '))
        .map((line) => line.slice('worktree '.length))
        .filter((path) => path !== own && resolve(path) !== resolve(here));
}

/*
 * Two checkouts on the same base share `<base>_test_<package>`, which every run migrates and
 * copies its workers' databases from. On branches with different migrations each would drop the
 * other's and start it again. A worktree must name a base of its own.
 */
function refuseShared(source: string, here: string) {
    const ours = databaseKey(source);
    if (!ours) return;
    for (const checkout of otherCheckouts(here)) {
        const theirs = baseFor(checkout);
        if (theirs && databaseKey(theirs) === ours)
            throw new Error(
                `This worktree's test databases (${ours.split('/')[1]}_test_*) are also ${checkout}'s. ` +
                    "Set TEST_DATABASE_URL in this worktree's .env to a base database of its own (see CONTRIBUTING.md).",
            );
    }
}

function testDatabaseFor(url: string, suffix: string) {
    const parsed = new URL(url);
    parsed.pathname = `${parsed.pathname.replace(/\/$/, '')}_test_${suffix}`;
    return parsed.toString();
}

/* Whether the test database's ledger names a migration that is not on disk here. */
async function foreignMigrations(url: string) {
    const onDisk = new Set(
        readdirSync(new URL('packages/db/drizzle/', root)).filter((entry) =>
            /^\d{14}_/.test(entry),
        ),
    );
    const client = new Client({ connectionString: url });
    await client.connect();
    try {
        const ledger = await client.query<{ name: string }>(
            'select name from drizzle.__drizzle_migrations',
        );
        return ledger.rows.some((row) => !onDisk.has(row.name));
    } catch {
        // No ledger yet: nothing has migrated this database.
        return false;
    } finally {
        await client.end();
    }
}

/* The advisory locks below, apart from any the app takes: theirs are in the tests' own databases. */
const LOCKS = 0x68_74_73_74;

/* The comment on every worker's database: no other is ever dropped, whatever its name. */
const MARK = 'HushOS test worker';

/*
 * Drops the workers' databases of runs that ended without doing it. A run holds a lock named after
 * its databases for as long as it lives, so an editor watching tests and a run in a terminal leave
 * each other's alone.
 */
async function dropAbandoned(admin: Client, migrated: string) {
    const found = await admin.query<{ datname: string; run: string }>(
        `select datname, substring(datname from $1) as run from pg_database
         where datname ~ $1 and shobj_description(oid, 'pg_database') = $2`,
        [`^(${migrated}r[0-9a-z]{5}w)[0-9]+$`, MARK],
    );
    for (const run of new Set(found.rows.map((row) => row.run))) {
        const free = await admin.query<{ ours: boolean }>(
            'select pg_try_advisory_lock($1, hashtext($2)) as ours',
            [LOCKS, run],
        );
        if (!free.rows[0]?.ours) continue;
        for (const row of found.rows) {
            if (row.run !== run) continue;
            // What two-step.migration.test.ts makes beside it, first: without its worker's database
            // nothing would find it again.
            await admin.query(`drop database if exists "${row.datname}_undo" with (force)`);
            await admin.query(`drop database if exists "${row.datname}" with (force)`);
        }
        await admin.query('select pg_advisory_unlock($1, hashtext($2))', [LOCKS, run]);
    }
}

/*
 * Every change number a transaction takes is held by an item it changed, or the transaction fails:
 * each client tells its own changes from other devices' by the numbers its replies name, so one no
 * item holds (taken for the lock alone, or by a write then refused) would read as another device's
 * change and hold its writes back (packages/db/src/drive.ts nextChangeSeq). Kept by the test
 * databases alone, so every suite that writes to a drive checks it. A test that moves the counter by
 * hand says so with `set local hushos.numbers_by_hand = 'on'`.
 */
const NUMBERS_HELD = `
    create or replace function test_numbers_held() returns trigger language plpgsql as $$
        declare held int;
        begin
            if current_setting('hushos.numbers_by_hand', true) = 'on' then return null; end if;
            select count(*) into held from drive_nodes
                where workspace_id = new.id
                  and change_seq > old.change_seq and change_seq <= new.change_seq;
            if held <> new.change_seq - old.change_seq then
                raise exception 'Of % change numbers taken, items hold %.',
                    new.change_seq - old.change_seq, held;
            end if;
            return null;
        end $$;
    drop trigger if exists test_numbers_held on workspaces;
    create constraint trigger test_numbers_held after update on workspaces
        deferrable initially deferred for each row
        when (old.change_seq is distinct from new.change_seq)
        execute function test_numbers_held();`;

/*
 * Each package gets its own databases, named after the configured one plus the
 * package, because Turbo runs package test suites in parallel and they all
 * empty theirs between tests. TEST_DATABASE_URL overrides the base name.
 */
export function databaseSetup(suffix: string) {
    return async function setup(project: TestProject) {
        // Vitest started directly (not through `bun run`) has no .env loaded, so read it here too;
        // TEST_DATABASE_URL from either place wins over DATABASE_URL from either.
        const here = fileURLToPath(root);
        const source =
            process.env.TEST_DATABASE_URL ||
            readEnv(here, 'TEST_DATABASE_URL') ||
            process.env.DATABASE_URL ||
            readEnv(here, 'DATABASE_URL');
        if (!source) throw new Error('Set DATABASE_URL (or put it in .env) to run database tests.');
        refuseShared(source, here);
        const testUrl = testDatabaseFor(source, suffix);
        const name = new URL(testUrl).pathname.slice(1);
        if (!/^[a-z0-9_]+$/.test(name)) throw new Error(`Refusing to create database "${name}".`);
        // This run's databases: its name, then the worker's number (worker-database.ts).
        const run = `${name}r${randomBytes(4).readUInt32BE().toString(36).padStart(5, '0').slice(-5)}w`;
        // Postgres cuts a longer name short, and the workers would end up with the same one. Two
        // digits for the worker, and what two-step.migration.test.ts adds for its own.
        if (`${run}99_undo`.length > 63)
            throw new Error(
                `The database name "${new URL(source).pathname.slice(1)}" is too long to make test databases from: shorten it by ${`${run}99_undo`.length - 63}.`,
            );

        const admin = new Client({ connectionString: source });
        // Its locks are all it is for once the tests run; losing it must not end a watching editor.
        admin.on('error', () => {});
        await admin.connect();
        try {
            await admin.query('set idle_session_timeout = 0');
            await admin.query('select pg_advisory_lock($1, hashtext($2))', [LOCKS, run]);
            // One setup at a time: a database can't be copied while another run migrates it.
            await admin.query('select pg_advisory_lock($1, hashtext($2))', [LOCKS, name]);
            await dropAbandoned(admin, name);
            const exists = await admin.query('select 1 from pg_database where datname = $1', [
                name,
            ]);
            if (exists.rowCount === 0) await admin.query(`create database "${name}"`);
            // Migrated by another branch: its ledger names migrations this checkout does not have,
            // and drizzle-kit would fail on them. The database is a throwaway, so start it again.
            else if (/_test_[a-z0-9]+$/.test(name) && (await foreignMigrations(testUrl))) {
                await admin.query(`drop database "${name}" with (force)`);
                await admin.query(`create database "${name}"`);
            }

            const migrate = spawnSync('bun', ['x', 'drizzle-kit', 'migrate'], {
                cwd: new URL('packages/db/', root).pathname,
                env: { ...process.env, DATABASE_URL: testUrl, MIGRATION_DATABASE_URL: '' },
                encoding: 'utf8',
            });
            if (migrate.status !== 0)
                throw new Error(`Test database migration failed:\n${migrate.stderr}`);

            const migrated = new Client({ connectionString: testUrl });
            await migrated.connect();
            try {
                await migrated.query(NUMBERS_HELD);
            } finally {
                await migrated.end();
            }

            for (let worker = 1; worker <= project.config.maxWorkers; worker += 1) {
                await admin.query(`create database "${run}${worker}" template "${name}"`);
                await admin.query(`comment on database "${run}${worker}" is '${MARK}'`);
                // Nothing here has to survive a crash, so no commit waits for the disk.
                await admin.query(`alter database "${run}${worker}" set synchronous_commit = off`);
            }
            await admin.query('select pg_advisory_unlock($1, hashtext($2))', [LOCKS, name]);
        } catch (error) {
            await admin.end();
            throw error;
        }

        const runUrl = new URL(testUrl);
        runUrl.pathname = `/${run}`;
        project.provide('databaseUrl', runUrl.toString());
        return async () => {
            // With this run's lock given up (or lost with its connection), its databases are
            // abandoned ones.
            await admin
                .query('select pg_advisory_unlock($1, hashtext($2))', [LOCKS, run])
                .catch(() => {});
            await admin.end().catch(() => {});
            const last = new Client({ connectionString: source });
            await last.connect();
            try {
                await dropAbandoned(last, name);
            } finally {
                await last.end();
            }
        };
    };
}

declare module 'vitest' {
    export interface ProvidedContext {
        databaseUrl: string;
    }
}
