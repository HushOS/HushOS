import type { DownloadChunkProgress, DownloadChunkResult } from '@hushos/crypto';
import {
    CHUNK_SIZE,
    chunkCount,
    contentLength,
    SIGNED_CONTENT_SUITE,
    UnknownSuiteError,
} from '@hushos/crypto/drive';
import { NO_HASHES } from '@hushos/crypto/protocol';
import { hashesLeftOut, placeOf, type FileAddress } from '@hushos/crypto/stored-pieces';
import { passing, type AddressView, type DriveApi } from './api';
import {
    lastChanged,
    contentSize,
    versionEnvelopeOf,
    type DriveNode,
    type FolderListing,
    type Rpc,
} from './client';
import { addressOf } from './file-address';
import { fromRowNow } from './row-now';
import { backoffDelay, nobodyAnswered, type Reach } from './reach';

/*
 * The download engine. A file is fetched from its presigned URL one chunk at a
 * time, decrypted in the crypto worker, and written in order to a sink the app
 * supplies: the service worker stream, a picked file, or a blob. The plaintext
 * exists only in the worker's decrypt call and in the sink's write; the engine
 * itself keeps no chunk longer than it takes to hand it on.
 *
 * A file in content suite 4 comes with a list of its stored chunks' hashes. The worker takes it with the key, holds
 * it to what the file's writer signed, and opens no chunk that isn't on it: one that doesn't match is fetched once
 * more, and then the file is said to be damaged.
 *
 * Several files, or a folder, become one zip: the app supplies the zip function
 * and the engine feeds it one plaintext stream per file, in order.
 */

export type DownloadStatus =
    | 'queued'
    | 'preparing'
    | 'downloading'
    | 'paused'
    | 'done'
    | 'failed'
    | 'cancelled';

export type DownloadItem = {
    id: string;
    name: string;
    /* Plaintext bytes in total, when known: the zip's size is known exactly. */
    size: number | null;
    loaded: number;
    files: number;
    status: DownloadStatus;
    error: string | null;
    bytesPerSecond: number;
    startedAt: number | null;
    finishedAt: number | null;
};

export type DownloadsState = {
    downloads: DownloadItem[];
    active: number;
    bytesPerSecond: number;
};

/* Where plaintext goes. `write` may apply backpressure by taking its time. */
export type DownloadSink = {
    write(chunk: Uint8Array): Promise<void>;
    close(): Promise<void>;
    abort(reason?: unknown): Promise<void>;
};

/* Random access to a file's plaintext, for viewers. */
export type FileReader = {
    size: number;
    read(offset: number, length: number): Promise<Uint8Array>;
    close(): Promise<void>;
    /*
     * Calls back with the bytes fetched so far, as they arrive, across every chunk
     * read: a viewer reading the whole file shows how far it has got. Returns the
     * unsubscribe.
     */
    watch?(listener: (fetched: number) => void): () => void;
    /*
     * Settles once the object's padding past the file (suite 3) is fetched: a
     * read that touches the file's last chunk fetches it beside that chunk,
     * so the store learns nothing about where the file ends, whether the
     * viewer read everything (as a download does) or seeked to the end.
     */
    drain?(): Promise<void>;
};

export type ZipEntry = {
    name: string;
    size: number;
    lastModified: Date | null;
    input: ReadableStream<Uint8Array>;
};

export type DownloadManagerOptions = {
    rpc: Rpc;
    api: DriveApi;
    /*
     * Opens a sink for a download. Called before any bytes are fetched, and, for
     * sinks that need a user gesture, before the engine has awaited anything.
     */
    openSink: (file: { name: string; size: number | null }) => Promise<DownloadSink>;
    /*
     * Whether the sink must be opened before any network work: a sink that needs
     * the click's user activation (a save dialog) is opened first, without knowing
     * the size; the service worker sink prefers to know the size first.
     */
    openSinkEarly?: () => boolean;
    /* Lists a folder, opening its keys on the way; used to walk folders into a zip. */
    listFolder: (folderId: string) => Promise<FolderListing>;
    /* Makes sure a file node's key is in the worker (its folder was listed). */
    ensureOpen: (node: DriveNode) => Promise<void>;
    /*
     * The version a row names as the server has it now, checked, its file's key opened again (row-now.ts).
     * `listings`: the folders a download listed for it already, shared by its files.
     */
    versionNow?: (
        node: DriveNode,
        listings?: Map<string, Promise<FolderListing>>,
    ) => Promise<DriveNode | undefined>;
    /*
     * The files picked as they are now, for an app that knows a row to be behind: asked before
     * anything else of a download that wants the file, not a version of it (`asPicked`). Answers the
     * node itself at once when there is nothing to ask, so a sink that needs the click still has it.
     */
    current?: (node: DriveNode) => DriveNode | Promise<DriveNode>;
    /* Store-only zip from entries; the app wires client-zip in here. */
    zip?: (
        entries: AsyncIterable<ZipEntry>,
        sizes: { name: string; size: number }[],
    ) => {
        stream: ReadableStream<Uint8Array>;
        size: number | null;
    };
    /*
     * Who saved the version a node names, as the person knows them ('you' for themselves), where its check says so;
     * null for anybody who can't be named. For the words about a file that isn't as they left it.
     */
    savedBy?: (node: DriveNode) => Promise<string | null>;
    maxAttempts?: number;
    lookahead?: number;
    now?: () => number;
    /* Whether HushOS answers this device (reach.ts): while it doesn't, downloads wait and no try is spent. */
    reach: Reach;
    /*
     * Fetches bytes `start` to `end` of an object and answers how many came, keeping none: how a
     * tool's reader fetches the padding after a file, as ciphertext only, without the key. Tests
     * stub it; the default is the page's fetch with a Range header.
     */
    fetchCiphertext?: (
        url: string,
        start: number,
        end: number,
    ) => Promise<{ status: number; length: number }>;
};

