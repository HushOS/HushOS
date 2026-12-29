import { type Draft, type DraftPlace, draftsToDrop, DRAFT_MAX_AGE_MS } from '@hushos/crypto/drafts';
import type { SignedOutOf } from '@/lib/account/account-database';
import { authClient } from '@/lib/auth/auth-client';
import {
    createDraftEnds,
    draftEnds,
    DRAFTS_DATABASE,
    endKey,
    type DraftOwner,
} from '@/lib/editor/draft-ends';

/*
 * Drafts (docs/editing-design.md 3, "Draft"; Editing 1c): the text editor's unsaved text, sealed
 * by the crypto worker under a key derived from the account root for this account and file
 * (@hushos/crypto/drafts), kept in this browser's IndexedDB and nowhere else. A locked browser
 * holds only ciphertext: the worker has no root to seal or open with, so nothing is written or
 * read while locked, and an unlock brings the drafts back. Signing out, and the account's local
 * wipe, delete the whole database (lib/account/device-data.ts).
 *
 * One record per account and file, found by the worker's slot (a name only the unlocked account
 * works out), last writer wins. Beside each record, a small metadata row: the account, when it
 * was written, its size, a tag of its workspace (again only the unlocked account's to work out, for
 * a family's end, which deletes its drafts and keeps others from coming back: draft-ends.ts), and
 * which editor session wrote it with which revision. The caps read only those (never a sealed
 * record), and a session removes only a draft it owns: one it wrote (the same session and
 * revision still stored) or one the person restored or discarded. So an
 * untouched tab, or an editor closed while it loaded, never deletes another's draft. Bounds:
 * 8 MiB of text per draft, 50 drafts per account (the oldest go), and 30 days, after which a
 * draft is never offered (and is deleted when its slot is next read or the caps run).
 *
 * Part of the editor's fixed set (editorAssets): nothing here is in the post-unlock preload.
 */

export type { DraftOwner } from '@/lib/editor/draft-ends';

/* The worker's side (driveDraftSlot, driveDraftSeal, driveDraftOpen), so tests can stand in. */
export type DraftSealer = {
    slot(place: DraftPlace): Promise<string>;
    seal(
        place: DraftPlace,
        draft: Draft,
    ): Promise<{ slot: string; record: string; workspace: string }>;
    /* What the drafts of a workspace are filed under. */
    workspace: (userId: string, workspaceId: string) => Promise<string>;
    /* Null for a record that does not open here (another root, changed, damaged). */
    open(place: DraftPlace, record: string): Promise<Draft | null>;
};

/* A draft read back: what it holds, and who wrote it. */
export type StoredDraft = { draft: Draft; owner: DraftOwner };

export type DraftStore = {
    /*
     * Seals and keeps the draft as `owner`'s, keeping the caps; false when it could not be kept.
     * `current`, asked once the text is sealed: false (locked or signed out meanwhile) and nothing
     * reaches the database.
     */
    write(
        place: DraftPlace,
        draft: Draft,
        owner: DraftOwner,
        current?: () => boolean,
    ): Promise<boolean>;
    /*
     * The file's draft, or null for none (or one that doesn't open or is past its age, which is
     * deleted: nothing could ever show it). Rejects when the store couldn't be read, or its family's
     * end is in doubt (draft-ends.ts): that is no answer, never "none".
     */
    read(place: DraftPlace): Promise<StoredDraft | null>;
    /* Removes the file's draft only while `owner` still wrote what is stored; true when it went (or was none). */
    remove(place: DraftPlace, owner: DraftOwner): Promise<boolean>;
};

const rowKey = (userId: string, slot: string) => `${userId.toLowerCase()}:${slot}`;
const same = (a: DraftOwner, b: DraftOwner) => a.session === b.session && a.revision === b.revision;

