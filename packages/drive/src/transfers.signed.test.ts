import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { DriveApiError } from './api';
import type { LateCancel, LateCancelStore } from './late-cancels';
import { KEY_CHANGE_PENDING } from '@hushos/crypto/protocol';
import type { DriveApi } from './api';
import type { EnqueueInput } from './transfers';
import { WriteRefused } from './write-gate';
import {
    CHUNK,
    fakeFile,
    fakeStash,
    harness,
    node,
    settle,
    type Journal,
} from './transfers.harness';

/*
 * The engine with files in suite 4 (signed-uploads.ts): a part's address is asked for by its hash, and the signature
 * over all of them goes with the last. Every other decision is the one in transfers.test.ts.
 */
beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

type Options = NonNullable<Parameters<typeof harness>[0]>;
const signed = (options: Options = {}) => harness({ signsParts: true, ...options });
const add = (
    { manager }: ReturnType<typeof harness>,
    parts: number,
    name = 'movie.mp4',
    row: Partial<EnqueueInput> = {},
) =>
    manager.enqueue([
        { file: fakeFile(parts * CHUNK, name), parent: node('root', null), ...row },
    ])[0]!;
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
        // The server had it all the same, which this device takes into account: nothing is refused, and looked up.
        const stateAsked = vi.fn();
        const bench = signed({
            stateAsked,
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
        expect(stateAsked).not.toHaveBeenCalled();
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

const ok = (index: number) => ({ ok: true as const, etag: `etag-${index}`, bytes: CHUNK + 16 });
/* The first tab goes with its file on the way; `between`: what happens until the next one opens. */
async function interrupted(
    parts: number,
    {
        of = {},
        next = {},
        after = 150,
        between,
        row = {},
    }: {
        row?: Partial<EnqueueInput>;
        of?: Options;
        next?: Options;
        after?: number;
        between?: (first: ReturnType<typeof harness>) => void;
    } = {},
) {
    const first = signed(of);
    const id = add(first, parts, 'movie.mp4', row);
    await settle(after);
    await first.manager.pause(id);
    await settle(100);
    between?.(first);
    const journal: Journal = first.journal;
    const second = signed({ journal, uploadsFrom: 1, ...next });
    second.server.uploads = first.server.uploads;
    await second.manager.restore('ws');
    await settle(0);
    return { first, second, id };
}
/* Everything hashed and signed for, the parts from `from` on still on their way. */
const upTo = (from: number): Options => ({
    send: async (_, index) => (index < from ? ok(index) : new Promise(() => {})),
});

describe('after a reload', () => {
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
        const { first, second, id } = await interrupted(6, { of: upTo(3), after: 1_000 });
        expect(first.server.uploads.get('up-1')!.signed).toBe(true);
        await second.manager.attachFile(id, fakeFile(6 * CHUNK, 'movie.mp4'));
        await settle(3_000);
        expect(second.item(id).status).toBe('done');
        expect(second.calls).not.toContain('driveUploadSign');
    });

    test('one that was whole and signed is finished without its file', async () => {
        const { second, id } = await interrupted(3, {
            of: { completeAsked: () => new Promise(() => {}) },
            after: 1_000,
        });
        await settle(1_000);
        expect(second.item(id).status).toBe('done');
        expect(second.server.completed).toHaveLength(1);
        expect(sends(second)).toBe(0);
    });

    test('so is one the server finished by itself, however long ago', async () => {
        const { second, id } = await interrupted(3, {
            of: { completeAsked: () => new Promise(() => {}) },
            after: 1_000,
            between: (first) => {
                first.server.uploads.get('up-1')!.status = 'completed';
                for (const row of first.journal.entries.values())
                    row.expiresAt = new Date(0).toISOString();
            },
        });
        await settle(1_000);
        expect(second.item(id).status).toBe('done');
        expect(second.server.aborted).toEqual([]);
        expect(second.journal.entries.size).toBe(0);
    });

    test('time alone doesn’t end one that is signed; refused for it, it begins anew', async () => {
        const { second, id } = await interrupted(6, {
            of: upTo(3),
            after: 1_000,
            between: (first) => {
                const past = new Date(0).toISOString();
                first.server.uploads.get('up-1')!.expiresAt = past;
                for (const row of first.journal.entries.values()) row.expiresAt = past;
            },
        });
        expect(second.item(id)).toMatchObject({ status: 'paused', needsFile: true });
        await second.manager.attachFile(id, fakeFile(6 * CHUNK, 'movie.mp4'));
        await settle(3_000);
        expect(second.item(id).status).toBe('done');
        expect(second.server.aborted).toEqual(['up-1']);
        expect(second.server.completed.map((each) => each.id)).toEqual(['up-2']);
    });

    test('notes from before a part was sealed can’t tell what went out for it: it begins anew', async () => {
        const { second, id } = await interrupted(6, {
            between: (first) => {
                const [row] = first.journal.entries.values();
                const known = Object.keys(row!.parts);
                delete row!.parts[known.at(-1)!];
            },
        });
        await second.manager.attachFile(id, fakeFile(6 * CHUNK, 'movie.mp4'));
        await settle(3_000);
        expect(second.item(id)).toMatchObject({ status: 'done', error: null });
        expect(second.server.aborted).toEqual(['up-1']);
        expect(second.server.partsAsked.filter((each) => each.signed)).toHaveLength(1);
    });

    test('and they are no reason to where all of it is there and signed for', async () => {
        const { second, id } = await interrupted(3, {
            of: { completeAsked: () => new Promise(() => {}) },
            after: 1_000,
            between: (first) => {
                for (const row of first.journal.entries.values()) delete row.parts[2];
            },
        });
        await second.manager.attachFile(id, fakeFile(3 * CHUNK, 'movie.mp4'));
        await settle(3_000);
        expect(second.item(id).status).toBe('done');
        expect(second.server.aborted).toEqual([]);
        expect(second.server.completed.map((each) => each.id)).toEqual(['up-1']);
    });

    test('a second tab leaves one alone that the first has, whole as it may be', async () => {
        const first = signed({ completeAsked: () => new Promise(() => {}) });
        add(first, 3);
        await settle(1_000);
        const other = signed({
            journal: first.journal,
            claim: () => ({ held: new Promise(() => {}), release: () => {} }),
        });
        other.server.uploads = first.server.uploads;
        const asked = vi.fn(other.api.uploadState);
        other.api.uploadState = asked;
        void other.manager.restore('ws');
        await settle(5_000);
        expect(other.server.completed).toEqual([]);
        expect(other.server.aborted).toEqual([]);
        expect(asked).not.toHaveBeenCalled();
    });

    test('what the store has lost of it is sent again, as a new upload', async () => {
        const { second, id } = await interrupted(6, {
            next: {
                stateAsked: (upload) => {
                    if (upload !== 'up-1') return;
                    second.server.uploads.delete(upload);
                    throw new DriveApiError('No.', 'start-over', 409);
                },
            },
        });
        await second.manager.attachFile(id, fakeFile(6 * CHUNK, 'movie.mp4'));
        await settle(3_000);
        expect(second.item(id)).toMatchObject({ status: 'done', error: null });
        expect(second.server.completed.map((each) => each.id)).toEqual(['up-2']);
    });

    test('one begun in the format before goes on in it', async () => {
        const { second, id } = await interrupted(6, { of: { signsParts: false } });
        await second.manager.attachFile(id, fakeFile(6 * CHUNK, 'movie.mp4'));
        await settle(3_000);
        expect(second.item(id).status).toBe('done');
        expect(second.server.begins).toEqual([]);
        expect(second.server.partsAsked).toEqual([]);
    });
});

