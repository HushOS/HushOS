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
 * A request is in progress as the signal arrives, waiting for its database. Two servers, at once:
 * - the database hangs up after longer than the server gives itself to end once it has closed: the
 *   request must still be answered, and only then;
 * - the database never answers: the server must give up on it and end itself.
 *
 * That database is a socket here that never says a word, so the check needs no real one.
 */
import { join } from 'node:path';

/* The second loads what the signed-in app does (Drive, contacts), without a session. */
const PAGES = ['/', '/s/none'];
const ANSWERS_WITHIN_MS = 30_000;
/* Longer than EXIT_WAIT_MS (server/plugins/database.ts), within srvx's 5 seconds for requests. */
const HELD_MS = 3_000;
const STOPS_WITHIN_MS = 10_000;
const ENDED_ITSELF = 'Something kept the server running';
/* Bun's words for a port it could not have (`freePort`), and how often another one is tried then. */
const PORT_TAKEN = /Is port \d+ in use\?/;
const OTHER_PORTS = 3;

class PortTaken extends Error {}

/* Free when asked for. It has to be let go of for the server to have it, and something else can be quicker. */
async function freePort() {
    const probe = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response() });
    // Read first: a stopped server says 0.
    const { port } = probe;
    await probe.stop(true);
    return port;
}

function silentDatabase() {
    const waiting = new Set<{ end(): unknown }>();
    const listener = Bun.listen({
        hostname: '127.0.0.1',
        port: 0,
        socket: { open: (socket) => void waiting.add(socket), data() {} },
    });
    return {
        port: listener.port,
        asked: () => waiting.size > 0,
        hangUp() {
            for (const socket of waiting) socket.end();
            listener.stop(true);
        },
    };
}

/* Starts a server, stops it and says how that went; throws with what the server said if it goes wrong. */
async function stop(hangsUp: boolean) {
    const database = silentDatabase();
    const port = await freePort();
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
            // A request that is never answered is given up on after this.
            ...(hangsUp ? {} : { SERVER_SHUTDOWN_TIMEOUT: '1' }),
        },
        stdin: 'ignore',
        stdout: 'pipe',
        stderr: 'pipe',
    });
    const said = Promise.all([server.stdout.text(), server.stderr.text()]).then((out) =>
        out.join(''),
    );
    try {
        const signal = AbortSignal.timeout(ANSWERS_WITHIN_MS);
        // A server that ended answers nothing, and what has its port may take the request and say nothing.
        const over = new AbortController();
        void server.exited.then(() => over.abort());
        const answers = AbortSignal.any([signal, over.signal]);
        for (const page of PAGES) {
            let status: number | null = null;
            while (status === null) {
                const response = await fetch(origin + page, {
                    redirect: 'manual',
                    signal: answers,
                }).catch(() => null);
                await response?.arrayBuffer().catch(() => {
                    throw new Error(`did not finish its answer to ${page}`);
                });
                status = response?.status ?? null;
                if (status !== null) break;
                if (server.exitCode !== null) throw new Error(`ended before it answered ${page}`);
                if (signal.aborted) throw new Error(`did not answer ${page}`);
                await Bun.sleep(100);
            }
            if (status !== 200) throw new Error(`answered ${page} with ${status}`);
        }

        let released = false;
        let answer: { status: number; early: boolean } | null = null;
        const held = fetch(`${origin}/api/ready`, { signal }).then(
            async (response) => {
                const early = !released;
                await response.arrayBuffer();
                answer = { status: response.status, early };
            },
            () => {},
        );
        while (!database.asked()) {
            if (server.exitCode !== null) throw new Error('ended before it asked its database');
            if (signal.aborted) throw new Error('asked the database nothing');
            await Bun.sleep(20);
        }

        const from = performance.now();
        server.kill('SIGTERM');
        if (hangsUp)
            setTimeout(() => {
                released = true;
                database.hangUp();
            }, HELD_MS);
        const ended = await Promise.race([
            server.exited.then(() => true),
            Bun.sleep(STOPS_WITHIN_MS).then(() => false),
        ]);
        if (!ended)
            throw new Error(`was still running ${STOPS_WITHIN_MS / 1000} seconds after SIGTERM`);
        const took = Math.round(performance.now() - from);
        await held;
        // Read through a function: TypeScript doesn't see the callback above assign it.
        const got = (() => answer as { status: number; early: boolean } | null)();
        if (hangsUp) {
            if (!got) throw new Error('did not answer a request in progress when told to stop');
            // 503: the database it waited for hung up.
            if (got.early || got.status !== 503)
                throw new Error(
                    `answered the request in progress with ${got.status} ${got.early ? 'before' : 'after'} its database hung up`,
                );
        }
        if (server.exitCode !== 0)
            throw new Error(`ended with ${server.signalCode ?? server.exitCode}`);
        const endedItself = (await said).includes(ENDED_ITSELF);
        if (hangsUp && endedItself)
            throw new Error('had to end itself: a module it loads left something open');
        if (!hangsUp && !endedItself)
            throw new Error('ended with a query still waiting, and did not say so');
        return took;
    } catch (error) {
        const ended = server.exitCode !== null;
        server.kill('SIGKILL');
        const why = error instanceof Error ? error.message : String(error);
        const words = await said;
        const Failure = ended && PORT_TAKEN.test(words) ? PortTaken : Error;
        throw new Failure(`The built server ${why}. What it said:\n${words}`);
    } finally {
        server.kill('SIGKILL');
        database.hangUp();
    }
}

/* `stop`, on another port when something took the first one before the server did. Anything else wrong is thrown. */
async function stopOnAFreePort(hangsUp: boolean) {
    for (let left = OTHER_PORTS; ; left--) {
        try {
            return await stop(hangsUp);
        } catch (error) {
            if (!(error instanceof PortTaken) || left === 0) throw error;
            console.log('Something else took the port. Starting the server on another one.');
        }
    }
}

const [answering, stuck] = await Promise.allSettled([
    stopOnAFreePort(true),
    stopOnAFreePort(false),
]);
for (const result of [answering, stuck])
    if (result.status === 'rejected') console.error((result.reason as Error).message);
if (answering.status === 'rejected' || stuck.status === 'rejected') process.exit(1);
console.log(
    `The built server stops on SIGTERM: ${answering.value} ms, ${HELD_MS} of them for a request, and ${stuck.value} ms with a database that never answers.`,
);
process.exit(0);
