import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { UploadPartResult } from '@hushos/crypto';
import { LostAccessError, type DriveApi } from './api';
import { COPIES_FAILED, WAITS_FOR_COPIES } from './copy-room';
import {
    CHUNK,
    deviceLocks,
    fakeStash,
    harness,
    node,
    settle,
    type Journal,
} from './transfers.harness';
import type { JournalEntry, UploadMove } from './journal';
import type { MemoryFile } from './transfers';

/*
 * Copies taken up again, after a reload or from a tab that closed, share the room for bytes in memory
 * (copy-room.ts) with new ones. Here the room is 256 bytes and a copy 200, so two never fit.
 */
const ROOM = 256;
const SIZE = 200;

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

type Stash = ReturnType<typeof fakeStash>;
/* A tab with that room, whose parts arrive only as the test says; `opened` is each stash it read. */
function tab(options: Parameters<typeof harness>[0] & { stash: Stash }) {
    const arriving: ((result: UploadPartResult) => void)[] = [];
    const opened: string[] = [];
    const stash: Stash = {
        ...options.stash,
        open(name, file) {
            opened.push(name);
            return options.stash.open(name, file);
        },
    };
    const h = harness({
        copyRoom: ROOM,
        send: () => new Promise((resolve) => arriving.push(resolve)),
        ...options,
        stash,
    });
    const land = async () => {
        for (const arrive of arriving.splice(0))
            arrive({ ok: true, etag: 'etag', bytes: CHUNK + 16 });
        await settle(1_000);
    };
    /* As the worker answers for the parts on their way once they are stopped. */
    const stopParts = async () => {
        for (const arrive of arriving.splice(0))
            arrive({ ok: false, status: 0, retryable: true, message: 'Paused.', cancelled: true });
        await settle(0);
    };
    return { ...h, stash, opened, land, stopParts };
}
const move: UploadMove = { of: { workspaceId: 'family', nodeId: 'original', versionId: 'v1' } };
/* Queues a copy as the app does: room first, its bytes sealed to the stash, then the upload. */
async function copy(h: ReturnType<typeof tab>, name: string, moves?: UploadMove) {
    const room = await h.manager.roomForCopy(SIZE, () => true);
    const bytes = new Uint8Array(SIZE).fill(7);
    h.stash.bytes.set(name, bytes.slice());
    const file: MemoryFile = {
        kind: 'memory',
        name,
        size: SIZE,
        type: '',
        lastModified: 1_000,
        parts: [bytes],
    };
    const [id] = h.manager.enqueue([
        { file, parent: node('root', null), origin: 'copy', stash: name, room, move: moves },
    ]);
    await settle(50);
    return id!;
}
/* Whether a new copy is let in now, or why it is refused; one that is let in goes again at once. */
async function asked(h: ReturnType<typeof tab>, within = 0) {
    let answer: boolean | string = false;
    void h.manager
        .roomForCopy(SIZE, () => true)
        .then(
            (room) => {
                answer = true;
                room.release();
            },
            (error: Error) => (answer = error.message),
        );
    await settle(within);
    return answer as boolean | string;
}
/* Two copies on their way in a tab that goes: what is on disk, for whichever tab comes after. */
async function left(moves?: UploadMove, claim?: Parameters<typeof tab>[0]['claim']) {
    const stash = fakeStash();
    const before = tab({ stash, copyRoom: 10 * SIZE, claim });
    const ids = [await copy(before, 'one', moves), await copy(before, 'two', moves)];
    return { before, stash, ids, journal: before.journal };
}
function reloaded(
    from: { before: ReturnType<typeof tab>; stash: Stash; journal: Journal },
    options: Parameters<typeof harness>[0] = {},
) {
    const h = tab({ uploadsFrom: 100, ...options, stash: from.stash, journal: from.journal });
    h.server.uploads = from.before.server.uploads;
    return h;
}
/* The same after the reload, the first being sent and the second waiting. */
async function waiting(options: Parameters<typeof harness>[0] = {}, moves?: UploadMove) {
    const from = await left(moves);
    const h = reloaded(from, options);
    await h.manager.restore('ws');
    await settle(100);
    expect(h.opened).toEqual(['one']);
    const [first, second] = from.ids as [string, string];
    expect(h.item(second).status).toBe('queued');
    return { ...from, h, first, second };
}

