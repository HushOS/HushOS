import {
    CHUNK_TAG_BYTES,
    THUMBNAIL_MAX_BYTES,
    chunkCount,
    paddedLength,
} from '@hushos/crypto/drive';
import {
    CREATED_METADATA_VERSION,
    madeWith,
    nothingMade,
    type Made,
    type MadeItem,
} from '@hushos/crypto/made';
import type { SignatureForm } from '@hushos/crypto/signatures';
import { DriveApiError, heldCode, type NodeView, type TrashBatchItem } from './api';
import type { DriveNode } from './client';
import type { RunJournal, RunRow, UploadSignatures } from './journal';
import {
    DESTINATION_CHANGED,
    type MemoryFile,
    type TransferManager,
    type TransferManagerOptions,
    type UploadItem,
} from './transfers';
import { abandonRuns, liveRuns, lockGeneration, lockRuns, resultsWaiting } from './save-runs-live';
import { sentThrough, sourcesSignatureForms, type ResultSource } from './trust';
import { KEY_CHANGE_PENDING } from '@hushos/crypto/protocol';
import { isUnsent } from './write-gate';
import { UploadFeed } from './upload-feed';

/*
 * The save path (docs/file-tools-design.md, section 2, "The save path: two
 * modes, one queue"): how File tools and editing write what they produce.
 * Two modes over the one upload queue: a new version of the same file, which
 * a version race ends `stale` (never a conflict copy), and a new file under
 * the next free name in its folder, which never replaces anything.
 *
 * A run groups one tool's or one save's results. Before anything is made it
 * asks the destination once whether it may be written (a family folder that
 * is read-only or whose keys changed refuses; one waiting for a key change
 * queues) and whether the results fit (their padded ciphertext against the
 * workspace's free space, where that is the person's to know). Results upload
 * from memory and are never journaled, so they never resume; the run keeps
 * one row of ids (RunRow) so that a cancel, a refusal, a 402, a failure, a
 * lock or a closed tab leaves no new file behind: open uploads aborted, what
 * was published deleted forever, or moved to the Trash where the person may
 * not delete forever. A new version that already landed is kept (never rolled
 * back), and the run says so rather than "nothing was saved".
 *
 * Each result is signed by its own sources (sourcesSignatureForms: the weakest
 * of them), or as the person's own writing when the caller says so with
 * OWN_WRITING. A tool never picks a signature.
 */

/*
 * One result's room, an upper bound on what begin reserves for it: the Padmé
 * bucket of its bytes, with a full 64 KiB thumbnail trailer and its tag when
 * it may carry a thumbnail, plus a 16-byte tag per chunk of that bucket. Never
 * less than ciphertextSize (@hushos/crypto/drive) for any thumbnail up to the
 * allowance (none, without one), at most a chunk tag more than the largest.
 */
export function resultEstimate(plaintextSize: number, thumbnail = true) {
    const trailer = thumbnail ? THUMBNAIL_MAX_BYTES + CHUNK_TAG_BYTES : 0;
    const padded = paddedLength(plaintextSize + trailer);
    return padded + CHUNK_TAG_BYTES * chunkCount(padded);
}

/*
 * A result's bytes when they are known before producing it, or the sources'
 * it is made from (conversion, compress). `thumbnail` false: it carries none
 * (a zip, a text file), so no thumbnail allowance is set aside for it.
 */
export type PlannedResult = ({ size: number } | { sourcesSize: number }) & { thumbnail?: boolean };

/* A result whose size is not known until made is taken as its sources' total plus 1%, rounded up. */
export function unknownResultSize(sourcesSize: number) {
    return sourcesSize + Math.ceil(sourcesSize / 100);
}

/* What a run's results may take: each result's estimate, added up. */
export function runEstimate(results: readonly PlannedResult[]) {
    let total = 0;
    for (const result of results)
        total += resultEstimate(
            'size' in result ? result.size : unknownResultSize(result.sourcesSize),
            result.thumbnail !== false,
        );
    return total;
}

/* What a result is signed with when it is the person's own writing, not made from anything they hold. */
export const OWN_WRITING = 'own-writing' as const;
export type ResultSources = typeof OWN_WRITING | readonly ResultSource[];

/* The statements a result is signed with: its sources' weakest, or ordinary for the person's own writing. */
export function resultSignatures(sources: ResultSources): UploadSignatures {
    if (sources === OWN_WRITING) return { metadata: 'ordinary', version: 'ordinary' };
    return sourcesSignatureForms(sources);
}

/* Why a run did not start: nothing was made. */
/* A reply naming another item than the one written: no answer to file (Android's checkWritten). */
export const OTHER_ITEM = 'HushOS answered with a different item. Refresh to see what was saved.';

/* A result asked into a folder of another workspace than the run's: refused, nothing made. */
export const OUTSIDE_RUN = 'Save this one on its own.';

export class SaveRefused extends Error {
    constructor(
        readonly reason: 'read-only' | 'no-room',
        message: string,
        /* For a workspace that is the person's own (or their family's): what the run needs and what is free. */
        readonly room: { needed: number; free: number } | null = null,
    ) {
        super(message);
        this.name = 'SaveRefused';
    }
}

/*
 * What a clean-up did with what the run made: deleted forever, moved to the
 * Trash (an editor in someone else's folder may not delete forever), nothing
 * was published to remove, or `no-access`: the folder is no longer this
 * person's to clean up (the share ended, the family was left), so there is
 * nothing more they can do and the row goes. `left` when the clean-up could
 * not finish (no network, an item refused): the run's row stays for the next
 * open. `kept-in-trash`: something it made isn't, or may not be, only what it
 * made any more (a file someone added to its folder, a newer version, a new
 * name, a share), so it stays in the Trash, to be put back from there, and is
 * never deleted forever; the row goes. `put-back`: someone took some of it out
 * of the Trash again, so that is left where they put it; the row goes.
 */
export type Cleanup =
    | 'deleted'
    | 'trashed'
    | 'kept-in-trash'
    | 'put-back'
    | 'nothing'
    | 'left'
    | 'no-access';

export type StopReason = 'cancelled' | 'no-room' | 'failed' | 'locked' | 'signed-out';

/*
 * Why a run stopped after it started, what its clean-up did, how many new
 * versions had already landed and were kept (a run never rolls a version back),
 * and how many may have: their abort had no answer (offline, or the server
 * still finishing them), so they may land yet.
 */
export class RunStopped extends Error {
    constructor(
        readonly reason: StopReason,
        message: string,
        readonly cleanup: Cleanup,
        readonly keptVersions = 0,
        readonly uncertainVersions = 0,
    ) {
        super(message);
        this.name = 'RunStopped';
    }
}

export const NO_ROOM = 'There isn’t enough room for this. Nothing was saved.';
export const NO_ROOM_SHARED = 'There isn’t enough room in this shared folder. Nothing was saved.';
export const RUN_CANCELLED = 'Cancelled. Nothing was saved.';
export const RUN_FAILED = 'This couldn’t be saved, so nothing was kept.';
/* What a run says when this device would not keep its record (the browser's storage full): it stops. */
export const UNRECORDED = 'This device couldn’t keep a record of this save.';
/* finish() refused: a result, a folder or a version is still on its way (`waiting()`). */
export class RunBusy extends Error {
    constructor() {
        super('This save run still has results on their way.');
        this.name = 'RunBusy';
    }
}

/* A cancel after the run finished: what it made was saved, and stays. */
export const ALREADY_SAVED = 'This was already saved, so it was kept.';

/*
 * A finished run (or kept results) whose record this device would not update:
 * it is not retired, and asking again may (finish or Keep once more).
 */
export class RecordNotUpdated extends Error {
    constructor() {
        super('Saved, but this device’s record didn’t update. Try again.');
        this.name = 'RecordNotUpdated';
    }
}

const OPENINGS: Record<Exclude<StopReason, 'failed'>, string> = {
    cancelled: 'Cancelled.',
    'no-room': 'There isn’t enough room for this.',
    locked: 'This device locked before this was saved.',
    'signed-out': 'You signed out before this was saved.',
};

/*
 * What a stopped run says, from what its clean-up found: never "nothing was
 * saved" once a new version landed, while one may still land, or while new
 * files or folders it made may still be there (`remains`: `left` when the
 * row stays for the next open, `no-access` when the space is no longer the
 * person's to clean up, `in-trash` when it was left in the Trash).
 */
export function stoppedWords(
    reason: StopReason,
    options: {
        shared?: boolean;
        failure?: string | null;
        keptVersions?: number;
        uncertainVersions?: number;
        remains?: 'left' | 'no-access' | 'stays' | 'held' | 'in-trash' | 'put-back' | null;
    } = {},
) {
    const kept = options.keptVersions ?? 0;
    const uncertain = options.uncertainVersions ?? 0;
    const remains =
        options.remains === 'left'
            ? ' Some of it may still be there. HushOS will ask again.'
            : options.remains === 'no-access'
              ? ' Some of it may still be there, and you can’t change that folder any more.'
              : options.remains === 'stays'
                ? ' Some of what was made may still be there.'
                : options.remains === 'held'
                  ? ' Changes are paused in this family, so what was made is still there.'
                  : options.remains === 'in-trash'
                    ? ' It may have changed, so it’s in the Trash, not deleted.'
                    : options.remains === 'put-back'
                      ? ' Some of it was put back from the Trash.'
                      : '';
    const opening =
        reason === 'failed'
            ? sentence(options.failure ?? 'This couldn’t be saved.')
            : reason === 'no-room' && options.shared
              ? 'There isn’t enough room in this shared folder.'
              : OPENINGS[reason];
    if (!kept && !uncertain && !remains)
        return reason === 'failed' && !options.failure
            ? RUN_FAILED
            : `${opening} Nothing was saved.`;
    const versions = !kept
        ? ''
        : kept === 1
          ? ' The new version saved before that was kept.'
          : ` The ${kept} new versions saved before that were kept.`;
    const maybe = !uncertain
        ? ''
        : uncertain === 1
          ? ` ${kept ? 'Another' : 'A'} new version may have been saved.`
          : ` ${uncertain} ${kept ? 'other ' : ''}new versions may have been saved.`;
    return `${opening}${versions}${maybe}${remains || ' Nothing else was saved.'}`;
}

/* A reason as a sentence: trimmed, and ended with a full stop when it has none. */
function sentence(text: string) {
    const trimmed = text.trim();
    return /[.!?…]$/.test(trimmed) ? trimmed : `${trimmed}.`;
}

type TransferEvent = Parameters<NonNullable<TransferManagerOptions['onEvent']>>[0];

/*
 * Whose space a destination is: the person's own Drive or their family's, with
 * its free bytes as the server checks them (null when not known now), or
 * someone else's share, whose owner's free space is never revealed: there the
 * server's 402 is the only check, and the run ends "no room" and cleans up.
 */
export type Room = { kind: 'own' | 'family'; free: number | null } | { kind: 'shared' };

