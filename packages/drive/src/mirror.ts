import type { DBSchema, IDBPTransaction } from 'idb';
import { cachedConnection } from './connection';
import type { NodeChange, NodeView, WorkspaceView } from './api';

/*
 * The tree mirror: every node of a workspace as the server serves it, kept on
 * this device so the catalogue can be rebuilt without the network and so an
 * interrupted build resumes where it stopped. Rows are envelopes and ids, the
 * same bytes the server holds; no name or key ever lands here. A page of the
 * change feed and the cursor it advances to are written in one transaction,
 * so the cursor never claims a page that was not kept.
 *
 * One workspace lives here at a time: opening another drops the rows of the
 * one before, so a shared machine never keeps two accounts' trees side by side.
 */

export interface TreeMirror {
    /*
     * Which database this is, made here when there is none: deleted and made again (a sign-out, a
     * family gone from this device, in this tab or another), it is another. Asked before what will
     * be written is fetched, and given with it (`apply`, `keepWorkspace`). Nothing else here makes
     * one when it is given: a late write or a clean-up leaves no empty database, whose name may say
     * which folder it was for.
     */
    database(): Promise<DatabaseId>;
    /* The last change sequence applied for this workspace; 0 when nothing has been. */
    cursor(workspaceId: string): Promise<number>;
    /*
     * Applies a page of the feed asked for from `from` and advances the cursor to
     * `nextCursor`, atomically. Every tab of this device writes here, each pulling from where
     * its own catalogue stands, so changes at or below the cursor are already here or newer
     * and are left alone: a slow page never puts back what another tab moved on or deleted.
     * A page asked for from past the cursor is refused (false), since the mirror was cleared
     * after it was asked for and the cursor would claim the gap: the caller pulls again from
     * no later than the cursor.
     *
     * A page asked for of another `database` than is here now throws MirrorWiped, whatever it was
     * asked from: nothing of what was wiped is written back, and that pull is over, never carried
     * on into the new one.
     *
     * A folder's tombstone takes the folder's row alone and is remembered (`purged`), in the same
     * write. What was inside stays until each row's own tombstone, minutes later, when the server's
     * purge job reaches it. Never drop it with the folder: one of those rows may have been moved
     * out first, with its own change on a later page that may not come in this pull, and what is
     * inside it did not change, so the feed never names it again.
     *
     * `confirmed`: this page is the pull's last, and the workspace was confirmed when it began
     * (`DriveClientOptions.confirms`). Every other page takes the mark back in the same write, so
     * rows of a pull that broke off are never read by `confirmed`.
     */
    apply(
        workspaceId: string,
        from: number,
        changes: NodeChange[],
        nextCursor: number,
        database?: DatabaseId,
        confirmed?: boolean,
    ): Promise<boolean>;
    /*
     * The rows, only as a confirmed pull left them at the server's head: what a family folder may be
     * drawn from before the server is asked (docs/family-fast-open-design.md 3.2). Null otherwise.
     */
    confirmed(workspaceId: string): Promise<NodeView[] | null>;
    rows(workspaceId: string): Promise<NodeView[]>;
    /* Whether the node's row is here, without reading the others: a tree of thousands takes a while. */
    holds?(workspaceId: string, nodeId: string): Promise<boolean>;
    /*
     * The rows, the cursor they stand at and the folders deleted forever that rows may still be
     * in, read together: another tab may clear in between. Rows below one of `purged` are hidden,
     * not missing a page. Those no row is in any more are forgotten here, where every row is read
     * anyway; each tombstone `apply` can't tell for a file's adds one.
     */
    snapshot(
        workspaceId: string,
    ): Promise<{ cursor: number; rows: NodeView[]; purged: Set<string> }>;
    /*
     * Forgets a workspace an older version of the app wrote, as its record without `purged` says:
     * until 2026-12 a deleted folder's contents were dropped with it, which lost what had been
     * moved out first (see `apply`), and nothing on disk says what is missing. `apply` never adds
     * `purged` to such a record, so a tab still running that version, whose writes leave it out,
     * has the mirror pulled again at the next load.
     */
    clearOld(workspaceId: string): Promise<void>;
    /* Forgets everything about `workspaceId`, or every workspace when none is named. */
    clear(workspaceId?: string): Promise<void>;
    /* Every workspace with rows or a cursor here. */
    workspaces(): Promise<string[]>;
    /*
     * The workspace as the server last served it to `userId`, its grant sealed under the account
     * key as served, so a reload draws before the server is asked (docs/fast-open-design.md, rules
     * 1 and 9): for drawing only, never for a write. Null when none is kept. Gone with `clear()`
     * (signing out deletes the whole database), and forgotten when the server refuses it. Not kept
     * when it was asked for of another `database`.
     */
    savedWorkspace?(userId: string): Promise<WorkspaceView | null>;
    keepWorkspace?(userId: string, view: WorkspaceView, database?: DatabaseId): Promise<void>;
    forgetWorkspace?(userId: string): Promise<void>;
    /*
     * The workspace's photo index as `keepPhotoIndex` was given it, sealed; null when there is none.
     * It goes with the rows it is a copy of: with `clear`, and with the database. `confirmedOnly`: as
     * for `confirmed`, a family folder's.
     */
    photoIndex?(workspaceId: string, confirmedOnly?: boolean): Promise<Uint8Array | null>;
    /* Kept only beside the workspace's rows, and only in the `database` they were written to. */
    keepPhotoIndex?(workspaceId: string, sealed: Uint8Array, database: DatabaseId): Promise<void>;
}
/* Null for one an earlier version of the app made. */
export type DatabaseId = string | null;

