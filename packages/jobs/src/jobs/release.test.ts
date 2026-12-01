import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

/*
 * The release tasks' decisions, with the network replaced: when IndexNow is sent, when it is
 * retried (by throwing, which pg-boss retries), and when a release's one run is spent.
 * Nothing here reaches a database or the internet.
 */
process.env.DATABASE_URL ??= 'postgresql://hushos:hushos@127.0.0.1:1/none';

const ORIGIN = 'https://drive.example';
const KEY = '5f1c0b9e7a2d4c8e93b6a1f0d7e24c58';
const RELEASE = 'a'.repeat(40);
const OLDER = 'b'.repeat(40);

type Answer = { status?: number; release?: string | null; body?: string };
let answers: { ready: Answer; sitemap: Answer; indexnow: Answer[] };
let requests: { url: string; body?: string }[];

function respond({ status = 200, release = RELEASE, body = '' }: Answer) {
    const headers = new Headers();
    if (release) headers.set('x-hushos-release', release);
    return new Response(body, { status, headers });
}

beforeEach(() => {
    requests = [];
    answers = {
        ready: {},
        sitemap: {
            body: `<urlset><url><loc>${ORIGIN}/</loc></url><url><loc>${ORIGIN}/pricing</loc></url><url><loc>https://elsewhere.example/x</loc></url></urlset>`,
        },
        indexnow: [{ status: 202 }],
    };
    vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
        const url = String(input);
        requests.push({ url, body: init?.body as string | undefined });
        if (url === `${ORIGIN}/api/ready`) return respond(answers.ready);
        if (url.startsWith(`${ORIGIN}/sitemap.xml`)) return respond(answers.sitemap);
        if (url === 'https://api.indexnow.org/indexnow')
            return respond({ ...(answers.indexnow.shift() ?? { status: 202 }), release: null });
        throw new Error(`unexpected fetch ${url}`);
    });
});

afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.resetModules();
});

async function load(env: { key?: string; origin?: string }) {
    vi.stubEnv('INDEXNOW_KEY', env.key ?? '');
    vi.stubEnv('APP_ORIGIN', env.origin ?? '');
    return import('./release');
}

const job = (release = RELEASE) =>
    ({ id: 'job', name: 'release.indexnow', data: { release } }) as never;

describe('release.indexnow', () => {
    test('sends only this site’s pages, with the key file named by the key', async () => {
        const { releaseIndexNow } = await load({ key: KEY, origin: ORIGIN });
        expect(await releaseIndexNow(job())).toEqual({ sent: 2 });
        const sent = JSON.parse(requests.at(-1)!.body!);
        expect(sent).toEqual({
            host: 'drive.example',
            key: KEY,
            keyLocation: `${ORIGIN}/${KEY}.txt`,
            urlList: [`${ORIGIN}/`, `${ORIGIN}/pricing`],
        });
        // The sitemap is asked for by release, past any cache in front of the site.
        expect(requests[1]!.url).toBe(`${ORIGIN}/sitemap.xml?release=${RELEASE}`);
    });

    test('a key IndexNow could not verify yet is retried, and the retry is accepted', async () => {
        answers.indexnow = [{ status: 403 }, { status: 202 }];
        const { releaseIndexNow } = await load({ key: KEY, origin: ORIGIN });
        await expect(releaseIndexNow(job())).rejects.toThrow('403');
        expect(await releaseIndexNow(job())).toEqual({ sent: 2 });
    });

    test('a URL IndexNow will not take is not retried, and counts as nothing sent', async () => {
        answers.indexnow = [{ status: 422 }];
        const { releaseIndexNow } = await load({ key: KEY, origin: ORIGIN });
        expect(await releaseIndexNow(job())).toEqual({ sent: 0, refused: 422 });
    });

    test('nothing is sent until the web app is ready on this very release', async () => {
        const { releaseIndexNow } = await load({ key: KEY, origin: ORIGIN });
        answers.ready = { release: OLDER };
        await expect(releaseIndexNow(job())).rejects.toThrow(OLDER);
        answers.ready = { status: 503 };
        await expect(releaseIndexNow(job())).rejects.toThrow('503');
        answers.ready = {};
        answers.sitemap = { ...answers.sitemap, release: OLDER };
        await expect(releaseIndexNow(job())).rejects.toThrow(OLDER);
        expect(requests.some((r) => r.url.includes('indexnow.org'))).toBe(false);
    });

    test('a sitemap with none of this site’s pages is retried, not sent empty', async () => {
        answers.sitemap = { body: '<html>a proxy’s page</html>' };
        const { releaseIndexNow } = await load({ key: KEY, origin: ORIGIN });
        await expect(releaseIndexNow(job())).rejects.toThrow('no pages');
        expect(requests.some((r) => r.url.includes('indexnow.org'))).toBe(false);
    });
});

