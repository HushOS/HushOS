import { databaseExists } from '@hushos/drive/connection';
import { createIndexedDbMirror } from '@hushos/drive/mirror';
import { openDB, type DBSchema, type IDBPDatabase } from 'idb';
import { accountDatabase, type SignedOutOf } from '@/lib/account/account-database';
import { deleteDatabase } from '@/lib/account/device-data';

/*
 * What this device keeps of its families (the 1c plan, 1.3), in IndexedDB
 * `hushos-groups`. Every value is an envelope the crypto worker sealed under a
 * key derived from the account root and bound to the account, the group and
 * the store (session-groups.ts, "The device store"); nothing here is readable
 * without the unlocked account, and a record moved to another group or store
 * does not open. Beside each envelope sit only the keys it is found by:
 *
 * - `chains`: the device record (chain cache and device pin), sealed by
 *   groupAccept. `rosterVersion` (where the next route 5 page starts) and
 *   `areas` (whose Drive mirrors a wipe deletes) are hints in the clear: a
 *   wrong version only makes the worker refuse and the sync start again from
 *   version 1, and a wrong area list only deletes the wrong mirrors. A record
 *   sealed under an earlier account root (a master-key rotation) does not
 *   open: the worker says `record-unreadable`, and sync.ts deletes it and
 *   accepts again from version 1 against the settings pin alone. Outbox and
 *   joins records that do not open are deleted too, and the person told.
 * - `outbox`: roster calls not yet known to have landed (outbox.ts).
 * - `joins`: the code a newcomer compared and matched, sealed by the worker
 *   only, kept between "They match" and the join's end (join.ts).
 * - `removals`: a removal a manager confirmed that hasn't ended (kept-removals.ts).
 * - `holds`: a newcomer's join escalation (the held positions and the
 *   family's wrong pair), sealed by the worker, from when a join compared
 *   words here. Nothing writes or reads one now; a wipe takes what is left.
 * - `states`: where the account stands with the family as this device last heard
 *   (`FamilyState`), kept so a restart doesn't forget it. Sealed by the worker like the
 *   rest, so nothing but the unlocked account says a family may show; beside it only the
 *   ids of its folders, whose copies a wipe deletes while the account is locked too, and
 *   each folder's key, sealed too, for reading it at the next launch before the server is
 *   asked (device-family.ts). They are in the state's own row, so the write that says
 *   nothing of the family may show is the write that deletes them.
 *
 * Group ids sit in the keys, so the database says which families this device
 * holds; the account's own server knows that anyway, and sign-out deletes it.
 */

export const GROUPS_DATABASE = 'hushos-groups';
/* Each family folder's Drive mirror: `hushos-drive-mirror:<workspaceId>` (1c plan, 1.3). */
export const AREA_MIRROR_PREFIX = 'hushos-drive-mirror:';

export type ChainRow = {
    userId: string;
    groupId: string;
    envelope: string;
    rosterVersion: number;
    areas: string[];
};
export type OutboxRow = { id: string; userId: string; groupId: string; envelope: string };
/* A removal under way, found by an id of its own: whom it removes is in the envelope only. */
export type RemovalRow = OutboxRow;
export type JoinRow = { userId: string; groupId: string; envelope: string };
export type HoldsRow = { userId: string; groupId: string; envelope: string };
/*
 * Where this account stands with a family, as this device last heard, and the folders it has proven
 * the family's (docs/family-fast-open-design.md 3.1). Nothing of a family may be shown from the
 * device alone unless this says `member` and `ok` with no leave on its way, so each change that ends
 * that is written before what follows from it.
 */
export type FamilyState = {
    /* `removed`: this account left or was removed, and what is kept of the family is being deleted. */
    membership: 'member' | 'removed';
    /* `suspended`: the server sent another history than this device checked. Until one is accepted again. */
    trust: 'ok' | 'suspended';
    /* A leave was sent, or was about to be, and no answer settled it. */
    leaving: boolean;
    /*
     * Its folders whose key opened here under this family, never one a member list or the server
     * only named. `retired`: deleted from the family, its copy here still to go; the entry goes last.
     */
    folders: Record<string, 'open' | 'retired'>;
};
/*
 * The state as it is kept. `folders` are ids in the clear, for deletions only: wrong ones only
 * delete the wrong copies. An envelope that doesn't open, or none (written while the account was
 * locked, when it could only be closed), says nothing of the family may show.
 */
