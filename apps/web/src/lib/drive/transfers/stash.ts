import { stashLost } from '@hushos/crypto/stash';
import { type MemoryFile, StashGone, type UploadStash } from '@hushos/drive/transfers';
import { authClient } from '@/lib/auth/auth-client';
import { orStopped } from '@/lib/platform/or-stopped';

/*
 * Where uploads that have no file on disk keep their bytes: a copy of something
 * shared is decrypted into memory, and memory does not survive a reload. The
 * bytes go into the origin's private file system (invisible to other sites,
 * never shown to the person, cleared with site data) under a random name that
 * the upload journal records, so a restored upload reopens them itself.
 *
 * What lands there is sealed by the crypto worker under a key derived from the
 * account key (@hushos/crypto/stash); the page never holds that key. A locked
 * browser holds ciphertext it can't open. An explicit lock (Lock on this
 * browser, sign-out, a password change: anything that moves the auth store's
 * lockRevision, in this tab or another) deletes the stash; a tab closing or
 * reloading does not, since that is exactly what the stash is for. A browser
 * without a writable private file system stashes nothing; the copy then
 * finishes only if the page stays open, and is reported lost otherwise.
 */

const DIRECTORY = 'upload-stash-sealed';
/* The lockRevision the stash was written under, beside it: a later revision means a lock since. */
const REVISION = 'upload-stash-revision';
/* Where stashes were kept, unsealed, before they were sealed. Deleted on sight. */
const PLAINTEXT_DIRECTORY = 'upload-stash';

/* The parts of the private file system the stash uses, so tests can stand in for it. */
export type StashRoot = Pick<
    FileSystemDirectoryHandle,
    'getDirectoryHandle' | 'getFileHandle' | 'removeEntry'
>;

export type SealedStash = UploadStash & {
    /*
     * Seals and writes the bytes, returning the stash's name, or null when they can't be kept.
     * With `guard`, only for that account and only while `current()` holds, checked again
     * after every step: bytes read for one account are never sealed for another, and a stash
     * that stopped being current while it was written is deleted rather than kept.
     */
    put(bytes: Uint8Array, guard?: StashGuard): Promise<string | null>;
    /* Deletes every stash; rejects when it could not, so sign-out can say so. */
    forget(): Promise<void>;
    /* Deletes the stash when an explicit lock happened since it was written. */
    settle(): Promise<void>;
    /*
     * Deletes what the unsealed stash left on disk, at start-up. Never rejects: where the private
     * file system did not answer, the next use of it that does tries again.
     */
    dropPlaintext(): Promise<void>;
};

/*
 * What a copy took when it began: the account it is for, and whether it is still that session. `stop`: nobody wants it
 * any more. It ends as one that isn't current does, and waits for no other tab.
 */
export type StashGuard = { account: string; current: () => boolean; stop?: AbortSignal };

const notFound = (error: unknown) =>
    error instanceof DOMException && error.name === 'NotFoundError';