/* What was fetched was for a mirror deleted since: it is written nowhere. */
export class MirrorWiped extends Error {
    override name = 'MirrorWiped';
    constructor() {
        super('This browser’s copy of your drive was deleted. Try again.');
    }
}

/*
 * Where a saved workspace lives: a record of the cursors store of its own (a store of its own takes
 * a new database version, which shuts out tabs still running the old one), which no listing of
 * workspaces counts.
 */
const SAVED_WORKSPACE = 'workspace:';
const isSavedWorkspace = (key: string) => key.startsWith(SAVED_WORKSPACE);
/*
 * Which database this is, in a record like those (of no account): deleted and made again, it is
 * another. What a tab fetched for the one before is not written into it, checked in the write's own
 * transaction, so the answer never depends on whether this tab heard of the deletion
 * (`TreeMirror.database`).
 */
const MADE = SAVED_WORKSPACE;
/* A workspace's photo index, in a record like those. */
const PHOTO_INDEX = `${SAVED_WORKSPACE}photos:`;
const made = (): CursorRecord => ({ workspaceId: MADE, cursor: 0, made: crypto.randomUUID() });

interface Schema extends DBSchema {
    nodes: { key: string; value: NodeView; indexes: { workspace: string } };
    /*
     * `purged` is kept here, not in a store of its own: that takes a new database version, which
     * shuts out tabs still running the old one.
     */
    cursors: { key: string; value: CursorRecord };
}

type CursorRecord = {
    workspaceId: string;
    cursor: number;
    purged?: string[];
    /* A tab still running an earlier version writes the record without it, which takes it back. */
    confirmed?: true;
    /* Only on a saved workspace's record (`SAVED_WORKSPACE`). */
    view?: WorkspaceView;
    /* Only on `MADE`; none in a database an earlier version of the app made. */
    made?: string;
    /* Only on a photo index's record (`PHOTO_INDEX`). */
    photos?: Uint8Array;
};

/*
 * What an earlier version of the app kept: until 2026-12-22 the web's API client made Dates of the
 * times served, and they were written so. Read as the text they were served as (`toISOString`, on
 * both sides), so a row kept before orders and compares as one kept since. The value is this read's
 * own copy, changed in place; a row is all one or all the other, so the first time tells.
 */
function withTextTimes<T>(value: T): T {
    if (value && typeof value === 'object')
        for (const [key, held] of Object.entries(value))
            if (held instanceof Date) (value as Record<string, unknown>)[key] = held.toISOString();
            else withTextTimes(held);
    return value;
}
const asServed = (rows: NodeView[]) => {
    for (const row of rows) if (typeof row.createdAt !== 'string') withTextTimes(row);
    return rows;
};