/*
 * Bytes `start` to `end` of an object fetched and counted, none kept: streamed, so a store that
 * ignores the Range and sends the whole object is cut off as soon as it passes the length asked
 * for, and given up after `idleMs` without a byte, as the crypto worker's downloads are.
 */
export async function fetchCiphertextRange(
    url: string,
    start: number,
    end: number,
    idleMs = 120_000,
) {
    const wanted = end - start + 1;
    const abort = new AbortController();
    let timer = setTimeout(() => abort.abort(), idleMs);
    const awake = () => {
        clearTimeout(timer);
        timer = setTimeout(() => abort.abort(), idleMs);
    };
    try {
        const response = await fetch(url, {
            headers: { Range: `bytes=${start}-${end}` },
            cache: 'no-store',
            signal: abort.signal,
        });
        if (!response.ok || !response.body) {
            await response.body?.cancel().catch(() => {});
            return { status: response.status, length: 0 };
        }
        const reader = response.body.getReader();
        let length = 0;
        for (;;) {
            awake();
            const { done, value } = await reader.read();
            if (done) break;
            length += value.byteLength;
            if (length > wanted) {
                await reader.cancel().catch(() => {});
                break;
            }
        }
        return { status: response.status, length };
    } finally {
        clearTimeout(timer);
    }
}

/* Of a file whose stored bytes aren't what its writer signed for. `who` only where that one is known. */
export const damagedWords = (who: string | null) =>
    who
        ? `This file was changed or damaged after ${who} saved it.`
        : 'This file is damaged or was changed.';

/* A file's address as it was given, and the list of its hashes where the answer had one. */
type Given = {
    address: FileAddress;
    expiresAt: number;
    hashes?: string;
    /* The server has none: it isn't asked for again. */
    noHashes?: true;
};
function givenBy(answer: AddressView, urlExpiresAt: string): Given {
    const { hashes, hashesLeftOut: why } = answer as { hashes?: string; hashesLeftOut?: string };
    return {
        address: addressOf(answer),
        expiresAt: new Date(urlExpiresAt).getTime(),
        ...(hashes !== undefined && { hashes }),
        ...(why !== undefined && hashesLeftOut(why) === 'none' && { noHashes: true as const }),
    };
}

/* A tool's reader fetches at most this many times its object's chunks. */
const TOOL_FETCH_FACTOR = 4;

type Internal = {
    item: DownloadItem;
    generation: number;
    cancelled: boolean;
    /* While paused, chunk fetches wait on this before starting; the sink simply stalls. */
    gate: { wait: Promise<void>; release: () => void } | null;
    /* The status to return to on resume. */
    resumeTo: 'preparing' | 'downloading';
    sink: DownloadSink | null;
    /* Readers opened in the worker for this download; closed on the way out. */
    open: Set<string>;
    /* Addresses minted in one request for every file of a zip, by version id. */
    urls: Map<string, Given>;
    /* Folders listed again for files whose key didn't open, one listing each for the whole download. */
    listings: Map<string, Promise<FolderListing>>;
    completedBytes: number;
    inFlight: Map<string, number>;
};

function isLockError(error: unknown) {
    return error instanceof Error && /locked/i.test(error.message);
}

