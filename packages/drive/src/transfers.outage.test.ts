import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { DriveApiError, type DriveApi } from './api';
import type { MemoryFile } from './transfers';
import { harness, fakeFile, fakeStash, node, settle, CHUNK } from './transfers.harness';

/*
 * An upload while nobody can be reached, though the browser says it is online: a Wi-Fi with no
 * internet behind it. HushOS and the store go away and come back separately (`line`); an upload
 * outlasts the first, however long, and a real fault still ends it with its own words.
 */

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

const MINUTE = 60_000;
const STEPS = ['allocateEpochs', 'beginUpload', 'uploadPartUrls', 'completeUpload'] as const;
type Step = (typeof STEPS)[number] | 'uploadState' | 'attachUpload';
/* As drive-api.ts says it of a `fetch` that threw. */
const noAnswer = () =>
    new DriveApiError('Failed to fetch', 'unavailable', 503, undefined, { unanswered: true });

function bench(options: Parameters<typeof harness>[0] = {}) {
    const line = {
        /* HushOS, and the store, out of reach. */
        server: false,
        store: false,
        /* What the store's side says then: nothing, or a network's own 511. */
        says: 0,
        /* The next answer of this step is lost: the server has done it. */
        loses: null as Step | null,
        /* What this step is answered with instead, for as long as it says. */
        refuses: null as null | ((step: Step, uploadId: unknown) => Error | null),
        /* The store takes nothing sent to this address: it ran out, or it means it. */
        turnsAway: (_url: string) => false,
        /* Called as a step is asked for. */
        asked: (_step: Step) => {},
    };
    const sent: number[] = [];
    const h = harness({
        random: () => 0.5,
        answers: () => !line.server,
        send: async (_objectId, index, url) => {
            sent.push(index);
            await settleIn(20);
            const refused = !line.store && line.turnsAway(url);
            if (refused)
                return {
                    ok: false,
                    status: 403,
                    retryable: false,
                    message: 'The store refused this part.',
                };
            if (line.store)
                return {
                    ok: false,
                    status: line.says,
                    retryable: true,
                    message: 'The connection dropped.',
                };
            return { ok: true, etag: `etag-${index}`, bytes: CHUNK + 16 };
        },
        ...options,
    });
    const counts = new Map<Step, number>();
    const api = h.api as unknown as Record<Step, (...args: unknown[]) => Promise<unknown>>;
    for (const step of [...STEPS, 'uploadState', 'attachUpload'] as const) {
        const real = api[step].bind(api);
        api[step] = async (...args) => {
            counts.set(step, (counts.get(step) ?? 0) + 1);
            line.asked(step);
            if (line.server) throw noAnswer();
            const refused = line.refuses?.(step, args[1]);
            if (refused) throw refused;
            const answer = await real(...args);
            if (line.loses !== step) return answer;
            line.loses = null;
            throw noAnswer();
        };
    }
    return {
        ...h,
        line,
        sent,
        /* How often a step was asked for. */
        count: (step: Step) => counts.get(step) ?? 0,
        out(is: boolean) {
            line.server = line.store = is;
        },
        add: (parts: number, name = 'file.bin') =>
            h.manager.enqueue([{ file: fakeFile(parts * CHUNK, name), parent: root }])[0]!,
    };
}
const root = node('root', null);
const settleIn = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