describe('two copies that don’t fit together', () => {
    test('after a reload: the second opens once the first is through, and both land', async () => {
        const { h, first, second } = await waiting();
        await settle(60_000);
        expect(h.opened).toEqual(['one']);
        await h.land();
        expect(h.item(first).status).toBe('done');
        expect(h.opened).toEqual(['one', 'two']);
        await h.land();
        expect(h.item(second).status).toBe('done');
        // Gone on with, not begun a second time.
        expect(h.server.begins).toEqual([]);
        expect(h.server.aborted).toEqual([]);
    });

    test('one held here and one another tab leaves as it closes: the same', async () => {
        const locks = deviceLocks();
        const other = locks();
        const from = await left(undefined, other.claim);
        const h = reloaded(from, { claim: locks().claim });
        await h.manager.restore('ws');
        const mine = await copy(h, 'mine');
        other.close();
        await settle(1_000);
        expect(h.opened).toEqual([]);
        expect(from.ids.map((id) => h.item(id).status)).toEqual(['queued', 'queued']);
        await h.land();
        expect(h.item(mine).status).toBe('done');
        expect(h.opened).toEqual(['one']);
        await h.land();
        expect(h.opened).toEqual(['one', 'two']);
    });

    test('a new one waits its turn behind one taken up again, and is let in after it', async () => {
        const { h, first, second } = await waiting();
        let refused: unknown = null;
        const next = h.manager.roomForCopy(SIZE, () => true).catch((e: unknown) => (refused = e));
        await h.land();
        expect(h.opened).toEqual(['one', 'two']);
        expect(refused).toBeNull();
        h.manager.remove(first);
        await h.manager.cancel(second);
        await settle(100);
        await expect(next).resolves.toMatchObject({ fit: expect.any(Function) });
    });
});

