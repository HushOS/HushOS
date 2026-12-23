// @vitest-environment node
import 'fake-indexeddb/auto';
import { openDB } from 'idb';
import { beforeEach, describe, expect, test } from 'vitest';
import { createThumbnailStore } from './thumbnail-store';

/*
 * The sealed thumbnails kept in the browser: never more than their room, the longest unseen going first,
 * and nothing of a family that was let go of, or of an account that signed out, comes back.
 */

const OWN = 'own';
const FAMILY = 'family';
let name = '';
let made = 0;
beforeEach(() => {
    name = `thumbnails-${++made}`;
});
const picture = (versionId: string, size = 10, workspaceId = OWN) => ({
    versionId,
    workspaceId,
    bytes: new Uint8Array(size).fill(7),
});
const keep = (
    store: ReturnType<typeof createThumbnailStore>,
    ...those: ReturnType<typeof picture>[]
) => store.writing(those[0]!.workspaceId)(those);
const kept = async (store: ReturnType<typeof createThumbnailStore>, ...ids: string[]) =>
    [...(await store.read(ids)).keys()].sort();

describe('the thumbnails kept', () => {
    test('are there after a reload, and only those asked for', async () => {
        await keep(createThumbnailStore(name), picture('a'), picture('b'));
        const later = createThumbnailStore(name);
        expect(await later.read(['a', 'c'])).toEqual(new Map([['a', picture('a').bytes]]));
    });

    test('stay under their room, the longest unseen going first', async () => {
        const store = createThumbnailStore(name, { most: 100 });
        for (const id of ['a', 'b', 'c', 'd']) await keep(store, picture(id, 25));
        // At the edge, nothing goes. `a` is seen again.
        expect(await kept(store, 'a')).toEqual(['a']);
        await keep(store, picture('e', 25));
        const db = await openDB(name);
        expect(await db.getAllKeys('thumbnails')).toEqual(['a', 'd', 'e']);
        expect(await db.getAllKeys('seen')).toEqual(['a', 'd', 'e']);
        db.close();
    });

    test('one kept again counts once', async () => {
        const store = createThumbnailStore(name, { most: 100 });
        await keep(store, picture('a', 40));
        for (let times = 0; times < 5; times++) await keep(store, picture('b', 40));
        expect(await kept(store, 'a', 'b')).toEqual(['a', 'b']);
    });

    test('a locked browser finds no name, file or time beside them', async () => {
        await keep(createThumbnailStore(name), picture('a'));
        const db = await openDB(name);
        expect(await db.getAll('seen')).toEqual([
            { versionId: 'a', workspaceId: OWN, size: 10, turn: 1 },
        ]);
        expect(Object.keys((await db.getAll('thumbnails'))[0]).sort()).toEqual([
            'bytes',
            'versionId',
        ]);
        db.close();
    });

    test('of a family go with it, also those still on their way', async () => {
        const store = createThumbnailStore(name);
        await keep(store, picture('mine'), picture('mine2'));
        await keep(store, picture('theirs', 10, FAMILY));
        const late = store.writing(FAMILY);
        await store.forget(FAMILY);
        await late([picture('late', 10, FAMILY)]);
        expect(await kept(store, 'mine', 'mine2', 'theirs', 'late')).toEqual(['mine', 'mine2']);
        // Let in again: kept again.
        await keep(store, picture('new', 10, FAMILY));
        expect(await kept(store, 'new')).toEqual(['new']);
    });

    test('are neither read nor written once signed out, also by what began before', async () => {
        let [on, generation] = [true, 0];
        const store = createThumbnailStore(name, {
            session: { open: () => on, generation: () => generation, signedOut: () => {} },
        });
        await keep(store, picture('a'));
        const late = store.writing(OWN);
        // As a sign-out does, in whichever tab: the account's databases are deleted.
        on = false;
        generation++;
        const deleted = indexedDB.deleteDatabase(name);
        await new Promise((done) => (deleted.onsuccess = done));
        await late([picture('late')]);
        await keep(store, picture('after'));
        expect(await store.read(['a'])).toEqual(new Map());
        expect((await indexedDB.databases()).map((db) => db.name)).not.toContain(name);
        // The next account, in the same tab, finds nothing.
        on = true;
        expect(await kept(store, 'a', 'late', 'after')).toEqual([]);
    });
});