/*
 * Whose space a workspace is, and its free bytes as the server checks an
 * upload begin there (packages/db/src/pool.ts). On the account's own
 * allowance, `availableBytes`. In a family's pool, the person's own files
 * take `own.freeBytes`, which the server computes as it checks a begin (the
 * shown figures count their own part in whole GiB; an older server without
 * it leaves the shown figure, which never says more is free than there is).
 * A family folder of that pool: `availableBytes`, whole GiB on both sides.
 * Someone else's share: never known.
 */
export function roomOf(
    storage: {
        workspaceId: string;
        availableBytes: string;
        pool: { groupId: string } | null;
        own?: { freeBytes?: string } | null;
    } | null,
    workspaceId: string,
    family: string | null,
): Room {
    const own = storage !== null && workspaceId === storage.workspaceId;
    if (!own && family === null) return { kind: 'shared' };
    if (!storage) return { kind: own ? 'own' : 'family', free: null };
    const available = Number(storage.availableBytes);
    if (own)
        return {
            kind: 'own',
            free:
                storage.pool && storage.own?.freeBytes ? Number(storage.own.freeBytes) : available,
        };
    // A family folder of a family whose pool these figures are not: not known here.
    return { kind: 'family', free: storage.pool?.groupId === family ? available : null };
}

/* The server's answer to aborting an upload; `unknown` when there was none (offline, a 5xx). */
export type AbortFate = 'aborted' | 'gone' | 'finished' | 'denied' | 'held' | 'unknown';
/*
 * An abort whose upload's reservation may still be held: no answer (`unknown`), or a family
 * manager's pause (`held`: refused, nothing ended). Its id stays in the row, asked again later.
 */
export function unsettledAbort(fate: AbortFate) {
    return fate === 'unknown' || fate === 'held';
}
/*
 * The server's answer for one item of a batch: `done` (in the Trash, or deleted
 * forever), `gone` (not found: nothing to remove), `refused` (anything else, a
 * purge left `busy` after its retries included), `denied` (the whole request
 * refused because the workspace is no longer this person's: 403 or 404), `changed` (not what the
 * run made any more, or not only theirs to delete: not deleted forever, in the Trash whole), `put-back` (no longer in the Trash:
 * someone took it out).
 */
export type ItemFate = 'done' | 'gone' | 'refused' | 'denied' | 'held' | 'changed' | 'put-back';

/*
 * What an abort's answer means for a clean-up (the server's abortUpload names a
 * finishing upload and a finished one in `data.upload`): an upload still
 * finishing is asked about again, every `pauseMs` up to `tries` times (about
 * ten seconds). One still finishing then is `unknown`, never finished: the
 * server publishes its node only once the object store has completed it, so
 * it may still land, and the row that names it stays for the next open.
 */
export async function askAbort(
    abort: () => Promise<unknown>,
    options: {
        /* Asked before every try: after a sign-out nothing more is sent (no answer, as offline). */
        stillOn: () => boolean;
        tries?: number;
        pauseMs?: number;
        pause?: (ms: number) => Promise<void>;
    },
): Promise<AbortFate> {
    const tries = options.tries ?? 5;
    const pause =
        options.pause ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    for (let asked = 1; ; asked++) {
        if (!options.stillOn()) return 'unknown';
        try {
            await abort();
            return 'aborted';
        } catch (error) {
            const fate = abortFateOf(error);
            if (fate !== 'finishing') return fate;
            if (asked >= tries) return 'unknown';
            await pause(options.pauseMs ?? 2_000);
        }
    }
}

/* One abort refusal as a fate; `finishing` while the server is still completing it. */
export function abortFateOf(error: unknown): AbortFate | 'finishing' {
    if (!(error instanceof DriveApiError)) return 'unknown';
    if (error.status === 404) return 'gone';
    if (heldNow(error)) return 'held';
    // A session the server no longer knows (401) says nothing of the upload: no answer, asked again.
    if (error.status === 401) return 'unknown';
    if (error.status === 403) return 'denied';
    if (error.status === 409) {
        const upload = (error.data as { upload?: string } | undefined)?.upload;
        if (upload === 'completing') return 'finishing';
        if (upload === 'completed') return 'finished';
    }
    return 'unknown';
}

/*
 * A creation the server refused with an answer (a 4xx carrying its reason): nothing was made.
 * Anything else (no answer, a timeout, a 5xx, an abort, a failure after it was made) may have
 * made it, and a clean-up that finds nothing yet must look again later. So may a 409 `conflict`
 * (its id already there): ids are minted here, so only this run's own earlier send made it, one
 * the browser sent again by itself after its connection dropped.
 */
/* A creation refused 409 `conflict`: its id (minted here) already there. */
export function ownIdTaken(error: unknown) {
    return error instanceof DriveApiError && error.status === 409 && error.code === 'conflict';
}

export function refusedOutright(error: unknown) {
    // Kept back by the write gate: it never left the browser.
    if (isUnsent(error)) return true;
    return (
        error instanceof DriveApiError &&
        error.status >= 400 &&
        error.status < 500 &&
        error.code !== 'unavailable' &&
        error.code !== 'conflict'
    );
}

/*
 * Ids to the Trash in requests of `size`, each sent only while `stillOn` (the session the clean-up
 * began in): after a sign-out the rest go unsent, left `refused` for a later clean-up.
 */
export async function trashInBatches(
    ids: string[],
    size: number,
    stillOn: () => boolean,
    send: (batch: string[]) => Promise<Map<string, ItemFate>>,
) {
    const fates = new Map<string, ItemFate>();
    for (let at = 0; at < ids.length; at += size) {
        const batch = ids.slice(at, at + size);
        if (!stillOn()) {
            for (const id of batch) fates.set(id, 'refused');
            continue;
        }
        for (const [id, fate] of await send(batch)) fates.set(id, fate);
    }
    return fates;
}

/* A request refused here, unsent, because the session it belonged to ended (a sign-out). */
export class SignedOutError extends Error {
    constructor() {
        super('Signed out: nothing more is sent for that session.');
        this.name = 'SignedOutError';
    }
}

/* `request`, sent only while `stillOn`: every call (each retry too) checks first. */
export function whileSignedIn<A extends unknown[], R>(
    stillOn: () => boolean,
    request: (...args: A) => Promise<R>,
) {
    return (...args: A) => (stillOn() ? request(...args) : Promise.reject(new SignedOutError()));
}

/* The whole request refused because the workspace is no longer this person's to write. */
export function deniedWhole(error: unknown) {
    return (
        error instanceof DriveApiError &&
        (error.status === 403 || error.status === 404) &&
        !heldNow(error)
    );
}

/* A family manager paused this person's changes for now: refused until the hold lifts, nothing ended. */
export function heldNow(error: unknown) {
    return (
        error instanceof DriveApiError &&
        error.status === 403 &&
        heldCode(error.code, error.message)
    );
}

/*
 * A trash batch's answers as fates: in the Trash (moved, with a folder that
 * went, or already there), gone (not found), anything else refused.
 */
export function trashFatesOf(results: readonly TrashBatchItem[]) {
    const fates = new Map<string, ItemFate>();
    for (const item of results)
        fates.set(
            item.id,
            item.status === 'trashed' || item.status === 'covered'
                ? 'done'
                : item.reason === 'trashed'
                  ? 'done'
                  : item.reason === 'not-found'
                    ? 'gone'
                    : 'refused',
        );
    return fates;
}

/* A folder found whose items can't be counted (in the Trash): there, holding an unknown number. */
export const UNCOUNTED = 'uncounted' as const;

export type SaveRunDeps = {
    transfers: Pick<TransferManager, 'enqueue' | 'cancel'>;
    /* Every upload event (the app's fan-out of the transfer manager's onEvent). */
    events: (listener: (event: TransferEvent) => void) => () => void;
    runs: RunJournal;
    refuseWrite: (target: DriveNode) => string | null;
    waitsForKeyChange: (target: DriveNode) => boolean;
    room: (workspaceId: string) => Promise<Room>;
    /* The names in a folder now. */
    namesIn: (folder: DriveNode) => Promise<Iterable<string>>;
    /* The next free name among `taken` ("name (2).ext"), matching whatever the case. */
    nextName: (name: string, taken: Set<string>) => string;
    /* A new folder, signed as `signAs`; waits out a family folder's key change, refuses otherwise. */
    /*
     * `minted` hears the folder's id before its creation is sent (the run records it first);
     * a throw from it sends nothing.
     */
    makeFolder: (
        parent: DriveNode,
        name: string,
        signAs: SignatureForm,
        minted: (id: string) => Promise<void>,
    ) => Promise<DriveNode>;
    /* `id` as listed in `parent` now (asked fresh), or null: a creation answered 409 for its own id. */
    findChild?: (parent: DriveNode, id: string) => Promise<DriveNode | null>;
    /*
     * `folder` as the server lists it now (its key epoch after a key change), asked fresh before a
     * refused creation is sent again: never the copy the run began with.
     */
    lookFolderAgain?: (folder: DriveNode) => Promise<DriveNode>;
    /*
     * How many items the folder `id` holds now, `uncounted` when it is there but its items can't
     * be listed (in the Trash), or null when it isn't there; throws when there was no answer. Only
     * looks: an answered "delete" waiting for a folder never deletes one found.
     */
    lookFolder?: (workspaceId: string, id: string) => Promise<number | typeof UNCOUNTED | null>;
    /* Never throws: what the server said, or `unknown`. */
    abortUpload: (workspaceId: string, uploadId: string) => Promise<AbortFate>;
    /*
     * To the Trash, then (where `mayPurge`) deleted forever: each item's fate.
     * Throws only when the request as a whole got no answer.
     */
    trash: (
        workspaceId: string,
        nodeIds: string[],
        /* Told of each item this very request moved, and when. */
        onTrashed: (id: string, at: string) => void,
        /* It may wait a moment for the feed: only what the server deletes as the run made it. */
        mayWait?: boolean,
    ) => Promise<Map<string, ItemFate>>;
    /*
     * `made`: what the run made of each and when it trashed it, which the server deletes only while
     * both are still so (`changed` otherwise, the item left in the Trash whole). Null when the person
     * asked for everything in them to go.
     */
    purge: (
        workspaceId: string,
        nodeIds: string[],
        made: Record<string, Made & { trashedAt: string }> | null,
    ) => Promise<Map<string, ItemFate>>;
    /*
     * Whether the person may delete forever in a workspace: the server lets
     * only a member (their own, their family's folders), never an editor
     * through a share, whose results go to the owner's Trash instead. Null when that isn't known
     * yet (a family's folders not registered at open): the row is kept, asked again later.
     */
    mayPurge: (workspaceId: string) => Promise<boolean | null>;
    /*
     * Holds the run's lock (a Web Lock named for the run, shared by every tab) for as long as it
     * runs, taken before its row is written: no tab takes a run that holds it for interrupted, and
     * none recovers from under it. A browser without Web Locks saves nothing (the web's NO_RECORD).
     */
    hold: (runId: string) => Promise<() => void> | (() => void);
    /*
     * Runs `work` holding that same lock if it is free, or answers null at once: a run still live
     * (a tab frozen with it held included), or another tab's Keep, Delete or quiet settling of it
     * under way. The only serialization of a run's recovery.
     */
    exclusive: <T>(runId: string, work: () => Promise<T>) => Promise<T | null>;
    /* Whether a run's lock is held now (by any tab): such a run is never offered or recovered. */
    isLive: (runId: string) => Promise<boolean>;
    /* The session generation the caller's work began in (the transfer manager's enqueue `from`). */
    from?: { generation: number };
    /*
     * Whether the run's session is still this browser's: after a sign-out nothing is sent or
     * written for it. Required: every request and journal write of a run or a recovery asks it.
     */
    current: () => boolean;
    /*
     * The account this session is (its unlocked user id), written into every row a run makes;
     * null when none is unlocked, and then nothing is started or recovered.
     */
    account: string | null;
    newId?: () => string;
    now?: () => number;
    /* How a run waits between tries (a folder creation refused for a key change); tests don't. */
    pause?: (ms: number) => Promise<void>;
};