export function createSealedStash(options: {
    root: () => Promise<StashRoot>;
    /* The unlocked account, or null while locked. */
    account: () => string | null;
    /* The auth store's lockRevision: it moves on every explicit lock, never on a tab closing. */
    lockRevision: () => number;
    /* The worker's sealing and opening (driveStashSeal, driveStashOpen). */
    seal: (userId: string, name: string, bytes: Uint8Array) => Promise<Uint8Array[]>;
    open: (userId: string, name: string, stored: Blob) => Promise<Uint8Array[]>;
    /*
     * Whether this browser may have written a stash since its last wipe: set
     * before a stash is written, cleared once a wipe succeeded. A wipe that
     * can't reach the private file system is a failure only when it is set.
     */
    written: { set(): void; clear(): void; get(): boolean };
    /*
     * Runs `work` alone across this browser's tabs (a Web Lock): every wipe, and every write of
     * the revision file all stashes share, so a commit never lands between a wipe and the next
     * session's first stash.
     */
    exclusive?: <T>(work: () => Promise<T>) => Promise<T>;
}): SealedStash {
    let chain: Promise<unknown> = Promise.resolve();
    const exclusive =
        options.exclusive ??
        (<T>(work: () => Promise<T>) => {
            const next = chain.then(work, work);
            chain = next.catch(() => {});
            return next;
        });
    // Moves on every wipe, so a write that began before one never lands after it.
    let generation = 0;
    // Set once start-up asked for the unsealed stash's folder to go, until a removal got through.
    let plaintextLeft = false;
    async function removePlaintext(root: StashRoot) {
        await root.removeEntry(PLAINTEXT_DIRECTORY, { recursive: true }).catch((error: unknown) => {
            if (!notFound(error)) throw error;
        });
        plaintextLeft = false;
    }
    /*
     * The private file system. WebKit's getDirectory() can reject (always under automation, now
     * and then elsewhere); each caller handles that. Once it answers, a removal of the unsealed
     * stash that start-up could not make is tried again, quietly: it is housekeeping, and the
     * caller's own work must not fail for it.
     */
    async function root() {
        const handle = await options.root();
        if (plaintextLeft) await removePlaintext(handle).catch(() => {});
        return handle;
    }
    async function directory(create = false) {
        return (await root()).getDirectoryHandle(DIRECTORY, { create });
    }
    /* The folder if it is there; reading or tidying never makes it (a sign-out's sweep left one). */
    async function existing() {
        try {
            return await directory();
        } catch (error) {
            if (notFound(error)) return null;
            throw error;
        }
    }
    async function writtenUnder() {
        try {
            const file = await (await (await root()).getFileHandle(REVISION)).getFile();
            const value = Number(await file.text());
            return Number.isFinite(value) ? value : null;
        } catch (error) {
            if (notFound(error)) return null;
            throw error;
        }
    }
    async function remember(revision: number) {
        const handle = await (await root()).getFileHandle(REVISION, { create: true });
        const writable = await handle.createWritable();
        await writable.write(String(revision));
        await writable.close();
    }
    async function wipe() {
        generation++;
        let handle: StashRoot;
        try {
            handle = await options.root();
        } catch (error) {
            // No usable private file system (WebKit under automation, a private window). If no
            // stash was ever written here there is nothing to wipe; if one was, files may be left
            // that this could not reach, and the wipe must say so, so it is tried again.
            if (options.written.get()) throw error;
            return;
        }
        // The unsealed stash's folder too, should start-up not have got to it.
        for (const name of [DIRECTORY, REVISION])
            await handle.removeEntry(name, { recursive: true }).catch((error: unknown) => {
                if (!notFound(error)) throw error;
            });
        await removePlaintext(handle);
        options.written.clear();
    }
    const stash: SealedStash = {
        async put(bytes, guard) {
            const userId = options.account();
            if (!userId) return null;
            const current = () =>
                !guard ||
                (options.account() === guard.account && guard.current() && !guard.stop?.aborted);
            if (guard && userId !== guard.account) return null;
            if (!current()) return null;
            const stale = () => new Error('The copy is no longer this session’s.');
            const name = crypto.randomUUID();
            try {
                await orStopped(stash.settle(), guard?.stop);
                const started = generation;
                // Marked before anything reaches the disk: a wipe that can't get there then fails.
                options.written.set();
                const parts = await options.seal(userId, name, bytes);
                if (!current()) throw stale();
                const handle = await (await directory(true)).getFileHandle(name, { create: true });
                if (!current()) throw stale();
                const writable = await handle.createWritable();
                try {
                    for (const part of parts) {
                        if (guard?.stop?.aborted) throw stale();
                        await writable.write(part as BufferSource);
                    }
                    // Wiped meanwhile (a lock, sign-out): this stash must not outlive it.
                    if (generation !== started) throw new Error('The stash was cleared.');
                    if (!current()) throw stale();
                } catch (error) {
                    await writable.abort().catch(() => {});
                    throw error;
                }
                await writable.close();
                if (!current()) throw stale();
                // The revision file is every stash's, the next session's too: it is written only
                // under the lock a wipe takes, and only while this is still the session and no
                // wipe came since. Otherwise a stale write could set it back under another
                // account's stashes, and their next settle would delete them.
                const remembered = exclusive(async () => {
                    if (!current() || generation !== started) throw stale();
                    await remember(options.lockRevision());
                });
                await orStopped(remembered, guard?.stop);
                // Ended while it committed: the wipe that follows under the lock takes the files.
                if (!current()) throw stale();
                return name;
            } catch {
                await stash.remove(name).catch(() => {});
                return null;
            }
        },
        async open(name, file) {
            await stash.settle();
            const userId = options.account();
            if (!userId) throw new Error('Your account was locked.');
            let stored: File;
            try {
                stored = await (await (await directory()).getFileHandle(name)).getFile();
            } catch (error) {
                throw notFound(error) ? new StashGone('This stash is gone.') : error;
            }
            let parts: Uint8Array[];
            try {
                parts = await options.open(userId, name, stored);
            } catch (error) {
                throw stashLost(error) ? new StashGone((error as Error).message) : error;
            }
            // The bytes stay in memory, never a Blob, which the browser could page to disk.
            const size = parts.reduce((total, part) => total + part.byteLength, 0);
            if (size !== file.size) throw new StashGone('The stashed bytes are not the file.');
            const opened: MemoryFile = {
                kind: 'memory',
                name: file.name,
                size,
                type: file.type,
                lastModified: file.lastModified,
                parts,
            };
            return opened;
        },
        async remove(name) {
            await (await existing())?.removeEntry(name).catch(() => {});
        },
        async sweep(keep) {
            await stash.settle();
            const dir = await existing();
            if (!dir) return;
            const names: string[] = [];
            for await (const name of dir.keys()) if (!keep.has(name)) names.push(name);
            for (const name of names) await dir.removeEntry(name).catch(() => {});
        },
        forget: () => exclusive(wipe),
        async settle() {
            await exclusive(async () => {
                const written = await writtenUnder();
                if (written !== null && options.lockRevision() > written) await wipe();
            });
        },
        async dropPlaintext() {
            plaintextLeft = true;
            try {
                await removePlaintext(await options.root());
            } catch {
                // Left for the next use of the private file system that gets through (see root()).
            }
        },
    };
    return stash;
}

