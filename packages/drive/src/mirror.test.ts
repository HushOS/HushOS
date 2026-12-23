import 'fake-indexeddb/auto';
import { deleteDB, openDB } from 'idb';
import { describe, expect, test, vi } from 'vitest';
import type { NodeChange, NodeView, WorkspaceView } from './api';
import { createIndexedDbMirror, createMemoryMirror, MirrorWiped, type TreeMirror } from './mirror';

/*
 * Every tab of a device writes to one mirror, each pulling the feed from where
 * its own catalogue stands. A page fetched before another tab's later one can
 * land after it; what it carries is older than what the mirror holds, and
 * putting it back would leave the disk with a moved node in its old place, or
 * a deleted one back, until the next rebuild. And a tab can clear the mirror
 * while another's page is on its way: that page must not let the cursor claim
 * the changes in between. A folder deleted forever leaves its contents on the
 * disk, since one of them may have been moved out first, and is remembered until
 * the server has tombstoned the last of them.
 */

const WS = 'ws';

const put = (
    id: string,
    parentId: string | null,
    changeSeq: number,
    kind: 'file' | 'folder' = 'file',
): NodeChange => ({
    kind: 'node',
    changeSeq,
    node: { id, workspaceId: WS, parentId, changeSeq, kind } as NodeView,
});
const gone = (id: string, parentId: string, changeSeq: number): NodeChange => ({
    kind: 'tombstone',
    changeSeq,
    nodeId: id,
    parentId,
});
const held = async (mirror: TreeMirror) =>
    Object.fromEntries((await mirror.rows(WS)).map((r) => [r.id, [r.parentId, r.changeSeq]]));