describe('an outage the browser doesn’t know of', () => {
    test('half an hour long, in the middle of a file: it goes on by itself, and sends nothing twice that arrived', async () => {
        const b = bench();
        const id = b.add(9);
        await settle(50);
        const before = b.item(id).partsDone;
        expect(before).toBeGreaterThan(0);
        b.out(true);
        await settle(30 * MINUTE);
        expect(b.item(id)).toMatchObject({ status: 'uploading', partsDone: before, error: null });
        // Each part on its way failed once; after that only HushOS was asked for, a minute apart at most.
        expect(b.sent.length).toBeLessThanOrEqual(before + 3);
        expect(b.questions.length).toBeLessThan(75);
        expect(b.reach.lost()).toBe(true);
        b.out(false);
        await settle(2 * MINUTE);
        expect(b.item(id).status).toBe('done');
        expect(b.server.completed).toEqual([{ id: 'up-1', parts: [1, 2, 3, 4, 5, 6, 7, 8, 9] }]);
        expect(b.sent.filter((index) => index === 0)).toHaveLength(1);
        // Nothing is asked for once nothing waits.
        const asked = b.questions.length;
        await settle(60 * MINUTE);
        expect(b.questions).toHaveLength(asked);
    });

    test('a queue behind it is not handed out meanwhile, and all of it goes after, three parts at a time', async () => {
        const b = bench();
        b.add(3, 'first.bin');
        await settle(10);
        b.out(true);
        const ids = Array.from({ length: 20 }, (_, i) => b.add(1, `f-${i}.bin`));
        await settle(20 * MINUTE);
        // Two go at once: the first, and the one beside it that found nobody there.
        expect(b.count('beginUpload') + b.count('allocateEpochs')).toBeLessThanOrEqual(4);
        expect(ids.filter((id) => b.item(id).status === 'queued').length).toBeGreaterThan(17);
        expect(ids.some((id) => b.item(id).status === 'failed')).toBe(false);
        b.out(false);
        await settle(2 * MINUTE);
        expect(ids.map((id) => b.item(id).status)).toEqual(Array(20).fill('done'));
        expect(b.peak()).toBeLessThanOrEqual(3);
    });

    test('files added while it lasts ask for nothing until it is over', async () => {
        const b = bench();
        b.add(9, 'first.bin');
        await settle(50);
        b.out(true);
        await settle(MINUTE);
        const asked = b.count('allocateEpochs');
        const ids = [b.add(1, 'second.bin'), b.add(1, 'third.bin')];
        await settle(20 * MINUTE);
        expect(ids.map((id) => b.item(id).status)).toEqual(['queued', 'queued']);
        expect(b.count('allocateEpochs')).toBe(asked);
        b.out(false);
        await settle(2 * MINUTE);
        expect(ids.map((id) => b.item(id).status)).toEqual(['done', 'done']);
    });

    test('a file added while a download waits it out goes once it is over', async () => {
        const b = bench();
        b.out(true);
        void b.reach.wait(() => true);
        await settle(MINUTE);
        expect(b.reach.lost()).toBe(true);
        const id = b.add(1);
        await settle(5 * MINUTE);
        expect(b.item(id).status).toBe('queued');
        b.out(false);
        await settle(2 * MINUTE);
        expect(b.item(id).status).toBe('done');
    });

    test.each(STEPS)('beginning right at %s: waited out, and done once', async (step) => {
        const b = bench({ firstUrls: 1 });
        b.line.asked = (asked) => {
            if (asked === step && !b.questions.length) b.out(true);
        };
        const id = b.add(2);
        await settle(20 * MINUTE);
        expect(b.item(id).error).toBeNull();
        expect(['preparing', 'uploading', 'completing']).toContain(b.item(id).status);
        b.out(false);
        await settle(2 * MINUTE);
        expect(b.item(id).status).toBe('done');
        expect(b.server.completed).toHaveLength(1);
        expect(b.server.uploads.size).toBe(1);
    });

    test('a paused file asks for nothing, and goes on where it was once told to', async () => {
        const b = bench();
        const id = b.add(12);
        await settle(50);
        b.out(true);
        await settle(5 * MINUTE);
        await b.manager.pause(id);
        expect(b.reach.lost()).toBe(false);
        const asked = b.questions.length;
        await settle(60 * MINUTE);
        expect(b.questions).toHaveLength(asked);
        const { partsDone } = b.item(id);
        await b.manager.resume(id);
        await settle(5 * MINUTE);
        expect(b.item(id)).toMatchObject({ status: 'uploading', partsDone });
        b.out(false);
        await settle(2 * MINUTE);
        expect(b.item(id).status).toBe('done');
        expect(b.server.uploads.size).toBe(1);
    });

    test('paused while it was being prepared, it is held, asks for nothing, and goes on', async () => {
        const b = bench();
        b.out(true);
        const id = b.add(2);
        await settle(5 * MINUTE);
        await b.manager.pause(id);
        expect(b.reach.lost()).toBe(false);
        const asked = b.questions.length;
        await settle(60 * MINUTE);
        expect(b.questions).toHaveLength(asked);
        expect(b.item(id).status).toBe('paused');
        b.out(false);
        await settle(5 * MINUTE);
        // The line is back, and it is still the person's to go on with.
        expect(b.item(id).status).toBe('paused');
        await b.manager.resume(id);
        await settle(MINUTE);
        expect(b.item(id).status).toBe('done');
    });

    test.each([
        ['cancelled', (b: ReturnType<typeof bench>, id: string) => b.manager.cancel(id)],
        ['signed out', (b: ReturnType<typeof bench>) => b.manager.forgetAll()],
        ['signed out in another tab', (b: ReturnType<typeof bench>) => b.manager.releaseAll()],
        ['locked', async (b: ReturnType<typeof bench>) => b.manager.deviceLocked()],
    ])('%s meanwhile: HushOS is asked for no more', async (_how, end) => {
        for (const parts of [12, 1]) {
            const b = bench();
            if (parts === 1) b.out(true);
            const id = b.add(parts);
            await settle(50);
            b.out(true);
            await settle(5 * MINUTE);
            expect(b.reach.lost()).toBe(true);
            void end(b, id);
            await settle(1);
            expect(b.reach.lost()).toBe(false);
            const asked = b.questions.length;
            await settle(60 * MINUTE);
            expect(b.questions).toHaveLength(asked);
        }
    });

    test('locked before it is known how HushOS stands: it isn’t asked for after', async () => {
        let hear!: (there: boolean) => void;
        const b = bench({ answers: () => new Promise<boolean>((resolve) => (hear = resolve)) });
        const id = b.add(12);
        await settle(50);
        b.out(true);
        await settle(1_000);
        expect(b.questions).toHaveLength(1);
        b.manager.deviceLocked();
        hear(false);
        await settle(60 * MINUTE);
        expect(b.questions).toHaveLength(1);
        expect(b.item(id).status).toBe('paused');
    });

    test('locked while its begin was out, which then has no answer: the same', async () => {
        const b = bench();
        const api = b.api as unknown as DriveApi;
        let drop!: () => void;
        api.beginUpload = () =>
            new Promise((_, reject) => {
                drop = () => reject(noAnswer());
            });
        const id = b.add(2);
        await settle(100);
        b.out(true);
        b.manager.deviceLocked();
        drop();
        await settle(60 * MINUTE);
        expect(b.questions).toHaveLength(0);
        expect(b.item(id)).toMatchObject({
            status: 'paused',
            error: 'Unlock this device to continue.',
        });
    });

    test('locked while a part’s address was out, which then has no answer: the same', async () => {
        const b = bench({ firstUrls: 1 });
        const api = b.api as unknown as DriveApi;
        let drop: (() => void) | null = null;
        api.uploadPartUrls = () =>
            new Promise((_, reject) => {
                drop = () => reject(noAnswer());
            });
        const id = b.add(2);
        await settle(100);
        expect(drop).not.toBeNull();
        b.out(true);
        b.manager.deviceLocked();
        drop!();
        await settle(60 * MINUTE);
        expect(b.questions).toHaveLength(0);
        expect(b.item(id)).toMatchObject({
            status: 'paused',
            error: 'Unlock this device to continue.',
        });
    });

    test('locked meanwhile, it says what to do and goes on after, from the parts that arrived', async () => {
        const b = bench();
        const id = b.add(12);
        await settle(50);
        b.out(true);
        await settle(5 * MINUTE);
        b.manager.deviceLocked();
        await settle(1);
        expect(b.item(id)).toMatchObject({
            status: 'paused',
            error: 'Unlock this device to continue.',
        });
        // Unlocked before the line is back.
        void b.manager.resume(id);
        await settle(5 * MINUTE);
        expect(b.item(id).status).toBe('preparing');
        b.out(false);
        await settle(2 * MINUTE);
        expect(b.item(id).status).toBe('done');
        expect(b.sent.filter((index) => index === 0)).toHaveLength(1);
    });

    test('an editor’s save hears of it at once', async () => {
        const b = bench({
            openNodes: async () => ({ parent: root, replaces: file }),
        });
        b.out(true);
        const [id] = b.manager.enqueue([
            {
                file: fakeFile(CHUNK),
                parent: root,
                replaces: file,
                produced: { startedFrom: 'v1', editSession: { id: 's', amends: null } },
            },
        ]);
        await settle(1_000);
        expect(b.item(id!).status).toBe('failed');
        expect(b.questions).toHaveLength(0);
    });
    test('one whose save had begun has its tries and no more', async () => {
        const b = bench({ openNodes: async () => ({ parent: root, replaces: file }) });
        const [id] = b.manager.enqueue([
            {
                file: fakeFile(3 * CHUNK),
                parent: root,
                replaces: file,
                produced: { startedFrom: 'v1', editSession: { id: 's', amends: null } },
            },
        ]);
        await settle(5);
        expect(b.item(id!).status).toBe('uploading');
        b.out(true);
        await settle(5 * MINUTE);
        expect(b.item(id!)).toMatchObject({
            status: 'failed',
            error: 'The connection dropped.',
        });
        expect(b.questions).toHaveLength(0);
    });
    const file = {
        ...node('n-1'),
        kind: 'file' as const,
        currentVersion: { id: 'v1' } as never,
    };

    test('Retry while it lasts keeps every part that arrived', async () => {
        const b = bench();
        const id = b.add(12);
        await settle(50);
        // The store fails it first, HushOS being there.
        b.line.store = true;
        await settle(5 * MINUTE);
        expect(b.item(id).status).toBe('failed');
        const { partsDone } = b.item(id);
        expect(partsDone).toBeGreaterThan(0);
        b.out(true);
        void b.manager.retry(id);
        await settle(20 * MINUTE);
        expect(b.item(id)).toMatchObject({ partsDone, error: null });
        expect(b.item(id).status).not.toBe('failed');
        b.out(false);
        await settle(2 * MINUTE);
        expect(b.item(id).status).toBe('done');
        expect(b.server.uploads.size).toBe(1);
        expect(b.sent.filter((index) => index === 0)).toHaveLength(1);
    });
});

