import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { DriveApiError, LostAccessError, type DriveApi } from './api';
import type { DriveNode } from './client';
import { scopedId } from '../../db/src/ids';
import { createMemoryJournal } from './journal';
import {
    CHUNK,
    WS_ID,
    fakeFile,
    fakeStash,
    harness,
    node,
    settle,
    type Journal,
} from './transfers.harness';

/*
 * Uploads into a folder in someone else's drive, "trips" in Maya's workspace, by Sam, who edits
 * it through a share. The folder was listed a while ago: since then Maya may have ended the share,
 * made it a viewer's or changed the folder's key. The fake server judges as packages/db does.
 */

const MAYAS = WS_ID;
const ENDED = 'It isn’t shared with you any more.';

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

function shared(options: Parameters<typeof harness>[0] = {}) {
    /* As Maya's drive has it now: the folder's key epoch, a file in it, and whether Sam may write. */
    const now = { epoch: 1, version: 'v1', access: 'editor' as 'editor' | 'viewer' | 'none' };
    const looks: { since?: number; fresh?: boolean }[] = [];
    const folder = (): DriveNode => ({ ...node('trips'), workspaceId: MAYAS, keyEpoch: now.epoch });
    const file = (): DriveNode => ({
        ...node('plan', 'trips'),
        workspaceId: MAYAS,
        kind: 'file',
        name: 'plan.txt',
        keyEpoch: now.epoch,
        currentVersion: { id: now.version } as DriveNode['currentVersion'],
    });
    const events: string[] = [];
    const h = harness({
        inShare: (target) => target.workspaceId === MAYAS,
        failureWords: (error) =>
            error instanceof DriveApiError && error.status === 404 ? ENDED : null,
        openNodes: async (entry, look = {}) => {
            looks.push(look);
            if (now.access === 'none') throw new LostAccessError(ENDED);
            if (now.access === 'viewer') throw new LostAccessError('You can only view this.');
            return {
                parent: folder(),
                ...('replacesId' in entry && entry.replacesId ? { replaces: file() } : {}),
            };
        },
        onEvent: (event) => events.push(`${event.type}:${event.item.status}`),
        ...options,
    });
    const api = h.api as unknown as DriveApi;
    const sent: { workspaceId: string; input: Parameters<DriveApi['beginUpload']>[1] }[] = [];
    const begin = api.beginUpload.bind(api);
    api.beginUpload = (async (workspaceId, input) => {
        sent.push({ workspaceId, input });
        if (now.access !== 'editor') throw gone('This item no longer exists.');
        if (input.node.existing) {
            if (input.node.expectedVersionId !== now.version || input.node.keyEpoch !== now.epoch)
                throw stale({ currentVersionId: now.version });
        } else if (input.node.parentKeyEpoch !== now.epoch) throw stale();
        return begin(workspaceId, input);
    }) as typeof begin;
    const complete = api.completeUpload.bind(api);
    api.completeUpload = (async (...args) => {
        if (now.access !== 'editor') throw gone('This upload no longer exists.');
        return complete(...args);
    }) as typeof complete;
    return { ...h, api, now, folder, file, looks, sent, events };
}
const gone = (message: string) => new DriveApiError(message, 'not-found', 404);
const stale = (data?: object) =>
    new DriveApiError(
        'This item changed since you last saw it. Refresh and try again.',
        'stale',
        409,
        data,
    );