describe('room is back as soon as the bytes are gone', () => {
    test('where the folder is gone as it is looked up: at once, for a new copy too', async () => {
        const from = await left();
        let gone = true;
        const h = reloaded(from, {
            openNodes: async () => {
                if (gone) throw new LostAccessError('It isn’t there any more.');
                return { parent: node('root', null) };
            },
        });
        await h.manager.restore('ws');
        await settle(1_000);
        expect(from.ids.map((id) => h.item(id).status)).toEqual(['failed', 'failed']);
        // Not COPIES_FAILED: the failed ones hold nothing.
        gone = false;
        const id = await copy(h, 'new');
        await h.land();
        expect(h.item(id).status).toBe('done');
    });

    test('where a check fails while a new one waits: that one is let in, not refused', async () => {
        const from = await left();
        await from.before.manager.cancel(from.ids[1]!);
        let answer!: () => void;
        const looked = new Promise<void>((resolve) => (answer = resolve));
        const h = reloaded(from, {
            openNodes: async () => {
                await looked;
                throw new LostAccessError('It isn’t there any more.');
            },
        });
        await h.manager.restore('ws');
        await settle(0);
        const next = asked(h, 1_000);
        answer();
        expect(await next).toBe(true);
        expect(h.item(from.ids[0]!).status).toBe('failed');
    });

    test.each(['begun', 'only queued'])(
        'for one cancelled and removed while its folder is looked up (%s): once that ends',
        async (how) => {
            const from = await left();
            const [first, second] = from.ids as [string, string];
            await from.before.manager.cancel(second);
            if (how === 'only queued') from.journal.entries.clear();
            let answer!: () => void;
            const looked = new Promise<void>((resolve) => (answer = resolve));
            const h = reloaded(from, {
                openNodes: async () => {
                    await looked;
                    return { parent: node('root', null) };
                },
            });
            await h.manager.restore('ws');
            await settle(100);
            expect(h.opened).toEqual(['one']);
            void h.manager.cancel(first);
            await settle(100);
            h.manager.remove(first);
            await settle(100);
            expect(h.state().uploads).toEqual([]);
            expect(await asked(h, 1_000)).toBe(false);
            answer();
            await settle(100);
            expect(await asked(h)).toBe(true);
        },
    );

    test('for one the worker lost by itself: it takes it from its stash, never waiting for itself', async () => {
        const h = tab({ stash: fakeStash() });
        const id = await copy(h, 'one');
        await h.manager.pause(id);
        await h.stopParts();
        h.lockWorker();
        await h.manager.resume(id);
        await settle(1_000);
        expect(h.opened).toEqual(['one']);
        await h.land();
        expect(h.item(id).status).toBe('done');
    });

    test('for one that failed with its bytes, only once it is removed; a new one is told so', async () => {
        const h = tab({
            stash: fakeStash(),
            send: async () => ({ ok: false, status: 400, retryable: false, message: 'No.' }),
        });
        const id = await copy(h, 'one');
        await settle(1_000);
        expect(h.item(id).status).toBe('failed');
        expect(await asked(h)).toBe(COPIES_FAILED);
        h.manager.remove(id);
        await settle(0);
        expect(await asked(h)).toBe(true);
    });

    test('for a cancelled one, once the worker has let go of it and not before', async () => {
        let letGo!: () => void;
        const busy = new Promise<void>((resolve) => (letGo = resolve));
        const { h, first } = await waiting({ releaseHold: () => busy });
        await h.manager.cancel(first);
        await settle(1_000);
        expect(h.opened).toEqual(['one']);
        letGo();
        await settle(1_000);
        expect(h.opened).toEqual(['one', 'two']);
    });

    test('for one the worker refused, though it failed', async () => {
        const h = tab({
            stash: fakeStash(),
            attachHold: async () => {
                throw new Error('This upload’s size is not its bytes’.');
            },
        });
        const id = await copy(h, 'one');
        await settle(100);
        expect(h.item(id).status).toBe('failed');
        expect(await asked(h)).toBe(true);
    });

    test('for one the worker never got, cancelled as it was sent', async () => {
        let fail!: (error: Error) => void;
        const sent = new Promise<void>((_, reject) => (fail = reject));
        const h = tab({ stash: fakeStash(), attachUnsent: () => sent });
        const id = await copy(h, 'one');
        await h.manager.cancel(id);
        let next = false;
        void h.manager.roomForCopy(SIZE, () => true).then(() => (next = true));
        await settle(100);
        expect(next).toBe(false);
        fail(new Error('Your account is locked.'));
        await settle(0);
        expect(next).toBe(true);
    });

    test('for one the worker has but never answered for, at the lock', async () => {
        const h = tab({ stash: fakeStash(), attachHold: () => new Promise(() => {}) });
        await copy(h, 'one');
        let next = false;
        void h.manager.roomForCopy(SIZE, () => true).then(() => (next = true));
        await settle(60_000);
        expect(next).toBe(false);
        h.manager.deviceLocked();
        await settle(0);
        expect(next).toBe(true);
    });

    test('for a paused one the lock took, which nobody told it of', async () => {
        const h = tab({ stash: fakeStash() });
        const id = await copy(h, 'one');
        await h.manager.pause(id);
        await h.stopParts();
        h.lockWorker();
        h.manager.deviceLocked();
        let next = false;
        void h.manager
            .roomForCopy(SIZE, () => true)
            .then((room) => {
                next = true;
                room.release();
            });
        await settle(0);
        expect(next).toBe(true);
        // Resumed, it finds its bytes gone and takes them from its stash: never waiting for itself.
        await h.manager.resume(id);
        await settle(1_000);
        expect(h.opened).toEqual(['one']);
        await h.land();
        await h.land();
        expect(h.item(id).status).toBe('done');
    });
});

