// @vitest-environment node
import { IDBFactory } from 'fake-indexeddb';
import 'fake-indexeddb/auto';
import { deleteDB, openDB } from 'idb';
import { beforeEach, expect, test, vi } from 'vitest';
import { createDraftEnds, DRAFTS_DATABASE } from './draft-ends';
import { createDraftStore, type DraftSealer } from './drafts';

beforeEach(() => vi.stubGlobal('indexedDB', new IDBFactory()));

const PLACE = { userId: 'me', workspaceId: 'ws', nodeId: 'notes' };
const OWNER = { session: 's', revision: 1 };
const saved = { frame: { savedAt: Date.now() }, text: 'typed' } as never;
const sealer: DraftSealer = {
    slot: async () => 'slot',
    seal: async () => ({ slot: 'slot', record: 'typed', workspace: 'tag' }),
    workspace: async () => 'tag',
    open: async (_, record) => ({ frame: { savedAt: Date.now() }, text: record }) as never,
};
/* The database as the release before this one made and left it, with a draft in it, open in a tab of that release. */
async function before(awake: boolean) {
    const db = await openDB(DRAFTS_DATABASE, 2, {
        upgrade(made) {
            made.createObjectStore('drafts', { keyPath: 'key' });
            made.createObjectStore('meta', { keyPath: 'key' }).createIndex('userId', 'userId');
        },
        blocking: (_from, _to, event) => awake && (event.target as IDBDatabase).close(),
    });
    await db.put('drafts', { key: 'me:slot', record: 'typed' });
    await db.put('meta', { key: 'me:slot', userId: 'me', savedAt: Date.now(), size: 5, ...OWNER });
    return db;
}

test('the last release’s drafts are all there after the upgrade, though a tab of it is open', async () => {
    await before(true);
    const store = createDraftStore(sealer);
    expect((await store.read(PLACE))?.draft.text).toBe('typed');
    expect(await store.write(PLACE, saved, OWNER)).toBe(true);
});

test('a sleeping tab of the last release holds nothing up: no draft is kept or found gone, until it lets go', async () => {
    const asleep = await before(false);
    const ends = createDraftEnds(sealer.workspace, DRAFTS_DATABASE, undefined, 50);
    const store = createDraftStore(sealer, undefined, undefined, undefined, ends);
    expect(await store.write(PLACE, saved, OWNER)).toBe(false);
    await expect(store.read(PLACE)).rejects.toThrow('busy');
    await expect(ends.read('me')).rejects.toThrow('busy');
    await expect(ends.end('me', ['ws'])).rejects.toThrow('busy');
    asleep.close();
    await vi.waitFor(async () => expect((await store.read(PLACE))?.draft.text).toBe('typed'));
    expect(await store.write(PLACE, saved, OWNER)).toBe(true);
});

test('asking how often a family ended makes no database', async () => {
    expect(await createDraftEnds(sealer.workspace).read('me')).toEqual(new Map());
    expect(await indexedDB.databases()).toEqual([]);
});

test('a sign-out takes the numbers with the database: the same account signed in again keeps drafts', async () => {
    let generation = 0;
    const session = { open: () => true, generation: () => generation, signedOut: () => {} };
    const ends = createDraftEnds(sealer.workspace, DRAFTS_DATABASE, session);
    const editor = () => createDraftStore(sealer, undefined, undefined, session, ends);
    await ends.end('me', ['ws']);
    await ends.hold('me', ['ws'], await ends.read('me'));
    expect(await editor().write(PLACE, saved, OWNER)).toBe(true);
    await deleteDB(DRAFTS_DATABASE);
    generation++;
    expect(await editor().write(PLACE, saved, OWNER)).toBe(true);
});