describe('an upload into someone else’s folder', () => {
    test('goes to its owner’s workspace, with ids made for it', async () => {
        const h = shared();
        const [id] = h.manager.enqueue([{ file: fakeFile(CHUNK), parent: h.folder() }]);
        await settle(3_000);
        expect(h.item(id!)).toMatchObject({ status: 'done', shared: true });
        expect(h.sent).toHaveLength(1);
        const { workspaceId, input } = h.sent[0]!;
        expect(workspaceId).toBe(MAYAS);
        // Derived in her workspace, or the server refuses them as made for another (requireMadeFor).
        if (input.node.existing) throw new Error('A new file was expected.');
        expect(scopedId('node', MAYAS, input.node.idSeed)).toBe(input.node.id);
        expect(scopedId('version', MAYAS, input.versionIdSeed)).toBe(input.versionId);
        expect(scopedId('object', MAYAS, input.objectIdSeed)).toBe(input.objectId);
    });

    test('is sealed under the folder’s key as it is now, not as it was listed', async () => {
        const h = shared();
        const listed = h.folder();
        h.now.epoch = 4;
        const [id] = h.manager.enqueue([{ file: fakeFile(CHUNK), parent: listed }]);
        await settle(3_000);
        expect(h.item(id!).status).toBe('done');
        expect(h.wrappedUnder).toEqual([4]);
        expect(h.sent).toHaveLength(1);
    });

    test.each([
        ['none' as const, ENDED],
        ['viewer' as const, 'You can only view this.'],
    ])('of a share that is now %s seals nothing and sends nothing', async (access, words) => {
        const h = shared();
        const listed = h.folder();
        h.now.access = access;
        const [id] = h.manager.enqueue([{ file: fakeFile(CHUNK), parent: listed }]);
        await settle(3_000);
        expect(h.item(id!)).toMatchObject({ status: 'failed', error: words });
        for (const operation of ['driveCreateNodes', 'driveUploadPrepare', 'driveUploadSend'])
            expect(h.calls).not.toContain(operation);
        expect(h.sent).toEqual([]);
        // Shared again: a retry asks again, and goes.
        h.now.access = 'editor';
        await h.manager.retry(id!);
        await settle(3_000);
        expect(h.item(id!).status).toBe('done');
    });

    test('whose share ends while its bytes are on their way fails in words, and is not published', async () => {
        const h = shared();
        const [id] = h.manager.enqueue([{ file: fakeFile(2 * CHUNK), parent: h.folder() }]);
        await settle(50);
        expect(h.item(id!).status).toBe('uploading');
        h.now.access = 'none';
        await settle(3_000);
        expect(h.item(id!)).toMatchObject({ status: 'failed', error: ENDED });
        expect(h.published).toEqual([]);
        expect(h.server.completed).toEqual([]);
        expect(h.server.attached).toEqual([]);
        // The room it held is the folder owner's: given back now, not when it expires.
        expect(h.server.aborted).toEqual([...h.server.uploads.keys()]);
        // Shared again: a retry sends it as a new upload, and it lands.
        h.now.access = 'editor';
        await h.manager.retry(id!);
        await settle(3_000);
        expect(h.item(id!)).toMatchObject({ status: 'done', error: null });
    });

    test('that conflicted as the share ended lets go of its room when the folder is looked up for the attach', async () => {
        const h = shared({ conflict: true });
        const complete = h.api.completeUpload.bind(h.api);
        // The owner's key change first, so the completion conflicts; then the share ends.
        h.api.completeUpload = (async (...args: Parameters<typeof complete>) => {
            try {
                return await complete(...args);
            } finally {
                h.now.access = 'none';
            }
        }) as typeof complete;
        const [id] = h.manager.enqueue([{ file: fakeFile(CHUNK), parent: h.folder() }]);
        await settle(3_000);
        expect(h.item(id!)).toMatchObject({ status: 'failed', error: ENDED });
        expect(h.server.attached).toEqual([]);
        expect(h.server.aborted).toEqual([...h.server.uploads.keys()]);
    });

    test('paused as a lock took its keys, whose share ended meanwhile, lets go of its room when resumed', async () => {
        let locked = false;
        const h = shared({
            send: async (_objectId, index) => {
                if (index === 1 && !locked) {
                    locked = true;
                    throw new Error('Your account was locked. Please try again.');
                }
                return { ok: true, etag: `e-${index}`, bytes: CHUNK + 16 };
            },
        });
        const [id] = h.manager.enqueue([{ file: fakeFile(3 * CHUNK), parent: h.folder() }]);
        await settle(1_000);
        expect(h.item(id!).status).toBe('paused');
        h.now.access = 'none';
        await h.manager.resume(id!);
        await settle(1_000);
        expect(h.item(id!)).toMatchObject({ status: 'failed', error: ENDED });
        expect(h.server.aborted).toEqual([...h.server.uploads.keys()]);
    });

    test('is let go of before a retry looks at it: never sent on into an upload being cancelled', async () => {
        const h = shared();
        const asked: string[] = [];
        let answer!: () => void;
        const slow = new Promise<void>((resolve) => (answer = resolve));
        const abort = h.api.abortUpload.bind(h.api);
        h.api.abortUpload = (async (ws, uploadId) => {
            asked.push(uploadId);
            await slow;
            return abort(ws, uploadId);
        }) as typeof abort;
        const complete = h.api.completeUpload.bind(h.api);
        // As the server does: an upload that was cancelled never finishes.
        h.api.completeUpload = (async (ws, uploadId, parts) => {
            if (h.server.aborted.includes(uploadId)) throw gone('This upload no longer exists.');
            return complete(ws, uploadId, parts);
        }) as typeof complete;
        const [id] = h.manager.enqueue([{ file: fakeFile(2 * CHUNK), parent: h.folder() }]);
        await settle(50);
        h.now.access = 'none';
        await settle(3_000);
        expect(h.item(id!).status).toBe('failed');
        const [first] = [...h.server.uploads.keys()];
        // Shared again before the cancel is answered, which still says the upload is open.
        h.now.access = 'editor';
        const retried = h.manager.retry(id!);
        await settle(1_000);
        expect(h.server.uploads.get(first!)!.status).toBe('open');
        expect(h.server.completed).toEqual([]);
        answer();
        await retried;
        await settle(3_000);
        expect(h.item(id!).status).toBe('done');
        expect(h.server.completed.map((done) => done.id)).toEqual([
            [...h.server.uploads.keys()].at(-1),
        ]);
        expect(h.server.completed[0]!.id).not.toBe(first);
        // And it is asked once, whoever lets go of it.
        expect(asked).toEqual([first]);
    });

    test('that a family manager’s pause stops keeps what it sent: the pause ends, and a retry finishes it', async () => {
        const h = shared();
        const complete = h.api.completeUpload.bind(h.api);
        let held = true;
        h.api.completeUpload = (async (...args: Parameters<typeof complete>) => {
            if (held) throw new DriveApiError('A group manager has paused changes.', 'held', 403);
            return complete(...args);
        }) as typeof complete;
        const [id] = h.manager.enqueue([{ file: fakeFile(2 * CHUNK), parent: h.folder() }]);
        await settle(3_000);
        expect(h.item(id!).status).toBe('failed');
        expect(h.server.aborted).toEqual([]);
        held = false;
        await h.manager.retry(id!);
        await settle(3_000);
        expect(h.item(id!).status).toBe('done');
        expect(h.server.uploads.size).toBe(1);
    });

    test('that the owner’s key change overtakes between the look and the begin waits it out and lands', async () => {
        // The look lists the old key; the key changes before the begin, so the server says `stale`
        // with nothing to say a key change was running (a personal drive never answers `rotating`).
        let raced = false;
        const h = shared();
        const create = h.api.allocateEpochs.bind(h.api);
        h.api.allocateEpochs = (async (...args: Parameters<typeof create>) => {
            if (!raced) h.now.epoch = 7;
            raced = true;
            return create(...args);
        }) as typeof create;
        const [id] = h.manager.enqueue([{ file: fakeFile(CHUNK), parent: h.folder() }]);
        await settle(5_000);
        expect(h.item(id!)).toMatchObject({ status: 'done', error: null, waitingFor: null });
        expect(h.wrappedUnder).toEqual([1, 7]);
    });

    test('whose folder is re-keyed while its bytes are on their way lands under its own name', async () => {
        // Nothing of that name was published, so there is no conflict to name it for.
        const h = shared({ conflict: true });
        const attach = h.api.attachUpload.bind(h.api);
        const under: number[] = [];
        // The owner changes it again as the attach is on its way: `stale`, with no wait before it.
        h.api.attachUpload = (async (ws, id, input) => {
            if (input.mode !== 'sibling') throw new Error('A new file was expected.');
            under.push(input.node.parentKeyEpoch);
            if (under.length === 1) h.now.epoch = 8;
            if (input.node.parentKeyEpoch !== h.now.epoch) throw stale();
            return attach(ws, id, input);
        }) as typeof attach;
        const [id] = h.manager.enqueue([
            { file: fakeFile(CHUNK, 'report.pdf'), parent: h.folder() },
        ]);
        await settle(5_000);
        expect(h.item(id!)).toMatchObject({ status: 'done', name: 'report.pdf' });
        expect(h.server.attached).toHaveLength(1);
        expect(under).toEqual([1, 8]);
        expect(new Set(h.createdMetadata.map((metadata) => metadata.name))).toEqual(
            new Set(['report.pdf']),
        );
    });

    test('replacing a file someone else has saved since never goes over their version', async () => {
        const h = shared();
        const chosen = h.file();
        h.now.version = 'v2-mayas';
        const [id] = h.manager.enqueue([
            { file: fakeFile(CHUNK), parent: h.folder(), replaces: chosen },
        ]);
        await settle(5_000);
        expect(h.item(id!)).toMatchObject({ status: 'failed', errorCode: 'stale' });
        // Sent as it was chosen, naming v1, for the server to refuse; never sent again for v2.
        expect(
            h.sent.map(({ input }) => input.node.existing && input.node.expectedVersionId),
        ).toEqual(['v1']);
        expect(h.server.completed).toEqual([]);
    });

    test('is looked up no earlier than it was queued: the file to replace was chosen from a newer list', async () => {
        const h = shared();
        await settle(1_234);
        const queuedAt = Date.now();
        h.manager.enqueue([{ file: fakeFile(CHUNK), parent: h.folder(), replaces: h.file() }]);
        await settle(3_000);
        expect(h.looks).toEqual([{ fresh: false, since: queuedAt }]);
    });

    test('in this account’s own drive is sent from its listing, with no look first', async () => {
        const h = shared();
        const [id] = h.manager.enqueue([{ file: fakeFile(CHUNK), parent: node('mine', null) }]);
        await settle(3_000);
        expect(h.item(id!).status).toBe('done');
        expect(h.item(id!).shared).toBeUndefined();
        expect(h.looks).toEqual([]);
    });
});

