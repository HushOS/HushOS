import { createHash } from 'node:crypto';
import { vi } from 'vitest';
import type { CryptoRequests, CryptoResults, UploadPartResult } from '@hushos/crypto';
import { ITEM_CHANGED, KEY_CHANGE_PENDING } from '@hushos/crypto/protocol';
import { DriveApiError, type CompletedNameInput, type DriveApi, type NodeView } from './api';
import type { DriveNode, Rpc } from './client';
import { scopedId } from '../../db/src/ids';
import { createMemoryJournal } from './journal';
import { createReach } from './reach';
import type { WriteGate } from './write-gate';
import {
    createTransferManager,
    type TransferManagerOptions,
    type UploadStash,
    type MemoryFile,
    StashGone,
} from './transfers';

/*
 * The upload engine's test bench (transfers.test.ts, save-runs.engine.test.ts): a fake
 * worker, a fake API and an in-memory journal around the real createTransferManager. No
 * bytes, no crypto: decisions.
 */

export const CHUNK = 8 * 1024 * 1024;
/* Ids in the form the envelope contexts take, for the one test that seals a record for real. */
export const WS_ID = '11111111-1111-4111-8111-111111111111';
export const NODE_ID = '22222222-2222-4222-8222-222222222222';

export function node(id: string, parentId: string | null = 'root'): DriveNode {
    return {
        id,
        workspaceId: 'ws',
        parentId,
        kind: 'folder',
        keyEpoch: 1,
        parentKeyEpoch: 1,
        keyEnvelope: 'k',
        prevKeyEnvelope: null,
        prevKeyEpoch: null,
        prevParentKeyEpoch: null,
        metadataVersion: 1,
        metadataEnvelope: 'm',
        currentVersion: null,
        trashedAt: null,
        changeSeq: 1,
        createdAt: '',
        updatedAt: '',
        metadata: { name: id, mime: null, size: null, modified: null },
        name: id,
        content: null,
        openError: null,
        envelopeSuite: 1,
        metadataSigner: null,
        metadataSignature: null,
        integrity: null,
    };
}

/* A File whose bytes never matter: the fake worker digests by name and chunk index. */
export function fakeFile(size: number, name = 'file.bin', lastModified = 1_000) {
    return { name, size, type: 'application/octet-stream', lastModified } as unknown as File;
}

export type SendHandler = (
    objectId: string,
    index: number,
    url: string,
) => Promise<UploadPartResult>;
export type Journal = ReturnType<typeof createMemoryJournal>;

/* The app's stash, in memory: bytes by name, plus what was removed and swept. */
export function fakeStash() {
    const files = new Map<string, File>();
    /* Stashes of real bytes, reopened as memory files (a fresh copy each time), not Files. */
    const bytes = new Map<string, Uint8Array>();
    const removed: string[] = [];
    const stash: UploadStash & {
        files: Map<string, File>;
        bytes: Map<string, Uint8Array>;
        removed: string[];
    } = {
        files,
        bytes,
        removed,
        async open(name, file) {
            const held = bytes.get(name);
            if (held) {
                const opened: MemoryFile = {
                    kind: 'memory',
                    name: file.name,
                    size: held.byteLength,
                    type: file.type,
                    lastModified: file.lastModified,
                    parts: [held.slice()],
                };
                return opened;
            }
            const stored = files.get(name);
            if (!stored) throw new StashGone('gone');
            return fakeFile(file.size, file.name, file.lastModified);
        },
        async remove(name) {
            files.delete(name);
            bytes.delete(name);
            removed.push(name);
        },
        async sweep(keep) {
            for (const name of [...files.keys(), ...bytes.keys()])
                if (!keep.has(name)) await this.remove(name);
        },
    };
    return stash;
}

