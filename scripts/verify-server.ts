/*
 * The server `bun run verify` tests: the production build (`apps/web/.output`) and the jobs worker,
 * on a port, a database and a bucket of their own, beside whatever else runs on this machine.
 * Postgres, Mailpit and Garage are the local ones from `bun run infra:up`.
 *
 * Everything it makes carries the run's random id, and nothing without one is ever removed.
 */
import { randomBytes } from 'node:crypto';
import { closeSync, openSync, readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { S3Client, SQL, type Subprocess } from 'bun';

const ROOT = join(import.meta.dir, '..');
const COMPOSE = ['docker', 'compose', '-f', 'compose.yaml', '-f', 'compose.dev.yaml'];
const GARAGE = [...COMPOSE, 'exec', '-T', 'garage', '/garage', 'bucket'];

/*
 * The comment on the database, with the run's process number after it: a later run clears what a
 * killed one left.
 */
const MARK = 'bun run verify, process ';
const PREFIX = 'hushos_verify_run_';
const bucketOf = (database: string) => database.replaceAll('_', '-');

const LOCAL = ['localhost', '127.0.0.1', '[::1]'];
const STORE = process.env.STORAGE_ENDPOINT || 'http://127.0.0.1:9000';

/* The developer's database server. Only a local one, and the store too: this drops and empties. */
function localPostgres() {
    const url = process.env.DATABASE_URL;
    if (!url)
        throw new Error('No DATABASE_URL in .env: run `bun run setup`, then `bun run infra:up`.');
    const { hostname, searchParams } = new URL(url);
    // A `host` parameter takes the place of the address's own.
    if (!LOCAL.includes(hostname) || searchParams.has('host') || searchParams.has('hostaddr'))
        throw new Error('The browser tests need a local Postgres: DATABASE_URL names another.');
    if (!LOCAL.includes(new URL(STORE).hostname))
        throw new Error('The browser tests need a local store: STORAGE_ENDPOINT names another.');
    return url;
}

/*
 * .env as the servers get it: without what sends anything off this machine (mail, Polar, the push
 * relay, IndexNow, the copies of the bucket) and what a shell may hold for another server.
 */
const ELSEWHERE =
    /^(AWS_|E2E_|HOST$|INDEXNOW_|MIGRATION_DATABASE_URL$|NITRO_|POLAR_|PUSH_|RESEND_|STORAGE_(EVIDENCE|INTERNAL|REPLICA)_)/;
const inherited = () =>
    Object.fromEntries(Object.entries(process.env).filter(([name]) => !ELSEWHERE.test(name)));

function alive(pid: number) {
    try {
        process.kill(pid, 0);
        return true;
    } catch (error) {
        // Somebody else's process is still a process.
        return (error as NodeJS.ErrnoException).code === 'EPERM';
    }
}

/* The setup command in progress, for `stopServer` to end. */
let setup: Subprocess | undefined;

async function run(command: string[], env: Record<string, string> = {}) {
    const child = Bun.spawn(command, {
        cwd: ROOT,
        env: { ...process.env, ...env },
        stdin: 'ignore',
        stdout: 'pipe',
        stderr: 'pipe',
    });
    setup = child;
    const [out, err, code] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
    ]);
    if (setup === child) setup = undefined;
    if (code !== 0)
        throw new Error(`${command.join(' ')} failed:\n${(out + err).trim().slice(-2000)}`);
    return out;
}

async function removeBucket(bucket: string) {
    // A list that fails is no answer: the database, whose name leads here, must then stay.
    if (!(await run([...GARAGE, 'list'])).includes(bucket)) return;
    const store = new S3Client({
        endpoint: STORE,
        region: process.env.STORAGE_REGION || 'us-east-1',
        accessKeyId: process.env.STORAGE_ACCESS_KEY_ID || 'hushos-drive',
        secretAccessKey: process.env.STORAGE_SECRET_ACCESS_KEY,
        bucket,
    });
    // Garage refuses to delete a bucket that holds objects or unfinished uploads.
    await run([...GARAGE, 'cleanup-incomplete-uploads', '--older-than', '0s', bucket]);
    // A few at a time: Garage fails some of a thousand at once. What one round leaves, the next takes.
    for (let failures = 0; ;) {
        const { contents = [] } = await store.list({ maxKeys: 32 });
        if (contents.length === 0) break;
        const deleted = await Promise.allSettled(contents.map(({ key }) => store.delete(key)));
        const failed = deleted.find((one) => one.status === 'rejected');
        if (failed && ++failures > 5) throw failed.reason;
    }
    await run([...GARAGE, 'delete', '--yes', bucket]);
}

async function remove(admin: SQL, database: string) {
    await removeBucket(bucketOf(database));
    // Last: it is how a later run finds the bucket.
    await admin.unsafe(`drop database if exists ${database} with (force)`);
}

async function removeAbandoned(admin: SQL) {
    const found: { datname: string; pid: string }[] = await admin`
        select datname, substring(shobj_description(oid, 'pg_database') from ${MARK.length + 1}::int) as pid
        from pg_database
        where datname ~ ${`^${PREFIX}[0-9a-f]{16}$`}
            and starts_with(shobj_description(oid, 'pg_database'), ${MARK})`;
    for (const { datname, pid } of found) {
        if (alive(Number(pid))) continue;
        // Its servers have its name as an argument (below), and nothing else does.
        Bun.spawnSync(['pkill', '-KILL', '-f', `^bun .*${datname}$`]);
        await remove(admin, datname);
    }
}