describe('one that waits', () => {
    test('leaves everything on disk: another reload, or a tab that closes, changes nothing', async () => {
        const { h, stash, journal, second } = await waiting();
        expect(h.item(second)).toMatchObject({ needsFile: true, hasHandle: true, error: null });
        expect(stash.bytes.has('two')).toBe(true);
        expect([journal.entries.has(second), journal.queued.has(second)]).toEqual([true, true]);
        const again = reloaded({ before: h, stash, journal });
        await again.manager.restore('ws');
        await settle(100);
        expect(again.opened).toEqual(['one']);
        await again.land();
        await again.land();
        expect(again.state().uploads.map(({ status }) => status)).toEqual(['done', 'done']);
        expect(again.server.completed.map(({ id }) => id)).toEqual(['up-1', 'up-2']);
        expect(again.server.begins).toEqual([]);
    });

    test('goes to another tab when this one closes', async () => {
        const locks = deviceLocks();
        const from = await left();
        const closing = locks();
        const h = reloaded(from, { claim: closing.claim });
        await h.manager.restore('ws');
        await settle(100);
        const next = reloaded({ ...from, before: h }, { claim: locks().claim });
        await next.manager.restore('ws');
        await settle(100);
        expect(next.state().uploads).toEqual([]);
        closing.close();
        await settle(100);
        expect(next.opened).toEqual(['one']);
        await next.land();
        await next.land();
        expect(next.state().uploads.map(({ status }) => status)).toEqual(['done', 'done']);
    });

    test('cancelled: it goes for good, and its stash is never read', async () => {
        const { h, stash, journal, second } = await waiting();
        await h.manager.cancel(second);
        expect(stash.bytes.has('two')).toBe(false);
        expect(journal.entries.has(second)).toBe(false);
        await h.land();
        expect(h.opened).toEqual(['one']);
        expect(h.server.aborted).toEqual(['up-2']);
    });

    test('paused: it stays so when there is room, and waits again once resumed', async () => {
        const { h, first, second } = await waiting();
        await h.manager.pause(second);
        await settle(0);
        await h.manager.resume(second);
        expect(h.item(second).status).toBe('queued');
        await h.manager.pause(second);
        await h.land();
        expect(h.item(first).status).toBe('done');
        expect(h.item(second)).toMatchObject({ status: 'paused', waitingFor: null });
        expect(h.opened).toEqual(['one']);
        await h.manager.resume(second);
        await h.land();
        await h.land();
        expect(h.item(second).status).toBe('done');
    });

    test.each([
        [
            'which no upload at work heard of',
            (h: ReturnType<typeof tab>) => h.manager.deviceLocked(),
        ],
    ])('locked, %s: it says what to do, and reads nothing', async (_how, lock) => {
        const { h, stash, first, second } = await waiting();
        await h.manager.pause(first);
        h.lockWorker();
        lock(h);
        await settle(1_000);
        expect(h.item(second)).toMatchObject({
            status: 'paused',
            error: 'Unlock this device to continue.',
        });
        expect(h.opened).toEqual(['one']);
        expect(stash.bytes.has('two')).toBe(true);
    });

    test('signed out, here or in another tab: nothing of it is read', async () => {
        for (const how of ['forgetAll', 'invalidate'] as const) {
            const { h } = await waiting();
            await h.manager[how]();
            await settle(6_000);
            expect(h.opened).toEqual(['one']);
            expect(h.state().uploads).toEqual([]);
        }
    });

    test('signed out in another tab while a new one is read here: it isn’t let in after that one', async () => {
        const from = await left();
        const h = reloaded(from);
        const room = await h.manager.roomForCopy(SIZE, () => true);
        await h.manager.restore('ws');
        await settle(100);
        h.manager.invalidate();
        room.release();
        await settle(1_000);
        expect(h.opened).toEqual([]);
    });

    test('for ones the person paused: it says so, and Resume or Remove lets it go on', async () => {
        const { h, first, second } = await waiting();
        await h.manager.pause(first);
        expect(h.item(second)).toMatchObject({ status: 'queued', waitingFor: WAITS_FOR_COPIES });
        await h.manager.resume(first);
        await settle(0);
        expect(h.item(second)).toMatchObject({ status: 'queued', waitingFor: null });
        await h.manager.pause(first);
        // Paused as well, it no longer waits for anything.
        await h.manager.pause(second);
        await settle(0);
        expect(h.item(second)).toMatchObject({ status: 'paused', waitingFor: null });
        await h.manager.resume(second);
        expect(h.item(second).waitingFor).toBe(WAITS_FOR_COPIES);
        await h.manager.cancel(first);
        await settle(100);
        expect(h.opened).toEqual(['one', 'two']);
        expect(h.item(second).waitingFor).toBeNull();
    });

    test('asked for with others, one after another: whoever asked hears back, for the next may be in its way', async () => {
        const { h, second } = await waiting();
        await h.manager.pause(second);
        await settle(0);
        let back = false;
        void h.manager.resume(second).then(() => (back = true));
        await settle(0);
        expect(back).toBe(true);
        expect(h.item(second).status).toBe('queued');
    });
});

