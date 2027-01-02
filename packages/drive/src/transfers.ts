import type {
    CryptoRequests,
    CryptoResults,
    NodeAttributes,
    NodeMetadata,
    PhotoDetails,
    UploadBytes,
    SignatureForm,
    UploadPartProgress,
    UploadPartResult,
} from '@hushos/crypto';
import {
    CHUNK_SIZE,
    CONTENT_SUITE,
    SIGNED_CONTENT_SUITE,
    chunkCount,
    ciphertextSize,
    contentLength,
    nameKey,
    PHOTO_ATTRIBUTE,
    wellFormed,
} from '@hushos/crypto/drive';
import { UNKNOWN_PHOTO } from '@hushos/crypto/photo-details';
import { ITEM_CHANGED, KEY_CHANGE_PENDING } from '@hushos/crypto/protocol';
import { newId as mintScopedId, type IdKind } from '@hushos/crypto/ids';
import type {
    CompletedNameInput,
    DriveApi,
    HashedPart,
    NodeView,
    PartUrl,
    UploadState,
    UploadView,
} from './api';
import { isBehind, isUnsent, KEY_CHANGE_GIVE_UP_MS, markUnsent } from './write-gate';
import type { DriveErrorCode } from './protocol';
import { DriveApiError, heldCode, LostAccessError, passing } from './api';
import { signedVersionOf, type DriveNode, type Rpc, type RpcOptions } from './client';
import {
    createCopyRoom,
    WAITS_FOR_COPIES,
    type CopiesHeld,
    type CopyHold,
    type CopyRoom,
} from './copy-room';
import { backoffDelay, nobodyAnswered, type Reach } from './reach';
import { createLateCancels, type LateCancelStore } from './late-cancels';
import {
    createSignedParts,
    partsHashed,
    refusalAsks,
    type PartAddress,
    type SignedParts,
} from './signed-uploads';
import { RECORD_UNSURE } from './trust';
import { holdFolder } from './walk-holds';
import { MAKING_ROOM, makingRoom } from './making-room';
import type { UploadFeed } from './upload-feed';
import type {
    IdSeeds,
    JournalEntry,
    QueuedEntry,
    UploadJournal,
    UploadMove,
    UploadOrigin,
    UploadSignatures,
} from './journal';

/*
 * The upload engine. One queue for the whole app, independent of any page: a
 * transfer keeps running when the person navigates. Encryption and the PUTs
 * happen in the crypto worker; this module decides what to do next, keeps the
 * state a UI renders, talks to the API, and keeps the journal that lets an
 * upload continue after a reload or a lock.
 *
 * State per upload is an explicit machine:
 *   queued -> preparing -> uploading <-> paused -> completing -> done
 *                                    \-> failed (retryable from the last good part)
 *                                    \-> cancelled
 * A restored upload starts paused and, until its file is attached again, cannot
 * move: one that had begun continues from its last acknowledged part, one that
 * was only waiting starts once it has its file. A copy of something shared has
 * no file on disk; its bytes sit in a stash the app keeps, and it resumes from
 * there on its own, or is reported lost when the stash is gone. A global pool
 * bounds parts in flight across every file, so a hundred small files do not
 * open a hundred connections; failed parts retry with jittered backoff. Each
 * part is encrypted, its digest journaled, then sent. While HushOS can't be
 * reached (reach.ts) nothing new is handed out and no try is counted: the queue
 * goes on by itself once it can.
 */

export type UploadStatus =
    | 'queued'
    | 'preparing'
    | 'uploading'
    | 'paused'
    | 'completing'
    | 'done'
    | 'failed'
    | 'cancelled';

export type UploadItem = {
    id: string;
    name: string;
    size: number;
    mime: string | null;
    parentId: string;
    parentName: string;
    status: UploadStatus;
    /*
     * While preparing: why it waits before anything is made (a family folder's
     * key change has not reached the folder yet). It carries on by itself.
     * Or MAKING_ROOM: its drive has none until earlier versions are cleared, and it asks again by itself.
     * While queued: a copy taken up again that only the person can make room for.
     */
    waitingFor?: string | null;
    /* While paused: its bytes are being opened or checked, after which it goes on by itself. */
    opening?: boolean;
    error: string | null;
    /* The server's reason when it refused, so the app can offer a way out (over-quota). */
    errorCode: DriveErrorCode | 'unavailable' | null;
    /* Bytes of ciphertext the store has acknowledged or is receiving. */
    loaded: number;
    total: number;
    bytesPerSecond: number;
    chunkCount: number;
    partsDone: number;
    startedAt: number | null;
    finishedAt: number | null;
    node: NodeView | null;
    /*
     * Once done: the version this upload published, by the id it was minted with. A completion
     * whose answer was lost (reconciled as published) has no `node`, and a listing read after it may
     * already show someone else's newer version; this id is the upload's own.
     */
    versionId?: string | null;
    /* Once done: the file it published or gave the version, known where `node` is not. */
    nodeId?: string | null;
    /*
     * Came back from the journal and has no file yet; `attachFile` continues it.
     * On a failed upload: there is no file to retry with (a lost copy).
     */
    needsFile: boolean;
    /* Bytes this device can reopen itself: a kept file handle or a stash; `resume` uses them. */
    hasHandle: boolean;
    origin: UploadOrigin;
    /* Into a folder in someone else's drive (TransferManagerOptions.inShare): its owner's room, not this account's. */
    shared?: boolean;
    /* A move between the person's workspaces: the file this is a copy of (UploadMove). */
    move?: UploadMove | null;
    /*
     * A produced new version that found someone else's version current (errorCode `stale`):
     * nothing was published, and this is the version that is current now, for the save's
     * choices (Save on top, Save as a copy, Open theirs).
     */
    /*
     * `released`: whether the server confirmed the reservation let go (the abort answered); when
     * it didn't, a save run keeps the upload's id until it does.
     */
    stale?: { currentVersionId: string | null; released?: boolean } | null;
};

export type TransfersState = {
    uploads: UploadItem[];
    active: number;
    bytesPerSecond: number;
};

/*
 * Bytes held in memory rather than a file on disk: a saved copy, or one
 * reopened from its sealed stash. They are never wrapped in a Blob, since
 * Chrome can page a large Blob to its profile directory, which would put the
 * plaintext on disk. The first time the upload reads them they move to the
 * crypto worker (transferred, not copied), and the parts here are detached.
 */
export type MemoryFile = {
    kind: 'memory';
    name: string;
    size: number;
    type: string;
    lastModified: number;
    /* The bytes, in any number of pieces; their lengths add up to `size`. Empty for a feed. */
    parts: Uint8Array[];
    /* A ready thumbnail (a copy keeps its source's): nothing renders one from memory. */
    thumbnail?: Uint8Array | null;
    /*
     * The bytes arrive while the upload runs instead (a produced result too large to hold, see
     * upload-feed.ts): taken in order as the store makes room, never all held at once. Read once:
     * an upload that must start over after taking any of it fails rather than send it again.
     */
    feed?: UploadFeed;
};
export type UploadFile = File | MemoryFile;

export function inMemory(file: UploadFile): file is MemoryFile {
    return (file as MemoryFile).kind === 'memory';
}

export type EnqueueInput = {
    file: UploadFile;
    parent: DriveNode;
    /* Replace this file's content with a new version instead of creating a node. */
    replaces?: DriveNode;
    /* The name the file takes in Drive when it differs from the file's own ("keep both"). */
    name?: string;
    handle?: FileSystemFileHandle;
    /* A copy of something shared, rather than a file the person holds. */
    origin?: UploadOrigin;
    /*
     * The statements a copy's metadata and version are signed with, by where
     * it came from (see signatureFormFor in ./trust); ordinary when absent.
     */
    signAs?: UploadSignatures;
    /* The stash the app wrote this upload's bytes to, so a reload can reopen them. */
    stash?: string;
    /* The room its bytes were read in (roomForCopy), let go of once they count as the upload's. */
    room?: Pick<CopyRoom, 'release'>;
    /* A move: the file this one is a re-encrypted copy of. */
    move?: UploadMove;
    /*
     * The attributes the new file's record carries (a copy's or a move's are
     * its source's). Absent: a replacement's "keep both" copy takes the
     * replaced file's, anything else has none.
     */
    attributes?: NodeAttributes;
    /*
     * A move or a save of the same bytes from another drive: what this account itself sealed of them
     * there (the client's photoOf), never what anyone else did. Fills in only what can't be read from
     * the bytes, and never the place, the pair or the hash.
     */
    photo?: PhotoDetails;
    /*
     * A result a tool or an editor produced (the save path, ./save-runs.ts), uploaded from
     * memory. It is never journaled, so it never resumes: an interrupted one is lost and its
     * run cleans up. As a new version it never becomes a conflict copy: a version race fails it
     * `stale`. As a new file, a key change that moved under it is attached under its own name.
     */
    produced?: Produced;
};

export type Produced = {
    /*
     * For a new version (with `replaces`): the version the work started from, checked by the
     * server at begin and at completion (never against the file as this device holds it).
     */
    startedFrom?: string | null;
    /*
     * For a new version saved from an editor (docs/editing-design.md section 3): its editing
     * session, and the session's own version this save amends (null: a new version). The server
     * refuses an amend `stale` unless that version is still current, this account's, made in this
     * session within the hour; one it refuses for that (`amendRefused`) is saved as a new version.
     */
    editSession?: { id: string; amends: string | null };
    /*
     * The server's ids once begin lands, before any byte is sent: the run's journal row keeps
     * them, so a closed tab's next open can abort the upload and delete a node it published.
     */
    onBegun?: (ids: {
        workspaceId: string;
        uploadId: string;
        nodeId: string;
        versionId: string;
    }) => void;
    /*
     * A new file a key change moved under is attached as a node of its own: its id, before the
     * attach is sent, so a lost answer or a closed tab still leaves the run's row naming the node
     * that may be published. Awaited; a rejection stops the attach (the run is stopping).
     */
    onAttach?: (ids: { workspaceId: string; nodeId: string }) => Promise<void> | void;
    /* The attach `onAttach` recorded was kept back unsent (the write gate): what it recorded goes. */
    onAttachUnsent?: (ids: { workspaceId: string; nodeId: string }) => void;
    /*
     * Awaited before the completion is sent: the run's row naming this upload must be on disk
     * before anything is published. A rejection fails the upload (its run stops and cleans up).
     */
    beforeComplete?: () => Promise<void>;
    /* The completion `beforeComplete` recorded was never sent (refused, or stopped at dispatch). */
    onCompleteUnsent?: () => void;
};

/* A produced new version whose file moved on to `currentVersionId` (UploadItem.stale). */
/* A produced version whose begin was refused for its key alone, again after looking it up afresh. */
const KEY_MOVED = 'This file’s keys changed while it was saving. Try again.';

export class StaleVersionError extends Error {
    constructor(readonly currentVersionId: string | null) {
        super('Someone saved a newer version, so this one wasn’t saved.');
        this.name = 'StaleVersionError';
    }
}

/* Where the app keeps the bytes of uploads that have no file on disk, by name. */
/* The stash's bytes are gone or won't open (not merely unreachable for now): the upload is lost. */
export class StashGone extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'StashGone';
    }
}

export type UploadStash = {
    /*
     * Reopens stashed bytes as the file the journal describes. Rejects with
     * StashGone when they are gone or won't open; any other rejection (a lock,
     * a busy disk) leaves the stash for a later try.
     */
    open(name: string, file: JournalEntry['file']): Promise<UploadFile>;
    remove(name: string): Promise<void>;
    /* Drops every stash not named in `keep`, for stashes whose upload finished without cleanup. */
    sweep?(keep: Set<string>): Promise<void>;
};

/*
 * Which session of the account uploads are for (the app's device session): `open` is false
 * from a sign-out until the next sign-in, and `generation` moves on at every sign-out, so work
 * that began before one (a copy still reading its bytes) can be told apart from work after.
 */
export type UploadSession = { open(): boolean; generation(): number };

/* An enqueue refused because the person signed out of this browser after it began. */
export class SignedOutError extends Error {
    constructor() {
        super('You signed out of this browser, so this wasn’t added.');
        this.name = 'SignedOutError';
    }
}

/*
 * A file up to this is read once before it is sent, for its hash; a picture whole into memory, so that its
 * details are of the same bytes. A larger one starts at once and has neither: its hash comes with the seal
 * at completion (docs/photos-design.md, "The fingerprint of large files").
 */
export const PHOTO_READ_MAX = 64 * 1024 * 1024;

/* What rendering a file's thumbnail gives: a WebP, and a video's length, each null where there is none. */
export type Rendered = { picture: Blob | null; lengthMs: number | null };
/* What a file's own bytes say of it, without the hash; with no `bytes`, only what kind of file it is. */
export type ReadPhoto = (
    file: { name: string; type: string },
    bytes: Uint8Array[] | null,
) => Promise<Omit<PhotoDetails, 'fingerprint'>>;

/*
 * What a new version is owed that landed, or may have, without its record: its `photo` value, sealed for
 * that version. Until it is in (the client's payPhoto) the record has that of the bytes before.
 */
export type OwedPhoto = {
    workspaceId: string;
    nodeId: string;
    parentId: string | null;
    versionId: string;
    photo: string;
    /* Until when its version may still be published, by the server alone too; null where its completion says it. */
    landsBy?: string | null;
};
export type OwedPhotos = {
    /* Beside what versions before it are owed, which may land yet. Throws where it can't be kept. */
    add(owed: OwedPhoto): void;
    /* Its version may be published until then, where it is owed anything. Throws nothing. */
    lasts(versionId: string, landsBy: string): void;
    /* It won't land. */
    drop(versionId: string): void;
    /* Its version landed with its record: nothing noted for the file before it can land any more. */
    paid(owed: OwedPhoto): void;
    has(nodeId: string): boolean;
};

export type TransferManagerOptions = {
    rpc: Rpc;
    /* Without one, every new file's record says of its photo that nothing is known but its hash. */
    readPhoto?: ReadPhoto;
    /*
     * A replaced file's record with its new version's `photo` value, for the completion (the client's
     * sealPhotoRecord). Undefined where it can't be sealed; without this one no new version brings one.
     */
    sealPhotoRecord?: (
        node: DriveNode,
        photo: string,
        version: Pick<NodeMetadata, 'size' | 'modified'>,
    ) => Promise<CompletedNameInput | undefined>;
    /* Whether a file's record says when or where its photo was taken and its new bytes don't (the client's). */
    takesOut?: (node: DriveNode, said: Omit<PhotoDetails, 'fingerprint'>) => Promise<boolean>;
    owedPhotos?: OwedPhotos;
    /*
     * Whether new files are written in suite 4, every part of them signed for: the account's keys can, and the server
     * takes them. Asked for each as it begins, which it then stays. Without it, never. `md5`: the store checks parts by
     * theirs as well.
     */
    signsParts?: () => Promise<{ md5: boolean } | null>;
    /* Where cancels nobody answered outlast the page (late-cancels.ts). */
    lateCancels?: LateCancelStore;
    /* An upload in suite 4 that was cancelled had become a file before the server heard of it: once for each. */
    onCancelledTooLate?: () => void;
    /*
     * What an upload into `workspaceId` waits for before anything is allocated, held or sealed for
     * it: that workspace's own client ready to write there (DriveClient.ready: the server's
     * workspace and the identity open in the worker), refusing when the server confirmed another
     * drive than the one the upload was queued into. Without it, nothing.
     */
    writable?: (workspaceId: string) => Promise<void>;
    api: DriveApi;
    /*
     * Sends one write of `api` (the write gate's `dispatch`) with `beforeSend` run once the gate has
     * admitted it, right before it leaves. Without it, `beforeSend` runs right before the call.
     */
    dispatch?: <T>(
        beforeSend: () => Promise<void>,
        send: () => Promise<T>,
        how: { check: () => void },
    ) => Promise<T>;
    journal?: UploadJournal;
    /* Without one, every enqueue is taken (tests, and pages with no account). */
    session?: UploadSession;
    stash?: UploadStash;
    /* How many bytes of copies this tab may hold at once (copy-room.ts); no bound without it. */
    copyRoom?: number;
    /*
     * Opens the keys a restored upload needs, parents first, and returns the parent
     * folder (and the file being replaced) as nodes. The app implements it with
     * the Drive client; the engine never lists folders itself. A queued entry has
     * no keys yet and only needs its parent (and the file it replaces) looked up.
     */
    /*
     * `fresh`: asked of the server now, never a listing another upload fetched moments ago
     * (a version race is told from a key change by what the server holds now). `since`: a listing
     * fetched at or after that time will do. `unopened`: a begun new file's own key no longer
     * opens, since its folder's key changed after it was journaled; the folder itself is answered.
     */
    openNodes?: (
        entry: JournalEntry | QueuedEntry,
        options?: { fresh?: boolean; since?: number },
    ) => Promise<{ parent: DriveNode; replaces?: DriveNode; unopened?: boolean }>;
    /*
     * A file queued to replace another, brought back by a row that does not say which version was
     * chosen (QueuedEntry.expectedVersionId): the person is asked again, over the file of its name
     * that is in the folder now (`over`, of `childrenNow`), and the answer is for that file and
     * version alone. `keep` goes beside it under that name; null drops the upload.
     */
    askReplace?: (over: {
        name: string;
        parent: DriveNode;
        over: DriveNode;
        children: DriveNode[];
    }) => Promise<'replace' | { keep: string } | null>;
    childrenNow?: (folder: DriveNode) => Promise<DriveNode[]>;
    /*
     * Whether a folder is in someone else's drive, reached through a share. Its owner may have
     * ended the share, turned it into a viewer's or changed the folder's key since it was listed,
     * so each upload there looks the folder up (openNodes, which throws when it may not be written
     * now) right before anything is sealed for it, and one the server refuses for a key that moved
     * waits the key change out.
     */
    inShare?: (target: { workspaceId: string }) => boolean;
    /* What a failed upload says instead of the error's own message; null for that. */
    failureWords?: (error: unknown, item: UploadItem) => string | null;
    /*
     * Why nothing may be written into `target` now, or null: asked again at
     * prepare, right before a node or a content key is made, since a family
     * folder's key change can land after a file was queued (adding to a folder
     * the walk has not reached is refused: docs/groups-server.md 8). A refused
     * folder is looked up again (openNodes) before the answer stands, so a
     * walk that has reached it since lets the upload go. A refusal fails the
     * upload with that sentence; nothing retries it on its own.
     */
    refuseWrite?: (target: DriveNode) => string | null;
    /*
     * Whether a refusal of `target` is only a key change still walking its
     * family folder (docs/groups-server.md 8, decision D9): then the upload
     * waits, looking the folder up again every `keyChangeRecheckMs`, and goes
     * once the walk has re-keyed it (its key epoch at the walk's target) or
     * the walk is over. Any other refusal fails the upload as before.
     */
    waitsForKeyChange?: (target: DriveNode) => boolean;
    keyChangeRecheckMs?: number;
    /*
     * One pause while an upload waits out a family folder's key change: between
     * looks at a folder the app knows is waiting, and after the server refused
     * a begin or an attach (409 rotating: the walk had not reached `target`,
     * which the app may not have heard of yet). The app learns of the run, and
     * of its end, and lets this device's own background walk join it; then it
     * resolves, and the engine looks the folder (and the file it replaces) up
     * again and seals the upload afresh under the keys it finds. `attempt`
     * counts this upload's pauses from 1, for the app's backoff. Without it
     * the engine waits `keyChangeRecheckMs` between looks.
     */
    keyChangePause?: (target: DriveNode, attempt: number) => Promise<void>;
    /*
     * Resolves once a key change this tab itself is making lets writes into `workspaceId` through,
     * however it ended (DriveClient.keysSettled): what `writable` refuses for it waits for, as for a
     * walk, without a slot.
     */
    keysSettled?: (workspaceId: string) => Promise<void>;
    /* How long an upload waits out a key change before it fails and says so (30 minutes). */
    keyChangeGiveUpMs?: number;
    /* Called once a version is published; the app invalidates its folder listing. */
    onPublished?: (node: NodeView, parentId: string) => void;
    /*
     * Renders a thumbnail for a file: a WebP of at most 64 KiB, or null when the
     * type has none. Started when the upload starts and awaited before begin,
     * because the worker seals it into the object as its trailer and the
     * envelope and the declared size must be final before a byte leaves. A video
     * is open for it, so it says how long that is too, with or without a picture.
     */
    thumbnail?: (file: File, mime: string | null) => Promise<Rendered | null>;
    onEvent?: (event: {
        type: 'started' | 'done' | 'failed' | 'cancelled' | 'locked' | 'restored' | 'lost';
        item: UploadItem;
    }) => void;
    maxPartsInFlight?: number;
    maxActiveFiles?: number;
    maxAttempts?: number;
    now?: () => number;
    /* The jitter behind retry backoff; tests pin it so a retry cannot land early by chance. */
    random?: () => number;
    /* Whether HushOS answers this device (reach.ts): while it doesn't, uploads wait and no try is spent. */
    reach: Reach;
    /* Mints an id and its seed in a workspace; @hushos/crypto's newId unless a test pins it. */
    newId?: (kind: IdKind, workspaceId: string) => Promise<{ id: string; seed: string }>;
    /*
     * Holds an upload for this tab while its rows are on disk. The journal and the stash are the
     * device's, read by every tab: without a hold, a second tab opening Drive restored an upload
     * the first was still sending, and with stashed bytes sent it again, a second file. `held`
     * is false when another tab has it; `release` lets it go. With `wait`, it is asked for until
     * the other tab lets go or closes, and `held` is false only once `wait` is aborted. Without a
     * claim, every tab restores all.
     */
    claim?: (id: string, wait?: AbortSignal) => { held: Promise<boolean>; release: () => void };
};

type Internal = {
    item: UploadItem;
    /* Lets go of this tab's hold on it (TransferManagerOptions.claim), once its rows are gone. */
    release: (() => void) | null;
    /* This tab holds it (always, without a claim): nothing is begun or published for it otherwise. */
    held: boolean;
    /* What it sends. After a reload only once proven the file it was (attachFile): until then `unverified`. */
    file: UploadFile | null;
    /* The file chosen again for it, not yet proven; kept by a check that failed, for Retry to check again. */
    unverified: UploadFile | null;
    /* The one being checked now. */
    checking: UploadFile | null;
    /* Its stash is being opened, or waits for the room to be: once at a time. */
    opening: boolean;
    /* For a replacement: the version it was chosen to replace; undefined when the journal doesn't say. */
    expected: string | null | undefined;
    /* An in-memory file's bytes, once moved to the worker: the id they are read by there. */
    sourceId: string | null;
    attaching: Promise<string> | null;
    handle: FileSystemFileHandle | null;
    parent: DriveNode | null;
    replaces: DriveNode | undefined;
    /* Empty until minted in the folder's workspace at prepare (see mintIds). */
    nodeId: string;
    versionId: string;
    objectId: string;
    /* The seeds the ids were derived from, sent with begin; null until minted. */
    seeds: IdSeeds | null;
    signAs: UploadSignatures;
    /* What the new node's record carries beside the name (EnqueueInput.attributes); journaled. */
    attributes: NodeAttributes | undefined;
    /* What its source's `photo` value said (EnqueueInput.photo); not kept over a reload. */
    source: PhotoDetails | undefined;
    /* An in-memory file's details, read before its bytes move to the worker. */
    details: Omit<PhotoDetails, 'fingerprint'> | undefined;
    /* Its record's sealed `photo` value and the checks its chunks must give (JournalEntry). */
    photo: string | null | undefined;
    checks: string[] | undefined;
    /* The worker hashes it as it is encrypted (driveUploadPrepare's `hash`). */
    hashing: boolean;
    /*
     * What the record sent with its completion says (recordAtEnd), kept since prepare; null where none
     * goes: a file whose first record says it all, or one taken up again after a reload.
     */
    ending: { details: Omit<PhotoDetails, 'fingerprint'>; metadata: NodeMetadata } | null;
    /* A new version that says no more when or where the photo was taken, as the record does (`takesOut`). */
    removes: boolean;
    /* What a new version is owed should it land without its record; known once its bytes are in. */
    owed: OwedPhoto | null;
    /* It changed while it was sent: its record says so little that no change can make it wrong. */
    changing: boolean;
    uploadId: string | null;
    keyEpoch: number;
    /* The journal row, once begin has succeeded; null before, and for finished uploads. */
    entry: JournalEntry | null;
    /* The queued row, from enqueue until the upload is settled; the only row a waiting file has. */
    queued: QueuedEntry | null;
    stash: string | null;
    /* The thumbnail in flight (a render, or an in-memory file's own), started with the upload, and a video's length. */
    thumbnail: Promise<{ picture: Uint8Array | null; lengthMs: number | null }> | null;
    /* Whether the worker currently holds this upload's content key. */
    prepared: boolean;
    /* Preparation is under way: a pause holds the file afterwards, a resume must not start it twice. */
    preparing: boolean;
    parts: Map<number, { etag: string; bytes: number }>;
    digests: Map<number, string>;
    urls: Map<number, PartAddress>;
    /* In suite 4, once it is begun: where its parts' addresses come from. */
    signed: SignedParts | null;
    /* A file of one part is sealed before it begins: what came of that, until the part is sent. */
    ahead: CryptoResults['driveUploadEncrypt'] | null;
    /*
     * Nothing of it goes on, and it is to begin again, but whether the server let go of it isn't known: no Retry sends
     * more of it, or begins anew before that is.
     */
    endsFirst: boolean;
    /* It was published, and its row isn't what was sent (landedAs): a Retry begins anew beside it. */
    spoiled: boolean;
    /* How often it began again at the server's word, without the person's. */
    anews: number;
    /* Another file than the one it was begun with, chosen for it since. */
    chosen: UploadFile | null;
    /* Being finished without its file (`finishAlone`). */
    alone: Promise<unknown> | null;
    /* It is written down that it may become a file with nobody here (`mayLand`). */
    landing: { generation: number; done: boolean; work: Promise<void> } | null;
    inFlight: Map<number, { loaded: number; total: number }>;
    attempts: Map<number, number>;
    /* Parts nobody answered for, each until it is known how HushOS stands: not handed out meanwhile. */
    unanswered: Map<number, object>;
    completedBytes: number;
    fetchingUrls: Promise<void> | null;
    backoff: Set<ReturnType<typeof setTimeout>>;
    /* Wakes what waits before asking the server again, to look at what became of the upload (`wake`). */
    wakes: Set<() => void>;
    /* It waited out an outage: what the server let go of meanwhile starts over by itself, once. */
    outlasted: boolean;
    /*
     * Until when the server asked for a rest before it hands out more addresses: nobody asks it for one
     * before, nor is that a try, however often it is paused and goes on meanwhile.
     */
    addressesHeldUntil: number;
    addressesRest: ReturnType<typeof setTimeout> | null;
    /* Being asked what became of it after one (`endedMeanwhile`). */
    settling: Promise<boolean> | null;
    /* A begin of these ids had no answer, so the server may hold them already. */
    unheard: boolean;
    /* Its completion was sent: it may be a file, whatever was heard of it. */
    finishAsked: boolean;
    generation: number;
    /* The session it was queued in (options.session's generation): nothing is sent for it once that ends. */
    session?: number;
    /* Its reservation's abort was sent (a cancel's, or a sign-out's release). */
    released?: boolean;
    /*
     * Look the folder (and the file replaced) up again before sealing: the
     * snapshot held may be under keys a key change has replaced since (after
     * a 409 rotating, or on a retry).
     */
    lookAgain: boolean;
    /* Pauses waiting out a key change in this attempt, and when the first began; null when not waiting. */
    keyChangePauses: number;
    keyChangeSince: number | null;
    /* In a pause between looks, or until it asks for room again: the only part of such a wait that holds no slot. */
    pausing: boolean;
    /* A produced result (EnqueueInput.produced): never journaled, a version race is `stale`. */
    produced: Produced | null;
    /*
     * A fed file's progress (MemoryFile.feed): bytes moved to the worker (`appended`), asked to be
     * let go of there once stored (`trimming`) and confirmed let go of (`trimmed`, from the worker's
     * answer), and whether the producer ended with every byte (`complete`). `room` wakes the feed's
     * pump when a confirmed trim makes room.
     */
    stream: {
        appended: number;
        trimming: number;
        trimmed: number;
        complete: boolean;
        room: (() => void) | null;
    } | null;
};

