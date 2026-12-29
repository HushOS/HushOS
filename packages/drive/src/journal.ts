import type { DBSchema } from 'idb';
import type { NodeAttributes } from '@hushos/crypto';
import type { Made } from '@hushos/crypto/made';
import type { MoveOf } from './api';
import { cachedConnection } from './connection';

/*
 * The upload journal from the design: what a device remembers about an upload
 * so it can continue after a reload or a lock. Every entry holds the ids, the
 * content-key envelope and nonce (opaque without the node key, which the worker
 * reopens from the tree), the source file's identity, and per part the plaintext
 * digest, written with strict durability and awaited before that part's
 * ciphertext leaves the machine. A journal that cannot be trusted never resumes:
 * the upload starts over with fresh material instead.
 *
 * A second, lighter row is written the moment a file is queued, before the
 * server has heard of it, so that a reload forgets nothing: every file that was
 * waiting comes back and asks for its bytes. Copies of shared files have no file
 * on the person's disk; their bytes are stashed in the browser's private storage
 * and the row names the stash so they continue without being asked.
 */

export type JournalPart = { digest: string; etag?: string; bytes?: number };

/* Where an upload's bytes came from: a file the person holds, or a copy of something shared. */
/* `result`: what a tool or an editor produced (the save path), never journaled. */
export type UploadOrigin = 'file' | 'copy' | 'result';

/* The statements an upload's new metadata and version are signed with (see signatureFormFor). */
export type UploadSignatures = {
    metadata: 'ordinary' | 'saved' | 'resealed';
    version: 'ordinary' | 'saved' | 'resealed';
};

/*
 * A move to another of the person's workspaces (docs/families-shared-pool.md 3.8): the file
 * this upload is a re-encrypted copy of, sent with begin (`moveOf`). The server deletes it in
 * the transaction that completes the upload, or fails the move `stale` if it changed.
 */
export type UploadMove = { of: MoveOf };

/* The seeds an upload's ids were derived from (`node` null for a new version of a file). */
export type IdSeeds = { node: string | null; version: string; object: string };

export type JournalEntry = {
    id: string;
    workspaceId: string;
    uploadId: string;
    nodeId: string;
    versionId: string;
    objectId: string;
    /* The seeds of those ids, so a begin sent again names them as the server derives them; absent on older rows. */
    idSeeds?: IdSeeds;
    parentId: string;
    parentName: string;
    parentKeyEpoch: number;
    keyEpoch: number;
    /* The name in Drive, when a person chose one different from the file's own. */
    name?: string;
    newNode: boolean;
    /* The version begin expected to be current, so a conflict can tell an epoch race from a version race. */
    expectedVersionId?: string | null;
    /* The new file node's envelopes, so its key can be reopened before its content key. */
    node: { keyEnvelope: string; metadataEnvelope: string; metadataVersion: number } | null;
    contentKeyEnvelope: string;
    contentNonce: string;
    /* The object's content suite; a row without one predates suite 2 and cannot be resumed. */
    contentSuite?: number;
    /*
     * The sealed thumbnail trailer as the worker produced it at begin, or null for
     * a file without one. Ciphertext, never the image: a resumed last part appends
     * these same bytes, so the thumbnail is encrypted once under its nonce.
     */
    thumbnail?: Uint8Array | null;
    /*
     * The new file's sealed `photo` value as its record has it (@hushos/crypto/photo), for a record made
     * again beside it: never its details, which name when and where. Absent for a new version, which has none.
     */
    photo?: string;
    /*
     * What each chunk must give when it is encrypted (driveUploadPrepare's `checks`), so a file that changes
     * while the page is away never leaves the hash in that value on other bytes. Absent for one not hashed.
     */
    checks?: string[];
    /* The object's declared size, trailer included: what the server reserved and will verify. */
    ciphertextSize?: number;
    file: { name: string; size: number; lastModified: number; type: string };
    /* Chromium keeps file handles across reloads; elsewhere the person picks the file again. */
    handle: FileSystemFileHandle | null;
    /* Absent on rows written before copies were journaled: a file the person holds. */
    origin?: UploadOrigin;
    /* Into a folder in someone else's drive (UploadItem.shared). */
    shared?: boolean;
    /* How a copy signs; absent on older rows, where a copy signs re-sealed. */
    signAs?: UploadSignatures;
    /* The attributes the new node's record carries (EnqueueInput.attributes); absent for none. */
    attributes?: NodeAttributes;
    /* The stash holding this upload's bytes on this device, when it has one. */
    stash?: string | null;
    /* The file this upload moves here, when it is a move; absent on older rows. */
    move?: UploadMove | null;
    parts: Record<string, JournalPart>;
    /*
     * Whether its completion may have been sent, written before it is: only one never finished is sent
     * again where the server no longer knows it (mayHaveFinished). Absent on older rows, which can't say.
     */
    finishAsked?: boolean;
    expiresAt: string;
    createdAt: number;
    updatedAt: number;
};