export type StateRow = {
    userId: string;
    groupId: string;
    folders: string[];
    envelope: string | null;
    /* The folders' keys, only while the state lets the family show (kept-state.ts). */
    keys?: KeptKey[];
    /*
     * This account's stay in the family, by an id made up as it begins, and whether it ended: `found`,
     * its folders' drafts not known to be gone (they go before the next check asks anything), or
     * `done` (sync.ts finishEnd). In the clear, so an end is noted while locked too. An id is missing
     * from before there were any, until a check accepts the family (kept-state.ts stayOf).
     */
    stay?: string;
    ended?: 'found' | 'done';
};
/* One family folder's key, sealed (groupKeepArea). */
export type KeptKey = { workspaceId: string; keyVersion: number; envelope: string };

export interface GroupStore {
    /*
     * The families this account has a record, a state or a pending join of here, whatever the server lists.
     * Never one with only outbox entries: a creation that has not landed is in no list yet, and
     * the server's not-member says nothing of it.
     */
    groups(userId: string): Promise<string[]>;
    chain(userId: string, groupId: string): Promise<ChainRow | null>;
    /*
     * Writes the record unless one at a later roster version is stored: records
     * reach disk in commit order, so an acceptance that finished late never
     * puts an older record back (a rollback the next sync would accept from).
     */
    putChain(row: ChainRow): Promise<void>;
    deleteChain(userId: string, groupId: string): Promise<void>;
    /* The outbox of one group, or of every group this account has entries for. */
    outbox(userId: string, groupId?: string): Promise<OutboxRow[]>;
    /* One entry of it by its id, only as this account's and that group's. */
    outboxRow(userId: string, groupId: string, id: string): Promise<OutboxRow | null>;
    putOutbox(row: OutboxRow): Promise<void>;
    deleteOutbox(id: string): Promise<void>;
    /* The removals under way in one group. */
    removals(userId: string, groupId: string): Promise<RemovalRow[]>;
    putRemoval(row: RemovalRow): Promise<void>;
    deleteRemoval(id: string): Promise<void>;
    join(userId: string, groupId: string): Promise<JoinRow | null>;
    putJoin(row: JoinRow): Promise<void>;
    deleteJoin(userId: string, groupId: string): Promise<void>;
    holds(userId: string, groupId: string): Promise<HoldsRow | null>;
    putHolds(row: HoldsRow): Promise<void>;
    deleteHolds(userId: string, groupId: string): Promise<void>;
    state(userId: string, groupId: string): Promise<StateRow | null>;
    /*
     * What `change` makes of the state as it stands (null leaves it as it is), made again from the
     * one another tab wrote meanwhile. Bound to the session it was called in: once that is signed
     * out of, in any tab, it is written nowhere, whoever has signed in since. The stay and its
     * end are carried over unless the change says otherwise.
     */
    putState(
        userId: string,
        groupId: string,
        change: (row: StateRow | null) => Promise<Omit<StateRow, 'userId' | 'groupId'> | null>,
    ): Promise<void>;
    /* This account's families with a record and a state, each pair as it stood at one moment. Makes no database by asking. */
    kept(userId: string): Promise<{ state: StateRow; record: string }[]>;
    /* All kept of one group: its record, outbox, removals, pending join, join escalation and state. */
    forgetGroup(userId: string, groupId: string): Promise<void>;
}

const sameState = (a: StateRow | null, b: StateRow | null) =>
    a === null || b === null
        ? a === b
        : a.envelope === b.envelope && a.ended === b.ended && a.stay === b.stay;
const carried = (row: StateRow | null) => ({ stay: row?.stay, ended: row?.ended });
const keyOf = (userId: string, groupId: string) => `${userId}:${groupId}`;
const groupsIn = (userId: string, rows: { userId: string; groupId: string }[]) => [
    ...new Set(rows.filter((row) => row.userId === userId).map((row) => row.groupId)),
];

interface Schema extends DBSchema {
    chains: { key: string; value: ChainRow & { key: string } };
    outbox: { key: string; value: OutboxRow & { group: string }; indexes: { group: string } };
    removals: { key: string; value: RemovalRow & { group: string }; indexes: { group: string } };
    joins: { key: string; value: JoinRow & { key: string } };
    holds: { key: string; value: HoldsRow & { key: string } };
    states: { key: string; value: StateRow & { key: string } };
}

/*
 * Version 2 added `holds`, version 3 `states`, version 4 `removals`; an older database keeps its
 * stores and gains them.
 */