export function harness(
    options: {
        send?: SendHandler;
        journal?: Journal;
        conflict?: boolean;
        /* The file left the folder it was saved into: completion answers conflicted naming no version. */
        moved?: boolean;
        /*
         * The replaced file's current version as the server holds it now: a begin naming
         * another is refused `stale`, and a completion that finds it moved since begin is
         * `conflicted`, naming it, as packages/db does.
         */
        serverVersion?: () => string | null;
        /*
         * The begin's `stale` names the version current there (`{ currentVersionId }`), as a server
         * with editing sessions does (docs/editing-design.md section 6). Off: as an older server,
         * which names nothing.
         */
        staleNamesCurrent?: boolean;
        stash?: ReturnType<typeof fakeStash>;
        /* The number before its first upload's, for a tab whose server has another's as well. */
        uploadsFrom?: number;
        /* How many bytes of copies the tab holds at once. */
        copyRoom?: number;
        /* The worker letting go of a source, held until it resolves (busy with what it was asked before). */
        releaseHold?: () => Promise<void>;
        random?: () => number;
        /* Whether HushOS answers when it is asked for after a try nobody answered (reach.ts): it does. */
        answers?: () => boolean | Promise<boolean>;
        /* What the fake worker hashes a chunk to; by name and index unless a test changes the bytes. */
        digest?: (file: File, index: number) => string;
        refuseWrite?: (target: DriveNode) => string | null;
        waitsForKeyChange?: (target: DriveNode) => boolean;
        openNodes?: TransferManagerOptions['openNodes'];
        inShare?: TransferManagerOptions['inShare'];
        readPhoto?: TransferManagerOptions['readPhoto'];
        thumbnail?: TransferManagerOptions['thumbnail'];
        sealPhotoRecord?: TransferManagerOptions['sealPhotoRecord'];
        takesOut?: TransferManagerOptions['takesOut'];
        owedPhotos?: TransferManagerOptions['owedPhotos'];
        /* The server leaves the record sent with a completion out, as for a name somebody else sealed. */
        leavesRecord?: boolean;
        /* The server refuses the record sent with a completion, by this code. */
        refuseRecord?: 'bad-signature';
        failureWords?: TransferManagerOptions['failureWords'];
        askReplace?: TransferManagerOptions['askReplace'];
        childrenNow?: TransferManagerOptions['childrenNow'];
        /* The key epoch the worker holds a node at, when a test says one: any other asked for is refused. */
        heldEpoch?: (nodeId: string) => number | undefined;
        keyChangePause?: TransferManagerOptions['keyChangePause'];
        keyChangeGiveUpMs?: number;
        onEvent?: TransferManagerOptions['onEvent'];
        /* The worker refuses a node under this parent epoch: a key change has not reached it. */
        keyChangePendingAt?: (parentKeyEpoch: number) => boolean;
        /* The worker dies mid-attach: the parts are moved, then the call fails with a lock. */
        attachLocks?: boolean;
        /* Before the parts are moved: what it throws is a call that never reached the worker. */
        attachUnsent?: () => Promise<void>;
        /* Held until it resolves: the attach, and the encrypt of a chunk index, still on their way. */
        attachHold?: () => Promise<void>;
        hashHold?: (index: number) => Promise<void> | undefined;
        encryptHold?: (index: number) => Promise<void> | undefined;
        /* The worker's cancel of an upload, held until it resolves (a worker that hangs). */
        cancelHold?: () => Promise<void>;
        /* The worker's forget of an upload, held until it resolves (queued behind a slow step). */
        forgetHold?: () => Promise<void>;
        /* A completion held until it resolves: the server finishing it while the device does something else. */
        completeHold?: () => Promise<void>;
        /* A rewrap held until it resolves (a cancel or a lock while it is on its way). */
        rewrapHold?: () => Promise<void>;
        /* A new upload's sealing held until it resolves (a worker busy with the uploads beside it). */
        prepareHold?: () => Promise<void>;
        /* What an upload into a workspace waits for (DriveClient.ready, through the app). */
        writable?: TransferManagerOptions['writable'];
        /* What this tab's own key change is waited out by (DriveClient.keysSettled). */
        keysSettled?: TransferManagerOptions['keysSettled'];
        /* The write gate every request goes through, as the app wires it. */
        gate?: WriteGate;
        /* New files are written in suite 4 (TransferManagerOptions.signsParts). */
        signsParts?: boolean;
        /* Before the server has read a request for addresses by hash, and once it did all of it. */
        partsAsked?: (parts: number[]) => unknown;
        partsTaken?: (parts: number[]) => unknown;
        /* The store checks parts by their MD5 as well, as the capabilities said (`md5`) or only the server by now. */
        md5?: boolean;
        needsMd5?: () => boolean;
        /* Before a cancel, a begin or a completion is read by the server; and once it did what was asked. */
        cancelAsked?: (id: string) => unknown;
        cancelTaken?: (id: string) => unknown;
        begunTaken?: (id: string) => unknown;
        completeAsked?: (id: string) => unknown;
        completeTaken?: (id: string) => unknown;
        stateAsked?: (id: string) => unknown;
        /* Before the worker signs for all its parts. */
        signing?: () => unknown;
        /* What the worker makes of a published row: it is as it was sent. */
        well?: () => boolean | null;
        lateCancels?: TransferManagerOptions['lateCancels'];
        onCancelledTooLate?: () => void;
        /* How many files go at once; two without it. */
        slots?: number;
        /* The account's session (a sign-out closes it). */
        session?: TransferManagerOptions['session'];
        /* How many part addresses a begin hands back (all by default), and a lookup of more held until it resolves. */
        firstUrls?: number;
        /* When the upload ends, as each answer with more part addresses says it. */
        endsAt?: () => string;
        urlsHold?: () => Promise<void>;
        /* A streamed source's trim, held until it resolves (a worker busy behind a send), or refused when it rejects. */
        trimAnswer?: (before: number) => Promise<void>;
        /* This tab's hold on an upload (the app's Web Lock), shared with the test's other tabs. */
        claim?: TransferManagerOptions['claim'];
    } = {},
) {
    const journal = options.journal ?? createMemoryJournal();
    const calls: string[] = [];
    /* The statement each signing call was asked for, in order. */
    const signed: { operation: string; signAs: string | undefined }[] = [];
    /* The key epoch every created node was given, and the parent epoch its key was wrapped under. */
    const givenEpochs: number[] = [];
    const wrappedUnder: number[] = [];
    /* The metadata every created node was sealed with, in order. */
    const createdMetadata: CryptoRequests['driveCreateNodes']['nodes'][number]['metadata'][] = [];
    let inFlight = 0;
    let peakInFlight = 0;
    /* Parts the worker holds sealed, by object and index: each up to 8 MiB until it is sent or let go of. */
    const unsent = new Set<string>();
    const flying = new Map<string, Set<(result: UploadPartResult) => void>>();
    const digestOf = options.digest ?? ((file: File, index: number) => `d-${file.name}-${index}`);
    /* Attached in-memory bytes, as the worker holds them, and what each read chunk held. */
    const sources = new Map<string, Uint8Array[]>();
    const readChunks = new Map<string, Uint8Array>();
    const released: string[] = [];
    const preparedThumbnails: (Uint8Array | null)[] = [];
    /* Streamed sources (attached with a size): their bytes held from `base`, and the most held at once. */
    const streams = new Map<string, { size: number; base: number; parts: Uint8Array[] }>();
    let peakStreamed = 0;
    const heldBy = (parts: Uint8Array[]) => parts.reduce((held, part) => held + part.byteLength, 0);
    const streamedHeld = () => {
        let held = 0;
        for (const stream of streams.values()) held += heldBy(stream.parts);
        return held;
    };
    const readSource = (sourceId: string, index: number) => {
        const stream = streams.get(sourceId);
        if (stream) {
            const start = index * CHUNK;
            const end = Math.min(stream.size, start + CHUNK);
            if (start < stream.base)
                throw new Error('This upload’s bytes are no longer on this device.');
            if (end - stream.base > heldBy(stream.parts))
                throw new Error('This upload’s bytes haven’t arrived yet.');
            // Copied out of the parts that cover [start, end), as the worker does.
            const chunk = new Uint8Array(end - start);
            let offset = stream.base;
            for (const part of stream.parts) {
                const from = Math.max(start, offset);
                const to = Math.min(end, offset + part.byteLength);
                if (from < to) chunk.set(part.subarray(from - offset, to - offset), from - start);
                offset += part.byteLength;
            }
            return chunk;
        }
        const parts = sources.get(sourceId);
        if (!parts) throw new Error('This upload’s bytes are no longer on this device.');
        const joined = new Uint8Array(parts.reduce((total, part) => total + part.byteLength, 0));
        let at = 0;
        for (const part of parts) {
            joined.set(part, at);
            at += part.byteLength;
        }
        return joined.slice(index * CHUNK, (index + 1) * CHUNK);
    };
    const digestOfInput = (file: CryptoRequests['driveUploadEncrypt']['file'], index: number) => {
        if (file instanceof Blob || !('source' in file)) return digestOf(file as File, index);
        const chunk = readSource(file.source, index);
        readChunks.set(`${file.source}:${index}`, chunk);
        // Enough of the bytes to tell chunks apart, cheaply; the test compares them in full.
        const at = (i: number) => chunk[Math.min(i, chunk.length - 1)] ?? 0;
        return `d-mem-${index}-${chunk.length}-${at(0)}-${at(4096)}-${at(chunk.length - 1)}`;
    };
    /* What driveUploadHash read of each object, a chunk at a time. */
    const hashed = new Map<string, string[]>();
    /* In suite 4: how many parts an object has, and those the worker has the hash of. */
    const sealed = new Map<string, { suite: number; count: number; parts: Set<number> }>();
    const hashIn = (objectId: string, digest: string) =>
        sealed.get(objectId)?.suite === 4
            ? createHash('sha256').update(digest).digest('base64url')
            : digest;
    /* What driveUploadEncrypt read of each object prepared with `hash`, by chunk. */
    const sent = new Map<string, { chunks: number; digests: Map<number, string> }>();
    /* As the worker does: a version is sealed only under the epoch asked for. */
    const refuseOtherEpoch = ({ nodeId, keyEpoch }: { nodeId: string; keyEpoch: number }) => {
        const held = options.heldEpoch?.(nodeId);
        if (held !== undefined && held !== keyEpoch) throw new Error(ITEM_CHANGED);
    };
    const rpc: Rpc = async <K extends keyof CryptoRequests>(
        operation: K,
        input: CryptoRequests[K],
        rpcOptions?: { transfer?: Transferable[] },
    ): Promise<CryptoResults[K]> => {
        calls.push(operation);
        switch (operation) {
            case 'driveSourceAttach': {
                const { sourceId, parts, size } = input as CryptoRequests['driveSourceAttach'];
                await options.attachUnsent?.();
                // As postMessage does: what is listed for transfer moves, and is detached here.
                const moved = structuredClone(parts, { transfer: rpcOptions?.transfer ?? [] });
                if (options.attachLocks)
                    throw new Error('Your account was locked. Please try again.');
                sources.set(sourceId, moved);
                if (size !== undefined) streams.set(sourceId, { size, base: 0, parts: moved });
                await options.attachHold?.();
                return {
                    size: moved.reduce((total, part) => total + part.byteLength, 0),
                } as CryptoResults[K];
            }
            case 'driveSourceAppend': {
                const { sourceId, bytes } = input as CryptoRequests['driveSourceAppend'];
                const moved = structuredClone(bytes, { transfer: rpcOptions?.transfer ?? [] });
                const stream = streams.get(sourceId);
                if (!stream) throw new Error('This upload’s bytes are no longer on this device.');
                const end = stream.base + heldBy(stream.parts);
                if (end + moved.byteLength > stream.size)
                    throw new Error('More bytes came than this upload was begun for.');
                stream.parts.push(moved);
                peakStreamed = Math.max(peakStreamed, streamedHeld());
                return { base: stream.base, end: end + moved.byteLength } as CryptoResults[K];
            }
            case 'driveSourceTrim': {
                const { sourceId, before } = input as CryptoRequests['driveSourceTrim'];
                await options.trimAnswer?.(before);
                const stream = streams.get(sourceId);
                if (!stream) throw new Error('This upload’s bytes are no longer on this device.');
                while (stream.parts.length && stream.base + stream.parts[0]!.byteLength <= before)
                    stream.base += stream.parts.shift()!.byteLength;
                const end = stream.base + heldBy(stream.parts);
                return { base: stream.base, end } as CryptoResults[K];
            }
            case 'driveSourceRelease': {
                const { sourceId } = input as CryptoRequests['driveSourceRelease'];
                await options.releaseHold?.();
                released.push(sourceId);
                streams.delete(sourceId);
                return { released: sources.delete(sourceId) } as CryptoResults[K];
            }
            case 'driveCreateNodes':
                for (const n of (input as CryptoRequests['driveCreateNodes']).nodes)
                    if (options.keyChangePendingAt?.(n.parentKeyEpoch))
                        throw new Error(KEY_CHANGE_PENDING);
                for (const n of (input as CryptoRequests['driveCreateNodes']).nodes) {
                    givenEpochs.push(n.keyEpoch);
                    wrappedUnder.push(n.parentKeyEpoch);
                    createdMetadata.push(n.metadata);
                    signed.push({ operation, signAs: n.signAs });
                }
                return {
                    // A node key's envelope names the parent epoch it was wrapped under.
                    nodes: (input as CryptoRequests['driveCreateNodes']).nodes.map((n) => ({
                        id: n.id,
                        keyEnvelope: `ke-under-${n.parentKeyEpoch}`,
                        metadataEnvelope: 'me',
                    })),
                } as CryptoResults[K];
            case 'driveUploadHash': {
                const { objectId, file, index, size } = input as CryptoRequests['driveUploadHash'];
                const read = index === 0 ? [] : hashed.get(objectId)!;
                hashed.set(objectId, read);
                read.push(digestOfInput(file, index));
                await options.hashHold?.(index);
                return {
                    hashed: read.length === Math.max(1, Math.ceil(size / CHUNK)),
                } as CryptoResults[K];
            }
            case 'driveUploadPhoto': {
                const { objectId, key, details } = input as CryptoRequests['driveUploadPhoto'];
                // In the clear, for a test to read: what would be sealed, and for which object.
                const asSent = sent.get(objectId);
                const whole =
                    asSent && asSent.digests.size === asSent.chunks
                        ? [...asSent.digests].sort((a, b) => a[0] - b[0]).map((each) => each[1])
                        : undefined;
                const hash = (key === 'new' ? hashed.get(objectId) : whole)?.join() ?? null;
                const photo = JSON.stringify({ objectId, key, details, hash });
                return { photo, hashed: hash !== null } as CryptoResults[K];
            }
            case 'driveSealMetadata': {
                const { metadata, metadataVersion, keyEpoch, nodeId } =
                    input as CryptoRequests['driveSealMetadata'];
                // In the clear, as the photo value above.
                const metadataEnvelope = JSON.stringify({
                    metadata,
                    metadataVersion,
                    keyEpoch,
                    nodeId,
                });
                return { metadataEnvelope, metadataSignature: 'ms' } as CryptoResults[K];
            }
            case 'driveUploadPrepare':
            case 'driveUploadReopen': {
                const { plaintextSize } = input as CryptoRequests['driveUploadPrepare'];
                if (operation === 'driveUploadPrepare') await options.prepareHold?.();
                if (operation === 'driveUploadPrepare')
                    refuseOtherEpoch(input as CryptoRequests['driveUploadPrepare']);
                if (operation === 'driveUploadPrepare')
                    preparedThumbnails.push(
                        (input as CryptoRequests['driveUploadPrepare']).thumbnail ?? null,
                    );
                if (operation === 'driveUploadPrepare')
                    signed.push({
                        operation,
                        signAs: (input as CryptoRequests['driveUploadPrepare']).signAs,
                    });
                const chunks = Math.max(1, Math.ceil(plaintextSize / CHUNK));
                const { contentSuite = 3 } = input as CryptoRequests['driveUploadPrepare'];
                const { hashes = [] } = input as CryptoRequests['driveUploadReopen'];
                sealed.set((input as CryptoRequests['driveUploadPrepare']).objectId, {
                    suite: contentSuite,
                    count: chunks,
                    parts: new Set(hashes.flatMap((hash, index) => (hash === null ? [] : [index]))),
                });
                const { objectId, hash } = input as CryptoRequests['driveUploadPrepare'];
                // A reopened upload never read what went before.
                sent.delete(objectId);
                if (operation === 'driveUploadPrepare' && hash)
                    sent.set(objectId, { chunks, digests: new Map() });
                // Every prepare mints a fresh content key, so its envelope is never the same twice.
                return {
                    contentSuite,
                    versionSignature: contentSuite === 4 ? null : 'vs',
                    contentNonce: 'n',
                    contentKeyEnvelope: `c-${calls.filter((call) => call === operation).length}`,
                    keyId: `key-of-${(input as CryptoRequests['driveUploadPrepare']).nodeId}`,
                    chunkCount: chunks,
                    ciphertextSize: plaintextSize + 16 * chunks,
                    thumbnail: null,
                    checks:
                        hashed.get((input as CryptoRequests['driveUploadPrepare']).objectId) ??
                        null,
                } as CryptoResults[K];
            }
            case 'driveUploadDigest': {
                const { objectId, file, index } = input as CryptoRequests['driveUploadDigest'];
                return { digest: hashIn(objectId, digestOfInput(file, index)) } as CryptoResults[K];
            }
            case 'driveUploadEncrypt': {
                const { objectId, file, index, md5 } =
                    input as CryptoRequests['driveUploadEncrypt'];
                await options.encryptHold?.(index);
                const digest = digestOfInput(file, index);
                sent.get(objectId)?.digests.set(index, digest);
                sealed.get(objectId)?.parts.add(index);
                unsent.add(`${objectId}:${index}`);
                return {
                    digest: hashIn(objectId, digest),
                    ...(md5 && { md5: 'md5' }),
                    // Of the same bytes, by the same name: enough for the engine to tell them apart.
                    check: digest,
                    bytes: CHUNK + 16,
                } as CryptoResults[K];
            }
            case 'driveUploadSign': {
                await options.signing?.();
                const of = sealed.get((input as CryptoRequests['driveUploadSign']).objectId)!;
                if (of.parts.size !== of.count) throw new Error('This upload isn’t finished.');
                return { versionSignature: 'signed' } as CryptoResults[K];
            }
            case 'driveUploadLanded':
                return { well: options.well ? options.well() : true } as CryptoResults[K];
            case 'driveUploadSend': {
                const { objectId, index, url } = input as CryptoRequests['driveUploadSend'];
                unsent.delete(`${objectId}:${index}`);
                inFlight++;
                peakInFlight = Math.max(peakInFlight, inFlight);
                try {
                    if (options.send)
                        return (await options.send(objectId, index, url)) as CryptoResults[K];
                    return (await new Promise<UploadPartResult>((resolve) => {
                        const set = flying.get(objectId) ?? new Set();
                        flying.set(objectId, set);
                        const finish = (result: UploadPartResult) => {
                            set.delete(finish);
                            resolve(result);
                        };
                        set.add(finish);
                        setTimeout(
                            () => finish({ ok: true, etag: `etag-${index}`, bytes: CHUNK + 16 }),
                            100,
                        );
                    })) as CryptoResults[K];
                } finally {
                    inFlight--;
                }
            }
            case 'driveUploadCancel': {
                await options.cancelHold?.();
                const { objectId, index } = input as CryptoRequests['driveUploadCancel'];
                if (index !== undefined) {
                    unsent.delete(`${objectId}:${index}`);
                    return { cancelled: 0 } as CryptoResults[K];
                }
                const set = flying.get(objectId);
                const count = set?.size ?? 0;
                for (const finish of Array.from(set ?? []))
                    finish({
                        ok: false,
                        status: 0,
                        retryable: true,
                        message: 'Paused.',
                        cancelled: true,
                    });
                return { cancelled: count } as CryptoResults[K];
            }
            case 'driveUploadForget': {
                await options.forgetHold?.();
                const { objectId, sealedOnly } = input as CryptoRequests['driveUploadForget'];
                if (!sealedOnly) hashed.delete(objectId);
                return { forgotten: true } as CryptoResults[K];
            }
            case 'driveUploadRewrap': {
                const { nodeId, signAs } = input as CryptoRequests['driveUploadRewrap'];
                refuseOtherEpoch(input as CryptoRequests['driveUploadRewrap']);
                signed.push({ operation, signAs });
                await options.rewrapHold?.();
                return {
                    contentKeyEnvelope: `rewrapped-under-${nodeId}`,
                    keyId: `key-of-${nodeId}`,
                } as CryptoResults[K];
            }
            default:
                throw new Error(`unexpected ${operation}`);
        }
    };
    const server = {
        uploads: new Map<
            string,
            {
                parts: Map<number, string>;
                status: string;
                expiresAt: string;
                expectedVersionId?: string | null;
                /* In suite 4. */
                count?: number;
                hashes?: Map<number, string>;
                signed?: boolean;
                version?: { id: string; objectId: string; contentNonce: string };
            }
        >(),
        aborted: [] as string[],
        completed: [] as { id: string; parts: number[] }[],
        /* The record each completion that landed brought, null where it brought none. */
        records: [] as (CompletedNameInput | null)[],
        attached: [] as { id: string; input: unknown }[],
        /* How many epochs each allocation asked for. */
        epochs: [] as number[],
        /* Every begin as sent, ids and seeds included. */
        begins: [] as Parameters<DriveApi['beginUpload']>[1][],
        /* Every request for addresses by hash, and whether it brought the signature. */
        partsAsked: [] as { parts: number[]; signed: boolean }[],
    };
    let nextUpload = options.uploadsFrom ?? 0;
    let nextEpoch = 5;
    const api = {
        allocateEpochs: async (_ws: string, count: number) => {
            server.epochs.push(count);
            const from = nextEpoch;
            nextEpoch += count;
            return { from, to: from + count - 1 };
        },
        beginUpload: async (_ws: string, input: Parameters<DriveApi['beginUpload']>[1]) => {
            server.begins.push(input);
            if (options.needsMd5?.() && input.parts?.some(({ md5 }) => !md5))
                throw new DriveApiError('No.', 'needs-md5', 409);
            const expected = input.node.existing ? input.node.expectedVersionId : undefined;
            if (
                options.serverVersion &&
                expected !== undefined &&
                expected !== options.serverVersion()
            )
                throw new DriveApiError(
                    'This item changed since you last saw it.',
                    'stale',
                    409,
                    options.staleNamesCurrent
                        ? { currentVersionId: options.serverVersion() }
                        : undefined,
                );
            const id = `up-${++nextUpload}`;
            const expiresAt = new Date(Date.now() + 3600_000).toISOString();
            server.uploads.set(id, {
                parts: new Map(),
                status: 'open',
                expiresAt,
                expectedVersionId: expected,
                ...(input.contentSuite === 4 && {
                    count: input.chunkCount,
                    hashes: new Map((input.parts ?? []).map((p) => [p.partNumber, p.sha256])),
                    signed: input.versionSignature !== undefined,
                    version: {
                        id: input.versionId,
                        objectId: input.objectId,
                        contentNonce: input.contentNonce,
                    },
                }),
            });
            await options.begunTaken?.(id);
            return {
                upload: {
                    id,
                    nodeId: 'n',
                    versionId: 'v',
                    objectId: 'o',
                    status: 'open' as const,
                    chunkCount: input.chunkCount,
                    ciphertextSize: '0',
                    expiresAt,
                },
                parts: Array.from(
                    {
                        length:
                            input.contentSuite === 4
                                ? (input.parts?.length ?? 0)
                                : Math.min(input.chunkCount, options.firstUrls ?? Infinity),
                    },
                    (_, i) => ({
                        partNumber: i + 1,
                        length: CHUNK + 16,
                        url: `https://store/${id}/${i + 1}`,
                    }),
                ),
                urlExpiresAt: expiresAt,
            };
        },
        uploadPartUrls: async (_ws: string, id: string, from: number, count = 64) => {
            await options.urlsHold?.();
            return {
                parts: Array.from({ length: count }, (_, i) => ({
                    partNumber: from + i,
                    length: CHUNK + 16,
                    url: `https://store/${id}/${from + i}?again`,
                })),
                urlExpiresAt: new Date(Date.now() + 3600_000).toISOString(),
                ...(options.endsAt && { uploadExpiresAt: options.endsAt() }),
            };
        },
        /* As packages/db takes them (addParts): a hash stays what it is, and the last one brings the signature. */
        uploadParts: async (
            _ws: string,
            id: string,
            { parts, versionSignature }: Parameters<DriveApi['uploadParts']>[2],
        ) => {
            const numbers = parts.map((part) => part.partNumber);
            server.partsAsked.push({ parts: numbers, signed: versionSignature !== undefined });
            await options.partsAsked?.(numbers);
            const upload = server.uploads.get(id)!;
            const refused = (code: DriveApiError['code'], data?: unknown) => {
                throw new DriveApiError('No.', code, 409, data);
            };
            if (upload.status !== 'open') refused('conflict', { status: upload.status });
            if (new Date(upload.expiresAt).getTime() <= Date.now()) refused('expired');
            if (options.needsMd5?.() && parts.some(({ md5 }) => !md5)) refused('needs-md5');
            const all = new Map(upload.hashes);
            for (const { partNumber, sha256 } of parts) {
                if ((all.get(partNumber) ?? sha256) !== sha256) refused('hash-changed');
                all.set(partNumber, sha256);
            }
            if (!upload.signed && all.size === upload.count && !versionSignature)
                refused('signature-due');
            if (versionSignature && all.size !== upload.count) refused('parts-due');
            upload.hashes = all;
            upload.signed = all.size === upload.count;
            if (options.endsAt) upload.expiresAt = options.endsAt();
            await options.partsTaken?.(numbers);
            return {
                parts: numbers.map((partNumber) => ({
                    partNumber,
                    length: CHUNK + 16,
                    url: `https://store/${id}/${partNumber}?${all.get(partNumber)}`,
                    headers: [],
                })),
                urlExpiresAt: new Date(Date.now() + 3600_000).toISOString(),
                signed: upload.signed,
                ...(options.endsAt && { uploadExpiresAt: options.endsAt() }),
            };
        },
        uploadState: async (_ws: string, id: string) => {
            await options.stateAsked?.(id);
            const upload = server.uploads.get(id);
            if (!upload) throw new DriveApiError('This upload no longer exists.', 'not-found', 404);
            return {
                upload: { id, status: upload.status, expiresAt: upload.expiresAt } as never,
                parts: [...upload.parts].map(([partNumber, etag]) => ({
                    partNumber,
                    etag,
                    size: CHUNK + 16,
                })),
                ...(upload.hashes && {
                    contentSuite: 4,
                    signed: upload.signed ?? false,
                    hashes: Array.from(upload.hashes, ([from, hashes]) => ({ from, hashes })),
                }),
            };
        },
        completeUpload: async (
            _ws: string,
            id: string,
            sent: { partNumber: number }[] | undefined,
            record?: CompletedNameInput,
        ) => {
            await options.completeHold?.();
            await options.completeAsked?.(id);
            const hashed = server.uploads.get(id)?.hashes;
            if (!sent !== (hashed !== undefined))
                throw new Error('Its parts are named in suite 3.');
            const parts = sent ?? Array.from(hashed!.keys(), (partNumber) => ({ partNumber }));
            const expected = server.uploads.get(id)?.expectedVersionId;
            if (
                options.serverVersion &&
                expected !== undefined &&
                expected !== options.serverVersion()
            ) {
                server.uploads.get(id)!.status = 'conflicted';
                throw new DriveApiError(
                    'This file changed while it was uploading.',
                    'conflict',
                    409,
                    { conflicted: true, currentVersionId: options.serverVersion() },
                );
            }
            if (options.moved) {
                server.uploads.get(id)!.status = 'conflicted';
                throw new DriveApiError(
                    'This file changed while it was uploading.',
                    'conflict',
                    409,
                    {
                        conflicted: true,
                        currentVersionId: null,
                    },
                );
            }
            if (options.conflict) {
                server.uploads.get(id)!.status = 'conflicted';
                throw new DriveApiError(
                    'This file changed while it was uploading.',
                    'conflict',
                    409,
                    {
                        conflicted: true,
                        currentVersionId: 'v-winner',
                    },
                );
            }
            if (record && options.refuseRecord)
                throw new DriveApiError('Not signed by your keys.', options.refuseRecord, 400);
            server.records.push(record ?? null);
            server.completed.push({ id, parts: parts.map((p) => p.partNumber) });
            server.uploads.get(id)!.status = 'completed';
            await options.completeTaken?.(id);
            const { version } = server.uploads.get(id)!;
            return {
                status: 'completed' as const,
                node: {
                    id: 'n',
                    parentId: 'root',
                    ...(version && { currentVersion: version }),
                    ...(record &&
                        !options.leavesRecord && { metadataEnvelope: record.metadataEnvelope }),
                } as NodeView,
            };
        },
        attachUpload: async (
            _ws: string,
            id: string,
            input: { mode: string; node?: { id: string } },
        ) => {
            const upload = server.uploads.get(id);
            if (!upload || upload.status !== 'conflicted') throw new Error('not conflicted');
            server.attached.push({ id, input });
            upload.status = 'completed';
            return {
                status: 'completed' as const,
                node: { id: input.node?.id ?? 'n', parentId: 'root' } as NodeView,
            };
        },
        abortUpload: async (_ws: string, id: string) => {
            server.aborted.push(id);
            await options.cancelAsked?.(id);
            const upload = server.uploads.get(id);
            if (upload?.status === 'completed' || upload?.status === 'completing')
                throw new DriveApiError('This upload already finished.', 'conflict', 409, {
                    upload: upload.status,
                });
            if (upload) upload.status = 'aborted';
            await options.cancelTaken?.(id);
            return { aborted: true };
        },
    } as unknown as DriveApi;
    const published: string[] = [];
    const questions: number[] = [];
    const reach = createReach({
        ask: async () => {
            questions.push(Date.now());
            return options.answers?.() ?? true;
        },
        random: options.random,
    });
    const manager = createTransferManager({
        rpc,
        api: options.gate ? options.gate.wrap(api) : api,
        journal,
        stash: options.stash,
        copyRoom: options.copyRoom,
        random: options.random,
        reach,
        openNodes: options.openNodes ?? (async () => ({ parent: node('root', null) })),
        inShare: options.inShare,
        readPhoto: options.readPhoto,
        thumbnail: options.thumbnail,
        sealPhotoRecord: options.sealPhotoRecord,
        takesOut: options.takesOut,
        owedPhotos: options.owedPhotos,
        failureWords: options.failureWords,
        askReplace: options.askReplace,
        childrenNow: options.childrenNow,
        refuseWrite: options.refuseWrite,
        waitsForKeyChange: options.waitsForKeyChange,
        keyChangeRecheckMs: 1_000,
        keyChangePause: options.keyChangePause,
        keyChangeGiveUpMs: options.keyChangeGiveUpMs,
        onEvent: options.onEvent,
        claim: options.claim,
        session: options.session,
        writable: options.writable,
        keysSettled: options.keysSettled,
        ...(options.signsParts && { signsParts: async () => ({ md5: options.md5 === true }) }),
        lateCancels: options.lateCancels,
        onCancelledTooLate: options.onCancelledTooLate,
        dispatch: options.gate?.dispatch,
        onPublished: (n) => published.push(n.id),
        // Ids as the server derives them, minted without Web Crypto's real-time digest,
        // which fake timers would never let resolve.
        newId: async (kind, workspaceId) => {
            const seed = Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString(
                'base64url',
            );
            return { id: scopedId(kind, workspaceId, seed)!, seed };
        },
        maxPartsInFlight: 3,
        maxActiveFiles: options.slots ?? 2,
        maxAttempts: 3,
    });
    // The fake store learns of a landed part the same way the journal does: from its etag.
    const original = journal.update.bind(journal);
    journal.update = async (id, patch) => {
        const written = await original(id, patch);
        const entry = journal.entries.get(id);
        const upload = entry && server.uploads.get(entry.uploadId);
        for (const [part, journaled] of Object.entries((upload && entry?.parts) ?? {}))
            if (journaled.etag) upload!.parts.set(Number(part), journaled.etag);
        return written;
    };
    return {
        manager,
        reach,
        /* When HushOS was asked for. */
        questions,
        api: api as Pick<
            DriveApi,
            | 'allocateEpochs'
            | 'beginUpload'
            | 'uploadPartUrls'
            | 'uploadParts'
            | 'uploadState'
            | 'completeUpload'
            | 'attachUpload'
        >,
        calls,
        signed,
        givenEpochs,
        wrappedUnder,
        createdMetadata,
        server,
        journal,
        published,
        peak: () => peakInFlight,
        sources,
        streams,
        /* The most bytes streamed sources held in the worker at once. */
        peakStreamed: () => peakStreamed,
        readChunks,
        unsent,
        released,
        preparedThumbnails,
        /* An explicit lock ends the worker: everything it held goes, unseen by the engine. */
        lockWorker: () => {
            sources.clear();
            streams.clear();
        },
        state: () => manager.getState(),
        item: (id: string) => manager.getState().uploads.find((u) => u.id === id)!,
    };
}