describe('what the server may finish by itself', () => {
    test('is on record before its last part goes: a run that is stopping sends none', async () => {
        const order: string[] = [];
        const begun = (parts: number, stops: boolean) => {
            const bench = signed({
                send: async (_, index) => {
                    order.push(`part ${index + 1}`);
                    return ok(index);
                },
            });
            const beforeComplete = async () => {
                order.push('on record');
                if (stops) throw new Error('This save run is stopping.');
            };
            const row = { origin: 'result' as const, produced: { beforeComplete } };
            return { bench, id: add(bench, parts, 'made.zip', row) };
        };
        const { bench, id } = begun(3, false);
        await settle(3_000);
        expect(bench.item(id).status).toBe('done');
        expect(order.filter((what) => what === 'on record')).toHaveLength(1);
        expect(order.at(-1)).not.toBe('on record');

        order.length = 0;
        const stopped = begun(1, true);
        await settle(3_000);
        expect(stopped.bench.item(stopped.id).status).toBe('failed');
        expect(order).toEqual(['on record']);
    });

    test('and was deleted since isn’t sent again, though nobody here asked for its end', async () => {
        const stash = fakeStash();
        stash.files.set('a', fakeFile(3 * CHUNK, 'movie.mp4'));
        const { second, id } = await interrupted(3, {
            row: { origin: 'copy', stash: 'a' },
            // Its last part arrives as the page goes away.
            of: { stash, ...upTo(2) },
            next: { stash },
            after: 1_000,
            between: (first) => {
                first.server.uploads.delete('up-1');
                for (const row of first.journal.entries.values())
                    row.expiresAt = new Date(0).toISOString();
            },
        });
        await settle(3_000);
        expect(second.item(id).status).toBe('failed');
        expect(second.item(id).error).toContain('deleted since');
        expect(second.server.begins).toEqual([]);
    });

    test.each([
        ['whole', 3, 'done', ['up-1']],
        ['not whole', 2, 'failed', []],
    ] as const)(
        'a copy %s whose bytes are on no device is what the server says',
        async (_, arrived, status, completed) => {
            const { second, id } = await interrupted(3, {
                row: { origin: 'copy' },
                of: { ...upTo(arrived), completeAsked: () => new Promise(() => {}) },
                after: 1_000,
            });
            await settle(3_000);
            expect(second.item(id).status).toBe(status);
            expect(second.server.completed.map((each) => each.id)).toEqual(completed);
        },
    );

    test('a copy that is still being finished can be asked about again, with no file to choose', async () => {
        const { second, id } = await interrupted(3, {
            row: { origin: 'copy' },
            of: { completeAsked: () => new Promise(() => {}) },
            after: 1_000,
            between: (first) => {
                first.server.uploads.get('up-1')!.status = 'completing';
            },
        });
        await settle(1_000);
        expect(second.item(id)).toMatchObject({ status: 'paused', hasHandle: true });
        second.server.uploads.get('up-1')!.status = 'completed';
        await second.manager.resume(id);
        expect(second.item(id).status).toBe('done');
    });

    describe('and had', () => {
        const finished = (next: Options, current?: string) =>
            interrupted(3, {
                of: { completeAsked: () => new Promise(() => {}) },
                next,
                after: 1_000,
                between: (first) => {
                    const row = first.server.uploads.get('up-1')!;
                    row.status = 'completed';
                    if (current) row.version!.id = current;
                },
            });
        test('a newer version by then is done, and says nothing of that one', async () => {
            const { second, id } = await finished({}, 'newer');
            await settle(1_000);
            expect(second.item(id)).toMatchObject({ status: 'done', node: null });
        });
        test('been taken off the list meanwhile stays off', async () => {
            let answer!: () => void;
            const held = new Promise<void>((done) => (answer = done));
            const { second, id } = await finished({ completeTaken: () => held });
            await settle(100);
            void second.manager.discard(id);
            await settle(100);
            answer();
            await settle(1_000);
            expect(second.published).toEqual([]);
            expect(second.manager.getState().uploads).toEqual([]);
        });
    });

    test('is looked at once the page is back, like one that was finished here', async () => {
        let well = false;
        const { second, id } = await interrupted(3, {
            of: { completeAsked: () => new Promise(() => {}) },
            next: { well: () => well },
            after: 1_000,
            between: (first) => {
                first.server.uploads.get('up-1')!.status = 'completed';
            },
        });
        await settle(3_000);
        // Asked for, as it isn't here any more, and begun anew with it.
        expect(second.item(id)).toMatchObject({
            status: 'paused',
            needsFile: true,
            startedAt: null,
            error: 'This didn’t upload whole. Try again.',
        });
        well = true;
        await second.manager.attachFile(id, fakeFile(3 * CHUNK, 'movie.mp4'));
        await settle(3_000);
        expect(second.item(id).status).toBe('done');
        expect(second.server.begins).toHaveLength(1);
        expect(second.server.completed.at(-1)!.id).toBe('up-2');
    });
});