describe('a fault, HushOS being there', () => {
    test('the store alone out of reach: it ends after its tries, in minutes, and says so', async () => {
        const b = bench();
        const id = b.add(3);
        b.line.store = true;
        await settle(5 * MINUTE);
        expect(b.item(id)).toMatchObject({ status: 'failed', error: 'The connection dropped.' });
        expect(b.sent.filter((index) => index === 0)).toHaveLength(3);
        const asked = b.questions.length;
        await settle(60 * MINUTE);
        expect(b.questions).toHaveLength(asked);
    });

    const down = () => new DriveApiError('HushOS is having trouble.', 'unavailable', 502);
    test.each(STEPS)('a server in trouble at %s costs a try each time', async (step) => {
        const b = bench({ firstUrls: 1 });
        let failures = 2;
        b.line.refuses = (asked) => (asked === step && failures-- > 0 ? down() : null);
        const id = b.add(2);
        await settle(MINUTE);
        expect(b.item(id).status).toBe('done');
        failures = Infinity;
        const other = b.add(2, 'other.bin');
        await settle(5 * MINUTE);
        expect(b.item(other)).toMatchObject({ status: 'failed', error: down().message });
        // It answered, so nobody asks whether it is there.
        expect(b.questions).toHaveLength(0);
    });

    test.each([
        [401, 'forbidden'],
        [402, 'over-quota'],
        [403, 'forbidden'],
        [409, 'frozen'],
        [410, 'not-found'],
        [426, 'unsupported'],
    ] as const)('a refusal (%i) is asked for once', async (status, code) => {
        for (const step of STEPS) {
            const b = bench({ firstUrls: 1 });
            const refusal = new DriveApiError('No.', code, status);
            b.line.refuses = (asked) => (asked === step ? refusal : null);
            const id = b.add(2);
            await settle(5 * MINUTE);
            expect(b.item(id)).toMatchObject({ status: 'failed', error: 'No.' });
            expect(b.count(step)).toBe(1);
        }
    });

    test('a network that wants signing in to answers for the store as well (511): it waits', async () => {
        const b = bench();
        b.line.says = 511;
        const id = b.add(9);
        await settle(50);
        b.out(true);
        await settle(30 * MINUTE);
        expect(b.item(id)).toMatchObject({ status: 'uploading', error: null });
        b.out(false);
        await settle(2 * MINUTE);
        expect(b.item(id).status).toBe('done');
    });

    test('a part that fails late, its upload over by then, has HushOS asked for no more', async () => {
        for (const removed of [false, true]) {
            const late: (() => void)[] = [];
            const dropped = {
                ok: false as const,
                status: 0,
                retryable: true,
                message: 'The connection dropped.',
            };
            const b = bench({
                answers: () => false,
                send: (_objectId, index) =>
                    index === 0
                        ? Promise.resolve({
                              ok: false as const,
                              status: 400,
                              retryable: false,
                              message: 'Refused.',
                          })
                        : new Promise((resolve) => late.push(() => resolve(dropped))),
            });
            const id = b.add(3);
            await settle(50);
            expect(b.item(id)).toMatchObject({ status: 'failed', error: 'Refused.' });
            expect(late).toHaveLength(2);
            if (removed) b.manager.remove(id);
            for (const fail of late) fail();
            await settle(60 * MINUTE);
            expect(b.questions).toHaveLength(0);
            expect(b.reach.lost()).toBe(false);
        }
    });

    test('asked to wait before more addresses, no part of the file asks meanwhile', async () => {
        const asked: number[] = [];
        const b = bench({
            firstUrls: 3,
            // One after the other, so each frees its place at another moment.
            send: async (_objectId, index) => {
                await settleIn(1_000 * (index + 1));
                return { ok: true, etag: `etag-${index}`, bytes: CHUNK + 16 };
            },
        });
        b.line.refuses = (step) => {
            if (step !== 'uploadPartUrls') return null;
            asked.push(Date.now());
            if (asked.length > 1) return null;
            return new DriveApiError('Too many.', 'unavailable', 429, undefined, {
                retryAfterMs: 90_000,
            });
        };
        const id = b.add(9);
        await settle(5 * MINUTE);
        expect(b.item(id).status).toBe('done');
        expect(asked[1]! - asked[0]!).toBeGreaterThanOrEqual(90_000);
    });

    test('paused and resumed within that rest, however often, it spends no try and asks nothing', async () => {
        const asked: number[] = [];
        const b = bench({ firstUrls: 3 });
        b.line.refuses = (step) => {
            if (step !== 'uploadPartUrls') return null;
            asked.push(Date.now());
            if (asked.length > 1) return null;
            return new DriveApiError('Too many.', 'unavailable', 429, undefined, {
                retryAfterMs: 90_000,
            });
        };
        const id = b.add(9);
        await settle(5_000);
        expect(asked).toHaveLength(1);
        for (let n = 0; n < 10; n++) {
            await b.manager.pause(id);
            await settle(1_000);
            await b.manager.resume(id);
            await settle(2_000);
            expect(b.item(id)).toMatchObject({ status: 'uploading', error: null });
        }
        expect(asked).toHaveLength(1);
        await settle(2 * MINUTE);
        expect(b.item(id).status).toBe('done');
        expect(asked).toHaveLength(2);
        expect(asked[1]! - asked[0]!).toBeGreaterThanOrEqual(90_000);
    });

    test('paused for the whole of that rest, nothing is asked until it goes on', async () => {
        const b = bench({ firstUrls: 3 });
        b.line.refuses = (step) =>
            step === 'uploadPartUrls' && b.count(step) === 1
                ? new DriveApiError('Too many.', 'unavailable', 429, undefined, {
                      retryAfterMs: 90_000,
                  })
                : null;
        const id = b.add(9);
        await settle(5_000);
        await b.manager.pause(id);
        await settle(60 * MINUTE);
        expect(b.count('uploadPartUrls')).toBe(1);
        await b.manager.resume(id);
        await settle(MINUTE);
        expect(b.item(id).status).toBe('done');
    });

    test('asked to wait, it waits as long as it was told', async () => {
        const b = bench({ firstUrls: 1 });
        for (const step of ['beginUpload', 'uploadPartUrls'] as const) {
            const at: number[] = [];
            b.line.asked = (asked) => {
                if (asked === step) at.push(Date.now());
            };
            b.line.refuses = (asked) =>
                asked === step && at.length === 1
                    ? new DriveApiError('Too many.', 'unavailable', 429, undefined, {
                          retryAfterMs: 90_000,
                      })
                    : null;
            const id = b.add(2, `${step}.bin`);
            await settle(5 * MINUTE);
            expect(b.item(id).status).toBe('done');
            expect(at[1]! - at[0]!).toBe(90_000);
        }
    });

    test('addresses that ran out in it are asked for once more, whatever this device’s clock says', async () => {
        const b = bench();
        const id = b.add(9);
        await settle(50);
        const { partsDone } = b.item(id);
        b.out(true);
        await settle(30 * MINUTE);
        // This device takes them to be good for longer still; the store has let them go.
        b.line.turnsAway = (url) => !url.endsWith('?again');
        b.out(false);
        await settle(2 * MINUTE);
        expect(partsDone).toBeGreaterThan(0);
        expect(b.item(id)).toMatchObject({ status: 'done', partsDone: 9 });
        expect(b.server.uploads.size).toBe(1);
    });

    test('addresses that ran out for several parts at once, the later part heard first', async () => {
        const from: unknown[] = [];
        const b = bench({
            // The third part's refusal comes first; the other two find its request already out.
            send: async (_objectId, index, url) => {
                await settleIn(index === 2 ? 10 : 20);
                if (url.endsWith('?again'))
                    return { ok: true, etag: `etag-${index}`, bytes: CHUNK + 16 };
                return { ok: false, status: 403, retryable: false, message: 'Refused.' };
            },
            urlsHold: () => settleIn(500),
        });
        const api = b.api as unknown as DriveApi;
        const urls = api.uploadPartUrls.bind(api);
        api.uploadPartUrls = (ws, upload, part, count) => {
            from.push(part);
            return urls(ws, upload, part, count);
        };
        const id = b.add(3);
        await settle(MINUTE);
        expect(b.item(id)).toMatchObject({ status: 'done', error: null });
        expect(from).toEqual([3, 1]);
    });

    test('paused while a part waits for another’s addresses, it asks for no more, and stays paused', async () => {
        const holds: (() => void)[] = [];
        const b = bench({
            send: async (_objectId, index, url) => {
                await settleIn(index === 2 ? 10 : 20);
                if (url.endsWith('?again'))
                    return { ok: true, etag: `etag-${index}`, bytes: CHUNK + 16 };
                return { ok: false, status: 403, retryable: false, message: 'Refused.' };
            },
            urlsHold: () =>
                holds.length ? Promise.resolve() : new Promise((resolve) => holds.push(resolve)),
        });
        const id = b.add(3);
        await settle(500);
        expect(holds).toHaveLength(1);
        await b.manager.pause(id);
        let refuse = true;
        b.line.refuses = (step) =>
            refuse && step === 'uploadPartUrls' ? new DriveApiError('No.', 'forbidden', 403) : null;
        holds[0]!();
        await settle(MINUTE);
        expect(b.item(id)).toMatchObject({ status: 'paused', error: null });
        expect(b.count('uploadPartUrls')).toBe(1);
        refuse = false;
        await b.manager.resume(id);
        await settle(MINUTE);
        expect(b.item(id).status).toBe('done');
    });

    test.each([
        ['an address', 'uploadPartUrls'],
        ['a part', 'send'],
    ])('refused %s only after it was paused, it stays paused and goes on', async (_name, step) => {
        const late: (() => void)[] = [];
        const once = () =>
            late.length ? Promise.resolve() : new Promise<void>((resolve) => late.push(resolve));
        const events: string[] = [];
        const b = bench({
            firstUrls: step === 'send' ? 9 : 1,
            ...(step === 'send' && {
                send: async (_objectId: string, index: number) => {
                    if (index !== 1 || late.length)
                        return { ok: true, etag: `etag-${index}`, bytes: CHUNK + 16 };
                    await once();
                    return { ok: false, status: 400, retryable: false, message: 'Refused.' };
                },
            }),
            onEvent: (event) => events.push(event.type),
        });
        if (step !== 'send') {
            const api = b.api as unknown as DriveApi;
            const urls = api.uploadPartUrls.bind(api);
            api.uploadPartUrls = async (...args) => {
                if (late.length) return urls(...args);
                await once();
                throw new DriveApiError('No.', 'forbidden', 403);
            };
        }
        const id = b.add(3);
        await settle(500);
        expect(late).toHaveLength(1);
        await b.manager.pause(id);
        late[0]!();
        await settle(MINUTE);
        expect(b.item(id)).toMatchObject({ status: 'paused', error: null });
        expect(events).not.toContain('failed');
        await b.manager.resume(id);
        await settle(MINUTE);
        expect(b.item(id).status).toBe('done');
    });

    test.each([
        ['paused by then, it keeps its room', false, []],
        ['failed by then, it gives its room back and keeps its reason', true, ['up-1']],
    ])(
        'refused addresses because the folder is no longer theirs: %s',
        async (_name, fails, aborted) => {
            const events: string[] = [];
            let refuse!: () => void;
            const b = bench({
                firstUrls: 2,
                send: async (_objectId, index) => {
                    await settleIn(100);
                    if (fails && index === 1)
                        return { ok: false, status: 400, retryable: false, message: 'Refused.' };
                    return { ok: true, etag: `etag-${index}`, bytes: CHUNK + 16 };
                },
                onEvent: (event) => events.push(event.type),
            });
            (b.api as unknown as DriveApi).uploadPartUrls = async () => {
                await new Promise<void>((resolve) => (refuse = resolve));
                throw new DriveApiError('No.', 'forbidden', 403);
            };
            const id = b.add(3);
            await settle(50);
            if (!fails) await b.manager.pause(id);
            await settle(1_000);
            const before = b.item(id);
            expect(before.status).toBe(fails ? 'failed' : 'paused');
            refuse();
            await settle(MINUTE);
            expect(b.server.aborted).toEqual(aborted);
            expect(b.item(id)).toMatchObject({ status: before.status, error: before.error });
            expect(events.filter((type) => type === 'failed')).toHaveLength(fails ? 1 : 0);
        },
    );

    test('an upload that failed is told so once, and a changed file found later doesn’t start it over', async () => {
        const holds: (() => void)[] = [];
        const events: string[] = [];
        let again = false;
        const b = bench({
            digest: (file, index) => (again && index === 1 ? 'changed' : `d-${file.name}-${index}`),
            encryptHold: (index) =>
                again && index === 1
                    ? new Promise<void>((resolve) => holds.push(resolve))
                    : undefined,
            send: async (_objectId, index) => {
                if (index === 1 && !again) {
                    again = true;
                    return { ok: false, status: 503, retryable: true, message: 'In trouble.' };
                }
                await settleIn(5_000);
                return { ok: false, status: 400, retryable: false, message: 'Refused.' };
            },
            onEvent: (event) => events.push(event.type),
        });
        const id = b.add(3);
        await settle(4_000);
        expect(holds).toHaveLength(1);
        await settle(4_000);
        expect(b.item(id)).toMatchObject({ status: 'failed', error: 'Refused.' });
        holds[0]!();
        await settle(MINUTE);
        expect(b.item(id)).toMatchObject({ status: 'failed', error: 'Refused.' });
        expect(events.filter((type) => type === 'failed')).toHaveLength(1);
        expect(b.count('beginUpload')).toBe(1);
    });

    test('an address that never comes ends it, and says so', async () => {
        const b = bench({ firstUrls: 1 });
        const api = b.api as unknown as DriveApi;
        let asked = 0;
        api.uploadPartUrls = async () => {
            asked++;
            return { parts: [], urlExpiresAt: new Date(Date.now() + 60 * MINUTE).toISOString() };
        };
        const id = b.add(3);
        await settle(5 * MINUTE);
        expect(b.item(id)).toMatchObject({
            status: 'failed',
            error: 'No upload URL for this part.',
        });
        expect(asked).toBeLessThan(5);
    });

    test('a store that refuses a new address too means it: it ends, and says so', async () => {
        const b = bench();
        b.line.turnsAway = () => true;
        const id = b.add(1);
        await settle(MINUTE);
        expect(b.item(id)).toMatchObject({
            status: 'failed',
            error: 'The store refused this part.',
        });
        expect(b.sent).toEqual([0, 0]);
        expect(b.count('uploadPartUrls')).toBe(1);
    });

    test('told to come back in hours, it ends', async () => {
        const b = bench();
        b.line.refuses = () =>
            new DriveApiError('Too many today.', 'unavailable', 429, undefined, {
                retryAfterMs: 6 * 60 * MINUTE,
            });
        const id = b.add(1);
        await settle(1_000);
        expect(b.item(id)).toMatchObject({ status: 'failed', error: 'Too many today.' });
    });
});