const DATABASE_VERSION = 4;
function createStores(db: IDBPDatabase<Schema>, oldVersion: number) {
    if (oldVersion < 1) {
        db.createObjectStore('chains', { keyPath: 'key' });
        db.createObjectStore('outbox', { keyPath: 'id' }).createIndex('group', 'group');
        db.createObjectStore('joins', { keyPath: 'key' });
    }
    if (oldVersion < 2) db.createObjectStore('holds', { keyPath: 'key' });
    if (oldVersion < 3) db.createObjectStore('states', { keyPath: 'key' });
    if (oldVersion < 4)
        db.createObjectStore('removals', { keyPath: 'id' }).createIndex('group', 'group');
}

function stateIn(stored: (StateRow & { key: string }) | undefined): StateRow | null {
    if (!stored) return null;
    const { key: _key, ...row } = stored;
    return row;
}

const keptIn = (userId: string, states: StateRow[], chains: ChainRow[]) =>
    states.flatMap((state) => {
        const chain = chains.find((row) => row.userId === userId && row.groupId === state.groupId);
        return chain && state.userId === userId ? [{ state, record: chain.envelope }] : [];
    });

export function createIndexedDbGroupStore(
    name = GROUPS_DATABASE,
    session?: SignedOutOf,
): GroupStore {
    const open = accountDatabase<Schema>(name, DATABASE_VERSION, createStores, session);
    return {
        async groups(userId) {
            const tx = (await open()).transaction(['chains', 'joins', 'states']);
            const rows = await Promise.all([
                tx.objectStore('chains').getAll(),
                tx.objectStore('joins').getAll(),
                tx.objectStore('states').getAll(),
            ]);
            await tx.done;
            return groupsIn(userId, rows.flat());
        },
        async chain(userId, groupId) {
            const row = await (await open()).get('chains', keyOf(userId, groupId));
            if (!row) return null;
            const { key: _key, ...rest } = row;
            return rest;
        },
        async putChain(row) {
            const tx = (await open()).transaction('chains', 'readwrite');
            const key = keyOf(row.userId, row.groupId);
            const stored = await tx.store.get(key);
            if (!stored || stored.rosterVersion <= row.rosterVersion)
                await tx.store.put({ ...row, key });
            await tx.done;
        },
        async deleteChain(userId, groupId) {
            await (await open()).delete('chains', keyOf(userId, groupId));
        },
        async outbox(userId, groupId) {
            const db = await open();
            const rows = groupId
                ? await db.getAllFromIndex('outbox', 'group', keyOf(userId, groupId))
                : (await db.getAll('outbox')).filter((row) => row.userId === userId);
            return rows.map(({ group: _group, ...rest }) => rest);
        },
        async outboxRow(userId, groupId, id) {
            const row = await (await open()).get('outbox', id);
            if (!row || row.userId !== userId || row.groupId !== groupId) return null;
            const { group: _group, ...rest } = row;
            return rest;
        },
        async putOutbox(row) {
            await (await open()).put('outbox', { ...row, group: keyOf(row.userId, row.groupId) });
        },
        async deleteOutbox(id) {
            await (await open()).delete('outbox', id);
        },
        async removals(userId, groupId) {
            const rows = await (
                await open()
            ).getAllFromIndex('removals', 'group', keyOf(userId, groupId));
            return rows.map(({ group: _group, ...rest }) => rest);
        },
        async putRemoval(row) {
            await (await open()).put('removals', { ...row, group: keyOf(row.userId, row.groupId) });
        },
        async deleteRemoval(id) {
            await (await open()).delete('removals', id);
        },
        async join(userId, groupId) {
            const row = await (await open()).get('joins', keyOf(userId, groupId));
            if (!row) return null;
            const { key: _key, ...rest } = row;
            return rest;
        },
        async putJoin(row) {
            await (await open()).put('joins', { ...row, key: keyOf(row.userId, row.groupId) });
        },
        async deleteJoin(userId, groupId) {
            await (await open()).delete('joins', keyOf(userId, groupId));
        },
        async holds(userId, groupId) {
            const row = await (await open()).get('holds', keyOf(userId, groupId));
            if (!row) return null;
            const { key: _key, ...rest } = row;
            return rest;
        },
        async putHolds(row) {
            await (await open()).put('holds', { ...row, key: keyOf(row.userId, row.groupId) });
        },
        async deleteHolds(userId, groupId) {
            await (await open()).delete('holds', keyOf(userId, groupId));
        },
        async state(userId, groupId) {
            return stateIn(await (await open()).get('states', keyOf(userId, groupId)));
        },
        async putState(userId, groupId, change) {
            // Begun before anything is waited for: the session this change belongs to.
            const write = open.writing();
            const key = keyOf(userId, groupId);
            for (;;) {
                const row = await write(async (db) => stateIn(await db.get('states', key)));
                const next = await change(row);
                if (!next) return;
                const written = await write(async (db) => {
                    const tx = db.transaction('states', 'readwrite');
                    const same = sameState(stateIn(await tx.store.get(key)), row);
                    if (same)
                        await tx.store.put({ ...carried(row), ...next, userId, groupId, key });
                    await tx.done;
                    return same;
                });
                if (written) return;
            }
        },
        async kept(userId) {
            // Most accounts are in no family.
            if (typeof indexedDB === 'undefined' || !(await databaseExists(name))) return [];
            const tx = (await open()).transaction(['chains', 'states']);
            const [states, chains] = await Promise.all([
                tx.objectStore('states').getAll(),
                tx.objectStore('chains').getAll(),
            ]);
            await tx.done;
            return keptIn(
                userId,
                states.map((row) => stateIn(row)!),
                chains,
            );
        },
        async forgetGroup(userId, groupId) {
            const db = await open();
            const stores = ['chains', 'outbox', 'removals', 'joins', 'holds', 'states'] as const;
            const tx = db.transaction(stores, 'readwrite');
            const key = keyOf(userId, groupId);
            await tx.objectStore('chains').delete(key);
            await tx.objectStore('joins').delete(key);
            await tx.objectStore('holds').delete(key);
            await tx.objectStore('states').delete(key);
            for (const name of ['outbox', 'removals'] as const) {
                const store = tx.objectStore(name);
                for (const id of await store.index('group').getAllKeys(key)) await store.delete(id);
            }
            await tx.done;
        },
    };
}