/* What a reservation is given (UPLOAD_TTL_HOURS), and then the sweep that clears it away. */
describe('one that waits longer than its reservation', () => {
    const runOut = (h: ReturnType<typeof tab>, how: string) => {
        const upload = h.server.uploads.get('up-2')!;
        if (how === 'cleared away') h.server.uploads.delete('up-2');
        else if (how === 'let go of') upload.status = 'aborted';
        else upload.expiresAt = new Date(Date.now() - 1).toISOString();
    };
    const WAYS = ['cleared away', 'let go of', 'only past its end'];

    test.each(WAYS)('%s: it asks for no more time, and starts over once', async (how) => {
        const { h, second } = await waiting();
        const state = vi.spyOn(h.server.uploads, 'get');
        await settle(300_000);
        expect(state).not.toHaveBeenCalledWith('up-2');
        state.mockRestore();
        runOut(h, how);
        await h.land();
        await settle(60_000);
        await h.land();
        expect(h.item(second).status).toBe('done');
        expect(h.server.begins).toHaveLength(1);
        expect(h.server.completed).toHaveLength(2);
        expect(h.opened).toEqual(['one', 'two']);
    });

    test.each(WAYS)(
        '%s, and then reloaded: it is taken up and starts over once, not lost',
        async (how) => {
            const { h, stash, journal, second } = await waiting();
            runOut(h, how);
            const past = new Date(Date.now() - 1).toISOString();
            journal.entries.set(second, { ...journal.entries.get(second)!, expiresAt: past });
            const again = reloaded({ before: h, stash, journal });
            await again.manager.restore('ws');
            for (let n = 0; n < 3; n++) await again.land();
            expect(again.state().uploads.map(({ status }) => status)).toEqual(['done', 'done']);
            expect(again.server.begins).toHaveLength(1);
            expect(again.server.completed).toHaveLength(2);
        },
    );

    test('finished on the server by then: it is not sent a second time', async () => {
        const { h, stash, journal, second } = await waiting();
        h.server.uploads.get('up-2')!.status = 'completed';
        const past = new Date(Date.now() - 1).toISOString();
        journal.entries.set(second, { ...journal.entries.get(second)!, expiresAt: past });
        const again = reloaded({ before: h, stash, journal });
        await again.manager.restore('ws');
        for (let n = 0; n < 3; n++) await again.land();
        expect(again.server.begins).toEqual([]);
        expect(stash.bytes.has('two')).toBe(false);
    });
});