describe('an answer that was lost', () => {
    /* As the server: a begin it has made is answered with the upload it made of it (packages/db). */
    function knowsItsBegins(b: ReturnType<typeof bench>) {
        const api = b.api as unknown as DriveApi;
        const made = new Map<string, { asked: string; answer: ReturnType<typeof begin> }>();
        const begin = api.beginUpload.bind(api);
        api.beginUpload = async (workspaceId, input) => {
            const asked = JSON.stringify(input);
            const known = made.get(input.versionId);
            if (known && known.asked !== asked)
                throw new DriveApiError('An item with this id already exists.', 'conflict', 409);
            if (known) return known.answer;
            const lost = b.line.loses === 'beginUpload';
            b.line.loses = null;
            const answer = begin(workspaceId, input);
            made.set(input.versionId, { asked, answer });
            await answer;
            if (lost) throw noAnswer();
            return answer;
        };
    }

    test('a begin’s: asked again word for word, it is the same upload', async () => {
        const b = bench();
        knowsItsBegins(b);
        b.line.loses = 'beginUpload';
        const id = b.add(2);
        await settle(MINUTE);
        expect(b.item(id).status).toBe('done');
        expect(b.server.uploads.size).toBe(1);
    });

    test('a begin’s, and the device locked before it was asked again: a new upload, not a taken id', async () => {
        const b = bench();
        knowsItsBegins(b);
        b.line.asked = (step) => {
            if (step === 'beginUpload' && !b.server.begins.length) b.line.loses = 'beginUpload';
        };
        const add = b.add(2);
        await settle(0);
        expect(b.server.begins).toHaveLength(1);
        b.out(true);
        await settle(MINUTE);
        b.manager.deviceLocked();
        await settle(1);
        expect(b.item(add).status).toBe('paused');
        b.out(false);
        await b.manager.resume(add);
        await settle(MINUTE);
        expect(b.item(add).status).toBe('done');
        const [first, last] = [b.server.begins[0]!, b.server.begins.at(-1)!];
        expect(last.versionId).not.toBe(first.versionId);
        expect(last.objectId).not.toBe(first.objectId);
    });

    /* A copy's bytes go with a lock, so its Retry comes back through its stash and keeps its ids. */
    test.each([
        ['lands under new ids', false],
        ['ends the second time it is told so', true],
    ])(
        'a copy’s, which then failed and was locked, and the server let go of it: one Retry %s',
        async (_how, always) => {
            const stash = fakeStash();
            const bytes = new Uint8Array(CHUNK);
            stash.bytes.set('copy-1', bytes);
            let locking = false;
            const b = bench({
                stash,
                hashHold: () => {
                    if (locking) throw new Error('Your account was locked. Please try again.');
                    return undefined;
                },
            });
            const api = b.api as unknown as DriveApi;
            const begin = api.beginUpload.bind(api);
            const used = new Set<string>();
            const after: string[] = [];
            let letGo = false;
            api.beginUpload = async (workspaceId, input) => {
                const taken = letGo && (always || used.has(input.objectId));
                used.add(input.objectId);
                if (letGo) after.push(input.objectId);
                if (taken)
                    throw new DriveApiError(
                        'An item with this id already exists.',
                        'conflict',
                        409,
                    );
                if (!letGo) throw noAnswer();
                return begin(workspaceId, input);
            };
            const file: MemoryFile = {
                kind: 'memory',
                name: 'copy.bin',
                size: CHUNK,
                type: '',
                lastModified: 0,
                parts: [bytes.slice()],
            };
            const [id] = b.manager.enqueue([
                { file, parent: root, origin: 'copy', stash: 'copy-1' },
            ]);
            await settle(5 * MINUTE);
            expect(b.item(id!).status).toBe('failed');
            const [old] = used;
            expect(used.size).toBe(1);
            // Another upload meets the lock, and the copy's bytes go with the worker.
            locking = true;
            b.add(1, 'other.bin');
            await settle(1_000);
            b.lockWorker();
            locking = false;
            letGo = true;
            await b.manager.retry(id!);
            await settle(MINUTE);
            // Its old ids once, then new ones once, whatever the answer to those.
            expect(after).toHaveLength(2);
            expect(after[0]).toBe(old);
            expect(after[1]).not.toBe(old);
            expect(b.item(id!)).toMatchObject(
                always
                    ? { status: 'failed', error: 'An item with this id already exists.' }
                    : { status: 'done', error: null },
            );
        },
    );

    test('an id that is taken with no begin lost stays a refusal', async () => {
        const b = bench();
        b.line.refuses = (step) =>
            step === 'beginUpload' ? new DriveApiError('Taken.', 'conflict', 409) : null;
        const id = b.add(1);
        await settle(5 * MINUTE);
        expect(b.item(id)).toMatchObject({ status: 'failed', error: 'Taken.' });
        expect(b.count('beginUpload')).toBe(1);
    });

    test('a network’s own JSON in a completion’s place is none', async () => {
        const b = bench();
        const api = b.api as unknown as DriveApi;
        const finish = api.completeUpload.bind(api);
        let there = false;
        api.completeUpload = (async (...args: Parameters<typeof finish>) =>
            there ? finish(...args) : { status: 'offline' }) as typeof finish;
        const id = b.add(2);
        await settle(5);
        b.line.server = true;
        await settle(10 * MINUTE);
        expect(b.item(id).status).toBe('completing');
        expect(b.published).toEqual([]);
        expect(b.journal.entries.size).toBe(1);
        b.line.server = false;
        there = true;
        await settle(2 * MINUTE);
        expect(b.item(id).status).toBe('done');
        expect(b.published).toEqual(['n']);
    });

    test('a completion’s: asked again, it is one file', async () => {
        const b = bench();
        b.line.loses = 'completeUpload';
        const id = b.add(2);
        await settle(MINUTE);
        expect(b.item(id).status).toBe('done');
        expect(b.count('completeUpload')).toBe(2);
        expect(b.published).toEqual(['n']);
    });
});