describe('a file of one part', () => {
    test('begins whole and signed, with no request more than before, and is sealed once', async () => {
        const bench = signed();
        const id = add(bench, 1);
        await settle(1_000);
        expect(bench.item(id).status).toBe('done');
        expect(bench.server.begins).toHaveLength(1);
        expect(bench.server.begins[0]).toMatchObject({
            versionSignature: 'signed',
            parts: [{ partNumber: 1, sha256: expect.any(String) }],
        });
        expect(bench.server.partsAsked).toEqual([]);
        expect(bench.calls.filter((call) => call === 'driveUploadEncrypt')).toHaveLength(1);
    });

    test('the same begin goes again when its answer was lost', async () => {
        let lost = false;
        const bench = signed({
            begunTaken: () => {
                if (!lost) {
                    lost = true;
                    throw unanswered();
                }
            },
        });
        add(bench, 1);
        await settle(5_000);
        const [first, second] = bench.server.begins;
        expect(second).toEqual(first);
        expect(bench.server.completed).toHaveLength(1);
    });

    test('locked before it was sent, its part is sealed again', async () => {
        let locks = true;
        const bench = signed({
            send: async (_, index) => {
                if (locks) throw new Error('Your account was locked. Please try again.');
                return ok(index);
            },
        });
        const id = add(bench, 1);
        await settle(500);
        expect(bench.item(id).status).toBe('paused');
        locks = false;
        await bench.manager.resume(id);
        await settle(1_000);
        expect(bench.item(id).status).toBe('done');
        expect(bench.server.begins).toHaveLength(1);
        expect(bench.calls.filter((call) => call === 'driveUploadEncrypt')).toHaveLength(2);
    });
});