describe('release tasks', () => {
    function fakeBoss() {
        const sent: { name: string; data: unknown; id: string }[] = [];
        return {
            sent,
            boss: {
                send: async (name: string, data: unknown, options: { id: string }) => {
                    sent.push({ name, data, id: options.id });
                    return options.id;
                },
            } as never,
        };
    }

    test('with IndexNow on, a release queues its task under an id fixed by the release', async () => {
        const { sendReleaseTasks, releaseJobId, indexnowEnabled } = await load({
            key: KEY,
            origin: ORIGIN,
        });
        expect(indexnowEnabled()).toBe(true);
        const first = fakeBoss();
        const second = fakeBoss();
        await sendReleaseTasks(first.boss, RELEASE);
        await sendReleaseTasks(second.boss, RELEASE);
        expect(first.sent).toEqual([
            {
                name: 'release.indexnow',
                data: { release: RELEASE },
                id: releaseJobId(RELEASE, 'release.indexnow'),
            },
        ]);
        // A restart asks for the same id, which pg-boss skips; another release gets its own.
        expect(second.sent[0]!.id).toBe(first.sent[0]!.id);
        expect(releaseJobId(OLDER, 'release.indexnow')).not.toBe(first.sent[0]!.id);
        expect(first.sent[0]!.id).toMatch(
            /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
        );
    });

    test('with IndexNow off, nothing is queued, so turning it on later still runs the release', async () => {
        for (const env of [{ origin: ORIGIN }, { key: KEY }, {}]) {
            const { sendReleaseTasks, indexnowEnabled, releaseIndexNow } = await load(env);
            expect(indexnowEnabled()).toBe(false);
            const { boss, sent } = fakeBoss();
            await sendReleaseTasks(boss, RELEASE);
            expect(sent).toEqual([]);
            // A job queued elsewhere and taken here anyway reaches nothing.
            expect(await releaseIndexNow(job())).toEqual({ sent: 0 });
            expect(requests).toEqual([]);
            vi.resetModules();
        }
    });
});

describe('worker start', () => {
    function fakeBoss() {
        const worked: string[] = [];
        const sent: string[] = [];
        return {
            worked,
            sent,
            boss: {
                work: async (name: string) => {
                    worked.push(name);
                    return name;
                },
                send: async (name: string) => {
                    sent.push(name);
                    return name;
                },
            } as never,
        };
    }

    test('a worker with IndexNow on takes its jobs and queues this release’s', async () => {
        const { startReleaseTasks } = await load({ key: KEY, origin: ORIGIN });
        const { boss, worked, sent } = fakeBoss();
        await startReleaseTasks(boss, RELEASE);
        expect(worked).toEqual(['release.indexnow']);
        expect(sent).toEqual(['release.indexnow']);
    });

    test('a worker without the key or the origin takes no IndexNow job, so it can’t spend one', async () => {
        for (const env of [{ origin: ORIGIN }, { key: KEY }, {}]) {
            const { startReleaseTasks } = await load(env);
            const { boss, worked, sent } = fakeBoss();
            await startReleaseTasks(boss, RELEASE);
            expect(worked, JSON.stringify(env)).toEqual([]);
            expect(sent, JSON.stringify(env)).toEqual([]);
            vi.resetModules();
        }
    });

    test('a build with no release still takes jobs, but queues none', async () => {
        const { startReleaseTasks } = await load({ key: KEY, origin: ORIGIN });
        const { boss, worked, sent } = fakeBoss();
        await startReleaseTasks(boss, null);
        expect(worked).toEqual(['release.indexnow']);
        expect(sent).toEqual([]);
    });
});