/* The same, in memory: for tests only (nothing survives a reload, so F7 and creation would not hold). */
export function createMemoryGroupStore(): GroupStore {
    const chains = new Map<string, ChainRow>();
    const outbox = new Map<string, OutboxRow>();
    const removals = new Map<string, RemovalRow>();
    const joins = new Map<string, JoinRow>();
    const holds = new Map<string, HoldsRow>();
    const states = new Map<string, StateRow>();
    const copy = <T>(value: T) => structuredClone(value);
    return {
        groups: async (userId) =>
            groupsIn(userId, [...chains.values(), ...joins.values(), ...states.values()]),
        chain: async (userId, groupId) => copy(chains.get(keyOf(userId, groupId)) ?? null),
        putChain: async (row) => {
            const stored = chains.get(keyOf(row.userId, row.groupId));
            if (!stored || stored.rosterVersion <= row.rosterVersion)
                chains.set(keyOf(row.userId, row.groupId), copy(row));
        },
        deleteChain: async (userId, groupId) => void chains.delete(keyOf(userId, groupId)),
        outbox: async (userId, groupId) =>
            [...outbox.values()]
                .filter((row) => row.userId === userId && (!groupId || row.groupId === groupId))
                .map(copy),
        outboxRow: async (userId, groupId, id) => {
            const row = outbox.get(id);
            return row && row.userId === userId && row.groupId === groupId ? copy(row) : null;
        },
        putOutbox: async (row) => void outbox.set(row.id, copy(row)),
        deleteOutbox: async (id) => void outbox.delete(id),
        removals: async (userId, groupId) =>
            [...removals.values()]
                .filter((row) => row.userId === userId && row.groupId === groupId)
                .map(copy),
        putRemoval: async (row) => void removals.set(row.id, copy(row)),
        deleteRemoval: async (id) => void removals.delete(id),
        join: async (userId, groupId) => copy(joins.get(keyOf(userId, groupId)) ?? null),
        putJoin: async (row) => void joins.set(keyOf(row.userId, row.groupId), copy(row)),
        deleteJoin: async (userId, groupId) => void joins.delete(keyOf(userId, groupId)),
        holds: async (userId, groupId) => copy(holds.get(keyOf(userId, groupId)) ?? null),
        putHolds: async (row) => void holds.set(keyOf(row.userId, row.groupId), copy(row)),
        deleteHolds: async (userId, groupId) => void holds.delete(keyOf(userId, groupId)),
        state: async (userId, groupId) => copy(states.get(keyOf(userId, groupId)) ?? null),
        putState: async (userId, groupId, change) => {
            const key = keyOf(userId, groupId);
            for (;;) {
                const row = copy(states.get(key) ?? null);
                const next = await change(row);
                if (!next) return;
                if (!sameState(states.get(key) ?? null, row)) continue;
                return void states.set(key, copy({ ...carried(row), ...next, userId, groupId }));
            }
        },
        kept: async (userId) => copy(keptIn(userId, [...states.values()], [...chains.values()])),
        forgetGroup: async (userId, groupId) => {
            states.delete(keyOf(userId, groupId));
            chains.delete(keyOf(userId, groupId));
            joins.delete(keyOf(userId, groupId));
            holds.delete(keyOf(userId, groupId));
            for (const kept of [outbox, removals])
                for (const [id, row] of kept)
                    if (row.userId === userId && row.groupId === groupId) kept.delete(id);
        },
    };
}