/* The server deletes a move's original in the step that publishes its copy, and in no other. */
/* A copy whose tab went, and which the server no longer knows as the next one opens. */
describe('one the server no longer knows', () => {
    const GONE = 'This may have been copied and deleted since. Copy it again if you need it.';
    const WHEN = ['past its end', 'before its end'];
    /* `asked`: its completion was sent and not heard of, as the tab went. */
    async function forgotten(options: { asked: boolean; when: string; older?: boolean }) {
        const stash = fakeStash();
        const before = tab({ stash, completeHold: () => new Promise(() => {}) });
        const id = await copy(before, 'one');
        if (options.asked) await before.land();
        const { journal } = before;
        const entry = { ...journal.entries.get(id)! };
        if (options.older) delete entry.finishAsked;
        if (options.when === 'past its end')
            entry.expiresAt = new Date(Date.now() - 1).toISOString();
        journal.entries.set(id, entry);
        before.server.uploads.clear();
        const h = reloaded({ before, stash, journal });
        await h.manager.restore('ws');
        for (let n = 0; n < 3; n++) await h.land();
        return { h, id, stash, journal };
    }

    test.each(WHEN)('%s, and it may have finished: said, and never sent again', async (when) => {
        // An older row can't say, whatever it was: a copy it is of may have.
        for (const it of [
            { asked: true },
            { asked: true, older: true },
            { asked: false, older: true },
        ]) {
            const { h, id, stash, journal } = await forgotten({ ...it, when });
            expect(h.item(id)).toMatchObject({ status: 'failed', error: GONE, needsFile: true });
            expect(h.server.begins).toEqual([]);
            // Nothing of it is left to come back, or to take up room.
            expect([stash.bytes.size, journal.entries.size, journal.queued.size]).toEqual([
                0, 0, 0,
            ]);
            await h.manager.retry(id);
            await settle(1_000);
            expect(h.server.begins).toEqual([]);
            expect(await asked(h)).toBe(true);
        }
    });

    test.each(WHEN)('%s, and it never finished: it starts over once', async (when) => {
        const { h, id } = await forgotten({ asked: false, when });
        expect(h.item(id).status).toBe('done');
        expect(h.server.begins).toHaveLength(1);
    });

    test('all of it sent, but finishing never asked: it starts over too', async () => {
        const stash = fakeStash();
        const before = tab({ stash });
        const id = await copy(before, 'one');
        const { journal } = before;
        const update = journal.update.bind(journal);
        // The tab goes between the last part and the mark.
        journal.update = (row, patch) =>
            patch({ ...journal.entries.get(row)! })?.finishAsked
                ? new Promise(() => {})
                : update(row, patch);
        await before.land();
        journal.update = update;
        expect(before.server.completed).toEqual([]);
        expect(Object.values(journal.entries.get(id)!.parts)[0]!.etag).toBe('etag');
        before.server.uploads.clear();
        const h = reloaded({ before, stash, journal });
        await h.manager.restore('ws');
        for (let n = 0; n < 3; n++) await h.land();
        expect(h.item(id).status).toBe('done');
        expect(h.server.begins).toHaveLength(1);
    });

    test('a journal that can’t note that finishing is asked: it isn’t asked', async () => {
        const h = tab({ stash: fakeStash() });
        const id = await copy(h, 'one');
        const update = h.journal.update.bind(h.journal);
        h.journal.update = async (row, patch) => {
            if (patch({ ...h.journal.entries.get(row)! })?.finishAsked) throw new Error('No disk.');
            return update(row, patch);
        };
        await h.land();
        expect(h.server.completed).toEqual([]);
        expect(h.item(id).status).toBe('failed');
        h.journal.update = update;
        await h.manager.retry(id);
        await settle(1_000);
        expect(h.item(id).status).toBe('done');
    });

    /* A copy whose begun row was refused by the disk, and which the person sends on with Retry. */
    async function unwritten(options: Parameters<typeof harness>[0] = {}) {
        const stash = fakeStash();
        const h = tab({ stash, ...options });
        const { journal } = h;
        const put = journal.put.bind(journal);
        journal.put = async () => {
            throw new Error('No disk.');
        };
        const id = await copy(h, 'one');
        expect(h.item(id).status).toBe('failed');
        expect(journal.entries.size).toBe(0);
        return { h, id, stash, journal, put };
    }

    test.each(['no row', 'the row of an upload begun before'])(
        'its own row was never written (%s): it is before finishing is asked',
        async (there) => {
            const it = await unwritten({ completeHold: () => new Promise(() => {}) });
            const { h, id, stash, journal, put } = it;
            const other = {
                id,
                workspaceId: 'ws',
                uploadId: 'up-0',
                finishAsked: false,
                parts: { 1: { digest: 'its own', etag: 'its own' } },
            } as unknown as JournalEntry;
            if (there !== 'no row') journal.entries.set(id, other);
            await h.manager.retry(id);
            await settle(1_000);
            // What this one sends is never written down as the other's.
            if (there !== 'no row') expect(journal.entries.get(id)).toEqual(other);
            journal.put = put;
            await h.land();
            expect(h.item(id).status).toBe('completing');
            const { digest } = journal.entries.get(id)!.parts[1]!;
            expect(digest).toMatch(/^d-mem-0-/);
            expect(journal.entries.get(id)).toMatchObject({
                uploadId: 'up-1',
                finishAsked: true,
                parts: { 1: { digest, etag: 'etag' } },
            });
            h.server.uploads.clear();
            const again = reloaded({ before: h, stash, journal });
            await again.manager.restore('ws');
            for (let n = 0; n < 3; n++) await again.land();
            expect(again.item(id)).toMatchObject({ status: 'failed', error: GONE });
            expect(again.server.begins).toEqual([]);
        },
    );

    test('its own row can’t be written then either: finishing isn’t asked', async () => {
        const { h, id } = await unwritten();
        await h.manager.retry(id);
        await settle(1_000);
        await h.land();
        expect(h.server.completed).toEqual([]);
        expect(h.item(id).status).toBe('failed');
    });

    test('cancelled as that is noted: its row isn’t written back', async () => {
        const h = tab({ stash: fakeStash() });
        const id = await copy(h, 'one');
        const { journal } = h;
        const update = journal.update.bind(journal);
        let go!: () => void;
        const held = new Promise<void>((resolve) => (go = resolve));
        journal.update = async (row, patch) => {
            if (patch({ ...journal.entries.get(row)! })?.finishAsked) await held;
            return update(row, patch);
        };
        await h.land();
        void h.manager.cancel(id);
        await settle(100);
        expect(journal.entries.size + journal.queued.size).toBe(0);
        go();
        await settle(1_000);
        expect(journal.entries.size + journal.queued.size).toBe(0);
        expect(h.server.completed).toEqual([]);
    });

    test.each(['no longer known', 'finished'])(
        '%s, and the tab goes as it is cleared away: the next one doesn’t send it either',
        async (how) => {
            const stash = fakeStash();
            const before = tab({ stash, completeHold: () => new Promise(() => {}) });
            const id = await copy(before, 'one');
            await before.land();
            const { journal } = before;
            const past = new Date(Date.now() - 1).toISOString();
            journal.entries.set(id, { ...journal.entries.get(id)!, expiresAt: past });
            if (how === 'finished') before.server.uploads.get('up-1')!.status = 'completed';
            else before.server.uploads.clear();
            const forget = journal.forget.bind(journal);
            journal.forget = () => new Promise(() => {});
            const closed = reloaded({ before, stash, journal });
            void closed.manager.restore('ws');
            await settle(1_000);
            journal.forget = forget;
            const h = reloaded({ before, stash, journal });
            await h.manager.restore('ws');
            for (let n = 0; n < 3; n++) await h.land();
            expect(closed.server.begins).toEqual([]);
            expect(h.server.begins).toEqual([]);
            expect(h.state().uploads.map(({ error }) => error)).toEqual(
                how === 'finished' ? [] : [GONE],
            );
            expect(journal.entries.size + journal.queued.size).toBe(0);
        },
    );

    test('it may have finished, and its bytes don’t match: not sent again either', async () => {
        const stash = fakeStash();
        const before = tab({ stash, completeHold: () => new Promise(() => {}) });
        const id = await copy(before, 'one');
        await before.land();
        before.server.uploads.clear();
        stash.bytes.get('one')!.fill(8);
        const h = reloaded({ before, stash, journal: before.journal });
        await h.manager.restore('ws');
        for (let n = 0; n < 3; n++) await h.land();
        expect(h.item(id)).toMatchObject({ status: 'failed', error: GONE });
        expect(h.server.begins).toEqual([]);
    });

    test('still finishing, and its bytes don’t match: Retry checks them again, and sends nothing', async () => {
        const stash = fakeStash();
        const before = tab({ stash, completeHold: () => new Promise(() => {}) });
        const id = await copy(before, 'one');
        await before.land();
        before.server.uploads.get('up-1')!.status = 'completing';
        stash.bytes.get('one')!.fill(8);
        const h = reloaded({ before, stash, journal: before.journal });
        await h.manager.restore('ws');
        await settle(1_000);
        expect(h.item(id).error).toBe('This upload is still finishing. Retry in a moment.');
        h.server.uploads.clear();
        await h.manager.retry(id);
        for (let n = 0; n < 3; n++) await h.land();
        expect(h.item(id)).toMatchObject({ status: 'failed', error: GONE });
        expect(h.server.begins).toEqual([]);
    });
});