/* A folder creation refused 409 rotating is asked again after a pause, for at most ten minutes. */
const FOLDER_ROTATION_PAUSE_MS = 5_000;
const FOLDER_ROTATION_GIVE_UP_MS = 10 * 60_000;
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
/*
 * How long a folder creation that got no answer may still be made: an hour. Its request is given up
 * on long before (the client's timeout), and the network's retransmissions of it end well within the
 * hour, so the server can no longer receive it after. Within it, a clean-up that doesn't find the
 * folder keeps the row; past it, a folder still not there was never made.
 */
export const CREATION_SETTLE_MS = 60 * 60_000;

export type RunPlan = {
    /* Where the run writes: folders new files go into, files new versions go onto; one workspace. */
    targets: DriveNode[];
    results: PlannedResult[];
    /* What the run is, for the next open's question when it is interrupted (RunRow's `tool`). */
    tool?: 'extract';
};

export type ProducedFile = {
    name: string;
    /* The bytes, or a feed they arrive through while it uploads (too large to hold: upload-feed.ts). */
    bytes: Uint8Array | Uint8Array[] | UploadFeed;
    mime: string | null;
    /* What it was made from (its signature is theirs, the weakest), or OWN_WRITING. */
    sources: ResultSources;
    thumbnail?: Uint8Array | null;
    modified?: number;
    /* The folder it goes into: the run's first target unless the run made one for it. */
    into?: DriveNode;
    /*
     * Hears the version the new file published, by the id it was minted with (null when the queue
     * couldn't say), and the name it was saved under (another than asked for where that one was
     * taken), before the file is answered: a reply row may already show a newer one.
     */
    onVersion?: (versionId: string | null, name: string) => void;
    /* Hears its upload's id in the transfer manager once it is queued, for a run's row to show and pause it. */
    onQueued?: (transferId: string) => void;
};

export type ProducedVersion = {
    file: DriveNode;
    /* The folder the file is in, as listed: the queue looks the file up there again before sealing. */
    folder: DriveNode;
    /* The version the work started from: a different one current at saving is `stale`. */
    startedFrom: string | null;
    /*
     * An editor's save: its editing session, and the session's own version it amends (null: a new
     * version). Absent for a tool's result (docs/editing-design.md section 3).
     */
    editSession?: { id: string; amends: string | null };
    bytes: Uint8Array | Uint8Array[];
    /* What it was made from (its signature is theirs, the weakest), or OWN_WRITING. */
    sources: ResultSources;
    mime?: string | null;
    thumbnail?: Uint8Array | null;
    modified?: number;
};

export type VersionSaved =
    /*
     * `versionId`: the version this save published (the upload's own id), or null when the queue
     * couldn't say; never read from a listing, which may already show someone else's newer one.
     */
    | { status: 'saved'; node: NodeView | null; versionId: string | null }
    /* Nothing was published: someone else's version is current (Save on top, Save as a copy, Open theirs). */
    | { status: 'stale'; currentVersionId: string | null };

export type SaveRun = {
    readonly id: string;
    /* A new folder for results under the next free name in `into` (the run's first target by default). */
    folder(name: string, options: { into?: DriveNode; sources: ResultSources }): Promise<DriveNode>;
    /* A new file under the next free name in its folder; never replaces anything. */
    file(result: ProducedFile): Promise<NodeView | null>;
    /* A new version of `file`, unless someone else saved since the work started (`stale`). */
    version(result: ProducedVersion): Promise<VersionSaved>;
    /* Every result is in: the run's row goes. Throws while any is still on its way, or once stopped. */
    finish(): Promise<void>;
    /* Stops the run and removes the new files and folders it made; how it stopped. */
    cancel(): Promise<RunStopped>;
    /*
     * A finished run whose record this device wouldn't retire (finish threw RecordNotUpdated):
     * let go of here (its lock and its listener), everything it saved kept; its row stays for the
     * next open to settle. Does nothing for a run not finished.
     */
    release(): void;
    /* Results queued and not yet in. */
    waiting(): number;
};

type LiveRun = SaveRun & { abandon(): void; lock(): Promise<RunStopped> };

/* The live runs' registry is its own module, so the app shell reaches it without the engine. */
export { abandonRuns, lockRuns, resultsWaiting };

/*
 * Buffers already handed to a run: a result's bytes move to the crypto worker
 * whole (transferred, never copied), so a part that is a view into a larger
 * buffer, or into one another result already took, is copied first. Two
 * results cut from one buffer would otherwise leave the second with nothing.
 */
const handedBuffers = new WeakSet<ArrayBufferLike>();
function ownedParts(bytes: Uint8Array | Uint8Array[], keepCallers = false) {
    const parts = Array.isArray(bytes) ? bytes : [bytes];
    return parts.map((part) => {
        const whole =
            !keepCallers &&
            part.buffer instanceof ArrayBuffer &&
            part.byteOffset === 0 &&
            part.byteLength === part.buffer.byteLength &&
            !handedBuffers.has(part.buffer);
        const owned = whole ? part : part.slice();
        handedBuffers.add(owned.buffer);
        return owned;
    });
}

/* What a save says after its result when endRun answers false: the next open may take it for an interrupted one. */
export const MAY_ASK_AGAIN = 'HushOS may ask about it again.';

/*
 * Ends a run whose results are in (an editor's save): its record goes, its lock and listener with
 * it. A record this device wouldn't retire is asked again, never the upload; past the tries the run
 * is let go of (release: lock and listener freed, what it saved kept, its row left for the next open)
 * and, if it never finished, cancelled. Never throws: what was saved stays saved. True when retired.
 */
export async function endRun(
    run: SaveRun,
    {
        tries = 3,
        pause = (ms: number) => sleep(ms),
    }: { tries?: number; pause?: (ms: number) => Promise<void> } = {},
) {
    for (let attempt = 1; attempt <= tries; attempt++) {
        try {
            await run.finish();
            return true;
        } catch {
            if (attempt < tries) await pause(250 * attempt);
        }
    }
    run.release();
    await run.cancel().catch(() => {});
    return false;
}

/*
 * Starts a run: the write gate and the room check, both before anything is
 * made, then the run's row (after its hold, so no other tab ever sees the
 * row without it). Throws SaveRefused when it may not start.
 */
export async function startRun(deps: SaveRunDeps, plan: RunPlan): Promise<SaveRun> {
    const [first] = plan.targets;
    if (!first) throw new Error('A save run needs somewhere to save.');
    const workspaceId = first.workspaceId;
    if (plan.targets.some((target) => target.workspaceId !== workspaceId))
        throw new Error('A save run writes into one workspace.');
    // Once for the run, not per result: a read-only family folder or one whose keys changed
    // refuses; one a key change has not reached yet takes the run, whose uploads wait in the queue.
    for (const target of plan.targets) {
        const refused = deps.refuseWrite(target);
        if (refused && !deps.waitsForKeyChange(target)) throw new SaveRefused('read-only', refused);
    }
    // A sign-out while it starts (abandonRuns cannot reach a run not yet live): it never
    // starts, writes nothing into the journal the sign-out cleared, and lets its hold go.
    const current = () => deps.current();
    const signedOut = () => new RunStopped('signed-out', stoppedWords('signed-out'), 'nothing');
    if (!current()) throw signedOut();
    const account = deps.account;
    if (!account) throw signedOut();
    // A lock while it starts (lockRuns cannot reach a run not yet live): it never starts either.
    const unlockedSince = lockGeneration();
    const lockedNow = () =>
        lockGeneration() !== unlockedSince
            ? new RunStopped('locked', stoppedWords('locked'), 'nothing')
            : null;
    const needed = runEstimate(plan.results);
    const room = await deps.room(workspaceId);
    if (!current()) throw signedOut();
    const lockedWhileRoom = lockedNow();
    if (lockedWhileRoom) throw lockedWhileRoom;
    if (room.kind !== 'shared' && room.free !== null && needed > room.free)
        throw new SaveRefused('no-room', NO_ROOM, { needed, free: Math.max(0, room.free) });
    const now = deps.now ?? (() => Date.now());
    const id = deps.newId?.() ?? crypto.randomUUID();
    // Held before the row exists: no other tab ever finds the row without its hold.
    const release = await deps.hold(id);
    try {
        if (!current()) throw signedOut();
        const lockedWhileHeld = lockedNow();
        if (lockedWhileHeld) throw lockedWhileHeld;
        const row: RunRow = {
            id,
            account,
            workspaceId,
            nodeIds: [],
            uploadIds: [],
            at: now(),
            destinations: plan.targets.map((target) => target.id),
            ...(plan.tool && { tool: plan.tool }),
        };
        await deps.runs.put(row);
        // Signed out while the row was written: it goes too (only this row, wherever it landed).
        if (!current()) {
            await deps.runs.remove(row.id).catch(() => {});
            throw signedOut();
        }
        // Locked while it was written: the row goes, nothing was made, and the run never starts.
        const lockedWhileWritten = lockedNow();
        if (lockedWhileWritten) {
            await deps.runs.remove(row.id).catch(() => {});
            throw lockedWhileWritten;
        }
        // Registered (createRun) with nothing awaited since the last check: a lock from here on reaches it.
        return createRun(deps, row, plan, room.kind === 'shared', release);
    } catch (error) {
        release();
        throw error;
    }
}

type Pending = {
    kind: 'file' | 'version';
    /* The node begin made for a new file, while the run keeps it in its row (not inside a run's folder). */
    tracked: boolean;
    uploadId: string | null;
    /*
     * The node this upload writes, as this run minted it (begin, or a key change's attach) or the
     * file a version replaces: the only id a reply may name. A reply naming another is no answer
     * to file, and never a deletion target.
     */
    nodeId: string | null;
    /* A new file inside a folder the run made, as it will be once it lands (`landed`); null otherwise. */
    made: MadeItem | null;
    /* Whether it took one of the run's planned thumbnails: given back if it ends stale, never published. */
    thumbnail: boolean;
    /* A new file's caller, told the version it published (ProducedFile.onVersion). */
    onVersion?: ProducedFile['onVersion'];
    resolve: (value: unknown) => void;
    reject: (error: unknown) => void;
};

