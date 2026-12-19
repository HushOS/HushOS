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
     * So is a page asked for before the whole mirror was wiped (a sign-out, a family gone from
     * this device), by this tab or another, whatever it was asked from: nothing of what was wiped
     * is written back. Asking again asks the server, as whoever is signed in by then.
     *
     * A folder's tombstone takes the folder's row alone and is remembered (`purged`), in the same
     * write. What was inside stays until each row's own tombstone, minutes later, when the server's
     * purge job reaches it. Never drop it with the folder: one of those rows may have been moved
     * out first, with its own change on a later page that may not come in this pull, and what is
     * inside it did not change, so the feed never names it again.
     */
    apply(
        workspaceId: string,
        from: number,
        changes: NodeChange[],
        nextCursor: number,
    ): Promise<boolean>;
    rows(workspaceId: string): Promise<NodeView[]>;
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
     * (signing out deletes the whole database), and forgotten when the server refuses it. Never
     * kept over a wipe since `savedWorkspace` was read for that account: see `apply`.
     */
    savedWorkspace?(userId: string): Promise<WorkspaceView | null>;
    keepWorkspace?(userId: string, view: WorkspaceView): Promise<void>;
    forgetWorkspace?(userId: string): Promise<void>;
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
 * transaction, so the answer never depends on whether this tab heard of the deletion.
 */
const MADE = SAVED_WORKSPACE;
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
    /* Only on a saved workspace's record (`SAVED_WORKSPACE`). */
    view?: WorkspaceView;
    /* Only on `MADE`; none in a database an earlier version of the app made. */
    made?: string;
};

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
}

export function createIndexedDbMirror(name = 'hushos-drive-mirror'): TreeMirror {
    // Another tab, or this one, deleting the database (a family wiped from this device, sign-out)
    // makes it let go at once rather than block that; the next read opens it again.
    const open = cachedConnection<Schema>(name, 1, (db) => {
        db.createObjectStore('nodes', { keyPath: 'id' }).createIndex('workspace', 'workspaceId');
        void db.createObjectStore('cursors', { keyPath: 'workspaceId' }).put(made());
    });
    /* The database each workspace's cursor, or saved copy, was last read from: what is fetched next is for that one. */
    const readFrom = new Map<string, string | undefined>();
    async function read(key: string) {
        const tx = (await open()).transaction('cursors');
        const [record, self] = await Promise.all([tx.store.get(key), tx.store.get(MADE)]);
        readFrom.set(key, self?.made);
        return record;
    }
    /* Whether the database was wiped since `key` was read, asked in the transaction that writes it. */
    async function wipedSince(
        key: string,
        cursors: { get(key: string): Promise<CursorRecord | undefined> },
    ) {
        return readFrom.has(key) && readFrom.get(key) !== (await cursors.get(MADE))?.made;
    }
    return {
        async cursor(workspaceId) {
            return (await read(workspaceId))?.cursor ?? 0;
        },
        async apply(workspaceId, from, changes, nextCursor) {
            const db = await open();
            const tx = db.transaction(['nodes', 'cursors'], 'readwrite');
            const nodes = tx.objectStore('nodes');
            const cursors = tx.objectStore('cursors');
            const record = await cursors.get(workspaceId);
            const current = record?.cursor ?? 0;
            if (from > current || (await wipedSince(workspaceId, cursors))) {
                await tx.done;
                return false;
            }
            const purged = new Set(record?.purged);
            for (const change of changes) {
                if (change.changeSeq <= current) continue;
                if (change.kind === 'node') await nodes.put(change.node);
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
            await cursors.put(next);
            await tx.done;
            return true;
        },
        async rows(workspaceId) {
            const db = await open();
            return db.getAllFromIndex('nodes', 'workspace', workspaceId);
        },
        async snapshot(workspaceId) {
            const db = await open();
            const tx = db.transaction(['nodes', 'cursors'], 'readwrite');
            const cursors = tx.objectStore('cursors');
            const record = await cursors.get(workspaceId);
            const rows = await tx.objectStore('nodes').index('workspace').getAll(workspaceId);
            const purged = stillHolding(record?.purged ?? [], rows);
            if (record?.purged && purged.size < record.purged.length)
                await cursors.put({ ...record, purged: [...purged] });
            await tx.done;
            return { cursor: record?.cursor ?? 0, rows, purged };
        },
        async clearOld(workspaceId) {
            const db = await open();
            const tx = db.transaction(['nodes', 'cursors'], 'readwrite');
            const record = await tx.objectStore('cursors').get(workspaceId);
            if (record && !record.purged) await clearWorkspace(tx, workspaceId);
            await tx.done;
        },
        async clear(workspaceId) {
            const db = await open();
            const tx = db.transaction(['nodes', 'cursors'], 'readwrite');
            if (workspaceId === undefined) {
                await tx.objectStore('nodes').clear();
                await tx.objectStore('cursors').clear();
                await tx.objectStore('cursors').put(made());
            } else await clearWorkspace(tx, workspaceId);
            await tx.done;
        },
        async workspaces() {
            const db = await open();
            return (await db.getAllKeys('cursors')).filter((key) => !isSavedWorkspace(key));
        },
        async savedWorkspace(userId) {
            return (await read(SAVED_WORKSPACE + userId))?.view ?? null;
        },
        async keepWorkspace(userId, view) {
            const key = SAVED_WORKSPACE + userId;
            const tx = (await open()).transaction('cursors', 'readwrite');
            if (!(await wipedSince(key, tx.store)))
                await tx.store.put({ workspaceId: key, cursor: 0, view });
            await tx.done;
        },
        async forgetWorkspace(userId) {
            const db = await open();
            await db.delete('cursors', SAVED_WORKSPACE + userId);
        },
    };
}

/* The same contract in memory, for tests and for browsers without IndexedDB. */
export function createMemoryMirror(): TreeMirror {
    const nodes = new Map<string, NodeView>();
    const cursors = new Map<string, number>();
    const deleted = new Map<string, Set<string>>();
    const saved = new Map<string, WorkspaceView>();
    return {
        async cursor(workspaceId) {
            return cursors.get(workspaceId) ?? 0;
        },
        async apply(workspaceId, from, changes, nextCursor) {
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
            return true;
        },
        async rows(workspaceId) {
            return [...nodes.values()].filter((node) => node.workspaceId === workspaceId);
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
            } else {
                cursors.delete(workspaceId);
                deleted.delete(workspaceId);
            }
        },
        async workspaces() {
            return [...cursors.keys()];
        },
        async savedWorkspace(userId) {
            return structuredClone(saved.get(userId) ?? null);
        },
        async keepWorkspace(userId, view) {
            saved.set(userId, structuredClone(view));
        },
        async forgetWorkspace(userId) {
            saved.delete(userId);
        },
    };
}