/*
 * What an upload signs when nothing says otherwise: ordinary for a file the
 * person holds; for a copy journaled before copies said how to sign, re-sealed,
 * as every copy was then.
 */
function signaturesOf(origin: UploadOrigin, signAs: UploadSignatures | undefined) {
    if (signAs) return signAs;
    const form: SignatureForm = origin === 'copy' ? 'resealed' : 'ordinary';
    return { metadata: form, version: form };
}

/*
 * Attributes to carry, or undefined for none: `{}` is none, as sealMetadata writes it. Never the sealed
 * `photo` value: it is about its own object's bytes, which these aren't, and a cleaned copy that took it
 * along would go on naming the place that was removed.
 */
function attributesOf(attributes: NodeAttributes | undefined) {
    const { [PHOTO_ATTRIBUTE]: _, ...others } = attributes ?? {};
    return Object.keys(others).length ? others : undefined;
}

function withPhoto(metadata: NodeMetadata, photo: string): NodeMetadata {
    return { ...metadata, attributes: { ...metadata.attributes, [PHOTO_ATTRIBUTE]: photo } };
}

/* What the bytes say, and from the source's value over the same bytes what they weren't read for. */
function photoOf(
    read: Omit<PhotoDetails, 'fingerprint'>,
    source: PhotoDetails | undefined,
): Omit<PhotoDetails, 'fingerprint'> {
    if (!source) return read;
    return {
        kind: read.kind === 'unknown' ? source.kind : read.kind,
        edited: read.edited || source.edited,
        taken: read.taken.state === 'unknown' ? source.taken : read.taken,
        // Never the source's: whoever could write there may have said there is none where there is one.
        place: read.place,
        lengthMs: read.lengthMs ?? source.lengthMs,
        // Nor its pair, which names a file of the folder it left.
        pair: read.pair,
    };
}

/* Every upload lands in its folder's workspace: the owner's, for a folder shared with an editor. */
function workspaceOf(u: Internal) {
    const workspaceId =
        u.parent?.workspaceId ??
        u.replaces?.workspaceId ??
        u.entry?.workspaceId ??
        u.queued?.workspaceId;
    if (!workspaceId) throw new Error('This upload has no folder.');
    return workspaceId;
}

/* How long a produced version waits for `writable` before it looks whether its file moved on. */
const STALE_LOOK_MS = 1_000;
/* How often an upload waiting for a family folder's key change looks the folder up again. */
const KEY_CHANGE_RECHECK_MS = 5_000;
export const KEY_CHANGE_GAVE_UP =
    'This folder is being updated, so this wasn’t uploaded. Retry later.';

/* The server refused because a family folder's key change has not reached the folder (or the file). */
function isRotating(error: unknown) {
    return error instanceof DriveApiError && error.code === 'rotating';
}
/*
 * The crypto worker refused to write under a family folder key a key change
 * has not reached yet (design 2.10): a wait, like the server's 409 `rotating`,
 * even when the server says nothing of one.
 */
function isKeyChangePending(error: unknown) {
    return error instanceof Error && error.message === KEY_CHANGE_PENDING;
}
const pendingKeyChange = () => new DriveApiError(KEY_CHANGE_PENDING, 'rotating', 409);
/*
 * The crypto worker holds another key for the folder or the file than the one asked for: a listing
 * opened it since the look. Nothing was sealed; it is looked up afresh, within the same wait.
 */
function isItemChanged(error: unknown) {
    return error instanceof Error && error.message === ITEM_CHANGED;
}
/*
 * What a cancel's answer says of an upload: that nothing of it is left and nothing will come of it, that it is a file,
 * that it is about to be one, that it can't be told (this person may not ask), or nothing, where nobody answered.
 */
type CancelAnswer = 'over' | 'there' | 'finishing' | 'refused' | 'unheard';
function cancelAnswer(failure: unknown): CancelAnswer {
    if (!(failure instanceof DriveApiError)) return 'unheard';
    if (failure.status === 404) return 'over';
    const { upload } = (failure.data ?? {}) as { upload?: unknown };
    if (failure.status === 409 && upload === 'completed') return 'there';
    if (failure.status === 409 && upload === 'completing') return 'finishing';
    return abortSettled(failure) ? 'refused' : 'unheard';
}
/* What that is to a late cancel: one the server is making a file of by now is asked about again, until it is one. */
const heardAs = (answer: CancelAnswer) =>
    answer === 'there' ? 'there' : answer === 'over' || answer === 'refused' ? 'over' : null;
/* The server finishes one by itself once it is signed and whole, so it may become a file with nobody here. */
const inSuite4 = (u: Internal) =>
    u.signed !== null || u.entry?.contentSuite === SIGNED_CONTENT_SUITE;
/* A refusal that settles an upload: gone, no longer this person's, or (an abort's) finished. */
function abortSettled(failure: unknown) {
    if (!(failure instanceof DriveApiError)) return false;
    // A family manager's pause refused it: nothing ended, and the reservation stays.
    if (failure.status === 403 && heldCode(failure.code, failure.message)) return false;
    // A session the server no longer knows (401) says nothing of the upload: not settled.
    if ([403, 404].includes(failure.status)) return true;
    return (
        failure.status === 409 &&
        (failure.data as { upload?: string } | undefined)?.upload === 'completed'
    );
}
/*
 * A re-look (openNodes) must answer for the folder, and the file replaced, the upload was queued
 * for, in their workspace: one naming another (a server answering a key change's re-listing with
 * some other folder) never becomes the upload's destination, sealed for its members.
 */
export const DESTINATION_CHANGED =
    'HushOS answered with a different folder, so nothing was uploaded.';
function sameDestination(
    row: JournalEntry | QueuedEntry,
    looked: { parent: DriveNode; replaces?: DriveNode; unopened?: boolean },
) {
    const replacesId = 'replacesId' in row ? row.replacesId : row.newNode ? null : row.nodeId;
    if (looked.parent.id !== row.parentId || looked.parent.workspaceId !== row.workspaceId)
        throw new Error(DESTINATION_CHANGED);
    if (
        looked.replaces &&
        (looked.replaces.id !== replacesId || looked.replaces.workspaceId !== row.workspaceId)
    )
        throw new Error(DESTINATION_CHANGED);
    return looked;
}
/* The server refused envelopes under a key epoch that is no longer the node's (or its parent's). */
function isStale(error: unknown) {
    return error instanceof DriveApiError && error.code === 'stale';
}
/*
 * A refusal about the file a move takes from its place, never about the keys of the folder it goes
 * to: `true`, it is over, since the file changed since it was listed or isn't this person's to move out;
 * `busy`, only another upload of it is in the way, and the same move can be made once that has ended.
 */
function moveRefused(error: unknown) {
    if (!isStale(error)) return undefined;
    const why = ((error as DriveApiError).data as { move?: true | string } | undefined)?.move;
    return why === undefined || why === 'busy' ? why : true;
}
/* A new version that waited out a key change, while someone else's version became current. */
/* A replacement brought back after a reload whose file left its folder, or whose chosen version isn't known. */
export const REPLACED_GONE = 'The file this was going to replace is gone.';
export const CHOOSE_AGAIN = 'A file with this name is already there. Add it again to choose.';
export const VERSION_MOVED =
    'This file changed before it was uploaded. Upload it again to replace the newer version.';

/*
 * An upload's object before the worker has prepared it: suite 3's padded size
 * and chunk count for a file of `size` bytes with a thumbnail trailer of
 * `thumbnailBytes` (0 until the render is known). Prepare replaces both with
 * what it sealed; a journaled upload knows its trailer from the start.
 */
export function plannedSize(size: number, thumbnailBytes: number) {
    return ciphertextSize(CONTENT_SUITE, size, thumbnailBytes);
}
export function plannedChunks(size: number, thumbnailBytes: number) {
    return chunkCount(contentLength(CONTENT_SUITE, size, thumbnailBytes));
}
/*
 * An upload's progress in the file's own bytes. What is sent is the padded
 * object (tags, padding, the thumbnail trailer), so `loaded` of `total` runs
 * past the file's size; shown to a person, it is scaled back to the file.
 */
export function fileProgress(item: Pick<UploadItem, 'size' | 'loaded' | 'total'>) {
    if (item.total <= 0) return { loaded: 0, total: item.size };
    const share = Math.min(1, Math.max(0, item.loaded / item.total));
    return { loaded: Math.round(item.size * share), total: item.size };
}

/* The thumbnail's length from its sealed trailer, which carries a 16-byte tag. */
function thumbnailBytesOf(trailer: Uint8Array | null | undefined) {
    return trailer && trailer.length > 16 ? trailer.length - 16 : 0;
}
/*
 * Whether a begun upload may be a file by now, whatever this device heard of it. An older row doesn't
 * say whether finishing was asked: a copy, which would go again by itself, counts as one that may be.
 */
function mayHaveFinished({ finishAsked, origin }: JournalEntry) {
    return finishAsked ?? onlyHere(origin ?? 'file');
}

function isConflicted(error: unknown) {
    return (
        error instanceof DriveApiError &&
        error.code === 'conflict' &&
        typeof error.data === 'object' &&
        error.data !== null &&
        (error.data as { conflicted?: boolean }).conflicted === true
    );
}

/* "report.pdf" becomes "report (conflict copy).pdf". */
export function conflictCopyName(name: string) {
    const dot = name.lastIndexOf('.');
    const stem = dot > 0 ? name.slice(0, dot) : name;
    const extension = dot > 0 ? name.slice(dot) : '';
    return `${stem} (conflict copy)${extension}`;
}

/* A worker rejection means the device locked: the keys are gone until unlock. */
function isLockError(error: unknown) {
    return error instanceof Error && /locked/i.test(error.message);
}

/*
 * The device locked while an upload waited to ask the server again: what it was preparing went with the
 * worker, whatever the answer would have been. Said of that upload alone, for this may be heard late.
 */
class KeysGone extends Error {
    constructor() {
        super('This device was locked.');
    }
}
/* The server may hold these ids from a begin whose answer never came, sealed otherwise: fresh ones. */
class BeginAfresh extends Error {}

/* An attach the write gate kept back, unsent, while the feed was behind: made again once it caught up. */
class AttachKeptBack extends Error {}

/* What an upload another tab took up says here. */
const HELD_ELSEWHERE = 'Another tab is already sending this file.';

/* What the worker (or the engine) says when an in-memory upload's bytes are not there to read. */
const SOURCE_GONE = 'This upload’s bytes are no longer on this device.';
function isSourceGone(error: unknown) {
    return error instanceof Error && error.message.includes('no longer on this device');
}

/* Bytes that are only in this page (a copy of something shared, or a tool's result): no file to ask for again. */
function onlyHere(origin: UploadOrigin) {
    return origin === 'copy' || origin === 'result';
}

/* Whether an in-memory file's parts were moved away already (to a worker since lost), or its feed read. */
function detached(file: MemoryFile) {
    if (file.feed) return file.feed.started;
    return file.parts.reduce((total, part) => total + part.byteLength, 0) !== file.size;
}

/*
 * Buffers a feed's pieces already moved to the worker: a piece is moved whole (transferred), so one
 * that is a view onto a larger buffer, or onto one an earlier piece moved, is copied first, as
 * ownedParts does for the save path. Moving the whole would detach bytes another piece still holds.
 */
const fedBuffers = new WeakSet<ArrayBufferLike>();
function ownedPiece(bytes: Uint8Array) {
    const whole =
        bytes.buffer instanceof ArrayBuffer &&
        bytes.byteOffset === 0 &&
        bytes.byteLength === bytes.buffer.byteLength &&
        !fedBuffers.has(bytes.buffer);
    const owned = whole ? bytes : bytes.slice();
    fedBuffers.add(owned.buffer);
    return owned;
}

/*
 * How far ahead of the store a fed file's bytes may be in the worker: four chunks, so four parts
 * can go at once (the engine's own cap on parts in flight), and no more is held.
 */
export const FEED_WINDOW_BYTES = 4 * CHUNK_SIZE;
/* What a fed file says when it would have to be read again from its start. */
export const FEED_RESTART = 'This couldn’t be restarted. Start it again.';

/*
 * Whether the server refused the record sent with a completion, and not the upload, which it has ended
 * by then: `invalid` with 409 is a file that didn't arrive whole, and asking again would only hear
 * that the upload was cancelled.
 */
const refusedRecord = (error: unknown) =>
    error instanceof DriveApiError &&
    error.status !== 409 &&
    (error.code === 'bad-signature' || error.code === 'invalid');

const AT_ONCE = { unanswered: false, waitMs: 0 };
const hashedPart = (
    partNumber: number,
    { digest: sha256, md5 }: CryptoResults['driveUploadEncrypt'],
): HashedPart => ({ partNumber, sha256, ...(md5 !== undefined && { md5 }) });
const NOT_WHOLE = 'This didn’t upload whole. Try again.';

/* How long sign-out waits for the server to hear of each stopped upload before it forgets them anyway. */
const FORGET_TIMEOUT_MS = 5_000;

/* What an upload asks the worker that wraps a key, signs, or has it hold the upload's key (`seal`). */
type Sealing =
    | 'driveCreateNodes'
    | 'driveUploadPhoto'
    | 'driveUploadPrepare'
    | 'driveUploadReopen'
    | 'driveUploadRewrap'
    | 'driveUploadSign'
    | 'driveSealMetadata';

