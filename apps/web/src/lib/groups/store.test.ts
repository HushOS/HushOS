import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import {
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
import { openDB } from 'idb';
import {
    AREA_MIRROR_PREFIX,
    areaMirrors,
    createIndexedDbGroupStore,
    createMemoryGroupStore,
    deleteAreaMirrors,
    deleteGroupDevice,
    type StateRow,
} from './store';
import { createIndexedDbMirror } from '@hushos/drive/mirror';

/*
 * Sign-out (the 1c plan, 1.3): membership is the social graph, so every
 * family's sealed records and every family folder's Drive mirror leave the
 * device with the session, and nothing of another app's storage goes with
 * them. A database another tab holds open makes it fail, so the caller tries
 * again rather than report the device clean.
 */

function fakeIndexedDb(names: string[], blocked = new Set<string>()) {
    const deleted: string[] = [];
    vi.stubGlobal('indexedDB', {
        databases: async () => names.map((name) => ({ name, version: 1 })),
        deleteDatabase: (name: string) => {
            const request = {} as {
                onsuccess?: () => void;
                onerror?: () => void;
                onblocked?: () => void;
            };
            queueMicrotask(() => {
                if (blocked.has(name)) request.onblocked?.();
                else {
                    deleted.push(name);
                    request.onsuccess?.();
                }
            });
            return request;
        },
    });
    return deleted;
}

afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
});

describe('signing out', () => {
    test('deletes the families database and every family folder’s mirror, and nothing else', async () => {
        const deleted = fakeIndexedDb([
            'hushos-groups',
            'hushos-drive-mirror:a1a1a1a1-0000-4000-8000-000000000001',
            'hushos-drive-mirror:a2a2a2a2-0000-4000-8000-000000000002',
            // Personal Drive's mirror and upload journal are cleared by their own owners.
            'hushos-drive-mirror',
            'hushos-drive',
        ]);
        await deleteGroupDevice();
        expect(deleted.sort()).toEqual([
            'hushos-drive-mirror:a1a1a1a1-0000-4000-8000-000000000001',
            'hushos-drive-mirror:a2a2a2a2-0000-4000-8000-000000000002',
            'hushos-groups',
        ]);
    });

    test('fails while another tab keeps a mirror open, so the removal is not acknowledged', async () => {
        vi.useFakeTimers();
        fakeIndexedDb(
            ['hushos-groups', 'hushos-drive-mirror:a1a1a1a1-0000-4000-8000-000000000001'],
            new Set(['hushos-drive-mirror:a1a1a1a1-0000-4000-8000-000000000001']),
        );
        const done = deleteGroupDevice();
        const settled = expect(done).rejects.toThrow('busy');
        await vi.advanceTimersByTimeAsync(10_000);
        await settled;
    });

    test('where the browser cannot list databases, the mirrors the family records name are deleted', async () => {
        const deleted = fakeIndexedDb([]);
        (globalThis.indexedDB as { databases?: unknown }).databases = undefined;
        await deleteGroupDevice(async () => ['a1a1a1a1-0000-4000-8000-000000000001']);
        expect(deleted.sort()).toEqual([
            'hushos-drive-mirror:a1a1a1a1-0000-4000-8000-000000000001',
            'hushos-groups',
        ]);
    });
});