export async function settle(ms: number) {
    await vi.advanceTimersByTimeAsync(ms);
}

/*
 * The device's Web Locks as the app takes them (transfers.ts claimUpload): one tab holds an
 * upload at a time, until it lets go or closes, and then the first tab waiting for it has it.
 * As the browser's, a wait aborted once it was granted stays granted until it is let go.
 */
export function deviceLocks() {
    type Holder = { tab: symbol; grant: () => void };
    const holders = new Map<string, Holder>();
    const queues = new Map<string, Holder[]>();
    const free = (id: string, holder: Holder) => {
        if (holders.get(id) !== holder) return;
        holders.delete(id);
        const next = queues.get(id)?.shift();
        if (!next) return;
        holders.set(id, next);
        next.grant();
    };
    const tab = () => {
        const tab = Symbol('tab');
        return {
            claim: (id: string, wait?: AbortSignal) => {
                let answer!: (held: boolean) => void;
                const held = new Promise<boolean>((resolve) => (answer = resolve));
                const holder = { tab, grant: () => answer(true) };
                if (!holders.has(id)) {
                    holders.set(id, holder);
                    answer(true);
                } else if (!wait) answer(false);
                else {
                    const queue = queues.get(id) ?? [];
                    queues.set(id, queue);
                    queue.push(holder);
                    wait.addEventListener('abort', () => {
                        if (!queue.includes(holder)) return;
                        queue.splice(queue.indexOf(holder), 1);
                        answer(false);
                    });
                }
                return { held, release: () => free(id, holder) };
            },
            close: () => {
                for (const [id, queue] of queues)
                    queues.set(
                        id,
                        queue.filter((waiting) => waiting.tab !== tab),
                    );
                for (const [id, holder] of holders) if (holder.tab === tab) free(id, holder);
            },
        };
    };
    return Object.assign(tab, { holders });
}
