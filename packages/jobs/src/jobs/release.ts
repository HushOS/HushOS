import { indexnowEnv } from '@hushos/env/indexnow';
import { createLogger, sanitizeFailure } from '@hushos/logging';
import { createHash } from 'node:crypto';
import type { Job, PgBoss } from 'pg-boss';
import { queues, type JobPayloads } from '../client';
import { failed } from './failed';

/*
 * Work that happens once per release. On start the worker sends one job per release task that
 * is switched on, for the build's commit (HUSHOS_RELEASE_SHA), each in a queue of its own, so a
 * task's failure and retries are its own. A job's id is derived from the release and the
 * queue, so a restart or a second worker cannot run a task twice for one release (pg-boss
 * skips a job whose id it already holds). A task that is off sends nothing, so switching it on
 * and restarting the same release still runs it once. A task must still be harmless to
 * repeat: pg-boss forgets finished jobs after a while.
 *
 * To add a task: a queue and its payload in client.ts, its policy in ensureQueues, an entry
 * here with its handler. worker.ts only calls startReleaseTasks.
 */

/*
 * IndexNow runs only where both settings are present: such a worker queues the job and only such
 * a worker takes it, so a worker still without the key (during a change of settings) can't claim
 * the job and finish it as off, which would spend the release's one run.
 */
export function indexnowEnabled(): boolean {
    return Boolean(indexnowEnv.INDEXNOW_KEY && indexnowEnv.APP_ORIGIN);
}

type ReleaseTask = {
    queue: typeof queues.releaseIndexNow;
    enabled: () => boolean;
    run: (job: Job<{ release: string }>) => Promise<unknown>;
};

export const RELEASE_TASKS: ReleaseTask[] = [
    {
        queue: queues.releaseIndexNow,
        enabled: indexnowEnabled,
        run: (job) => releaseIndexNow(job),
    },
];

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

/*
 * On worker start: each release task that is on gets a consumer here and, when the build has a
 * release, its job for that release. A task that is off gets neither, so this worker can't take
 * a job another worker queued for it.
 */
export async function startReleaseTasks(
    boss: Pick<PgBoss, 'work' | 'send'>,
    release: string | null,
) {
    for (const task of RELEASE_TASKS) {
        if (!task.enabled()) continue;
        await boss.work<{ release: string }>(
            task.queue,
            { batchSize: 1, pollingIntervalSeconds: 10 },
            async ([job]) => {
                if (job) await task.run(job);
            },
        );
    }
    if (release) await sendReleaseTasks(boss, release);
}

/* One job per release task that is on, for this release. */
export async function sendReleaseTasks(boss: Pick<PgBoss, 'send'>, release: string) {
    for (const task of RELEASE_TASKS)
        if (task.enabled())
            await boss.send(task.queue, { release }, { id: releaseJobId(release, task.queue) });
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
        // Ready, and on this release: /api/ready names its release even when it answers 503.
        const ready = await fetch(`${origin}/api/ready`, {
            signal: AbortSignal.timeout(TIMEOUT_MS),
            cache: 'no-store',
        });
        const serving = ready.headers.get('x-hushos-release');
        if (serving !== release)
            throw new Retry(`The web app is serving ${serving ?? 'no release'}, not this one yet.`);
        if (!ready.ok)
            throw new Retry(`The web app is not ready: /api/ready answered ${ready.status}.`);

        const sitemap = await fetch(`${origin}/sitemap.xml?release=${release}`, {
            signal: AbortSignal.timeout(TIMEOUT_MS),
            cache: 'no-store',
        });
        if (!sitemap.ok) throw new Retry(`The sitemap answered ${sitemap.status}.`);
        // During a rolling deploy this request may reach a server still on the previous release.
        const listed = sitemap.headers.get('x-hushos-release');
        if (listed !== release)
            throw new Retry(`The sitemap came from ${listed ?? 'no release'}, not this one.`);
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
        // 200 and 202 both mean received. Too many requests or a server error may pass, and so
        // may a key IndexNow couldn't verify (403): its own fetch of the key file can reach a
        // server still on the previous settings mid-rollout. Anything else (a URL it won't
        // take) won't pass, so it isn't retried.
        if (response.status === 403 || response.status === 429 || response.status >= 500)
            throw new Retry(`IndexNow answered ${response.status}.`);
        if (response.status !== 200 && response.status !== 202) {
            event.warn('IndexNow refused the sitemap: not retried');
            return { sent: 0, refused: response.status };
        }
        return { sent: urlList.length };
    } catch (error) {
        if (!(error instanceof Retry)) throw failed(event, error);
        // Its message is ours.
        event.set({ failure: sanitizeFailure(error) });
        event.warn(error.message);
        throw error;
    } finally {
        event.emit();
    }
}