test.each(['its signature', 'its addresses'])(
    'a change of keys by this tab meanwhile holds back %s, and nothing but that file',
    async (what) => {
        let changing = false;
        let release!: () => void;
        const settled = new Promise<void>((done) => (release = done));
        const elsewhere = { ...node('mine', null), workspaceId: 'own' };
        const refuse = (workspaceId: string) => {
            if (changing && workspaceId === 'ws') throw new WriteRefused(KEY_CHANGE_PENDING);
        };
        const bench = signed({
            slots: 1,
            writable: async (workspaceId) => refuse(workspaceId),
            keysSettled: () => settled,
            openNodes: async (row) => ({
                parent: row.workspaceId === 'ws' ? node('root', null) : elsewhere,
            }),
            encryptHold: async (index) =>
                void (changing ||= what === 'its signature' && index === 11),
        });
        const api = bench.api as DriveApi;
        const ask = api.uploadParts.bind(api);
        let asked = 0;
        api.uploadParts = async (workspaceId, ...rest) => {
            changing ||= what === 'its addresses' && ++asked === 2;
            refuse(workspaceId);
            return ask(workspaceId, ...rest);
        };
        const id = add(bench, 12);
        await settle(20 * 60_000);
        expect(bench.item(id)).toMatchObject({ status: 'uploading', error: null });
        // As many pieces as are on their way at once, and no more of them.
        expect(bench.unsent.size).toBeLessThan(5);
        const [other] = bench.manager.enqueue([{ file: fakeFile(CHUNK, 'b'), parent: elsewhere }]);
        await settle(2_000);
        expect(bench.item(other!).status).toBe('done');
        changing = false;
        release();
        await settle(5_000);
        expect(bench.item(id)).toMatchObject({ status: 'done', waitingFor: null });
    },
);

test('a part sealed for a begin that can’t be written down isn’t held on to', async () => {
    const bench = signed();
    const full = vi.spyOn(bench.journal, 'put').mockRejectedValue(new Error('Full.'));
    const id = add(bench, 1);
    await settle(1_000);
    expect(bench.item(id).status).toBe('failed');
    expect(bench.unsent.size).toBe(0);
    full.mockRestore();
    await bench.manager.retry(id);
    await settle(1_000);
    expect(bench.item(id).status).toBe('done');
});

test('a part whose address is refused isn’t held on to either', async () => {
    const bench = signed({
        partsTaken: () => {
            throw new DriveApiError('No.', 'forbidden', 403);
        },
    });
    const id = add(bench, 4);
    await settle(3_000);
    expect(bench.item(id).status).toBe('failed');
    expect(bench.unsent.size).toBe(0);
});

test('an address that comes after a retry holds nothing up', async () => {
    let answer!: () => void;
    const held = new Promise<void>((done) => (answer = done));
    let first = true;
    const bench = signed({
        partsTaken: ([part]) => (part === 2 && first ? held : undefined),
        send: async (_, index) => {
            if (index === 0 && first)
                return { ok: false, status: 400, retryable: false, message: 'No.' };
            return ok(index);
        },
    });
    const id = add(bench, 3);
    await settle(1_000);
    expect(bench.item(id).status).toBe('failed');
    first = false;
    void bench.manager.retry(id);
    await settle(1_000);
    answer();
    await settle(5_000);
    expect(bench.item(id).status).toBe('done');
});

test('a part sealed for a begin that is refused isn’t held on to', async () => {
    const bench = signed();
    const refuses = vi.spyOn(bench.api, 'beginUpload').mockImplementation(async () => {
        throw new DriveApiError('Your storage is full.', 'over-quota', 409);
    });
    const ids = [1, 2, 3].map((each) => add(bench, 1, `${each}.bin`));
    await settle(3_000);
    expect(ids.map((id) => bench.item(id).status)).toEqual(['failed', 'failed', 'failed']);
    const held = () =>
        bench.calls.filter((call) => call === 'driveUploadPrepare').length -
        bench.calls.filter((call) => call === 'driveUploadForget').length;
    expect(held()).toBe(0);
    refuses.mockRestore();
    await bench.manager.retry(ids[0]!);
    await settle(3_000);
    expect(bench.item(ids[0]!).status).toBe('done');
});

