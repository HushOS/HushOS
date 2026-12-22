import { databaseExists } from '@hushos/drive/connection';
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
 * - `holds`: a newcomer's join escalation (the held positions and the
 *   family's wrong pair), sealed by the worker, from when a join compared
 *   words here. Nothing writes or reads one now; a wipe takes what is left.
 * - `states`: where the account stands with the family as this device last heard,
 *   in the clear (`FamilyState`): kept so a restart doesn't forget it.
 * - `keys`: each family folder's key as the last check opened it, sealed by the worker, for
 *   reading the folder at the next launch before the server is asked (kept-areas.ts). Kept only
 *   while the family's state lets the folder show, and gone in the write that says it may not.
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
export type JoinRow = { userId: string; groupId: string; envelope: string };
export type HoldsRow = { userId: string; groupId: string; envelope: string };
/*
 * Where this account stands with a family, as this device last heard, and the folders it has proven
 * the family's (docs/family-fast-open-design.md 3.1). Nothing of a family may be shown from the
 * device alone unless this says `member` and `ok` with no leave on its way, so each change that ends
 * that is written before what follows from it.
 */
export type FamilyState = {
    userId: string;
    groupId: string;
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

/* One family folder's key, sealed (groupKeepArea). */
export type KeptAreaRow = {
    userId: string;
    groupId: string;
    workspaceId: string;
    keyVersion: number;
    envelope: string;
};
/* What a launch may read of a family before the server is asked: only where its state lets it show. */
export type KeptFamily = { groupId: string; record: string; areas: KeptAreaRow[] };
const mayShow = (state: FamilyState | null | undefined) =>
    state?.membership === 'member' && state.trust === 'ok' && !state.leaving;
/* The kept keys `state` ends: a family left lets go of all of them, a folder deleted from it of its own. */
const ended = (state: FamilyState) => (row: { workspaceId: string }) =>
    state.membership !== 'member' || state.folders[row.workspaceId] !== 'open';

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
    join(userId: string, groupId: string): Promise<JoinRow | null>;
    putJoin(row: JoinRow): Promise<void>;
    deleteJoin(userId: string, groupId: string): Promise<void>;
    holds(userId: string, groupId: string): Promise<HoldsRow | null>;
    putHolds(row: HoldsRow): Promise<void>;
    deleteHolds(userId: string, groupId: string): Promise<void>;
    state(userId: string, groupId: string): Promise<FamilyState | null>;
    /* What `change` makes of the state as it stands, in one step; null leaves it as it is. */
    putState(
        userId: string,
        groupId: string,
        change: (state: FamilyState | null) => FamilyState | null,
    ): Promise<void>;
    /* Keeps a folder's key, in the write that finds the family's state still lets the folder show. */
    putKey(row: KeptAreaRow): Promise<void>;
    keptKey(userId: string, workspaceId: string): Promise<KeptAreaRow | null>;
    /* This account's families as a launch may read them, state, record and keys read together. */
    kept(userId: string): Promise<KeptFamily[]>;
    /* Everything kept of one group: its record, outbox, pending join, join escalation, state and keys. */
    forgetGroup(userId: string, groupId: string): Promise<void>;
}

const keyOf = (userId: string, groupId: string) => `${userId}:${groupId}`;
const groupsIn = (userId: string, rows: { userId: string; groupId: string }[]) => [
    ...new Set(rows.filter((row) => row.userId === userId).map((row) => row.groupId)),
];

interface Schema extends DBSchema {
    chains: { key: string; value: ChainRow & { key: string } };
    outbox: { key: string; value: OutboxRow & { group: string }; indexes: { group: string } };
    joins: { key: string; value: JoinRow & { key: string } };
    holds: { key: string; value: HoldsRow & { key: string } };
    states: { key: string; value: FamilyState & { key: string } };
    /* By account and folder; `group` finds a family's. */
    keys: {
        key: string;
        value: KeptAreaRow & { key: string; group: string };
        indexes: { group: string };
    };
}