describe.each([
    ['in memory', () => createMemoryMirror()],
    ['in IndexedDB', () => createIndexedDbMirror(`mirror-${Math.random()}`)],
])('the tree mirror %s', (_, make) => {
    test('says which rows it holds, of the workspace asked about and no other', async () => {
        const mirror = make();
        expect(await mirror.holds!(WS, 'a')).toBe(false);
        await mirror.apply(WS, 0, [put('root', null, 1, 'folder'), put('a', 'root', 2)], 2);
        expect(await mirror.holds!(WS, 'a')).toBe(true);
        expect(await mirror.holds!('another', 'a')).toBe(false);
        await mirror.apply(WS, 2, [gone('a', 'root', 3)], 3);
        expect(await mirror.holds!(WS, 'a')).toBe(false);
    });

    test('a page older than the cursor never puts back a node moved or deleted since', async () => {
        const mirror = make();
        await mirror.apply(
            WS,
            0,
            [put('root', null, 1, 'folder'), put('a', 'root', 2), put('b', 'root', 3, 'folder')],
            3,
        );
        // Other tabs: "a" moved into "b", then back to the top, and "b" deleted forever.
        await mirror.apply(WS, 3, [put('a', 'b', 4)], 4);
        await mirror.apply(WS, 4, [put('a', 'root', 5), gone('b', 'root', 6)], 6);
        // This tab's slower pages, fetched before either.
        expect(await mirror.apply(WS, 3, [put('a', 'b', 4)], 4)).toBe(true);
        expect(await mirror.apply(WS, 2, [put('b', 'root', 3, 'folder')], 3)).toBe(true);

        expect(await held(mirror)).toEqual({ root: [null, 1], a: ['root', 5] });
        expect(await mirror.cursor(WS)).toBe(6);
    });

    test('a page asked for before the mirror was cleared is refused, so the cursor claims no gap', async () => {
        const mirror = make();
        await mirror.apply(WS, 0, [put('root', null, 1, 'folder'), put('a', 'root', 2)], 2);
        // Another tab clears it and starts over; this tab's page, from 2, lands meanwhile.
        await mirror.clear(WS);
        expect(await mirror.apply(WS, 2, [put('b', 'root', 3)], 3)).toBe(false);
        expect(await mirror.cursor(WS)).toBe(0);
        // The other tab's pull goes on from where the mirror stands, and misses nothing.
        await mirror.apply(WS, 0, [put('root', null, 1, 'folder'), put('a', 'root', 2)], 2);
        await mirror.apply(WS, 2, [put('b', 'root', 3)], 3);
        expect(await held(mirror)).toEqual({ root: [null, 1], a: ['root', 2], b: ['root', 3] });
    });

    test('what was fetched for a mirror wiped since is written nowhere, though this tab has read the new one', async () => {
        const mirror = make();
        const before = await mirror.database();
        await mirror.apply(WS, 0, [put('root', null, 1, 'folder')], 1, before);
        await mirror.clear();
        // Another pull of this tab's, begun since, is for the one here now.
        const now = await mirror.database();
        expect(await mirror.cursor(WS)).toBe(0);
        await expect(
            mirror.apply(WS, 0, [put('root', null, 1, 'folder')], 1, before),
        ).rejects.toThrow(MirrorWiped);
        await mirror.keepWorkspace!('me', { workspaceId: WS } as WorkspaceView, before);
        expect(await mirror.savedWorkspace!('me')).toBeNull();
        expect(await held(mirror)).toEqual({});
        expect(await mirror.apply(WS, 0, [put('root', null, 1, 'folder')], 1, now)).toBe(true);
    });

    test('clearing one workspace leaves another’s rows and cursor', async () => {
        const mirror = make();
        const other = put('theirs', null, 1, 'folder');
        if (other.kind === 'node') other.node.workspaceId = 'other';
        await mirror.apply('other', 0, [other], 1);
        await mirror.apply(WS, 0, [put('root', null, 1, 'folder')], 1);
        await mirror.clear(WS);
        expect(await held(mirror)).toEqual({});
        expect((await mirror.rows('other')).map((row) => row.id)).toEqual(['theirs']);
        expect(await mirror.workspaces()).toEqual(['other']);
        await mirror.clear('other');
        expect(await mirror.rows('other')).toEqual([]);
    });

    test('its rows count as confirmed only as a confirmed pull left them at the head', async () => {
        const mirror = make();
        const ids = async () => (await mirror.confirmed(WS))?.map((row) => row.id).sort() ?? null;
        await mirror.apply(WS, 0, [put('root', null, 1, 'folder')], 1);
        expect(await ids()).toBeNull();
        await mirror.apply(WS, 1, [put('a', 'root', 2)], 2, undefined, true);
        expect(await ids()).toEqual(['a', 'root']);
        // The next pull breaks off after its first page: what it brought is confirmed by nothing.
        await mirror.apply(WS, 2, [put('b', 'root', 3)], 3);
        expect(await ids()).toBeNull();
        await mirror.apply(WS, 3, [], 3, undefined, true);
        expect(await ids()).toEqual(['a', 'b', 'root']);
        // Another tab is partway past where this tab's confirmed pull ended.
        await mirror.apply(WS, 3, [put('c', 'root', 4)], 4);
        await mirror.apply(WS, 3, [], 3, undefined, true);
        expect(await ids()).toBeNull();
        await mirror.clear(WS);
        expect(await ids()).toBeNull();
    });

    test('a deleted folder leaves what was inside it, and is remembered until the last of it goes', async () => {
        const mirror = make();
        const purged = async () => [...(await mirror.snapshot(WS)).purged].sort();
        await mirror.apply(
            WS,
            0,
            [
                put('root', null, 1, 'folder'),
                put('taxes', 'root', 2, 'folder'),
                put('receipts', 'taxes', 3, 'folder'),
                put('scan.pdf', 'receipts', 4),
                put('old.txt', 'root', 5),
            ],
            5,
        );
        await mirror.apply(WS, 5, [gone('taxes', 'root', 6), gone('old.txt', 'root', 7)], 7);
        expect(await held(mirror)).toEqual({
            root: [null, 1],
            receipts: ['taxes', 3],
            'scan.pdf': ['receipts', 4],
        });
        expect(await purged()).toEqual(['taxes']);
        // The server's purge job, a level at a time.
        await mirror.apply(WS, 7, [gone('receipts', 'taxes', 8)], 8);
        expect(await purged()).toEqual(['receipts']);
        await mirror.apply(WS, 8, [gone('scan.pdf', 'receipts', 9)], 9);
        expect(await purged()).toEqual([]);
        expect(await held(mirror)).toEqual({ root: [null, 1] });
    });

    test('a deleted folder this device never held is remembered for what arrived inside it, until the mirror is cleared', async () => {
        const mirror = make();
        // A pull from nothing: the contents come live, the folder only as its tombstone.
        const page = [put('root', null, 1, 'folder'), put('scan.pdf', 'taxes', 4)];
        await mirror.apply(WS, 0, [...page, gone('taxes', 'root', 6)], 6);
        expect([...(await mirror.snapshot(WS)).purged]).toEqual(['taxes']);

        // Started over, a row whose folder has not come is a missed page again.
        await mirror.clear(WS);
        await mirror.apply(WS, 0, page, 4);
        expect([...(await mirror.snapshot(WS)).purged]).toEqual([]);
    });
});