describe('a store that has come to ask for MD5 too', () => {
    test.each([1, 3])('a file of %i parts is sealed again with it', async (parts) => {
        const bench = signed({ needsMd5: () => true });
        const id = add(bench, parts);
        await settle(3_000);
        expect(bench.item(id).status).toBe('done');
        expect(bench.server.completed).toHaveLength(1);
    });
    test('what was read of the file before is still what its parts are held to', async () => {
        const bench = signed({
            needsMd5: () => true,
            completeAsked: () => new Promise(() => {}),
        });
        const id = add(bench, 1);
        await settle(3_000);
        expect(bench.server.begins).toHaveLength(2);
        expect(bench.journal.entries.get(id)!.checks).toHaveLength(1);
    });
});

describe('a lock while', () => {
    const LOCKED = 'Your account was locked. Please try again.';
    test.each(['the signature is made', 'an address is asked for'])(
        '%s pauses it, and it goes on after',
        async (what) => {
            let locks = true;
            const refuse = () => {
                if (locks) throw new Error(LOCKED);
            };
            const bench = signed(
                what === 'the signature is made' ? { signing: refuse } : { partsAsked: refuse },
            );
            const id = add(bench, 3);
            await settle(1_000);
            expect(bench.item(id)).toMatchObject({
                status: 'paused',
                error: 'Unlock this device to continue.',
            });
            locks = false;
            await bench.manager.resume(id);
            await settle(3_000);
            expect(bench.item(id).status).toBe('done');
            expect(bench.server.begins).toHaveLength(1);
        },
    );
});

describe('the store refuses a part’s bytes', () => {
    const refusing = (times: number) => {
        let refused = 0;
        return signed({
            send: async (_, index) =>
                index === 1 && refused++ < times
                    ? { ok: false, status: 400, retryable: false, message: 'Refused.' }
                    : ok(index),
        });
    };
    test('once: it is sealed and sent again', async () => {
        const bench = refusing(1);
        const id = add(bench, 3);
        await settle(5_000);
        expect(bench.item(id).status).toBe('done');
    });
    test('and again: it failed', async () => {
        const bench = refusing(2);
        const id = add(bench, 3);
        await settle(5_000);
        expect(bench.item(id)).toMatchObject({ status: 'failed', error: 'Refused.' });
    });
});

describe('a completion', () => {
    test('finds a part missing at the store: that one is sent again', async () => {
        let asked = 0;
        const bench = signed({
            completeAsked: () => {
                if (asked++) return;
                bench.server.uploads.get('up-1')!.parts.delete(2);
                throw new DriveApiError('Not yet.', 'parts-due', 409, { parts: [2], count: 1 });
            },
        });
        const id = add(bench, 3);
        await settle(5_000);
        expect(bench.item(id).status).toBe('done');
        expect(sends(bench)).toBe(4);
        expect(bench.server.begins).toHaveLength(1);
    });
    test('comes while the server has finished it: it is done, and not sent again', async () => {
        const bench = signed({
            completeAsked: () => {
                bench.server.uploads.get('up-1')!.status = 'completed';
                throw new DriveApiError('This upload is completed.', 'conflict', 409);
            },
        });
        const id = add(bench, 3);
        await settle(5_000);
        expect(bench.item(id).status).toBe('done');
        expect(bench.server.begins).toHaveLength(1);
    });
    test('finds the folder’s key changed: the same bytes go in under the new one', async () => {
        const bench = signed({ conflict: true });
        const id = add(bench, 3);
        await settle(5_000);
        expect(bench.item(id).status).toBe('done');
        expect(bench.server.attached).toHaveLength(1);
        expect(sends(bench)).toBe(3);
    });
    test('puts something else there than was sent: it failed, and goes anew once it is told to', async () => {
        let well = false;
        const bench = signed({ well: () => well });
        const id = add(bench, 1);
        await settle(1_000);
        expect(bench.item(id)).toMatchObject({
            status: 'failed',
            error: 'This didn’t upload whole. Try again.',
        });
        await settle(60_000);
        expect(bench.server.begins).toHaveLength(1);
        well = true;
        await bench.manager.retry(id);
        await settle(1_000);
        expect(bench.item(id).status).toBe('done');
        expect(bench.server.begins).toHaveLength(2);
    });
    test('and in place of a file, it goes after the one that is there by then, after a reload too', async () => {
        const replaces = {
            ...node('doc'),
            kind: 'file' as const,
            currentVersion: { id: 'before' } as never,
        };
        const row = { replaces };
        const first = signed({ well: () => false });
        const id = add(first, 1, 'movie.mp4', row);
        await settle(1_000);
        expect(first.item(id).status).toBe('failed');
        const landed = first.server.begins[0]!.versionId;
        const next = signed({
            journal: first.journal,
            uploadsFrom: 1,
            openNodes: async () => ({ parent: node('root', null), replaces }),
        });
        await next.manager.restore('ws');
        await next.manager.attachFile(id, fakeFile(CHUNK, 'movie.mp4'));
        await settle(1_000);
        expect(next.server.begins[0]).toMatchObject({
            node: { expectedVersionId: landed },
        });
    });
    test('can’t be looked at: the server published it, so it is done', async () => {
        const bench = signed({ well: () => null });
        const id = add(bench, 1);
        await settle(1_000);
        expect(bench.item(id).status).toBe('done');
    });
});