/* Version 2 added `holds`, version 3 `states`, version 4 `keys`; an older database keeps its stores and gains them. */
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
        db.createObjectStore('keys', { keyPath: 'key' }).createIndex('group', 'group');
}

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
            const row = await (await open()).get('states', keyOf(userId, groupId));
            if (!row) return null;
            const { key: _key, ...rest } = row;
            return rest;
        },
        async putState(userId, groupId, change) {
            const tx = (await open()).transaction(['states', 'keys'], 'readwrite');
            const states = tx.objectStore('states');
            const key = keyOf(userId, groupId);
            const stored = await states.get(key);
            let state: FamilyState | null = null;
            if (stored) {
                const { key: _key, ...rest } = stored;
                state = rest;
            }
            const next = change(state);
            if (next) {
                await states.put({ ...next, key });
                const keys = tx.objectStore('keys');
                for (const row of await keys.index('group').getAll(key))
                    if (ended(next)(row)) await keys.delete(row.key);
            }
            await tx.done;
        },
        async putKey(row) {
            const tx = (await open()).transaction(['states', 'keys'], 'readwrite');
            const group = keyOf(row.userId, row.groupId);
            const state = await tx.objectStore('states').get(group);
            if (mayShow(state) && !ended(state!)(row))
                await tx
                    .objectStore('keys')
                    .put({ ...row, key: keyOf(row.userId, row.workspaceId), group });
            await tx.done;
        },
        async keptKey(userId, workspaceId) {
            const row = await (await open()).get('keys', keyOf(userId, workspaceId));
            if (!row) return null;
            const { key: _key, group: _group, ...rest } = row;
            return rest;
        },
        async kept(userId) {
            const tx = (await open()).transaction(['chains', 'states', 'keys']);
            const out: KeptFamily[] = [];
            for (const state of await tx.objectStore('states').getAll()) {
                if (state.userId !== userId || !mayShow(state)) continue;
                const chain = await tx.objectStore('chains').get(state.key);
                const rows = await tx.objectStore('keys').index('group').getAll(state.key);
                const areas = rows
                    .filter((row) => !ended(state)(row))
                    .map(({ key: _key, group: _group, ...rest }) => rest);
                if (chain && areas.length)
                    out.push({ groupId: state.groupId, record: chain.envelope, areas });
            }
            await tx.done;
            return out;
        },
        async forgetGroup(userId, groupId) {
            const db = await open();
            const stores = ['chains', 'outbox', 'joins', 'holds', 'states', 'keys'] as const;
            const tx = db.transaction(stores, 'readwrite');
            const key = keyOf(userId, groupId);
            await tx.objectStore('chains').delete(key);
            await tx.objectStore('joins').delete(key);
            await tx.objectStore('holds').delete(key);
            await tx.objectStore('states').delete(key);
            for (const row of await tx.objectStore('keys').index('group').getAllKeys(key))
                await tx.objectStore('keys').delete(row);
            const index = tx.objectStore('outbox').index('group');
            let cursor = await index.openKeyCursor(key);
            while (cursor) {
                await tx.objectStore('outbox').delete(cursor.primaryKey);
                cursor = await cursor.continue();
            }
            await tx.done;
        },
    };
}

/* The same, in memory: for tests only (nothing survives a reload, so F7 and creation would not hold). */
export function createMemoryGroupStore(): GroupStore {
    const chains = new Map<string, ChainRow>();
    const outbox = new Map<string, OutboxRow>();
    const joins = new Map<string, JoinRow>();
    const holds = new Map<string, HoldsRow>();
    const states = new Map<string, FamilyState>();
    const keys = new Map<string, KeptAreaRow>();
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
        join: async (userId, groupId) => copy(joins.get(keyOf(userId, groupId)) ?? null),
        putJoin: async (row) => void joins.set(keyOf(row.userId, row.groupId), copy(row)),
        deleteJoin: async (userId, groupId) => void joins.delete(keyOf(userId, groupId)),
        holds: async (userId, groupId) => copy(holds.get(keyOf(userId, groupId)) ?? null),
        putHolds: async (row) => void holds.set(keyOf(row.userId, row.groupId), copy(row)),
        deleteHolds: async (userId, groupId) => void holds.delete(keyOf(userId, groupId)),
        state: async (userId, groupId) => copy(states.get(keyOf(userId, groupId)) ?? null),
        putState: async (userId, groupId, change) => {
            const next = change(copy(states.get(keyOf(userId, groupId)) ?? null));
            if (!next) return;
            states.set(keyOf(userId, groupId), copy(next));
            for (const [key, row] of keys)
                if (row.userId === userId && row.groupId === groupId && ended(next)(row))
                    keys.delete(key);
        },
        putKey: async (row) => {
            const state = states.get(keyOf(row.userId, row.groupId));
            if (mayShow(state) && !ended(state!)(row))
                keys.set(keyOf(row.userId, row.workspaceId), copy(row));
        },
        keptKey: async (userId, workspaceId) =>
            copy(keys.get(keyOf(userId, workspaceId)) ?? null),
        kept: async (userId) =>
            [...states.values()].flatMap((state) => {
                const chain = chains.get(keyOf(userId, state.groupId));
                const areas = [...keys.values()].filter(
                    (row) =>
                        row.userId === userId &&
                        row.groupId === state.groupId &&
                        !ended(state)(row),
                );
                if (state.userId !== userId || !mayShow(state) || !chain || !areas.length)
                    return [];
                return [
                    copy({ groupId: state.groupId, record: chain.envelope, areas }),
                ];
            }),
        forgetGroup: async (userId, groupId) => {
            for (const [key, row] of keys)
                if (row.userId === userId && row.groupId === groupId) keys.delete(key);
            states.delete(keyOf(userId, groupId));
            chains.delete(keyOf(userId, groupId));
            joins.delete(keyOf(userId, groupId));
            holds.delete(keyOf(userId, groupId));
            for (const [id, row] of outbox)
                if (row.userId === userId && row.groupId === groupId) outbox.delete(id);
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
        putKey: async () => {},
        keptKey: async () => null,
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
        return [
            ...chains.flatMap((row) => row.areas),
            ...states.flatMap((row) => Object.keys(row.folders)),
        ];
    } finally {
        db.close();
    }
}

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
