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
    await expect(ends.end('me', ['ws'], 'stay')).rejects.toThrow('busy');
    asleep.close();
    await vi.waitFor(async () => expect((await store.read(PLACE))?.draft.text).toBe('typed'));
    expect(await store.write(PLACE, saved, OWNER)).toBe(true);
});

test('a draft from before drafts were tagged isn’t offered once its folder’s family ended', async () => {
    (await before(true)).close();
    const ends = createDraftEnds(sealer.workspace);
    const editor = () => createDraftStore(sealer, undefined, undefined, undefined, ends);
    expect((await editor().read(PLACE))?.draft.text).toBe('typed');
    await ends.end('me', ['ws'], 'stay');
    await ends.hold('me', 'family', ['ws'], await ends.read('me'));
    expect(await editor().read(PLACE)).toBeNull();
    const db = await ends.open();
    expect(await db.count('drafts')).toBe(0);
    db.close();
});

test('a file of a family once left, shared again from outside, keeps drafts in any tab', async () => {
    const left = createDraftEnds(sealer.workspace);
    await left.hold('me', 'family', ['ws'], await left.read('me'));
    await left.end('me', ['ws'], 'stay');
    // The tab that met the end, and one opened since.
    for (const ends of [left, createDraftEnds(sealer.workspace)]) {
        const shared = createDraftStore(sealer, undefined, undefined, undefined, ends);
        expect(await shared.write(PLACE, saved, OWNER)).toBe(true);
        expect((await shared.read(PLACE))?.draft.text).toBe('typed');
    }
});

test('the same end told of twice deletes nothing kept since, and closes no editor; another stay’s does', async () => {
    const ends = createDraftEnds(sealer.workspace);
    await ends.end('me', ['ws'], 'first');
    const shared = createDraftStore(sealer, undefined, undefined, undefined, ends);
    expect(await shared.write(PLACE, saved, OWNER)).toBe(true);
    await createDraftEnds(sealer.workspace).end('me', ['ws'], 'first');
    expect((await shared.read(PLACE))?.draft.text).toBe('typed');
    expect(await shared.write(PLACE, saved, { ...OWNER, revision: 2 })).toBe(true);
    await ends.end('me', ['ws'], 'second');
    expect(await shared.write(PLACE, saved, { ...OWNER, revision: 3 })).toBe(false);
    const since = createDraftStore(sealer, undefined, undefined, undefined, ends);
    expect(await since.read(PLACE)).toBeNull();
});

test('a number still on its way as the tab lets go of the family isn’t put back', async () => {
    const elsewhere = createDraftEnds(sealer.workspace);
    await elsewhere.end('me', ['ws'], 'first');
    let answer = () => {};
    const waited = new Promise<void>((resolve) => (answer = resolve));
    const ends = createDraftEnds(async () => (await waited, 'tag'));
    const holding = ends.hold('me', 'family', ['ws'], await ends.read('me'));
    await elsewhere.end('me', ['ws'], 'second');
    ends.letGo('me', 'family');
    answer();
    await holding;
    expect(ends.holds('me')).toEqual([]);
    const shared = createDraftStore(sealer, undefined, undefined, undefined, ends);
    expect(await shared.write(PLACE, saved, OWNER)).toBe(true);
    // A check since holds its own.
    await ends.hold('me', 'family', ['ws'], await ends.read('me'));
    await elsewhere.end('me', ['ws'], 'third');
    const since = createDraftStore(sealer, undefined, undefined, undefined, ends);
    expect(await since.write(PLACE, saved, OWNER)).toBe(false);
});

test('an editor from before an end isn’t shown a draft kept since', async () => {
    const ends = createDraftEnds(sealer.workspace);
    const editor = () => createDraftStore(sealer, undefined, undefined, undefined, ends);
    await ends.hold('me', 'family', ['ws'], await ends.read('me'));
    const old = editor();
    await ends.end('me', ['ws'], 'stay');
    await ends.hold('me', 'family', ['ws'], await ends.read('me'));
    expect(await editor().write(PLACE, saved, OWNER)).toBe(true);
    await expect(old.read(PLACE)).rejects.toThrow('ended');
});

test('a folder whose check couldn’t hold its number is in doubt, not one of nobody’s', async () => {
    const locked = async () => {
        throw new Error('locked');
    };
    await createDraftEnds(sealer.workspace).end('me', ['ws'], 'stay');
    const ends = createDraftEnds(locked);
    await ends.hold('me', 'family', ['ws'], await ends.read('me')).catch(() => {});
    const store = createDraftStore(sealer, undefined, undefined, undefined, ends);
    expect(await store.write(PLACE, saved, OWNER)).toBe(false);
});

test('asking how often a family ended makes no database', async () => {
    expect(await createDraftEnds(sealer.workspace).read('me')).toEqual({
        ends: new Map(),
        stays: new Set(),
    });
    expect(await indexedDB.databases()).toEqual([]);
});

test('a sign-out takes the numbers with the database: the same account signed in again keeps drafts', async () => {
    let generation = 0;
    const session = { open: () => true, generation: () => generation, signedOut: () => {} };
    const ends = createDraftEnds(sealer.workspace, DRAFTS_DATABASE, session);
    const editor = () => createDraftStore(sealer, undefined, undefined, session, ends);
    await ends.end('me', ['ws'], 'stay');
    await ends.hold('me', 'family', ['ws'], await ends.read('me'));
    expect(await editor().write(PLACE, saved, OWNER)).toBe(true);
    await deleteDB(DRAFTS_DATABASE);
    generation++;
    expect(await editor().write(PLACE, saved, OWNER)).toBe(true);
});