function createRun(
    deps: SaveRunDeps,
    row: RunRow,
    plan: RunPlan,
    shared: boolean,
    release: () => void,
): LiveRun {
    const now = deps.now ?? (() => Date.now());
    const pending = new Map<string, Pending>();
    /* Uploads of new versions: one the server finished is a version kept, not a file to delete. */
    const versionUploads = new Set<string>();
    /* Uploads whose completion was sent: only these can land after a stop that got no answer. */
    const completing = new Set<string>();
    /*
     * Nodes whose publication was sent (a folder's creation, a file's completion or attach) or
     * that landed: only these may still be there after a clean-up that couldn't remove them.
     */
    const mayBePublished = new Set<string>();
    /*
     * Folder creations sent and not yet answered: a stop waits for each to settle before its
     * clean-up asks the server, so a folder the server creates after the clean-up looked (and
     * found nothing) is never left behind with its row gone.
     */
    const creating = new Set<Promise<unknown>>();
    /*
     * Folders whose creation was sent and failed without a definite refusal (no answer, a
     * timeout, a 5xx): the server may still be making one, so a clean-up that finds nothing
     * keeps the row and the next open looks again (refusedOutright).
     */
    const mayExist = new Set<string>();
    /*
     * Folders this run made, each with the one among the row's nodes it is in (or is): what is
     * inside one goes with it and needs no row of its own.
     */
    const madeFolders = new Map<string, string>();
    /*
     * What the run made, kept in the row under the row's node it goes with (RunRow `made`): from the
     * ids minted here, never from a reply or a listing, which may already show someone's change. One
     * of the row's own nodes as it is sent, what is inside it only once the server said it is there.
     * Whatever is missed leaves the folder in the Trash, not deleted.
     */
    const note = (top: string, item: MadeItem) => {
        const held = top === item.id ? undefined : row.made?.[top];
        row.made = { ...row.made, [top]: madeWith(held ?? nothingMade(), item) };
    };
    const landed = (output: Pending) => {
        const top = output.made && madeFolders.get(output.made.parentId);
        if (output.made && top) note(top, output.made);
        output.made = null;
    };
    /* folder(), file() and version() calls not yet returned: finish waits for them (onItsWay). */
    let calls = 0;
    /*
     * One of the run's own operations, on its way from its first line, before anything is awaited:
     * finish refuses while one is, so a result still being prepared (its folder being listed) never
     * meets a finished run, and no later failure of it removes what finish said was saved.
     */
    function onItsWay<T>(work: () => Promise<T>): Promise<T> {
        calls += 1;
        return work().finally(() => {
            calls -= 1;
        });
    }
    /*
     * A creation answered (made, or refused with a reason): no longer uncertain in the row, written
     * while the run may still write (after a stop sealed it the mark stays, which only keeps a row
     * a little longer than it needs).
     */
    function answered(id: string | null) {
        if (!id || !row.uncertain?.some((held) => held.id === id)) return;
        row.uncertain = row.uncertain.filter((held) => held.id !== id);
        void persist();
    }
    /*
     * Names given out per folder, so two results never take the same one: one listing per
     * folder, shared by every result asking for it at once.
     */
    const claimed = new Map<string, Promise<Set<string>>>();
    /* Results planned with a thumbnail: no more may carry one than were set room aside for. */
    let thumbnails = plan.results.filter((result) => result.thumbnail !== false).length;
    let keptVersions = 0;
    let stopped: RunStopped | null = null;
    let stopping: Promise<RunStopped> | null = null;
    let finished = false;
    /* Let go of after its record wouldn't retire (release): its lock and listener are gone. */
    let released = false;
    let abandoned = false;
    /* Set by the clean-up just before it removes the row: no write may land after that. */
    let sealed = false;
    /* Writes the journal only while this run's session is the browser's. */
    const current = () => !abandoned && deps.current();
    // Rows written one after another, each the run as it is then.
    let writing = Promise.resolve();
    /*
     * A write the journal refused twice (storage full): the run can no longer promise the next
     * open a row naming what it made, so it stops and cleans up, and nothing more is published.
     */
    let unrecorded: unknown = null;
    const snapshot = () => ({
        ...row,
        nodeIds: [...row.nodeIds],
        uploadIds: [...row.uploadIds],
        ...(row.uncertain ? { uncertain: [...row.uncertain] } : {}),
        ...(row.made ? { made: { ...row.made } } : {}),
        ...(row.trashed ? { trashed: { ...row.trashed } } : {}),
    });
    const writable = () => current() && !sealed;
    const persist = () => {
        if (!writable()) return writing;
        const taken = snapshot();
        writing = writing
            .then(async () => {
                if (!writable()) return;
                try {
                    await deps.runs.put(taken);
                } catch {
                    // Once more, as the run is now (rows are whole), on a fresh connection: WebKit
                    // closes IndexedDB connections on its own, which one refused write is not.
                    if (writable()) await deps.runs.put(snapshot());
                }
            })
            .catch((error: unknown) => {
                unrecorded ??= error;
                void stop('failed', undefined, UNRECORDED);
            });
        return writing;
    };
    /*
     * The run's end: every row write queued before its lock goes (a slow IndexedDB's) lands first,
     * then no more are taken, so none of this run's writes can land after another tab takes its lock.
     */
    const letGo = async () => {
        await writing;
        sealed = true;
        await writing;
        end();
    };
    /* Every row written so far is on disk; throws when one was refused. */
    const recorded = async () => {
        await writing;
        if (unrecorded) throw unrecorded;
    };
    const unsubscribe = deps.events(onEvent);

    /*
     * New work only while the run is open: one handed in during a stop is refused with it, and
     * one handed in after its session ended abandons it (a sign-out that did not reach it).
     */
    async function open() {
        if (!current() && !stopping) run.abandon();
        if (stopping) throw await stopping;
        if (finished) throw new Error('This save run has finished.');
    }

    function namesTaken(folder: DriveNode) {
        let taken = claimed.get(folder.id);
        if (!taken) {
            taken = madeFolders.has(folder.id)
                ? Promise.resolve(new Set<string>())
                : deps.namesIn(folder).then((names) => new Set(names));
            // A listing that failed is asked again by the next result.
            taken.catch(() => claimed.delete(folder.id));
            claimed.set(folder.id, taken);
        }
        return taken;
    }
    function claim(taken: Set<string>, name: string) {
        const given = deps.nextName(name, taken);
        taken.add(given);
        return given;
    }

    function onEvent(event: TransferEvent) {
        const output = pending.get(event.item.id);
        if (!output) return;
        switch (event.type) {
            case 'done':
                return settled(event.item, output);
            case 'failed':
                // Only a race the engine confirmed (`stale` naming the version current now): a
                // `stale` that is only a key having moved is a failure, not someone else's save.
                if (
                    output.kind === 'version' &&
                    event.item.errorCode === 'stale' &&
                    event.item.stale
                ) {
                    pending.delete(event.item.id);
                    // Its reservation released: its id goes. Not confirmed (the abort got no
                    // answer): its id stays in the row, asked again by a stop, by finish, or by the
                    // next open; it can no longer land (the server refused its completion).
                    if (event.item.stale.released === false) {
                        if (output.uploadId) completing.delete(output.uploadId);
                    } else forgetUpload(output);
                    // Nothing was published: its thumbnail's room is the next try's (Save on top, Save as a copy).
                    if (output.thumbnail) thumbnails += 1;
                    output.resolve({
                        status: 'stale',
                        currentVersionId: event.item.stale?.currentVersionId ?? null,
                    } satisfies VersionSaved);
                    return;
                }
                return void stop(
                    event.item.errorCode === 'over-quota' ? 'no-room' : 'failed',
                    event.item,
                );
            case 'lost':
                return void stop('failed', event.item);
            case 'locked':
                // The worker is gone and its keys with it: the run stops and cleans up rather than
                // hold the result's plaintext in this page until someone unlocks.
                return void stop('locked');
            case 'cancelled':
                // Cancelled from the transfers panel: a run is all or nothing.
                if (!stopping) void stop('cancelled');
                return;
        }
    }
    function forgetUpload(output: Pending) {
        if (!output.uploadId) return;
        row.uploadIds = row.uploadIds.filter((id) => id !== output.uploadId);
        void persist();
    }
    function settled(item: UploadItem, output: Pending) {
        // The reply must name what this run wrote, in its workspace: one naming anything else is
        // no answer to file. The run stops, and its row still names the id it minted (a reply is
        // never adopted as something to delete).
        const reply = item.node;
        if (
            reply &&
            (reply.workspaceId !== row.workspaceId ||
                (output.nodeId !== null && reply.id !== output.nodeId))
        ) {
            void stop('failed');
            return;
        }
        pending.delete(item.id);
        row.uploadIds = row.uploadIds.filter((id) => id !== output.uploadId);
        if (output.kind === 'version') keptVersions += 1;
        if (output.nodeId) mayBePublished.add(output.nodeId);
        landed(output);
        void persist();
        if (output.kind === 'file') output.onVersion?.(item.versionId ?? null, item.name);
        output.resolve(
            output.kind === 'version'
                ? ({
                      status: 'saved',
                      node: item.node,
                      versionId: item.versionId ?? null,
                  } satisfies VersionSaved)
                : item.node,
        );
    }

    function enqueue(
        kind: Pending['kind'],
        file: MemoryFile,
        parent: DriveNode,
        sources: ResultSources,
        extra: {
            replaces?: DriveNode;
            startedFrom?: string | null;
            editSession?: { id: string; amends: string | null };
            onVersion?: ProducedFile['onVersion'];
            onQueued?: (transferId: string) => void;
        },
    ) {
        const output: Pending = {
            kind,
            onVersion: extra.onVersion,
            tracked: kind === 'file' && !madeFolders.has(parent.id),
            uploadId: null,
            nodeId: extra.replaces?.id ?? null,
            made: null,
            thumbnail: Boolean(file.thumbnail),
            resolve: () => {},
            reject: () => {},
        };
        // A new file as it will be once it lands: one of the row's own nodes noted now, one inside a
        // folder the run made when it does.
        const willBe = (id: string, versionId: string) => {
            if (kind !== 'file') return;
            const item = {
                id,
                parentId: parent.id,
                metadataVersion: CREATED_METADATA_VERSION,
                versionId,
            };
            if (output.tracked) note(id, item);
            else output.made = item;
        };
        let versionId: string | null = null;
        // Whether this output's attach put its node on the row (`onAttach`), to take it off unsent.
        let attachAdded = false;
        // Whether its completion's record made its node maybe published (`beforeComplete`).
        let completeAdded = false;
        const settledPromise = new Promise<unknown>((resolve, reject) => {
            output.resolve = resolve;
            output.reject = reject;
        });
        const [id] = deps.transfers.enqueue(
            [
                {
                    file,
                    parent,
                    name: file.name,
                    replaces: extra.replaces,
                    origin: 'result',
                    signAs: resultSignatures(sources),
                    // A new version keeps its file's.
                    ...(kind === 'file' &&
                        sources !== OWN_WRITING && {
                            attributes: sentThrough(sources, file.type || null),
                        }),
                    produced: {
                        ...(extra.replaces ? { startedFrom: extra.startedFrom ?? null } : {}),
                        ...(extra.replaces && extra.editSession
                            ? { editSession: { ...extra.editSession } }
                            : {}),
                        onBegun: ({ uploadId, nodeId, workspaceId, versionId: minted }) => {
                            if (stopped || !current()) return;
                            // Begun in another workspace than the run's (a re-look that moved it):
                            // never recorded or sent; the run stops.
                            if (workspaceId !== row.workspaceId) {
                                void stop('failed', undefined, DESTINATION_CHANGED);
                                throw new Error(DESTINATION_CHANGED);
                            }
                            // A restart begins again with fresh ids: the last begin is the one held.
                            if (output.uploadId)
                                row.uploadIds = row.uploadIds.filter(
                                    (held) => held !== output.uploadId,
                                );
                            if (output.tracked && output.nodeId)
                                row.nodeIds = row.nodeIds.filter((held) => held !== output.nodeId);
                            output.uploadId = uploadId;
                            if (kind === 'version') versionUploads.add(uploadId);
                            row.uploadIds.push(uploadId);
                            // A new file's node as minted here (a version's is the file it replaces).
                            if (kind === 'file') output.nodeId = nodeId;
                            if (output.tracked) row.nodeIds.push(nodeId);
                            versionId = minted;
                            willBe(nodeId, minted);
                            void persist();
                        },
                        onAttach: async ({ nodeId, workspaceId }) => {
                            // Stopping: the attach is not sent, so no node lands after the clean-up.
                            if (stopping || !current())
                                throw new Error('This save run is stopping.');
                            if (workspaceId !== row.workspaceId) {
                                void stop('failed', undefined, DESTINATION_CHANGED);
                                throw new Error(DESTINATION_CHANGED);
                            }
                            // The attach's node is minted here too: the only id its reply may name.
                            output.nodeId = nodeId;
                            if (versionId) willBe(nodeId, versionId);
                            if (!output.tracked) return;
                            // Both kept until it lands: the begun node never published, the new one may.
                            attachAdded =
                                !row.nodeIds.includes(nodeId) && !mayBePublished.has(nodeId);
                            if (!row.nodeIds.includes(nodeId)) row.nodeIds.push(nodeId);
                            void persist();
                            // On disk before the attach is sent, or not sent at all.
                            await recorded();
                            if (stopping) throw new Error('This save run is stopping.');
                            mayBePublished.add(nodeId);
                        },
                        // Kept back unsent by the write gate after it was recorded: never made, so
                        // the clean-up never names it (a gate still behind would refuse the batch).
                        onAttachUnsent: ({ nodeId }) => {
                            if (!attachAdded) return;
                            attachAdded = false;
                            row.nodeIds = row.nodeIds.filter((id) => id !== nodeId);
                            mayBePublished.delete(nodeId);
                            answered(nodeId);
                            void persist();
                        },
                        // On disk before the completion is sent: nothing is published that the row
                        // the next open cleans up from does not name.
                        beforeComplete: async () => {
                            await recorded();
                            if (stopping) throw new Error('This save run is stopping.');
                            if (output.uploadId) completing.add(output.uploadId);
                            completeAdded =
                                output.nodeId !== null && !mayBePublished.has(output.nodeId);
                            if (output.nodeId) mayBePublished.add(output.nodeId);
                        },
                        // Never sent after all (the write gate, a cancel at dispatch): neither
                        // completing nor maybe published, so a clean-up counts nothing as saved.
                        onCompleteUnsent: () => {
                            if (output.uploadId) completing.delete(output.uploadId);
                            if (completeAdded && output.nodeId)
                                mayBePublished.delete(output.nodeId);
                            completeAdded = false;
                        },
                    },
                },
            ],
            deps.from,
        );
        pending.set(id!, output);
        extra.onQueued?.(id!);
        return settledPromise;
    }

    function takeThumbnail(thumbnail: Uint8Array | null | undefined) {
        if (!thumbnail?.byteLength) return null;
        if (thumbnails <= 0)
            throw new Error('This result was planned without a thumbnail, so none was set aside.');
        thumbnails -= 1;
        return thumbnail;
    }

    function memoryFile(
        name: string,
        bytes: Uint8Array | Uint8Array[] | UploadFeed,
        mime: string | null | undefined,
        thumbnail: Uint8Array | null,
        modified: number | undefined,
        /*
         * A new version may lose the race to someone else's (stale): its caller then still holds its
         * bytes for Save on top or Save as a copy, so they are copied, never handed to the worker.
         */
        keepCallers = false,
    ): MemoryFile {
        if (bytes instanceof UploadFeed)
            return {
                kind: 'memory',
                name,
                size: bytes.size,
                type: mime ?? '',
                lastModified: modified ?? now(),
                parts: [],
                thumbnail,
                feed: bytes,
            };
        const parts = ownedParts(bytes, keepCallers);
        return {
            kind: 'memory',
            name,
            size: parts.reduce((total, part) => total + part.byteLength, 0),
            type: mime ?? '',
            lastModified: modified ?? now(),
            parts,
            thumbnail,
        };
    }

    function stop(reason: StopReason, item?: UploadItem, failure?: string): Promise<RunStopped> {
        if (stopping) return stopping;
        // Finished (its record retired, or being retired): what it made was saved and stays. A lock
        // or a late failure after that removes nothing.
        if (finished)
            return Promise.resolve(
                new RunStopped(
                    reason,
                    keptVersions || row.nodeIds.length ? ALREADY_SAVED : RUN_CANCELLED,
                    'nothing',
                    keptVersions,
                ),
            );
        // Set before any of it runs: a result handed in from here on is refused (open), and the
        // cancels the clean-up sends are heard here without stopping it twice.
        stopping = (async () => {
            await Promise.resolve();
            const open = [...pending.keys()];
            // Its uploads stopped first, then its folder creations already sent settled one way or
            // the other (a lost answer included), then the clean-up looks.
            await Promise.allSettled(open.map((id) => deps.transfers.cancel(id)));
            await Promise.allSettled(creating);
            // A clean-up that throws (it shouldn't) leaves the row for the next open, and the run's
            // lock is let go all the same (finally, below).
            const result = await cleanUp(deps, row, open, {
                seal: () => {
                    sealed = true;
                },
                written: () => writing,
                versionUploads,
                completing,
                published: mayBePublished,
                onFinished: (uploadId) => {
                    for (const output of pending.values())
                        if (output.uploadId === uploadId) landed(output);
                },
                onTrashed: (trashed) => {
                    row.trashed = trashed;
                    return persist();
                },
                mayExist,
                current,
            }).catch(() => ({
                cleanup: 'left' as const,
                keptVersions: 0,
                uncertainVersions: 0,
                remains: 'left' as const,
                waiting: false,
                onlyWaitingOn: null,
            }));
            keptVersions += result.keptVersions;
            const done = new RunStopped(
                reason,
                stoppedWords(reason, {
                    shared,
                    failure: reason === 'failed' ? (failure ?? item?.error ?? null) : null,
                    keptVersions,
                    uncertainVersions: result.uncertainVersions,
                    remains: result.remains,
                }),
                result.cleanup,
                keptVersions,
                result.uncertainVersions,
            );
            stopped = done;
            for (const output of pending.values()) output.reject(done);
            pending.clear();
            return done;
        })().then(
            async (done) => {
                await letGo();
                return done;
            },
            async (error: unknown) => {
                await letGo();
                throw error;
            },
        );
        return stopping;
    }
    /*
     * A failure on the run's own way to a result (a folder's listing, a folder's creation): the
     * run stops and cleans up as an upload's failure does, all or nothing.
     */
    async function failed(error: unknown): Promise<never> {
        if (error instanceof RunStopped) throw error;
        if (stopping) throw await stopping;
        throw await stop('failed', undefined, error instanceof Error ? error.message : undefined);
    }
    function end() {
        unsubscribe();
        release();
        liveRuns.delete(run);
    }

    /*
     * A destination outside the run's workspace is refused before anything is listed, minted or
     * queued: the row, and every clean-up, names only that workspace's nodes.
     */
    function inRun(...nodes: DriveNode[]) {
        if (nodes.some((node) => node.workspaceId !== row.workspaceId))
            throw new Error(OUTSIDE_RUN);
    }

    async function makeFolder(
        name: string,
        { into = plan.targets[0]!, sources }: { into?: DriveNode; sources: ResultSources },
    ): Promise<DriveNode> {
        inRun(into);
        await open();
        const signAs = resultSignatures(sources).metadata;
        // A folder inside one the run made goes with it and needs no row of its own.
        const top = madeFolders.get(into.id);
        const recordIt = top === undefined;
        const asMade = (id: string): MadeItem => ({
            id,
            parentId: into.id,
            metadataVersion: CREATED_METADATA_VERSION,
            versionId: null,
        });
        let made: DriveNode;
        try {
            const given = claim(await namesTaken(into), name);
            await open();
            // Uncertain in the row (a folder the row names) only when recorded; kept either way
            // to tell its own 409 from another refusal.
            let sentId: string | null = null;
            let mintedId: string | null = null;
            const began = now();
            // The folder created into: after a key change's refusal, as the server lists it now.
            let parentNow = into;
            for (let rotations = 1; ; rotations++) {
                // Waited for by a stop only once its creation is sent: a folder still waiting out a
                // key change (untilWritable) never holds a cancel up.
                let sent: Promise<unknown> | null = null;
                sentId = null;
                mintedId = null;
                const making = deps.makeFolder(parentNow, given, signAs, async (id) => {
                    // Its id on disk before its creation is sent, or the creation is not sent.
                    if (stopping || !current()) throw new Error('This save run is stopping.');
                    if (recordIt) {
                        row.nodeIds.push(id);
                        note(id, asMade(id));
                        // Uncertain until answered: a restart before the answer finds it so.
                        row.uncertain = [...(row.uncertain ?? []), { id, at: now() }];
                        void persist();
                        await recorded();
                    }
                    await Promise.resolve();
                    if (stopping) throw new Error('This save run is stopping.');
                    mayBePublished.add(id);
                    mintedId = id;
                    if (recordIt) sentId = id;
                    if (sent) creating.add(sent);
                });
                // Settled before the stop it causes cleans up: an unanswered creation may exist.
                // An answer settles it in the row too (written with the row's next write).
                sent = making.then(
                    () => {
                        if (top && mintedId) {
                            note(top, asMade(mintedId));
                            void persist();
                        }
                        answered(sentId);
                    },
                    (error: unknown) => {
                        if (sentId && !refusedOutright(error)) mayExist.add(sentId);
                        else answered(sentId);
                    },
                );
                try {
                    made = await making;
                    break;
                } catch (error) {
                    // Answered 409 for its own id: an earlier send of the same request made it
                    // (the browser sent it again by itself). There, it is the folder asked for.
                    const found =
                        mintedId && ownIdTaken(error)
                            ? await deps.findChild?.(parentNow, mintedId).catch(() => null)
                            : null;
                    if (found) {
                        mayExist.delete(found.id);
                        if (top) note(top, asMade(found.id));
                        answered(found.id);
                        made = found;
                        break;
                    }
                    // Refused outright for a key change (409 rotating: an answer, so nothing was
                    // made): its id leaves the row, and it is asked again, under the folder's keys
                    // as they are by then, until FOLDER_ROTATION_GIVE_UP_MS. A creation whose
                    // outcome is not known is never sent again.
                    if (
                        // Or kept back unsent by a key change this tab is making (write-gate.ts).
                        ((error instanceof DriveApiError && error.code === 'rotating') ||
                            (isUnsent(error) &&
                                error instanceof Error &&
                                error.message === KEY_CHANGE_PENDING)) &&
                        refusedOutright(error) &&
                        now() - began < FOLDER_ROTATION_GIVE_UP_MS &&
                        !stopping &&
                        current()
                    ) {
                        const refused = sentId ?? mintedId;
                        if (refused) {
                            row.nodeIds = row.nodeIds.filter((id) => id !== refused);
                            answered(refused);
                            mayBePublished.delete(refused);
                            void persist();
                        }
                        await (deps.pause ?? sleep)(
                            FOLDER_ROTATION_PAUSE_MS * Math.min(rotations, 12),
                        );
                        await open();
                        // Listed afresh, and only this folder in the run's workspace is taken: a
                        // re-listing naming another is no answer, and nothing is made there.
                        if (deps.lookFolderAgain) {
                            const fresh = await deps.lookFolderAgain(parentNow);
                            if (fresh.id !== into.id || fresh.workspaceId !== row.workspaceId)
                                throw new Error(DESTINATION_CHANGED);
                            parentNow = fresh;
                        }
                        continue;
                    }
                    // Kept back by the write gate: never sent, so never made. Its id leaves the row
                    // and what may be published, or the clean-up would name it beside what was
                    // made, and a gate still behind would refuse that whole batch.
                    if (isUnsent(error)) {
                        const unsent = sentId ?? mintedId;
                        if (unsent) {
                            row.nodeIds = row.nodeIds.filter((id) => id !== unsent);
                            answered(unsent);
                            mayBePublished.delete(unsent);
                            void persist();
                        }
                    }
                    throw error;
                } finally {
                    creating.delete(sent);
                }
            }
            // The reply must name the folder minted here, in the run's workspace: one naming anything
            // else is no answer. Its own id may still have been made, so the clean-up looks for it
            // from the row (mayExist), and the reply's id is never removed or written into.
            if (made.id !== mintedId || made.workspaceId !== row.workspaceId) {
                if (sentId) mayExist.add(sentId);
                throw new Error(OTHER_ITEM);
            }
        } catch (error) {
            return failed(error);
        }
        if (!current() && !stopping) run.abandon();
        // Made while the run stopped: the stop waited for its creation (its id in the row, or its
        // folder's), so its clean-up, under the run's lock, already went the way the rest went.
        // Nothing more is done for it here, after that lock was let go.
        if (stopping) throw await stopping;
        madeFolders.set(made.id, top ?? made.id);
        claimed.set(made.id, Promise.resolve(new Set()));
        return made;
    }

    const run: LiveRun = {
        id: row.id,
        folder(name, options) {
            return onItsWay(() => makeFolder(name, options));
        },
        file(result) {
            return onItsWay(async () => {
                const into = result.into ?? plan.targets[0]!;
                inRun(into);
                await open();
                const thumbnail = takeThumbnail(result.thumbnail);
                let file: MemoryFile;
                try {
                    const name = claim(await namesTaken(into), result.name);
                    file = memoryFile(name, result.bytes, result.mime, thumbnail, result.modified);
                } catch (error) {
                    return failed(error);
                }
                // Checked again with nothing awaited before the enqueue: a stop that began while the
                // folder was listed refuses this result, which then never reaches the queue.
                await open();
                return (await enqueue('file', file, into, result.sources, {
                    onVersion: result.onVersion,
                    onQueued: result.onQueued,
                })) as NodeView | null;
            });
        },
        version(result) {
            return onItsWay(async () => {
                inRun(result.folder, result.file);
                await open();
                if (result.folder.id !== result.file.parentId)
                    throw new Error('A new version is saved from the folder its file is in.');
                const thumbnail = takeThumbnail(result.thumbnail);
                const file = memoryFile(
                    result.file.name,
                    result.bytes,
                    result.mime ?? result.file.metadata?.mime,
                    thumbnail,
                    result.modified,
                    true,
                );
                return (await enqueue('version', file, result.folder, result.sources, {
                    replaces: result.file,
                    startedFrom: result.startedFrom,
                    ...(result.editSession && { editSession: result.editSession }),
                })) as VersionSaved;
            });
        },
        async finish() {
            if (stopping) throw await stopping;
            if (pending.size || calls) throw new RunBusy();
            finished = true;
            sealed = true;
            await writing;
            // Only stale versions whose reservation wasn't confirmed released are left in the row:
            // asked again now. One still unanswered stays in a row of its own with no nodes (what
            // was saved stays, never offered), which the next open settles (interruptedRuns).
            const loose: string[] = [];
            if (current())
                for (const uploadId of row.uploadIds)
                    if (unsettledAbort(await deps.abortUpload(row.workspaceId, uploadId)))
                        loose.push(uploadId);
            // Not retired: the run stays live (its row is never taken for interrupted here) and
            // finish may be asked again; nothing more is taken in (`finished`).
            if (current() && loose.length) {
                const left = { ...row, nodeIds: [], uploadIds: loose, uncertain: [] };
                await deps.runs.put(left).catch(() => {
                    throw new RecordNotUpdated();
                });
            } else if (current() && !(await retire(deps.runs, row, current)) && current())
                // Refused while still signed in; after a sign-out the run ends, writing nothing.
                throw new RecordNotUpdated();
            end();
        },
        release() {
            if (!finished || stopped || released) return;
            released = true;
            end();
        },
        async cancel() {
            // Finished: what it made was saved and stays (the message says so when there was any).
            if (finished)
                return new RunStopped(
                    'cancelled',
                    keptVersions || row.nodeIds.length ? ALREADY_SAVED : RUN_CANCELLED,
                    'nothing',
                    keptVersions,
                );
            return stop('cancelled');
        },
        waiting() {
            // Results on their way: each is one of the run's calls from its first line until it
            // settles (its upload, pending, included), counted once.
            return calls;
        },
        lock() {
            return stop('locked');
        },
        abandon() {
            if (stopped) return;
            abandoned = true;
            // Nothing is removed after a sign-out: what was sent to be published may stay.
            const uncertain = [...completing].filter(
                (id) => versionUploads.has(id) && row.uploadIds.includes(id),
            ).length;
            const stays = row.nodeIds.some((id) => mayBePublished.has(id));
            const done = new RunStopped(
                'signed-out',
                stoppedWords('signed-out', {
                    keptVersions,
                    uncertainVersions: uncertain,
                    remains: stays ? 'stays' : null,
                }),
                'left',
                keptVersions,
                uncertain,
            );
            stopped = done;
            stopping ??= Promise.resolve(done);
            for (const output of pending.values()) output.reject(done);
            pending.clear();
            end();
        },
    };
    liveRuns.add(run);
    return run;
}