/* One editor's store, made as it opens: a family's end since then keeps what it still holds out (draft-ends.ts). */
export function createDraftStore(
    sealer: DraftSealer,
    name = DRAFTS_DATABASE,
    now: () => number = Date.now,
    session?: SignedOutOf,
    ends = createDraftEnds(sealer.workspace, name, session),
): DraftStore {
    const { open } = ends;
    const held = ends.opened();
    /* Where no check holds a number: the one stored as this editor first asked. */
    const found = new Map<string, number>();
    /* Whether `stored`, read in the transaction at work, is still the number this editor opened under. */
    const stands = (place: DraftPlace, stored: number) => {
        const at = `${place.userId}:${place.workspaceId}`.toLowerCase();
        const number = held(place.userId, place.workspaceId);
        if (number !== undefined) return number === stored;
        if (!found.has(at)) found.set(at, stored);
        return found.get(at) === stored;
    };
    return {
        async write(place, draft, owner, current = () => true) {
            try {
                if (held(place.userId, place.workspaceId) === null) return false;
                const write = open.writing();
                // Asked for before anything is awaited: a lock clears the key right after.
                const { slot, record, workspace } = await sealer.seal(place, draft);
                const key = rowKey(place.userId, slot);
                return await write(async (db) => {
                    // A lock or a sign-out while it was sealed: its database may be on its way out.
                    if (!current()) return false;
                    const transaction = db.transaction(['drafts', 'meta', 'ends'], 'readwrite');
                    const ended = await transaction
                        .objectStore('ends')
                        .get(endKey(place.userId, workspace));
                    if (!stands(place, ended?.ends ?? 0)) return false;
                    const metas = transaction.objectStore('meta');
                    const records = transaction.objectStore('drafts');
                    const rows = await metas.index('userId').getAll(place.userId.toLowerCase());
                    const drop = draftsToDrop(
                        rows.map((row) => ({ slot: row.key, savedAt: row.savedAt })),
                        now(),
                        key,
                    );
                    // Every request awaited with the transaction: a refused one (quota) fails here, once.
                    await Promise.all([
                        ...drop.flatMap((gone) => [metas.delete(gone), records.delete(gone)]),
                        records.put({ key, record }),
                        metas.put({
                            key,
                            userId: place.userId.toLowerCase(),
                            savedAt: draft.frame.savedAt,
                            size: record.length,
                            workspace,
                            ...owner,
                        }),
                        transaction.done,
                    ]);
                    return true;
                });
            } catch {
                // Quota, a store that won't open, text past the limit: editing goes on regardless.
                return false;
            }
        },
        async read(place) {
            const slot = await sealer.slot(place);
            const key = rowKey(place.userId, slot);
            const end = endKey(
                place.userId,
                await sealer.workspace(place.userId, place.workspaceId),
            );
            const db = await open();
            const transaction = db.transaction(['drafts', 'meta', 'ends']);
            const [row, meta, ended] = await Promise.all([
                transaction.objectStore('drafts').get(key),
                transaction.objectStore('meta').get(key),
                transaction.objectStore('ends').get(end),
            ]);
            if (!stands(place, ended?.ends ?? 0))
                throw new Error('This family ended here since the file was opened, or may have.');
            if (!row || !meta) return null;
            const owner = { session: meta.session, revision: meta.revision };
            // From before drafts were tagged, so the end that came since couldn't find it.
            if (!meta.workspace && ended) {
                await this.remove(place, owner);
                return null;
            }
            const draft = await sealer.open(place, row.record);
            // Never offered: one that doesn't open here (a rotated root, a changed record) or one past
            // its age. Gone for good, since nothing can ever show it, but only while it is still the
            // revision read: another tab may have written a fresh one meanwhile.
            if (!draft || now() - draft.frame.savedAt > DRAFT_MAX_AGE_MS) {
                await this.remove(place, owner);
                return null;
            }
            return { draft, owner };
        },
        async remove(place, owner) {
            const slot = await sealer.slot(place);
            const key = rowKey(place.userId, slot);
            const db = await open();
            const transaction = db.transaction(['drafts', 'meta'], 'readwrite');
            const meta = await transaction.objectStore('meta').get(key);
            // Another session wrote since (another tab): its draft is not this one's to remove.
            if (meta && !same(meta, owner)) {
                await transaction.done;
                return false;
            }
            await Promise.all([
                transaction.objectStore('drafts').delete(key),
                transaction.objectStore('meta').delete(key),
                transaction.done,
            ]);
            return true;
        },
    };
}

