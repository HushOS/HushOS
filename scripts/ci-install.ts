/*
 * `bun install --frozen-lockfile` for the GitHub workflows, where a package download now and
 * then stalls and bun waits on it until the job's step is killed. An install takes seconds, so
 * one still running after 90 is stopped and tried again, up to three times; the packages it
 * already had are in bun's cache. Only a stall is retried: an install that fails (a lockfile that
 * doesn't match, say) ends the step at once with bun's own message and exit code.
 *
 *   bun scripts/ci-install.ts
 */
import { rm } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { Glob } from 'bun';

const ATTEMPTS = 3;
/* Three attempts fit in the steps' own limit of five minutes. */
const LIMIT_SECONDS = 90;
const root = fileURLToPath(new URL('..', import.meta.url));

/* Stops the attempt under way, with the packages' install scripts (its process group). */
let stop = () => {};
for (const signal of ['SIGINT', 'SIGTERM'] as const)
    process.on(signal, () => {
        stop();
        process.exit(1);
    });

for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
    const install = Bun.spawn([process.execPath, 'install', '--frozen-lockfile'], {
        cwd: root,
        stdio: ['ignore', 'inherit', 'inherit'],
        detached: true,
    });
    stop = () => process.kill(-install.pid, 'SIGKILL');
    let stalled = false;
    const limit = setTimeout(() => {
        stalled = true;
        stop();
    }, LIMIT_SECONDS * 1000);
    const code = await install.exited;
    clearTimeout(limit);
    stop = () => {};
    if (!stalled) process.exit(code);

    const what = `bun install was still running after ${LIMIT_SECONDS} seconds (attempt ${attempt} of ${ATTEMPTS})`;
    if (attempt === ATTEMPTS) {
        console.log(`::error::${what}.`);
        process.exit(1);
    }
    console.log(`::warning::${what}: trying again.`);
    // A package it was still copying may be there in part, which the next install could take as done.
    for (const pattern of ['node_modules', '{apps,packages}/*/node_modules'])
        for await (const path of new Glob(pattern).scan({ cwd: root, onlyFiles: false }))
            await rm(root + path, { recursive: true, force: true });
}
