/*
 * Run after every `vite build` (the web app's `build` script): starts the built server, has it
 * render a public page and a shared link's, sends SIGTERM as Docker does, and fails unless the
 * process ends by itself with code 0.
 *
 * Rendering loads the modules a browser runs. One that opens something as it loads (a
 * BroadcastChannel, a timer) keeps the server's process alive after it has closed, and each deploy
 * then waits for the container to be killed. The server ends itself in that case and says so
 * (server/plugins/database.ts); that line fails the build too.
 *
 * A request is in progress as the signal arrives, and must still be answered: it asks a database
 * that keeps it waiting for longer than the server gives itself to end once it has closed. That
 * database is a socket here that never says a word, so the check needs no real one.
 */
import { join } from 'node:path';

/* The second loads what the signed-in app does (Drive, contacts), without a session. */
const PAGES = ['/', '/s/none'];
/* Longer than EXIT_WAIT_MS (server/plugins/database.ts), within srvx's 5 seconds for requests. */
const HELD_MS = 3_000;
const STOPS_WITHIN_MS = HELD_MS + 7_000;

const waiting = new Set<{ end(): unknown }>();
const database = Bun.listen({
    hostname: '127.0.0.1',
    port: 0,
    socket: { open: (socket) => void waiting.add(socket), data() {} },
});

const probe = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response() });
const { port } = probe;
await probe.stop(true);
const origin = `http://127.0.0.1:${port}`;

const server = Bun.spawn(['bun', '--no-env-file', '.output/server/index.mjs'], {
    cwd: join(import.meta.dir, '..'),
    // Nothing from the machine that builds: CI is what turns srvx's graceful stop off.
    env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        NODE_ENV: 'production',
        HOST: '127.0.0.1',
        PORT: String(port),
        APP_ORIGIN: origin,
        DATABASE_URL: `postgresql://nobody@127.0.0.1:${database.port}/none`,
        STORAGE_ENDPOINT: 'http://127.0.0.1:1',
        STORAGE_BUCKET: 'none',
        STORAGE_ACCESS_KEY_ID: 'none',
        STORAGE_SECRET_ACCESS_KEY: 'none',
        EMAIL_ADAPTER: 'log',
        EMAIL_FROM: 'none@localhost.test',
        BILLING_PROVIDER: 'none',
        PUSH_RELAY_URL: '',
    },
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
});
const said = Promise.all([server.stdout.text(), server.stderr.text()]).then((out) => out.join(''));

async function fail(why: string) {
    server.kill('SIGKILL');
    console.error(`The built server ${why}. What it said:\n${await said}`);
    process.exit(1);
}

const deadline = Date.now() + 30_000;
for (const page of PAGES)
    for (;;) {
        const status = await fetch(origin + page, { redirect: 'manual' }).then(
            async (response) => (await response.arrayBuffer(), response.status),
            () => null,
        );
        if (status === 200) break;
        if (status !== null) await fail(`answered ${page} with ${status}`);
        if (server.exitCode !== null || Date.now() > deadline) await fail(`did not answer ${page}`);
        await Bun.sleep(100);
    }

let answered: number | null = null;
const held = fetch(`${origin}/api/ready`).then(
    async (response) => {
        await response.arrayBuffer();
        answered = response.status;
    },
    () => {},
);
while (!waiting.size) {
    if (Date.now() > deadline) await fail('asked the database nothing');
    await Bun.sleep(20);
}

const from = performance.now();
server.kill('SIGTERM');
setTimeout(() => {
    for (const socket of waiting) socket.end();
    database.stop(true);
}, HELD_MS);
const ended = await Promise.race([
    server.exited.then(() => true),
    Bun.sleep(STOPS_WITHIN_MS).then(() => false),
]);
if (!ended) await fail(`was still running ${STOPS_WITHIN_MS / 1000} seconds after SIGTERM`);
await held;
// 503: the database it waited for hung up.
if (answered !== 503) await fail('did not answer a request in progress when it was told to stop');
if (server.exitCode !== 0) await fail(`ended with ${server.signalCode ?? server.exitCode}`);
if ((await said).includes('Something kept the server running'))
    await fail('had to end itself: a module it loads opened something and left it open');
console.log(
    `The built server answers what it has and stops on SIGTERM (${Math.round(performance.now() - from)} ms, ${HELD_MS} of them a request's).`,
);
process.exit(0);