export function stashAvailable() {
    return (
        typeof navigator !== 'undefined' &&
        typeof navigator.storage?.getDirectory === 'function' &&
        typeof FileSystemFileHandle !== 'undefined' &&
        'createWritable' in FileSystemFileHandle.prototype
    );
}

/* The written marker for this browser, in localStorage; unreadable counts as written. */
const WRITTEN_KEY = 'hushos-stash-written';
const writtenMarker = {
    set: () => localStorage.setItem(WRITTEN_KEY, '1'),
    clear: () => {
        try {
            localStorage.removeItem(WRITTEN_KEY);
        } catch {
            /* Kept, so a later wipe that can't reach the files still says so. */
        }
    },
    get: () => {
        try {
            return localStorage.getItem(WRITTEN_KEY) !== null;
        } catch {
            return true;
        }
    },
};

export const uploadStash = createSealedStash({
    written: writtenMarker,
    // Across tabs where the browser has Web Locks; without them, the factory's own queue, which
    // still keeps this tab's commits and wipes apart (never nothing at all).
    ...(typeof navigator !== 'undefined' && navigator.locks?.request
        ? {
              exclusive: <T>(work: () => Promise<T>) =>
                  navigator.locks.request('hushos-stash', work) as Promise<T>,
          }
        : {}),
    root: () => navigator.storage.getDirectory(),
    account: () => authClient.store.getState().unlockedUserId,
    lockRevision: () => authClient.store.getState().lockRevision,
    seal: async (userId, name, bytes) =>
        (await authClient.rpc('driveStashSeal', { userId, name, bytes })).parts,
    open: async (userId, name, stored) =>
        (await authClient.rpc('driveStashOpen', { userId, name, stored })).parts,
});

// Wherever the stash is used (Drive, or a link page saving a copy), an explicit lock in this
// tab or another deletes it as soon as the store hears of it.
if (stashAvailable())
    authClient.store.subscribe((state, previous) => {
        if (state.lockRevision !== previous.lockRevision) void uploadStash.settle().catch(() => {});
    });

/* Writes the bytes and returns the stash's name, or null when this browser cannot keep them. */
export async function stashBytes(bytes: Uint8Array, guard?: StashGuard): Promise<string | null> {
    if (!stashAvailable()) return null;
    return uploadStash.put(bytes, guard);
}

/* Deletes one stash: a copy refused after its bytes were stashed. */
export async function forgetStashed(name: string) {
    if (stashAvailable()) await uploadStash.remove(name);
}

/* At sign-out: every stash goes. Rejects when it could not, so the wipe is reported and retried. */
export async function forgetStash() {
    if (stashAvailable()) await uploadStash.forget();
}