test('one being opened, and then checked, says that it goes on by itself; one paused doesn’t', async () => {
    const from = await left();
    await from.before.manager.cancel(from.ids[1]!);
    from.journal.entries.clear();
    const id = from.ids[0]!;
    const open = from.stash.open.bind(from.stash);
    let read!: () => void;
    const reading = new Promise<void>((resolve) => (read = resolve));
    from.stash.open = async (name, file) => {
        await reading;
        return open(name, file);
    };
    let answer!: () => void;
    const looked = new Promise<void>((resolve) => (answer = resolve));
    const h = reloaded(from, {
        openNodes: async () => {
            await looked;
            return { parent: node('root', null) };
        },
    });
    await h.manager.restore('ws');
    await settle(100);
    expect(h.item(id)).toMatchObject({ status: 'paused', opening: true });
    read();
    await settle(100);
    expect(h.item(id)).toMatchObject({ status: 'paused', opening: true });
    answer();
    await settle(100);
    expect(h.item(id).status).toBe('uploading');
    await h.manager.pause(id);
    expect(h.item(id).status).toBe('paused');
    expect(h.item(id).opening).toBeUndefined();
});

test.each(['its stash can’t be read just now', 'the account locks as its folder is looked up'])(
    '%s: whoever watches sees it paused again, to be resumed',
    async (how) => {
        const from = await left();
        await from.before.manager.cancel(from.ids[1]!);
        from.journal.entries.clear();
        if (how.startsWith('its stash'))
            from.stash.open = async () => {
                throw new Error('The disk is busy.');
            };
        const h = reloaded(from, {
            openNodes: async () => {
                throw new Error('Your account was locked. Please try again.');
            },
        });
        // As the panel does: it looks only as it is told of something.
        let shown = h.state();
        h.manager.subscribe(() => (shown = h.state()));
        await h.manager.restore('ws');
        await settle(1_000);
        expect(shown.uploads).toHaveLength(1);
        expect(shown.uploads[0]).toMatchObject({ status: 'paused' });
        expect(shown.uploads[0]!.opening).toBeUndefined();
    },
);