describe('what the server let go of meanwhile', () => {
    const expired = () => new DriveApiError('This upload expired.', 'expired', 409);
    /* An outage in the middle of a file, past the end the server gave it. */
    async function outlived(b: ReturnType<typeof bench>, id: string) {
        await settle(50);
        b.out(true);
        await settle(2 * 60 * MINUTE);
        const upload = [...b.server.uploads.values()].at(-1)!;
        upload.expiresAt = new Date(Date.now() - 1).toISOString();
        const over = [...b.server.uploads.keys()].at(-1)!;
        b.line.refuses = (step) =>
            (step === 'uploadPartUrls' || step === 'completeUpload') &&
            [...b.server.uploads.keys()].at(-1) === over
                ? expired()
                : null;
        b.out(false);
        return id;
    }

    /* The server lets go of every upload before its second part. */
    const everyEnd = (b: ReturnType<typeof bench>) => (step: Step, uploadId: unknown) => {
        if (step !== 'uploadPartUrls') return null;
        b.server.uploads.get(uploadId as string)!.expiresAt = new Date(
            Date.now() - 1,
        ).toISOString();
        return expired();
    };

    test('one that had nothing on its way when it began starts over as well', async () => {
        const b = bench();
        const first = b.add(12, 'first.bin');
        await settle(5);
        const id = b.add(2, 'second.bin');
        await settle(5);
        expect(b.item(id)).toMatchObject({ status: 'uploading', partsDone: 0 });
        expect(b.item(first).status).toBe('uploading');
        b.out(true);
        await settle(2 * 60 * MINUTE);
        b.server.uploads.get('up-2')!.expiresAt = new Date(Date.now() - 1).toISOString();
        b.line.refuses = (step, uploadId) =>
            step === 'completeUpload' && uploadId === 'up-2' ? expired() : null;
        b.out(false);
        await settle(5 * MINUTE);
        expect([b.item(first).status, b.item(id).status]).toEqual(['done', 'done']);
        expect(b.server.uploads.size).toBe(3);
    });

    test('it starts over by itself, once for each outage', async () => {
        const b = bench();
        const id = await outlived(b, b.add(9));
        await settle(5 * MINUTE);
        expect(b.item(id).status).toBe('done');
        expect(b.server.uploads.size).toBe(2);
        expect(b.server.aborted).toEqual(['up-1']);

        // The second time round with no outage since: its end, as it always was.
        const c = bench({ firstUrls: 1 });
        const other = await outlived(c, c.add(9));
        c.line.refuses = everyEnd(c);
        await settle(30 * MINUTE);
        expect(c.item(other)).toMatchObject({ status: 'failed', error: 'This upload expired.' });
        expect(c.server.uploads.size).toBe(2);
    });

    test.each(['cancelled', 'expired'])(
        'Retry of one that was %s there begins with ids never used',
        async (how) => {
            const b = bench();
            const id = b.add(12);
            await settle(50);
            b.line.store = true;
            await settle(5 * MINUTE);
            expect(b.item(id).status).toBe('failed');
            const upload = b.server.uploads.get('up-1')!;
            if (how === 'cancelled') upload.status = 'aborted';
            else upload.expiresAt = new Date(Date.now() - 1).toISOString();
            b.line.store = false;
            await b.manager.retry(id);
            await settle(MINUTE);
            expect(b.item(id).status).toBe('done');
            const [first, again] = b.server.begins;
            expect(b.server.begins).toHaveLength(2);
            expect(again!.objectId).not.toBe(first!.objectId);
            expect(again!.versionId).not.toBe(first!.versionId);
            expect(again!.node.id).not.toBe(first!.node.id);
        },
    );

    test('its end was sent, and the file deleted since: it is not made again', async () => {
        const b = bench();
        b.line.asked = (step) => {
            if (step === 'completeUpload' && !b.questions.length) b.out(true);
        };
        const id = b.add(2);
        await settle(5 * MINUTE);
        expect(b.item(id).status).toBe('completing');
        b.line.refuses = (step) =>
            step === 'completeUpload' || step === 'uploadState'
                ? new DriveApiError('This upload is gone.', 'not-found', 404)
                : null;
        b.out(false);
        await settle(5 * MINUTE);
        expect(b.item(id)).toMatchObject({ status: 'failed', error: 'This upload is gone.' });
        expect(b.count('beginUpload')).toBe(1);
    });

    test.each(['paused', 'cancelled'])('%s while it was about to, it doesn’t', async (how) => {
        // At both points: while its state is asked for, and while the old one is let go of.
        for (const at of ['uploadState', 'abortUpload'] as const) {
            const b = bench();
            const api = b.api as unknown as DriveApi;
            const id = b.add(9);
            await outlived(b, id);
            let release: (() => void) | null = null;
            const real = api[at].bind(api) as (...args: unknown[]) => Promise<unknown>;
            (api as unknown as Record<string, unknown>)[at] = async (...args: unknown[]) => {
                if (!release) await new Promise<void>((resolve) => (release = resolve));
                return real(...args);
            };
            await settle(2 * MINUTE);
            expect(release).not.toBeNull();
            void b.manager[how === 'paused' ? 'pause' : 'cancel'](id);
            await settle(10);
            release!();
            await settle(5 * MINUTE);
            expect(b.item(id).status).toBe(how);
            expect(b.server.uploads.size).toBe(1);
            if (how === 'cancelled') continue;
            await b.manager.resume(id);
            await settle(MINUTE);
            expect(b.item(id).status).toBe('done');
            expect(b.server.uploads.size).toBe(2);
        }
    });

    test('with no outage before it, it is an end as ever', async () => {
        const b = bench({ firstUrls: 1 });
        b.line.refuses = everyEnd(b);
        const id = b.add(3);
        await settle(5 * MINUTE);
        expect(b.item(id)).toMatchObject({ status: 'failed', error: 'This upload expired.' });
        expect(b.server.uploads.size).toBe(1);
    });

    test('a move whose file changed meanwhile is not made again', async () => {
        const b = bench();
        const [id] = b.manager.enqueue([
            {
                file: fakeFile(9 * CHUNK),
                parent: root,
                origin: 'copy',
                move: { of: { workspaceId: 'mine', nodeId: 'n-1', versionId: 'v-1' } },
            },
        ]);
        await outlived(b, id!);
        const refuses = b.line.refuses!;
        b.line.refuses = (step, uploadId) =>
            step === 'beginUpload'
                ? new DriveApiError('It changed, so it stayed.', 'stale', 409, { move: true })
                : refuses(step, uploadId);
        await settle(30 * MINUTE);
        expect(b.item(id!)).toMatchObject({
            status: 'failed',
            error: 'It changed, so it stayed.',
            needsFile: true,
        });
        expect(b.count('beginUpload')).toBe(2);
    });
});