describe('after a reload', () => {
    /* The tab goes while one upload into Maya's folder is under way and another waits; one of Sam's own too. */
    async function reloaded() {
        const journal: Journal = createMemoryJournal();
        const first = shared({ journal, send: () => new Promise(() => {}) });
        first.manager.enqueue([
            { file: fakeFile(CHUNK, 'one.bin'), parent: first.folder() },
            { file: fakeFile(CHUNK, 'two.bin'), parent: first.folder() },
            { file: fakeFile(CHUNK, 'three.bin'), parent: first.folder() },
            { file: fakeFile(CHUNK, 'mine.bin'), parent: node('mine', null) },
        ]);
        await settle(1_000);
        return { ...shared({ journal }), first };
    }

    test('every upload into other people’s drives comes back, and only those', async () => {
        const h = await reloaded();
        await h.manager.restore({ shared: true });
        expect(h.state().uploads.map(({ name, shared, status }) => [name, shared, status])).toEqual(
            expect.arrayContaining([
                ['one.bin', true, 'paused'],
                ['two.bin', true, 'paused'],
                ['three.bin', true, 'paused'],
            ]),
        );
        expect(h.state().uploads).toHaveLength(3);
    });

    test('one whose share ended meanwhile says so when its file is chosen, and writes nothing', async () => {
        const { first, ...h } = await reloaded();
        await h.manager.restore({ shared: true });
        h.now.access = 'none';
        for (const item of h.state().uploads)
            await h.manager.attachFile(item.id, fakeFile(CHUNK, item.name));
        await settle(3_000);
        expect(h.state().uploads.map(({ status, error }) => [status, error])).toEqual([
            ['failed', ENDED],
            ['failed', ENDED],
            ['failed', ENDED],
        ]);
        expect(h.sent).toEqual([]);
        expect(h.server.completed).toEqual([]);
        // The ones that had begun hold room in the owner's drive: given back, each once.
        const begun = first.server.begins.filter(
            ({ node }) => 'parentId' in node && node.parentId === 'trips',
        );
        expect(begun.length).toBeGreaterThan(0);
        expect(h.server.aborted).toHaveLength(begun.length);
        expect(new Set(h.server.aborted).size).toBe(begun.length);
    });
});