/*
 * What `confirmed` asks of a record, for all that a family's folder may be drawn from before the server
 * answered. One without `purged` was written by an older version of the app since (`clearOld`).
 */
const isConfirmed = (record: CursorRecord | undefined) =>
    Boolean(record?.confirmed && record.purged);
/* The folders of `purged` that some row is in. */
function stillHolding(purged: Iterable<string>, rows: NodeView[]) {
    const parents = new Set(rows.map((row) => row.parentId));
    return new Set([...purged].filter((id) => parents.has(id)));
}

async function clearWorkspace(
    tx: IDBPTransaction<Schema, ('nodes' | 'cursors')[], 'readwrite'>,
    workspaceId: string,
) {
    const nodes = tx.objectStore('nodes');
    const cursors = tx.objectStore('cursors');
    // Alone here, as it nearly always is, its rows go at once rather than one by one.
    if ((await cursors.getAllKeys()).every((id) => id === workspaceId || isSavedWorkspace(id)))
        await nodes.clear();
    else {
        let cursor = await nodes.index('workspace').openKeyCursor(workspaceId);
        while (cursor) {
            await nodes.delete(cursor.primaryKey);
            cursor = await cursor.continue();
        }
    }
    await cursors.delete(workspaceId);
    await cursors.delete(PHOTO_INDEX + workspaceId);
}

/*
 * Whose mirror it is, for one deleted from under this tab (a sign-out, or the family's removal, in
 * another): `deleted` is told, and while `mayMake` says no, no pull makes it again (`database`
 * refuses), so a tab that missed the announcement doesn't put the tree back.
 */
export type MirrorKeeper = { mayMake(): boolean; deleted(): void };