describe('a mirror an older version of the app wrote', () => {
    test('is let go of, again after a tab still running that version wrote to it, and never otherwise', async () => {
        const name = `mirror-${Math.random()}`;
        const mirror = createIndexedDbMirror(name);
        const pull = () => mirror.apply(WS, 0, [put('root', null, 1, 'folder')], 1);
        const oldTabWrites = async () => {
            const db = await openDB(name);
            await db.put('cursors', { workspaceId: WS, cursor: 1 });
            db.close();
        };
        await pull();
        await mirror.clearOld(WS);
        expect(await mirror.cursor(WS)).toBe(1);

        await oldTabWrites();
        // A page from a tab of this version does not vouch for what the old one may have dropped.
        await mirror.apply(WS, 1, [put('a', 'root', 2)], 2);
        await mirror.clearOld(WS);
        expect(await mirror.cursor(WS)).toBe(0);
        expect(await held(mirror)).toEqual({});
    });
});

describe.each([
    ['in memory', () => createMemoryMirror()],
    ['in IndexedDB', () => createIndexedDbMirror(`mirror-${Math.random()}`)],
])('the photo index beside the rows, %s', (_, make) => {
    const sealed = Uint8Array.of(1, 2, 3);
    async function withRows() {
        const mirror = make();
        const database = await mirror.database();
        await mirror.apply(WS, 0, [put('root', null, 1, 'folder')], 1, database, true);
        return { mirror, database };
    }

    test('is kept for its own workspace, and counts as none', async () => {
        const { mirror, database } = await withRows();
        await mirror.keepPhotoIndex!(WS, sealed, database);
        expect(Array.from((await mirror.photoIndex!(WS))!)).toEqual([1, 2, 3]);
        expect(await mirror.photoIndex!('another')).toBeNull();
        expect(await mirror.workspaces()).toEqual([WS]);
    });

    test('goes with the rows it is a copy of, and isn’t kept without them', async () => {
        const { mirror, database } = await withRows();
        await mirror.keepPhotoIndex!(WS, sealed, database);
        await mirror.clear(WS);
        expect(await mirror.photoIndex!(WS)).toBeNull();
        // Sealed before the rows went, written after: the server refused the folder meanwhile.
        await mirror.keepPhotoIndex!(WS, sealed, database);
        await mirror.apply(WS, 0, [put('root', null, 1, 'folder')], 1, database, true);
        expect(await mirror.photoIndex!(WS)).toBeNull();
    });

    test('is answered as confirmed only while the rows are', async () => {
        const { mirror, database } = await withRows();
        await mirror.keepPhotoIndex!(WS, sealed, database);
        expect(await mirror.photoIndex!(WS, true)).not.toBeNull();
        await mirror.apply(WS, 1, [put('a', 'root', 2)], 2, database);
        expect(await mirror.photoIndex!(WS, true)).toBeNull();
        expect(await mirror.photoIndex!(WS)).not.toBeNull();
    });
});

