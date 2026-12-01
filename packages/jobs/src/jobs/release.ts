import { indexnowEnv } from '@hushos/env/indexnow';
import { createLogger, sanitizeFailure } from '@hushos/logging';
import { createHash } from 'node:crypto';
import type { Job, PgBoss } from 'pg-boss';
import { queues, type JobPayloads } from '../client';

/*
 * Work that happens once per release. On start the worker sends release.published with the
 * build's commit (HUSHOS_RELEASE_SHA), and that job sends one job per task below, each in a
 * queue of its own, so a task's failure and retries are its own. Every job's id is derived
 * from the release and the queue, so a restart, a second worker or a retried fan-out cannot
 * run a task twice for one release (pg-boss refuses a job whose id it already holds). A task
 * must still be harmless to repeat: pg-boss forgets finished jobs after a while.
 *
 * To add a task: a queue and its payload in client.ts, its policy in ensureQueues, its name
 * in RELEASE_TASKS, and its handler registered in worker.ts.
 */

export const RELEASE_TASKS = [queues.releaseIndexNow] as const;

const RELEASE = /^[a-f0-9]{40}$/;

/* The release's commit, when this build has one; development workers have none. */
export function currentRelease(): string | null {
    const release = process.env.HUSHOS_RELEASE_SHA;
    return release && RELEASE.test(release) ? release : null;
}

/* A UUID (pg-boss's id type) that is the same for the same release and queue, every time. */
export function releaseJobId(release: string, queue: string): string {
    const hex = createHash('sha256').update(`${queue}:${release}`).digest('hex');
    return [
        hex.slice(0, 8),
        hex.slice(8, 12),
        `5${hex.slice(13, 16)}`,
        `${((parseInt(hex[16]!, 16) & 0x3) | 0x8).toString(16)}${hex.slice(17, 20)}`,
        hex.slice(20, 32),
    ].join('-');
}

export async function sendRelease(boss: PgBoss, release: string) {
    await boss.send(
        queues.releasePublished,
        { release },
        { id: releaseJobId(release, queues.releasePublished) },
    );
}

/* The fan-out: one job per task, for this release. */
export async function releasePublished(
    boss: PgBoss,
    job: Job<JobPayloads[typeof queues.releasePublished]>,
) {
    const { release } = job.data;
    for (const task of RELEASE_TASKS)
        await boss.send(task, { release }, { id: releaseJobId(release, task) });
    return { tasks: RELEASE_TASKS.length };
}

const TIMEOUT_MS = 10_000;
const ENDPOINT = 'https://api.indexnow.org/indexnow';

/* A failure worth trying again: the web app not on this release yet, a timeout, a 5xx. */
class Retry extends Error {}

/*
 * IndexNow: tells Bing, Yandex and the other IndexNow engines that the sitemap's pages may
 * have changed in this release, so a page that shipped is crawled within minutes rather than
 * whenever a crawler next comes by. It waits (by failing and being retried) until the web app
 * answers with this release, then reads that release's /sitemap.xml, with the release in the
 * query so no cache in front of the site can answer with the previous list. Only pages on
 * APP_ORIGIN are sent. Without INDEXNOW_KEY or APP_ORIGIN nothing is sent at all.
 */
export async function releaseIndexNow(job: Job<JobPayloads[typeof queues.releaseIndexNow]>) {
    const event = createLogger({ job: { id: job.id, queue: job.name } });
    const { release } = job.data;
    event.set({ release });
    try {
        const { INDEXNOW_KEY: key, APP_ORIGIN: origin } = indexnowEnv;
        if (!key || !origin) {
            event.set({ indexnow: 'off' });
            return { sent: 0 };
        }
        const signal = AbortSignal.timeout(TIMEOUT_MS);
        const ready = await fetch(`${origin}/api/ready`, { signal, cache: 'no-store' });
        const serving = ready.headers.get('x-hushos-release');
        if (serving !== release)
            throw new Retry(`The web app is serving ${serving ?? 'no release'}, not this one yet.`);

        const sitemap = await fetch(`${origin}/sitemap.xml?release=${release}`, {
            signal: AbortSignal.timeout(TIMEOUT_MS),
            cache: 'no-store',
        });
        if (!sitemap.ok) throw new Retry(`The sitemap answered ${sitemap.status}.`);
        const urlList = [...(await sitemap.text()).matchAll(/<loc>([^<]+)<\/loc>/g)]
            .map((match) => match[1]!.trim())
            .filter((url) => url === origin || url.startsWith(`${origin}/`));
        // The sitemap always lists the home page: none here means something answered in its place.
        if (urlList.length === 0) throw new Retry('The sitemap listed no pages on APP_ORIGIN.');

        const response = await fetch(ENDPOINT, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json; charset=utf-8' },
            body: JSON.stringify({
                host: new URL(origin).host,
                key,
                keyLocation: `${origin}/${key}.txt`,
                urlList,
            }),
            signal: AbortSignal.timeout(TIMEOUT_MS),
        });
        event.set({ indexnow: { status: response.status, urls: urlList.length } });
        // 200 and 202 both mean received. Too many requests or a server error may pass;
        // anything else (a key it can't verify, a URL it won't take) won't, so it isn't retried.
        if (response.status === 429 || response.status >= 500)
            throw new Retry(`IndexNow answered ${response.status}.`);
        if (response.status !== 200 && response.status !== 202) {
            event.warn('IndexNow refused the sitemap: not retried');
            return { sent: 0, refused: response.status };
        }
        return { sent: urlList.length };
    } catch (error) {
        event.set({ failure: sanitizeFailure(error) });
        if (error instanceof Retry) event.warn(error.message);
        else if (error instanceof Error) event.error(error);
        throw error;
    } finally {
        event.emit();
    }
}