/*
 * Removes what a run made and then its row: its uploads still in this page
 * cancelled (the queue aborts them on the server), every upload the row names
 * aborted (an answer is needed: none, and the row stays), its published files
 * and folders to the Trash and, where the person may, deleted forever. An
 * upload the server had already finished is a new file to remove, or a new
 * version kept. A clean-up that cannot finish keeps the row for the next open;
 * one refused because the space is no longer this person's drops it.
 */
async function cleanUp(
    deps: SaveRunDeps,
    row: RunRow,
    live: string[],
    options: {
        seal?: () => void;
        written?: () => Promise<void>;
        versionUploads?: Set<string>;
        /* Uploads whose completion was sent; without it (an interrupted run), any may have been. */
        completing?: Set<string>;
        /* Nodes whose publication was sent; without it (an interrupted run), any may have been. */
        published?: Set<string>;
        /* Told of each upload found finished: a new file of it is there after all (`row.made`). */
        onFinished?: (uploadId: string) => void;
        /* What is in the Trash by this run's doing, for its row, before anything is deleted forever. */
        onTrashed: (trashed: Record<string, string>) => Promise<unknown>;
        /* The person was told everything in what goes is deleted with it. */
        everything?: boolean;
        /* Folders whose creation got no definite answer: one not found yet may still be made. */
        mayExist?: Set<string>;
        /* The run's session: once it ends (a sign-out) nothing more is asked or written. */
        current: () => boolean;
    },
): Promise<{
    cleanup: Cleanup;
    keptVersions: number;
    uncertainVersions: number;
    /*
     * New files or folders that may still be there: `left` with the row kept, `no-access` without,
     * `held` when a family manager's pause kept the clean-up from them (the row kept for later),
     * `stays` when a sign-out stopped the clean-up (the journal went with the account).
     */
    remains: 'left' | 'no-access' | 'held' | 'stays' | 'in-trash' | 'put-back' | null;
    /* Kept for a folder whose creation may still land (mayExist), not found yet. */
    waiting: boolean;
    /* Those folders, when they are all that kept the row: everything else was settled. */
    onlyWaitingOn: string[] | null;
}> {
    await Promise.allSettled(live.map((id) => deps.transfers.cancel(id)));
    let unsettled = false;
    let denied = false;
    let keptVersions = 0;
    let uncertainVersions = 0;
    let othersMayLand = false;
    let held = false;
    // Nothing asked of the server once signed out, a live run's stop as an interrupted run's
    // clean-up: checked before every request.
    const stillOn = options.current;
    // Stopped by a sign-out: what wasn't settled may stay, and is said to (`stays`): an upload not
    // asked about whose completion was sent (a version counted as maybe saved), and every node
    // not yet removed that may have been published.
    let asked = 0;
    let removed = false;
    const signedOutNow = () => {
        let uncertain = uncertainVersions;
        let others = othersMayLand;
        for (const uploadId of row.uploadIds.slice(asked)) {
            if (!(options.completing?.has(uploadId) ?? true)) continue;
            if (options.versionUploads?.has(uploadId)) uncertain += 1;
            else others = true;
        }
        const nodes = !removed && row.nodeIds.some((id) => options.published?.has(id) ?? true);
        return {
            cleanup: 'left' as const,
            keptVersions,
            uncertainVersions: uncertain,
            remains: others || nodes ? ('stays' as const) : null,
            waiting: false,
            onlyWaitingOn: null,
        };
    };
    for (const uploadId of row.uploadIds) {
        if (!stillOn()) return signedOutNow();
        asked += 1;
        const fate = await deps.abortUpload(row.workspaceId, uploadId);
        if (fate === 'unknown') {
            unsettled = true;
            // No answer: once its completion was sent it may still land, and a new version is
            // never said not to have; one whose completion was never sent cannot.
            if (!(options.completing?.has(uploadId) ?? true)) continue;
            if (options.versionUploads?.has(uploadId)) uncertainVersions += 1;
            else othersMayLand = true;
        } else if (
            fate === 'gone' &&
            options.versionUploads?.has(uploadId) &&
            (options.completing?.has(uploadId) ?? false)
        ) {
            // A version whose completion was sent, and the upload not found: the share may have
            // ended (a 404 for lost access), not the upload gone. It may have landed.
            unsettled = true;
            uncertainVersions += 1;
        } else if (fate === 'held') {
            // A family manager paused changes: nothing ended, so the row stays and the clean-up runs
            // again once the hold lifts. Its completion, if sent, may still land.
            unsettled = true;
            held = true;
            if (!(options.completing?.has(uploadId) ?? true)) continue;
            if (options.versionUploads?.has(uploadId)) uncertainVersions += 1;
            else othersMayLand = true;
        } else if (fate === 'denied') {
            denied = true;
            // No longer this person's to ask: once its completion was sent it may have landed.
            if (!(options.completing?.has(uploadId) ?? true)) continue;
            if (options.versionUploads?.has(uploadId)) uncertainVersions += 1;
            else othersMayLand = true;
        } else if (fate === 'finished') {
            if (options.versionUploads?.has(uploadId)) keptVersions += 1;
            else options.onFinished?.(uploadId);
        }
    }
    if (!stillOn()) return signedOutNow();
    const notFound = new Set<string>();
    const discarded = await discard(
        deps,
        row.workspaceId,
        row.nodeIds,
        stillOn,
        notFound,
        () => {
            held = true;
        },
        {
            published: options.published,
            made: options.everything ? null : (row.made ?? {}),
            trashed: row.trashed,
            onTrashed: options.onTrashed,
            destinations: row.destinations,
        },
    ).catch((): Cleanup => 'left');
    removed = ['deleted', 'nothing', 'kept-in-trash', 'put-back'].includes(discarded);
    // A folder whose creation went unanswered, not found now: the server may still make it.
    if (!stillOn()) return signedOutNow();
    const waitingOn = [...(options.mayExist ?? [])].filter((id) => notFound.has(id));
    const waiting = waitingOn.length > 0;
    const onlyWaitingOn =
        waiting && !unsettled && discarded !== 'left' && discarded !== 'no-access'
            ? waitingOn
            : null;
    if (waiting) {
        unsettled = true;
        othersMayLand = true;
    }
    let cleanup = discarded;
    if (unsettled) cleanup = 'left';
    else if (denied && (cleanup === 'nothing' || cleanup === 'no-access')) cleanup = 'no-access';
    // Not removed: only what was sent to be published may still be there.
    const unremoved =
        (discarded === 'left' || discarded === 'no-access') &&
        row.nodeIds.some((id) => options.published?.has(id) ?? true);
    const someRemain = othersMayLand || unremoved;
    if (cleanup !== 'left') {
        // After the last row the run wrote, so none lands after this one goes.
        options.seal?.();
        await options.written?.();
        // A row the journal won't retire stays as it was: the clean-up is left for the next open.
        if (stillOn() && !(await retire(deps.runs, row, stillOn))) cleanup = 'left';
    }
    // Said by whether anything may remain: a pause that kept only a reservation (a version never
    // published, an upload's room) keeps the row for later but says nothing remains.
    const remains = !someRemain
        ? discarded === 'kept-in-trash'
            ? ('in-trash' as const)
            : discarded === 'put-back'
              ? discarded
              : null
        : held && cleanup === 'left'
          ? ('held' as const)
          : cleanup === 'left'
            ? ('left' as const)
            : ('no-access' as const);
    return { cleanup, keptVersions, uncertainVersions, remains, waiting, onlyWaitingOn };
}

