import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { DriveApiError } from './api';
import { CHUNK, fakeFile, harness, node, settle, type Journal } from './transfers.harness';

/*
 * The engine with files in suite 4 (signed-uploads.ts): a part's address is asked for by its hash, and the signature
 * over all of them goes with the last. Every other decision is the one in transfers.test.ts.
 */
beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

type Options = NonNullable<Parameters<typeof harness>[0]>;
const signed = (options: Options = {}) => harness({ signsParts: true, ...options });
const add = ({ manager }: ReturnType<typeof harness>, parts: number, name = 'movie.mp4') =>
    manager.enqueue([{ file: fakeFile(parts * CHUNK, name), parent: node('root', null) }])[0]!;
const sends = ({ calls }: ReturnType<typeof harness>) =>
    calls.filter((call) => call === 'driveUploadSend').length;
const unanswered = () =>
    new DriveApiError('No answer.', 'unavailable', 502, undefined, { unanswered: true });

test('the signature goes with the last hash, and the parts aren’t named at the end', async () => {
    const bench = signed();
    const id = add(bench, 5);
    await settle(3_000);
    expect(bench.item(id).status).toBe('done');
    expect(bench.server.begins[0]).toMatchObject({ contentSuite: 4 });
    expect(bench.server.begins[0]).not.toHaveProperty('versionSignature');
    const { partsAsked } = bench.server;
    expect(partsAsked.flatMap(({ parts }) => parts).sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5]);
    expect(partsAsked.map((each) => each.signed)).toEqual([
        ...Array(partsAsked.length - 1).fill(false),
        true,
    ]);
    expect(sends(bench)).toBe(5);
});

test('a server that takes none has every file as before', async () => {
    const bench = harness();
    const id = add(bench, 2);
    await settle(1_000);
    expect(bench.item(id).status).toBe('done');
    expect(bench.server.begins[0]).toMatchObject({ contentSuite: 3, versionSignature: 'vs' });
    expect(bench.server.partsAsked).toEqual([]);
});

describe('an answer that is lost', () => {
    test.each([1, 2, 3])('to request %i, and the file still lands once', async (which) => {
        let asked = 0;
        const bench = signed({
            partsTaken: () => {
                if (++asked === which) throw unanswered();
            },
        });
        const id = add(bench, 3);
        await settle(30_000);
        expect(bench.item(id).status).toBe('done');
        expect(bench.server.begins).toHaveLength(1);
        expect(bench.server.uploads.get('up-1')!.signed).toBe(true);
        expect(sends(bench)).toBe(3);
    });
});

test('locked on its way and unlocked again, it goes on where it was, and signs for the parts from before too', async () => {
    let locks = true;
    const bench = signed({
        send: async (_, index) => {
            if (index === 4 && locks) throw new Error('Your account was locked. Please try again.');
            return { ok: true, etag: `etag-${index}`, bytes: CHUNK + 16 };
        },
    });
    const id = add(bench, 8);
    await settle(1_000);
    expect(bench.item(id)).toMatchObject({ status: 'paused' });
    expect(bench.server.uploads.get('up-1')!.signed).toBe(false);
    locks = false;
    await bench.manager.resume(id);
    await settle(3_000);
    expect(bench.item(id).status).toBe('done');
    expect(bench.server.begins).toHaveLength(1);
});

describe('after a reload', () => {
    /* The first tab goes with its file on the way. */
    async function interrupted(parts: number, of: Options = {}, after = 150) {
        const first = signed(of);
        const id = add(first, parts);
        await settle(after);
        await first.manager.pause(id);
        await settle(100);
        const journal: Journal = first.journal;
        const second = signed({ journal });
        second.server.uploads = first.server.uploads;
        await second.manager.restore('ws');
        return { first, second, id };
    }

    test('it goes on with the parts that are left, and signs once the last is hashed', async () => {
        const { first, second, id } = await interrupted(8);
        const landed = first.item(id).partsDone;
        expect(landed).toBeGreaterThan(0);
        expect(first.server.uploads.get('up-1')!.signed).toBe(false);
        expect(await second.manager.attachFile(id, fakeFile(8 * CHUNK, 'movie.mp4'))).toEqual({
            ok: true,
            resumed: true,
        });
        await settle(3_000);
        expect(second.item(id).status).toBe('done');
        expect(sends(second)).toBe(8 - landed);
        expect(second.server.partsAsked.filter((each) => each.signed)).toHaveLength(1);
        expect(second.calls).not.toContain('driveUploadPrepare');
    });

    test('with other bytes it begins anew, under a new key, and sends none of them for the old one', async () => {
        const { second, id } = await interrupted(6);
        await second.manager.attachFile(id, fakeFile(6 * CHUNK, 'other.mp4'));
        await settle(3_000);
        expect(second.item(id).status).toBe('done');
        expect(second.server.aborted).toEqual(['up-1']);
        expect(second.server.begins).toHaveLength(1);
        expect(second.server.completed).toHaveLength(1);
    });

    test('one that was signed already is only sent, not signed again', async () => {
        // Everything is hashed and signed for, and the last parts are still on their way.
        const { first, second, id } = await interrupted(
            6,
            {
                send: async (_, index) =>
                    index < 3
                        ? { ok: true, etag: `etag-${index}`, bytes: CHUNK + 16 }
                        : new Promise(() => {}),
            },
            1_000,
        );
        expect(first.server.uploads.get('up-1')!.signed).toBe(true);
        await second.manager.attachFile(id, fakeFile(6 * CHUNK, 'movie.mp4'));
        await settle(3_000);
        expect(second.item(id).status).toBe('done');
        expect(second.calls).not.toContain('driveUploadSign');
    });
});