test('a page whose write the browser ends partway leaves none of its rows and its cursor where it was', async () => {
    const mirror = createIndexedDbMirror(`mirror-${Math.random()}`);
    await mirror.apply(WS, 0, [put('root', null, 1, 'folder')], 1);
    const page = [put('a', 'root', 2), put('b', 'root', 3), put('c', 'root', 4)];
    // A full disk: rows already taken, the transaction is ended under the rest.
    const write = Reflect.get(IDBObjectStore.prototype, 'put') as (
        this: IDBObjectStore,
        ...args: Parameters<IDBObjectStore['put']>
    ) => IDBRequest<IDBValidKey>;
    const full = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (
        this: IDBObjectStore,
        ...args
    ) {
        const request = write.apply(this, args);
        if ((args[0] as NodeView).id === 'b')
            request.addEventListener('success', () => request.transaction!.abort());
        return request;
    });
    try {
        await expect(mirror.apply(WS, 1, page, 4)).rejects.toThrow();
    } finally {
        full.mockRestore();
    }
    expect(await mirror.cursor(WS)).toBe(1);
    expect(await held(mirror)).toEqual({ root: [null, 1] });

    expect(await mirror.apply(WS, 1, page, 4)).toBe(true);
    expect(Object.keys(await held(mirror)).sort()).toEqual(['a', 'b', 'c', 'root']);
});

test('a page says what its first failed row failed of, not only that the write ended', async () => {
    const mirror = createIndexedDbMirror(`mirror-${Math.random()}`);
    await mirror.apply(WS, 0, [put('root', null, 1, 'folder'), put('b', 'root', 2)], 2);
    const write = Reflect.get(IDBObjectStore.prototype, 'put') as (
        this: IDBObjectStore,
        ...args: Parameters<IDBObjectStore['put']>
    ) => IDBRequest<IDBValidKey>;
    const full = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (
        this: IDBObjectStore,
        ...args
    ) {
        // Taken, then refused by the store, as a full disk refuses it: it holds a b already.
        if ((args[0] as NodeView).id === 'b') return this.add(args[0]);
        return write.apply(this, args);
    });
    try {
        const page = [put('a', 'root', 3), put('b', 'root', 4), put('c', 'root', 5)];
        await expect(mirror.apply(WS, 2, page, 5)).rejects.toMatchObject({
            name: 'ConstraintError',
        });
    } finally {
        full.mockRestore();
    }
    expect(await mirror.cursor(WS)).toBe(2);
});

test('a family’s photo index is no more to be drawn than its rows, after an older app wrote there', async () => {
    const name = `mirror-${Math.random()}`;
    const mirror = createIndexedDbMirror(name);
    const database = await mirror.database();
    await mirror.apply(WS, 0, [put('root', null, 1, 'folder')], 1, database, true);
    await mirror.keepPhotoIndex!(WS, Uint8Array.of(1), database);
    // A tab still running the version before `purged`: it writes the record without what it doesn't know.
    const older = await openDB(name);
    await older.put('cursors', { workspaceId: WS, cursor: 1 });
    older.close();
    await mirror.apply(WS, 1, [put('a', 'root', 2)], 2, database, true);
    expect(await mirror.confirmed(WS)).toBeNull();
    expect(await mirror.photoIndex!(WS, true)).toBeNull();
    expect(await mirror.photoIndex!(WS)).not.toBeNull();
});

test('a photo index sealed before a sign-out makes no database after it, and is in no other', async () => {
    const name = `mirror-${Math.random()}`;
    const mirror = createIndexedDbMirror(name);
    const database = await mirror.database();
    await mirror.apply(WS, 0, [put('root', null, 1, 'folder')], 1, database);
    await deleteDB(name);
    await mirror.keepPhotoIndex!(WS, Uint8Array.of(1), database);
    expect(await mirror.photoIndex!(WS)).toBeNull();
    expect((await indexedDB.databases()).map((held) => held.name)).not.toContain(name);
    // Somebody signs in again, on the same workspace: the rows are new, and so is the database.
    await mirror.apply(WS, 0, [put('root', null, 1, 'folder')], 1, await mirror.database());
    await mirror.keepPhotoIndex!(WS, Uint8Array.of(1), database);
    expect(await mirror.photoIndex!(WS)).toBeNull();
});