/*
 * A file chosen again after a reload, and what became of its upload meanwhile. Nothing here is of
 * shares alone: one's own files and a family's folders are picked up by the same code.
 */
describe('a file chosen again', () => {
    const MINE = 'ws';
    /* `movie.bin`, some of whose parts the store has, after the tab went and came back. */
    async function halfSent(options: Parameters<typeof harness>[0] = {}) {
        const first = harness();
        const [id] = first.manager.enqueue([
            { file: fakeFile(6 * CHUNK, 'movie.bin'), parent: node('root', null) },
        ]);
        await settle(150);
        await first.manager.pause(id!);
        await settle(100);
        expect(first.item(id!).partsDone).toBeGreaterThan(0);
        const second = harness({ journal: first.journal, ...options });
        second.server.uploads = first.server.uploads;
        await second.manager.restore(MINE);
        return { id: id!, second };
    }

    test.each(['retry', 'resume'] as const)(
        'is never sent from before it is proven the same file, continued by %s',
        async (by) => {
            // The folder can't be looked up as a different file of the same size is chosen; then it can.
            let down: string | null =
                by === 'retry' ? 'Failed to fetch' : 'Your account was locked. Please try again.';
            const { id, second } = await halfSent({
                openNodes: async () => {
                    if (down) throw new Error(down);
                    return { parent: node('root', null) };
                },
            });
            const other = fakeFile(6 * CHUNK, 'other.bin');
            await second.manager.attachFile(id, other);
            expect(second.item(id).status).toBe(by === 'retry' ? 'failed' : 'paused');
            // Nothing is left to choose again, and nothing was sent.
            expect(second.item(id).needsFile).toBe(false);
            down = null;
            await second.manager[by](id);
            await settle(3_000);
            // Started over as a file of its own: never the rest of one behind the start of another.
            expect(second.server.aborted).toEqual(['up-1']);
            expect(second.calls).toContain('driveUploadPrepare');
            expect(second.server.completed.at(-1)!.parts).toEqual([1, 2, 3, 4, 5, 6]);
            expect(second.item(id).status).toBe('done');
        },
    );

    test('the same file, whose check had no connection, goes on from the parts that landed', async () => {
        let down = true;
        const { id, second } = await halfSent({
            openNodes: async () => {
                if (down) throw new TypeError('Failed to fetch');
                return { parent: node('root', null) };
            },
        });
        await second.manager.attachFile(id, fakeFile(6 * CHUNK, 'movie.bin'));
        expect(second.item(id)).toMatchObject({ status: 'failed', needsFile: false });
        down = false;
        await second.manager.retry(id);
        await settle(3_000);
        expect(second.calls).toContain('driveUploadDigest');
        expect(second.server.aborted).toEqual([]);
        expect(second.item(id).status).toBe('done');
    });

    test('a copy whose bytes the worker lost while they were checked comes back from its stash', async () => {
        const stash = fakeStash();
        stash.bytes.set('copy-1', new Uint8Array(3 * CHUNK).fill(7));
        const copy = () => ({
            kind: 'memory' as const,
            name: 'copy.bin',
            size: 3 * CHUNK,
            type: '',
            lastModified: 1_000,
            parts: [new Uint8Array(3 * CHUNK).fill(7)],
        });
        const first = harness({ stash });
        const [id] = first.manager.enqueue([
            { file: copy(), parent: node('root', null), origin: 'copy', stash: 'copy-1' },
        ]);
        await settle(50);
        await first.manager.pause(id!);
        await settle(100);
        let lost = 0;
        const second: ReturnType<typeof harness> = harness({
            journal: first.journal,
            stash,
            // The worker ends right after it took them, once.
            attachHold: async () => {
                if (++lost === 1) second.lockWorker();
            },
        });
        second.server.uploads = first.server.uploads;
        await second.manager.restore(MINE);
        await settle(3_000);
        expect(lost).toBe(2);
        expect(second.item(id!).status).toBe('done');
    });

    test('one whose upload expired on the server while it waited is sent again as a new upload', async () => {
        const { id, second } = await halfSent();
        const entry = second.journal.entries.get(id)!;
        const state = second.api.uploadState.bind(second.api);
        // Cleared away with its unpublished file, though the folder is there to write in.
        second.api.uploadState = (async (ws, uploadId) => {
            if (second.server.begins.length === 0) throw gone('This upload no longer exists.');
            return state(ws, uploadId);
        }) as typeof state;
        await second.manager.attachFile(id, fakeFile(6 * CHUNK, 'movie.bin'));
        await settle(3_000);
        expect(second.item(id)).toMatchObject({ status: 'done', error: null });
        // New ids and a new key: nothing is sent again under the ones the store has seen.
        expect(second.calls).toContain('driveUploadPrepare');
        expect(second.server.begins).toHaveLength(1);
        expect(second.server.begins[0]!.objectId).not.toBe(entry.objectId);
        expect(second.server.completed.at(-1)!.parts).toEqual([1, 2, 3, 4, 5, 6]);
    });

    test('one that has grown since is sent as the file it is, and so is it after another reload', async () => {
        const { id, second } = await halfSent({ send: () => new Promise(() => {}) });
        const grown = Object.assign(fakeFile(7 * CHUNK, 'movie.bin', 2_000), {
            type: 'video/mp4',
        });
        await second.manager.attachFile(id, grown);
        await settle(500);
        // What the worker is asked to seal is what the file holds, or it refuses every part.
        expect(second.createdMetadata.at(-1)).toMatchObject({ size: 7 * CHUNK, mime: 'video/mp4' });
        expect(second.server.begins.at(-1)!.chunkCount).toBe(7);
        expect(second.item(id)).toMatchObject({
            status: 'uploading',
            size: 7 * CHUNK,
            chunkCount: 7,
        });
        const row = { name: 'movie.bin', size: 7 * CHUNK, lastModified: 2_000, type: 'video/mp4' };
        expect(second.journal.queued.get(id)!.file).toEqual(row);
        expect(second.journal.entries.get(id)!.file).toEqual(row);
    });

    test('one that was only waiting is tried again with Retry, not lost to a moment offline', async () => {
        const journal = createMemoryJournal();
        const first = harness({ journal, send: () => new Promise(() => {}) });
        first.manager.enqueue(
            ['a.bin', 'b.bin', 'c.bin'].map((name) => ({
                file: fakeFile(CHUNK, name),
                parent: node('root', null),
            })),
        );
        await settle(1_000);
        let down = true;
        const second = harness({
            journal,
            openNodes: async () => {
                if (down) throw new TypeError('Failed to fetch');
                return { parent: node('root', null) };
            },
        });
        await second.manager.restore(MINE);
        const waiting = second.state().uploads.find((item) => item.name === 'c.bin')!;
        await second.manager.attachFile(waiting.id, fakeFile(CHUNK, 'c.bin'));
        // What the panel offers Retry for.
        expect(second.item(waiting.id)).toMatchObject({ status: 'failed', needsFile: false });
        down = false;
        await second.manager.retry(waiting.id);
        await settle(2_000);
        expect(second.item(waiting.id).status).toBe('done');
    });

    test('a key change that finished meanwhile: what was sent is given up, and the file goes again under the folder’s key now', async () => {
        const { id, second } = await halfSent({
            // The folder opens; the unpublished file's own key, wrapped under its old one, does not.
            openNodes: async () => ({
                parent: { ...node('root', null), keyEpoch: 9 },
                unopened: true,
            }),
        });
        await second.manager.attachFile(id, fakeFile(6 * CHUNK, 'movie.bin'));
        await settle(3_000);
        expect(second.item(id)).toMatchObject({ status: 'done', error: null });
        expect(second.server.aborted).toEqual(['up-1']);
        expect(second.wrappedUnder).toEqual([9]);
        expect(second.calls).not.toContain('driveUploadReopen');
    });

    test('one the server finished while its keys changed is not sent a second time', async () => {
        const { id, second } = await halfSent({
            openNodes: async () => ({ parent: node('root', null), unopened: true }),
        });
        second.server.uploads.get('up-1')!.status = 'completed';
        await second.manager.attachFile(id, fakeFile(6 * CHUNK, 'movie.bin'));
        await settle(1_000);
        expect(second.item(id).status).toBe('done');
        expect(second.server.uploads.size).toBe(1);
        expect(second.server.aborted).toEqual([]);
    });
});

