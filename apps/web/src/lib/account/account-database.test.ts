import 'fake-indexeddb/auto';
import { openDB } from 'idb';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { createStore, type StoreApi } from 'zustand/vanilla';
import { createDraftStore } from '@/lib/editor/drafts';
import { sendChainCall } from '@/lib/groups/outbox';
import { createIndexedDbGroupStore } from '@/lib/groups/store';
import { GROUP as FAMILY, harness, noAnswer, rosterBody } from '@/lib/groups/test-harness';
import { createIndexedDbContactGuard, createIndexedDbFamilyGuard } from '@/lib/trust/contact-guard';
import { deleteDatabase } from './device-data';
import { createDeviceSession } from './device-session';

/*
 * Signing out deletes these databases from whichever tab it was pressed in. Another tab, part way
 * through a write or with one still to come, must not make one again: the rows would name the
 * account, its families and its contacts' ids on a browser it signed out of. Nothing here tells
 * that tab of the sign-out but the deletion itself.
 */
const ME = 'a1a1a1a1-0000-4000-8000-000000000001';
const GROUP = 'b2b2b2b2-0000-4000-8000-000000000002';
const PLACE = { userId: ME, workspaceId: 'ws', nodeId: 'notes' };

let account: StoreApi<{ unlockedUserId: string | null }>;
let session: ReturnType<typeof createDeviceSession>;
/* Holds the next seal in the worker: `reached` once it is asked for, until `release`. */
let sealing: { reached: Promise<void>; release: () => void; held: Promise<void>; hit: () => void };
let holding = false;
/* Every connection opened, as the browser hands it over. */
let connections: IDBDatabase[] = [];
const openAny = indexedDB.open.bind(indexedDB);
indexedDB.open = (name: string, version?: number) => {
    const request = openAny(name, version);
    request.addEventListener('success', () => connections.push(request.result));
    return request;
};
beforeEach(() => {
    connections = [];
    account = createStore(() => ({ unlockedUserId: ME as string | null }));
    session = createDeviceSession(account);
    holding = false;
});
function holdSeal() {
    let hit!: () => void;
    let release!: () => void;
    const reached = new Promise<void>((resolve) => (hit = resolve));
    const held = new Promise<void>((resolve) => (release = resolve));
    sealing = { reached, release, held, hit };
    holding = true;
    return sealing;
}
async function seal() {
    if (!holding) return;
    holding = false;
    sealing.hit();
    await sealing.held;
}
const guardSealer = {
    ready: async () => {},
    ids: async (_userId: string, ids: string[]) => ids.map((id) => `id-${id}`),
    seal: async (_userId: string, rows: { contactId: string; value: unknown }[]) => {
        await seal();
        return rows.map((row) => ({ id: `id-${row.contactId}`, envelope: JSON.stringify(row) }));
    },
    open: async (_userId: string, _kind: string, rows: { envelope: string }[]) =>
        rows.map((row) => JSON.parse(row.envelope)),
};
const draftSealer = {
    slot: async () => 'slot',
    seal: async () => {
        await seal();
        return { slot: 'slot', record: 'sealed', workspace: 'tag' };
    },
    workspace: async () => 'tag',
    open: async () => null,
};
const pin = {
    firstEd25519PublicKey: 'A'.repeat(43),
    firstMlDsaPublicKeyDigest: 'A'.repeat(43),
    checkedAt: '2026-12-19T00:00:00.000Z',
    keyVersion: 1,
    groupKeyDigest: 'A'.repeat(43),
    rosterVersion: 1,
    rosterDigest: 'A'.repeat(43),
    areas: {},
} as never;
const pinHistory = {
    groupId: GROUP,
    rosterDigests: ['A'.repeat(43)],
    groupKeyDigests: ['A'.repeat(43)],
};
const act = { target: 'keys', revision: 0, at: '2026-12-19' };