describe('begun again', () => {
    /* The server has lost what was sent of it, as its completion is told. */
    const lost = (options: Options) => {
        let told = false;
        const bench: ReturnType<typeof harness> = signed({
            ...options,
            completeAsked: () => {
                if (told) return;
                told = true;
                throw new DriveApiError('No.', 'start-over', 409);
            },
        });
        return bench;
    };
    test('where the server has another hash for one of its parts', async () => {
        let asked = 0;
        const bench = signed({
            partsAsked: () => {
                if (++asked === 2) throw new DriveApiError('No.', 'hash-changed', 409);
            },
        });
        const id = add(bench, 3);
        await settle(5_000);
        expect(bench.item(id).status).toBe('done');
        expect(bench.server.aborted).toEqual(['up-1']);
        expect(bench.server.completed.map((each) => each.id)).toEqual(['up-2']);
    });
    test('once its cancel was taken', async () => {
        const bench = lost({});
        const id = add(bench, 3);
        await settle(5_000);
        expect(bench.item(id).status).toBe('done');
        expect(bench.server.completed.map((each) => each.id)).toEqual(['up-2']);
    });
    test('not where the server made a file of it after all', async () => {
        const bench = lost({
            cancelAsked: (upload) => {
                bench.server.uploads.get(upload)!.status = 'completed';
            },
        });
        const id = add(bench, 3);
        await settle(5_000);
        expect(bench.item(id).status).toBe('done');
        expect(bench.server.begins).toHaveLength(1);
    });
    test('not while the server is making one: it waits for the person, and is done then', async () => {
        const bench = lost({
            cancelAsked: (upload) => {
                const row = bench.server.uploads.get(upload)!;
                if (row.status === 'open') row.status = 'completing';
            },
        });
        const id = add(bench, 3);
        await settle(5_000);
        expect(bench.item(id)).toMatchObject({
            status: 'failed',
            error: 'This upload is still finishing. Retry in a moment.',
        });
        bench.server.uploads.get('up-1')!.status = 'completed';
        await bench.manager.retry(id);
        await settle(5_000);
        expect(bench.item(id).status).toBe('done');
        expect(bench.server.begins).toHaveLength(1);
    });
    test('not while nobody answers the cancel, and then by a Retry', async () => {
        let deaf = true;
        const bench = lost({
            cancelAsked: () => {
                if (deaf) throw unanswered();
            },
        });
        const id = add(bench, 3);
        await settle(60_000);
        expect(bench.item(id).status).toBe('failed');
        expect(bench.server.begins).toHaveLength(1);
        deaf = false;
        await bench.manager.retry(id);
        await settle(5_000);
        expect(bench.item(id).status).toBe('done');
        expect(bench.server.completed.map((each) => each.id)).toEqual(['up-2']);
    });
    test('only so often, however often the server says so', async () => {
        const bench = signed({
            completeAsked: () => {
                throw new DriveApiError('No.', 'start-over', 409);
            },
        });
        const id = add(bench, 3);
        await settle(60_000);
        expect(bench.item(id).status).toBe('failed');
        expect(bench.server.begins.length).toBeLessThan(4);
    });
    test('another file chosen for it is sent whole, once the cancel of the first is heard', async () => {
        let deaf = true;
        const { second, id } = await interrupted(6, {
            next: {
                cancelAsked: () => {
                    if (deaf) throw unanswered();
                },
            },
        });
        // A part of it has the same bytes, and none of it goes beside the other's.
        await second.manager.attachFile(id, fakeFile(3 * CHUNK, 'movie.mp4'));
        await settle(60_000);
        expect(second.item(id).status).toBe('failed');
        expect(sends(second)).toBe(0);
        deaf = false;
        await second.manager.retry(id);
        await settle(5_000);
        expect(second.item(id)).toMatchObject({ status: 'done', size: 3 * CHUNK });
        expect(second.server.completed).toEqual([{ id: 'up-2', parts: [1, 2, 3] }]);
    });
    /* The first was whole, and only its end went unheard; no answer comes until another file was chosen for it. */
    const unheard = async (status: 'completed' | 'conflicted') => {
        let deaf = true;
        const refuse = () => {
            if (deaf) throw new DriveApiError('Try again.', 'unavailable', 500);
        };
        let cancels = 0;
        const { first, second, id } = await interrupted(3, {
            of: { completeAsked: () => new Promise(() => {}) },
            after: 1_000,
            between: (bench) => void (bench.server.uploads.get('up-1')!.status = status),
            next: {
                stateAsked: refuse,
                completeAsked: refuse,
                cancelAsked: () => {
                    if (status === 'conflicted' && !cancels++) throw unanswered();
                },
                openNodes: async (row) => {
                    const replaces = 'replacesId' in row ? row.replacesId : null;
                    return {
                        parent: node('root', null),
                        ...(replaces && { replaces: { ...node(replaces), kind: 'file' as const } }),
                    };
                },
            },
        });
        await settle(60_000);
        deaf = false;
        await second.manager.attachFile(id, fakeFile(2 * CHUNK, 'movie.mp4'));
        await settle(10_000);
        expect(second.item(id)).toMatchObject({ status: 'done', size: 2 * CHUNK });
        expect(second.server.completed).toEqual([{ id: 'up-2', parts: [1, 2] }]);
        return { begun: second.server.begins[0]!, before: first.server.begins[0]!, second };
    };
    test('another file chosen for one that had landed goes in as its next version', async () => {
        const { begun, before } = await unheard('completed');
        expect(begun.node).toMatchObject({
            existing: true,
            id: before.node.id,
            expectedVersionId: before.versionId,
        });
    });
    test('and for one that hadn’t quite, in its place: that one is never put there', async () => {
        const { begun, second } = await unheard('conflicted');
        expect(begun.node.existing).toBe(false);
        expect(second.server.attached).toEqual([]);
    });
});