/*
 * A run's row goes: removed, asked again once; if the journal still refuses,
 * marked `done` so no open offers what a finished run made for deletion (and
 * the next open drops it). False when neither was written: the row stays as
 * it was, and the caller says so rather than call it retired.
 */
async function retire(runs: RunJournal, row: RunRow, stillOn: () => boolean) {
    for (let tries = 0; tries < 2; tries++)
        try {
            if (!stillOn()) return false;
            // One delete: a transaction of its own.
            await runs.remove(row.id);
            return true;
        } catch {
            // Asked again, then marked done.
        }
    const done = { ...row, nodeIds: [...row.nodeIds], uploadIds: [...row.uploadIds], done: true };
    for (let tries = 0; tries < 2; tries++)
        try {
            if (!stillOn()) return false;
            await runs.put(done);
            return true;
        } catch {
            // Asked again; past that the row stays as it was.
        }
    return false;
}

/*
 * One read and write of a row, in one journal transaction where the journal has them (the
 * browser's: no other tab's write lands in between). Keep, Delete and the quiet settling all
 * write a recovered row through here.
 */
async function changeRow(
    runs: RunJournal,
    id: string,
    change: (current: RunRow | undefined) => RunRow | null | undefined,
) {
    if (runs.update) return runs.update(id, change);
    const next = change((await runs.list()).find((row) => row.id === id));
    if (next === null) await runs.remove(id);
    else if (next !== undefined) await runs.put(next);
    return next !== undefined;
}