/* A file waiting in the queue: enough to ask for it again, nothing the server knows yet. */
export type QueuedEntry = {
    id: string;
    workspaceId: string;
    parentId: string;
    parentName: string;
    name: string;
    /* The file whose next version this upload is, or null for a new file. */
    replacesId: string | null;
    /*
     * The version the person chose to replace, as they saw it: a newer one is never replaced
     * instead. Absent on a new file's row, and on older rows of a replacement, which ask again.
     */
    expectedVersionId?: string | null;
    file: { name: string; size: number; lastModified: number; type: string };
    handle: FileSystemFileHandle | null;
    origin: UploadOrigin;
    /* Into a folder in someone else's drive (UploadItem.shared). */
    shared?: boolean;
    /* How a copy signs; absent on older rows, where a copy signs re-sealed. */
    signAs?: UploadSignatures;
    /* The attributes the new node's record carries (EnqueueInput.attributes); absent for none. */
    attributes?: NodeAttributes;
    stash: string | null;
    /* The file this upload moves here, when it is a move; absent on older rows. */
    move?: UploadMove | null;
    createdAt: number;
    updatedAt: number;
};

export interface UploadJournal {
    list(workspaceId: string): Promise<JournalEntry[]>;
    /* Every entry, whichever workspace: a person's own uploads and those into folders shared with them. */
    listAll(): Promise<JournalEntry[]>;
    /* One upload's rows as they are now, begun and queued; empty once it finished. */
    get(id: string): Promise<{ entries: JournalEntry[]; waiting: QueuedEntry[] }>;
    put(entry: JournalEntry): Promise<void>;
    /*
     * Read-modify-write of one entry; a missing one is left missing, and so is one `patch` answers null
     * for as it was. Whether it was written.
     */
    update(id: string, patch: (entry: JournalEntry) => JournalEntry | null): Promise<boolean>;
    /* The begun row alone: what is left says the upload never began, and a copy's is sent from the start. */
    remove(id: string): Promise<void>;
    /*
     * An upload's rows, begun and queued, in one transaction: never the queued one left without what the
     * begun one said of it.
     */
    forget(id: string): Promise<void>;
    listQueued(workspaceId?: string): Promise<QueuedEntry[]>;
    putQueued(entry: QueuedEntry): Promise<void>;
    /* Sign-out: every entry and every queued file gone, names and chunk digests with them, and save runs' rows. */
    clear(): Promise<void>;
}

/*
 * A save run's row (the save path, ./save-runs.ts): ids only, never a name or a
 * byte. What a tool or an editor made in one run, so that a closed tab's next
 * open can abort the run's open uploads and delete what it published. `nodeIds`
 * are the run's new files and folders that would outlive it (not what sits
 * inside a folder the run made, which goes with that folder); `uploadIds` its
 * uploads the server may still hold open.
 */