/*
 * Where IndexedDB is not available (a private window that blocks it, an old
 * browser): reads find nothing, and every write is refused, since a family
 * change that cannot outlive the tab would break the outbox's rules (a call
 * resent as signed, a creator's seed kept until the first pin).
 */
export function createUnavailableGroupStore(): GroupStore {
    const refuse = async () => {
        throw new Error('Allow site storage for HushOS, or use another browser.');
    };
    return {
        groups: async () => [],
        chain: async () => null,
        putChain: refuse,
        deleteChain: async () => {},
        outbox: async () => [],
        outboxRow: async () => null,
        putOutbox: refuse,
        deleteOutbox: async () => {},
        removals: async () => [],
        putRemoval: refuse,
        deleteRemoval: async () => {},
        join: async () => null,
        putJoin: refuse,
        deleteJoin: async () => {},
        holds: async () => null,
        putHolds: refuse,
        deleteHolds: async () => {},
        state: async () => null,
        // Nothing is kept of a family here for it to speak of, and leaving one never waits on it.
        putState: async () => {},
        // The next launch waits for the server, as it always did here.
        kept: async () => [],
        forgetGroup: async () => {},
    };
}

/*
 * Sign-out (1c plan, 1.3): the families database and every family folder's
 * Drive mirror. The mirrors are found by name (indexedDB.databases), so a
 * mirror of a family this device has since forgotten goes too.
 */
export async function deleteGroupDevice(known: () => Promise<string[]> = knownAreas) {
    if (typeof indexedDB === 'undefined') return;
    const names = new Set([GROUPS_DATABASE]);
    if (typeof indexedDB.databases === 'function') {
        for (const { name } of await indexedDB.databases())
            if (name?.startsWith(AREA_MIRROR_PREFIX)) names.add(name);
    } else {
        // No list of databases: the folders this device's family records name.
        for (const id of await known()) names.add(AREA_MIRROR_PREFIX + id);
    }
    await Promise.all([...names].map((name) => deleteDatabase(name)));
}

/* Every family folder the device's records and states name, read before the database goes. */
async function knownAreas() {
    const db = await openDB<Schema>(GROUPS_DATABASE, DATABASE_VERSION, {
        upgrade: (database, oldVersion) => createStores(database, oldVersion),
    });
    try {
        const [chains, states] = await Promise.all([db.getAll('chains'), db.getAll('states')]);
        return [...chains.flatMap((row) => row.areas), ...states.flatMap((row) => row.folders)];
    } finally {
        db.close();
    }
}

/* A family folder's rows as a whole pull left them under an accepted check, by its mirror here; null for none. */
export const confirmedRows = (workspaceId: string) =>
    createIndexedDbMirror(AREA_MIRROR_PREFIX + workspaceId).confirmed(workspaceId);

/* The family folders with a mirror on this device; of `named` only, where the browser doesn't list its databases. */
export async function areaMirrors(named: readonly string[]) {
    if (typeof indexedDB === 'undefined') return [];
    if (typeof indexedDB.databases !== 'function') {
        const there = await Promise.all(named.map((id) => databaseExists(AREA_MIRROR_PREFIX + id)));
        return named.filter((_, index) => there[index]);
    }
    return (await indexedDB.databases()).flatMap(({ name }) =>
        name?.startsWith(AREA_MIRROR_PREFIX) ? [name.slice(AREA_MIRROR_PREFIX.length)] : [],
    );
}

/* One family folder's mirror, when a wipe forgets the family (forget-folders.ts). */
export async function deleteAreaMirrors(workspaceIds: readonly string[]) {
    if (typeof indexedDB === 'undefined') return;
    await Promise.all(workspaceIds.map((id) => deleteDatabase(AREA_MIRROR_PREFIX + id)));
}