/* Each store as the app makes it, and a write of this account's that waits for the worker. */
const stores: [string, (name: string) => () => Promise<unknown>][] = [
    [
        'the drafts',
        (name) => {
            const store = createDraftStore(draftSealer, name, Date.now, session);
            const draft = { frame: { savedAt: Date.now() } } as never;
            return async () => {
                if (!(await store.write(PLACE, draft, { session: 's', revision: 1 })))
                    throw new Error('not kept');
            };
        },
    ],
    [
        'the contact guard',
        (name) => {
            const store = createIndexedDbContactGuard(guardSealer, name, session);
            return () => store.putPending(ME, 'sam', act);
        },
    ],
    [
        'the family guard',
        (name) => {
            const store = createIndexedDbFamilyGuard(guardSealer, name, session);
            return () => store.keepFamily(ME, GROUP, pin, pinHistory);
        },
    ],
    [
        'where the account stands with a family',
        (name) => {
            const store = createIndexedDbGroupStore(name, session);
            return () =>
                store.putState(ME, GROUP, async () => {
                    await seal();
                    return { folders: [], envelope: 'sealed' };
                });
        },
    ],
    [
        'the families',
        (name) => {
            const h = harness({ store: createIndexedDbGroupStore(name, session) });
            h.ctx.session = () => session.unlocks();
            const { rpc } = h.ctx;
            h.ctx.rpc = async (operation, input) => {
                if (operation === 'groupStoreSeal') await seal();
                return rpc(operation, input);
            };
            // A change kept before it is sent (outbox.ts), after a read as every sync makes, and nobody
            // answering it.
            return async () => {
                await h.store.outbox(ME, FAMILY);
                h.server.script = Array.from({ length: 9 }, () => noAnswer());
                await sendChainCall(h.ctx, {
                    v: 1,
                    id: 'change',
                    groupId: FAMILY,
                    route: { kind: 'rosters' },
                    body: rosterBody(),
                    stagedEnvelope: 'staged',
                    state: 'ready',
                    attempts: 0,
                    joinCode: null,
                });
            };
        },
    ],
];
const databases = async () => (await indexedDB.databases()).map((db) => db.name);
async function rowsIn(name: string) {
    const db = await openDB(name);
    const rows = await Promise.all([...db.objectStoreNames].map((store) => db.getAll(store)));
    db.close();
    return rows.flat();
}

describe.each(stores)('%s, as another tab signs out', (_, make) => {
    test('a write it overtook keeps nothing and makes no database, nor does any after, until someone signs in', async () => {
        const name = `account-${Math.random()}`;
        const write = make(name);
        const { reached, release } = holdSeal();
        const writing = write();
        await reached;
        await deleteDatabase(name);
        release();
        await expect(writing).rejects.toThrow();
        await expect(write()).rejects.toThrow();
        expect(await databases()).not.toContain(name);

        account.setState({ unlockedUserId: null });
        account.setState({ unlockedUserId: ME });
        await write();
        expect(await rowsIn(name)).not.toEqual([]);
    });
});

describe.each(stores)('%s, once someone else has signed in', (_, make) => {
    test('a write begun before keeps nothing beside what is theirs', async () => {
        const name = `account-${Math.random()}`;
        const { reached, release } = holdSeal();
        const writing = make(name)();
        await reached;
        await deleteDatabase(name);
        account.setState({ unlockedUserId: 'someone-else' });
        release();
        await expect(writing).rejects.toThrow();
        expect(await databases()).not.toContain(name);
    });
});

describe.each(stores.slice(0, 4))(
    '%s, when the browser closes the connection by itself',
    (_, make) => {
        test('a write it caught waiting for the worker is kept all the same', async () => {
            const name = `account-${Math.random()}`;
            const { reached, release } = holdSeal();
            const writing = make(name)();
            await reached;
            await vi.waitFor(() => expect(connections).not.toEqual([]));
            // As WebKit does, and says nothing of it. A draft sealed as the account locks is written once.
            for (const connection of connections) connection.close();
            account.setState({ unlockedUserId: null });
            release();
            await writing;
            expect(await rowsIn(name)).not.toEqual([]);
        });
    },
);

test('nothing is opened in a tab that heard the sign-out first', async () => {
    const name = `account-${Math.random()}`;
    const store = createIndexedDbGroupStore(name, session);
    session.signedOut();
    await expect(store.putJoin({ userId: ME, groupId: GROUP, envelope: 'e' })).rejects.toThrow();
    expect(await databases()).not.toContain(name);
});