/* A port nothing listens on, off the developer's own (5173) and the verify skill's (5175 to 5199). */
async function freePort() {
    const first = 5200 + Math.floor(Math.random() * 700);
    for (let port = first; port < first + 100; port += 1) {
        const free = await new Promise<boolean>((resolve) => {
            const probe = createServer()
                .once('error', () => resolve(false))
                .once('listening', () => probe.close(() => resolve(true)))
                .listen(port);
        });
        if (free) return port;
    }
    throw new Error(`No free port from ${first} on.`);
}

let stopping: Promise<void> | undefined;
let starting: Promise<unknown> | undefined;
let undo: (() => Promise<void>) | undefined;

/* Ends the servers and removes the database and the bucket, however far the start got. */
export function stopServer() {
    return (stopping ??= (async () => {
        setup?.kill('SIGTERM');
        // A start in progress gives up at its next step: nothing is made after this.
        await starting?.catch(() => {});
        await undo?.();
    })());
}

/*
 * Starts it and waits until it answers. `env` is what Playwright needs to find it, and
 * `checkRunning` throws when one of its processes has ended. `stopServer` is the caller's to call,
 * after a failed start as well.
 */
export function startServer(log: string) {
    const start = begin(log);
    starting = start;
    return start;
}

async function begin(log: string) {
    const base = localPostgres();
    // The build's commit, as far as the server knows: it says it in every reply.
    const id = randomBytes(20).toString('hex');
    const database = `${PREFIX}${id.slice(0, 16)}`;
    const bucket = bucketOf(database);
    const admin = new SQL(base, { max: 1 });
    const children: Subprocess[] = [];
    let created = false;
    undo = async () => {
        for (const child of children) child.kill('SIGTERM');
        await Promise.all(
            children.map(async (child) => {
                const late = setTimeout(() => child.kill('SIGKILL'), 5_000);
                await child.exited;
                clearTimeout(late);
            }),
        );
        if (created) await remove(admin, database);
        await admin.close();
    };
    const stillWanted = () => {
        if (stopping) throw new Error('Stopped.');
    };

    await admin`select 1`.catch(() => {
        throw new Error('Postgres does not answer: run `bun run infra:up`.');
    });
    await removeAbandoned(admin);
    stillWanted();

    const url = new URL(base);
    url.pathname = `/${database}`;
    const port = await freePort();
    const origin = `http://localhost:${port}`;
    const env: Record<string, string> = {
        PORT: String(port),
        APP_ORIGIN: origin,
        DATABASE_URL: url.toString(),
        HUSHOS_RELEASE_SHA: id,
        STORAGE_ENDPOINT: STORE,
        STORAGE_BUCKET: bucket,
        // Families on, as self-hosters have them. CI runs the suite with them off as well.
        GROUPS_ENABLED: 'true',
        // Off by default until it's launched.
        PHOTOS_ENABLED: 'true',
        TRUSTED_PROXY_HEADER: 'x-forwarded-for',
        EMAIL_ADAPTER: 'smtp',
        SMTP_HOST: '127.0.0.1',
        SMTP_PORT: '1025',
        SMTP_SECURE: 'false',
        SMTP_REQUIRE_TLS: 'false',
        SMTP_USER: '',
        SMTP_PASSWORD: '',
        BILLING_PROVIDER: 'none',
    };

    await admin.unsafe(`create database ${database}`);
    created = true;
    await admin.unsafe(`comment on database ${database} is '${MARK}${process.pid}'`);
    stillWanted();
    await run(['bun', 'run', '--cwd', 'packages/db', 'db:migrate'], {
        ...env,
        MIGRATION_DATABASE_URL: '',
    });
    stillWanted();
    await run([
        ...COMPOSE,
        'run',
        '--rm',
        '--no-deps',
        '-T',
        '-e',
        `STORAGE_BUCKET=${bucket}`,
        '-e',
        `APP_ORIGIN=${origin}`,
        'garage-init',
    ]);
    stillWanted();

    const out = openSync(log, 'w');
    // What `start` runs in each package, with the run's name as an argument neither reads.
    const start = (cwd: string, script: string, extra: Record<string, string> = {}) =>
        children.push(
            // No .env of the package's own, which `inherited` never saw.
            Bun.spawn(['bun', '--no-env-file', script, database], {
                cwd: join(ROOT, cwd),
                env: { ...inherited(), ...env, ...extra },
                stdin: 'ignore',
                stdout: out,
                stderr: out,
            }),
        );
    start('apps/web', '.output/server/index.mjs', { NODE_ENV: 'production' });
    start('packages/jobs', 'src/worker.ts');
    closeSync(out);
    const checkRunning = () => {
        if (children.some((child) => child.exitCode !== null || child.signalCode !== null))
            throw new Error(`The web server or the jobs worker ended by itself: see ${log}.`);
    };

    const deadline = Date.now() + 60_000;
    for (;;) {
        stillWanted();
        checkRunning();
        // Its own reply, not that of another server that took the port first.
        const ready = await fetch(`${origin}/api/ready`).then(
            (response) => response.ok && response.headers.get('x-hushos-release') === id,
            () => false,
        );
        if (ready && readFileSync(log, 'utf8').includes('Worker started')) break;
        if (Date.now() > deadline) throw new Error(`The server did not start: see ${log}.`);
        await Bun.sleep(250);
    }
    return {
        checkRunning,
        env: {
            E2E_BASE_URL: origin,
            E2E_DATABASE_URL: url.toString(),
            E2E_MIGRATION_DATABASE_URL: url.toString(),
            E2E_MAILPIT_URL: 'http://localhost:8025',
            E2E_STORAGE_BUCKET: bucket,
            GROUPS_ENABLED: 'true',
        },
    };
}