export function createIndexedDbMirror(
    name = 'hushos-drive-mirror',
    keeper?: MirrorKeeper,
): TreeMirror {
    // Another tab, or this one, deleting the database (a family wiped from this device, sign-out)
    // makes it let go at once rather than block that; the next read opens it again.
    const open = cachedConnection<Schema>(
        name,
        1,
        (db) => {
            db.createObjectStore('nodes', { keyPath: 'id' }).createIndex(
                'workspace',
                'workspaceId',
            );
            void db.createObjectStore('cursors', { keyPath: 'workspaceId' }).put(made());
        },
        () => keeper?.deleted(),
    );
    type Cursors = { get(key: string): Promise<CursorRecord | undefined> };
    const idOf = async (cursors: Cursors) => (await cursors.get(MADE))?.made ?? null;
    /* The database to write into what was fetched for `database`; null when that one is gone. */
    const openFor = (database: DatabaseId | undefined) =>
        database === undefined ? open() : open.existing();
    /* Whether `database`, when given, is another than this, asked in the transaction that writes. */
    const another = async (database: DatabaseId | undefined, cursors: Cursors) =>
        database !== undefined && database !== (await idOf(cursors));
    return {
        async database() {
            if (keeper && !keeper.mayMake()) throw new MirrorWiped();
            return idOf((await open()).transaction('cursors').store);
        },
        async cursor(workspaceId) {
            return (await (await open.existing())?.get('cursors', workspaceId))?.cursor ?? 0;
        },
        async apply(workspaceId, from, changes, nextCursor, database, confirmed) {
            const db = await openFor(database);
            if (!db) throw new MirrorWiped();
            const tx = db.transaction(['nodes', 'cursors'], 'readwrite');
            // Whichever of its steps hears first that it ended, the others' word of it is let be.
            tx.done.catch(() => {});
            // The first row that failed: it ends the page, and the rest then say only that it ended.
            let failure: unknown;
            try {
                const nodes = tx.objectStore('nodes');
                const cursors = tx.objectStore('cursors');
                const wiped = await another(database, cursors);
                const record = await cursors.get(workspaceId);
                const current = record?.cursor ?? 0;
                if (wiped || from > current) {
                    await tx.done;
                    if (wiped) throw new MirrorWiped();
                    return false;
                }
                const purged = new Set(record?.purged);
                for (const change of changes) {
                    if (change.changeSeq <= current) continue;
                    // Not waited for one by one, which took most of a large drive's first pull. One that
                    // fails takes the whole page with it, cursor and all.
                    if (change.kind === 'node')
                        nodes.put(change.node).catch((error: unknown) => (failure ??= error));
                    else if (change.kind === 'tombstone') {
                        // One never held may be a folder too: a pull from nothing gets what is inside
                        // a purged folder, and the folder only as its tombstone.
                        const row = await nodes.get(change.nodeId);
                        if (row) await nodes.delete(change.nodeId);
                        if (row?.kind !== 'file') purged.add(change.nodeId);
                    }
                }
                const next: CursorRecord = { workspaceId, cursor: Math.max(current, nextCursor) };
                if (!record || record.purged) next.purged = [...purged];
                // Never behind another tab's pull, which may be partway past where this one ended.
                if (confirmed && nextCursor >= current) next.confirmed = true;
                await cursors.put(next);
                await tx.done;
                return true;
            } catch (error) {
                throw failure ?? error;
            }
        },
        async confirmed(workspaceId) {
            const db = await open.existing();
            if (!db) return null;
            const tx = db.transaction(['nodes', 'cursors']);
            const record = await tx.objectStore('cursors').get(workspaceId);
            const rows = isConfirmed(record)
                ? asServed(await tx.objectStore('nodes').index('workspace').getAll(workspaceId))
                : null;
            await tx.done;
            return rows;
        },
        async rows(workspaceId) {
            const db = await open.existing();
            return db ? asServed(await db.getAllFromIndex('nodes', 'workspace', workspaceId)) : [];
        },
        async holds(workspaceId, nodeId) {
            const row = await (await open.existing())?.get('nodes', nodeId);
            return row?.workspaceId === workspaceId;
        },
        async snapshot(workspaceId) {
            const db = await open.existing();
            if (!db) return { cursor: 0, rows: [], purged: new Set() };
            const tx = db.transaction(['nodes', 'cursors'], 'readwrite');
            const cursors = tx.objectStore('cursors');
            const record = await cursors.get(workspaceId);
            const rows = asServed(
                await tx.objectStore('nodes').index('workspace').getAll(workspaceId),
            );
            const purged = stillHolding(record?.purged ?? [], rows);
            if (record?.purged && purged.size < record.purged.length)
                await cursors.put({ ...record, purged: [...purged] });
            await tx.done;
            return { cursor: record?.cursor ?? 0, rows, purged };
        },
        async clearOld(workspaceId) {
            const db = await open.existing();
            if (!db) return;
            const tx = db.transaction(['nodes', 'cursors'], 'readwrite');
            const record = await tx.objectStore('cursors').get(workspaceId);
            if (record && !record.purged) await clearWorkspace(tx, workspaceId);
            await tx.done;
        },
        async clear(workspaceId) {
            const db = await open.existing();
            if (!db) return;
            const tx = db.transaction(['nodes', 'cursors'], 'readwrite');
            if (workspaceId === undefined) {
                await tx.objectStore('nodes').clear();
                await tx.objectStore('cursors').clear();
                await tx.objectStore('cursors').put(made());
            } else await clearWorkspace(tx, workspaceId);
            await tx.done;
        },
        async workspaces() {
            const db = await open.existing();
            const keys = (await db?.getAllKeys('cursors')) ?? [];
            return keys.filter((key) => !isSavedWorkspace(key));
        },
        async savedWorkspace(userId) {
            const db = await open.existing();
            const view = (await db?.get('cursors', SAVED_WORKSPACE + userId))?.view;
            return view ? withTextTimes(view) : null;
        },
        async keepWorkspace(userId, view, database) {
            const tx = (await openFor(database))?.transaction('cursors', 'readwrite');
            if (!tx) return;
            if (!(await another(database, tx.store)))
                await tx.store.put({ workspaceId: SAVED_WORKSPACE + userId, cursor: 0, view });
            await tx.done;
        },
        async forgetWorkspace(userId) {
            await (await open.existing())?.delete('cursors', SAVED_WORKSPACE + userId);
        },
        async photoIndex(workspaceId, confirmedOnly) {
            const db = await open.existing();
            if (!db) return null;
            const { store } = db.transaction('cursors');
            const [record, kept] = await Promise.all([
                store.get(workspaceId),
                store.get(PHOTO_INDEX + workspaceId),
            ]);
            if (!record || (confirmedOnly && !isConfirmed(record))) return null;
            return kept?.photos ?? null;
        },
        async keepPhotoIndex(workspaceId, sealed, database) {
            const tx = (await open.existing())?.transaction('cursors', 'readwrite');
            if (!tx) return;
            if (!(await another(database, tx.store)) && (await tx.store.getKey(workspaceId)))
                await tx.store.put({
                    workspaceId: PHOTO_INDEX + workspaceId,
                    cursor: 0,
                    photos: sealed,
                });
            await tx.done;
        },
    };
}