describe('a move that waits', () => {
    async function moving() {
        const it = await waiting({}, move);
        const originals = new Set(['original of up-1', 'original of up-2']);
        const api = it.h.api as unknown as DriveApi;
        const complete = api.completeUpload.bind(api);
        api.completeUpload = async (workspaceId, id, ...rest) => {
            const answer = await complete(workspaceId, id, ...rest);
            originals.delete(`original of ${id}`);
            return answer;
        };
        return { ...it, originals };
    }

    test('takes its original with it once it lands, and not before', async () => {
        const { h, originals, second } = await moving();
        await h.land();
        expect([...originals]).toEqual(['original of up-2']);
        await h.land();
        expect(originals.size).toBe(0);
        expect(h.item(second).move).toEqual(move);
    });

    test.each(['cancelled', 'signed out'])('%s: its original stays', async (how) => {
        const { h, originals, second } = await moving();
        if (how === 'cancelled') await h.manager.cancel(second);
        else await h.manager.forgetAll();
        await h.land();
        await h.land();
        await settle(60_000);
        expect(originals).toContain('original of up-2');
        expect(h.server.completed.map(({ id }) => id)).not.toContain('up-2');
        expect(h.server.aborted).toContain('up-2');
        expect(h.server.begins).toEqual([]);
    });
});

test('Resume while its stash is still being opened doesn’t open it a second time', async () => {
    const from = await left();
    let open!: () => void;
    const slow = new Promise<void>((resolve) => (open = resolve));
    const read = from.stash.open.bind(from.stash);
    from.stash.open = async (name, file) => {
        await slow;
        return read(name, file);
    };
    const h = reloaded(from, { copyRoom: 10 * SIZE });
    await h.manager.restore('ws');
    await settle(0);
    h.manager.resumeAll();
    await settle(0);
    open();
    await settle(100);
    expect(h.opened).toEqual(['one', 'two']);
    await h.land();
    expect(h.state().uploads.map(({ status }) => status)).toEqual(['done', 'done']);
    expect(h.server.completed).toHaveLength(2);
});