describe('a replacement', () => {
    /* Sam chose Replace on v1 and the tab went before anything was sent; it comes back. */
    async function waiting(options: Parameters<typeof shared>[0] = {}, older = false) {
        const journal = createMemoryJournal();
        const first = shared({ journal, openNodes: () => new Promise(() => {}) });
        const [id] = first.manager.enqueue([
            { file: fakeFile(CHUNK, 'plan.txt'), parent: first.folder(), replaces: first.file() },
        ]);
        await settle(100);
        const row = journal.queued.get(id!)!;
        expect(row.expectedVersionId).toBe('v1');
        if (older) {
            const { expectedVersionId: _, ...before } = row;
            journal.queued.set(id!, before);
        }
        const h = shared({ journal, ...options });
        await h.manager.restore({ shared: true });
        return { id: id!, h };
    }
    const expected = (h: ReturnType<typeof shared>) =>
        h.sent.map(({ input }) => (input.node.existing ? input.node.expectedVersionId : 'new'));

    test('chosen before a reload never goes over a version saved since', async () => {
        const { id, h } = await waiting();
        h.now.version = 'v2-mayas';
        await h.manager.attachFile(id, fakeFile(CHUNK, 'plan.txt'));
        await settle(3_000);
        expect(h.item(id).status).toBe('failed');
        // Nor when it is tried again: what was chosen stays what was chosen.
        await h.manager.retry(id);
        await settle(3_000);
        expect(h.item(id).status).toBe('failed');
        expect(new Set(expected(h))).toEqual(new Set(['v1']));
        expect(h.server.completed).toEqual([]);
    });

    test('whose older row doesn’t say which version was chosen asks again, over the file as it is now', async () => {
        const asked: { name: string; over: string | null }[] = [];
        const answers: ('replace' | { keep: string } | null)[] = [
            'replace',
            { keep: 'plan (2).txt' },
            null,
        ];
        const outcomes = [];
        for (const answer of answers) {
            const { id, h }: Awaited<ReturnType<typeof waiting>> = await waiting(
                {
                    askReplace: async ({ name, over }) => {
                        asked.push({ name, over: over.currentVersion?.id ?? null });
                        return answer;
                    },
                    childrenNow: async () => [h.file()],
                },
                true,
            );
            h.now.version = 'v2-mayas';
            await h.manager.attachFile(id, fakeFile(CHUNK, 'plan.txt'));
            await settle(3_000);
            outcomes.push([h.item(id).status, h.item(id).name, ...expected(h)]);
        }
        expect(asked).toEqual(Array(3).fill({ name: 'plan.txt', over: 'v2-mayas' }));
        expect(outcomes).toEqual([
            ['done', 'plan.txt', 'v2-mayas'],
            ['done', 'plan (2).txt', 'new'],
            ['cancelled', 'plan.txt'],
        ]);
    });

    test.each([true, false])(
        'whose older row’s file is called something else now never goes over it (another of its name there: %s)',
        async (another) => {
            // `plan` became archive.txt; a file made since may have its name.
            const named = (id: string, name: string, version: string): DriveNode => ({
                ...node(id, 'trips'),
                workspaceId: MAYAS,
                kind: 'file',
                name,
                currentVersion: { id: version } as DriveNode['currentVersion'],
            });
            const there = [
                named('plan', 'archive.txt', 'v9-archive'),
                ...(another ? [named('newer', 'Plan.txt', 'v1')] : []),
            ];
            const asked: string[] = [];
            const { id, h }: Awaited<ReturnType<typeof waiting>> = await waiting(
                {
                    childrenNow: async () => there,
                    openNodes: async (entry) => {
                        const over = 'replacesId' in entry ? entry.replacesId : null;
                        return {
                            parent: h.folder(),
                            replaces: there.find((file) => file.id === over),
                        };
                    },
                    askReplace: async ({ over }) => {
                        asked.push(over.id);
                        return 'replace';
                    },
                },
                true,
            );
            await h.manager.attachFile(id, fakeFile(CHUNK, 'plan.txt'));
            await settle(3_000);
            expect(h.item(id).status).toBe('done');
            // The file asked about is the file replaced; with none of the name, it is a new file.
            expect(asked).toEqual(another ? ['newer'] : []);
            expect(
                h.sent.map(({ input: { node: into } }) =>
                    into.existing ? [into.id, into.expectedVersionId] : 'new',
                ),
            ).toEqual([another ? ['newer', 'v1'] : 'new']);
        },
    );

    test('sealed while an older listing has put the file’s old key back is looked up again, never sent', async () => {
        // The look finds the file at epoch 4; a listing from before lands while its thumbnail renders.
        let held = 4;
        const h = shared({ heldEpoch: () => held });
        h.now.epoch = 4;
        const look = h.looks;
        const [id] = h.manager.enqueue([
            { file: fakeFile(CHUNK), parent: h.folder(), replaces: h.file() },
        ]);
        held = 1;
        await settle(1_500);
        expect(h.sent).toEqual([]);
        // Its own fresh listing opens the key again; one shared from moments ago would not.
        expect(look.at(-1)!.fresh).toBe(true);
        held = 4;
        await settle(5_000);
        expect(h.item(id!)).toMatchObject({ status: 'done', error: null });
        expect(h.sent.map(({ input }) => input.node.keyEpoch)).toEqual([4]);
    });
});