/* This browser's drafts, sealed by the crypto worker, for an editor that opens now. */
export function drafts() {
    const sealer: DraftSealer = {
        slot: async (place) => (await authClient.rpc('driveDraftSlot', place)).slot,
        // Asked for as it is called (a lock's hook calls it with the key still there), and allowed to
        // finish past that lock (drainOnLock).
        seal: (place, draft) =>
            authClient.rpc('driveDraftSeal', { ...place, draft }, { drainOnLock: true }),
        open: async (place, record) =>
            (await authClient.rpc('driveDraftOpen', { ...place, record })).draft,
        workspace: async (userId, workspaceId) =>
            (await authClient.rpc('driveDraftWorkspaceTag', { userId, workspaceId })).tag,
    };
    return createDraftStore(sealer, DRAFTS_DATABASE, Date.now, undefined, draftEnds());
}

/*
 * What the editor holds now, for the writer: null when nothing may be written (no editable text,
 * a read-only or ended session, the restore offer unanswered or the lookup still out, Open theirs
 * under way, no version to start from, or another account session than the editor's).
 * `atBaseline`: the text is what was last opened or saved, so the draft goes instead, if this
 * session owns it.
 */
export type DraftSnapshot = {
    place: DraftPlace;
    atBaseline: boolean;
    draft: () => Draft | null;
};

export type DraftWriter = {
    /* The text changed: a write follows within `delay`, at most one per `delay` while typing. */
    changed(): void;
    /* Writes (or removes an owned draft) now, for hiding, a lock and closing; resolves once done. */
    flush(): Promise<void>;
    /*
     * The text sealed at once, the seal asked for before this returns: called by the lock itself
     * (authClient.beforeLock), while the key is still there. What lands after the lock is ciphertext.
     */
    seize(): Promise<void>;
    /* Removes the draft of `place` now, if this session owns it, after anything queued. */
    remove(place: DraftPlace): Promise<void>;
    /* The person restored (or will discard) this stored draft: this session owns it from here. */
    adopt(place: DraftPlace, owner: DraftOwner): void;
    /* Stops the timer: nothing more is scheduled; what was already asked for still lands. */
    stop(): void;
};

const placeKey = (place: DraftPlace) =>
    `${place.userId.toLowerCase()}/${place.workspaceId.toLowerCase()}/${place.nodeId.toLowerCase()}`;

/*
 * The draft writer's rules. A change schedules a write `delay` later; changes meanwhile ride on it,
 * so typing writes at most once per `delay` and the last change is written within `delay`. A write
 * never happens while locked (`locked`), never without a snapshot, and never for a text at its
 * baseline, which removes the draft instead, and only one this session owns (wrote, or adopted
 * from a restore): an untouched session never deletes. Writes and removals run one at a time, in
 * order, so a removal after a save is never overtaken by a write from before it. `onKept` hears
 * whether the last write was kept.
 */