/*
 * A row read earlier written only if it is still the row read, compared and written in one
 * transaction: another tab's Keep or settling in between leaves this write undone, never undone
 * itself. Not after a sign-out.
 */
function swapRow(
    deps: Pick<SaveRunDeps, 'runs' | 'current' | 'account'>,
    expected: RunRow,
    next: RunRow | null,
) {
    return changeRow(deps.runs, expected.id, (current) =>
        current && signedIn(deps) && ours(deps, current) && stable(current) === stable(expected)
            ? next
            : undefined,
    );
}

/* Published results to the Trash, then deleted forever where the person may; anything refused is `left`. */
async function discard(
    deps: Pick<SaveRunDeps, 'trash' | 'purge' | 'mayPurge' | 'lookFolder'>,
    workspaceId: string,
    nodeIds: string[],
    /* Asked before every request: false (a sign-out) stops here, leaving the rest. */
    stillOn: () => boolean,
    /* Filled with the ids the server did not find. */
    notFound?: Set<string>,
    /* Told when a family manager's pause refused it: the rest is left for after the hold. */
    onHeld: () => void = () => {},
    reach: {
        /* Nodes whose publication was sent; without it (an interrupted run), any may have been. */
        published?: Set<string>;
        /* What each node is deleted as (RunRow `made`); null when the person was told all in it goes. */
        made?: Record<string, Made> | null;
        /* Those an earlier clean-up of this run put in the Trash, and when (RunRow `trashed`). */
        trashed?: Record<string, string>;
        onTrashed?: (trashed: Record<string, string>) => Promise<unknown>;
        /* The folders the nodes were made in (the run's targets); without them, reach is unknown. */
        destinations?: string[];
    } = {},
): Promise<Cleanup> {
    if (!nodeIds.length) return 'nothing';
    if (!stillOn()) return 'left';
    // One it put there before isn't trashed again: out of the Trash now, someone took it out.
    const before = reach.trashed ?? {};
    const moved: Record<string, string> = {};
    const asked = nodeIds.filter((id) => !before[id]);
    let trashed = new Map<string, ItemFate>();
    let times = before;
    try {
        if (asked.length)
            trashed = await deps.trash(
                workspaceId,
                asked,
                (id, at) => void (moved[id] = at),
                reach.made !== null,
            );
    } finally {
        // On disk before anything else, one batch's when the next got no answer too: a clean-up cut
        // short here is taken up from it by the next open.
        times = { ...before, ...moved };
        if (Object.keys(moved).length && stillOn())
            await Promise.resolve(reach.onTrashed?.(times)).catch(() => {});
    }
    for (const id of nodeIds) if (before[id]) trashed.set(id, 'done');
    if (nodeIds.some((id) => trashed.get(id) === 'held')) {
        onHeld();
        return 'left';
    }
    // "Not found" is the server's answer for an item this person can no longer reach as well as
    // for one that isn't there: an editor of two of one owner's folders who lost only the
    // result's hears it for a file that still exists. Only a member of the space (who reaches all
    // of it) hears it as gone, or someone who still finds every folder the run saved into, or
    // anyone for a node never sent to be published. Otherwise it is no answer: the row stays, and
    // nothing is settled.
    const ambiguous = nodeIds.filter(
        (id) => trashed.get(id) === 'gone' && (reach.published?.has(id) ?? true),
    );
    if (ambiguous.length && stillOn() && !(await reaches(deps, workspaceId, reach, stillOn)))
        for (const id of ambiguous) trashed.set(id, 'refused');
    if (!stillOn()) return 'left';
    const fates = nodeIds.map((id) => trashed.get(id) ?? 'refused');
    for (const id of nodeIds) if (trashed.get(id) === 'gone') notFound?.add(id);
    if (fates.every((fate) => fate === 'denied')) return 'no-access';
    if (fates.some((fate) => fate === 'refused' || fate === 'denied')) return 'left';
    const inTrash = nodeIds.filter((id) => trashed.get(id) === 'done');
    if (!inTrash.length) return 'nothing';
    if (!stillOn()) return 'left';
    // Not known yet whether it may be deleted forever: in the Trash for now, and the row kept.
    const mayPurge = await deps.mayPurge(workspaceId);
    if (mayPurge === null) return 'left';
    if (!mayPurge) return 'trashed';
    if (!stillOn()) return 'left';
    // Deleted forever only while it is still what the run made, which the server decides as it
    // deletes it: anyone may have added to it, saved over it or renamed it meanwhile, put back and
    // trashed again included. What this run has no record of making or trashing is never asked for.
    const { made = {} } = reach;
    const said: Record<string, Made & { trashedAt: string }> = {};
    for (const id of inTrash)
        if (made?.[id] && times[id]) said[id] = { ...made[id], trashedAt: times[id] };
    const going = inTrash.filter((id) => made === null || said[id]);
    if (!going.length) return 'kept-in-trash';
    if (!stillOn()) return 'left';
    const purged = await deps.purge(workspaceId, going, made && said);
    if (going.some((id) => purged.get(id) === 'held')) {
        onHeld();
        return 'left';
    }
    const fateOf = (id: string) => purged.get(id) ?? 'refused';
    if (going.some((id) => !['done', 'gone', 'changed', 'put-back'].includes(fateOf(id))))
        return 'left';
    if (going.some((id) => fateOf(id) === 'put-back')) return 'put-back';
    const deleted = going.filter((id) => fateOf(id) !== 'changed');
    return deleted.length < inTrash.length ? 'kept-in-trash' : 'deleted';
}

/*
 * Whether this person still reaches what a run made: a member of the space, or someone who finds
 * every folder it saved into now. No answer, or a sign-out meanwhile, is not reaching it.
 */
async function reaches(
    deps: Pick<SaveRunDeps, 'mayPurge' | 'lookFolder'>,
    workspaceId: string,
    reach: { destinations?: string[] },
    stillOn: () => boolean,
) {
    try {
        if ((await deps.mayPurge(workspaceId)) === true) return true;
        const destinations = reach.destinations ?? [];
        if (!destinations.length || !deps.lookFolder) return false;
        for (const id of destinations) {
            if (!stillOn()) return false;
            if ((await deps.lookFolder(workspaceId, id)) === null) return false;
        }
        return stillOn();
    } catch {
        return false;
    }
}