/* The same contract in memory, for tests and for browsers without IndexedDB. */
export function createMemoryMirror(): TreeMirror {
    const nodes = new Map<string, NodeView>();
    const cursors = new Map<string, number>();
    const deleted = new Map<string, Set<string>>();
    const saved = new Map<string, WorkspaceView>();
    const confirmedAt = new Set<string>();
    const photos = new Map<string, Uint8Array>();
    let made = crypto.randomUUID();
    return {
        async database() {
            return made;
        },
        async cursor(workspaceId) {
            return cursors.get(workspaceId) ?? 0;
        },
        async apply(workspaceId, from, changes, nextCursor, database, confirmed) {
            if (database !== undefined && database !== made) throw new MirrorWiped();
            const current = cursors.get(workspaceId) ?? 0;
            if (from > current) return false;
            const purged = deleted.get(workspaceId) ?? new Set<string>();
            for (const change of changes) {
                if (change.changeSeq <= current) continue;
                if (change.kind === 'node') nodes.set(change.node.id, change.node);
                else if (change.kind === 'tombstone') {
                    const row = nodes.get(change.nodeId);
                    nodes.delete(change.nodeId);
                    if (row?.kind !== 'file') purged.add(change.nodeId);
                }
            }
            cursors.set(workspaceId, Math.max(current, nextCursor));
            deleted.set(workspaceId, purged);
            if (confirmed && nextCursor >= current) confirmedAt.add(workspaceId);
            else confirmedAt.delete(workspaceId);
            return true;
        },
        async confirmed(workspaceId) {
            if (!confirmedAt.has(workspaceId)) return null;
            return [...nodes.values()].filter((node) => node.workspaceId === workspaceId);
        },
        async rows(workspaceId) {
            return [...nodes.values()].filter((node) => node.workspaceId === workspaceId);
        },
        async holds(workspaceId, nodeId) {
            return nodes.get(nodeId)?.workspaceId === workspaceId;
        },
        async snapshot(workspaceId) {
            const rows = [...nodes.values()].filter((node) => node.workspaceId === workspaceId);
            const purged = stillHolding(deleted.get(workspaceId) ?? [], rows);
            deleted.set(workspaceId, purged);
            return { cursor: cursors.get(workspaceId) ?? 0, rows, purged: new Set(purged) };
        },
        // Nothing here outlives the version that wrote it.
        async clearOld() {},
        async clear(workspaceId) {
            for (const [id, node] of nodes)
                if (workspaceId === undefined || node.workspaceId === workspaceId) nodes.delete(id);
            if (workspaceId === undefined) {
                cursors.clear();
                deleted.clear();
                saved.clear();
                confirmedAt.clear();
                photos.clear();
                made = crypto.randomUUID();
            } else {
                cursors.delete(workspaceId);
                confirmedAt.delete(workspaceId);
                deleted.delete(workspaceId);
                photos.delete(workspaceId);
            }
        },
        async workspaces() {
            return [...cursors.keys()];
        },
        async savedWorkspace(userId) {
            return structuredClone(saved.get(userId) ?? null);
        },
        async keepWorkspace(userId, view, database) {
            if (database === undefined || database === made)
                saved.set(userId, structuredClone(view));
        },
        async forgetWorkspace(userId) {
            saved.delete(userId);
        },
        async photoIndex(workspaceId, confirmedOnly) {
            if (!cursors.has(workspaceId) || (confirmedOnly && !confirmedAt.has(workspaceId)))
                return null;
            return photos.get(workspaceId) ?? null;
        },
        async keepPhotoIndex(workspaceId, sealed, database) {
            if (database === made && cursors.has(workspaceId))
                photos.set(workspaceId, sealed.slice());
        },
    };
}