export function createDraftWriter(options: {
    delay?: number;
    snapshot: () => DraftSnapshot | null;
    /* No key to seal with (locked, signed out, another session): nothing new is started. */
    locked: () => boolean;
    /*
     * Signed out (its database on its way out): nothing more reaches the store. A lock is not
     * this: a draft sealed before it still lands, as ciphertext. Defaults to `locked`.
     */
    ended?: () => boolean;
    store: Pick<DraftStore, 'write' | 'remove'>;
    now?: () => number;
    onKept?: (kept: boolean) => void;
    session?: string;
}): DraftWriter {
    const delay = options.delay ?? DRAFT_WRITE_DELAY_MS;
    const now = options.now ?? Date.now;
    const session = options.session ?? crypto.randomUUID();
    let revision = 0;
    /* What this session may remove, by file: what it wrote last, or adopted. */
    const owned = new Map<string, DraftOwner>();
    let timer: ReturnType<typeof setTimeout> | null = null;
    let stopped = false;
    let chain: Promise<void> = Promise.resolve();
    const queue = (work: () => Promise<void>) => {
        const next = chain.then(work, work).catch(() => {});
        chain = next;
        return next;
    };
    const removeOwned = (place: DraftPlace) =>
        queue(async () => {
            const owner = owned.get(placeKey(place));
            if (!owner) return;
            await options.store
                .remove(place, owner)
                .then(() => owned.delete(placeKey(place)))
                .catch(() => {});
        });
    const ended = options.ended ?? options.locked;
    /* The write of `draft`: its seal asked for the moment this is called. */
    const write = async (place: DraftPlace, draft: Draft) => {
        const owner = { session, revision: ++revision };
        const kept = await options.store.write(
            place,
            { ...draft, frame: { ...draft.frame, savedAt: now() } },
            owner,
            () => !ended(),
        );
        if (kept) owned.set(placeKey(place), owner);
        options.onKept?.(kept);
    };
    /*
     * The text is read when the write is asked for, never later: a close writes what was on screen
     * as it closed. The store is reached in order, after anything asked before.
     */
    const run = (atOnce = false) => {
        if (stopped || options.locked()) return chain;
        const snapshot = options.snapshot();
        if (!snapshot) return chain;
        const { place } = snapshot;
        if (snapshot.atBaseline) return removeOwned(place);
        const draft = snapshot.draft();
        // Half of a character just typed: nothing is written this time; the last draft stays.
        if (!draft) return chain;
        // Sealed from here, before the caller goes on (a lock clears the key right after); anything
        // asked for later waits for it.
        if (atOnce) {
            const writing = write(place, draft);
            return queue(() => writing);
        }
        return queue(async () => {
            // Locked since it was asked for: nothing is sealed.
            if (options.locked()) return;
            await write(place, draft);
        });
    };
    const cancel = () => {
        if (timer !== null) clearTimeout(timer);
        timer = null;
    };
    return {
        changed() {
            if (stopped || timer !== null) return;
            timer = setTimeout(() => {
                timer = null;
                void run();
            }, delay);
        },
        flush() {
            cancel();
            return run();
        },
        seize() {
            cancel();
            return run(true);
        },
        remove(place) {
            cancel();
            return removeOwned(place);
        },
        adopt(place, owner) {
            owned.set(placeKey(place), owner);
        },
        stop() {
            stopped = true;
            cancel();
        },
    };
}

/* Past this the editor shows the text without waiting for the lookup, which goes on: no draft is written until it answers. */
export const DRAFT_READ_MS = 2_000;

/*
 * A file's draft as the store answered (`stored`, null for none), or still being read past `ms`
 * (`later`), or not read at all (`failed`). Neither of the last two is "none": a draft not yet
 * read is never written over or removed.
 */
export type DraftLookup =
    | { status: 'answered'; stored: StoredDraft | null }
    | { status: 'waiting'; later: Promise<StoredDraft | null> }
    | { status: 'failed' };

export async function lookUpDraft(
    store: Pick<DraftStore, 'read'>,
    place: DraftPlace,
    ms = DRAFT_READ_MS,
): Promise<DraftLookup> {
    const reading = store.read(place);
    // Read on past `ms`: its failure is the waiting caller's, never an unhandled rejection.
    reading.catch(() => {});
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        return await Promise.race([
            reading.then(
                (stored): DraftLookup => ({ status: 'answered', stored }),
                (): DraftLookup => ({ status: 'failed' }),
            ),
            new Promise<DraftLookup>((resolve) => {
                timer = setTimeout(() => resolve({ status: 'waiting', later: reading }), ms);
            }),
        ]);
    } finally {
        clearTimeout(timer);
    }
}

/*
 * Waits until no save or copy is on its way (`inFlight`, the editor's), one started while waiting
 * included: a late lookup is weighed only against the file and version a settled editor holds.
 */
export async function savesSettled(inFlight: () => Promise<unknown> | null) {
    for (let running = inFlight(); running; running = inFlight()) await running.catch(() => {});
}