/*
 * Runs a closed tab (or a crash) left behind, for the next open to offer
 * "… was interrupted. Delete what was made?": rows of runs not running in
 * this page and whose lock no tab holds. Ids only; the app names the folder from its own
 * metadata.
 */
export async function interruptedRuns(
    deps: Pick<SaveRunDeps, 'runs' | 'isLive' | 'current' | 'exclusive' | 'account'> &
        Partial<SaveRunDeps>,
) {
    const now = deps.now ?? (() => Date.now());
    const live = new Set([...liveRuns].map((run) => run.id));
    const rows = await deps.runs.list();
    const left: RunRow[] = [];
    const quiet: RunRow[] = [];
    for (const listed of rows) {
        // Live here: never taken for interrupted. Another account's: never touched at all.
        if (live.has(listed.id) || !ours(deps, listed)) continue;
        // Every decision under the run's own lock, from the row read again inside it: a run whose
        // lock a tab holds (live, or frozen with it) is passed over, and nothing read before the
        // lock is acted on (a row an owner wrote since is never removed for an older read).
        await deps
            .exclusive(listed.id, async () => {
                const row = await readRow(deps.runs, listed.id);
                if (!row || !ours(deps, row)) return;
                // A finished run's row that couldn't be removed then (or a Keep's mark): dropped
                // now, only as read here.
                if (row.done) {
                    await swapRow(deps, row, null).catch(() => {});
                    return;
                }
                // Nothing made to ask about: one with no uploads either goes; one with
                // reservations to let go (a finished run's stale version, or a version run that
                // ended mid-upload) and one already answered "delete" that waits for a folder are
                // settled quietly, never offered.
                if (!row.nodeIds.length && !row.uploadIds.length) {
                    await swapRow(deps, row, null).catch(() => {});
                    return;
                }
                if (!row.nodeIds.length || row.chosen === 'delete') quiet.push(row);
                else left.push(row);
            })
            .catch(() => {});
    }
    // Signed out while the rows were read: none of them is offered, or settled, for whoever is
    // signed in now (they were the session's that began this).
    if (!signedIn(deps)) return [];
    // In the background: the rows to offer come back now, never after the network.
    // Each start chained after the last, so two opens' rows are never settled at once.
    if (quiet.length) quietWork = quietWork.then(() => settleQuietly(deps, quiet, now));
    return left;
}

/* The background work of the interrupted rows asked for so far (tests wait for it). */
let quietWork: Promise<void> = Promise.resolve();
export function quietlySettled() {
    return quietWork;
}

async function settleQuietly(
    deps: Pick<SaveRunDeps, 'runs' | 'current' | 'exclusive' | 'account'> & Partial<SaveRunDeps>,
    rows: RunRow[],
    now: () => number,
) {
    for (const row of rows) {
        try {
            // Under the run's lock, as Keep and Delete are, or not at all now (held: a tab's Keep or
            // Delete of it under way, or the run live after all): asked again at the next open.
            await deps.exclusive(row.id, async () => {
                if (!(await stillSo(deps, row))) return;
                if (row.chosen === 'delete') await lookAgain(deps, row, now());
                else if (deps.abortUpload)
                    await settleUploads(
                        deps as Pick<SaveRunDeps, 'runs' | 'abortUpload' | 'current' | 'account'>,
                        row,
                    );
            });
        } catch {
            // No answer: asked again at the next open.
        }
    }
}

/*
 * An answered "delete" waiting for folders that may still land: only looked for. One found is
 * never deleted unasked, days later and perhaps filled since: the answer goes and the row is
 * offered again with what it holds. None found once CREATION_SETTLE_MS has passed: never made,
 * and the row goes.
 */
async function lookAgain(
    deps: Pick<SaveRunDeps, 'runs' | 'current' | 'account'> & Partial<SaveRunDeps>,
    row: RunRow,
    now: number,
) {
    if (!deps.lookFolder) return;
    let holds: number | null = null;
    let uncounted = false;
    for (const id of row.nodeIds) {
        const items = await deps.lookFolder(row.workspaceId, id);
        if (!signedIn(deps)) return;
        if (items === null) continue;
        holds ??= 0;
        // Found, its items not countable (in the Trash): never said to hold nothing.
        if (items === UNCOUNTED) uncounted = true;
        else holds += items;
    }
    if (holds !== null) {
        const { chosen: _answer, uncounted: _before, ...rest } = row;
        await swapRow(deps, row, { ...rest, holds, ...(uncounted ? { uncounted } : {}) });
        return;
    }
    const settled = (row.uncertain ?? []).every((held) => now - held.at >= CREATION_SETTLE_MS);
    if (settled) await swapRow(deps, row, null);
}

/* Still this session's (no sign-out since). */
function signedIn(deps: Pick<SaveRunDeps, 'current'>) {
    return deps.current();
}

/* Made by this session's account: only such a row is offered, settled, deleted or written. */
function ours(deps: Pick<SaveRunDeps, 'account'>, row: RunRow) {
    return deps.account !== null && row.account === deps.account;
}

/*
 * Before acting on a row read earlier, and again before writing it: still this session's, and the
 * row on disk still the one read (another open, or this one's clean-up, may have changed it).
 */
async function stillSo(deps: Pick<SaveRunDeps, 'runs' | 'current' | 'account'>, row: RunRow) {
    if (!signedIn(deps)) return false;
    const held = (await deps.runs.list()).find((each) => each.id === row.id);
    return held !== undefined && signedIn(deps) && ours(deps, held) && stable(held) === stable(row);
}
function stable(value: unknown): string {
    if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
    if (value && typeof value === 'object')
        return `{${Object.keys(value)
            .filter((key) => (value as Record<string, unknown>)[key] !== undefined)
            .sort()
            .map(
                (key) =>
                    `${JSON.stringify(key)}:${stable((value as Record<string, unknown>)[key])}`,
            )
            .join(',')}}`;
    return JSON.stringify(value);
}

/*
 * Deletes what an interrupted run made, as a cancel would have (cleanUp). A folder whose creation
 * the row still holds uncertain, and that isn't found, may still be made: the row stays, until a
 * later open finds it or CREATION_SETTLE_MS has passed since it was sent.
 */
export async function cleanUpInterrupted(
    deps: SaveRunDeps,
    row: RunRow,
): Promise<Cleanup | 'kept' | 'gone' | 'changed' | 'busy'> {
    // Under the run's own lock for the whole clean-up, or nothing (`busy`): the run is live (a tab
    // frozen with it held included), or another tab's Keep or Delete of it is under way.
    const done = await deps.exclusive(row.id, async () => {
        // From the row as the journal holds it now: kept in another tab, or already gone, or
        // changed since this snapshot was read (the person decides again).
        const held = await readRow(deps.runs, row.id);
        // Another account's is not this person's to delete: as if it weren't there.
        if (!held || !ours(deps, held)) return 'gone' as const;
        if (held.chosen === 'keep') return 'kept' as const;
        if (stable(held) !== stable(row)) return 'changed' as const;
        return cleanUpNow(deps, row);
    });
    return done ?? 'busy';
}

async function cleanUpNow(deps: SaveRunDeps, row: RunRow) {
    const now = deps.now?.() ?? Date.now();
    const mayExist = new Set(
        (row.uncertain ?? [])
            .filter((held) => now - held.at < CREATION_SETTLE_MS)
            .map((held) => held.id),
    );
    // The session this clean-up began in: after a sign-out it asks nothing more and writes nothing.
    const current = () => signedIn(deps);
    if (!current()) return 'left';
    const result = await cleanUp(deps, row, [], {
        mayExist,
        current,
        // Offered as a folder found since, with how many items it holds: the answer was for them all.
        everything: row.holds !== undefined || row.uncounted === true,
        onTrashed: async (trashed) => {
            const next = { ...row, trashed };
            if (await swapRow(deps, row, next)) row = next;
        },
    });
    // Kept only to wait for folders that may still land, all else done: the row names just those,
    // with the person's answer, and later opens only look for them (interruptedRuns).
    const waitingOn = result.onlyWaitingOn;
    if (result.cleanup === 'left' && waitingOn && current()) {
        const { holds: _seen, uncounted: _unseen, ...rest } = row;
        await swapRow(deps, row, {
            ...rest,
            nodeIds: waitingOn,
            uploadIds: [],
            uncertain: (row.uncertain ?? []).filter((held) => waitingOn.includes(held.id)),
            chosen: 'delete',
        }).catch(() => {});
    }
    return result.cleanup;
}

/* A nodeless row's uploads aborted; it goes once none is left without an answer. */
async function settleUploads(
    deps: Pick<SaveRunDeps, 'runs' | 'abortUpload' | 'current' | 'account'>,
    row: RunRow,
) {
    const left: string[] = [];
    for (const uploadId of row.uploadIds) {
        if (unsettledAbort(await deps.abortUpload(row.workspaceId, uploadId))) left.push(uploadId);
        if (!signedIn(deps)) return;
    }
    if (left.length === row.uploadIds.length) return;
    await swapRow(deps, row, left.length ? { ...row, uploadIds: left } : null).catch(() => {});
}

/*
 * "Keep what was made": an interrupted run's files and folders stay, and its
 * row is marked kept. Its open uploads are still asked to abort (they are not
 * files, only reserved room); one with no answer is left to the server, which
 * lets an open upload go once it expires, and one still finishing lands and
 * is kept, as asked.
 */
export async function keepInterrupted(
    deps: Pick<SaveRunDeps, 'abortUpload' | 'runs' | 'current' | 'exclusive' | 'account'>,
    row: RunRow,
): Promise<'kept' | 'not-recorded' | 'signed-out' | 'gone' | 'busy'> {
    // Under the run's own lock, or nothing (`busy`): the run is live, or another tab's Keep or
    // Delete of it is under way.
    const done = await deps.exclusive(row.id, async () => {
        // Signed out meanwhile: nothing more asked of the server or changed in that account's journal.
        const stillOn = () => signedIn(deps);
        if (!stillOn()) return 'signed-out' as const;
        // As the journal holds it now: a Delete another tab finished (gone), or a Keep already made.
        const held = await readRow(deps.runs, row.id);
        if (!held || !ours(deps, held)) return 'gone' as const;
        if (held.chosen === 'keep') return 'kept' as const;
        for (const uploadId of held.uploadIds) {
            if (!stillOn()) return 'signed-out' as const;
            await deps.abortUpload(held.workspaceId, uploadId);
        }
        // A mark, not a removal: a Delete chosen from an older snapshot finds it kept (the next
        // open drops it, as any `done` row). The journal refusing it twice: still offered.
        const kept: RunRow = { ...held, chosen: 'keep', done: true };
        for (let tries = 0; tries < 2; tries++) {
            if (!stillOn()) return 'signed-out' as const;
            try {
                if (await swapRow(deps, held, kept)) return 'kept' as const;
                break;
            } catch {
                // Asked again.
            }
        }
        return stillOn() ? ('not-recorded' as const) : ('signed-out' as const);
    });
    return done ?? 'busy';
}

/* The row as the journal holds it now. */
async function readRow(runs: RunJournal, id: string) {
    return (await runs.list()).find((row) => row.id === id);
}
