/*
 * Downloads the images of the named compose services before `docker compose up` needs them, for the
 * GitHub workflows, where a registry now and then drops a download. Up to three times, with a pause
 * between; the third failure fails the step. Only the download is tried again: a service that
 * doesn't start still fails at once.
 *
 *   bun scripts/ci-images.ts db mailpit garage garage-init
 */
import { fileURLToPath } from 'node:url';

const ATTEMPTS = 3;
const PAUSE_SECONDS = 10;
const command = ['docker', 'compose', '-f', 'compose.yaml', '-f', 'compose.dev.yaml', 'pull'];

for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
    const pull = Bun.spawn([...command, ...process.argv.slice(2)], {
        cwd: fileURLToPath(new URL('..', import.meta.url)),
        stdio: ['ignore', 'inherit', 'inherit'],
    });
    if ((await pull.exited) === 0) process.exit(0);
    const what = `The images didn't download (attempt ${attempt} of ${ATTEMPTS})`;
    if (attempt === ATTEMPTS) {
        console.log(`::error::${what}.`);
        process.exit(1);
    }
    console.log(`::warning::${what}: trying again.`);
    await Bun.sleep(PAUSE_SECONDS * 1000);
}