describe('a cancel nobody answered', () => {
    const notes = () => {
        const kept: LateCancel[] = [];
        const drop = ({ uploadId }: LateCancel) => {
            const at = kept.findIndex((each) => each.uploadId === uploadId);
            if (at >= 0) kept.splice(at, 1);
        };
        const store: LateCancelStore = {
            list: () => [...kept],
            add: (cancel) => {
                drop(cancel);
                kept.push(cancel);
            },
            drop,
        };
        return { kept, store };
    };
    async function cancelled(of: Options) {
        const { kept, store } = notes();
        const bench = signed({ lateCancels: store, send: () => new Promise(() => {}), ...of });
        const id = add(bench, 3);
        await settle(500);
        void bench.manager.cancel(id);
        await settle(0);
        return { bench, id, kept, store };
    }
    test('is asked again until it is heard, and shown nowhere', async () => {
        let deaf = true;
        const { bench, id, kept } = await cancelled({
            cancelAsked: () => {
                if (deaf) throw unanswered();
            },
        });
        expect(bench.item(id).status).toBe('cancelled');
        expect(bench.journal.entries.size).toBe(0);
        expect(kept).toEqual([{ workspaceId: 'ws', uploadId: 'up-1' }]);
        deaf = false;
        await settle(120_000);
        expect(bench.server.uploads.get('up-1')!.status).toBe('aborted');
        expect(kept).toEqual([]);
        const asked = bench.server.aborted.length;
        await settle(600_000);
        expect(bench.server.aborted).toHaveLength(asked);
    });
    describe('for one that had become a file', () => {
        const late = async (of: Options = {}) => {
            const told = vi.fn();
            let heard = false;
            const asked = () => {
                if (!heard) throw unanswered();
            };
            const shared = await cancelled({
                send: async (_, index) => ok(index),
                completeAsked: () => new Promise(() => {}),
                onCancelledTooLate: told,
                cancelAsked: asked,
                ...of,
            });
            return { ...shared, told, asked, hear: () => (heard = true) };
        };
        test('is told once, by one tab', async () => {
            const { bench, kept, store, told, hear, asked } = await late();
            const other = signed({
                lateCancels: store,
                onCancelledTooLate: told,
                cancelAsked: asked,
            });
            other.server.uploads = bench.server.uploads;
            await other.manager.restore('ws');
            bench.server.uploads.get('up-1')!.status = 'completing';
            hear();
            await settle(120_000);
            expect(told).not.toHaveBeenCalled();
            expect(kept).toHaveLength(1);
            bench.server.uploads.get('up-1')!.status = 'completed';
            await settle(600_000);
            expect(told).toHaveBeenCalledOnce();
            expect(kept).toEqual([]);
        });
        test('is told nobody whose session ended before the answer came', async () => {
            let open = true;
            let answer!: () => void;
            const held = new Promise<void>((done) => (answer = done));
            const session = { open: () => open, generation: () => 1 };
            const { bench, told } = await late({ session, cancelAsked: () => held });
            bench.server.uploads.get('up-1')!.status = 'completed';
            open = false;
            answer();
            await settle(600_000);
            expect(told).not.toHaveBeenCalled();
        });
    });
    test('is asked at the next start, and is over once the server doesn’t know it', async () => {
        const { kept, store } = await cancelled({ cancelAsked: () => new Promise(() => {}) });
        expect(kept).toHaveLength(1);
        const next = signed({
            lateCancels: store,
            cancelAsked: () => {
                throw new DriveApiError('This upload no longer exists.', 'not-found', 404);
            },
        });
        await next.manager.restore('ws');
        await settle(0);
        expect(next.server.aborted).toEqual(['up-1']);
        expect(kept).toEqual([]);
    });
    test.each([
        ['before it was answered', true],
        ['right after', false],
    ])('is the end of its rows too where the page closed %s', async (_, deaf) => {
        const { kept, store } = notes();
        const stash = fakeStash();
        stash.files.set('a', fakeFile(3 * CHUNK, 'movie.mp4'));
        const first = signed({
            stash,
            lateCancels: store,
            completeAsked: () => new Promise(() => {}),
        });
        const id = add(first, 3, 'movie.mp4', { origin: 'copy', stash: 'a' });
        await settle(1_000);
        // The page is gone with the cancel noted, and nothing else of it done.
        kept.push({ workspaceId: 'ws', uploadId: 'up-1' });
        const next = signed({
            journal: first.journal,
            stash,
            lateCancels: store,
            uploadsFrom: 1,
            cancelAsked: () => {
                if (deaf) throw unanswered();
            },
        });
        next.server.uploads = first.server.uploads;
        expect(await next.manager.restore('ws')).not.toContain(id);
        await settle(3_000);
        expect(next.server.completed).toEqual([]);
        expect(next.server.begins).toEqual([]);
        expect(first.journal.entries.size + first.journal.queued.size).toBe(0);
        expect(stash.files.size).toBe(0);
    });
    test('is noted before anything is waited for', async () => {
        const { kept } = await cancelled({ cancelHold: () => new Promise(() => {}) });
        expect(kept).toEqual([{ workspaceId: 'ws', uploadId: 'up-1' }]);
    });
    test('stays noted while its rows couldn’t be deleted here', async () => {
        const { kept, store } = notes();
        const bench = signed({ lateCancels: store, send: () => new Promise(() => {}) });
        const id = add(bench, 3);
        await settle(500);
        const forgets = vi.spyOn(bench.journal, 'forget').mockRejectedValue(new Error('No.'));
        await bench.manager.cancel(id);
        expect(bench.server.aborted).toContain('up-1');
        expect(kept).toHaveLength(1);
        forgets.mockRestore();
        await settle(120_000);
        expect(kept).toEqual([]);
        expect(bench.journal.entries.size).toBe(0);
    });
    test('stays noted until what this device has of it is gone too', async () => {
        const { kept, store } = notes();
        const first = signed({ lateCancels: store, completeAsked: () => new Promise(() => {}) });
        add(first, 3);
        await settle(1_000);
        kept.push({ workspaceId: 'ws', uploadId: 'up-1' });
        const next = signed({ journal: first.journal, lateCancels: store, uploadsFrom: 1 });
        next.server.uploads = first.server.uploads;
        const forgets = vi.spyOn(first.journal, 'forget').mockRejectedValue(new Error('No.'));
        await next.manager.restore('ws');
        await settle(1_000);
        expect(next.server.aborted).toContain('up-1');
        expect(kept).toHaveLength(1);
        forgets.mockRestore();
        await settle(120_000);
        expect(kept).toEqual([]);
        expect(first.journal.entries.size).toBe(0);
    });
    test('and meanwhile nothing of it is taken up, whole and signed as it is', async () => {
        const { kept, store } = notes();
        const first = signed({ lateCancels: store, completeAsked: () => new Promise(() => {}) });
        const id = add(first, 3);
        await settle(1_000);
        kept.push({ workspaceId: 'ws', uploadId: 'up-1' });
        const next = signed({
            journal: first.journal,
            lateCancels: store,
            uploadsFrom: 1,
            cancelAsked: () => {
                throw unanswered();
            },
        });
        next.server.uploads = first.server.uploads;
        vi.spyOn(first.journal, 'forget').mockRejectedValue(new Error('No.'));
        expect(await next.manager.restore('ws')).not.toContain(id);
        await settle(5_000);
        expect(next.server.completed).toEqual([]);
    });
    test('goes once more at a sign-out, which doesn’t wait for it', async () => {
        const { bench, kept } = await cancelled({
            cancelAsked: () => {
                throw unanswered();
            },
        });
        const asked = bench.server.aborted.length;
        const out = bench.manager.forgetAll();
        await settle(0);
        await out;
        expect(bench.server.aborted).toHaveLength(asked + 1);
        expect(kept).toEqual([]);
        await settle(600_000);
        expect(bench.server.aborted).toHaveLength(asked + 1);
    });
});