export function createDownloadManager(options: DownloadManagerOptions) {
    const { rpc, api, maxAttempts = 6, lookahead = 1, now = () => Date.now(), reach } = options;
    const downloads = new Map<string, Internal>();
    const order: string[] = [];
    const listeners = new Set<() => void>();
    let snapshot: DownloadsState = { downloads: [], active: 0, bytesPerSecond: 0 };
    let dirty = true;
    let ticker: ReturnType<typeof setInterval> | null = null;
    const speed = new Map<string, { at: number; loaded: number; rate: number }>();

    function emit() {
        dirty = true;
        for (const listener of listeners) listener();
    }
    /* At work, or held: once it failed, was cancelled or is done, nothing waits or asks for it. */
    const isActive = (d: Internal) =>
        !d.cancelled &&
        (d.item.status === 'preparing' ||
            d.item.status === 'downloading' ||
            d.item.status === 'paused');
    const isRunning = (d: Internal) =>
        d.item.status === 'preparing' || d.item.status === 'downloading';
    function loadedOf(d: Internal) {
        let inFlight = 0;
        for (const bytes of d.inFlight.values()) inFlight += bytes;
        return d.completedBytes + inFlight;
    }
    function tick() {
        const at = now();
        let anyActive = false;
        for (const d of downloads.values()) {
            if (!isRunning(d)) {
                speed.delete(d.item.id);
                d.item.bytesPerSecond = 0;
                continue;
            }
            anyActive = true;
            const loaded = loadedOf(d);
            const previous = speed.get(d.item.id);
            if (previous) {
                const seconds = (at - previous.at) / 1000;
                if (seconds > 0)
                    previous.rate =
                        previous.rate * 0.6 +
                        (Math.max(0, loaded - previous.loaded) / seconds) * 0.4;
                previous.at = at;
                previous.loaded = loaded;
                d.item.bytesPerSecond = Math.round(previous.rate);
            } else speed.set(d.item.id, { at, loaded, rate: 0 });
            d.item.loaded = loaded;
        }
        if (!anyActive && ticker) {
            clearInterval(ticker);
            ticker = null;
        }
        emit();
    }
    function getState(): DownloadsState {
        if (dirty) {
            const items = order.map((id) => ({ ...downloads.get(id)!.item }));
            let active = 0;
            let bytesPerSecond = 0;
            for (const d of downloads.values())
                if (isRunning(d)) {
                    active++;
                    bytesPerSecond += d.item.bytesPerSecond;
                }
            snapshot = { downloads: items, active, bytesPerSecond };
            dirty = false;
        }
        return snapshot;
    }
    function subscribe(listener: () => void) {
        listeners.add(listener);
        return () => listeners.delete(listener);
    }
    function set(d: Internal, patch: Partial<DownloadItem>) {
        // A pause taken while the item was between states resumes to the newest one.
        if (patch.status === 'preparing' || patch.status === 'downloading') {
            d.resumeTo = patch.status;
            if (d.gate) patch = { ...patch, status: 'paused' };
        }
        Object.assign(d.item, patch);
        emit();
    }

    function pause(id: string) {
        const d = downloads.get(id);
        if (!d || !isRunning(d)) return;
        let release = () => {};
        const wait = new Promise<void>((resolve) => {
            release = resolve;
        });
        d.gate = { wait, release };
        set(d, { status: 'paused' });
        reach.prune();
    }
    function resume(id: string) {
        const d = downloads.get(id);
        if (!d || d.item.status !== 'paused' || !d.gate) return;
        const gate = d.gate;
        d.gate = null;
        set(d, { status: d.resumeTo });
        gate.release();
        ticker ??= setInterval(tick, 750);
    }
    function pauseAll() {
        for (const id of order) pause(id);
    }
    function resumeAll() {
        for (const id of order) resume(id);
    }

    /* The app's word that the device locked: a download that waits out an outage asks the worker nothing. */
    let locks = 0;
    function deviceLocked() {
        locks++;
        reach.prune();
    }
    /*
     * After a try nobody answered: whether it counts, HushOS being there. Out of reach (reach.ts) it
     * costs none, and the download goes on once that is over. Paused, it asks for nothing.
     */
    async function counts(d: Internal | null, live: () => boolean, lock: number) {
        for (;;) {
            if (d?.gate) await d.gate.wait;
            if (!live()) throw new Error('Cancelled.');
            if (lock !== locks) throw new Error('This device was locked.');
            const how = await reach.wait(() => live() && !d?.gate && lock === locks);
            if (how !== 'over') return how === 'answered';
        }
    }
    /* A question to the server for a download, asked again as a chunk is. For a reader (null), once. */
    async function asking<T>(
        d: Internal | null,
        live: () => boolean,
        send: () => Promise<T>,
    ): Promise<T> {
        const lock = locks;
        for (let tries = 0; ;) {
            // Cancelled, paused or locked while it waited to ask again: nothing leaves for it.
            if (tries && d?.gate) await d.gate.wait;
            if (tries && !live()) throw new Error('Cancelled.');
            if (tries && lock !== locks) throw new Error('This device was locked.');
            try {
                return await send();
            } catch (error) {
                const passes = passing(error);
                if (!d || !passes || !live()) throw error;
                if (passes.unanswered && !(await counts(d, live, lock))) continue;
                if (++tries >= maxAttempts) throw error;
                const pause = Math.max(passes.waitMs, backoffDelay(tries));
                await new Promise((resolve) => setTimeout(resolve, pause));
            }
        }
    }

    /*
     * Chunk access for one file's current version: a URL shared by every chunk and
     * refreshed near expiry, chunks fetched and decrypted in the worker with retry,
     * and the worker's key opened once and closed once. `track` is the download
     * the bytes count towards; a reader for a preview passes none.
     */
    function chunkSource(
        node: DriveNode,
        track: Internal | null,
        /* Bytes of one chunk fetched so far, for a reader that reports progress. */
        onChunk?: (index: number, loaded: number) => void,
        /* A person asked for the file: where its list of hashes is lost, it is read once over to make one. */
        asked = track !== null,
    ) {
        const generation = track?.generation ?? 0;
        const version = node.currentVersion;
        if (!version) throw new Error(`“${node.name}” has no content yet.`);
        // Stored in a way only a later app knows, whether or not its record opened here.
        contentLength(version.contentSuite, 0, 0);
        const signed = version.contentSuite === SIGNED_CONTENT_SUITE;
        if (signed && version.chunkSize !== CHUNK_SIZE) throw new UnknownSuiteError();
        // The size comes from the version envelope, opened when the folder was listed.
        const size = contentSize(node);
        if (size === null) throw new Error(`“${node.name}” could not be opened on this device.`);
        const plaintextSize = size;
        const thumbnailBytes = node.content?.thumbnailBytes ?? 0;
        // Every chunk of the object, padding included (suite 3): a reader that stopped at the
        // file's last chunk would show the store where the file ends. Past it, chunks are empty.
        const total = chunkCount(
            contentLength(version.contentSuite, plaintextSize, thumbnailBytes),
        );
        /* The chunks that hold the file; the rest of `total` is padding. */
        const fileChunks = chunkCount(plaintextSize);
        const objectId = version.objectId;
        // This source's own name in the worker: another reader of the same object (the
        // preview reopened for it, a download beside it) opens and closes a key of its own.
        const reader = crypto.randomUUID();
        // A zip minted URLs for all its files up front; a single file mints its own.
        let given = track?.urls.get(version.id);
        let issuing: Promise<Given> | null = null;
        let keyed: Promise<boolean> | null = null;
        let opened: Promise<void> | null = null;
        let closed = false;
        const inFlightKey = (index: number) => `${objectId}:${index}`;
        const cancelled = () =>
            closed || (track !== null && (!isActive(track) || track.generation !== generation));
        const live = () => !cancelled();

        /*
         * In suite 4 the worker opens the file with the list of its hashes, asked for with the address until it came:
         * alone where a batch left it out. A file of one chunk needs none, the worker makes it of that chunk.
         */
        let listWanted = signed && total > 1;
        // One address per file, refreshed when it nears expiry; chunks asking at the
        // same moment share one request rather than each fetching their own.
        const stillGood = () => given !== undefined && given.expiresAt - now() > 60_000;
        function issue() {
            issuing ??= asking(track, live, () =>
                api.downloadUrl(node.workspaceId, version!.id, ...(listWanted ? [true] : [])),
            )
                .then((issued) => (given = givenBy(issued, issued.urlExpiresAt)))
                .finally(() => {
                    issuing = null;
                });
            return issuing;
        }
        const freshAddress = async () => (stillGood() ? given! : await issue()).address;
        async function hashesNow() {
            if (!listWanted) return undefined;
            const has = given?.hashes !== undefined || (given?.noHashes && stillGood());
            const { hashes } = has ? given! : await issue();
            listWanted = false;
            // The worker has it from here on.
            if (given) given = { address: given.address, expiresAt: given.expiresAt };
            return hashes;
        }
        /* The key and, where the server has it, the list: in the worker, until `close`. */
        async function openKey() {
            await asking(track, live, () => options.ensureOpen(node));
            // Closed while the folder opened: the key is never asked for, so nothing is
            // left open under a reader no one will close.
            if (closed) throw new Error('Cancelled.');
            const hashes = await hashesNow();
            if (closed) throw new Error('Cancelled.');
            const opened = await fromRowNow(
                node,
                // A second look lists afresh: the key change may have gone on since the first.
                async (row, look) => {
                    if (closed) return undefined;
                    const shared = look === 0 ? track?.listings : undefined;
                    const now = await asking(track, live, async () =>
                        options.versionNow?.(row, shared),
                    );
                    const same =
                        now?.currentVersion?.contentKeyEnvelope ===
                        row.currentVersion?.contentKeyEnvelope;
                    // Listed for another file before the change reached this one: listed again.
                    if (!shared || !same || closed) return now;
                    shared.delete(row.parentId ?? '');
                    return options.versionNow?.(row, shared);
                },
                ({ currentVersion }) => {
                    if (closed) throw new Error('Cancelled.');
                    return rpc('driveDownloadOpen', {
                        reader,
                        workspaceId: node.workspaceId,
                        nodeId: node.id,
                        version: versionEnvelopeOf(currentVersion!),
                        contentNonce: currentVersion!.contentNonce,
                        ...(hashes !== undefined && { hashes }),
                    });
                },
            );
            if (opened.plaintextSize !== plaintextSize || opened.chunkCount !== total) {
                await rpc('driveDownloadClose', { reader }).catch(() => {});
                throw new Error(`“${node.name}” changed while it was being opened.`);
            }
            track?.open.add(reader);
            void freshAddress().catch(() => {});
            return !signed || opened.listed;
        }
        function open() {
            opened ??= (async () => {
                keyed = openKey();
                if (await keyed) return;
                if (!asked) throw new Error(NO_HASHES);
                await listAll();
            })();
            return opened;
        }
        /* The list made of the file itself, no more of it held at once than a download holds. */
        async function listAll() {
            let next = 0;
            let failed = false;
            const some = async () => {
                try {
                    while (next < total && !failed) await readChunk(next++, true);
                } catch (error) {
                    failed = true;
                    throw error;
                }
            };
            await Promise.all(Array.from({ length: lookahead + 1 }, some));
        }
        /* Asked once for the file, whichever of its chunks it is about: what came by then is what every one says. */
        let whoSaved: Promise<string | null> | null = null;
        const damaged = async () => {
            whoSaved ??= (options.savedBy?.(node) ?? Promise.resolve(null)).catch(() => null);
            return new Error(damagedWords(await whoSaved));
        };
        const fetchChunk = (index: number) => readChunk(index);
        /* `hash`: read for the list alone, which nothing on the screen counts. */
        async function readChunk(index: number, hash?: true): Promise<Uint8Array> {
            const key = inFlightKey(index);
            const lock = locks;
            let mismatched = false;
            for (let attempt = 1; ; attempt++) {
                if (track?.gate) await track.gate.wait;
                if (cancelled()) throw new Error('Cancelled.');
                track?.inFlight.set(key, 0);
                const before = given?.address;
                let used: FileAddress;
                let result: DownloadChunkResult;
                try {
                    used = await freshAddress();
                    result = await rpc(
                        'driveDownloadChunk',
                        { reader, ...used, index, ...(hash && { hash }) },
                        {
                            idleTimeoutMs: 120_000,
                            onProgress: (raw) => {
                                if (hash) return;
                                const progress = raw as DownloadChunkProgress;
                                if (progress.objectId === objectId && progress.index === index)
                                    onChunk?.(index, progress.loaded);
                                if (
                                    track &&
                                    progress.objectId === objectId &&
                                    progress.index === index
                                )
                                    track.inFlight.set(key, progress.loaded);
                            },
                        },
                    );
                } finally {
                    track?.inFlight.delete(key);
                }
                if (result.ok && hash) return result.plaintext;
                if (result.ok) {
                    onChunk?.(index, result.plaintext.byteLength);
                    if (track) {
                        track.completedBytes += result.plaintext.byteLength;
                        set(track, { loaded: loadedOf(track) });
                    }
                    return result.plaintext;
                }
                if (cancelled()) throw new Error('Cancelled.');
                // Not what its writer stored: fetched once more, from the store itself, before anything is said of
                // the file. A list just made of the whole file isn't made again: who saved it isn't named then.
                if (result.damaged) {
                    if (hash) throw new Error(damagedWords(null));
                    if (mismatched) throw await damaged();
                    mismatched = true;
                    attempt--;
                    continue;
                }
                if (result.status === 403) {
                    // Handed out before an outage it may have run out, whatever this device's clock says
                    // of it: one new one is asked for. The store refusing that one too means it.
                    if (given?.address === used) given = undefined;
                    if (used === before) {
                        attempt--;
                        continue;
                    }
                }
                if (
                    result.retryable &&
                    nobodyAnswered(result.status) &&
                    !(await counts(track, live, lock))
                ) {
                    attempt--;
                    continue;
                }
                if (!result.retryable || attempt >= maxAttempts) throw new Error(result.message);
                await new Promise((resolve) => setTimeout(resolve, backoffDelay(attempt)));
            }
        }
        /*
         * Chunk `index` fetched as it is stored and thrown away, never opened: needs the address,
         * not the key, so it can run after the reader let go of its key. An expired address is
         * renewed once; a short or failed answer fails it.
         */
        async function fetchCiphertext(index: number, live: () => boolean = () => true) {
            const file = { suite: version!.contentSuite, plaintextSize, thumbnailBytes };
            const fetchRange = options.fetchCiphertext ?? fetchCiphertextRange;
            const lock = locks;
            for (let attempt = 1; ; attempt++) {
                let status = 0;
                let length = 0;
                let wanted = -1;
                const used = await freshAddress().catch(() => null);
                // Outside the try: an address this app can't read is no store that didn't answer.
                const place = used && placeOf(file, used, index);
                if (place)
                    try {
                        const { start, end } = place.range;
                        wanted = end - start + 1;
                        ({ status, length } = await fetchRange(place.url, start, end));
                    } catch {
                        // No answer at all (no network, a reset, the idle timeout): retried like a 0.
                    }
                if ((status === 206 || status === 200) && length === wanted) return;
                if (status === 403) given = undefined; // expired: a fresh one next time
                const failure = new Error('The file could not be read to its end.');
                // After the reader closed: each chunk once, an expired address renewed once.
                if (!live()) {
                    if (status === 403 && attempt === 1) continue;
                    throw failure;
                }
                // While it is open, retried as the file's own chunks are.
                const retryable =
                    status === 0 ||
                    status === 403 ||
                    status === 408 ||
                    status === 429 ||
                    status >= 500;
                const outlasted = async () => {
                    try {
                        return !(await counts(track, live, lock));
                    } catch (error) {
                        // Closed while it waited, it is fetched once more all the same (above). Locked, it ends.
                        if (live()) throw error;
                        return true;
                    }
                };
                if (nobodyAnswered(status) && (await outlasted())) {
                    attempt--;
                    continue;
                }
                if (!retryable || attempt >= maxAttempts) throw failure;
                await new Promise((resolve) => setTimeout(resolve, backoffDelay(attempt)));
            }
        }
        async function close() {
            closed = true;
            reach.prune();
            if (!keyed) return;
            // After the key's open, never before it: a close that overtook it would find nothing, and
            // the key the open then made would stay until the device locks. A list that is being made
            // isn't waited for: the worker's close is what ends its reads.
            await keyed.catch(() => {});
            await rpc('driveDownloadClose', { reader }).catch(() => {});
            track?.open.delete(reader);
        }
        return { plaintextSize, total, fileChunks, open, fetchChunk, fetchCiphertext, close };
    }

    /*
     * One file as an ordered plaintext stream. Chunk i+1 is fetched while chunk i
     * is being written, no more, so memory stays at two chunks per file whatever
     * the sink's speed.
     */
    function fileStream(d: Internal, node: DriveNode): ReadableStream<Uint8Array> {
        const source = chunkSource(node, d);
        let next = 0;
        // Chunks in flight, in order. The head is delivered next; behind it sit at
        // most `lookahead` more, so a slow sink never buffers a whole file.
        const queue: Promise<Uint8Array>[] = [];
        function topUp() {
            while (queue.length < lookahead + 1 && next < source.total) {
                const chunk = source.fetchChunk(next++);
                // Its failure surfaces when it reaches the head; until then it must
                // not count as unhandled.
                chunk.catch(() => {});
                queue.push(chunk);
            }
        }
        return new ReadableStream<Uint8Array>({
            start: async () => {
                await source.open();
                topUp();
            },
            pull: async (controller) => {
                for (;;) {
                    const head = queue.shift();
                    if (!head) {
                        controller.close();
                        await source.close();
                        return;
                    }
                    const plaintext = await head;
                    topUp();
                    // Padding past the file comes back empty: fetched, so the store sees the
                    // whole object read, and nothing written.
                    if (plaintext.byteLength === 0) continue;
                    controller.enqueue(plaintext);
                    return;
                }
            },
            cancel: async () => {
                d.cancelled = true;
                await source.close();
            },
        });
    }

    /*
     * Random access to one file for a viewer: a read covers whatever chunks it
     * touches, each decrypted once and kept while it is among the most recently
     * used, so a PDF paging back and forth or a video seeking does not refetch.
     *
     * For a file tool (`tool`), which parses what anyone could have uploaded:
     * the file's last chunk is kept for the reader's life and its padding is
     * fetched once with it, a padding chunk that fails fails the read (as the
     * phones' core reader does), and the reader fetches at most four times the
     * object's chunks before every read fails, so a parser made to seek without
     * end cannot download the file over and over.
     */
    function openReader(
        node: DriveNode,
        cacheChunks = 4,
        /*
         * `tool`: a tool's reader (the tail kept, its padding fetched beside it and always to the
         * end, at most four times the object fetched). `uncapped` drops that last limit, for a
         * reader a person drives one action at a time (an archive open in the viewer), whose
         * reads have no end a tool's would. `onFetch` hears each chunk of the file about to be
         * fetched and decrypted, with its plaintext size, and refuses it by throwing: a caller
         * then charges what is fetched, not the bytes a read asked for (one byte can fetch 8 MiB).
         * `asked`: a person opens or saves the file, so that it is read even where the list of its
         * hashes is lost and has to be made of the whole of it. Never for what the app fetches by itself. `onFetch`
         * doesn't hear that: the worker keeps the list, so it is once for the file and not for each of its readers.
         */
        options: {
            tool?: boolean;
            uncapped?: boolean;
            asked?: boolean;
            onFetch?: (bytes: number) => void;
        } = {},
    ): FileReader {
        // Per chunk, the most fetched so far: a chunk fetched again after eviction counts once.
        const fetched = new Map<number, number>();
        const listeners = new Set<(fetched: number) => void>();
        const progress = (index: number, loaded: number) => {
            fetched.set(index, Math.max(fetched.get(index) ?? 0, loaded));
            let total = 0;
            for (const value of fetched.values()) total += value;
            for (const listener of listeners) listener(Math.min(total, source.plaintextSize));
        };
        const source = chunkSource(node, null, progress, options.asked);
        const cache = new Map<number, Promise<Uint8Array>>();
        let closed = false;
        /*
         * The padding after the file (suite 3), fetched whenever the file's last
         * chunk is: a ranged read that stopped there would show the store where
         * the file ends. One at a time and uncached: they decrypt to nothing.
         */
        let padding: Promise<void> | null = null;
        function fetchPadding() {
            if (source.total <= source.fileChunks) return Promise.resolve();
            const pending = (async () => {
                await source.open();
                for (let index = source.fileChunks; index < source.total; index++) {
                    if (closed) return;
                    await source.fetchChunk(index);
                }
            })();
            pending.catch(() => {
                if (padding === pending) padding = null;
            });
            return pending;
        }
        /*
         * Tool readers: the file's last chunk, fetched once and kept. The padding after it is
         * fetched as the tail is asked for, beside it, as ciphertext only (never opened, no key
         * needed), and always to the end: past the fetch limit, and past a close or a cancel, so
         * a tool stopped after reading an archive's directory never shows the store where the
         * file ends. The read that wanted the tail doesn't wait for it; if a padding chunk fails,
         * every later read fails (`paddingFailed`).
         */
        let tail: Promise<Uint8Array> | null = null;
        let trailing: Promise<void> | null = null;
        let paddingFailed: unknown = null;
        /* Settles when the reader closes: a drain waiting on a tool's padding is let go of then. */
        let released!: () => void;
        const closing = new Promise<void>((resolve) => (released = resolve));
        /*
         * The reads waiting now, each by what ends it: a close ends them (a chunk's RPC, a connection back,
         * may never come). One per read, dropped as the read settles. Never a race against one promise
         * shared by every read: each race adds a reaction to it, and JavaScriptCore keeps every winning
         * result (the decrypted chunks) reachable through those reactions until the shared promise settles,
         * so a long read on Safari held the whole file until the close.
         */
        const waiting = new Set<(error: Error) => void>();
        let fetches = 0;
        function fetchOne(index: number) {
            if (options.tool && !options.uncapped && ++fetches > TOOL_FETCH_FACTOR * source.total)
                return Promise.reject(
                    new Error('This file was read more times than a tool needs.'),
                );
            try {
                options.onFetch?.(
                    Math.max(0, Math.min(CHUNK_SIZE, source.plaintextSize - index * CHUNK_SIZE)),
                );
            } catch (error) {
                return Promise.reject(error);
            }
            return source.open().then(() => source.fetchChunk(index));
        }
        /* Every padding chunk asked for, one failing or not; the first failure fails every later read. */
        async function drainPadding() {
            for (let pad = source.fileChunks; pad < source.total; pad++) {
                try {
                    await source.fetchCiphertext(pad, () => !closed);
                } catch (error) {
                    paddingFailed ??= error;
                }
            }
        }
        function chunk(index: number) {
            if (options.tool && index === source.fileChunks - 1) {
                if (!tail) {
                    const pending = fetchOne(index);
                    pending.catch(() => {
                        if (tail === pending) tail = null;
                    });
                    tail = pending;
                    // From the moment the tail is asked for, whatever becomes of it.
                    trailing ??= drainPadding();
                }
                return tail;
            }
            const cached = cache.get(index);
            if (cached) {
                // Most recently used moves to the end.
                cache.delete(index);
                cache.set(index, cached);
                return cached;
            }
            const fetched = fetchOne(index);
            fetched.catch(() => cache.delete(index));
            cache.set(index, fetched);
            while (cache.size > cacheChunks) cache.delete(cache.keys().next().value!);
            // Fetched again after leaving the cache, the last chunk brings its padding again too.
            if (index === source.fileChunks - 1) padding = fetchPadding();
            return fetched;
        }
        return {
            size: source.plaintextSize,
            async read(offset, length) {
                if (closed) throw new Error('The preview was closed.');
                if (paddingFailed) throw paddingFailed;
                const end = Math.min(source.plaintextSize, offset + length);
                if (offset < 0 || end <= offset) return new Uint8Array(0);
                const first = Math.floor(offset / CHUNK_SIZE);
                const last = Math.floor((end - 1) / CHUNK_SIZE);
                // A close ends the wait at once: whoever holds what was read before (readAll's buffer) lets go now,
                // not when a chunk that may never come (offline) comes.
                let stop!: (error: Error) => void;
                const stopped = new Promise<never>((_, reject) => (stop = reject));
                waiting.add(stop);
                let pieces: Uint8Array[];
                try {
                    pieces = await Promise.race([
                        Promise.all(
                            Array.from({ length: last - first + 1 }, (_, i) => chunk(first + i)),
                        ),
                        stopped,
                    ]);
                } finally {
                    waiting.delete(stop);
                }
                const out = new Uint8Array(end - offset);
                let written = 0;
                for (let i = 0; i < pieces.length; i++) {
                    const base = (first + i) * CHUNK_SIZE;
                    const from = Math.max(offset, base) - base;
                    const to = Math.min(end, base + CHUNK_SIZE) - base;
                    out.set(pieces[i]!.subarray(from, to), written);
                    written += to - from;
                }
                return out;
            },
            async drain() {
                if (closed) return;
                if (options.tool) {
                    // Only a tail that was asked for brings its padding; one never asked for stays unasked.
                    // A close lets go of the wait: the padding goes on as ciphertext without the reader, so
                    // whatever holds the file it read (a viewer closed while offline) never waits on it.
                    await Promise.race([trailing, closing]);
                    if (closed) return;
                    if (paddingFailed) throw paddingFailed;
                    return;
                }
                // A read that reached the file's end already fetched the padding.
                await (padding ??= fetchPadding());
            },
            async close() {
                // Plaintext and the key go first; a tool's padding, ciphertext only, is waited
                // for after, so a lock while offline holds no decrypted bytes meanwhile.
                closed = true;
                released();
                for (const stop of waiting) stop(new Error('The preview was closed.'));
                waiting.clear();
                cache.clear();
                tail = null;
                listeners.clear();
                const draining = trailing;
                trailing = null;
                await source.close();
                await draining;
            },
            watch(listener) {
                listeners.add(listener);
                return () => listeners.delete(listener);
            },
        };
    }

    async function pump(d: Internal, stream: ReadableStream<Uint8Array>, sink: DownloadSink) {
        const reader = stream.getReader();
        try {
            for (;;) {
                const { done, value } = await reader.read();
                if (done) break;
                if (d.cancelled) throw new Error('Cancelled.');
                await sink.write(value);
            }
            await sink.close();
        } catch (error) {
            await reader.cancel(error).catch(() => {});
            await sink.abort(error).catch(() => {});
            throw error;
        }
    }

    type PlannedFile = { name: string; node: DriveNode; size: number };

    /*
     * Walks folders once into the files a zip will hold with their relative paths.
     * Sibling folders are listed together, so a wide tree costs one round trip per
     * level rather than one per folder.
     */
    async function plan(d: Internal, nodes: DriveNode[], prefix: string, out: PlannedFile[]) {
        const folders: { node: DriveNode; prefix: string }[] = [];
        for (const node of nodes) {
            if (node.kind === 'folder') folders.push({ node, prefix: `${prefix}${node.name}/` });
            else if (node.currentVersion)
                out.push({
                    name: `${prefix}${node.name}`,
                    node,
                    size: contentSize(node) ?? 0,
                });
        }
        const listings = await Promise.all(
            folders.map(async (folder) => ({
                folder,
                listing: await asking(
                    d,
                    () => isActive(d),
                    () => options.listFolder(folder.node.id),
                ),
            })),
        );
        for (const { folder, listing } of listings)
            await plan(d, listing.children, folder.prefix, out);
        return out;
    }

    /* One request for the URLs of every file in a zip; a miss falls back to minting per file. */
    async function mintUrls(d: Internal, files: PlannedFile[]) {
        if (!api.downloadUrls) return;
        // A zip may span workspaces (a shared folder beside one's own); URLs are minted per workspace.
        const byWorkspace = new Map<string, PlannedFile[]>();
        for (const file of files) {
            const list = byWorkspace.get(file.node.workspaceId) ?? [];
            list.push(file);
            byWorkspace.set(file.node.workspaceId, list);
        }
        // As its reader counts them: what is stored of a smaller file can come to a second chunk.
        const needsList = ({ node: { currentVersion, content }, size }: PlannedFile) =>
            currentVersion!.contentSuite === SIGNED_CONTENT_SUITE &&
            chunkCount(contentLength(SIGNED_CONTENT_SUITE, size, content?.thumbnailBytes ?? 0)) > 1;
        for (const [workspaceId, those] of byWorkspace)
            for (let i = 0; i < those.length; i += 100) {
                const some = those.slice(i, i + 100);
                const ids = some.map((file) => file.node.currentVersion!.id);
                const batch = await api
                    .downloadUrls(workspaceId, ids, ...(some.some(needsList) ? [true] : []))
                    .catch(() => null);
                if (!batch) return;
                for (const { versionId, ...answer } of batch.urls)
                    d.urls.set(versionId, givenBy(answer, batch.urlExpiresAt));
            }
    }

    /*
     * Zip entries in order. The next file's stream is built one ahead, so its key,
     * URL and first chunks are in flight while the current file is still being
     * written; memory stays at one file's look-ahead beyond the one streaming.
     */
    async function* entries(d: Internal, files: PlannedFile[]): AsyncGenerator<ZipEntry> {
        const first = files[0];
        let next: ReadableStream<Uint8Array> | null = first ? fileStream(d, first.node) : null;
        for (let i = 0; i < files.length; i++) {
            if (d.cancelled) {
                await next?.cancel().catch(() => {});
                return;
            }
            const file = files[i]!;
            const input = next!;
            const following = files[i + 1];
            next = following ? fileStream(d, following.node) : null;
            yield {
                name: file.name,
                size: file.size,
                lastModified: new Date(lastChanged(file.node)),
                input,
            };
        }
    }

    /*
     * Starts a download. One file streams as itself; anything else becomes a zip
     * named after the folder, or after the first item when several were picked.
     * The sink is opened first, synchronously with the caller's click when the
     * sink needs that, and the work follows. `asPicked`: the versions the nodes name, though the files
     * may have newer ones. `confirm` is told the very files that are about to be downloaded, folders
     * walked, before a byte of one is asked for: no, and the download is gone. It answers at once
     * where there is nothing to ask, so a sink that needs the click still has it.
     */
    function download(
        nodes: DriveNode[],
        zipName?: string,
        {
            asPicked = false,
            confirm = () => true,
        }: {
            asPicked?: boolean;
            confirm?: (files: DriveNode[]) => boolean | Promise<boolean>;
        } = {},
    ) {
        if (!nodes.length) return null;
        const single = nodes.length === 1 && nodes[0]!.kind === 'file' ? nodes[0]! : null;
        const name =
            single?.name ??
            `${zipName ?? (nodes.length === 1 ? nodes[0]!.name : `${nodes[0]!.name} and ${nodes.length - 1} more`)}.zip`;
        const id = crypto.randomUUID();
        const d: Internal = {
            item: {
                id,
                name,
                size: single ? (contentSize(single) ?? 0) : null,
                loaded: 0,
                files: single ? 1 : 0,
                status: 'preparing',
                error: null,
                bytesPerSecond: 0,
                startedAt: now(),
                finishedAt: null,
            },
            generation: 0,
            cancelled: false,
            gate: null,
            resumeTo: 'preparing',
            sink: null,
            open: new Set(),
            urls: new Map(),
            listings: new Map(),
            completedBytes: 0,
            inFlight: new Map(),
        };
        downloads.set(id, d);
        order.push(id);
        emit();
        ticker ??= setInterval(tick, 750);
        /* Asks about these. Not of one that was cancelled while they were looked for. */
        function ask(files: DriveNode[]) {
            if (d.cancelled) throw new Error('Cancelled.');
            return confirm(files);
        }
        /* Whether it goes on with these: not when the answer was no, or it was cancelled meanwhile. */
        async function refused(answer: Promise<boolean>) {
            const yes = await answer;
            if (d.cancelled) throw new Error('Cancelled.');
            if (yes) return false;
            await cancel(id);
            remove(id);
            return true;
        }
        void (async () => {
            try {
                const current = asPicked ? undefined : options.current;
                /* A file as it is now, `first` the look already on its way: asked again through an outage. */
                const looked = (node: DriveNode, first: Promise<DriveNode>) => {
                    let next: Promise<DriveNode> | null = first;
                    return asking(
                        d,
                        () => isActive(d),
                        async () => {
                            const now = next ?? current!(node);
                            next = null;
                            return now;
                        },
                    );
                };
                if (single) {
                    const asked = current?.(single) ?? single;
                    const file = asked instanceof Promise ? await looked(single, asked) : asked;
                    if (!file.currentVersion) throw new Error('This file has no content yet.');
                    // Saved under the name it is asked about.
                    if (file !== single) set(d, { name: file.name, size: contentSize(file) ?? 0 });
                    const answer = ask([file]);
                    if (answer !== true && (await refused(Promise.resolve(answer)))) return;
                    const sink = await options.openSink({ name: file.name, size: d.item.size });
                    d.sink = sink;
                    set(d, { status: 'downloading' });
                    await pump(d, fileStream(d, file), sink);
                } else {
                    if (!options.zip) throw new Error('Folder downloads are not available here.');
                    const early = options.openSinkEarly?.()
                        ? await options.openSink({ name, size: null })
                        : null;
                    if (early) d.sink = early;
                    const picked = current
                        ? await Promise.all(
                              nodes.map((node) => looked(node, Promise.resolve(current(node)))),
                          )
                        : nodes;
                    const files = await plan(d, picked, '', []);
                    const answer = ask(files.map(({ node }) => node));
                    if (answer !== true && (await refused(Promise.resolve(answer)))) return;
                    await mintUrls(d, files);
                    const list = files.map((file) => ({ name: file.name, size: file.size }));
                    const total = list.reduce((sum, file) => sum + file.size, 0);
                    set(d, { files: list.length });
                    const zipped = options.zip(entries(d, files), list);
                    set(d, { size: zipped.size ?? total });
                    const sink = early ?? (await options.openSink({ name, size: zipped.size }));
                    d.sink = sink;
                    set(d, { status: 'downloading' });
                    await pump(d, zipped.stream, sink);
                }
                if (!d.cancelled)
                    set(d, {
                        status: 'done',
                        finishedAt: now(),
                        loaded: d.item.size ?? loadedOf(d),
                    });
            } catch (error) {
                for (const reader of d.open)
                    await rpc('driveDownloadClose', { reader }).catch(() => {});
                d.open.clear();
                if (d.cancelled) {
                    set(d, { status: 'cancelled', finishedAt: now() });
                    return;
                }
                set(d, {
                    status: 'failed',
                    finishedAt: now(),
                    error: isLockError(error)
                        ? 'The device was locked. Unlock it and download again.'
                        : error instanceof Error
                          ? error.message
                          : 'The download failed.',
                });
                // Its other folders may still wait for an answer.
                reach.prune();
            }
        })();
        return id;
    }

    async function cancel(id: string) {
        const d = downloads.get(id);
        if (!d || !isActive(d)) return;
        d.cancelled = true;
        d.generation++;
        d.gate?.release();
        d.gate = null;
        reach.prune();
        for (const reader of d.open) await rpc('driveDownloadClose', { reader }).catch(() => {});
        d.open.clear();
        await d.sink?.abort(new Error('Cancelled.')).catch(() => {});
        set(d, { status: 'cancelled', finishedAt: now() });
    }
    function remove(id: string) {
        const d = downloads.get(id);
        if (!d || isActive(d)) return;
        downloads.delete(id);
        order.splice(order.indexOf(id), 1);
        emit();
    }
    function clearFinished() {
        for (const id of order.slice()) {
            const status = downloads.get(id)!.item.status;
            if (status === 'done' || status === 'cancelled') remove(id);
        }
    }

    return {
        download,
        openReader,
        pause,
        resume,
        pauseAll,
        resumeAll,
        cancel,
        remove,
        clearFinished,
        deviceLocked,
        getState,
        subscribe,
    };
}

export type DownloadManager = ReturnType<typeof createDownloadManager>;
