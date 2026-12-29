import {
    forceCloseDatabase,
    IDBCursor,
    IDBCursorWithValue,
    IDBDatabase,
    IDBFactory,
    IDBIndex,
    IDBKeyRange,
    IDBObjectStore,
    IDBOpenDBRequest,
    IDBRequest,
    IDBTransaction,
    IDBVersionChangeEvent,
} from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NodeChange, WorkspaceView } from './api';
import { databaseExists } from './connection';
import {
    createIndexedDbJournal,
    createIndexedDbRunJournal,
    type JournalEntry,
    type QueuedEntry,
} from './journal';
import { createIndexedDbMirror, MirrorWiped } from './mirror';

/*
 * The upload journal and the tree mirror each keep one IndexedDB connection. It has to let go
 * when another tab deletes the database (sign-out there, a family wiped), and be replaced when
 * the browser closes it on its own or an open fails; otherwise every later call fails on a dead
 * connection until the page reloads, or the other tab's deletion waits forever.
 */

/* Every connection opened, as the browser hands it over. */
let opened: IDBDatabase[] = [];
let factory: IDBFactory;

beforeEach(() => {
    const globals = {
        IDBCursor,
        IDBCursorWithValue,
        IDBDatabase,
        IDBIndex,
        IDBKeyRange,
        IDBObjectStore,
        IDBOpenDBRequest,
        IDBRequest,
        IDBTransaction,
        IDBVersionChangeEvent,
    };
    for (const [name, value] of Object.entries(globals)) vi.stubGlobal(name, value);
    factory = new IDBFactory();
    opened = [];
    const open = factory.open.bind(factory);
    factory.open = (name: string, version?: number) => {
        const request = open(name, version);
        request.addEventListener('success', () => opened.push(request.result));
        return request;
    };
    vi.stubGlobal('indexedDB', factory);
});
afterEach(() => vi.unstubAllGlobals());

/* Another tab deleting the database: 'deleted', or 'blocked' when a connection held on past 1 s. */
function deleteFromAnotherTab(name: string) {
    return new Promise<'deleted' | 'blocked'>((resolve, reject) => {
        const request = factory.deleteDatabase(name);
        const timer = setTimeout(() => resolve('blocked'), 1_000);
        request.onsuccess = () => {
            clearTimeout(timer);
            resolve('deleted');
        };
        request.onerror = () => reject(request.error);
    });
}

/* A newer version of the database already on disk: opening the older one fails with VersionError. */
function openNewer(name: string, version: number) {
    return new Promise<void>((resolve, reject) => {
        const request = factory.open(name, version);
        request.onsuccess = () => {
            request.result.close();
            resolve();
        };
        request.onerror = () => reject(request.error);
    });
}

const entry = (id: string) =>
    ({ id, workspaceId: 'ws-1', updatedAt: 1 }) as unknown as JournalEntry;

describe('the upload journal', () => {
    it('lets another tab delete its database, then opens a new one on the next call', async () => {
        const name = `journal-${Math.random()}`;
        const journal = createIndexedDbJournal(name);
        await journal.put(entry('a'));

        expect(await deleteFromAnotherTab(name)).toBe('deleted');
        // The deletion took the entry; the journal works on the database it opens again.
        expect(await journal.listAll()).toEqual([]);
        await journal.put(entry('b'));
        expect((await journal.listAll()).map((row) => row.id)).toEqual(['b']);
    });

    it('opens a new connection after the browser closed its connection', async () => {
        const journal = createIndexedDbJournal(`journal-${Math.random()}`);
        await journal.put(entry('a'));
        forceCloseDatabase(opened.at(-1)! as never);

        await journal.put(entry('b'));
        expect((await journal.listAll()).map((row) => row.id).sort()).toEqual(['a', 'b']);
        expect(opened).toHaveLength(2);
    });

    it('tries the open again on the next call after one failed', async () => {
        const name = `journal-${Math.random()}`;
        // Newer than the journal's own version (3, since save runs' rows joined it).
        await openNewer(name, 4);
        const journal = createIndexedDbJournal(name);
        await expect(journal.listAll()).rejects.toMatchObject({ name: 'VersionError' });

        expect(await deleteFromAnotherTab(name)).toBe('deleted');
        expect(await journal.listAll()).toEqual([]);
    });

    it('forgets both rows of an upload, or neither', async () => {
        const journal = createIndexedDbJournal(`journal-${Math.random()}`);
        const count = async () => {
            const { entries, waiting } = await journal.get('a');
            return [entries.length, waiting.length];
        };
        await journal.put(entry('a'));
        await journal.putQueued(entry('a') as unknown as QueuedEntry);
        // The disk gives out at the queued row.
        const db = opened.at(-1)!;
        const transaction = db.transaction.bind(db);
        const asked = vi.spyOn(db, 'transaction').mockImplementation((stores, ...rest) => {
            const tx = transaction(stores, ...rest);
            if ([stores].flat().includes('queued')) queueMicrotask(() => tx.abort());
            return tx;
        });
        await expect(journal.forget('a')).rejects.toThrow();
        asked.mockRestore();
        expect(await count()).toEqual([1, 1]);
        await journal.forget('a');
        expect(await count()).toEqual([0, 0]);
    });
});

describe('the save runs’ journal', () => {
    it('lets a connection that refused a read, a removal or an update go, and the next call opens a fresh one', async () => {
        const runs = createIndexedDbRunJournal(`runs-${Math.random()}`);
        const row = { id: 'r', workspaceId: 'ws', nodeIds: [], uploadIds: [], at: 1 };
        await runs.put(row);
        for (const call of [
            () => runs.list(),
            () => runs.remove('none'),
            () => runs.update!('r', (held) => held),
        ]) {
            const before = opened.length;
            // Closed with no close event (as WebKit closes connections on its own).
            opened.at(-1)!.close();
            await expect(call()).rejects.toThrow();
            await call();
            expect(opened.length).toBe(before + 1);
        }
        expect(await runs.list()).toEqual([row]);
    });
});