/* Where a late answer finds its editor: `reopened` by Open theirs, `elsewhere` once a copy took the text to another file. */
export type LateEditor = 'gone' | 'elsewhere' | 'reopened' | 'open';
/*
 * What a lookup that outlasted its wait comes to, once the first text is on screen (`shown`): an answer
 * that comes before it has nothing to be weighed against yet. Until then nothing is written over the
 * file's draft, so there is one way out for each end, and none without: the draft offered (`offer`),
 * nothing left unread and writes going on (`resume`), or the draft left where it is and what is typed
 * said not to be kept (`said`). That is said too of an answer still out `LATE_SAID_AFTER_MS` after the
 * text came, and taken back once it is in. An editor that is gone has no end to take.
 */
export const LATE_SAID_AFTER_MS = 10_000;
export async function answerLate<Offer>(
    later: Promise<StoredDraft | null>,
    at: {
        shown: Promise<void>;
        /* A save or a copy on its way: what it changes is what the answer is weighed against. */
        settled: () => Promise<void>;
        editor: () => LateEditor;
        /* Against the text and version open now; null when there is nothing to offer. */
        weigh: (stored: StoredDraft | null) => Offer | null;
        offer: (offer: Offer) => void;
        resume: () => void;
        said: (notKept: boolean) => void;
    },
) {
    let waits = true;
    let told = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const say = (notKept: boolean) => {
        if (told === notKept) return;
        told = notKept;
        at.said(notKept);
    };
    void at.shown.then(() => {
        if (!waits) return;
        timer = setTimeout(() => {
            const editor = at.editor();
            if (editor === 'open' || editor === 'reopened') say(true);
        }, LATE_SAID_AFTER_MS);
    });
    const resume = () => {
        say(false);
        at.resume();
    };
    try {
        const stored = await later;
        await at.shown;
        await at.settled();
        const editor = at.editor();
        if (editor === 'gone') return;
        if (editor === 'elsewhere') return resume();
        // Left for the next time the file is opened: the person has just let this session's text go.
        if (editor === 'reopened') return stored ? say(true) : resume();
        const offer = at.weigh(stored);
        if (!offer) return resume();
        say(false);
        at.offer(offer);
    } catch {
        const editor = at.editor();
        if (editor === 'elsewhere') resume();
        else if (editor !== 'gone') say(true);
    } finally {
        waits = false;
        clearTimeout(timer);
    }
}

/*
 * Why what is typed may not be kept on this device, said in one line while either holds: a file's draft
 * is unread, so nothing is written over it (`unread`, that file), or the last write failed (`failed`).
 * Neither's end says anything of the other, so each goes by its own; an unread draft also stops
 * mattering once the text is written to another file (`writingTo`, after a copy).
 */
export type NotKept = { unread: string | null; failed: boolean };
export function notKept(
    was: NotKept,
    news: { unread: string | null } | { failed: boolean } | { writingTo: string },
): NotKept {
    if ('writingTo' in news) return was.unread === news.writingTo ? was : { ...was, unread: null };
    return { ...was, ...news };
}

/* About two seconds after a change, and no more often while typing. */
export const DRAFT_WRITE_DELAY_MS = 2_000;

/*
 * "Restore your unsaved changes from 2:14 PM": in the person's locale, with the date when it isn't
 * today.
 */
export function draftWhen(savedAt: number, now = Date.now(), locale?: string) {
    const at = new Date(savedAt);
    const today = new Date(now);
    const sameDay =
        at.getFullYear() === today.getFullYear() &&
        at.getMonth() === today.getMonth() &&
        at.getDate() === today.getDate();
    const time = new Intl.DateTimeFormat(locale, { hour: 'numeric', minute: '2-digit' }).format(at);
    if (sameDay) return time;
    const date = new Intl.DateTimeFormat(locale, {
        month: 'short',
        day: 'numeric',
        ...(at.getFullYear() === today.getFullYear() ? {} : { year: 'numeric' }),
    }).format(at);
    return `${date}, ${time}`;
}