export function createTransferManager(options: TransferManagerOptions) {
    // The worker itself, by which a walk's holds are kept (walk-holds.ts).
    const worker = options.rpc;
    const rpc: <K extends Exclude<keyof CryptoRequests, Sealing>>(
        operation: K,
        input: CryptoRequests[K],
        rpcOptions?: RpcOptions,
    ) => Promise<CryptoResults[K]> = worker;
    /*
     * A sealing for an upload waits for its drive to be writable, and is asked only while the upload
     * is still the run it is for: a cancel during that wait has already had the worker forget it, and
     * a key made or opened after would be held there until the lock.
     */
    async function seal<K extends Sealing>(
        u: Internal,
        generation: number,
        operation: K,
        input: CryptoRequests[K] & { workspaceId: string },
    ): Promise<CryptoResults[K]> {
        await admit(u, generation, () => options.writable?.(input.workspaceId));
        if (u.generation !== generation) throw new Error('Cancelled.');
        return worker(operation, input);
    }
    const {
        api,
        journal,
        maxPartsInFlight = 4,
        // Parts bound the bandwidth; files bound the latency. Each file costs a few
        // round trips before its first byte, so several must be in those at once or
        // a folder of small files goes one round trip at a time.
        maxActiveFiles = 6,
        maxAttempts = 8,
        now = () => Date.now(),
        reach,
        newId = mintScopedId,
    } = options;
    // Every re-look of an upload's folder (and file) answers for the ones it was queued for, or throws.
    const lookUpNodes = options.openNodes;
    const openNodes = lookUpNodes
        ? (row: JournalEntry | QueuedEntry, opts?: { fresh?: boolean }) =>
              lookUpNodes(row, opts).then((looked) => sameDestination(row, looked))
        : undefined;
    const uploads = new Map<string, Internal>();
    const order: string[] = [];
    /* Begins on their way to the server: the upload id each will answer, or null if it fails. */
    const beginning = new Map<Internal, { workspaceId: string; answer: Promise<string | null> }>();
    const listeners = new Set<() => void>();
    /*
     * Key epochs come from the server in ranges, one range per workspace per
     * batch, so a thousand small files cost one round trip for their epochs
     * rather than a thousand. An epoch is only a unique number; the ones a
     * cancelled batch leaves unused are simply never used.
     *
     * Nor are the ones drawn before a key change: a file made with one inside a folder the change
     * has already reached counts as not reached itself, so its next version waits (409 rotating)
     * until the whole change is over. `dropEpochs` lets a range go, and one still on its way.
     */
    const epochPools = new Map<string, { from: number; next: number; end: number }>();
    /* How many times each workspace's range was let go of, by which one asked for before is told. */
    const epochDrops = new Map<string, number>();
    function dropEpochs(workspaceId: string) {
        epochPools.delete(workspaceId);
        epochFills.delete(workspaceId);
        epochDrops.set(workspaceId, (epochDrops.get(workspaceId) ?? 0) + 1);
    }
    // Files that begin together share one fetch of the range rather than each fetching their own.
    const epochFills = new Map<string, Promise<void>>();
    async function takeEpoch(workspaceId: string): Promise<number> {
        for (;;) {
            const pool = epochPools.get(workspaceId);
            if (pool && pool.next < pool.end) return pool.next++;
            let fill = epochFills.get(workspaceId);
            if (!fill) {
                fill = (async () => {
                    const waiting = [...uploads.values()].filter(
                        (u) =>
                            (u.item.status === 'queued' || u.item.status === 'preparing') &&
                            workspaceOf(u) === workspaceId,
                    ).length;
                    const count = Math.max(1, Math.min(200, waiting));
                    const drops = epochDrops.get(workspaceId);
                    const { from } = await api.allocateEpochs(workspaceId, count);
                    if (epochDrops.get(workspaceId) === drops)
                        epochPools.set(workspaceId, { from, next: from, end: from + count });
                })().finally(() => {
                    if (epochFills.get(workspaceId) === fill) epochFills.delete(workspaceId);
                });
                epochFills.set(workspaceId, fill);
            }
            await fill;
        }
    }
    let snapshot: TransfersState = { uploads: [], active: 0, bytesPerSecond: 0 };
    let dirty = true;
    let ticker: ReturnType<typeof setInterval> | null = null;
    const speed = new Map<string, { at: number; loaded: number; rate: number }>();

    function emit() {
        dirty = true;
        for (const listener of listeners) listener();
        room.look();
    }

    /*
     * The bytes of copies the worker has: put here as they are sent to it, and out once it let go of them,
     * or is gone. Where its answer to the sending was lost they may be there, and stay counted until the lock
     * that loss ends in (crypto-transport.ts).
     */
    const inWorker = new Map<string, { u: Internal; bytes: number; going: boolean }>();
    /* The files of copies being checked now: held until that ends, even once the copy is cancelled or removed. */
    const checks = new Set<UploadFile>();
    /* What copies hold in this page and the worker, looked at anew each time. A tool's results have their own budget. */
    function copiesHeld(): CopiesHeld {
        const held: CopiesHeld = { moving: 0, paused: 0, failed: 0 };
        const standing = ({ item, checking }: Internal) => {
            if (item.status === 'failed') return 'failed';
            // Being checked, it goes on by itself.
            return item.status === 'paused' && !checking ? 'paused' : 'moving';
        };
        const add = (file: UploadFile | null, as: keyof CopiesHeld) => {
            if (file && inMemory(file)) for (const part of file.parts) held[as] += part.byteLength;
        };
        // Whatever comes of the check, it lets go of the file or leaves it to its upload as it ends.
        for (const file of checks) add(file, 'moving');
        for (const u of uploads.values()) {
            if (u.item.origin !== 'copy') continue;
            for (const file of new Set([u.file, u.unverified]))
                if (file && !checks.has(file)) add(file, standing(u));
        }
        for (const { u, bytes, going } of inWorker.values())
            held[going ? 'moving' : standing(u)] += bytes;
        return held;
    }
    const room = createCopyRoom({
        limit: options.copyRoom ?? Infinity,
        held: copiesHeld,
        ended: () => new SignedOutError(),
    });
    /* The worker is asked to let go of a source, which it does behind the work it was given before. */
    async function dropSource(sourceId: string) {
        const known = inWorker.get(sourceId);
        if (known) known.going = true;
        await rpc('driveSourceRelease', { sourceId }).catch(() => {});
        if (inWorker.delete(sourceId)) room.look();
    }
    /* A lock ended the worker, and everything it had with it. */
    function workerGone() {
        inWorker.clear();
        room.look();
    }
    function loadedOf(u: Internal) {
        let inFlight = 0;
        for (const part of u.inFlight.values()) inFlight += part.loaded;
        return u.completedBytes + inFlight;
    }
    function isActive(u: Internal) {
        return (
            // An upload pausing for a key change or for room holds no slot: others go meanwhile. Looking its
            // folder up again and sealing afresh between pauses is work, and takes one.
            ['preparing', 'uploading', 'completing'].includes(u.item.status) && !u.pausing
        );
    }
    /* Uploads leaving such a pause, each waiting for a slot to seal again in. */
    const slotWaiters = new Set<() => void>();
    function slotFreed() {
        return new Promise<void>((resolve) => slotWaiters.add(resolve));
    }
    function tick() {
        const at = now();
        let anyActive = false;
        for (const u of uploads.values()) {
            if (!isActive(u)) {
                speed.delete(u.item.id);
                if (u.item.bytesPerSecond !== 0) u.item.bytesPerSecond = 0;
                continue;
            }
            anyActive = true;
            const loaded = loadedOf(u);
            const previous = speed.get(u.item.id);
            if (previous) {
                const seconds = (at - previous.at) / 1000;
                if (seconds > 0) {
                    const instant = Math.max(0, loaded - previous.loaded) / seconds;
                    previous.rate = previous.rate * 0.6 + instant * 0.4;
                }
                previous.at = at;
                previous.loaded = loaded;
                u.item.bytesPerSecond = Math.round(previous.rate);
            } else speed.set(u.item.id, { at, loaded, rate: 0 });
            u.item.loaded = loaded;
        }
        if (!anyActive && ticker) {
            clearInterval(ticker);
            ticker = null;
        }
        emit();
    }
    function ensureTicker() {
        ticker ??= setInterval(tick, 750);
    }

    function getState(): TransfersState {
        if (dirty) {
            const items = order.map((id) => {
                const { item, opening, checking } = uploads.get(id)!;
                const opens = item.status === 'paused' && (opening || checking !== null);
                return { ...item, ...(opens && { opening: true }) };
            });
            let active = 0;
            let bytesPerSecond = 0;
            for (const u of uploads.values())
                if (isActive(u)) {
                    active++;
                    bytesPerSecond += u.item.bytesPerSecond;
                }
            snapshot = { uploads: items, active, bytesPerSecond };
            dirty = false;
        }
        return snapshot;
    }
    function subscribe(listener: () => void) {
        listeners.add(listener);
        return () => listeners.delete(listener);
    }

    /* The journal an upload writes to: none for a produced result, which never resumes. */
    function journalOf(u: Internal) {
        return u.produced ? undefined : journal;
    }
    function set(u: Internal, patch: Partial<UploadItem>) {
        Object.assign(u.item, patch);
        emit();
    }
    function clearBackoff(u: Internal) {
        for (const timer of u.backoff) clearTimeout(timer);
        u.backoff.clear();
        if (u.addressesRest) clearTimeout(u.addressesRest);
        u.addressesRest = null;
        u.unanswered.clear();
        wake(u);
    }
    /* Something became of `u`: what waits to ask for it again looks at once. */
    function wake(u: Internal) {
        for (const woken of Array.from(u.wakes)) woken();
    }
    /* What went wrong with an upload, as its row says it. */
    function wordsOf(u: Internal, error: unknown, otherwise: string) {
        return (
            options.failureWords?.(error, u.item) ??
            (error instanceof Error ? error.message : otherwise)
        );
    }
    /*
     * An upload refused because this person may no longer write where it goes: what it reserves
     * there is the folder owner's room, let go now rather than when it expires. The server's
     * refusal, or what looking the folder up found (LostAccessError). A produced result's run
     * lets go of its own.
     */
    function letGo(u: Internal, error: unknown) {
        if (!u.produced && (error instanceof LostAccessError || abortSettled(error))) void abort(u);
    }
    /*
     * Asks the server to let go of an upload, once: whoever asks again waits for the first answer.
     * One that went unanswered may be asked again.
     */
    const aborts = new Map<string, Promise<CancelAnswer>>();
    function abort(u: Internal): Promise<CancelAnswer> {
        const { uploadId, versionId } = u;
        if (!uploadId) return Promise.resolve('over');
        const asked =
            aborts.get(uploadId) ??
            api.abortUpload(workspaceOf(u), uploadId).then(
                () => {
                    options.owedPhotos?.drop(versionId);
                    return 'over' as const;
                },
                (failure: unknown) => {
                    if (!abortSettled(failure)) aborts.delete(uploadId);
                    return cancelAnswer(failure);
                },
            );
        aborts.set(uploadId, asked);
        return asked;
    }
    /* The same of an upload that nobody wants any more, whatever becomes of it: no answer is asked about again. */
    async function abandon(u: Internal, rows?: Promise<boolean>) {
        const { uploadId } = u;
        if (!uploadId || !inSuite4(u)) return abort(u);
        let answer: CancelAnswer = 'unheard';
        await lateCancels.cancel({ workspaceId: workspaceOf(u), uploadId }, async () => {
            answer = await abort(u);
            return (await rows) !== false ? heardAs(answer) : null;
        });
        return answer;
    }
    const lateCancels = createLateCancels(
        ({ workspaceId, uploadId }) =>
            api.abortUpload(workspaceId, uploadId).then(
                () => 'over' as const,
                (failure: unknown) => heardAs(cancelAnswer(failure)),
            ),
        {
            store: options.lateCancels,
            tooLate: options.onCancelledTooLate,
            async clear(uploadIds) {
                for (const kept of (await journal?.listAll()) ?? []) {
                    if (!uploadIds.has(kept.uploadId)) continue;
                    await journal!.forget(kept.id);
                    if (kept.stash) await options.stash?.remove(kept.stash);
                }
            },
            stands: () => options.session?.open() ?? true,
            random: options.random,
        },
    );
    /* The part sealed for a begin that came to nothing, or went no further: the worker holds it for nobody. */
    function dropAhead(u: Internal) {
        if (!u.ahead) return;
        u.ahead = null;
        if (u.uploadId) {
            void rpc('driveUploadCancel', { objectId: u.objectId, index: 0 }).catch(() => {});
            return;
        }
        u.prepared = false;
        void rpc('driveUploadForget', { objectId: u.objectId, sealedOnly: true }).catch(() => {});
    }
    function fail(u: Internal, message: string, code: UploadItem['errorCode'] = null) {
        clearBackoff(u);
        dropAhead(u);
        // A fed file's producer stops at once: nothing more of it is taken.
        if (u.file && inMemory(u.file)) u.file.feed?.fail(new Error(message));
        // A produced result is never sent again from here (its run decides): its thumbnail's
        // plaintext goes now, not when the row is removed.
        if (u.produced) u.thumbnail = null;
        set(u, {
            status: 'failed',
            error: message,
            errorCode: code,
            finishedAt: now(),
            waitingFor: null,
        });
        options.onEvent?.({ type: 'failed', item: u.item });
        void schedule();
    }
    /*
     * The worker is gone. Every upload keeps its journal and its server reservation;
     * resuming after unlock reopens the keys from the journal.
     */
    let locks = 0;
    function locked(only?: Internal, error?: unknown) {
        if (only && error instanceof KeysGone) {
            clearBackoff(only);
            only.prepared = false;
            set(only, { status: 'paused', error: 'Unlock this device to continue.' });
            return;
        }
        locks++;
        inWorker.clear();
        for (const u of uploads.values()) {
            u.prepared = false;
            // The worker took an in-memory file's bytes with it. Ones it never had go too where a
            // sealed stash can bring them back after unlock, so no copy sits decrypted through a lock.
            // (Parts a lock cut off mid-move are found empty at the next read: see sourceGone.)
            if (u.file && inMemory(u.file) && (u.sourceId || u.stash)) {
                // A feed's pieces the worker held are gone with it; what waits here goes too.
                u.file.feed?.close();
                u.file = null;
            }
            u.sourceId = null;
            if (
                u.item.status === 'uploading' ||
                u.item.status === 'preparing' ||
                u.item.status === 'queued'
            ) {
                clearBackoff(u);
                u.inFlight.clear();
                set(u, { status: 'paused', error: 'Unlock this device to continue.' });
                options.onEvent?.({ type: 'locked', item: u.item });
            } else if (
                u.produced &&
                (u.item.status === 'paused' ||
                    u.item.status === 'failed' ||
                    u.item.status === 'completing')
            ) {
                // A tool's result that is not done is told too, whatever it was doing: its run stops
                // and cleans up rather than wait for an unlock with its bytes in this page.
                options.onEvent?.({ type: 'locked', item: u.item });
            }
            wake(u);
        }
        reach.prune();
        room.look();
    }

    /*
     * The app's word that the device locked. An upload at work hears it from the worker; one that only
     * waits out an outage asks the worker nothing, and would have HushOS asked for all the while. A
     * request still out finds the keys gone once it fails (`goesOn`). A copy that sits paused or failed
     * hears of it only as it goes on: what the worker held of it is gone all the same.
     */
    function deviceLocked() {
        if (reach.waited()) return locked();
        locks++;
        workerGone();
    }

    /*
     * An outage, for an upload. What it asks the server goes through `ask`: with no answer, HushOS is
     * asked for (reach.ts), and while that doesn't answer either the upload waits and spends no try. One
     * it did answer, a server in trouble or one asking for a rest costs a try, with the same backoff as a
     * part's. Any other refusal ends it as it is.
     */

    /* An editor is waiting beside its save and has its own ways on: it hears of a failure at once. */
    const failsAtOnce = (u: Internal) => Boolean(u.produced?.editSession);
    /* Paused while it was being prepared: it asks for nothing until it goes on. */
    const parked = (u: Internal) => u.preparing && u.item.status === 'paused';
    const stands = (u: Internal, generation: number) =>
        u.generation === generation &&
        uploads.get(u.item.id) === u &&
        u.item.status !== 'cancelled';
    /*
     * Its parts are being sent: it isn't paused, over or taken off the list. A pause and a failure leave
     * the generation as it is, so whatever a part waited for, this is asked before it goes on.
     */
    const sending = (u: Internal, generation: number) =>
        stands(u, generation) && u.item.status === 'uploading';
    /* `work`, or null as soon as something became of the upload. */
    async function unlessWoken<T>(u: Internal, work: Promise<T>): Promise<T | null> {
        let woken!: () => void;
        const waking = new Promise<null>((resolve) => (woken = () => resolve(null)));
        u.wakes.add(woken);
        try {
            return await Promise.race([work, waking]);
        } finally {
            u.wakes.delete(woken);
        }
    }
    /* Waits while it is paused; throws once it is over, or the keys it had went with a lock (`lock`). */
    async function goesOn(u: Internal, generation: number, lock: number) {
        for (;;) {
            if (!stands(u, generation)) throw new Error('Cancelled.');
            if (lock !== locks) throw new KeysGone();
            if (!parked(u)) return;
            await unlessWoken(u, new Promise<never>(() => {}));
        }
    }
    /* After a try nobody answered: true once HushOS does, so the try counts; false after an outage. */
    async function outlast(u: Internal, generation: number, lock: number) {
        for (;;) {
            let waiting = true;
            const live = () => waiting && stands(u, generation) && lock === locks && !parked(u);
            const how = await unlessWoken(u, reach.wait(live));
            waiting = false;
            await goesOn(u, generation, lock);
            if (how === 'answered') return true;
            if (how !== 'back') continue;
            u.outlasted = true;
            return false;
        }
    }
    /*
     * The drive has no room until earlier versions are cleared (making-room.ts): `u` holds its slot no longer, says
     * so, and goes on once `pause` is over and a slot is free. That is no try, however often. A cancel ends it at
     * once; a pause holds it, and a resume asks again.
     */
    async function waitForRoom(u: Internal, generation: number, pause: number, lock: number) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
            await goesOn(u, generation, lock);
            set(u, { waitingFor: MAKING_ROOM });
            u.pausing = true;
            void schedule();
            await unlessWoken(u, new Promise((resolve) => (timer = setTimeout(resolve, pause))));
            // Paused, it is in nobody's way.
            if (parked(u)) void schedule();
            await goesOn(u, generation, lock);
            while ([...uploads.values()].filter(isActive).length >= maxActiveFiles) {
                await unlessWoken(u, slotFreed());
                await goesOn(u, generation, lock);
            }
        } catch (error) {
            roomFound(u, generation);
            throw error;
        } finally {
            clearTimeout(timer);
            u.pausing = false;
        }
    }
    function roomFound(u: Internal, generation: number) {
        if (u.generation === generation && u.item.waitingFor === MAKING_ROOM)
            set(u, { waitingFor: null });
    }
    /*
     * Drives that make room, each with how many uploads wait for it or are about to ask. As many as go at once, and
     * no more start there: they would only ask for the same.
     */
    function roomWaiters() {
        const asking = new Map<string, number>();
        const making = new Set<string>();
        for (const u of uploads.values()) {
            if (u.item.status !== 'preparing') continue;
            asking.set(workspaceOf(u), (asking.get(workspaceOf(u)) ?? 0) + 1);
            if (u.item.waitingFor === MAKING_ROOM) making.add(workspaceOf(u));
        }
        return new Map([...asking].filter(([workspaceId]) => making.has(workspaceId)));
    }
    async function ask<T>(u: Internal, generation: number, send: () => Promise<T>): Promise<T> {
        const lock = locks;
        for (let tries = 0; ;) {
            try {
                const answer = await send();
                roomFound(u, generation);
                return answer;
            } catch (error) {
                const full = makingRoom(error);
                if (full !== null && !failsAtOnce(u)) {
                    await waitForRoom(u, generation, full, lock);
                    continue;
                }
                roomFound(u, generation);
                const passes = passing(error);
                if (!passes || failsAtOnce(u)) throw error;
                await goesOn(u, generation, lock);
                if (passes.unanswered && !(await outlast(u, generation, lock))) continue;
                if (++tries >= maxAttempts) throw error;
                const pause = Math.max(passes.waitMs, backoffDelay(tries, options.random));
                let timer: ReturnType<typeof setTimeout> | undefined;
                await unlessWoken(
                    u,
                    new Promise((resolve) => (timer = setTimeout(resolve, pause))),
                );
                clearTimeout(timer);
                await goesOn(u, generation, lock);
            }
        }
    }
    /*
     * `writable`, waited out through an outage: a feed that can't be read is refused as behind, which is
     * no more than the outage says. Behind while HushOS answers, it is refused as ever.
     */
    async function admit(
        u: Internal,
        generation: number,
        writable: () => Promise<void> | undefined,
    ) {
        const lock = locks;
        for (;;) {
            try {
                return await ask(u, generation, async () => writable());
            } catch (error) {
                if (!isBehind(error) || isKeyChangePending(error) || failsAtOnce(u)) throw error;
                if (!stands(u, generation)) throw error;
                if (await outlast(u, generation, lock)) throw error;
            }
        }
    }
    /*
     * After an outage, a refusal may only say what became of the upload meanwhile: its time ran out, or
     * its completion had landed. The server is asked, and it goes on from there, over from the start if
     * need be; not one whose bytes are gone, nor one that may have been a file and was deleted since.
     * Once for each outage. False where the refusal stands.
     */
    function endedMeanwhile(u: Internal, error: unknown): Promise<boolean> {
        if (u.settling) return u.settling;
        const asks = inSuite4(u) && u.file ? refusalAsks(error) : null;
        if (asks) {
            u.settling = doAsAsked(u, asks).finally(() => {
                u.settling = null;
            });
            return u.settling;
        }
        const may =
            u.outlasted &&
            u.file &&
            error instanceof DriveApiError &&
            [404, 409].includes(error.status) &&
            !moveRefused(error);
        if (!may) return Promise.resolve(false);
        u.outlasted = false;
        const generation = u.generation;
        u.settling = (async () => {
            let state: Reconciled = 'ok';
            try {
                state = await standing(u, true, u.finishAsked ? 'ok' : 'restart');
            } catch (failure) {
                if (failure instanceof KeysGone) {
                    locked(u, failure);
                    return true;
                }
            }
            if (u.generation !== generation) return true;
            if (state !== 'restart') return settleReconciled(u, state);
            // Paused while it was asked, it stays so.
            await startOver(u, true);
            return true;
        })().finally(() => {
            u.settling = null;
        });
        return u.settling;
    }
    /*
     * What a refusal of one in suite 4 asks for (refusalAsks), and only so often: a server that says the same again
     * and again has it fail. False where it does.
     */
    async function doAsAsked(u: Internal, asks: 'anew' | 'md5' | 'state') {
        if (++u.anews >= maxAttempts) return false;
        const { generation } = u;
        if (asks === 'anew') {
            await startOver(u, true);
            return true;
        }
        if (asks === 'state') {
            let state: Reconciled;
            try {
                state = await standing(u, true);
            } catch (error) {
                if (u.generation !== generation) return true;
                if (!isLockError(error)) return false;
                locked(u, error);
                return true;
            }
            if (!stands(u, generation) || (await settleReconciled(u, state))) return true;
            // Nor does it hurry a pause, or a failure it met meanwhile.
            if (u.item.status === 'completing') set(u, { status: 'uploading' });
        } else u.signed?.withMd5();
        set(u, { partsDone: u.parts.size, loaded: loadedOf(u) });
        void schedule();
        return true;
    }
    /* A part nobody answered for, or that was refused for now: sent again, later each time. */
    async function sendAgain(
        u: Internal,
        generation: number,
        part: number,
        message: string,
        passes: { unanswered: boolean; waitMs: number },
        lock: number,
    ) {
        /* The device locked since this part was handed out: its keys are gone, and nothing is asked for it. */
        const over = () => {
            if (lock === locks) return false;
            if (u.generation === generation && u.item.status === 'uploading')
                locked(u, new KeysGone());
            return true;
        };
        if (over()) return;
        // An editor's save has its tries and no more: it is told, and has its own ways on.
        if (passes.unanswered && !failsAtOnce(u)) {
            const waiting = {};
            u.unanswered.set(part, waiting);
            const still = () =>
                u.unanswered.get(part) === waiting && sending(u, generation) && lock === locks;
            const how = await reach.wait(still);
            if (over()) return;
            if (!still()) return;
            u.unanswered.delete(part);
            if (how !== 'answered') {
                u.outlasted ||= how === 'back';
                void schedule();
                return;
            }
        }
        const attempt = (u.attempts.get(part) ?? 0) + 1;
        u.attempts.set(part, attempt);
        if (attempt >= maxAttempts) {
            fail(u, message);
            return;
        }
        const timer = setTimeout(
            () => {
                u.backoff.delete(timer);
                void schedule();
            },
            Math.max(passes.waitMs, backoffDelay(attempt, options.random)),
        );
        u.backoff.add(timer);
        emit();
    }

    /*
     * Parts not yet stored and not in flight, lowest first. A fed file's part only once its bytes
     * are in the worker, and one reaching the file's end (the padding after it too) only once the
     * producer ended, every byte checked out.
     */
    function missingParts(u: Internal) {
        const missing: number[] = [];
        const fed = u.file && inMemory(u.file) && u.file.feed;
        // Its pump not started yet: nothing of it is in the worker.
        if (fed && !u.stream) return missing;
        for (let part = 1; part <= u.item.chunkCount; part++) {
            if (u.parts.has(part) || u.inFlight.has(part) || u.unanswered.has(part)) continue;
            if (fed && u.stream) {
                const end = Math.min(part * CHUNK_SIZE, u.item.size);
                if (end >= u.item.size ? !u.stream.complete : end > u.stream.appended) break;
            }
            missing.push(part);
        }
        return missing;
    }
    function inFlightTotal() {
        let total = 0;
        for (const u of uploads.values()) if (!u.pausing) total += u.inFlight.size;
        return total;
    }

    /* Asking for addresses gave it more time: a reload past the first end must not take it for over. */
    async function lastsUntil(u: Internal, uploadId: string, expiresAt: string) {
        if (u.entry?.uploadId !== uploadId) return;
        u.entry = { ...u.entry, expiresAt };
        if (inSuite4(u)) options.owedPhotos?.lasts(u.versionId, expiresAt);
        await journalUpdate(u, (row) => ({ ...row, expiresAt })).catch(() => {});
    }
    async function ensureUrls(u: Internal, from: number) {
        if (u.fetchingUrls) return u.fetchingUrls;
        u.fetchingUrls = (async () => {
            if (!u.uploadId) return;
            const id = u.uploadId;
            const { parts, urlExpiresAt, uploadExpiresAt } = await api.uploadPartUrls(
                workspaceOf(u),
                id,
                from,
                64,
            );
            rememberUrls(u, parts, urlExpiresAt);
            if (uploadExpiresAt) await lastsUntil(u, id, uploadExpiresAt);
        })()
            .catch((error: unknown) => {
                const waitMs = passing(error)?.waitMs;
                if (waitMs) u.addressesHeldUntil = now() + waitMs;
                throw error;
            })
            .finally(() => {
                u.fetchingUrls = null;
            });
        return u.fetchingUrls;
    }
    /*
     * A new address for a part. A request already out is waited for, and may have been for other parts:
     * then it asks for its own. Null where that brings none.
     */
    async function newUrl(u: Internal, generation: number, part: number) {
        const old = u.urls.get(part);
        // Each request it finds out was begun by another part on its way.
        for (let n = 0; n <= maxPartsInFlight && sending(u, generation); n++) {
            const own = !u.fetchingUrls;
            await ensureUrls(u, part);
            const entry = u.urls.get(part);
            if (entry && entry !== old) return entry;
            if (own) break;
        }
        return null;
    }
    /* An upload in suite 4, as the server has it. */
    function signedParts(
        u: Internal,
        upload: UploadView,
        has: { known: Iterable<number>; signed: boolean } | null,
    ) {
        const { generation, objectId, signAs } = u;
        const workspaceId = workspaceOf(u);
        /* Kept back while the feed is behind or this tab changes keys, as its completion is (completeWhenCaughtUp). */
        const onceWritable = async <T>(write: () => Promise<T>) => {
            for (;;)
                try {
                    const answer = await write();
                    keyChangeOver(u);
                    return answer;
                } catch (error) {
                    if (!isBehind(error) && !isKeyChangePending(error)) throw error;
                    if (!(await admitted(u, generation, workspaceId)))
                        throw new Error('Cancelled.');
                }
        };
        return createSignedParts({
            chunkCount: u.item.chunkCount,
            md5: upload.partMd5 === true,
            known: has?.known ?? [],
            signed: has?.signed ?? false,
            sign: async () => {
                const input = { workspaceId, objectId, signAs: signAs.version };
                const sign = () => seal(u, generation, 'driveUploadSign', input);
                return (await onceWritable(sign)).versionSignature;
            },
            ask: async (input) => {
                const check = () => checkWanted(u, generation);
                const send = () => api.uploadParts(workspaceId, upload.id, input);
                try {
                    const answer = await onceWritable(() =>
                        dispatch(async () => {}, send, { check }),
                    );
                    if (answer.uploadExpiresAt)
                        await lastsUntil(u, upload.id, answer.uploadExpiresAt);
                    return answer;
                } catch (error) {
                    const waitMs = passing(error)?.waitMs;
                    if (waitMs) u.addressesHeldUntil = now() + waitMs;
                    throw error;
                }
            },
        });
    }
    /* The address a part has, if it still works for a while. */
    function urlOf(u: Internal, part: number) {
        const entry = u.urls.get(part);
        return entry && entry.expiresAt - now() >= 60_000 ? entry : null;
    }
    /* Whether a part has to wait for an address until the server's rest is over; it is handed out then. */
    function restsForUrl(u: Internal, part: number) {
        const left = u.addressesHeldUntil - now();
        if (left <= 0 || urlOf(u, part)) return false;
        u.addressesRest ??= setTimeout(() => {
            u.addressesRest = null;
            void schedule();
        }, left);
        return true;
    }
    function rememberUrls(u: Internal, parts: PartUrl[], urlExpiresAt: string) {
        const expiresAt = new Date(urlExpiresAt).getTime();
        for (const { partNumber, url, headers } of parts)
            u.urls.set(partNumber, { url, expiresAt, headers });
    }

    /*
     * A change to this upload's own row. False where there is none on disk: it was never written, or an
     * upload begun before under the same id is still there, whose parts and digests are its own.
     */
    async function journalUpdate(u: Internal, change: (row: JournalEntry) => JournalEntry) {
        const { entry } = u;
        if (!entry) return false;
        return journalOf(u)?.update(entry.id, (row) =>
            row.uploadId === entry.uploadId ? change(row) : null,
        );
    }
    /* With no row of its own on disk nothing resumes this upload, so there is nothing to check a part against. */
    async function journalPart(
        u: Internal,
        part: number,
        patch: Partial<JournalEntry['parts'][string]>,
    ) {
        await journalUpdate(u, (entry) => ({
            ...entry,
            parts: {
                ...entry.parts,
                [part]: { ...entry.parts[part], ...patch } as JournalEntry['parts'][string],
            },
        }));
    }
    /*
     * A landed part's etag, written in the background. Tried twice; a journal that still refuses
     * it is left as it is. The row keeps the upload id, so a reload still resumes this upload
     * (dropping it would leave the server's upload holding quota while a restart reserved the
     * size again), and a part with no etag is simply sent again, checked against its journaled
     * digest first. Never rejects: the part did land.
     */
    async function journalLanded(
        u: Internal,
        part: number,
        landed: { etag: string; bytes: number },
    ) {
        for (let attempt = 1; attempt <= 2; attempt++) {
            try {
                await journalPart(u, part, landed);
                return;
            } catch (error) {
                if (attempt === 2)
                    console.warn(
                        `The upload journal did not record part ${part}; it will be sent again if this upload resumes.`,
                        error instanceof Error ? error.name : error,
                    );
            }
        }
    }
    /*
     * On disk before its completion is sent, as a digest is before its part: a row that can't say so
     * would have a file deleted since made again (mayHaveFinished), and so would a missing one, which is
     * written whole here. Tried twice, then not sent.
     */
    async function journalFinish(u: Internal, generation: number) {
        const journal = journalOf(u);
        const { entry } = u;
        if (!journal || !entry) return;
        const asked = async () => {
            if (await journalUpdate(u, (row) => ({ ...row, finishAsked: true }))) return;
            // Gone with a cancel or a sign-out, it stays so.
            if (u.generation !== generation || !sessionStill(u)) throw new Error('Cancelled.');
            const parts: JournalEntry['parts'] = {};
            for (const [part, digest] of u.digests)
                parts[part] = { ...entry.parts[part], digest, ...u.parts.get(part) };
            await journal.put({ ...entry, parts, finishAsked: true, updatedAt: now() });
        };
        await asked().catch(asked);
    }
    /*
     * In suite 4 what is written down before a completion is due before a part that may be the last one missing: the
     * server needs no more than that once it has the signature. Not the record of a large new file, which only its
     * completion brings (recordAtEnd): one that lands alone is whole, and its record says no more than its kind.
     */
    async function mayLand(u: Internal, generation: number) {
        // One that is done holds for the upload, whatever it went through since. One under way ends with its generation.
        if (u.landing && (u.landing.done || u.landing.generation === generation))
            return u.landing.work;
        const work = async () => {
            await journalFinish(u, generation);
            // The server may leave its record out: what the version is owed then, or a save that can't say it.
            if (u.replaces) await recordAtEnd(u, generation);
            if (!stands(u, generation)) throw new Error('Cancelled.');
            owe(u);
            await u.produced?.beforeComplete?.();
            if (!stands(u, generation)) throw new Error('Cancelled.');
            u.finishAsked = true;
        };
        const landing = { generation, done: false, work: work() };
        u.landing = landing;
        try {
            await landing.work;
            landing.done = true;
        } catch (error) {
            if (u.landing === landing) u.landing = null;
            throw error;
        }
    }
    /* Drops the begun row only: the upload is starting over and stays queued. */
    async function journalRemove(u: Internal) {
        // A produced result keeps its row in memory only, and drops it as a journaled one would.
        const journal = journalOf(u);
        if (u.produced) u.entry = null;
        if (!journal || !u.entry) return;
        await journal.remove(u.entry.id).catch(() => {});
        u.entry = null;
    }
    /*
     * What the worker reads an upload's bytes from: the person's File as it is,
     * or an in-memory file's bytes, moved to the worker the first time they are
     * read and named by a source id after that.
     */
    async function bytesFor(u: Internal, file: UploadFile): Promise<UploadBytes> {
        if (!inMemory(file)) return file;
        if (u.sourceId) return { source: u.sourceId };
        u.attaching ??= (async () => {
            // Moved once already (then the worker was lost): the bytes are not here to move.
            if (detached(file)) throw new Error(SOURCE_GONE);
            const sourceId = crypto.randomUUID();
            const buffers = [...new Set(file.parts.map((part) => part.buffer))].filter(
                (buffer): buffer is ArrayBuffer => buffer instanceof ArrayBuffer,
            );
            if (u.item.origin === 'copy')
                inWorker.set(sourceId, { u, bytes: file.size, going: false });
            try {
                await rpc(
                    'driveSourceAttach',
                    // A feed's source starts empty, at the size declared, and fills as it is pumped.
                    file.feed
                        ? { sourceId, parts: [], size: file.size }
                        : { sourceId, parts: file.parts },
                    { transfer: buffers },
                );
            } catch (error) {
                // Never sent, or refused: it has none of them. Lost on the way: see inWorker.
                if (!isLockError(error) || !detached(file)) inWorker.delete(sourceId);
                room.look();
                throw error;
            }
            // Cancelled or removed while the bytes were on their way: nothing will release them
            // later (journalForget saw no source), so they are released now.
            if (uploads.get(u.item.id) !== u || u.item.status === 'cancelled') {
                await dropSource(sourceId);
                throw new Error('This upload was stopped.');
            }
            // Set here, before `attaching` clears, so no read in between moves the parts again.
            u.sourceId = sourceId;
            if (file.feed) void pump(u, file.feed, sourceId);
            return sourceId;
        })().finally(() => {
            u.attaching = null;
        });
        return { source: await u.attaching };
    }
    /*
     * Moves a fed file's pieces into its worker source as they come, at most FEED_WINDOW_BYTES ahead
     * of what the store has, and schedules each part once its bytes are there. Ends when every byte
     * came and the producer ended (the last parts may then go), or fails the upload with the feed.
     */
    async function pump(u: Internal, feed: UploadFeed, sourceId: string) {
        const stream: NonNullable<Internal['stream']> = {
            appended: 0,
            trimming: 0,
            trimmed: 0,
            complete: false,
            room: null,
        };
        u.stream = stream;
        // The source, not the attempt: a start over before anything was let go of reads the same bytes.
        const current = () => u.sourceId === sourceId && u.stream === stream;
        try {
            for (;;) {
                while (stream.appended - stream.trimmed >= FEED_WINDOW_BYTES) {
                    await new Promise<void>((resolve) => (stream.room = resolve));
                    if (!current()) return;
                }
                const taken = await feed.take();
                if (!current()) return;
                if (taken === null) {
                    stream.complete = true;
                    void schedule();
                    return;
                }
                // Moved, never copied unless it shares its buffer: its length is taken before the buffer is detached.
                const bytes = ownedPiece(taken);
                const length = bytes.byteLength;
                const transfer = bytes.buffer instanceof ArrayBuffer ? [bytes.buffer] : [];
                await rpc('driveSourceAppend', { sourceId, bytes }, { transfer });
                if (!current()) return;
                stream.appended += length;
                void schedule();
            }
        } catch (error) {
            if (!current() || u.item.status === 'cancelled') return;
            if (isLockError(error)) return locked();
            fail(u, wordsOf(u, error, 'The upload failed.'));
        }
    }
    /*
     * The store has a fed file's parts up to the first missing one: the worker is asked to let go of
     * what is below it, and only once it says what it let go of (its new base) are those pieces given
     * back here (their room in the budget) and the pump woken. A trim the worker refused gives back
     * nothing: the upload fails, as a source it can no longer read would.
     */
    function trimStored(u: Internal) {
        const feed = u.file && inMemory(u.file) ? u.file.feed : undefined;
        const stream = u.stream;
        const sourceId = u.sourceId;
        if (!stream || !feed || !sourceId) return;
        let low = 1;
        while (u.parts.has(low)) low++;
        const before = Math.min((low - 1) * CHUNK_SIZE, u.item.size);
        if (before <= stream.trimming) return;
        stream.trimming = before;
        const current = () => u.sourceId === sourceId && u.stream === stream;
        rpc('driveSourceTrim', { sourceId, before }).then(
            ({ base }) => {
                if (!current() || base <= stream.trimmed) return;
                stream.trimmed = base;
                feed.trim(base);
                const room = stream.room;
                stream.room = null;
                room?.();
            },
            (error: unknown) => {
                if (!current() || u.item.status === 'cancelled') return;
                if (isLockError(error)) return locked();
                fail(u, wordsOf(u, error, 'The upload failed.'));
            },
        );
    }
    /*
     * The worker no longer holds an upload's in-memory bytes: a lock ended it
     * while the upload sat paused or failed, so nothing here noticed. What is
     * left of them goes, and the copy reopens from its sealed stash, or, with
     * none, is reported lost rather than failing at every retry.
     */
    async function sourceGone(u: Internal) {
        u.generation++;
        clearBackoff(u);
        u.inFlight.clear();
        u.prepared = false;
        if (u.sourceId) inWorker.delete(u.sourceId);
        u.sourceId = null;
        u.attaching = null;
        if (u.file && inMemory(u.file)) {
            u.file.feed?.close();
            u.file = null;
        }
        set(u, { status: 'paused', error: null });
        if (u.stash) await resume(u.item.id);
        else await lost(u);
    }
    /* The worker lets go of an in-memory file's bytes (and zeroes them). */
    async function releaseSource(u: Internal) {
        const sourceId = u.sourceId;
        u.sourceId = null;
        // A fed file's pieces go however it ended; its pump stops (its source is no longer the one held).
        if (u.file && inMemory(u.file)) u.file.feed?.close();
        if (u.stream) {
            const room = u.stream.room;
            u.stream = null;
            room?.();
        }
        if (sourceId) await dropSource(sourceId);
        if (u.file && inMemory(u.file)) u.file = null;
        room.look();
    }
    /* The upload is settled: every row goes, and the stash with it. */
    async function journalForget(u: Internal) {
        // The thumbnail prepared for it (plaintext, a produced result's included) goes with the rest.
        u.thumbnail = null;
        u.unverified = null;
        await releaseSource(u);
        return forgetRows(u);
    }
    /* What outlives the tab: its journal rows and its stash, so a reload never brings it back. False where any stayed. */
    async function forgetRows(u: Internal) {
        const journal = journalOf(u);
        let gone = true;
        const stays = () => void (gone = false);
        if (u.entry || u.queued) await journal?.forget(u.item.id).catch(stays);
        u.entry = null;
        u.queued = null;
        if (u.stash && options.stash) {
            await options.stash.remove(u.stash).catch(stays);
            u.stash = null;
        }
        // Nothing of it is left on disk for another tab to take up.
        letHoldGo(u);
        return gone;
    }
    function letHoldGo(u: Internal) {
        if (!options.claim) return;
        u.held = false;
        u.release?.();
        u.release = null;
    }
    /* Asked right before its file is published: never for an upload another tab may have taken up. */
    function checkHeld(u: Internal) {
        if (!u.held) throw new Error(HELD_ELSEWHERE);
    }
    /* A request's last check, with the send: throws for one cancelled, locked or let go of meanwhile. */
    function checkWanted(u: Internal, generation: number) {
        if (u.generation !== generation || u.item.status === 'cancelled')
            throw new Error('Cancelled.');
        checkHeld(u);
    }
    /*
     * A copy whose bytes this device no longer has: there is no file to ask for,
     * so the server's reservation is released and the person is told to save it
     * again. The row stays in the list as failed, without a retry.
     */
    async function lost(u: Internal) {
        await endForGood(u, 'This copy didn’t finish. Save it again.');
        options.onEvent?.({ type: 'lost', item: u.item });
    }
    /*
     * A copy the server no longer knows, though it may have finished: somebody may have deleted the file
     * since, so it isn't made again by itself.
     */
    async function goneSince(u: Internal) {
        await endForGood(
            u,
            u.item.move
                ? 'This may have been moved and deleted since. If it’s still where it was, move it again.'
                : 'This may have been copied and deleted since. Copy it again if you need it.',
        );
        options.onEvent?.({ type: 'lost', item: u.item });
    }
    /*
     * A move refused for good (moveRefused): its file changed since it was listed, so what it names is no
     * longer there, or may not be moved out by this person. No retry and no reload can send it.
     */
    async function movedOn(u: Internal, error: unknown) {
        await endForGood(u, wordsOf(u, error, 'The upload failed.'));
        options.onEvent?.({ type: 'failed', item: u.item });
        void schedule();
    }
    /* Failed with nothing left to retry with: its reservation, its rows and its bytes here go. */
    async function endForGood(u: Internal, message: string) {
        u.generation++;
        clearBackoff(u);
        u.inFlight.clear();
        // The rows not after its answer: a tab closed meanwhile would have them taken up again.
        const rows = journalForget(u);
        await Promise.all([
            abandon(u, rows),
            rpc('driveUploadForget', { objectId: u.objectId }).catch(() => {}),
            rows,
        ]);
        u.uploadId = null;
        u.prepared = false;
        u.file = null;
        set(u, {
            status: 'failed',
            error: message,
            errorCode: null,
            needsFile: true,
            hasHandle: false,
            finishedAt: now(),
            waitingFor: null,
        });
    }
    /*
     * Reopens a restored upload's bytes from its stash, as the file the journal
     * described. Only a stash that is gone counts as lost; a lock pauses the
     * upload as any lock does, and anything else keeps the stash for a retry.
     */
    async function fromStash(u: Internal): Promise<UploadFile | 'lost' | 'locked' | 'later'> {
        const described = u.entry?.file ?? u.queued?.file;
        if (!u.stash || !options.stash || !described) return 'lost';
        try {
            return await options.stash.open(u.stash, described);
        } catch (error) {
            if (error instanceof StashGone) return 'lost';
            return isLockError(error) ? 'locked' : 'later';
        }
    }

    /* Begin: node envelopes (new file), content key, and the server's reservation. */
    /*
     * The upload's ids, derived in the workspace it lands in (the owner's, for a
     * folder shared with an editor) from fresh seeds the server derives again.
     * Minted once per attempt: a begin sent again reuses them and their seeds.
     */
    async function mintIds(u: Internal, workspaceId: string) {
        if (u.seeds) return;
        const node = u.replaces ? null : await newId('node', workspaceId);
        const version = await newId('version', workspaceId);
        const object = await newId('object', workspaceId);
        u.nodeId = node ? node.id : u.replaces!.id;
        u.versionId = version.id;
        u.objectId = object.id;
        u.seeds = { node: node?.seed ?? null, version: version.seed, object: object.seed };
    }

    async function prepare(u: Internal) {
        const generation = u.generation;
        const file = u.file;
        const parent = u.parent;
        if (!file || !parent) throw new Error('This upload has no file.');
        set(u, { status: 'preparing', startedAt: u.item.startedAt ?? now() });
        options.onEvent?.({ type: 'started', item: u.item });
        u.preparing = true;
        try {
            await prepareInner(u, generation, file, parent);
        } finally {
            u.preparing = false;
        }
    }
    /*
     * `target` once nothing refuses it: a refusal that is only a family folder's
     * key change still on its way waits (looked up again every recheck), any
     * other refusal throws. Null when the upload was cancelled or restarted
     * meanwhile. While it waits the upload says why and holds no slot; it keeps
     * saying so until its begin or attach lands, since the server may still
     * refuse it (keyChangeRefused).
     */
    async function untilWritable(
        u: Internal,
        generation: number,
        target: { parent: DriveNode; replaces?: DriveNode },
        lookup: () => Promise<{ parent: DriveNode; replaces?: DriveNode }>,
    ): Promise<{ parent: DriveNode; replaces?: DriveNode } | null> {
        let { parent, replaces } = target;
        let refused = refusalOf(parent, replaces);
        while (refused && waitsOf(parent, replaces)) {
            set(u, { waitingFor: refused });
            if (!(await pauseForKeyChange(u, generation, parent))) return null;
            if (u.item.status === 'cancelled') return null;
            const fresh = await lookup().catch(() => null);
            if (u.generation !== generation) return null;
            if (fresh) {
                // A produced version whose file left its folder while it waited is stale, never
                // written under the file as it was before the wait.
                if (u.produced && replaces && !fresh.replaces) throw new StaleVersionError(null);
                parent = fresh.parent;
                if (replaces && fresh.replaces) replaces = fresh.replaces;
            }
            refused = refusalOf(parent, replaces);
        }
        if (refused) throw new Error(refused);
        return { parent, replaces };
    }
    /*
     * One pause while `u` waits out a key change: the app's (which learns of
     * the run and lets this device's walk join it), or a plain recheck. Never
     * past the give-up: the first pause of an attempt starts the clock, and a
     * pause that would run past it ends there and fails the upload, so nothing
     * waits forever, however the app's pause behaves. The pause itself holds no
     * slot; the look and the seal after it wait for one, so the queue never runs
     * more than maxActiveFiles at once. False when the run was cancelled,
     * discarded or started over meanwhile: it answers for nothing, not even the
     * give-up.
     */
    async function pauseForKeyChange(
        u: Internal,
        generation: number,
        target: DriveNode | null | undefined,
        /* What ends the pause, when it isn't the walk reaching `target` that is waited for. */
        until?: Promise<void>,
    ) {
        const current = () => u.generation === generation && uploads.get(u.item.id) === u;
        if (!current()) return false;
        const since = (u.keyChangeSince ??= now());
        const deadline = since + (options.keyChangeGiveUpMs ?? KEY_CHANGE_GIVE_UP_MS);
        if (now() >= deadline) throw new Error(KEY_CHANGE_GAVE_UP);
        const attempt = ++u.keyChangePauses;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const giveUp = new Promise<void>((resolve) => {
            timer = setTimeout(resolve, deadline - now());
        });
        const pause =
            until ??
            (options.keyChangePause && target
                ? options.keyChangePause(target, attempt).catch(() => {})
                : new Promise<void>((resolve) =>
                      setTimeout(resolve, options.keyChangeRecheckMs ?? KEY_CHANGE_RECHECK_MS),
                  ));
        u.pausing = true;
        try {
            void schedule();
            await Promise.race([pause, giveUp]);
            clearTimeout(timer);
            if (!current()) return false;
            if (now() >= deadline) throw new Error(KEY_CHANGE_GAVE_UP);
            // One whose parts are on their way goes on with them: queued for a slot, it would keep theirs from the rest.
            while (
                u.item.status !== 'uploading' &&
                [...uploads.values()].filter(isActive).length >= maxActiveFiles
            ) {
                await slotFreed();
                if (!current()) return false;
            }
            return true;
        } finally {
            clearTimeout(timer);
            u.pausing = false;
        }
    }
    /*
     * `writable`, waited for where this upload's own checks run again. While it is a key change this
     * tab is making that holds writes back, the upload waits it out as it does a walk's: for as long as
     * that takes, saying so, and without a slot; then its folder is looked up again. False when it was
     * cancelled or restarted meanwhile.
     */
    async function admitted(u: Internal, generation: number, workspaceId: string) {
        for (;;) {
            try {
                await admit(u, generation, () => stillCurrent(u, options.writable?.(workspaceId)));
                return u.generation === generation && u.item.status !== 'cancelled';
            } catch (error) {
                if (!isKeyChangePending(error)) throw error;
                if (u.generation !== generation) return false;
                set(u, { waitingFor: pendingKeyChange().message });
                const settled = options.keysSettled?.(workspaceId);
                if (!(await pauseForKeyChange(u, generation, u.parent ?? u.replaces, settled)))
                    return false;
                u.lookAgain = true;
            }
        }
    }
    /*
     * `waiting`, with a produced version's question asked as soon as it can be: one kept waiting looks
     * for itself, after a second and again if the wait fails, whether the file moved on from the
     * version its work started from. That takes only a read, which nothing holds back, and the person
     * decides about a file that changed, rather than hear that HushOS hasn't caught up.
     */
    async function stillCurrent(u: Internal, waiting: Promise<void> | undefined) {
        if (!waiting || !u.produced || !u.replaces || u.uploadId) return waiting;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const look = async (error: unknown) => {
            const found = await staleOrSame(u, error);
            if (found instanceof StaleVersionError) throw found;
        };
        try {
            await Promise.race([
                waiting,
                new Promise<void>((_, reject) => {
                    timer = setTimeout(() => void look(null).catch(reject), STALE_LOOK_MS);
                }),
            ]);
        } catch (error) {
            if (isBehind(error) && !isKeyChangePending(error)) await look(error);
            throw error;
        } finally {
            clearTimeout(timer);
            // Left behind by the question, it answers for nothing.
            waiting.catch(() => {});
        }
    }
    /*
     * The server refused a begin or an attach because a family folder's key
     * change has not reached the folder or the file (409 rotating). The app may
     * not have heard of it (it started a moment ago), so nothing on this device
     * said to wait: the upload waits now, says so, and is looked up and sealed
     * again once the pause ends. False when it was cancelled or restarted
     * meanwhile.
     */
    async function keyChangeRefused(
        u: Internal,
        generation: number,
        error: DriveApiError,
        target: DriveNode,
    ) {
        set(u, { waitingFor: error.message });
        // The range this upload's epoch came from was drawn before the change, most likely: once for
        // each range, however many files of it are refused.
        const pool = epochPools.get(target.workspaceId);
        if (pool && u.keyEpoch >= pool.from && u.keyEpoch < pool.end)
            dropEpochs(target.workspaceId);
        if (!(await pauseForKeyChange(u, generation, target))) return false;
        if (u.item.status === 'cancelled') return false;
        u.lookAgain = true;
        return true;
    }
    /* The upload got past a key change (or never met one): its wait, if any, is over. */
    function keyChangeOver(u: Internal) {
        u.keyChangePauses = 0;
        u.keyChangeSince = null;
        if (u.item.waitingFor) set(u, { waitingFor: null });
    }
    function waitsOf(parent: DriveNode, replaces: DriveNode | undefined) {
        const waits = options.waitsForKeyChange;
        if (!waits) return false;
        if (options.refuseWrite?.(parent)) return waits(parent);
        return replaces ? waits(replaces) : false;
    }
    /* The version a new version must find current: the one its work started from, for a produced one. */
    function expectedOf(u: Internal) {
        if (u.produced && u.produced.startedFrom !== undefined) return u.produced.startedFrom;
        if (u.expected !== undefined) return u.expected;
        return u.replaces?.currentVersion?.id ?? null;
    }
    /*
     * A produced version the server refused `stale` at begin, or found moved at completion
     * (`currentVersionId`, when the server named it): stale when the file's current version is
     * not the one its work started from. A `stale` that is only the file's key having moved
     * (its version still the same) is the error as it was.
     */
    async function staleOrSame(
        u: Internal,
        error: unknown,
        named?: { currentVersionId?: unknown },
    ) {
        if (named && 'currentVersionId' in named) {
            const current = (named.currentVersionId as string | null) ?? null;
            return current === expectedOf(u) ? error : new StaleVersionError(current);
        }
        const lookup = openNodes;
        const row = u.entry ?? u.queued;
        if (!lookup || !row) return error;
        const fresh = await lookup(row, { fresh: true }).catch(() => null);
        // No answer: as it was. The file gone from its folder: stale with no version, as an attach finds it.
        if (!fresh) return error;
        if (!fresh.replaces) return new StaleVersionError(null);
        const current = fresh.replaces.currentVersion?.id ?? null;
        return current === expectedOf(u) ? error : new StaleVersionError(current);
    }
    /*
     * Ends a produced version that found someone else's current: its reservation released, the
     * worker's keys and bytes dropped, no conflict copy made. It cannot be retried; the save's
     * choices start from `stale`.
     */
    async function staleOut(u: Internal, error: StaleVersionError) {
        u.generation++;
        clearBackoff(u);
        u.inFlight.clear();
        // Released when the abort answered: aborted, or nothing there to let go.
        const released = !u.uploadId
            ? true
            : await api.abortUpload(workspaceOf(u), u.uploadId).then(
                  () => true,
                  (failure: unknown) => abortSettled(failure),
              );
        await rpc('driveUploadForget', { objectId: u.objectId }).catch(() => {});
        await journalForget(u);
        u.uploadId = null;
        u.prepared = false;
        set(u, {
            status: 'failed',
            error: error.message,
            errorCode: 'stale',
            stale: { currentVersionId: error.currentVersionId, released },
            needsFile: true,
            hasHandle: false,
            finishedAt: now(),
            waitingFor: null,
        });
        options.onEvent?.({ type: 'failed', item: u.item });
        void schedule();
    }
    function refusalOf(parent: DriveNode, replaces: DriveNode | undefined) {
        return (
            options.refuseWrite?.(parent) ??
            (replaces ? (options.refuseWrite?.(replaces) ?? null) : null)
        );
    }
    /* What to do about a file of the same name, asked again (TransferManagerOptions.askReplace). */
    async function askAgain(u: Internal, parent: DriveNode) {
        if (!options.askReplace || !options.childrenNow) throw new Error(CHOOSE_AGAIN);
        const generation = u.generation;
        const name = u.item.name;
        const { childrenNow } = options;
        const children = await ask(u, generation, () => childrenNow(parent));
        if (u.generation !== generation) return;
        // The file of its name as it is now: the one it was queued over may be called something else.
        const over = children.find(
            (child) => child.kind === 'file' && nameKey(child.name) === nameKey(name),
        );
        const answer = over
            ? await options.askReplace({ name, parent, over, children })
            : { keep: name };
        if (u.generation !== generation) return;
        if (answer === null) {
            await cancel(u.item.id);
            return;
        }
        u.replaces = answer === 'replace' ? over : undefined;
        u.nodeId = u.replaces?.id ?? '';
        u.expected = u.replaces ? (u.replaces.currentVersion?.id ?? null) : undefined;
        u.attributes = attributesOf(u.replaces?.metadata?.attributes);
        if (answer !== 'replace') set(u, { name: answer.keep });
        if (!u.queued) return;
        u.queued = {
            ...u.queued,
            name: u.item.name,
            replacesId: u.replaces?.id ?? null,
            expectedVersionId: u.expected,
            attributes: u.attributes,
        };
        await journalOf(u)
            ?.putQueued(u.queued)
            .catch(() => {});
    }
    /*
     * What a new file's record will say of its bytes, with each chunk hashed in the worker on the way: the
     * record is sealed at begin, before any byte is encrypted. A picture's details are read from the same
     * bytes in memory as its hash, never from the file a second time. Whatever can't be read is not known;
     * only a lock, or bytes that are gone, stop the upload. Null when the upload was cancelled meanwhile.
     */
    async function describePhoto(u: Internal, generation: number, file: UploadFile) {
        const { readPhoto } = options;
        const named = { name: u.item.name, type: file.type };
        const kindOnly = (await readPhoto?.(named, null)) ?? UNKNOWN_PHOTO;
        // A picture that can't be read is still hashed.
        const about = async (bytes: Uint8Array[]) =>
            (await readPhoto?.(named, bytes).catch(() => null)) ?? kindOnly;
        // A fed file's bytes come once, as it is sent, one that changed as it was sent may again, and a
        // large one would keep the person waiting for its first byte.
        if (u.changing || file.size > PHOTO_READ_MAX || (inMemory(file) && file.feed))
            return photoOf(kindOnly, u.source);
        let details = u.details ?? kindOnly;
        try {
            let whole: Uint8Array | null = null;
            if (inMemory(file)) {
                if (!u.details && !detached(file)) details = await about(file.parts);
                u.details = details;
            } else if (kindOnly.kind === 'picture') {
                whole = new Uint8Array(await file.arrayBuffer());
                details = await about([whole]);
            }
            const from = await bytesFor(u, file);
            for (let index = 0; index === 0 || index * CHUNK_SIZE < file.size; index++) {
                if (u.generation !== generation) return null;
                const bytes = whole?.slice(index * CHUNK_SIZE, (index + 1) * CHUNK_SIZE);
                await rpc(
                    'driveUploadHash',
                    {
                        objectId: u.objectId,
                        file: from,
                        size: file.size,
                        index,
                        ...(bytes && { bytes }),
                    },
                    bytes && { transfer: [bytes.buffer] },
                );
            }
        } catch (error) {
            if (isLockError(error) || isSourceGone(error)) throw error;
            // What of it was hashed is no hash of the file: the worker says so of its own accord.
            details = kindOnly;
        }
        return u.generation === generation ? photoOf(details, u.source) : null;
    }
    /*
     * A document's later save in an editing session (`amends`) leaves the record as it is: the session's
     * first took the value there was out, no document's names a place, and one saved every few seconds
     * would get a record each time. A picture's or a video's says a new one at each save, and a record the
     * save before is still owed goes with this one.
     */
    async function keepsRecord(u: Internal, file: UploadFile) {
        if (!u.replaces || !u.produced?.editSession?.amends) return false;
        if (options.owedPhotos?.has(u.replaces.id)) return false;
        const named = { name: u.item.name, type: file.type };
        const kind = (await options.readPhoto?.(named, null))?.kind;
        return kind !== 'picture' && kind !== 'video';
    }
    /*
     * The record over a tool's new version that takes something out of a photo (`removes`), or the reason
     * it can't be sealed: the save is refused then. Undefined where this person's goes in later, as a
     * rename (sealPhotoRecord).
     */
    async function sealOver(
        replaces: DriveNode,
        photo: string,
        version: Pick<NodeMetadata, 'size' | 'modified'>,
    ) {
        if (!replaces.metadata) throw new Error(KEY_MOVED);
        try {
            return await options.sealPhotoRecord?.(replaces, photo, version);
        } catch (error) {
            const waits = isKeyChangePending(error) || isItemChanged(error) || isBehind(error);
            throw waits || isLockError(error) ? error : new Error(RECORD_UNSURE);
        }
    }
    async function prepareInner(
        u: Internal,
        generation: number,
        file: UploadFile,
        parent: DriveNode,
    ) {
        // An in-memory file brings its thumbnail: rendering one would need its bytes in a Blob.
        if (inMemory(file))
            u.thumbnail ??= Promise.resolve({ picture: file.thumbnail ?? null, lengthMs: null });
        else if (options.thumbnail && !u.thumbnail) {
            const render = options.thumbnail;
            u.thumbnail = render(file, u.item.mime)
                .then(async (made) => ({
                    picture: made?.picture?.size
                        ? new Uint8Array(await made.picture.arrayBuffer())
                        : null,
                    lengthMs: made?.lengthMs ?? null,
                }))
                .catch(() => ({ picture: null, lengthMs: null }));
        }
        if (u.queued?.replacesId && !u.replaces) throw new Error(REPLACED_GONE);
        if (u.replaces && !u.produced && u.expected === undefined) {
            await askAgain(u, parent);
            if (u.generation !== generation || u.item.status === 'cancelled') return;
        }
        const workspaceId = workspaceOf(u);
        // The destination confirmed before an epoch is allocated or a folder held for it.
        if (!(await admitted(u, generation, workspaceId))) return;
        await mintIds(u, workspaceId);
        if (u.generation !== generation) return;
        const seeds = u.seeds!;
        const details = (await keepsRecord(u, file))
            ? null
            : await describePhoto(u, generation, file);
        if (u.generation !== generation) return;
        // Nothing is said of one that changes as it is sent.
        if (details?.kind === 'video' && !u.changing) {
            const made = await u.thumbnail;
            if (u.generation !== generation) return;
            details.lengthMs = made?.lengthMs ?? details.lengthMs;
        }
        const metadata: NodeMetadata = {
            name: u.item.name,
            mime: u.item.mime,
            size: u.item.size,
            modified: file.lastModified ? new Date(file.lastModified).toISOString() : null,
            ...(u.attributes ? { attributes: u.attributes } : {}),
        };
        // Hashed as it is encrypted, for a record that goes with the completion (recordAtEnd): every new
        // version's, whatever it is, and a large new file's. Not a small one's, fed as it is made: a
        // record there would tell the server so. Nor a run's new file: its clean-up deletes only what
        // is as it was made, metadata version 1.
        const hashAsSent =
            !!details &&
            !u.changing &&
            (u.replaces !== undefined || (!u.produced && file.size > PHOTO_READ_MAX));
        // Sealed, then begun; sealed again from a fresh look each time the server says a key
        // change has not reached the folder yet (409 rotating), until it takes it or the wait
        // gives up. Nothing the server refused is sent again: its envelopes are under keys the
        // key change is replacing.
        let sealed:
            | {
                  nodeEnvelopes: JournalEntry['node'];
                  prepared: CryptoResults['driveUploadPrepare'];
                  begun: Awaited<ReturnType<DriveApi['beginUpload']>>;
              }
            | undefined;
        /* A produced version's begin refused only for its key (its version the same): looked up again once. */
        let keyOnlyLooked = false;
        // Into someone else's drive: looked up once before anything is sealed, whatever was listed
        // (inShare). An editor's save is not, since the server alone says which version is current
        // (see below); it is checked there, and looked up again when refused for a key.
        let lookFirst = u.item.shared === true && !(u.produced && u.replaces);
        /* The worker held other keys than the last look's: opened again by a listing of this upload's own. */
        let keysElsewhere = false;
        /* The store has come to check parts by their MD5 too, as a begin was told. */
        let md5 = false;
        while (!sealed) {
            /* All there is of a file of one part, for its begin to bring: sent at once then, with no request between. */
            let whole: { parts: [HashedPart]; versionSignature: string } | undefined;
            // Asked again here, right before a node or a content key is made: into the folder, or
            // as a new version under the file's own key, either may be waiting for a key change.
            let refused = refusalOf(parent, u.replaces);
            if ((refused || u.lookAgain || lookFirst) && openNodes && u.queued) {
                // The folder as it was when queued (or when the server last refused it) may be
                // under an older key than it is now (the walk may have reached it since): looked
                // up afresh, then asked again.
                // After a key-only refusal, from the server itself: a listing fetched moments ago
                // would still carry the key the server just refused.
                // Into someone else's drive, one from before this upload was queued won't do: the
                // version to replace was chosen from a newer one.
                const row = u.queued;
                const how = {
                    fresh: keyOnlyLooked || keysElsewhere,
                    ...(lookFirst && { since: row.createdAt }),
                };
                const fresh = await ask(u, generation, () => openNodes(row, how));
                if (u.generation !== generation) return;
                // A produced version whose file is no longer in its folder (moved, trashed,
                // deleted) is stale, as an attach finds it: never sealed under the file as it was.
                if (u.produced && u.replaces && !fresh.replaces) throw new StaleVersionError(null);
                // Looked at again for its keys, a replaced file must still be at the version this
                // upload set out to replace: one someone else made meanwhile is never overwritten.
                const moved =
                    u.replaces !== undefined &&
                    fresh.replaces !== undefined &&
                    (fresh.replaces.currentVersion?.id ?? null) !== expectedOf(u);
                if (u.lookAgain && moved)
                    throw u.produced
                        ? new StaleVersionError(fresh.replaces!.currentVersion?.id ?? null)
                        : new Error(VERSION_MOVED);
                parent = u.parent = fresh.parent;
                // Found moved by the first look in someone else's drive: sent for the version chosen
                // (expectedOf), for the server to refuse as it would in one's own.
                if (u.replaces && fresh.replaces) u.replaces = fresh.replaces;
                u.lookAgain = false;
                lookFirst = false;
                keysElsewhere = false;
                refused = refusalOf(parent, u.replaces);
            }
            // A key change still walking the folder: wait for it, then look again, rather than fail.
            const queued = u.queued;
            const lookup = openNodes;
            if (refused && queued && lookup) {
                const ready = await untilWritable(
                    u,
                    generation,
                    { parent, replaces: u.replaces },
                    () => lookup(queued),
                );
                if (!ready) return;
                parent = u.parent = ready.parent;
                if (u.replaces && ready.replaces) u.replaces = ready.replaces;
                refused = null;
            }
            if (refused) throw new Error(refused);
            let node: Parameters<DriveApi['beginUpload']>[1]['node'];
            let nodeEnvelopes: JournalEntry['node'] = null;
            let prepared: CryptoResults['driveUploadPrepare'];
            try {
                // With a content key of its own each time round, as the envelopes below have.
                u.photo =
                    details &&
                    (
                        await seal(u, generation, 'driveUploadPhoto', {
                            workspaceId,
                            objectId: u.objectId,
                            key: 'new',
                            details,
                        })
                    ).photo;
                if (u.replaces) {
                    // A produced version names the version its work started from, and the server
                    // decides at begin and at completion whether that is still current: never this
                    // device's listing, which may be behind a save it just made.
                    const session = u.produced?.editSession;
                    node = {
                        existing: true,
                        id: u.replaces.id,
                        keyEpoch: u.replaces.keyEpoch,
                        expectedVersionId: expectedOf(u),
                        // Held to the folder it was queued into: the server refuses it once the file
                        // moved, at begin and at completion. Every replacement says so, an editor's
                        // save and an ordinary one alike, so the server can't tell them apart.
                        expectedParentId: parent.id,
                        // And every replacement names an editing session: a fresh one when it isn't
                        // an editor's, so only a later save of a session (an amend) says it is one.
                        editSessionId: session?.id ?? crypto.randomUUID(),
                        amends: session?.amends ?? null,
                    };
                    u.keyEpoch = u.replaces.keyEpoch;
                    // Found out before anything is sent: what was taken out would stay in the record.
                    u.removes =
                        !!details && ((await options.takesOut?.(u.replaces, details)) ?? false);
                    if (u.removes && u.produced) await sealOver(u.replaces, u.photo!, metadata);
                    if (u.generation !== generation) return;
                } else {
                    const from = await ask(u, generation, () => takeEpoch(workspaceId));
                    // Never under a key a walk's batch holds pending in the folder (walk-holds.ts).
                    const { nodes } = await holdFolder(worker, workspaceId, parent, () =>
                        seal(u, generation, 'driveCreateNodes', {
                            workspaceId,
                            nodes: [
                                {
                                    id: u.nodeId,
                                    kind: 'file',
                                    parentId: parent.id,
                                    parentKeyEpoch: parent.keyEpoch,
                                    keyEpoch: from,
                                    metadata: withPhoto(metadata, u.photo!),
                                    // A saved copy is signed by where it came from: saved from a link,
                                    // re-locked when the original did not verify, ordinary when it did.
                                    signAs: u.signAs.metadata,
                                },
                            ],
                        }),
                    );
                    u.keyEpoch = from;
                    nodeEnvelopes = {
                        keyEnvelope: nodes[0]!.keyEnvelope,
                        metadataEnvelope: nodes[0]!.metadataEnvelope,
                        metadataVersion: 1,
                    };
                    node = {
                        existing: false,
                        id: u.nodeId,
                        idSeed: seeds.node!,
                        parentId: parent.id,
                        parentKeyEpoch: parent.keyEpoch,
                        keyEpoch: from,
                        keyEnvelope: nodeEnvelopes.keyEnvelope,
                        metadataEnvelope: nodeEnvelopes.metadataEnvelope,
                        metadataSignature: nodes[0]!.metadataSignature,
                    };
                }
                if (u.generation !== generation) return;
                // The thumbnail is sealed as the object's trailer at prepare, so its render
                // is waited for here: after this, nothing about the object changes.
                const thumbnail = (await u.thumbnail)?.picture;
                if (u.generation !== generation) return;
                // A fresh content key, under the node key just made (or the replaced file's key as
                // just looked up): the worker forgets any it held for this object first.
                const signs = await ask(u, generation, async () => options.signsParts?.() ?? null);
                if (u.generation !== generation) return;
                prepared = await seal(u, generation, 'driveUploadPrepare', {
                    workspaceId,
                    nodeId: u.nodeId,
                    versionId: u.versionId,
                    objectId: u.objectId,
                    // The epoch begin names: never sealed under any other.
                    keyEpoch: u.keyEpoch,
                    plaintextSize: u.item.size,
                    thumbnail: thumbnail?.byteLength ? thumbnail : null,
                    hash: hashAsSent,
                    signAs: u.signAs.version,
                    ...(signs && { contentSuite: SIGNED_CONTENT_SUITE }),
                });
                md5 ||= signs?.md5 === true;
                u.ahead = null;
                // Not one that is still being made: its bytes come as it is sent.
                if (
                    prepared.contentSuite === SIGNED_CONTENT_SUITE &&
                    prepared.chunkCount === 1 &&
                    !(inMemory(file) && file.feed)
                ) {
                    if (u.generation !== generation) return;
                    u.ahead = await rpc('driveUploadEncrypt', {
                        objectId: u.objectId,
                        file: await bytesFor(u, file),
                        index: 0,
                        ...(md5 && { md5 }),
                    });
                    const { versionSignature } = await seal(u, generation, 'driveUploadSign', {
                        workspaceId,
                        objectId: u.objectId,
                        signAs: u.signAs.version,
                    });
                    whole = { parts: [hashedPart(1, u.ahead)], versionSignature };
                }
            } catch (error) {
                // The worker will not seal under a folder key a key change has not reached:
                // waited out like the server's 409 rotating, then sealed again from a fresh look.
                keysElsewhere = isItemChanged(error);
                if (!(isKeyChangePending(error) || keysElsewhere) || !openNodes || !u.queued)
                    throw error;
                if (u.generation !== generation) return;
                // Kept back by a key change of this tab's own: waited out until that settles.
                if (isBehind(error)) {
                    if (!(await admitted(u, generation, workspaceId))) return;
                    u.lookAgain = true;
                    continue;
                }
                if (!(await keyChangeRefused(u, generation, pendingKeyChange(), parent))) return;
                continue;
            }
            u.prepared = true;
            if (u.generation !== generation) return;
            u.checks = prepared.checks ?? undefined;
            u.hashing = hashAsSent && !u.checks;
            u.ending = details && (u.replaces || u.hashing) ? { details, metadata } : null;
            // Padded: the object has the chunks of its bucket, which may be more than the file needs.
            set(u, { total: prepared.ciphertextSize, chunkCount: prepared.chunkCount });
            let begun: Awaited<ReturnType<DriveApi['beginUpload']>>;
            // Known while on its way, so a release can wait for the reservation it makes.
            let answer: Promise<string | null> | undefined;
            try {
                const input: Parameters<DriveApi['beginUpload']>[1] = {
                    node,
                    versionId: u.versionId,
                    versionIdSeed: seeds.version,
                    objectId: u.objectId,
                    objectIdSeed: seeds.object,
                    contentKeyEnvelope: prepared.contentKeyEnvelope,
                    ...(prepared.versionSignature && {
                        versionSignature: prepared.versionSignature,
                    }),
                    keyId: prepared.keyId,
                    contentNonce: prepared.contentNonce,
                    contentSuite: prepared.contentSuite,
                    chunkCount: prepared.chunkCount,
                    ciphertextSize: String(prepared.ciphertextSize),
                    ...whole,
                    // A move: the server deletes the source when this completes, in the same
                    // transaction (UploadMove).
                    ...(u.item.move && { moveOf: u.item.move.of }),
                };
                // Sent again as it is when its answer was lost: the server knows it for the same begin.
                // One that is signed on its way may have been cancelled meanwhile.
                const request = ask(u, generation, () =>
                    dispatch(
                        async () => {},
                        () => api.beginUpload(workspaceId, input),
                        {
                            check: () => checkWanted(u, generation),
                        },
                    ).catch((error: unknown) => {
                        u.unheard ||= passing(error) !== null && makingRoom(error) === null;
                        throw error;
                    }),
                );
                answer = request.then(
                    (result) => result.upload.id,
                    () => null,
                );
                beginning.set(u, { workspaceId, answer });
                begun = await request;
                u.unheard = false;
            } catch (error) {
                dropAhead(u);
                // Those ids are taken, by an earlier begin of this very upload most likely.
                if (u.unheard && (error as Partial<DriveApiError>)?.code === 'conflict')
                    throw new BeginAfresh();
                // Kept back while the feed was behind (the write gate never waits inside a request):
                // waited for in `writable`, as long as it lets work wait, then sealed afresh.
                if (isBehind(error)) {
                    if (!(await admitted(u, generation, workspaceId))) return;
                    // A move is kept back by the place it leaves as much as by where it lands.
                    const from = u.item.move?.of.workspaceId;
                    if (from && !(await admitted(u, generation, from))) return;
                    if (openNodes && u.queued) u.lookAgain = true;
                    continue;
                }
                if (refusalAsks(error) === 'md5' && whole && !md5) {
                    md5 = true;
                    continue;
                }
                // An amend the session's version no longer takes (the server says so: its version
                // is still the one this save started from): saved as a new version after it, in the
                // same session, at once. Asked before any key-change wait, which it isn't.
                const session = u.produced?.editSession;
                if (
                    u.replaces &&
                    session?.amends &&
                    isStale(error) &&
                    ((error as DriveApiError).data as { amendRefused?: unknown } | undefined)
                        ?.amendRefused === true
                ) {
                    u.produced!.editSession = { ...session, amends: null };
                    continue;
                }
                // A produced version the server found stale naming another version than the one its
                // work started from (or none: gone from its folder): someone else's save, whatever key
                // change this upload waited out before. The save's choices, never another wait.
                const named = (error as DriveApiError).data as
                    | { currentVersionId?: string | null }
                    | undefined;
                if (
                    u.produced &&
                    u.replaces &&
                    isStale(error) &&
                    named &&
                    'currentVersionId' in named &&
                    (named.currentVersionId ?? null) !== expectedOf(u)
                )
                    throw new StaleVersionError(named.currentVersionId ?? null);
                // A produced version the server found stale: named by the version current now,
                // as the server says it (`currentVersionId`), or as looked up afresh when it doesn't.
                if (u.produced && u.replaces && isStale(error) && u.keyChangePauses === 0) {
                    const stale = await staleOrSame(
                        u,
                        error,
                        (error as DriveApiError).data as { currentVersionId?: unknown } | undefined,
                    );
                    if (stale instanceof StaleVersionError) throw stale;
                    if (u.generation !== generation) return;
                    // Only its key moved, its version the same: never a version race. The file is
                    // looked up again and sealed afresh under the keys found, once, its amend kept;
                    // a second such refusal (or no way to look) is a failure, never `stale`.
                    if (keyOnlyLooked || !openNodes || !u.queued) throw new Error(KEY_MOVED);
                    keyOnlyLooked = true;
                    u.lookAgain = true;
                    continue;
                }
                // Without a way to look the folder up again there is nothing to seal afresh from.
                if (!openNodes || !u.queued || moveRefused(error)) throw error;
                if (u.generation !== generation) return;
                // The server asks `rotating` before `stale`: once this upload has waited, a walk
                // that reached the folder between the look and the begin answers `stale`, and it
                // is the same wait ending, looked at again within the same deadline.
                // In someone else's drive a `stale` before any wait is its owner's key change too,
                // begun since the look (the epoch sent was the folder's then), unless it names
                // another version: the folder is looked up and sealed for again, as elsewhere.
                const keyMoved =
                    isStale(error) &&
                    (u.keyChangePauses > 0 ||
                        (u.item.shared === true &&
                            (!u.replaces ||
                                (named &&
                                    'currentVersionId' in named &&
                                    (named.currentVersionId ?? null) === expectedOf(u)))));
                if (!isRotating(error) && !keyMoved) throw error;
                if (!(await keyChangeRefused(u, generation, error as DriveApiError, parent)))
                    return;
                continue;
            } finally {
                if (answer && beginning.get(u)?.answer === answer) beginning.delete(u);
            }
            sealed = { nodeEnvelopes, prepared, begun };
        }
        const { nodeEnvelopes, prepared, begun } = sealed;
        if (u.generation !== generation) {
            await api.abortUpload(workspaceId, begun.upload.id).catch(() => {});
            return;
        }
        keyChangeOver(u);
        u.uploadId = begun.upload.id;
        u.produced?.onBegun?.({
            workspaceId,
            uploadId: begun.upload.id,
            nodeId: u.nodeId,
            versionId: u.versionId,
        });
        rememberUrls(u, begun.parts, begun.urlExpiresAt);
        u.signed =
            prepared.contentSuite === SIGNED_CONTENT_SUITE
                ? signedParts(u, begun.upload, u.ahead && { known: [1], signed: true })
                : null;
        if (u.ahead) u.digests.set(1, u.ahead.digest);
        u.entry = {
            id: u.item.id,
            workspaceId,
            uploadId: begun.upload.id,
            nodeId: u.nodeId,
            versionId: u.versionId,
            objectId: u.objectId,
            idSeeds: seeds,
            parentId: parent.id,
            parentName: parent.name,
            parentKeyEpoch: parent.keyEpoch,
            keyEpoch: u.keyEpoch,
            name: u.item.name,
            newNode: !u.replaces,
            expectedVersionId: u.replaces ? expectedOf(u) : null,
            node: nodeEnvelopes,
            contentKeyEnvelope: prepared.contentKeyEnvelope,
            contentNonce: prepared.contentNonce,
            contentSuite: prepared.contentSuite,
            thumbnail: prepared.thumbnail,
            ...(u.photo && { photo: u.photo }),
            ...(u.checks && { checks: u.checks }),
            ciphertextSize: prepared.ciphertextSize,
            file: {
                name: file.name,
                size: file.size,
                lastModified: file.lastModified,
                type: file.type,
            },
            handle: u.handle,
            origin: u.item.origin,
            ...(u.item.shared && { shared: true }),
            signAs: u.signAs,
            ...(u.attributes ? { attributes: u.attributes } : {}),
            stash: u.stash,
            move: u.item.move ?? null,
            parts: u.ahead ? { 1: { digest: u.ahead.digest } } : {},
            finishAsked: false,
            expiresAt: begun.upload.expiresAt,
            createdAt: now(),
            updatedAt: now(),
        };
        await journalOf(u)?.put(u.entry);
        // A pause during preparation holds here: everything a resume needs is in place, nothing is sent.
        if (u.item.status !== 'paused') set(u, { status: 'uploading' });
    }

    /* Encrypt, journal the digest, then send. The digest is on disk before the PUT starts. */
    async function putPart(u: Internal, part: number) {
        const generation = u.generation;
        const lock = locks;
        const index = part - 1;
        const file = u.file;
        if (!file) return;
        // Taken before anything is awaited: a schedule() while its address is fetched (a fed file
        // schedules at every piece) must not hand the same part out again.
        const progress = { loaded: 0, total: 0 };
        u.inFlight.set(part, progress);
        // Let go of only by its own attempt: a start over or a lock meanwhile cleared it, and a new one may hold it.
        const { signed } = u;
        /* Sealed and not sent: the worker holds it for this try alone. */
        let held = false;
        const unreserve = () => {
            if (u.inFlight.get(part) !== progress) return;
            u.inFlight.delete(part);
            if (held)
                void rpc('driveUploadCancel', { objectId: u.objectId, index }).catch(() => {});
        };
        let entry = urlOf(u, part);
        /* Its address was asked for now, for this try. */
        let fresh = false;
        /* Whether it has an address, asked for by `from` where it lacks one; if not, it was seen to. */
        const addressed = async (from: () => Promise<PartAddress | null>) => {
            if (!entry) {
                try {
                    entry = await from();
                } catch (error) {
                    unreserve();
                    // It was locked and goes on since, and this part with another try.
                    if (signed && u.signed !== signed) {
                        void schedule();
                        return false;
                    }
                    const passes = passing(error);
                    if (!passes) throw error;
                    if (!sending(u, generation)) {
                        void schedule();
                        return false;
                    }
                    await sendAgain(
                        u,
                        generation,
                        part,
                        wordsOf(u, error, 'The upload failed.'),
                        passes,
                        lock,
                    );
                    return false;
                }
                fresh = true;
            }
            if (!sending(u, generation)) {
                unreserve();
                // Its slot is free again (paused while its address was fetched): another upload may take it.
                void schedule();
                return false;
            }
            if (entry) return true;
            unreserve();
            throw new Error('No upload URL for this part.');
        };
        // In suite 4 it is asked for by what the part is, once that is sealed.
        if (!signed && !(await addressed(() => newUrl(u, generation, part)))) return;
        ensureTicker();
        // Paused it starts over as well, and stays paused; one that failed meanwhile stays failed.
        const changed = async () => {
            unreserve();
            if (!stands(u, generation) || u.item.status === 'failed') return;
            u.changing = true;
            await startOver(u);
        };
        const stopped = async (error: unknown) => {
            unreserve();
            if (u.generation !== generation) return;
            if (isLockError(error)) {
                locked();
                return;
            }
            if (isSourceGone(error)) {
                await sourceGone(u);
                return;
            }
            if (!sending(u, generation)) return void schedule();
            fail(u, wordsOf(u, error, 'The upload failed.'));
        };
        let encrypted: CryptoResults['driveUploadEncrypt'];
        try {
            const { ahead } = u;
            u.ahead = null;
            encrypted =
                ahead ??
                (await rpc('driveUploadEncrypt', {
                    objectId: u.objectId,
                    file: await bytesFor(u, file),
                    index,
                    ...(signed?.md5() && { md5: true }),
                }));
            // Sent before under this key and nonce with other bytes (the file changed under us):
            // sending these too would hand the store two plaintexts under one nonce. Start over.
            const before = u.digests.get(part) ?? u.entry?.parts[part]?.digest;
            if (before !== undefined && before !== encrypted.digest) {
                return await changed();
            }
            // Other bytes than the ones its record names the hash and the details of: sent again as a
            // file that changes, its record saying neither.
            const check = u.checks?.[index];
            if (check !== undefined && check !== encrypted.check) {
                return await changed();
            }
            u.digests.set(part, encrypted.digest);
            await journalPart(u, part, { digest: encrypted.digest });
            if (!sending(u, generation)) {
                unreserve();
                void schedule();
                return;
            }
        } catch (error) {
            return await stopped(error);
        }
        if (signed) {
            held = true;
            if (!(await addressed(() => signed.address(hashedPart(part, encrypted))))) return;
            try {
                if (signed.signed()) await mayLand(u, generation);
            } catch (error) {
                return await stopped(error);
            }
            // It was locked and goes on since: this part with another try, and the worker may not hold it yet.
            if (u.signed !== signed || !sending(u, generation)) {
                unreserve();
                void schedule();
                return;
            }
        }
        held = false;
        // Kept for another try only now: one that was overtaken leaves no address that goes round the above.
        u.urls.set(part, entry!);
        const { url, headers } = entry!;
        let result: UploadPartResult;
        try {
            result = await rpc(
                'driveUploadSend',
                { objectId: u.objectId, index, url, ...(signed && { headers }) },
                {
                    idleTimeoutMs: 120_000,
                    onProgress: (raw) => {
                        const { objectId, index: at, loaded, total } = raw as UploadPartProgress;
                        if (objectId === u.objectId && at === index)
                            Object.assign(progress, { loaded, total });
                    },
                },
            );
        } catch (error) {
            return await stopped(error);
        }
        unreserve();
        if (u.generation !== generation) return;
        if (result.ok) {
            u.parts.set(part, { etag: result.etag, bytes: result.bytes });
            u.completedBytes += result.bytes;
            set(u, { partsDone: u.parts.size, loaded: loadedOf(u) });
            trimStored(u);
            void journalLanded(u, part, { etag: result.etag, bytes: result.bytes });
            void schedule();
            return;
        }
        if (result.cancelled) {
            emit();
            // Its slot is free now. A pause returns before a part queued behind a slow worker
            // step hears it was cancelled, so a resume in between skipped this part as in
            // flight: it is scheduled again here, or nothing ever would.
            void schedule();
            return;
        }
        // An address handed out before an outage may have run out, whatever this device's clock says of
        // it: one new one is asked for. The store refusing that one too means it.
        if (result.status === 403 && !fresh) {
            if (u.urls.get(part) === entry) u.urls.delete(part);
            void schedule();
            return;
        }
        if (!sending(u, generation)) return void schedule();
        // Something befell it on its way to the store, which takes nothing but what was hashed: once more.
        if (signed && result.status === 400 && !u.attempts.get(part)) {
            await sendAgain(u, generation, part, result.message, AT_ONCE, lock);
            return;
        }
        if (!result.retryable) {
            fail(u, result.message);
            return;
        }
        const passes = { unanswered: nobodyAnswered(result.status), waitMs: 0 };
        await sendAgain(u, generation, part, result.message, passes, lock);
    }

    /*
     * The file is done the moment its version is current, thumbnail and all. Nothing is said of
     * an upload cancelled or restarted meanwhile (`generation`): a cancel answers for it.
     */
    async function published(
        u: Internal,
        result: { node: NodeView | null },
        generation = u.generation,
    ) {
        if (u.generation !== generation || u.item.status === 'cancelled') return;
        await journalForget(u);
        // A cancel bumps the generation: one that came while the rows were forgotten wins.
        if (u.generation !== generation) return;
        set(u, {
            status: 'done',
            node: result.node,
            versionId: u.versionId || null,
            nodeId: u.nodeId || null,
            finishedAt: now(),
            loaded: u.item.total,
        });
        options.onEvent?.({ type: 'done', item: u.item });
        if (result.node) options.onPublished?.(result.node, u.item.parentId);
        await rpc('driveUploadForget', { objectId: u.objectId }).catch(() => {});
    }

    /*
     * Whether the published row reads as what was sent (driveUploadLanded). Null where that can't be told: another
     * version is there by now, its keys aren't here, or this device is locked. That is no word against a file that the
     * server published.
     */
    async function isAsSent(u: Internal, node: NodeView | null) {
        const { entry, versionId } = u;
        const version = node?.currentVersion;
        if (!inSuite4(u) || !entry || version?.id !== versionId) return null;
        if (version.objectId !== entry.objectId || version.contentNonce !== entry.contentNonce)
            return false;
        const { workspaceId, id: nodeId, keyEpoch } = node!;
        const { size: plaintextSize } = entry.file;
        const row = { workspaceId, nodeId, keyEpoch, plaintextSize };
        return rpc('driveUploadLanded', { ...row, version: signedVersionOf(version) }).then(
            ({ well }) => well,
            () => null,
        );
    }
    /* The row of one that was published with nobody here: a completion sent again answers with it, and changes nothing. */
    async function rowOfPublished(u: Internal) {
        try {
            const { node } = await api.completeUpload(workspaceOf(u), u.uploadId!, undefined);
            // As it is now: with a newer version, maybe, which isn't this upload's.
            return node?.currentVersion?.id === u.versionId ? node : null;
        } catch {
            return null;
        }
    }
    /*
     * Published, and in suite 4 looked at once more by its row, while the file is still at hand. One that isn't what was
     * sent has failed, and the person may send it anew; a copy's bytes are gone with it.
     */
    async function landedAs(u: Internal, result: { node: NodeView | null }) {
        const { generation } = u;
        const well = await isAsSent(u, result.node);
        if (u.generation !== generation) return;
        if (well !== false) return published(u, result, generation);
        if (onlyHere(u.item.origin) && !u.produced) return lost(u);
        if (u.replaces || u.entry?.newNode === false) {
            u.expected = u.versionId;
            if (u.queued) {
                u.queued = { ...u.queued, expectedVersionId: u.versionId };
                await journalOf(u)
                    ?.putQueued(u.queued)
                    .catch(() => {});
            }
        }
        // As one never begun, so that after a reload it is asked for and not taken for done.
        await journalRemove(u);
        if (u.generation !== generation) return;
        u.spoiled = true;
        // Its file is to be chosen again, which begins it anew.
        if (!u.file && u.item.needsFile)
            set(u, {
                status: 'paused',
                error: NOT_WHOLE,
                loaded: 0,
                partsDone: 0,
                startedAt: null,
            });
        else fail(u, NOT_WHOLE);
    }
    /* Finished without its file (`finishAlone`), which didn't work: as it was, and finished with the file once it is chosen. */
    function waitsForFile(u: Internal) {
        if (u.file || !u.item.needsFile) return false;
        set(u, { status: 'paused', error: null });
        return true;
    }

    /*
     * Sends one write where the write gate lets it leave: `record` (a run's, of what may be published)
     * once it is admitted, then the cancel and lock checks with the send.
     */
    const dispatch: NonNullable<TransferManagerOptions['dispatch']> =
        options.dispatch ??
        (async (record, send, { check }) => {
            try {
                await record();
                check();
            } catch (error) {
                throw markUnsent(error);
            }
            return send();
        });
    /*
     * The completion, sent again after waiting in `writable` whenever the write gate kept it back
     * while the feed was behind: cancelled or locked meanwhile, it is not sent, and neither is one
     * `writable` refuses. Never sent after the run recorded it, the run forgets it again.
     */
    /*
     * The server's word that it is a file. Anything else in its place (a network's own page or JSON) is
     * no answer: its journal and its sealed copy go once it is done.
     */
    function landed<T extends { status: string }>(result: T) {
        if (result.status === 'completed') return result;
        throw new DriveApiError(
            'The upload could not be finished.',
            'unavailable',
            502,
            undefined,
            { unanswered: true },
        );
    }
    async function completeWhenCaughtUp(
        u: Internal,
        generation: number,
        parts: { partNumber: number; etag: string }[] | undefined,
        record: CompletedNameInput | undefined,
    ) {
        // Written down before its last part went, and the server may have finished it since.
        const before = u.landing?.done === true;
        let recorded = before;
        let sent = false;
        let name = record;
        const recordRun = async () => {
            if (!recorded) {
                await journalFinish(u, generation);
                await u.produced?.beforeComplete?.();
            }
            recorded = true;
        };
        const check = () => checkWanted(u, generation);
        try {
            for (;;) {
                try {
                    return await ask(u, generation, () =>
                        dispatch(
                            recordRun,
                            async () =>
                                landed(
                                    await api.completeUpload(
                                        workspaceOf(u),
                                        u.uploadId!,
                                        parts,
                                        name,
                                    ),
                                ),
                            { check },
                        ).catch((error: unknown) => {
                            // Once one left, it may have landed, whatever kept the next from leaving.
                            sent ||= !isUnsent(error);
                            u.finishAsked ||= sent;
                            throw error;
                        }),
                    );
                } catch (error) {
                    // Its record is never why a file doesn't land: refused, it goes without one.
                    if (name && refusedRecord(error)) {
                        name = undefined;
                        continue;
                    }
                    if (!isBehind(error)) throw error;
                }
                if (!(await admitted(u, generation, workspaceOf(u)))) throw new Error('Cancelled.');
                check();
            }
        } catch (error) {
            if (recorded && !before && !sent) u.produced?.onCompleteUnsent?.();
            throw error;
        }
    }
    /*
     * The file's record with the `photo` value of the bytes that were sent, for the completion to put in
     * with them. A new file's is its version 2: it was sealed at version 1 before its bytes were read, and
     * two records of one version would leave the server to choose. None where the first one says as much
     * already (the hash is not known), and none where it can't be sealed: the file lands all the same.
     */
    async function recordAtEnd(u: Internal, generation: number) {
        const { ending, replaces, photo } = u;
        if (!ending || !photo) return undefined;
        if (replaces) return recordOver(u, generation, replaces, ending, photo);
        try {
            const workspaceId = workspaceOf(u);
            const end = u.hashing ? await photoAtEnd(u, generation, ending.details) : null;
            if (!end?.hashed) return undefined;
            const { metadataEnvelope, metadataSignature } = await seal(
                u,
                generation,
                'driveSealMetadata',
                {
                    workspaceId,
                    nodeId: u.nodeId,
                    kind: 'file',
                    keyEpoch: u.keyEpoch,
                    metadataVersion: 2,
                    metadata: withPhoto(ending.metadata, end.photo),
                    signAs: u.signAs.metadata,
                },
            );
            return {
                metadataVersion: 1,
                keyEpoch: u.keyEpoch,
                metadataEnvelope,
                metadataSignature,
            };
        } catch {
            return undefined;
        }
    }
    /*
     * A new version's. Where it can't be sealed the version goes without, and is owed it (OwedPhotos), but
     * not a save that takes something out of a photo: that one is refused with nothing published. Such a
     * save is noted even with its record along, which the server may leave out.
     */
    async function recordOver(
        u: Internal,
        generation: number,
        replaces: DriveNode,
        { details, metadata }: NonNullable<Internal['ending']>,
        photo: string,
    ) {
        const refuses = u.removes && !!u.produced;
        let value = photo;
        let record: CompletedNameInput | undefined;
        let unsealed = false;
        try {
            if (u.hashing) value = (await photoAtEnd(u, generation, details)).photo;
            record = refuses
                ? await sealOver(replaces, value, metadata)
                : await options.sealPhotoRecord?.(replaces, value, metadata);
        } catch (error) {
            if (refuses) throw error;
            unsealed = true;
        }
        u.owed = {
            workspaceId: replaces.workspaceId,
            nodeId: replaces.id,
            parentId: replaces.parentId,
            versionId: u.versionId,
            photo: value,
        };
        // On record before it can land, so a tab closed right after leaves the note.
        if (u.generation === generation && (u.removes || unsealed)) owe(u);
        return record;
    }
    function owe(u: Internal) {
        if (!u.owed) return;
        try {
            // By now: its addresses may have been renewed since it was sealed.
            const landsBy = u.entry?.expiresAt ?? null;
            options.owedPhotos?.add({ ...u.owed, ...(u.signed && { landsBy }) });
        } catch {
            if (u.removes && u.produced) throw new Error(RECORD_UNSURE);
        }
    }
    /* The value once the bytes are in: of what the worker encrypted, its hash too if it is known. */
    function photoAtEnd(
        u: Internal,
        generation: number,
        details: Omit<PhotoDetails, 'fingerprint'>,
    ) {
        return seal(u, generation, 'driveUploadPhoto', {
            workspaceId: workspaceOf(u),
            objectId: u.objectId,
            key: 'held',
            details,
        });
    }
    async function complete(u: Internal) {
        const generation = u.generation;
        if (!u.uploadId) return;
        set(u, { status: 'completing' });
        const parts = u.signed
            ? undefined
            : [...u.parts.entries()]
                  .sort((a, b) => a[0] - b[0])
                  .map(([partNumber, part]) => ({ partNumber, etag: part.etag }));
        try {
            let result: { node: NodeView | null };
            try {
                const record = await recordAtEnd(u, generation);
                if (u.generation !== generation) return;
                result = await completeWhenCaughtUp(u, generation, parts, record);
                keyChangeOver(u);
                if (u.owed && record && result.node?.metadataEnvelope === record.metadataEnvelope)
                    options.owedPhotos?.paid(u.owed);
            } catch (error) {
                if (!isConflicted(error)) throw error;
                // A produced version whose file moved on is stale, never attached as a copy.
                if (u.produced && u.replaces) {
                    const stale = await staleOrSame(
                        u,
                        error,
                        (error as DriveApiError).data as { currentVersionId?: unknown },
                    );
                    if (stale instanceof StaleVersionError) throw stale;
                }
                // Published under the keys it finds, without the record sealed under the ones before.
                owe(u);
                result = await attach(u, generation);
            }
            if (u.generation !== generation) return;
            await landedAs(u, result);
        } catch (error) {
            if (u.generation !== generation) return;
            if (error instanceof StaleVersionError) return await staleOut(u, error);
            if (moveRefused(error) === true) return await movedOn(u, error);
            if (error instanceof KeysGone) return locked(u, error);
            if (await endedMeanwhile(u, error)) return;
            if (u.generation !== generation) return;
            letGo(u, error);
            if (!waitsForFile(u)) fail(u, wordsOf(u, error, 'The upload could not be finished.'));
        } finally {
            void schedule();
        }
    }

    /* A restored or retried upload the server already holds as `conflicted`. */
    async function finishConflicted(u: Internal) {
        const generation = u.generation;
        set(u, { status: 'completing', error: null });
        try {
            const result = await attach(u, generation);
            if (u.generation !== generation) return;
            await landedAs(u, result);
        } catch (error) {
            if (u.generation !== generation) return;
            if (error instanceof StaleVersionError) return await staleOut(u, error);
            if (moveRefused(error) === true) return await movedOn(u, error);
            if (isLockError(error)) return locked(u, error);
            letGo(u, error);
            if (!waitsForFile(u)) fail(u, wordsOf(u, error, 'The upload could not be finished.'));
        } finally {
            void schedule();
        }
    }

    /*
     * The bytes are at the store but the node moved on while they were in flight.
     * Attach publishes them under fresh keys instead of uploading again: to the
     * same node when the version begin expected is still current (its key was
     * rotated), otherwise as a new sibling, a conflict copy, so that nobody's
     * version is overwritten. The worker rewraps the content key it still holds.
     * A family folder's key change the server says has not reached the folder or
     * the file yet (409 rotating) is waited out, and the attach starts again from
     * a fresh look, rewrapped under the keys it finds.
     */
    /*
     * An attach with its run's record (`onAttach`) and its last checks made where it really leaves
     * (`dispatch`). Kept back after recording all the same, the run is told what to forget.
     */
    async function sendAttach<T>(
        u: Internal,
        generation: number,
        target: DriveNode,
        nodeId: string,
        send: () => Promise<T>,
    ): Promise<T> {
        const ids = { workspaceId: workspaceOf(u), nodeId };
        let recorded = false;
        const record = async () => {
            await u.produced?.onAttach?.(ids);
            recorded = true;
        };
        // A cancel, a lock, or a family folder that may no longer be written sends nothing.
        const check = () => {
            checkWanted(u, generation);
            const refused = options.refuseWrite?.(target);
            if (refused) throw new Error(refused);
        };
        try {
            return await dispatch(record, send, { check });
        } catch (error) {
            if (recorded && isUnsent(error)) u.produced?.onAttachUnsent?.(ids);
            throw isBehind(error) ? new AttachKeptBack() : error;
        }
    }
    async function attach(u: Internal, generation: number) {
        for (;;) {
            try {
                const result = await attachOnce(u, generation);
                keyChangeOver(u);
                return result;
            } catch (error) {
                if (u.generation !== generation || error instanceof StaleVersionError) throw error;
                // Kept back while the feed was behind: waited for in `writable` (attachOnce asks it
                // first), then looked at and rewrapped afresh. That wait running out fails it.
                if (error instanceof AttachKeptBack) continue;
                // A late `stale` after a pause is the walk reaching the folder or the file between
                // the look and the attach, as for a begin; the worker refusing a key the change
                // has not reached yet is the same wait.
                const pending = isKeyChangePending(error) || isItemChanged(error);
                // This tab's own key change: attachOnce waits it out first.
                if (pending && isBehind(error)) continue;
                // Nor is a first `stale` in someone else's drive: its owner's next key change, reaching
                // the folder between the look and the attach with no wait before it.
                const keyMoved =
                    isStale(error) &&
                    !moveRefused(error) &&
                    (u.keyChangePauses > 0 || u.item.shared === true);
                if (!pending && !isRotating(error) && !keyMoved) throw error;
                const target = u.parent ?? u.replaces;
                if (!target) throw error;
                const reason = pending ? pendingKeyChange() : (error as DriveApiError);
                if (!(await keyChangeRefused(u, generation, reason, target)))
                    throw new Error('Cancelled.');
            }
        }
    }
    async function attachOnce(u: Internal, generation: number) {
        const entry = u.entry;
        if (!u.uploadId || !entry || !openNodes)
            throw new Error('This file changed while it was uploading. Upload it again.');
        const workspaceId = workspaceOf(u);
        if (!(await admitted(u, generation, workspaceId))) throw new Error('Cancelled.');
        const lookup = openNodes;
        // Always from the server: the completion was refused because a key or a version moved, so a
        // listing shared from moments ago (lookUp's two seconds) may hold the keys it refused.
        const looked = await ask(u, generation, () => lookup(entry, { fresh: true }));
        if (u.generation !== generation) throw new Error('Cancelled.');
        // Attaching writes under the folder (a sibling) or the file's own key (the same node):
        // either may be waiting for a family folder's key change, exactly as a new upload does.
        const ready = await untilWritable(u, generation, looked, () =>
            lookup(entry, { fresh: true }),
        );
        if (!ready) throw new Error('Cancelled.');
        const { parent, replaces } = ready;
        // A produced version whose file is no longer in its folder (moved, trashed, deleted) is
        // stale: it never lands beside where the file was as a new file.
        if (u.produced && u.replaces && !replaces) throw new StaleVersionError(null);
        u.parent = parent;
        if (!u.prepared) {
            const reopened = await seal(u, generation, 'driveUploadReopen', reopenInput(u, entry));
            set(u, { chunkCount: reopened.chunkCount, total: reopened.ciphertextSize });
            u.prepared = true;
        }
        const versionUnchanged =
            replaces !== undefined &&
            entry.expectedVersionId !== undefined &&
            (replaces.currentVersion?.id ?? null) === entry.expectedVersionId;
        // Rewrapped for a re-keyed file only while the version the work started from is current.
        if (u.produced && replaces !== undefined && !versionUnchanged)
            throw new StaleVersionError(replaces.currentVersion?.id ?? null);
        if (versionUnchanged) {
            // An attach brings no record: what this save took out would stay in it (recordOver).
            if (u.removes && u.produced) {
                options.owedPhotos?.drop(u.versionId);
                throw new Error(RECORD_UNSURE);
            }
            const { contentKeyEnvelope, versionSignature, keyId } = await seal(
                u,
                generation,
                'driveUploadRewrap',
                {
                    workspaceId,
                    objectId: u.objectId,
                    nodeId: replaces.id,
                    versionId: u.versionId,
                    keyEpoch: replaces.keyEpoch,
                    signAs: u.signAs.version,
                },
            );
            // As the sibling attach: a cancel or a lock while it was rewrapped sends nothing, and a
            // produced upload's run is asked first (a stopping run refuses it).
            if (u.generation !== generation) throw new Error('Cancelled.');
            const uploadId = u.uploadId;
            try {
                return await ask(u, generation, () =>
                    sendAttach(u, generation, replaces, replaces.id, () =>
                        api.attachUpload(workspaceId, uploadId, {
                            mode: 'same-node',
                            keyEpoch: replaces.keyEpoch,
                            contentKeyEnvelope,
                            versionSignature,
                            keyId,
                        }),
                    ),
                );
            } catch (error) {
                // The version moved between the listing and the attach: keep both.
                if (!isConflicted(error)) throw error;
                if (u.produced) {
                    const data = (error as DriveApiError).data as { currentVersionId?: unknown };
                    throw new StaleVersionError(
                        typeof data.currentVersionId === 'string' ? data.currentVersionId : null,
                    );
                }
            }
        }
        const from = await ask(u, generation, () => takeEpoch(workspaceId));
        const { id: nodeId, seed: nodeIdSeed } = await newId('node', workspaceId);
        // A produced new file was never published under its own node: it keeps the name it was given,
        // as does a new file in someone else's drive, whose owner changed the folder's key meanwhile.
        const name =
            u.produced || (u.item.shared && entry.newNode)
                ? u.item.name
                : conflictCopyName(u.item.name);
        const lastModified = u.file?.lastModified ?? entry.file.lastModified;
        // Its own value goes with it: the object and its key are the same. One hashed as it was sent has
        // its hash only now, and a session's later save has no value yet: what kind of file it is.
        const kindOnly =
            u.ending?.details ??
            (await options.readPhoto?.({ name, type: u.item.mime ?? '' }, null)) ??
            UNKNOWN_PHOTO;
        const photo =
            u.photo && !u.hashing ? u.photo : (await photoAtEnd(u, generation, kindOnly)).photo;
        const { nodes } = await holdFolder(worker, workspaceId, parent, () =>
            seal(u, generation, 'driveCreateNodes', {
                workspaceId,
                nodes: [
                    {
                        id: nodeId,
                        kind: 'file',
                        parentId: parent.id,
                        parentKeyEpoch: parent.keyEpoch,
                        keyEpoch: from,
                        metadata: withPhoto(
                            {
                                name,
                                mime: u.item.mime,
                                size: u.item.size,
                                modified: lastModified
                                    ? new Date(lastModified).toISOString()
                                    : null,
                                // The copy kept beside the version it found stands for the same file.
                                ...(u.attributes ? { attributes: u.attributes } : {}),
                            },
                            photo,
                        ),
                        signAs: u.signAs.metadata,
                    },
                ],
            }),
        );
        const { contentKeyEnvelope, versionSignature, keyId } = await seal(
            u,
            generation,
            'driveUploadRewrap',
            {
                workspaceId,
                objectId: u.objectId,
                nodeId,
                versionId: u.versionId,
                keyEpoch: from,
                signAs: u.signAs.version,
            },
        );
        if (u.generation !== generation) throw new Error('Cancelled.');
        const uploadId = u.uploadId;
        const result = await ask(u, generation, () =>
            sendAttach(u, generation, parent, nodeId, () =>
                api.attachUpload(workspaceId, uploadId, {
                    mode: 'sibling',
                    node: {
                        id: nodeId,
                        idSeed: nodeIdSeed,
                        parentId: parent.id,
                        parentKeyEpoch: parent.keyEpoch,
                        keyEpoch: from,
                        keyEnvelope: nodes[0]!.keyEnvelope,
                        metadataEnvelope: nodes[0]!.metadataEnvelope,
                        metadataSignature: nodes[0]!.metadataSignature,
                    },
                    contentKeyEnvelope,
                    versionSignature,
                    keyId,
                }),
            ),
        );
        u.nodeId = nodeId;
        set(u, { name, parentId: parent.id });
        return result;
    }

    let scheduling = false;
    /* Set while sign-out forgets everything: nothing new starts in the meantime. */
    let stopping = false;
    /* Moves on at a sign-out or a lock (stopRestoring): a restore on its way stops. */
    let epoch = 0;
    const startable = (u: Internal) => u.item.status === 'queued' && u.file !== null && u.held;
    const sendable = (u: Internal) =>
        u.item.status === 'uploading' &&
        u.uploadId !== null &&
        u.prepared &&
        u.file !== null &&
        !u.pausing &&
        !u.endsFirst;
    /* While something is held back for an outage, HushOS is asked for; once it is there, all of it goes on. */
    let awaiting = false;
    function awaitReach() {
        const held = () =>
            !stopping && [...uploads.values()].some((u) => startable(u) || sendable(u));
        if (awaiting || !held()) return;
        awaiting = true;
        void reach.wait(held).then((how) => {
            awaiting = false;
            if (how === 'back') for (const u of uploads.values()) u.outlasted ||= sendable(u);
            void schedule();
        });
    }
    // Heard as it begins: an upload with nothing on its way finds out in no other way that there was one.
    reach.subscribe(() => {
        if (reach.lost()) awaitReach();
    });
    /* Hands out work: start queued files while under the limit, then fill the part pool. */
    async function schedule() {
        if (scheduling || stopping) return;
        scheduling = true;
        // Out of reach: nothing is handed out that could only fail, however long the queue.
        const lost = reach.lost();
        if (lost) awaitReach();
        try {
            let active = [...uploads.values()].filter(isActive).length;
            const waiters = roomWaiters();
            for (const id of order) {
                const u = uploads.get(id)!;
                if (!startable(u) || active >= maxActiveFiles) continue;
                if (lost && !failsAtOnce(u)) continue;
                const beside = waiters.size > 0 ? waiters.get(workspaceOf(u)) : undefined;
                if (beside !== undefined && !failsAtOnce(u)) {
                    if (beside >= maxActiveFiles) continue;
                    waiters.set(workspaceOf(u), beside + 1);
                }
                active++;
                const generation = u.generation;
                void prepare(u)
                    .then(() => schedule())
                    .catch((error: unknown) => {
                        // A run that was discarded or started over meanwhile answers for nothing.
                        if (u.generation !== generation || uploads.get(u.item.id) !== u) return;
                        if (u.item.status === 'cancelled') return;
                        if (error instanceof StaleVersionError) return void staleOut(u, error);
                        if (moveRefused(error) === true) return void movedOn(u, error);
                        if (error instanceof BeginAfresh) return void startOver(u);
                        if (isLockError(error)) return locked(u, error);
                        // Hashed before anything is sent, so this is where bytes a lock took are missed.
                        if (isSourceGone(error)) return void sourceGone(u);
                        fail(
                            u,
                            wordsOf(u, error, 'The upload could not start.'),
                            // An editor's save doesn't wait for room: in the server's words, not as an outage.
                            error instanceof DriveApiError && makingRoom(error) === null
                                ? error.code
                                : null,
                        );
                    });
            }
            let slots = maxPartsInFlight - inFlightTotal();
            for (const id of order) {
                if (slots <= 0) break;
                const u = uploads.get(id)!;
                if (!sendable(u) || !u.file) continue;
                if (lost && !failsAtOnce(u)) continue;
                // A fed file's bytes start coming once it is uploading: its source and pump first.
                if (inMemory(u.file) && u.file.feed && !u.sourceId && !u.attaching) {
                    const file = u.file;
                    void bytesFor(u, file).catch((error: unknown) => {
                        if (u.item.status === 'cancelled') return;
                        if (isLockError(error)) return locked();
                        if (isSourceGone(error)) return void sourceGone(u);
                        fail(u, wordsOf(u, error, 'The upload failed.'));
                    });
                    continue;
                }
                const missing = missingParts(u);
                if (!missing.length) {
                    if (u.inFlight.size === 0 && u.parts.size === u.item.chunkCount)
                        void complete(u);
                    continue;
                }
                for (const part of missing) {
                    if (slots <= 0) break;
                    // A part waiting on its backoff keeps its slot free for others.
                    if (u.backoff.size && (u.attempts.get(part) ?? 0) > 0) continue;
                    if (restsForUrl(u, part)) continue;
                    slots--;
                    const { generation } = u;
                    void putPart(u, part).catch(async (error: unknown) => {
                        if (u.generation !== generation) return;
                        if (isLockError(error)) return locked();
                        /*
                         * A refusal that comes once it is paused or over says nothing more of it. One
                         * that failed meanwhile has its reason, and still lets go of what it reserved.
                         */
                        const late = () => {
                            if (sending(u, generation)) return false;
                            if (u.generation === generation && u.item.status === 'failed')
                                letGo(u, error);
                            void schedule();
                            return true;
                        };
                        if (late()) return;
                        if (await endedMeanwhile(u, error)) return;
                        if (late()) return;
                        letGo(u, error);
                        fail(u, wordsOf(u, error, 'The upload failed.'));
                    });
                }
            }
        } finally {
            scheduling = false;
            // After the queue took what it could: an upload leaving a key-change pause looks again.
            for (const wake of Array.from(slotWaiters)) {
                slotWaiters.delete(wake);
                wake();
            }
        }
    }

    function makeInternal(
        item: UploadItem,
        file: UploadFile | null,
        parent: DriveNode | null,
    ): Internal {
        return {
            item,
            release: null,
            held: !options.claim,
            file,
            unverified: null,
            checking: null,
            opening: false,
            expected: undefined,
            sourceId: null,
            attaching: null,
            handle: null,
            parent,
            replaces: undefined,
            nodeId: '',
            versionId: '',
            objectId: '',
            seeds: null,
            signAs: signaturesOf(item.origin, undefined),
            attributes: undefined,
            source: undefined,
            details: undefined,
            photo: undefined,
            checks: undefined,
            hashing: false,
            ending: null,
            removes: false,
            owed: null,
            changing: false,
            uploadId: null,
            keyEpoch: 0,
            entry: null,
            queued: null,
            stash: null,
            thumbnail: null,
            prepared: false,
            preparing: false,
            parts: new Map(),
            digests: new Map(),
            urls: new Map(),
            inFlight: new Map(),
            attempts: new Map(),
            unanswered: new Map(),
            completedBytes: 0,
            fetchingUrls: null,
            signed: null,
            ahead: null,
            endsFirst: false,
            spoiled: false,
            anews: 0,
            chosen: null,
            alone: null,
            landing: null,
            backoff: new Set(),
            wakes: new Set(),
            outlasted: false,
            addressesHeldUntil: 0,
            addressesRest: null,
            settling: null,
            unheard: false,
            finishAsked: false,
            generation: 0,
            lookAgain: false,
            keyChangePauses: 0,
            keyChangeSince: null,
            pausing: false,
            produced: null,
            stream: null,
        };
    }

    /*
     * Queues `inputs`. `from` is the session generation the caller took when its work began
     * (a copy reading its bytes, a move): if the person signed out since, or is signed out
     * now, nothing is queued, so nothing is journaled after sign-out deleted the journal.
     */
    function enqueue(inputs: EnqueueInput[], from?: { generation: number }) {
        const session = options.session;
        if (
            session &&
            (!session.open() || (from !== undefined && from.generation !== session.generation()))
        )
            throw new SignedOutError();
        const ids: string[] = [];
        for (const input of inputs) {
            const id = crypto.randomUUID();
            const size = input.file.size;
            const u = makeInternal(
                {
                    id,
                    // A File's name is a DOMString, which may hold a lone surrogate (a Windows
                    // file's): it lands with U+FFFD in its place rather than be refused.
                    name: wellFormed(input.name ?? input.file.name),
                    size,
                    mime: input.file.type || null,
                    parentId: input.parent.id,
                    parentName: input.parent.name,
                    status: 'queued',
                    error: null,
                    errorCode: null,
                    loaded: 0,
                    total: plannedSize(size, 0),
                    bytesPerSecond: 0,
                    chunkCount: plannedChunks(size, 0),
                    partsDone: 0,
                    startedAt: null,
                    finishedAt: null,
                    node: null,
                    needsFile: false,
                    hasHandle: Boolean(input.handle) || Boolean(input.stash),
                    origin: input.origin ?? 'file',
                    ...(options.inShare?.(input.parent) && { shared: true }),
                    move: input.move ?? null,
                },
                input.file,
                input.parent,
            );
            u.replaces = input.replaces;
            u.session = from?.generation ?? session?.generation();
            u.handle = input.handle ?? null;
            u.stash = input.stash ?? null;
            u.signAs = signaturesOf(u.item.origin, input.signAs);
            u.attributes = attributesOf(input.attributes ?? input.replaces?.metadata?.attributes);
            u.source = input.photo;
            if (input.replaces) {
                u.nodeId = input.replaces.id;
                u.expected = input.replaces.currentVersion?.id ?? null;
            }
            // On disk before anything else happens, so a reload forgets no file that was waiting.
            u.queued = {
                id,
                workspaceId: input.parent.workspaceId,
                parentId: input.parent.id,
                parentName: input.parent.name,
                name: u.item.name,
                replacesId: input.replaces?.id ?? null,
                ...(input.replaces && { expectedVersionId: u.expected }),
                file: {
                    name: input.file.name,
                    size,
                    lastModified: input.file.lastModified,
                    type: input.file.type,
                },
                handle: u.handle,
                origin: u.item.origin,
                ...(u.item.shared && { shared: true }),
                signAs: u.signAs,
                ...(u.attributes ? { attributes: u.attributes } : {}),
                stash: u.stash,
                move: u.item.move ?? null,
                createdAt: now(),
                updatedAt: now(),
            };
            u.produced = input.produced ?? null;
            // The hold is asked for first, so another tab that finds the row finds it held. The row
            // doesn't wait for the answer: without one, that tab's sweep would delete its stash.
            const claim = options.claim?.(id);
            void journalOf(u)
                ?.putQueued(u.queued)
                .catch(() => {});
            if (claim) {
                u.release = claim.release;
                void claim.held.then((held) => {
                    // Cancelled, or every upload dropped, while it was asked for: that lets go of it.
                    if (uploads.get(id) !== u || u.item.status === 'cancelled') return;
                    u.held = held;
                    if (held) void schedule();
                    else takenElsewhere(u);
                });
            }
            uploads.set(id, u);
            order.push(id);
            ids.push(id);
            // In the same step as its bytes count here: never twice, and never not at all.
            input.room?.release();
        }
        emit();
        void schedule();
        return ids;
    }

    /* Another tab has it, its row and its stash: failed here, with nothing to send again or delete. */
    function takenElsewhere(u: Internal) {
        u.release = null;
        u.queued = null;
        u.stash = null;
        fail(u, HELD_ELSEWHERE);
        void releaseSource(u);
        u.file = null;
        set(u, { needsFile: true, hasHandle: false });
    }

    /*
     * Reopens the keys for an upload whose worker state is gone (reload or lock):
     * the app opens the node, then the worker unwraps the content key from the
     * journaled envelope. Nothing new is minted. False when that envelope is under a key that is
     * gone (a key change finished meanwhile): the folder is known, what was sent can't go on.
     */
    async function reopen(u: Internal) {
        const generation = u.generation;
        const entry = u.entry;
        if (!entry || !openNodes) throw new Error('This upload cannot be resumed on this device.');
        u.ahead = null;
        const { parent, replaces, unopened } = await ask(u, generation, () => openNodes(entry));
        u.parent = parent;
        u.replaces = replaces;
        if (unopened || (replaces && replaces.keyEpoch !== entry.keyEpoch)) return false;
        for (;;)
            try {
                const reopened = await seal(
                    u,
                    generation,
                    'driveUploadReopen',
                    reopenInput(u, entry),
                );
                set(u, { chunkCount: reopened.chunkCount, total: reopened.ciphertextSize });
                u.prepared = true;
                return true;
            } catch (error) {
                // Kept back by a key change of this tab's own, as a begin is.
                if (!isKeyChangePending(error) || !isBehind(error)) throw error;
                if (!(await admitted(u, generation, entry.workspaceId)))
                    throw new Error('Cancelled.');
            }
    }
    /*
     * Where a reopened upload stands; one whose keys are gone starts over unless it is finished, or
     * finishing. `gone` is where it stands once the server doesn't know it.
     */
    async function standing(
        u: Internal,
        opened: boolean,
        gone: Reconciled = 'restart',
    ): Promise<Reconciled> {
        const state = await reconcile(u).catch((error: unknown): Reconciled => {
            // Expired while it waited for its file, and cleared away: its folder was just looked up,
            // so there is only its file to send again, as a new upload.
            if (error instanceof DriveApiError && error.status === 404) return gone;
            throw error;
        });
        return opened || ['completed', 'completing', 'gone'].includes(state) ? state : 'restart';
    }

    /* What the worker needs to hold an upload's keys again; the trailer must be the journaled one. */
    function reopenInput(u: Internal, entry: JournalEntry) {
        return {
            workspaceId: entry.workspaceId,
            nodeId: entry.nodeId,
            versionId: entry.versionId,
            objectId: entry.objectId,
            contentSuite: entry.contentSuite ?? 0,
            contentKeyEnvelope: entry.contentKeyEnvelope,
            contentNonce: entry.contentNonce,
            plaintextSize: entry.file.size,
            thumbnail: entry.thumbnail ?? null,
            ...(entry.contentSuite === SIGNED_CONTENT_SUITE && {
                hashes: Array.from(
                    { length: plannedChunks(entry.file.size, thumbnailBytesOf(entry.thumbnail)) },
                    (_, index) => u.digests.get(index + 1) ?? null,
                ),
            }),
        };
    }

    /*
     * Reconciles the parts we believe landed with the ones the store reports. An
     * upload the server holds as conflicted has all its bytes and wants attaching;
     * one that is gone or expired must start over.
     */
    type Reconciled = 'ok' | 'conflicted' | 'completed' | 'completing' | 'restart' | 'gone';
    /* What the server has of it, and how it stands by that alone. */
    async function askState(
        u: Internal,
    ): Promise<
        | { state: UploadState; stands: Reconciled }
        | { state: null; stands: Exclude<Reconciled, 'ok'> }
    > {
        // Being let go of (letGo): what it is once that is answered, never sent on into.
        await aborts.get(u.uploadId!);
        const { uploadId, generation } = u;
        let state: UploadState;
        try {
            state = await ask(u, generation, () => api.uploadState(workspaceOf(u), uploadId!));
        } catch (error) {
            // What it had sent is lost at the store, and the server let go of it.
            if (refusalAsks(error) === 'anew') return { state: null, stands: 'restart' };
            throw error;
        }
        const { status, expiresAt } = state.upload;
        // The complete request got through as the page went away: the server holds
        // the file finished, and sending it again would make a second copy.
        if (status === 'conflicted' || status === 'completed' || status === 'completing')
            return { state, stands: status };
        // One that is signed is finished whenever all its parts are there, by whoever asks first.
        const over = new Date(expiresAt).getTime() <= now() && state.signed !== true;
        return { state, stands: status !== 'open' || over ? 'restart' : 'ok' };
    }
    async function reconcile(u: Internal): Promise<Reconciled> {
        if (!u.uploadId) return 'restart';
        const { state, stands: how } = await askState(u);
        if (!state || how !== 'ok') return how;
        const inFour = state.contentSuite === SIGNED_CONTENT_SUITE;
        const stored = new Map(state.parts.map((part) => [part.partNumber, part]));
        const hashes = partsHashed(state.hashes ?? []);
        if (inFour && !(state.signed && stored.size === u.item.chunkCount)) {
            // The server's list may forbid, and never permits. A hash this device never wrote down, or another than it
            // wrote, has its notes from before that part was sealed, and it can't tell what went out under the key.
            for (const [part, hash] of hashes) if (u.digests.get(part) !== hash) return 'restart';
        }
        // What is there is what was hashed, whether or not its answer was heard here.
        if (inFour)
            for (const { partNumber, etag, size } of state.parts)
                u.parts.set(partNumber, { etag, bytes: size });
        for (const [part, known] of Array.from(u.parts)) {
            const remote = stored.get(part);
            if (!remote || remote.etag !== known.etag) u.parts.delete(part);
        }
        u.completedBytes = [...u.parts.values()].reduce((sum, part) => sum + part.bytes, 0);
        if (inFour)
            u.signed = signedParts(u, state.upload, {
                known: hashes.keys(),
                signed: state.signed === true,
            });
        return 'ok';
    }

    /*
     * What a reconciled upload does when it cannot simply carry on. Returns false
     * for `ok`, when the caller continues sending parts.
     */
    async function settleReconciled(u: Internal, state: Reconciled) {
        switch (state) {
            case 'restart':
                await startOver(u);
                return true;
            case 'conflicted':
                await finishConflicted(u);
                return true;
            case 'completed':
                // Published while this device was away: nothing to send, nothing to abort.
                if (inSuite4(u)) {
                    const { generation } = u;
                    const node = await rowOfPublished(u);
                    if (stands(u, generation)) await landedAs(u, { node });
                } else await published(u, { node: null });
                void schedule();
                return true;
            case 'completing':
                // The server is still finishing it; a retry reconciles again. Starting
                // over here would upload a duplicate beside the one about to appear.
                fail(u, 'This upload is still finishing. Retry in a moment.');
                return true;
            case 'gone':
                await goneSince(u);
                return true;
            default:
                return false;
        }
    }

    /*
     * Its cancel was not taken, or nobody answered it. In suite 4 the server may have made a file of it, or will, and one
     * begun again beside it would be there twice: what came of it is asked first. False once nothing did.
     */
    async function mayBeThere(u: Internal) {
        const { generation } = u;
        u.endsFirst = true;
        for (let tries = 1; ; tries++) {
            let state: Reconciled;
            try {
                ({ stands: state } = await askState(u));
            } catch (error) {
                if (!stands(u, generation)) return true;
                if (error instanceof DriveApiError && error.status === 404) return false;
                if (isLockError(error)) locked(u, error);
                else fail(u, wordsOf(u, error, 'The upload could not resume.'));
                return true;
            }
            if (!stands(u, generation)) return true;
            if (state === 'restart') return false;
            // Another file was chosen for it: that is what the person wants there, not the one before.
            const other = u.chosen !== null && !onlyHere(u.item.origin);
            if (state === 'completed' && other) return !(await goesAfter(u));
            // Not published yet, and so not to be: it is cancelled again.
            if (state !== 'ok' && !(state === 'conflicted' && other))
                return settleReconciled(u, state);
            // It is open, and only the cancel was lost.
            if (tries < maxAttempts) {
                if ((await abort(u)) === 'over') return false;
                if (stands(u, generation)) continue;
            } else fail(u, 'The upload could not resume.');
            return true;
        }
    }
    /*
     * The upload is a file by now, and what was chosen since is another: it begins as the next version of that one, and
     * is refused like any other where somebody saved a newer one meanwhile. False where it doesn't go on.
     */
    async function goesAfter(u: Internal) {
        const { generation, nodeId, versionId } = u;
        u.expected = versionId;
        if (!u.queued || !openNodes) return true;
        const queued = { ...u.queued, replacesId: nodeId, expectedVersionId: versionId };
        try {
            const look = () => openNodes(queued, { fresh: true });
            const { parent, replaces } = await ask(u, generation, look);
            if (!stands(u, generation)) return false;
            Object.assign(u, { parent, replaces, queued });
        } catch (error) {
            if (!stands(u, generation)) return false;
            if (isLockError(error)) locked(u, error);
            else fail(u, wordsOf(u, error, 'The upload could not resume.'));
            return false;
        }
        await journalOf(u)
            ?.putQueued(queued)
            .catch(() => {});
        return true;
    }
    /*
     * Throws everything away and begins again with a fresh object, key and nonce: once it is told to go
     * on, if it was paused while that was decided (`held`), not one that comes from being paused.
     */
    async function startOver(u: Internal, held = u.item.status !== 'paused') {
        const { generation } = u;
        if (!u.spoiled && (await abort(u)) !== 'over' && inSuite4(u) && (await mayBeThere(u)))
            return;
        if (!stands(u, generation)) return;
        if (u.chosen) await describe(u, u.chosen);
        await rpc('driveUploadForget', { objectId: u.objectId }).catch(() => {});
        await journalRemove(u);
        // Cancelled meanwhile: it is over.
        if (!stands(u, generation)) return;
        // A fed file whose first bytes were let go of can't be read again from its start: it
        // fails, its reservation let go of above, and its run cleans up (never a file sent partly).
        if (u.stream && u.stream.trimming > 0) {
            u.generation++;
            u.uploadId = null;
            u.prepared = false;
            u.inFlight.clear();
            await releaseSource(u);
            fail(u, FEED_RESTART);
            return;
        }
        u.generation++;
        clearBackoff(u);
        u.unheard = false;
        u.finishAsked = false;
        u.endsFirst = false;
        u.spoiled = false;
        u.chosen = null;
        u.landing = null;
        u.addressesHeldUntil = 0;
        u.uploadId = null;
        u.prepared = false;
        // Fresh ids, minted again in the folder's workspace at the next prepare, and all bound to them.
        u.seeds = null;
        u.photo = undefined;
        u.checks = undefined;
        u.hashing = false;
        u.ending = null;
        u.removes = false;
        u.owed = null;
        u.versionId = '';
        u.objectId = '';
        if (!u.replaces) u.nodeId = '';
        u.parts.clear();
        u.digests.clear();
        u.urls.clear();
        u.signed = null;
        u.ahead = null;
        u.inFlight.clear();
        u.attempts.clear();
        u.completedBytes = 0;
        set(u, {
            status: held && u.item.status === 'paused' ? 'paused' : 'queued',
            error: null,
            errorCode: null,
            loaded: 0,
            partsDone: 0,
            needsFile: false,
        });
        void schedule();
    }

    /*
     * A begun upload asked about, and gone on with from there (Resume, Retry). It shows as being prepared
     * meanwhile, and is: a pause holds it, and an outage is waited out.
     */
    async function carryOn(u: Internal) {
        const { generation } = u;
        const lock = locks;
        let state: Reconciled;
        if (u.endsFirst || u.spoiled) return startOver(u, true);
        set(u, { status: 'preparing', error: null });
        u.preparing = true;
        try {
            state = await standing(u, u.prepared || (await reopen(u)));
            await goesOn(u, generation, lock);
        } finally {
            u.preparing = false;
        }
        if (await settleReconciled(u, state)) return;
        set(u, { status: 'uploading', partsDone: u.parts.size, loaded: loadedOf(u) });
        void schedule();
    }

    async function pause(id: string) {
        const u = uploads.get(id);
        if (!u) return;
        if (u.item.status === 'queued' || u.item.status === 'preparing') {
            // Preparation runs on to its end (keys, reservation, journal entry) and then holds.
            set(u, { status: 'paused' });
            wake(u);
            reach.prune();
            return;
        }
        if (u.item.status !== 'uploading') return;
        clearBackoff(u);
        set(u, { status: 'paused' });
        reach.prune();
        await rpc('driveUploadCancel', { objectId: u.objectId }).catch(() => {});
        void schedule();
    }

    /*
     * A copy's bytes back from its stash, once there is room for them (copy-room.ts). Until then it is
     * queued, without a file and so without a slot, its rows and its stash as they were: a reload, or
     * another tab once this one closes, takes it up as before. It asks the server nothing meanwhile, so
     * what was begun of it may run out, and it then starts over (attachBegun).
     * Whoever asked for it hears back once it waits: the next they ask for may be what makes it room.
     */
    function reopenStashed(u: Internal) {
        if (u.opening) return undefined;
        return new Promise<void>((settle, refuse) => {
            fromStashInTurn(u, settle).then(settle, refuse);
        });
    }
    async function fromStashInTurn(u: Internal, waiting: () => void) {
        const { generation } = u;
        const lock = locks;
        const at: { status: 'paused' | 'queued' } = { status: 'paused' };
        const still = () => stands(u, generation) && lock === locks && u.item.status === at.status;
        let hold: CopyHold | null = null;
        let checked: Promise<unknown> | undefined;
        u.opening = true;
        emit();
        try {
            hold = await room.take({
                size: u.item.size,
                still,
                waits(stuck) {
                    const waitingFor = stuck ? WAITS_FOR_COPIES : null;
                    if (at.status === 'queued' && u.item.waitingFor === waitingFor) return;
                    at.status = 'queued';
                    set(u, { ...at, error: null, waitingFor });
                    waiting();
                },
            });
            const goes = hold !== null && still();
            if (at.status === 'queued') {
                // A lock no upload at work heard of: it is told as those are.
                const waits = stands(u, generation) && u.item.status === 'queued';
                set(u, {
                    waitingFor: null,
                    ...(waits && { status: 'paused' }),
                    ...(waits && lock !== locks && { error: 'Unlock this device to continue.' }),
                });
                at.status = 'paused';
            }
            if (!goes) return;
            const file = await fromStash(u);
            if (typeof file === 'string') hold?.release();
            if (u.item.status !== 'paused') return;
            if (typeof file !== 'string') checked = attachFile(u.item.id, file);
            else if (file === 'lost') await lost(u);
            else if (file === 'locked') {
                // Paused already, so locked() leaves it: it says why itself.
                locked();
                set(u, { error: 'Unlock this device to continue.' });
            } else set(u, { error: 'This copy couldn’t be read just now. Try again.' });
        } finally {
            u.opening = false;
            // Counted as the upload's from here on (`checking`), or gone.
            hold?.release();
            emit();
        }
        await checked;
    }

    /*
     * Continues a paused upload. One that lost its worker state (reload, lock) has
     * its keys reopened from the journal and its parts reconciled with the store
     * first; if the store no longer has the upload, it starts over.
     */
    async function resume(id: string): Promise<void> {
        const u = uploads.get(id);
        if (u?.alone) await u.alone;
        if (!u || u.item.status !== 'paused' || u.checking) return;
        if (!u.file) {
            if (u.unverified) {
                await attachFile(id, u.unverified);
                return;
            }
            if (u.stash) {
                await reopenStashed(u);
                return;
            }
            if (onlyHere(u.item.origin)) {
                if (!needsNoFile(u)) return await lost(u);
                u.alone = finishAlone(u).finally(() => (u.alone = null));
                await u.alone;
                return;
            }
            if (u.handle) {
                // Chromium only; other browsers never hand out handles, so this is not reached.
                const handle = u.handle as FileSystemFileHandle & {
                    requestPermission?: (options: { mode: 'read' }) => Promise<PermissionState>;
                };
                const permission = await (
                    handle.requestPermission?.({ mode: 'read' }) ??
                    Promise.resolve('denied' as const)
                ).catch(() => 'denied' as const);
                if (permission === 'granted') {
                    const file = await u.handle.getFile();
                    await attachFile(id, file);
                    return;
                }
            }
            set(u, { error: 'Choose the file to continue this upload.' });
            return;
        }
        if (u.preparing) {
            // Still preparing: it carries on and sends when done, as if never paused.
            set(u, { status: 'preparing', error: null });
            wake(u);
            return;
        }
        if (!u.uploadId) {
            set(u, { status: 'queued', error: null });
            void schedule();
            return;
        }
        if (!u.prepared) {
            // Cancelled meanwhile: what the server says of it revives nothing.
            const generation = u.generation;
            const over = () => u.generation !== generation;
            try {
                await carryOn(u);
            } catch (error) {
                if (over()) return;
                if (isLockError(error)) return locked(u, error);
                letGo(u, error);
                fail(u, wordsOf(u, error, 'The upload could not resume.'));
            }
            return;
        }
        set(u, { status: 'uploading', error: null, partsDone: u.parts.size, loaded: loadedOf(u) });
        void schedule();
    }

    /*
     * One in suite 4 that was signed before the page went away may need nothing more of its file: the server finished it
     * meanwhile, or has all its parts and is asked to. Anything else of it waits for the file, as it did; a copy that has
     * none any more is lost then, but not before that was said.
     */
    async function finishAlone(u: Internal) {
        const { generation } = u;
        const waits = () => stands(u, generation) && u.item.status === 'paused' && !u.checking;
        try {
            // Its keys, to look at what was published, or to put it where a key change moved it. It is finished without.
            if (!u.prepared) await reopen(u).catch(() => false);
            const gone = u.finishAsked && onlyHere(u.item.origin) ? 'gone' : 'restart';
            const state = await standing(u, true, gone);
            if (!waits()) return;
            if (['completed', 'conflicted', 'gone'].includes(state))
                await settleReconciled(u, state);
            else if (state === 'ok' && u.parts.size === u.item.chunkCount) await complete(u);
            else if (state !== 'completing' && onlyHere(u.item.origin) && !u.stash) await lost(u);
        } catch {
            // Asked again once the file is there, or by Resume.
        }
    }
    const needsNoFile = (u: Internal) =>
        u.entry !== null && inSuite4(u) && u.digests.size >= u.item.chunkCount;
    /*
     * Gives a restored upload its file back. The file must be the one that was
     * journaled: same size and modification time, and every chunk that may
     * already have left the machine must hash to what the journal recorded. That
     * is every part with a digest, acknowledged or not: a digest is journaled
     * before the send, and a part the store took without the answer reaching us
     * is as much on the server as one it acknowledged. Anything else starts over,
     * because encrypting different bytes under the same key and nonce as a part
     * the server holds is the one thing the cipher forbids.
     *
     * Until all of that holds the file is only `unverified`: nothing is ever sent from it. A check
     * that fails (no connection, a share that ended) leaves it so, and Retry or Resume checks again.
     */
    async function attachFile(id: string, file: UploadFile) {
        const u = uploads.get(id);
        if (!u) return { ok: false as const, reason: 'unknown' as const };
        u.unverified = u.checking = file;
        if (u.item.origin === 'copy') checks.add(file);
        try {
            if (u.alone) await u.alone;
            if (u.item.status === 'done') return { ok: true as const, resumed: true as const };
            return u.entry ? await attachBegun(u, u.entry, file) : await attachQueued(u, file);
        } finally {
            if (u.checking === file) u.checking = null;
            checks.delete(file);
            emit();
        }
    }
    /* The file is proven: what the upload sends from now on. */
    function verified(u: Internal, file: UploadFile) {
        u.file = file;
        u.unverified = null;
    }
    /* Starting over with it: the upload is of this file, whatever size and date the one before had. */
    async function describe(u: Internal, file: UploadFile) {
        set(u, {
            size: file.size,
            mime: file.type || null,
            total: plannedSize(file.size, 0),
            chunkCount: plannedChunks(file.size, 0),
        });
        if (!u.queued) return;
        const { name, size, lastModified, type } = file;
        u.queued = { ...u.queued, file: { name, size, lastModified, type } };
        await journalOf(u)
            ?.putQueued(u.queued)
            .catch(() => {});
    }
    /* Its check stopped short; a copy's bytes go, since they come back from the stash. */
    async function unchecked(u: Internal, file: UploadFile, error: unknown, otherwise: string) {
        if (inMemory(file)) {
            u.unverified = null;
            await releaseSource(u);
        }
        if (isLockError(error)) {
            locked(u, error);
            return { ok: false as const, reason: 'locked' as const };
        }
        if (isSourceGone(error)) {
            // This check is over: the stash's bytes are checked in their turn.
            u.checking = null;
            await sourceGone(u);
            return { ok: false as const, reason: 'failed' as const };
        }
        letGo(u, error);
        fail(u, wordsOf(u, error, otherwise));
        return { ok: false as const, reason: 'failed' as const };
    }
    async function attachBegun(u: Internal, entry: JournalEntry, file: UploadFile) {
        const generation = u.generation;
        /* Cancelled, or another file chosen, while this one was checked: it answers for nothing. */
        const over = () => u.generation !== generation || u.checking !== file;
        const unknown = { ok: false as const, reason: 'unknown' as const };
        set(u, { needsFile: false, error: null });
        let same =
            file.size === entry.file.size &&
            file.name === entry.file.name &&
            file.lastModified === entry.file.lastModified;
        let state: Reconciled;
        try {
            const opened = await reopen(u);
            // With its keys gone there is nothing to hash against, and nothing to carry on either.
            if (same && opened)
                for (const [part, journaled] of Object.entries(entry.parts)) {
                    if (!journaled.digest) continue;
                    const { digest } = await rpc('driveUploadDigest', {
                        objectId: u.objectId,
                        file: await bytesFor(u, file),
                        index: Number(part) - 1,
                    });
                    if (digest !== journaled.digest) {
                        same = false;
                        break;
                    }
                }
            // A copy goes on from its stash unasked; a file was chosen again by the person, who wants it there.
            const gone = u.finishAsked && onlyHere(u.item.origin) ? 'gone' : 'restart';
            // Nor is one that may have finished sent again unasked where its bytes don't match.
            state = same || gone === 'gone' ? await standing(u, opened && same, gone) : 'restart';
            if (over()) return unknown;
            // Still finishing, with keys that are gone or bytes that don't match: nothing was proven, so
            // Retry checks again.
            if (state === 'gone' || (!(opened && same) && state === 'completing')) {
                await settleReconciled(u, state);
                return { ok: false as const, reason: 'failed' as const };
            }
        } catch (error) {
            return over() ? unknown : unchecked(u, file, error, 'The upload could not resume.');
        }
        verified(u, file);
        if (state === 'restart') {
            u.chosen = file;
            await startOver(u);
            return { ok: true as const, resumed: false as const };
        }
        if (state !== 'ok') {
            void settleReconciled(u, state);
            return { ok: true as const, resumed: true as const };
        }
        set(u, { status: 'uploading', partsDone: u.parts.size, loaded: loadedOf(u) });
        void schedule();
        return { ok: true as const, resumed: true as const };
    }

    /*
     * A file that was only waiting when the page went away: nothing was sent, so
     * it needs its parent looked up and then starts like any queued upload. The
     * file must be the one that was queued; a stashed one is that by construction.
     */
    async function attachQueued(u: Internal, file: UploadFile) {
        const queued = u.queued;
        if (!queued || u.item.status !== 'paused' || !openNodes)
            return { ok: false as const, reason: 'unknown' as const };
        const same =
            u.stash !== null ||
            (file.size === queued.file.size &&
                file.name === queued.file.name &&
                file.lastModified === queued.file.lastModified);
        if (!same) {
            u.unverified = null;
            set(u, { error: 'That is not the file that was waiting to upload.' });
            return { ok: false as const, reason: 'different' as const };
        }
        const { generation } = u;
        set(u, { needsFile: false, error: null });
        try {
            const { parent, replaces } = await ask(u, generation, () => openNodes(queued));
            if (u.item.status !== 'paused' || u.checking !== file)
                return { ok: false as const, reason: 'unknown' as const };
            if (queued.replacesId && !replaces) {
                fail(u, REPLACED_GONE);
                return { ok: false as const, reason: 'failed' as const };
            }
            u.parent = parent;
            u.replaces = replaces;
        } catch (error) {
            // Cancelled, or another file chosen, while its folder was looked up: it answers for nothing.
            if (u.generation !== generation || u.checking !== file)
                return { ok: false as const, reason: 'unknown' as const };
            return unchecked(u, file, error, 'The upload could not start.');
        }
        verified(u, file);
        if (u.spoiled) await startOver(u);
        else {
            set(u, { status: 'queued', error: null });
            void schedule();
        }
        return { ok: true as const, resumed: false as const };
    }

    /* A failed upload picks up from its last acknowledged part when the server still has it. */
    async function retry(id: string) {
        const u = uploads.get(id);
        if (!u || u.item.status !== 'failed') return;
        if (!u.file && u.unverified) {
            // Chosen again, and not checked yet when it failed: checked first, as when it was chosen.
            u.attempts.clear();
            set(u, { status: 'paused', error: null });
            await attachFile(id, u.unverified);
            return;
        }
        if (!u.file) {
            // A lost copy has nothing to retry with; the list keeps its row until removed.
            if (u.item.needsFile || !onlyHere(u.item.origin)) return;
            // A copy whose bytes a lock took while it sat failed: back from its sealed stash, or
            // reported lost when there is none, the way resume brings a paused one back.
            u.attempts.clear();
            set(u, { status: 'paused', error: null });
            await resume(id);
            return;
        }
        u.attempts.clear();
        // What failed may have met a key change: the folder and the file are looked up again and
        // everything sealed afresh under the keys found, never sent again under the old ones, and
        // a wait for a key change starts its clock again.
        u.lookAgain = true;
        u.keyChangePauses = 0;
        u.keyChangeSince = null;
        u.anews = 0;
        if (u.uploadId && u.file) {
            // Cancelled (or locked) while its state was asked: the answer revives nothing.
            const generation = u.generation;
            try {
                return await carryOn(u);
            } catch (error) {
                if (u.generation !== generation) return;
                if (isLockError(error)) return locked(u, error);
                // Nobody could say what became of it: what it has sent stays, for the next Retry.
                if (passing(error))
                    return fail(u, wordsOf(u, error, 'The upload could not resume.'));
                /* Fall through: start over with a fresh object. */
            }
        }
        await startOver(u);
    }

    function cancel(id: string) {
        return cancelOne(id, false);
    }
    /*
     * `releasing`: this tab's own sign-out (forgetAll), its release phase while the session still
     * holds: every reservation is let go before the session ends on the server, as releaseAll does
     * for the other tabs. An ordinary cancel sends no abort once its session ended.
     */
    async function cancelOne(id: string, releasing: boolean) {
        const u = uploads.get(id);
        if (!u || u.item.status === 'done' || u.item.status === 'cancelled') return;
        u.generation++;
        clearBackoff(u);
        // On record before anything is waited for: a page that closes now has it cancelled all the same.
        if (u.uploadId && inSuite4(u) && (releasing || sessionStill(u)))
            lateCancels.note({ workspaceId: workspaceOf(u), uploadId: u.uploadId });
        set(u, { status: 'cancelled', finishedAt: now() });
        reach.prune();
        options.onEvent?.({ type: 'cancelled', item: u.item });
        await rpc('driveUploadCancel', { objectId: u.objectId }).catch(() => {});
        // Then, each on its own, none waiting on another: the worker forgets the upload (its key
        // and any ciphertext an aborted PUT kept) and lets go of its bytes, on its own turn, behind
        // what it was asked before (chunks to encrypt, a stash to open; never a PUT, which it doesn't
        // wait for); the server lets go of the reservation (asked after the worker's cancel, which
        // answers at once: a sign-out meanwhile sends nothing for that session); and the journal
        // rows and the stash go.
        const forgotten = rpc('driveUploadForget', { objectId: u.objectId }).catch(() => {});
        u.thumbnail = null;
        u.unverified = null;
        const sourceGone = releaseSource(u);
        const rows = forgetRows(u);
        const aborted = u.uploadId && (releasing || sessionStill(u)) ? release(u, rows) : undefined;
        u.inFlight.clear();
        void schedule();
        // Before the cancel resolves: a tab closed or reloaded after it must not restore it.
        await Promise.all([aborted, rows]);
        // The worker's part: a sign-out waits for it (forgetAll bounds the wait); a stop does
        // not, so a save run's stop (an extraction's "Stopping") ends once the rest is done.
        const worker = Promise.all([forgotten, sourceGone]);
        if (releasing) await worker;
        else void worker.catch(() => {});
    }
    /* Its reservation let go once (a cancel's abort, or this tab's sign-out releasing it). */
    async function release(u: Internal, rows?: Promise<boolean>) {
        if (!u.uploadId || u.released) return;
        u.released = true;
        await abandon(u, rows);
    }
    /* The upload's session is still the browser's (no sign-out since it was queued). */
    function sessionStill(u: Internal) {
        const session = options.session;
        if (!session) return true;
        return session.open() && (u.session === undefined || u.session === session.generation());
    }
    /*
     * Failed uploads taken off the list here, each with what lets go of its hold: kept until a
     * sign-out or the tab closes, so neither an unlock nor another tab sends what was dismissed.
     */
    const removed = new Map<string, () => void>();
    function letRemovedGo() {
        for (const release of removed.values()) release();
        removed.clear();
    }
    function remove(id: string) {
        const u = uploads.get(id);
        if (!u) return;
        if (u.item.status !== 'done' && u.item.status !== 'cancelled' && u.item.status !== 'failed')
            return;
        // A part still on its way finishes quietly instead of acting on a row that is gone.
        u.generation++;
        uploads.delete(id);
        order.splice(order.indexOf(id), 1);
        // A failed upload's rows stay on disk for the next opening, and its hold with them. A
        // cancelled one's are still being deleted, and go before its hold does (forgetRows).
        if (u.item.status === 'failed') removed.set(id, u.release ?? (() => {}));
        // A failed copy's bytes may still sit in the worker: they go with the row.
        void releaseSource(u);
        emit();
    }
    function clearFinished() {
        for (const id of order.slice()) {
            const status = uploads.get(id)!.item.status;
            if (status === 'done' || status === 'cancelled') remove(id);
        }
    }
    function pauseAll() {
        for (const id of order) void pause(id);
    }
    function resumeAll() {
        for (const id of order) void resume(id);
    }

    /*
     * Brings back the uploads this device journaled for a workspace, paused and
     * waiting for their files. Entries past their server expiry are discarded, and
     * the server is told so its reservation goes. `shared`: those into folders in
     * other people's drives, whichever they are and whether or not the share still
     * stands: one that ended says so once its file is chosen.
     */
    async function restore(from?: string | { shared: true }) {
        if (!journal) return [];
        const workspaceId = typeof from === 'string' ? from : undefined;
        const wanted = (row: { shared?: boolean }) => typeof from !== 'object' || row.shared;
        const at = epoch;
        const began = forgets;
        void lateCancels.takeUp();
        const read = async () => ({
            entries: (workspaceId
                ? await journal.list(workspaceId)
                : await journal.listAll()
            ).filter(wanted),
            waiting: (await journal.listQueued(workspaceId)).filter(wanted),
        });
        const ids = await withHolds(async (held) => {
            const seen = await read();
            // Each row held first: another tab sending it now keeps it, until it lets go.
            const rows = new Map([...seen.waiting, ...seen.entries].map((row) => [row.id, row]));
            for (const [id, row] of rows) {
                if (epoch !== at) return [];
                if (uploads.has(id) || removed.has(id) || waits.has(id)) continue;
                const claim = options.claim?.(id);
                if (!claim || (await claim.held)) held.set(id, claim?.release ?? (() => {}));
                // Only bytes on the device can go on from here. A picked file is asked for again,
                // by the tab it was picked in once that reloads, not by whichever tab was waiting.
                else if (epoch === at && row.stash && !forgottenSince(row, began))
                    waitFor(id, row.workspaceId);
            }
            // Then read again: a row that tab finished meanwhile is gone.
            return takeUp(held, at, read);
        });
        if (epoch === at && options.stash?.sweep) {
            const keep = new Set<string>();
            for (const entry of await journal.listAll()) if (entry.stash) keep.add(entry.stash);
            for (const entry of await journal.listQueued()) if (entry.stash) keep.add(entry.stash);
            for (const u of uploads.values()) if (u.stash) keep.add(u.stash);
            await options.stash.sweep(keep).catch(() => {});
        }
        return ids;
    }

    /* This tab's holds on rows it is taking up, by id; those no upload took (or a throw left) let go. */
    type Holds = Map<string, () => void>;
    async function withHolds<T>(work: (held: Holds) => Promise<T>) {
        const held: Holds = new Map();
        try {
            return await work(held);
        } finally {
            for (const release of held.values()) release();
        }
    }

    /* The stashed uploads another tab had when this one asked, by id, each waited for until it lets go. */
    const waits = new Map<string, { stop: AbortController; workspaceId: string }>();
    /* Takes an upload up once the tab that has it closes, if it is still unfinished by then. */
    function waitFor(id: string, workspaceId: string) {
        if (!options.claim || !journal) return;
        const at = epoch;
        const stop = new AbortController();
        waits.set(id, { stop, workspaceId });
        const { held: granted, release } = options.claim(id, stop.signal);
        void withHolds(async (held) => {
            if (!(await granted)) return;
            held.set(id, release);
            await takeUp(held, at, () => journal.get(id));
        })
            .catch(() => {})
            .then(() => {
                if (waits.get(id)?.stop === stop) waits.delete(id);
            });
    }
    /*
     * A lock: nothing more is taken up, now or when another tab lets go. What is in the list
     * stays. The next restore, after the unlock, asks for the rest again.
     */
    function stopRestoring() {
        epoch++;
        for (const { stop } of waits.values()) stop.abort();
        waits.clear();
    }

    /*
     * The row of an upload that may go on, `over` once it can't, `expired` where nothing came of it on
     * the server, so that its bytes, if this device has them, are to be sent again, and `gone` for a
     * copy the server no longer knows that may have been a file (mayHaveFinished). Past the end
     * written down here the server says: it may have given more time and its answer, or the row's
     * change, been lost. No answer ends nothing: the upload is listed, and asked about again as it
     * resumes (reconcile).
     */
    async function stillThere(
        entry: JournalEntry,
    ): Promise<JournalEntry | 'over' | 'expired' | 'gone'> {
        if (new Date(entry.expiresAt).getTime() > now()) return entry;
        try {
            const { upload, signed } = await api.uploadState(entry.workspaceId, entry.uploadId);
            // Its bytes are all there, and the server is making the file of them.
            if (upload.status === 'completing') return entry;
            const { expiresAt } = upload;
            if (upload.status === 'aborted') return 'expired';
            // In suite 4 it may have finished it by itself, which is told as it is taken up (finishAlone).
            if (upload.status === 'completed' && entry.contentSuite === SIGNED_CONTENT_SUITE)
                return entry;
            if (!['open', 'conflicted'].includes(upload.status)) return 'over';
            // Signed, no time ends it.
            if (new Date(expiresAt).getTime() <= now()) return signed ? entry : 'expired';
            await journal
                ?.update(entry.id, (row) =>
                    row.uploadId === entry.uploadId ? { ...row, expiresAt } : null,
                )
                .catch(() => {});
            return { ...entry, expiresAt };
        } catch (error) {
            // Cleared away once its time ran out, or its file deleted for good, as attachBegun has it too.
            if (error instanceof DriveApiError && error.status === 404) {
                if (!mayHaveFinished(entry)) return 'expired';
                return onlyHere(entry.origin ?? 'file') ? 'gone' : 'over';
            }
            return abortSettled(error) ? 'over' : entry;
        }
    }

    /*
     * Puts the uploads this tab holds (`held`) in the list, from their rows as `read` finds them
     * now, each taking its hold from there; stops when the epoch moved on from `at`.
     */
    async function takeUp(
        held: Holds,
        at: number,
        read: () => Promise<{ entries: JournalEntry[]; waiting: QueuedEntry[] }>,
    ) {
        if (!journal || epoch !== at) return [];
        const began = forgets;
        const rows = await read();
        const mine = (row: { id: string }) => held.has(row.id);
        const entries = rows.entries.filter(mine);
        const waiting = rows.waiting.filter(mine);
        const queuedById = new Map(waiting.map((entry) => [entry.id, entry]));
        const ids: string[] = [];
        const stashed: string[] = [];
        const gone = new Set<string>();
        const restoredItem = (u: Internal) => {
            if (options.claim) u.release = held.get(u.item.id)!;
            u.held = true;
            held.delete(u.item.id);
            uploads.set(u.item.id, u);
            order.push(u.item.id);
            ids.push(u.item.id);
            if (u.stash) stashed.push(u.item.id);
            options.onEvent?.({ type: 'restored', item: u.item });
        };
        for (const kept of entries) {
            if (epoch !== at) return [];
            const known = [CONTENT_SUITE, SIGNED_CONTENT_SUITE].includes(kept.contentSuite ?? 0);
            const stands = known ? await stillThere(kept) : 'over';
            if (epoch !== at) return [];
            const queued = waiting.find((row) => row.id === kept.id) ?? null;
            // Its reservation ran out, and a copy's bytes are here: taken up below as one never begun.
            const again = stands === 'expired' && queued?.stash && options.stash;
            // Listed too, to say so (below).
            if (stands === 'gone') gone.add(kept.id);
            const entry = stands === 'gone' ? kept : typeof stands === 'string' ? null : stands;
            if (!again) queuedById.delete(kept.id);
            if (uploads.has(kept.id) || forgottenSince(kept, began)) continue;
            // Cancelled before the page went away, which the server is told by itself (lateCancels).
            if (lateCancels.has(kept.uploadId)) {
                queuedById.delete(kept.id);
                await journal.forget(kept.id).catch(() => {});
                if (kept.stash && options.stash)
                    await options.stash.remove(kept.stash).catch(() => {});
                continue;
            }
            // Over, or begun under the previous suite, which nothing here can
            // resume: the server's side is aborted and the file goes back to the person.
            if (!entry) {
                await api.abortUpload(kept.workspaceId, kept.uploadId).catch(() => {});
                if (again) {
                    await journal.remove(kept.id).catch(() => {});
                    continue;
                }
                await journal.forget(kept.id).catch(() => {});
                if (kept.stash && options.stash)
                    await options.stash.remove(kept.stash).catch(() => {});
                continue;
            }
            const done = Object.values(entry.parts).filter((part) => part.etag);
            const stash = entry.stash ?? null;
            const u = makeInternal(
                {
                    id: entry.id,
                    name: entry.name ?? entry.file.name,
                    size: entry.file.size,
                    mime: entry.file.type || null,
                    parentId: entry.parentId,
                    parentName: entry.parentName,
                    status: 'paused',
                    error: null,
                    errorCode: null,
                    loaded: done.reduce((sum, part) => sum + (part.bytes ?? 0), 0),
                    total: entry.ciphertextSize ?? plannedSize(entry.file.size, 0),
                    bytesPerSecond: 0,
                    chunkCount: plannedChunks(entry.file.size, thumbnailBytesOf(entry.thumbnail)),
                    partsDone: done.length,
                    startedAt: entry.createdAt,
                    finishedAt: null,
                    node: null,
                    needsFile: true,
                    hasHandle: entry.handle !== null || stash !== null,
                    origin: entry.origin ?? 'file',
                    ...(entry.shared && { shared: true }),
                    move: entry.move ?? null,
                },
                null,
                null,
            );
            u.handle = entry.handle;
            u.stash = stash;
            u.signAs = signaturesOf(u.item.origin, entry.signAs);
            u.attributes = attributesOf(entry.attributes);
            u.photo = entry.photo;
            u.checks = entry.checks;
            u.nodeId = entry.nodeId;
            u.versionId = entry.versionId;
            u.objectId = entry.objectId;
            // Kept so a begin sent again for these ids carries the seeds that made them.
            u.seeds = entry.idSeeds ?? null;
            u.uploadId = entry.uploadId;
            u.finishAsked = mayHaveFinished(entry);
            u.keyEpoch = entry.keyEpoch;
            u.entry = entry;
            u.queued = queued;
            if (!entry.newNode)
                u.expected =
                    entry.expectedVersionId !== undefined
                        ? entry.expectedVersionId
                        : queued?.expectedVersionId;
            for (const [part, journaled] of Object.entries(entry.parts)) {
                u.digests.set(Number(part), journaled.digest);
                if (journaled.etag)
                    u.parts.set(Number(part), {
                        etag: journaled.etag,
                        bytes: journaled.bytes ?? 0,
                    });
            }
            u.completedBytes = u.item.loaded;
            restoredItem(u);
        }
        // Files that were waiting and never began: the server holds nothing for them.
        for (const queued of queuedById.values()) {
            if (epoch !== at) return [];
            if (uploads.has(queued.id) || forgottenSince(queued, began)) continue;
            const u = makeInternal(
                {
                    id: queued.id,
                    name: queued.name,
                    size: queued.file.size,
                    mime: queued.file.type || null,
                    parentId: queued.parentId,
                    parentName: queued.parentName,
                    status: 'paused',
                    error: null,
                    errorCode: null,
                    loaded: 0,
                    total: plannedSize(queued.file.size, 0),
                    bytesPerSecond: 0,
                    chunkCount: plannedChunks(queued.file.size, 0),
                    partsDone: 0,
                    startedAt: null,
                    finishedAt: null,
                    node: null,
                    needsFile: true,
                    hasHandle: queued.handle !== null || queued.stash !== null,
                    origin: queued.origin,
                    ...(queued.shared && { shared: true }),
                    move: queued.move ?? null,
                },
                null,
                null,
            );
            u.handle = queued.handle;
            u.stash = queued.stash;
            u.signAs = signaturesOf(u.item.origin, queued.signAs);
            u.attributes = attributesOf(queued.attributes);
            u.queued = queued;
            if (queued.replacesId) {
                u.nodeId = queued.replacesId;
                u.expected = queued.expectedVersionId;
            }
            restoredItem(u);
        }
        emit();
        // Copies without bytes on this device are lost, not left waiting for a file nobody has.
        for (const id of ids) {
            const u = uploads.get(id);
            if (u && gone.has(id)) await goneSince(u);
            else if (u && onlyHere(u.item.origin) && !u.stash && !needsNoFile(u)) await lost(u);
        }
        // A lock while those were let go of: the worker can open nothing.
        if (epoch !== at) return ids;
        for (const id of ids) {
            const u = uploads.get(id);
            if (!u || gone.has(id) || !needsNoFile(u)) continue;
            // Nobody has a file to choose for it: Resume asks the server again.
            if (onlyHere(u.item.origin)) set(u, { hasHandle: true });
            u.alone = finishAlone(u).finally(() => (u.alone = null));
        }
        // Stashed bytes need nobody: continue from them at once.
        for (const id of stashed) if (!gone.has(id)) void resume(id);
        return ids;
    }

    /* Forgets a restored upload the person does not want to finish. */
    async function discard(id: string) {
        const u = uploads.get(id);
        if (!u) return;
        if (u.item.status !== 'paused' && u.item.status !== 'failed') return;
        u.generation++;
        clearBackoff(u);
        reach.prune();
        const rows = journalForget(u);
        await Promise.all([
            abandon(u, rows),
            rpc('driveUploadForget', { objectId: u.objectId }).catch(() => {}),
            rows,
        ]);
        uploads.delete(id);
        order.splice(order.indexOf(id), 1);
        emit();
    }

    /* Each workspace let go of here (forgetWorkspace), by which forget it was: rows read before it are stale. */
    let forgets = 0;
    const forgottenAt = new Map<string, number>();
    function forgottenSince(row: { workspaceId: string }, began: number) {
        return (forgottenAt.get(row.workspaceId) ?? 0) > began;
    }
    /* Stops every upload into a workspace, and every wait for another tab's; returns those stopped. */
    function stopInto(workspaceId: string) {
        for (const [id, wait] of waits)
            if (wait.workspaceId === workspaceId) {
                wait.stop.abort();
                waits.delete(id);
            }
        const stopped: Internal[] = [];
        for (const u of uploads.values()) {
            // One already settled for good names no folder any more.
            if ((u.parent ?? u.replaces ?? u.entry ?? u.queued)?.workspaceId !== workspaceId)
                continue;
            stopped.push(u);
            void cancel(u.item.id).catch(() => {});
            // A save run settles its own results by the cancel it just heard of.
            if (!u.produced) remove(u.item.id);
        }
        return stopped;
    }
    /*
     * A workspace this account is no longer in (its family wiped from this device): every upload
     * into it stops, and its rows and stashes go, those no tab here has taken up included. The
     * cancels move each upload's generation on before anything is awaited, so no step of one still
     * running writes its row back; what they tell the server and the worker finishes on its own.
     * This tab's holds on them go last: another tab waiting for one is handed no row. A journal that
     * can't be read or written rejects, so the caller asks again.
     */
    async function forgetWorkspace(workspaceId: string) {
        const stopped = stopInto(workspaceId);
        dropEpochs(workspaceId);
        if (journal) {
            const rows = [
                ...(await journal.list(workspaceId)),
                ...(await journal.listQueued(workspaceId)),
            ];
            for (const { id, stash } of rows) {
                if (stash) await options.stash?.remove(stash);
                await journal.forget(id);
            }
            forgottenAt.set(workspaceId, ++forgets);
            // Taken up from a row read just before it went.
            stopped.push(...stopInto(workspaceId));
            for (const { id } of rows) {
                removed.get(id)?.();
                removed.delete(id);
            }
        }
        // Not left to the cancels, which wait on the worker first.
        for (const u of stopped) letHoldGo(u);
    }

    /*
     * Sign-out: every upload stopped and forgotten, and nothing of them left in
     * this browser, neither the journal's names and chunk digests nor the
     * stash's decrypted bytes.
     */
    async function forgetAll() {
        stopping = true;
        stopRestoring();
        try {
            // Every upload at once, and not forever: an offline sign-out must still finish.
            // A cancel already under way (shown cancelled, its worker step awaited) is released here
            // too: it would send no abort once the session ends.
            const cancelling = [...uploads.values()].filter(
                (u) => u.item.status === 'cancelled' && u.uploadId && !u.released,
            );
            await Promise.race([
                Promise.allSettled([
                    ...order.slice().map((id) => cancelOne(id, true)),
                    ...cancelling.map((u) => release(u)),
                ]),
                new Promise((resolve) => setTimeout(resolve, FORGET_TIMEOUT_MS)),
            ]);
            lateCancels.letGo();
            const dropped = [...uploads.values()];
            for (const u of dropped) u.generation++;
            uploads.clear();
            order.length = 0;
            emit();
            await journal?.clear().catch(() => {});
            // Only now: a tab that hasn't heard of the sign-out yet would be handed their rows.
            for (const u of dropped) letHoldGo(u);
            letRemovedGo();
            await options.stash?.sweep?.(new Set()).catch(() => {});
        } finally {
            stopping = false;
        }
    }

    /*
     * Another tab signed out: every upload here is dropped without touching the journal (that
     * tab deletes it). Each upload's generation moves on, and every step that writes the
     * journal checks its own first, so an answer that lands later (a begin, a part, a
     * completion) writes nothing back: a begun upload is aborted instead.
     */
    function invalidate() {
        stopRestoring();
        lateCancels.stop();
        for (const u of uploads.values()) {
            u.generation++;
            clearBackoff(u);
            u.inFlight.clear();
            letHoldGo(u);
        }
        letRemovedGo();
        uploads.clear();
        order.length = 0;
        reach.prune();
        emit();
    }

    /*
     * Another tab is signing out and waits on this one: every upload here stops at once, as
     * invalidate does, and then what each had reserved is released while the session still
     * answers. The server's reservations (which would otherwise hold quota until they expire)
     * are aborted at once, those of begins still on their way as soon as they answer, apart
     * from the worker's state for each, which is dropped beside them: a worker that hangs
     * never holds up the network. Never longer than FORGET_TIMEOUT_MS, and nothing is written
     * to the journal, which that tab deletes.
     */
    async function releaseAll() {
        const held = [...uploads.values()];
        const begins = [...beginning.values()];
        invalidate();
        const abort = (workspaceId: string, uploadId: string) =>
            api.abortUpload(workspaceId, uploadId).catch(() => {});
        await Promise.race([
            Promise.allSettled([
                ...held.flatMap((u) => (u.uploadId ? [abort(workspaceOf(u), u.uploadId)] : [])),
                ...begins.map(({ workspaceId, answer }) =>
                    answer.then((uploadId) =>
                        uploadId ? abort(workspaceId, uploadId) : undefined,
                    ),
                ),
                ...held.map(async (u) => {
                    await rpc('driveUploadCancel', { objectId: u.objectId }).catch(() => {});
                    await rpc('driveUploadForget', { objectId: u.objectId }).catch(() => {});
                }),
            ]),
            new Promise((resolve) => setTimeout(resolve, FORGET_TIMEOUT_MS)),
        ]);
    }

    return {
        enqueue,
        roomForCopy: room.roomForCopy,
        dropEpochs,
        forgetWorkspace,
        forgetAll,
        invalidate,
        releaseAll,
        pause,
        resume,
        retry,
        cancel,
        remove,
        discard,
        clearFinished,
        pauseAll,
        resumeAll,
        restore,
        stopRestoring,
        deviceLocked,
        attachFile,
        getState,
        subscribe,
    };
}

export type TransferManager = ReturnType<typeof createTransferManager>;

/* Human units for speeds and sizes; the UI formats, the engine never does. */
export function formatRate(bytesPerSecond: number) {
    if (!bytesPerSecond) return '';
    const units = ['B/s', 'KB/s', 'MB/s', 'GB/s'];
    let value = bytesPerSecond;
    let unit = 0;
    while (value >= 1024 && unit < units.length - 1) {
        value /= 1024;
        unit++;
    }
    return `${unit === 0 ? Math.round(value) : value.toFixed(value >= 100 ? 0 : 1)} ${units[unit]}`;
}