describe('the tree mirror', () => {
    it('lets another tab delete its database, then opens a new one on the next read', async () => {
        const name = `mirror-${Math.random()}`;
        const mirror = createIndexedDbMirror(name);
        await mirror.apply('ws-1', 0, [], 7);

        expect(await deleteFromAnotherTab(name)).toBe('deleted');
        expect(await mirror.cursor('ws-1')).toBe(0);
        await mirror.apply('ws-1', 0, [], 9);
        expect(await mirror.cursor('ws-1')).toBe(9);
    });

    it('leaves no database behind when what comes late, or cleans up, finds its own deleted', async () => {
        const name = `mirror:${Math.random()}`;
        const mirror = createIndexedDbMirror(name);
        const before = await mirror.database();
        await mirror.apply('ws-1', 0, [], 7, before);
        await mirror.keepWorkspace!('me', { workspaceId: 'ws-1' } as WorkspaceView, before);
        expect(await deleteFromAnotherTab(name)).toBe('deleted');

        await expect(mirror.apply('ws-1', 7, [], 9, before)).rejects.toThrow(MirrorWiped);
        await mirror.keepWorkspace!('me', { workspaceId: 'ws-1' } as WorkspaceView, before);
        await mirror.forgetWorkspace!('me');
        await mirror.clearOld('ws-1');
        await mirror.clear('ws-1');
        expect(await mirror.savedWorkspace!('me')).toBeNull();
        expect(await mirror.workspaces()).toEqual([]);
        expect(await mirror.rows('ws-1')).toEqual([]);
        expect(await mirror.snapshot('ws-1')).toEqual({ cursor: 0, rows: [], purged: new Set() });
        expect((await factory.databases()).map((db) => db.name)).toEqual([]);
    });

    it('is not made again by the next pull in a tab that heard of a sign-out only as the deletion', async () => {
        const name = `mirror:${Math.random()}`;
        const tab = { signedIn: true };
        const mirror = createIndexedDbMirror(name, {
            mayMake: () => tab.signedIn,
            deleted: () => void (tab.signedIn = false),
        });
        await mirror.apply('ws-1', 0, [], 7, await mirror.database());
        expect(await deleteFromAnotherTab(name)).toBe('deleted');
        await expect(mirror.database()).rejects.toThrow(MirrorWiped);
        expect((await factory.databases()).map((db) => db.name)).toEqual([]);
        tab.signedIn = true;
        expect(await mirror.database()).not.toBeNull();
    });

    it('opens a new connection after the browser closed its connection', async () => {
        const mirror = createIndexedDbMirror(`mirror-${Math.random()}`);
        await mirror.apply('ws-1', 0, [], 7);
        forceCloseDatabase(opened.at(-1)! as never);

        expect(await mirror.cursor('ws-1')).toBe(7);
        await mirror.apply('ws-1', 7, [], 9);
        expect(await mirror.workspaces()).toEqual(['ws-1']);
        expect(opened).toHaveLength(2);
    });

    it('keeps the connection that replaced one the browser then closed while it was letting go', async () => {
        const name = `mirror-${Math.random()}`;
        const mirror = createIndexedDbMirror(name);
        await mirror.apply('ws-1', 0, [], 1);
        const first = opened[0]!;
        // A long write, still running when another tab deletes the database.
        const changes = Array.from({ length: 300 }, (_, index) => ({
            kind: 'node',
            node: { id: `n-${index}`, workspaceId: 'ws-1' },
        })) as unknown as NodeChange[];
        const writing = mirror.apply('ws-1', 1, changes, 2);
        let reading: Promise<number> | undefined;
        // Once the mirror let go of the first connection (whose close waits for the write), the
        // next read takes a new one; then the browser closes the first for good (site data
        // cleared, storage lost), which fires "close" on it when its write is done.
        first.addEventListener('versionchange', () => {
            reading = mirror.cursor('ws-1');
            forceCloseDatabase(first as never);
        });
        expect(await deleteFromAnotherTab(name)).toBe('deleted');
        await writing.catch(() => {});
        expect(await reading!).toBe(0);
        await new Promise((resolve) => setTimeout(resolve, 0));

        // The late "close" from the first connection did not drop the second: no third is opened.
        await mirror.apply('ws-1', 0, [], 5);
        expect(await mirror.cursor('ws-1')).toBe(5);
        expect(opened).toHaveLength(2);
    });

    it('tries the open again on the next read after one failed', async () => {
        const name = `mirror-${Math.random()}`;
        await openNewer(name, 2);
        const mirror = createIndexedDbMirror(name);
        await expect(mirror.cursor('ws-1')).rejects.toMatchObject({ name: 'VersionError' });

        expect(await deleteFromAnotherTab(name)).toBe('deleted');
        expect(await mirror.cursor('ws-1')).toBe(0);
    });
});

describe('whether a database exists, where the browser may not list them', () => {
    it('says so without making one, or holding up its deletion', async () => {
        const name = `mirror:${Math.random()}`;
        expect(await databaseExists(name)).toBe(false);
        expect((await factory.databases()).map((db) => db.name)).toEqual([]);
        await createIndexedDbMirror(name).database();
        expect(await databaseExists(name)).toBe(true);
        expect(await deleteFromAnotherTab(name)).toBe('deleted');
        expect(await databaseExists(name)).toBe(false);
    });
});