describe('the device record', () => {
    // A real IndexedDB, in memory (fake-indexeddb), for the store's own transaction.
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
        vi.stubGlobal('indexedDB', new IDBFactory());
    });

    test.each([
        ['in IndexedDB', () => createIndexedDbGroupStore(`hushos-groups-test-${Math.random()}`)],
        ['in memory', () => createMemoryGroupStore()],
    ])(
        'never goes back to an earlier roster version, whichever acceptance writes last (%s)',
        async (_, make) => {
            const store = make();
            const row = (rosterVersion: number, envelope: string) => ({
                userId: 'u',
                groupId: 'g',
                envelope,
                rosterVersion,
                areas: [],
            });
            await store.putChain(row(3, 'background'));
            // The foreground's acceptance, overtaken, finishing last: its older record is not written.
            await store.putChain(row(2, 'foreground'));
            expect((await store.chain('u', 'g'))?.envelope).toBe('background');
            await store.putChain(row(3, 'again'));
            await store.putChain(row(4, 'later'));
            expect((await store.chain('u', 'g'))?.envelope).toBe('later');
        },
    );

    test.each([
        ['in IndexedDB', () => createIndexedDbGroupStore(`hushos-groups-test-${Math.random()}`)],
        ['in memory', () => createMemoryGroupStore()],
    ])('a forgotten family leaves no row in any store (%s)', async (_, make) => {
        const store = make();
        const at = { userId: 'u', groupId: 'g', envelope: 'x' };
        await store.putChain({ ...at, rosterVersion: 1, areas: [] });
        await store.putJoin(at);
        await store.putHolds(at);
        await store.putOutbox({ ...at, id: 'o' });
        await store.putRemoval({ ...at, id: 'r' });
        await store.putRemoval({ ...at, id: 's', groupId: 'other' });
        await store.putHolds({ ...at, groupId: 'other' });
        await store.putState('u', 'g', async () => ({ folders: [], envelope: 'x' }));
        await store.forgetGroup('u', 'g');
        expect([
            await store.chain('u', 'g'),
            await store.join('u', 'g'),
            await store.holds('u', 'g'),
            await store.state('u', 'g'),
            ...(await store.outbox('u', 'g')),
            ...(await store.removals('u', 'g')),
        ]).toEqual([null, null, null, null]);
        expect(await store.holds('u', 'other')).not.toBeNull();
        expect(await store.removals('u', 'other')).toHaveLength(1);
    });

    /* The browsers that already hold families: their database is the version before removals were kept. */
    test('a database from before gains the removals and keeps every row', async () => {
        const name = `hushos-groups-test-${Math.random()}`;
        const before = await openDB(name, 3, {
            upgrade: (db) => {
                db.createObjectStore('chains', { keyPath: 'key' });
                db.createObjectStore('outbox', { keyPath: 'id' }).createIndex('group', 'group');
                db.createObjectStore('joins', { keyPath: 'key' });
                db.createObjectStore('holds', { keyPath: 'key' });
                db.createObjectStore('states', { keyPath: 'key' });
            },
        });
        const at = { userId: 'u', groupId: 'g', envelope: 'x' };
        await before.put('outbox', { ...at, id: 'o', group: 'u:g' });
        const state = { userId: 'u', groupId: 'g', folders: ['a'], envelope: 'y' };
        await before.put('states', { ...state, key: 'u:g' });
        before.close();
        const store = createIndexedDbGroupStore(name);
        await store.putRemoval({ ...at, id: 'r' });
        expect(await store.removals('u', 'g')).toEqual([{ ...at, id: 'r' }]);
        expect(await store.removals('someone-else', 'g')).toEqual([]);
        expect((await store.outbox('u')).map((row) => row.id)).toEqual(['o']);
        expect(await store.state('u', 'g')).toEqual(state);
    });

    test('one made by an earlier version keeps its records, and takes the states beside them', async () => {
        const name = `hushos-groups-test-${Math.random()}`;
        const old = await openDB(name, 2, {
            upgrade: (db) => {
                for (const store of ['chains', 'joins', 'holds'])
                    db.createObjectStore(store, { keyPath: 'key' });
                db.createObjectStore('outbox', { keyPath: 'id' }).createIndex('group', 'group');
            },
        });
        const row = { userId: 'u', groupId: 'g', envelope: 'kept', rosterVersion: 4, areas: [] };
        await old.put('chains', { ...row, key: 'u:g' });
        old.close();
        const store = createIndexedDbGroupStore(name);
        await store.putState('u', 'g', async () => ({ folders: ['a'], envelope: '' }));
        expect(await store.chain('u', 'g')).toEqual(row);
        // Two changes at once, each sealed while the other is: both are kept.
        const adding = (what: string) => async (now: StateRow | null) => {
            await new Promise((resolve) => setTimeout(resolve, 5));
            return now && { folders: now.folders, envelope: `${now.envelope}${what}` };
        };
        await Promise.all([
            store.putState('u', 'g', adding('x')),
            store.putState('u', 'g', adding('y')),
        ]);
        const kept = await store.state('u', 'g');
        expect(kept).toEqual({
            userId: 'u',
            groupId: 'g',
            folders: ['a'],
            envelope: expect.any(String),
        });
        expect(kept!.envelope!.split('').sort()).toEqual(['x', 'y']);
        expect(await store.state('someone', 'g')).toBeNull();
    });

    test('a browser that lists no databases still says which folders have a mirror here, and gains none by being asked', async () => {
        await createIndexedDbMirror(`${AREA_MIRROR_PREFIX}here`).database();
        const databases = indexedDB.databases.bind(indexedDB);
        (indexedDB as { databases?: unknown }).databases = undefined;
        expect(await areaMirrors(['here', 'gone'])).toEqual(['here']);
        expect((await databases()).map((db) => db.name)).toEqual([`${AREA_MIRROR_PREFIX}here`]);
        await deleteAreaMirrors(['here']);
        expect(await areaMirrors(['here', 'gone'])).toEqual([]);
    });

    /* The families a pass asks about when the server's list leaves them out (sync.ts heldFamilies). */
    test('the families held are this account’s records and joins, never another’s nor a creation not yet landed', async () => {
        for (const store of [createIndexedDbGroupStore(), createMemoryGroupStore()]) {
            const chain = { envelope: 'x', rosterVersion: 1, areas: [] };
            await store.putChain({ userId: 'me', groupId: 'both', ...chain });
            await store.putJoin({ userId: 'me', groupId: 'both', envelope: 'x' });
            await store.putJoin({ userId: 'me', groupId: 'joining', envelope: 'x' });
            await store.putChain({ userId: 'else', groupId: 'theirs', ...chain });
            await store.putOutbox({ id: '1', userId: 'me', groupId: 'creating', envelope: 'x' });
            expect((await store.groups('me')).sort()).toEqual(['both', 'joining']);
        }
    });
});