export type RunRow = {
    id: string;
    /*
     * The account that made it (its unlocked user id). Another account's row, or one that names
     * none, is never offered, settled or deleted: a tab that died before its sign-out's wipe may
     * leave one for whoever signs in next. Left alone, never written; a sign-out's wipe removes it.
     */
    account?: string;
    workspaceId: string;
    nodeIds: string[];
    uploadIds: string[];
    at: number;
    /*
     * What each of its nodes is, by id: itself and all the run put below it, as made
     * (@hushos/crypto/made), for a clean-up to delete forever that and nothing more. One with none
     * (a row from before this) is only ever put in the Trash.
     */
    made?: Record<string, Made>;
    /*
     * The nodes a clean-up has put in the Trash, by id, with the time the server answered. One of them
     * found out of it since was put back by someone: it is never trashed again. One trashed at
     * another time was too, and then trashed by them: never deleted forever here.
     */
    trashed?: Record<string, string>;
    /*
     * What made it, when the next open words its question by it: `extract`, a new folder and its
     * tree ("Extracting into a folder was interrupted"). A word, never a name.
     */
    tool?: 'extract';
    /*
     * The folders the run saves into (its targets), where every one of its `nodeIds` is made.
     * Someone who isn't a member of the space hears "not found" for an item they can no longer
     * reach as well as for one that isn't there: only while each of these is still found is such
     * an answer taken for gone.
     */
    destinations?: string[];
    /*
     * The run finished (or its results were kept, or cleaned up) but its row could not be
     * removed: never offered as interrupted, dropped by the next open.
     */
    done?: boolean;
    /*
     * Folders whose creation was sent (written with the id, before it went) and not yet known
     * answered, with when: one a clean-up doesn't find may still be made, so the row stays until
     * a later look finds it, or until CREATION_SETTLE_MS has passed since it was sent.
     */
    uncertain?: { id: string; at: number }[];
    /*
     * The person's answer to "Delete what was made?" when all of it was carried out but a folder
     * that may still be made: the row then names only those folders, and later opens only look
     * for them, quietly. One found is never deleted unasked: the answer is cleared and the row
     * offered again, with `holds`, how many items it held when seen.
     */
    /*
     * `keep`: the person kept what was made; the row stays only as a mark (`done`) so a Delete
     * another tab chose from an older snapshot finds it kept and removes nothing.
     */
    chosen?: 'delete' | 'keep';
    holds?: number;
    /*
     * One of those folders was found but its items couldn't be counted (it is in the Trash): it
     * may hold more than `holds` says, so it is never offered as empty.
     */
    uncounted?: boolean;
};

export interface RunJournal {
    list(): Promise<RunRow[]>;
    put(row: RunRow): Promise<void>;
    remove(id: string): Promise<void>;
    /*
     * Reads the row and writes what `change` makes of it in one transaction, so no other tab's
     * write lands between the two: a row to put, null to remove it, undefined to leave it.
     * True when something was written.
     */
    update?(
        id: string,
        change: (current: RunRow | undefined) => RunRow | null | undefined,
    ): Promise<boolean>;
}

interface Schema extends DBSchema {
    uploads: { key: string; value: JournalEntry; indexes: { workspace: string } };
    queued: { key: string; value: QueuedEntry; indexes: { workspace: string } };
    runs: { key: string; value: RunRow };
}

/* The upload journal's database: one connection for both journals, every store made at once. */
const connections = new Map<string, ReturnType<typeof cachedConnection<Schema>>>();
function connection(name: string) {
    let open = connections.get(name);
    if (!open) {
        open = cachedConnection<Schema>(name, 3, (db) => {
            if (!db.objectStoreNames.contains('uploads'))
                db.createObjectStore('uploads', { keyPath: 'id' }).createIndex(
                    'workspace',
                    'workspaceId',
                );
            if (!db.objectStoreNames.contains('queued'))
                db.createObjectStore('queued', { keyPath: 'id' }).createIndex(
                    'workspace',
                    'workspaceId',
                );
            if (!db.objectStoreNames.contains('runs'))
                db.createObjectStore('runs', { keyPath: 'id' });
        });
        connections.set(name, open);
    }
    return open;
}

/* Save runs' rows, beside the upload journal: cleared with it at sign-out, deleted with its database. */
export function createIndexedDbRunJournal(name = 'hushos-drive'): RunJournal {
    const open = connection(name);
    // Any request refused lets its connection go (WebKit closes connections on its own): the next
    // one, a run's write asked again included, opens a fresh one.
    async function using<T>(work: (db: Awaited<ReturnType<typeof open>>) => Promise<T>) {
        const opening = open();
        try {
            return await work(await opening);
        } catch (error) {
            open.forget(opening);
            throw error;
        }
    }
    return {
        list: () => using((db) => db.getAll('runs')),
        put: (row) =>
            using(async (db) => {
                const tx = db.transaction('runs', 'readwrite', { durability: 'strict' });
                await tx.store.put(row);
                await tx.done;
            }),
        remove: (id) =>
            using(async (db) => {
                const tx = db.transaction('runs', 'readwrite', { durability: 'strict' });
                await tx.store.delete(id);
                await tx.done;
            }),
        update: (id, change) =>
            using(async (db) => {
                const tx = db.transaction('runs', 'readwrite', { durability: 'strict' });
                const next = change(await tx.store.get(id));
                if (next === null) await tx.store.delete(id);
                else if (next !== undefined) await tx.store.put(next);
                await tx.done;
                return next !== undefined;
            }),
    };
}

export function createMemoryRunJournal(): RunJournal & { rows: Map<string, RunRow> } {
    const rows = new Map<string, RunRow>();
    return {
        rows,
        async list() {
            return [...rows.values()].map((row) => structuredClone(row));
        },
        async put(row) {
            rows.set(row.id, structuredClone(row));
        },
        async remove(id) {
            rows.delete(id);
        },
        async update(id, change) {
            const held = rows.get(id);
            const next = change(held && structuredClone(held));
            if (next === null) rows.delete(id);
            else if (next !== undefined) rows.set(id, structuredClone(next));
            return next !== undefined;
        },
    };
}

export function createIndexedDbJournal(name = 'hushos-drive'): UploadJournal {
    const open = connection(name);
    return {
        async list(workspaceId) {
            const db = await open();
            return db.getAllFromIndex('uploads', 'workspace', workspaceId);
        },
        async listAll() {
            const db = await open();
            return db.getAll('uploads');
        },
        async get(id) {
            const db = await open();
            const [entries, waiting] = await Promise.all([
                db.getAll('uploads', id),
                db.getAll('queued', id),
            ]);
            return { entries, waiting };
        },
        async put(entry) {
            const db = await open();
            const tx = db.transaction('uploads', 'readwrite', { durability: 'strict' });
            await tx.store.put(entry);
            await tx.done;
        },
        async update(id, patch) {
            const db = await open();
            const tx = db.transaction('uploads', 'readwrite', { durability: 'strict' });
            const current = await tx.store.get(id);
            const next = current ? patch(current) : null;
            if (next) await tx.store.put({ ...next, updatedAt: Date.now() });
            await tx.done;
            return next !== null;
        },
        async remove(id) {
            const db = await open();
            const tx = db.transaction('uploads', 'readwrite', { durability: 'strict' });
            await tx.store.delete(id);
            await tx.done;
        },
        async forget(id) {
            const db = await open();
            const tx = db.transaction(['uploads', 'queued'], 'readwrite', { durability: 'strict' });
            await Promise.all([
                tx.objectStore('uploads').delete(id),
                tx.objectStore('queued').delete(id),
                tx.done,
            ]);
        },
        async listQueued(workspaceId) {
            const db = await open();
            return workspaceId
                ? db.getAllFromIndex('queued', 'workspace', workspaceId)
                : db.getAll('queued');
        },
        async putQueued(entry) {
            const db = await open();
            const tx = db.transaction('queued', 'readwrite', { durability: 'strict' });
            await tx.store.put(entry);
            await tx.done;
        },
        async clear() {
            const db = await open();
            const tx = db.transaction(['uploads', 'queued', 'runs'], 'readwrite', {
                durability: 'strict',
            });
            await Promise.all([
                tx.objectStore('uploads').clear(),
                tx.objectStore('queued').clear(),
                tx.objectStore('runs').clear(),
            ]);
            await tx.done;
        },
    };
}

/* For tests and for browsers without IndexedDB: remembers nothing across reloads. */
export function createMemoryJournal(): UploadJournal & {
    entries: Map<string, JournalEntry>;
    queued: Map<string, QueuedEntry>;
} {
    const entries = new Map<string, JournalEntry>();
    const queued = new Map<string, QueuedEntry>();
    return {
        entries,
        queued,
        async list(workspaceId) {
            return [...entries.values()].filter((entry) => entry.workspaceId === workspaceId);
        },
        async listAll() {
            return [...entries.values()];
        },
        async get(id) {
            return {
                entries: [...entries.values()].filter((entry) => entry.id === id),
                waiting: [...queued.values()].filter((entry) => entry.id === id),
            };
        },
        async put(entry) {
            entries.set(entry.id, structuredClone(entry));
        },
        async update(id, patch) {
            const current = entries.get(id);
            const next = current ? patch(structuredClone(current)) : null;
            if (next) entries.set(id, { ...next, updatedAt: Date.now() });
            return next !== null;
        },
        async remove(id) {
            entries.delete(id);
        },
        async forget(id) {
            entries.delete(id);
            queued.delete(id);
        },
        async listQueued(workspaceId) {
            return [...queued.values()].filter(
                (entry) => !workspaceId || entry.workspaceId === workspaceId,
            );
        },
        async putQueued(entry) {
            queued.set(entry.id, structuredClone(entry));
        },
        async clear() {
            entries.clear();
            queued.clear();
        },
    };
}
