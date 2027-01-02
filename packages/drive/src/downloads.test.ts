import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { createReach } from './reach';
import type { CryptoRequests, CryptoResults, DownloadChunkResult } from '@hushos/crypto';
import { chunkCount, chunkRange, contentLength } from '@hushos/crypto/drive';
import { KEY_UNOPENED } from '@hushos/crypto/protocol';
import { DriveApiError, type DriveApi } from './api';
import type { DriveNode, FolderListing, Rpc } from './client';
import {
    createDownloadManager,
    fetchCiphertextRange,
    type DownloadSink,
    type ZipEntry,
} from './downloads';

/*
 * The download engine against a fake worker, a fake API and a recording sink:
 * chunks reach the sink in index order however the network reorders them, no
 * more than the look-ahead is in flight, an expired URL is replaced and a
 * retryable failure backs off, a permanent one fails the download and aborts the
 * sink, cancel stops writes and closes the worker's key, and a folder becomes
 * zip entries with the right relative paths and sizes. Bytes stand in for
 * plaintext: chunk i of object o is the byte pattern `o:i`.
 */

const CHUNK = 8 * 1024 * 1024;

function file(
    id: string,
    plaintextSize: number,
    parentId: string | null = 'root',
    name = id,
): DriveNode {
    return {
        id,
        workspaceId: 'ws',
        parentId,
        kind: 'file',
        keyEpoch: 1,
        parentKeyEpoch: 1,
        keyEnvelope: 'k',
        prevKeyEnvelope: null,
        prevKeyEpoch: null,
        prevParentKeyEpoch: null,
        metadataVersion: 1,
        metadataEnvelope: 'm',
        currentVersion: {
            id: `v-${id}`,
            objectId: `o-${id}`,
            contentKeyEnvelope: 'c',
            status: 'ready',
            objectStatus: 'ready',
            contentSuite: 1,
            chunkSize: CHUNK,
            chunkCount: Math.max(1, Math.ceil(plaintextSize / CHUNK)),
            contentNonce: 'n',
            plaintextSize: String(plaintextSize),
            ciphertextSize: String(plaintextSize + 16),
            readyAt: '',
            signer: null,
            signature: null,
        },
        trashedAt: null,
        changeSeq: 1,
        createdAt: '',
        updatedAt: '',
        metadata: { name, mime: null, size: plaintextSize, modified: null },
        name,
        content: { plaintextSize, thumbnailBytes: 0 },
        openError: null,
        envelopeSuite: 1,
        metadataSigner: null,
        metadataSignature: null,
        integrity: null,
    };
}
/* A suite 3 file with a thumbnail trailer: its object is padded to a Padmé bucket. */
function paddedFile(id: string, plaintextSize: number, thumbnailBytes: number): DriveNode {
    const base = file(id, plaintextSize);
    return {
        ...base,
        currentVersion: { ...base.currentVersion!, contentSuite: 3, plaintextSize: null },
        content: { plaintextSize, thumbnailBytes },
    };
}
function folder(id: string, parentId: string | null = 'root'): DriveNode {
    return { ...file(id, 0, parentId), kind: 'folder', currentVersion: null };
}

function chunkBytes(objectId: string, index: number, size: number) {
    const bytes = new Uint8Array(size);
    const tag = new TextEncoder().encode(`${objectId}:${index};`);
    for (let offset = 0; offset < size; offset += tag.length)
        bytes.set(tag.subarray(0, Math.min(tag.length, size - offset)), offset);
    return bytes;
}
/* Byte equality without handing vitest tens of millions of elements to diff. */
function sameBytes(a: Uint8Array, b: Uint8Array) {
    return a.byteLength === b.byteLength && Buffer.from(a).equals(Buffer.from(b));
}

type ChunkDecision = (
    objectId: string,
    index: number,
    attempt: number,
) => Promise<DownloadChunkResult | null> | DownloadChunkResult | null;

function harness(options: {
    decide?: ChunkDecision;
    folders?: Record<string, DriveNode[]>;
    zip?: boolean;
    lookahead?: number;
    /* HushOS out of reach: nothing it is asked gets an answer (reach.ts). */
    out?: () => boolean;
    /* What a suite 3 version's envelope would say, by object id. */
    sealed?: Record<string, { plaintextSize: number; thumbnailBytes: number }>;
    /* The files picked as they are now, as an app that knows a row to be behind answers. */
    current?: (node: DriveNode) => DriveNode | Promise<DriveNode>;
    /* Opening a file's folder, which a test can hold. */
    ensureOpen?: () => Promise<void>;
    /* The version a row names as the server has it now (row-now.ts), and the folders listed for it. */
    versionNow?: (
        node: DriveNode,
        listings?: Map<string, Promise<FolderListing>>,
    ) => Promise<DriveNode | undefined>;
    /* How the store answers a ciphertext-only fetch (a tool's padding), by version and chunk; null for the default. */
    raw?: (version: string, index: number) => Promise<{ status: number; length: number }> | null;
}) {
    const calls: string[] = [];
    /* Ciphertext-only fetches, as `version:index`: never opened, never through the worker. */
    const raw: string[] = [];
    const attempts = new Map<string, number>();
    const pendingChunks = new Map<string, () => void>();
    const closed: string[] = [];
    /* The worker's open keys, by reader, as it holds them: the object each reader opened. */
    const readers = new Map<string, string>();
    let inFlight = 0;
    let peakInFlight = 0;
    let urlsIssued = 0;
    const sizes = new Map<string, number>();

    const rpc: Rpc = async <K extends keyof CryptoRequests>(
        operation: K,
        input: CryptoRequests[K],
    ): Promise<CryptoResults[K]> => {
        calls.push(operation);
        switch (operation) {
            case 'driveDownloadOpen': {
                const { reader, version } = input as CryptoRequests['driveDownloadOpen'];
                // A row from before a key change, read with the key from after it.
                if (version.contentKeyEnvelope === 'before') throw new Error(KEY_UNOPENED);
                readers.set(reader, version.objectId);
                // Suite 1 keeps the size on the row; suite 3 seals it, and the test passes it in.
                const sealed = options.sealed?.[version.objectId];
                const plaintextSize = sealed?.plaintextSize ?? Number(version.plaintextSize);
                const thumbnailBytes = sealed?.thumbnailBytes ?? 0;
                sizes.set(version.objectId, plaintextSize);
                return {
                    chunkCount: chunkCount(
                        contentLength(version.contentSuite, plaintextSize, thumbnailBytes),
                    ),
                    plaintextSize,
                    thumbnailBytes,
                } as CryptoResults[K];
            }
            case 'driveDownloadChunk': {
                const { reader, index, ...address } = input as CryptoRequests['driveDownloadChunk'];
                expect('url' in address && address.url).toMatch(/^https:\/\/store\//);
                const objectId = readers.get(reader);
                if (!objectId) throw new Error('This download is no longer open. Start it again.');
                const key = `${objectId}:${index}`;
                const attempt = (attempts.get(key) ?? 0) + 1;
                attempts.set(key, attempt);
                inFlight++;
                peakInFlight = Math.max(peakInFlight, inFlight);
                try {
                    const decided = await options.decide?.(objectId, index, attempt);
                    if (decided) return decided as CryptoResults[K];
                    // Default: the chunk lands after a short delay, releasable early by a test.
                    await new Promise<void>((resolve) => {
                        pendingChunks.set(key, resolve);
                        setTimeout(resolve, 50);
                    });
                    pendingChunks.delete(key);
                    const total = sizes.get(objectId)!;
                    // The worker trims each chunk to the file: past its end, padding gives nothing.
                    const size = Math.max(0, Math.min(CHUNK, total - index * CHUNK));
                    return {
                        ok: true,
                        index,
                        plaintext: chunkBytes(objectId, index, size),
                    } as CryptoResults[K];
                } finally {
                    inFlight--;
                }
            }
            case 'driveDownloadClose': {
                const { reader } = input as CryptoRequests['driveDownloadClose'];
                const objectId = readers.get(reader);
                if (objectId) closed.push(objectId);
                readers.delete(reader);
                return { closed: objectId !== undefined } as CryptoResults[K];
            }
            default:
                throw new Error(`unexpected ${operation}`);
        }
    };
    const api = {
        downloadUrl: async (_ws: string, versionId: string) => {
            answered();
            urlsIssued++;
            return {
                url: `https://store/${versionId}/${urlsIssued}`,
                urlExpiresAt: new Date(Date.now() + 3600_000).toISOString(),
                node: {} as never,
                version: {} as never,
            };
        },
    } as unknown as DriveApi;

    const sinks: { name: string; size: number | null; writes: Uint8Array[]; log: string[] }[] = [];
    const openSink = async (target: { name: string; size: number | null }) => {
        const record = { ...target, writes: [] as Uint8Array[], log: [] as string[] };
        sinks.push(record);
        const sink: DownloadSink = {
            async write(chunk) {
                record.writes.push(chunk.slice());
                record.log.push('write');
            },
            async close() {
                record.log.push('close');
            },
            async abort() {
                record.log.push('abort');
            },
        };
        return sink;
    };
    const zipped: { entries: { name: string; size: number; bytes: number }[]; sizes: unknown } = {
        entries: [],
        sizes: null,
    };
    const zip = (entries: AsyncIterable<ZipEntry>, list: { name: string; size: number }[]) => {
        zipped.sizes = list;
        const stream = new ReadableStream<Uint8Array>({
            async start(controller) {
                for await (const entry of entries) {
                    let bytes = 0;
                    const reader = entry.input.getReader();
                    for (;;) {
                        const { done, value } = await reader.read();
                        if (done) break;
                        bytes += value.byteLength;
                        controller.enqueue(value);
                    }
                    zipped.entries.push({ name: entry.name, size: entry.size, bytes });
                }
                controller.close();
            },
        });
        return { stream, size: list.reduce((sum, f) => sum + f.size, 0) + 22 };
    };
    const listed: string[] = [];
    /* What the next folders asked for do first. */
    const lists: (() => Promise<void>)[] = [];
    const answered = () => {
        if (options.out?.())
            throw new DriveApiError('Failed to fetch', 'unavailable', 503, undefined, {
                unanswered: true,
            });
    };
    const questions: number[] = [];
    const reach = createReach({
        ask: async () => {
            questions.push(Date.now());
            return !options.out?.();
        },
        random: () => 0.5,
    });
    const manager = createDownloadManager({
        rpc,
        api,
        openSink,
        listFolder: async (folderId): Promise<FolderListing> => {
            await lists.shift()?.();
            answered();
            listed.push(folderId);
            return {
                folder: folder(folderId),
                ancestors: [],
                children: options.folders?.[folderId] ?? [],
            };
        },
        ensureOpen: options.ensureOpen ?? (async () => {}),
        current: options.current,
        versionNow: options.versionNow,
        zip: options.zip ? zip : undefined,
        lookahead: options.lookahead,
        maxAttempts: 3,
        reach,
        fetchCiphertext: async (url, start, end) => {
            const version = url.split('/')[3]!;
            const index = Math.floor(start / (CHUNK + 16));
            raw.push(`${version}:${index}`);
            const decided = options.raw?.(version, index);
            if (decided) return decided;
            await new Promise((resolve) => setTimeout(resolve, 50));
            return { status: 206, length: end - start + 1 };
        },
    });
    const release = (objectId: string, index: number) =>
        pendingChunks.get(`${objectId}:${index}`)?.();
    return {
        manager,
        reach,
        questions,
        lists,
        calls,
        closed,
        /* The keys the worker holds open now. */
        get openKeys() {
            return readers.size;
        },
        listed,
        sinks,
        zipped,
        release,
        attempts,
        get peakInFlight() {
            return peakInFlight;
        },
        raw,
        get urlsIssued() {
            return urlsIssued;
        },
    };
}

/* The ciphertext length of chunk `index` of a suite 3 object: what a full answer for its range holds. */
function rawLength(plaintextSize: number, thumbnailBytes: number, index: number) {
    const range = chunkRange(3, plaintextSize, thumbnailBytes, index);
    return range.end - range.start + 1;
}

async function settle(ms: number) {
    await vi.advanceTimersByTimeAsync(ms);
}
function concat(parts: Uint8Array[]) {
    const out = new Uint8Array(parts.reduce((n, p) => n + p.byteLength, 0));
    let offset = 0;
    for (const part of parts) {
        out.set(part, offset);
        offset += part.byteLength;
    }
    return out;
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe('download manager', () => {
    test('writes chunks in order even when later ones arrive first, with a bounded look-ahead', async () => {
        const h = harness({ lookahead: 1 });
        const size = 3 * CHUNK + 1234;
        const id = h.manager.download([file('a', size)])!;
        await settle(10);
        // Chunk 1 lands before chunk 0; the sink must still see 0 first.
        h.release('o-a', 1);
        await settle(0);
        await settle(1_000);
        const item = h.manager.getState().downloads[0]!;
        expect(item.id).toBe(id);
        expect(item.status).toBe('done');
        expect(item.loaded).toBe(size);
        expect(h.peakInFlight).toBeLessThanOrEqual(2);
        const [sink] = h.sinks;
        expect(sink!.name).toBe('a');
        expect(sink!.size).toBe(size);
        expect(sink!.log.at(-1)).toBe('close');
        const expected = concat(
            [0, 1, 2, 3].map((i) => chunkBytes('o-a', i, i === 3 ? 1234 : CHUNK)),
        );
        expect(sameBytes(concat(sink!.writes), expected)).toBe(true);
        expect(h.closed).toEqual(['o-a']);
    });

    /* Nobody there, HushOS nor the store, though the browser says it is online. */
    function outage() {
        const line = { out: false };
        const dropped = () =>
            line.out
                ? {
                      ok: false as const,
                      status: 0,
                      retryable: true,
                      message: 'The connection dropped.',
                  }
                : null;
        return { line, options: { out: () => line.out, decide: dropped } };
    }

    test('an outage of half an hour in the middle of a file costs no try, and it goes on after', async () => {
        const { line, options } = outage();
        const h = harness(options);
        h.manager.download([file('c', 6 * CHUNK)]);
        await settle(60);
        line.out = true;
        await settle(30 * 60_000);
        expect(h.manager.getState().downloads[0]).toMatchObject({ status: 'downloading' });
        expect(Math.max(...h.attempts.values())).toBeLessThanOrEqual(2);
        expect(h.questions.length).toBeLessThan(75);
        line.out = false;
        await settle(70_000);
        expect(h.manager.getState().downloads[0]!.status).toBe('done');
        const whole = Array.from({ length: 6 }, (_, i) => chunkBytes('o-c', i, CHUNK));
        expect(sameBytes(concat(h.sinks[0]!.writes), concat(whole))).toBe(true);
        const asked = h.questions.length;
        await settle(3_600_000);
        expect(h.questions).toHaveLength(asked);
    });

    test('outage after outage at the same chunk costs no try either', async () => {
        const { line, options } = outage();
        // Five of them, more than the harness's three tries.
        const h = harness({
            ...options,
            decide: (_object, index, attempt) => {
                if (index === 1 && attempt <= 5) line.out = true;
                return options.decide();
            },
        });
        h.manager.download([file('c', 3 * CHUNK)]);
        for (let n = 0; n < 5; n++) {
            await settle(3 * 60_000);
            expect(line.out).toBe(true);
            line.out = false;
            await settle(70_000);
        }
        expect(h.manager.getState().downloads[0]!.status).toBe('done');
        expect(h.attempts.get('o-c:1')).toBe(6);
    });

    test('a chunk that waits is let go of once the one before it failed for good', async () => {
        const { line, options } = outage();
        const h = harness({
            ...options,
            decide: async (_object, index) => {
                if (index === 1) {
                    line.out = true;
                    return options.decide();
                }
                if (index !== 0) return null;
                await new Promise((resolve) => setTimeout(resolve, 60_000));
                return { ok: false, status: 404, retryable: false, message: 'Gone.' };
            },
        });
        h.manager.download([file('c', 3 * CHUNK)]);
        await settle(59_000);
        expect(h.reach.lost()).toBe(true);
        await settle(1_100);
        expect(h.manager.getState().downloads[0]).toMatchObject({
            status: 'failed',
            error: 'Gone.',
        });
        expect(h.reach.lost()).toBe(false);
        const asked = h.questions.length;
        await settle(3_600_000);
        expect(h.questions).toHaveLength(asked);
    });

    test('a network that wants signing in to answers for the store as well (511): it waits', async () => {
        const { line, options } = outage();
        const h = harness({
            ...options,
            decide: () => {
                const dropped = options.decide();
                return dropped && { ...dropped, status: 511 };
            },
        });
        h.manager.download([file('c', 6 * CHUNK)]);
        await settle(60);
        line.out = true;
        await settle(30 * 60_000);
        expect(h.manager.getState().downloads[0]!.status).toBe('downloading');
        line.out = false;
        await settle(70_000);
        expect(h.manager.getState().downloads[0]!.status).toBe('done');
    });

    test('a chunk the worker was told to drop is not waited for', async () => {
        const h = harness({
            decide: (_object, index) =>
                index === 1
                    ? { ok: false, status: 0, retryable: false, message: 'Cancelled.' }
                    : null,
        });
        h.manager.download([file('c', 3 * CHUNK)]);
        await settle(5_000);
        expect(h.manager.getState().downloads[0]!.status).toBe('failed');
        expect(h.questions).toHaveLength(0);
    });

    test('one that starts in an outage lists its folders and asks for its address once it is over', async () => {
        const { line, options } = outage();
        const h = harness({ ...options, zip: true, folders: { trip: [file('a', CHUNK)] } });
        line.out = true;
        h.manager.download([folder('trip')]);
        await settle(30 * 60_000);
        expect(h.manager.getState().downloads[0]).toMatchObject({ status: 'preparing' });
        line.out = false;
        await settle(70_000);
        expect(h.manager.getState().downloads[0]!.status).toBe('done');
    });

    test('the store alone out of reach: it ends after its tries, and says so', async () => {
        const h = harness({
            decide: () => ({
                ok: false,
                status: 0,
                retryable: true,
                message: 'The connection dropped.',
            }),
        });
        h.manager.download([file('c', CHUNK)]);
        await settle(5 * 60_000);
        expect(h.manager.getState().downloads[0]).toMatchObject({
            status: 'failed',
            error: 'The connection dropped.',
        });
        expect(h.attempts.get('o-c:0')).toBe(3);
    });

    test.each(['paused', 'cancelled', 'locked'])(
        '%s in an outage: HushOS is asked for no more',
        async (how) => {
            const { line, options } = outage();
            const h = harness(options);
            const id = h.manager.download([file('c', 6 * CHUNK)])!;
            await settle(60);
            line.out = true;
            await settle(5 * 60_000);
            expect(h.reach.lost()).toBe(true);
            if (how === 'paused') h.manager.pause(id);
            else if (how === 'cancelled') void h.manager.cancel(id);
            else h.manager.deviceLocked();
            await settle(1);
            expect(h.reach.lost()).toBe(false);
            const asked = h.questions.length;
            await settle(3_600_000);
            expect(h.questions).toHaveLength(asked);
            const now = () => h.manager.getState().downloads[0]!;
            if (how === 'cancelled') return expect(now().status).toBe('cancelled');
            if (how === 'locked')
                return expect(now()).toMatchObject({
                    status: 'failed',
                    error: 'The device was locked. Unlock it and download again.',
                });
            h.manager.resume(id);
            await settle(60_000);
            expect(now().status).toBe('downloading');
            line.out = false;
            await settle(70_000);
            expect(now().status).toBe('done');
        },
    );

    test('asked to wait before its address, and cancelled, paused or locked meanwhile: it asks for nothing more', async () => {
        for (const how of ['cancelled', 'paused', 'locked']) {
            let asked = 0;
            const h = harness({
                ensureOpen: async () => {
                    asked++;
                    throw new DriveApiError('Too many.', 'unavailable', 429, undefined, {
                        retryAfterMs: 90_000,
                    });
                },
            });
            const id = h.manager.download([file('c', CHUNK)])!;
            await settle(1_000);
            expect(asked).toBe(1);
            if (how === 'paused') h.manager.pause(id);
            else if (how === 'cancelled') void h.manager.cancel(id);
            else h.manager.deviceLocked();
            await settle(3_600_000);
            expect(asked).toBe(1);
            expect(h.manager.getState().downloads[0]!.status).toBe(
                how === 'locked' ? 'failed' : how,
            );
        }
    });

    test('locked while a folder was asked for, which then has no answer: HushOS is asked for no more', async () => {
        const { line, options } = outage();
        let drop!: () => void;
        const h = harness({
            ...options,
            ensureOpen: () =>
                new Promise((_, reject) => {
                    drop = () => reject(Object.assign(new Error('x'), { unanswered: true }));
                }),
        });
        h.manager.download([file('c', CHUNK)]);
        await settle(100);
        line.out = true;
        h.manager.deviceLocked();
        drop();
        await settle(3_600_000);
        expect(h.questions).toHaveLength(0);
        expect(h.manager.getState().downloads[0]!.status).toBe('failed');
    });

    test('a zip that failed at one folder asks for nothing for another’s sake', async () => {
        const h = harness({ zip: true, out: () => true, folders: {} });
        const lists = [
            () => Promise.reject(Object.assign(new Error('x'), { unanswered: true })),
            async () => {
                await new Promise((resolve) => setTimeout(resolve, 60_000));
                throw new DriveApiError('No longer shared.', 'forbidden', 403);
            },
        ];
        h.lists.push(...lists);
        h.manager.download([folder('one'), folder('two')]);
        await settle(59_000);
        expect(h.reach.lost()).toBe(true);
        await settle(1_100);
        expect(h.manager.getState().downloads[0]).toMatchObject({
            status: 'failed',
            error: 'No longer shared.',
        });
        expect(h.reach.lost()).toBe(false);
        const asked = h.questions.length;
        expect(asked).toBeGreaterThan(0);
        await settle(3_600_000);
        expect(h.questions).toHaveLength(asked);
    });

    test.each([false, true])(
        'looked up as it is now in an outage, it waits (in a zip: %s)',
        async (zip) => {
            const { line, options } = outage();
            const h = harness({
                ...options,
                zip,
                current: async (row) => {
                    if (line.out) throw Object.assign(new Error('x'), { unanswered: true });
                    return row;
                },
            });
            line.out = true;
            h.manager.download(zip ? [file('a', CHUNK), file('b', CHUNK)] : [file('a', CHUNK)]);
            await settle(30 * 60_000);
            expect(h.manager.getState().downloads[0]).toMatchObject({ status: 'preparing' });
            line.out = false;
            await settle(70_000);
            expect(h.manager.getState().downloads[0]!.status).toBe('done');
        },
    );

    test('a viewer’s first look says at once that nobody answers; one that reads already waits', async () => {
        const { line, options } = outage();
        const h = harness(options);
        line.out = true;
        const first = h.manager.openReader(file('c', 6 * CHUNK));
        await expect(first.read(0, 10)).rejects.toThrow('Failed to fetch');
        expect(h.questions).toHaveLength(0);
        line.out = false;
        const reader = h.manager.openReader(file('d', 6 * CHUNK));
        const read = reader.read(0, 10);
        await settle(60);
        await read;
        line.out = true;
        const next = reader.read(3 * CHUNK, 10);
        await settle(30 * 60_000);
        line.out = false;
        await settle(70_000);
        expect(await next).toHaveLength(10);
        await reader.close();
    });

    test('replaces an expired URL after a 403 and backs off a retryable failure', async () => {
        const h = harness({
            decide: (_object, index, attempt) => {
                // The address the first two were fetched from.
                if (index === 2 && attempt === 1)
                    return { ok: false, status: 403, retryable: false, message: 'expired' };
                if (index === 1 && attempt < 3)
                    return { ok: false, status: 503, retryable: true, message: 'busy' };
                return null;
            },
        });
        h.manager.download([file('b', 3 * CHUNK)]);
        await settle(70_000);
        const item = h.manager.getState().downloads[0]!;
        expect(item.status).toBe('done');
        expect(h.urlsIssued).toBe(2);
        expect(h.attempts.get('o-b:1')).toBe(3);
        expect(concat(h.sinks[0]!.writes).byteLength).toBe(3 * CHUNK);
    });

    test.each([
        ['the store says so', 50, true],
        ['its own hour is over', 3 * 60, false],
    ])('an address that ran out in an outage is replaced: %s', async (_how, minutes, asks) => {
        const { line, options } = outage();
        let before = 0;
        let refused = 0;
        const h = harness({
            ...options,
            decide: () => {
                // The address from before it is still the one in use.
                if (line.out || !before || h.urlsIssued > before) return options.decide();
                refused++;
                return { ok: false, status: 403, retryable: false, message: 'expired' };
            },
        });
        h.manager.download([file('b', 6 * CHUNK)]);
        await settle(60);
        line.out = true;
        before = h.urlsIssued;
        expect(before).toBe(1);
        await settle(minutes * 60_000);
        line.out = false;
        await settle(70_000);
        expect(h.manager.getState().downloads[0]!.status).toBe('done');
        expect(h.urlsIssued).toBe(2);
        expect(refused > 0).toBe(asks);
        expect(concat(h.sinks[0]!.writes).byteLength).toBe(6 * CHUNK);
    });

    test('a store that refuses a new address too means it: it ends, and says so', async () => {
        const h = harness({
            decide: (_object, index) =>
                index === 2
                    ? { ok: false, status: 403, retryable: false, message: 'Refused.' }
                    : null,
        });
        h.manager.download([file('b', 3 * CHUNK)]);
        await settle(3_000_000);
        expect(h.manager.getState().downloads[0]).toMatchObject({
            status: 'failed',
            error: 'Refused.',
        });
        expect(h.attempts.get('o-b:2')).toBe(2);
        expect(h.urlsIssued).toBe(2);
    });

    test('a permanent failure aborts the sink, closes the key and reports why', async () => {
        const h = harness({
            decide: (_object, index) =>
                index === 1
                    ? { ok: false, status: 404, retryable: false, message: 'The object is gone.' }
                    : null,
        });
        h.manager.download([file('c', 2 * CHUNK)]);
        await settle(5_000);
        const item = h.manager.getState().downloads[0]!;
        expect(item.status).toBe('failed');
        expect(item.error).toBe('The object is gone.');
        expect(h.sinks[0]!.log).toEqual(['write', 'abort']);
        expect(h.closed).toContain('o-c');
    });

    test('cancel stops further writes, aborts the sink and closes the key', async () => {
        const h = harness({ lookahead: 0 });
        const id = h.manager.download([file('d', 4 * CHUNK)])!;
        await settle(60);
        const written = h.sinks[0]!.writes.length;
        expect(written).toBeGreaterThan(0);
        await h.manager.cancel(id);
        await settle(1_000);
        const item = h.manager.getState().downloads[0]!;
        expect(item.status).toBe('cancelled');
        expect(h.sinks[0]!.writes.length).toBe(written);
        expect(h.sinks[0]!.log).toContain('abort');
        expect(h.sinks[0]!.log).not.toContain('close');
        expect(h.closed).toContain('o-d');
        // A settled download cannot be cancelled again or removed while active.
        h.manager.remove(id);
        expect(h.manager.getState().downloads).toHaveLength(0);
    });

    test('a locked worker fails the download with an unlock hint', async () => {
        const h = harness({
            decide: () => {
                throw new Error('The device is locked.');
            },
        });
        h.manager.download([file('e', CHUNK)]);
        await settle(1_000);
        const item = h.manager.getState().downloads[0]!;
        expect(item.status).toBe('failed');
        expect(item.error).toMatch(/locked. Unlock it/);
    });

    test('a folder becomes a zip of relative paths with sizes announced up front', async () => {
        const h = harness({
            zip: true,
            folders: {
                photos: [
                    folder('raw', 'photos'),
                    file('a.jpg', 100, 'photos'),
                    file('empty', 0, 'photos'),
                ],
                raw: [file('b.dng', CHUNK + 5, 'raw')],
            },
        });
        const id = h.manager.download([folder('photos')])!;
        await settle(2_000);
        const item = h.manager.getState().downloads[0]!;
        expect(item.id).toBe(id);
        expect(item.status).toBe('done');
        expect(item.name).toBe('photos.zip');
        expect(item.files).toBe(3);
        // A folder's own files come before its subfolders, which are listed together.
        expect(h.zipped.sizes).toEqual([
            { name: 'photos/a.jpg', size: 100 },
            { name: 'photos/empty', size: 0 },
            { name: 'photos/raw/b.dng', size: CHUNK + 5 },
        ]);
        expect(h.zipped.entries.map((e) => [e.name, e.bytes])).toEqual([
            ['photos/a.jpg', 100],
            ['photos/empty', 0],
            ['photos/raw/b.dng', CHUNK + 5],
        ]);
        expect(h.sinks[0]!.size).toBe(CHUNK + 5 + 100 + 22);
        expect(item.size).toBe(CHUNK + 5 + 100 + 22);
        expect(h.closed.sort()).toEqual(['o-a.jpg', 'o-b.dng', 'o-empty']);
        // Each folder is listed once, not once for sizes and again for entries.
        expect(h.listed).toEqual(['photos', 'raw']);
    });

    /* A row from before a save, and the file as it is: another version, of another size. */
    const before = file('photo', 100);
    const after = {
        ...file('photo', 40),
        currentVersion: {
            ...file('photo', 40).currentVersion!,
            id: 'v-after',
            objectId: 'o-after',
        },
    };
    const current = async (node: DriveNode) => (node.id === 'photo' ? after : node);

    test('a row behind its file downloads the file as it is, alone and in a zip', async () => {
        const alone = harness({ current });
        alone.manager.download([before]);
        await settle(1_000);
        expect(alone.manager.getState().downloads[0]).toMatchObject({ status: 'done', size: 40 });
        expect(alone.sinks[0]!.size).toBe(40);
        expect(alone.closed).toEqual(['o-after']);

        const zipped = harness({ current, zip: true });
        zipped.manager.download([before, file('other', 10)]);
        await settle(1_000);
        expect(zipped.closed.sort()).toEqual(['o-after', 'o-other']);
        expect(zipped.zipped.sizes).toEqual([
            { name: 'photo', size: 40 },
            { name: 'other', size: 10 },
        ]);
    });

    test('one that is stopped while its files are looked for asks nothing', async () => {
        for (const picked of [[folder('photos')], [before]]) {
            let found = () => {};
            const h = harness({
                zip: true,
                folders: { photos: [file('setup.exe', 9, 'photos')] },
                current: (node) =>
                    new Promise(
                        (resolve) => (found = () => resolve(node.id === 'photo' ? after : node)),
                    ),
            });
            const confirm = vi.fn(() => true);
            const id = h.manager.download(picked, undefined, { confirm })!;
            await settle(10);
            await h.manager.cancel(id);
            found();
            await settle(1_000);
            expect(confirm).not.toHaveBeenCalled();
            expect(h.sinks).toEqual([]);
            expect(h.manager.getState().downloads[0]!.status).toBe('cancelled');
        }
    });

    test('the very files it found are asked about, and a no downloads nothing of them', async () => {
        const folders = { photos: [folder('raw', 'photos')], raw: [file('setup.exe', 9, 'raw')] };
        for (const picked of [[folder('photos')], [before]]) {
            const asked: string[] = [];
            let answer = (_yes: boolean) => {};
            const h = harness({ zip: true, folders, current });
            const confirm = (files: DriveNode[]) => {
                asked.push(...files.map(({ currentVersion }) => currentVersion!.id));
                return new Promise<boolean>((resolve) => (answer = resolve));
            };
            h.manager.download(picked, undefined, { confirm });
            await settle(1_000);
            expect(asked).toEqual([picked[0] === before ? 'v-after' : 'v-setup.exe']);
            expect([h.urlsIssued, h.sinks]).toEqual([0, []]);
            answer(false);
            await settle(1_000);
            expect([h.urlsIssued, h.sinks, h.manager.getState().downloads]).toEqual([0, [], []]);

            h.manager.download(picked, undefined, { confirm });
            await settle(1_000);
            answer(true);
            await settle(1_000);
            expect(h.manager.getState().downloads[0]!.status).toBe('done');
        }
    });

    test('a file renamed since is saved under the name that was asked about', async () => {
        const renamed = { ...after, name: 'photo.js' };
        const h = harness({ current: async () => renamed });
        const asked: string[] = [];
        const confirm = (files: DriveNode[]) => asked.push(...files.map(({ name }) => name)) > 0;
        h.manager.download([before], undefined, { confirm });
        await settle(1_000);
        expect([asked, h.sinks.map(({ name }) => name)]).toEqual([['photo.js'], ['photo.js']]);
        expect(h.manager.getState().downloads[0]!.name).toBe('photo.js');
    });

    test('a version picked as it is downloads, though its file has a newer one', async () => {
        const h = harness({ current });
        h.manager.download([before], undefined, { asPicked: true });
        await settle(1_000);
        expect(h.closed).toEqual(['o-photo']);
    });

    test('when the file can’t be looked up the download fails, and nothing of the row’s goes out', async () => {
        const h = harness({ current: () => Promise.reject(new Error('No connection.')) });
        h.manager.download([before]);
        await settle(1_000);
        expect(h.manager.getState().downloads[0]).toMatchObject({
            status: 'failed',
            error: 'No connection.',
        });
        expect(h.sinks).toEqual([]);
        expect(h.urlsIssued).toBe(0);
    });

    test('several files picked together zip under a name from the caller', async () => {
        const h = harness({ zip: true });
        h.manager.download([file('x', 10), file('y', 20)], 'Shared');
        await settle(1_000);
        const item = h.manager.getState().downloads[0]!;
        expect(item.name).toBe('Shared.zip');
        expect(item.status).toBe('done');
        expect(h.zipped.entries.map((e) => e.name)).toEqual(['x', 'y']);
    });

    test('without a zip function, a folder download fails instead of hanging', async () => {
        const h = harness({});
        h.manager.download([folder('f')]);
        await settle(100);
        const item = h.manager.getState().downloads[0]!;
        expect(item.status).toBe('failed');
        expect(h.sinks).toHaveLength(0);
    });

    test('a reader stitches ranges across chunks and refetches only what left its cache', async () => {
        const h = harness({});
        const size = 2 * CHUNK + 100;
        const reader = h.manager.openReader(file('r', size), 2);
        expect(reader.size).toBe(size);
        // A range straddling chunks 0 and 1 comes back as one contiguous slice.
        const across = reader.read(CHUNK - 10, 20);
        await settle(100);
        const bytes = await across;
        const expected = concat([
            chunkBytes('o-r', 0, CHUNK).subarray(CHUNK - 10),
            chunkBytes('o-r', 1, CHUNK).subarray(0, 10),
        ]);
        expect(sameBytes(bytes, expected)).toBe(true);
        expect(h.attempts.size).toBe(2);
        // The tail chunk is short; a read past the end is clipped, not an error.
        const tail = reader.read(2 * CHUNK + 90, 1_000);
        await settle(100);
        expect((await tail).byteLength).toBe(10);
        expect(h.attempts.size).toBe(3);
        // Chunk 0 was evicted (cache of two, chunks 1 and 2 are newer); chunk 2 was not.
        const again = Promise.all([reader.read(0, 1), reader.read(2 * CHUNK, 1)]);
        await settle(100);
        await again;
        expect(h.attempts.get('o-r:0')).toBe(2);
        expect(h.attempts.get('o-r:2')).toBe(1);
        expect(h.calls.filter((c) => c === 'driveDownloadOpen')).toHaveLength(1);
        await reader.close();
        expect(h.closed).toEqual(['o-r']);
        await expect(reader.read(0, 1)).rejects.toThrow(/closed/);
    });

    test('a reader closed after another of the same file opened leaves the other reading', async () => {
        // The viewer reopening for the same file: the old reader is closed as the new one
        // opens, and the worker must close the old one's key only.
        const h = harness({});
        const size = 2 * CHUNK;
        const old = h.manager.openReader(file('r', size), 2);
        const first = old.read(0, 1);
        await settle(100);
        await first;
        const fresh = h.manager.openReader(file('r', size), 2);
        const opening = fresh.read(0, 1);
        await settle(100);
        expect((await opening).byteLength).toBe(1);
        // The old one's close reaches the worker after the new one opened.
        await old.close();
        const later = fresh.read(CHUNK, 1);
        await settle(100);
        expect((await later).byteLength).toBe(1);
        expect(h.closed).toEqual(['o-r']);
        await fresh.close();
        expect(h.closed).toEqual(['o-r', 'o-r']);
    });

    test('a reader closed while its folder is still opening leaves no key in the worker', async () => {
        let folderOpen: () => void = () => {};
        const h = harness({
            ensureOpen: () => new Promise<void>((resolve) => (folderOpen = resolve)),
        });
        const reader = h.manager.openReader(file('r', CHUNK), 2);
        const read = expect(reader.read(0, 1)).rejects.toThrow();
        const closing = reader.close();
        folderOpen();
        await closing;
        await read;
        await settle(100);
        expect(h.openKeys).toBe(0);
    });

    test('a file that changed while it opened leaves no key in the worker', async () => {
        // The worker reads another size from the version than the listing gave.
        const h = harness({ sealed: { 'o-r': { plaintextSize: 10, thumbnailBytes: 0 } } });
        const reader = h.manager.openReader(file('r', CHUNK), 2);
        const read = expect(reader.read(0, 1)).rejects.toThrow(/changed while it was being opened/);
        await settle(100);
        await read;
        expect(h.openKeys).toBe(0);
    });

    test('a padded file is fetched to the end of its object and written to the end of the file', async () => {
        // The trailer pushes the bucket past the first chunk: one chunk of file, one of padding.
        const size = CHUNK - 10;
        const h = harness({ sealed: { 'o-pad': { plaintextSize: size, thumbnailBytes: 1000 } } });
        h.manager.download([paddedFile('pad', size, 1000)]);
        await settle(1_000);
        const item = h.manager.getState().downloads[0]!;
        expect(item.status).toBe('done');
        // Both chunks were asked for, so the store cannot tell where the file stops...
        expect([...h.attempts.keys()].sort()).toEqual(['o-pad:0', 'o-pad:1']);
        // ...and the padding wrote nothing: the sink holds the file and only the file.
        const [sink] = h.sinks;
        expect(sink!.writes).toHaveLength(1);
        expect(sameBytes(concat(sink!.writes), chunkBytes('o-pad', 0, size))).toBe(true);
    });

    test('a read that reaches the file’s last chunk fetches the padding after it', async () => {
        const size = CHUNK - 10;
        const h = harness({ sealed: { 'o-rd': { plaintextSize: size, thumbnailBytes: 1000 } } });
        const reader = h.manager.openReader(paddedFile('rd', size, 1000));
        expect(reader.size).toBe(size);
        const all = reader.read(0, size);
        await settle(100);
        expect((await all).byteLength).toBe(size);
        // The padding chunk was asked for beside the file's last chunk, not left for a drain.
        expect([...h.attempts.keys()].sort()).toEqual(['o-rd:0', 'o-rd:1']);
        const drained = reader.drain!();
        await settle(100);
        await drained;
        // Draining after that fetches nothing more.
        expect(h.attempts.get('o-rd:1')).toBe(1);
        await reader.close();
    });

    test('a ranged read short of the file’s end fetches no padding; one at the end does', async () => {
        // Two chunks of file and, with the trailer, a bucket that leaves a third of padding.
        const size = 2 * CHUNK - 10;
        const h = harness({ sealed: { 'o-sk': { plaintextSize: size, thumbnailBytes: 1000 } } });
        const reader = h.manager.openReader(paddedFile('sk', size, 1000), 1);
        const head = reader.read(0, 100);
        await settle(100);
        await head;
        expect([...h.attempts.keys()]).toEqual(['o-sk:0']);
        // Seeking to the end, as a video's duration probe does, brings the padding with it.
        const tail = reader.read(size - 100, 100);
        await settle(100);
        expect((await tail).byteLength).toBe(100);
        expect([...h.attempts.keys()].sort()).toEqual(['o-sk:0', 'o-sk:1', 'o-sk:2']);
        // The last chunk fetched again after leaving the cache fetches its padding again.
        const back = reader.read(0, 1);
        await settle(100);
        await back;
        const again = reader.read(size - 1, 1);
        await settle(100);
        await again;
        expect(h.attempts.get('o-sk:1')).toBe(2);
        expect(h.attempts.get('o-sk:2')).toBe(2);
        await reader.close();
    });

    test('a tool’s reader keeps the file’s last chunk and fetches its padding once, never opened', async () => {
        const size = 2 * CHUNK - 10;
        const h = harness({ sealed: { 'o-tl': { plaintextSize: size, thumbnailBytes: 1000 } } });
        const reader = h.manager.openReader(paddedFile('tl', size, 1000), 1, { tool: true });
        // A zip's directory first, then the entries, then the directory again.
        for (const offset of [size - 100, 0, size - 50, 10, size - 1]) {
            const read = reader.read(offset, 10);
            await settle(100);
            await read;
        }
        expect(h.attempts.get('o-tl:1')).toBe(1);
        // The padding: fetched once, as ciphertext, never through the worker's key.
        expect(h.raw).toEqual(['v-tl:2']);
        expect(h.attempts.has('o-tl:2')).toBe(false);
        // Chunk 0 shares the one cache slot with nothing else: fetched once too.
        expect(h.attempts.get('o-tl:0')).toBe(1);
        await reader.close();
    });

    test('a tool’s tail arrives without waiting for the padding; once that fails, reads fail', async () => {
        const size = CHUNK - 10;
        const sealed = { 'o-pf': { plaintextSize: size, thumbnailBytes: 1000 } };
        let failPadding: (() => void) | null = null;
        const tool = harness({
            sealed,
            raw: () =>
                new Promise((resolve) => (failPadding = () => resolve({ status: 404, length: 0 }))),
        }).manager.openReader(paddedFile('pf', size, 1000), 1, { tool: true });
        // The padding is still on its way, and the tail is already here.
        const first = tool.read(size - 10, 10);
        await settle(100);
        expect((await first).byteLength).toBe(10);
        expect(failPadding).not.toBeNull();
        failPadding!();
        await settle(10);
        await expect(tool.read(0, 10)).rejects.toThrow();
        // A viewer ignores a padding failure, as before.
        const viewer = harness({
            sealed,
            decide: (_o: string, index: number) =>
                index === 1
                    ? { ok: false as const, status: 404, retryable: false, message: 'gone' }
                    : null,
        }).manager.openReader(paddedFile('pf', size, 1000), 1);
        const read = viewer.read(0, 10);
        await settle(100);
        expect((await read).byteLength).toBe(10);
    });

    test('a tool’s reader closed as it reads the tail lets go of its key first and still fetches the padding', async () => {
        // Two chunks of file and, with the trailer, a chunk of padding after them.
        const size = 2 * CHUNK - 10;
        const thumbnailBytes = 1000;
        let release: (() => void) | null = null;
        const h = harness({
            sealed: { 'o-cl': { plaintextSize: size, thumbnailBytes } },
            raw: (_v, index) =>
                new Promise(
                    (resolve) =>
                        (release = () =>
                            resolve({
                                status: 206,
                                length: index === 2 ? rawLength(size, thumbnailBytes, 2) : 0,
                            })),
                ),
        });
        const reader = h.manager.openReader(paddedFile('cl', size, thumbnailBytes), 1, {
            tool: true,
        });
        expect(chunkCount(contentLength(3, size, thumbnailBytes))).toBe(3);
        // A zip's directory asked for, and the run cancelled (its source closed) while the tail
        // is still on its way.
        const read = reader.read(size - 22, 22);
        read.catch(() => {});
        await settle(10);
        let closed = false;
        const closing = reader.close().then(() => (closed = true));
        await settle(1_000);
        // The padding was asked for with the tail, and the key is already gone while it is out.
        expect(h.raw).toEqual(['v-cl:2']);
        expect(h.closed).toEqual(['o-cl']);
        expect(closed).toBe(false);
        release!();
        await settle(10);
        await closing;
        expect(h.attempts.has('o-cl:0')).toBe(false);
        // And a tool that never read the tail fetches none of it when closed.
        const other = harness({ sealed: { 'o-hd': { plaintextSize: size, thumbnailBytes } } });
        const head = other.manager.openReader(paddedFile('hd', size, thumbnailBytes), 1, {
            tool: true,
        });
        const first = head.read(0, 10);
        await settle(100);
        await first;
        const shut = head.close();
        await settle(100);
        await shut;
        expect([...other.attempts.keys()]).toEqual(['o-hd:0']);
        expect(other.raw).toEqual([]);
    });

    test('a tool that used up its fetches before the tail still fetches all the padding', async () => {
        // Three chunks of file and, with the trailer, one of padding: four, so sixteen fetches.
        const size = 3 * CHUNK - 10;
        const h = harness({ sealed: { 'o-ex': { plaintextSize: size, thumbnailBytes: 1000 } } });
        expect(chunkCount(contentLength(3, size, 1000))).toBe(4);
        const reader = h.manager.openReader(paddedFile('ex', size, 1000), 1, { tool: true });
        // Chunks 0 and 1 in turn past a cache of one: fifteen fetches, then the tail, the sixteenth.
        for (let i = 0; i < 15; i++) {
            const read = reader.read((i % 2) * CHUNK, 1);
            await settle(100);
            await read;
        }
        const tail = reader.read(size - 10, 10);
        await settle(100);
        expect((await tail).byteLength).toBe(10);
        await settle(100);
        expect(h.raw).toEqual(['v-ex:3']);
        await reader.close();
    });

    test('a padding chunk that fails leaves the rest asked for, and is retried while the reader is open', async () => {
        // Just under 512 MiB with the trailer: two chunks of padding alone after the file.
        const size = 512 * 1024 * 1024 - 100;
        const sealed = { 'o-big': { plaintextSize: size, thumbnailBytes: 1000 } };
        expect(chunkCount(contentLength(3, size, 1000)) - chunkCount(size)).toBe(2);
        // The first padding chunk is refused for good: the second is still asked for.
        const gone = harness({
            sealed,
            raw: (_v, index) => (index === 64 ? Promise.resolve({ status: 404, length: 0 }) : null),
        });
        const reader = gone.manager.openReader(paddedFile('big', size, 1000), 1, { tool: true });
        const tail = reader.read(size - 10, 10);
        await settle(500);
        await tail;
        expect(gone.raw).toEqual(['v-big:64', 'v-big:65']);
        await expect(reader.read(0, 1)).rejects.toThrow();

        // A busy store: retried while the reader is open, and nothing fails.
        let tries = 0;
        const busy = harness({
            sealed,
            raw: (_v, index) =>
                index === 64 && ++tries === 1 ? Promise.resolve({ status: 503, length: 0 }) : null,
        });
        const open = busy.manager.openReader(paddedFile('big', size, 1000), 1, { tool: true });
        const read = open.read(size - 10, 10);
        await settle(10_000);
        await read;
        expect(busy.raw).toEqual(['v-big:64', 'v-big:64', 'v-big:65']);
        const later = open.read(0, 1);
        await settle(100);
        expect((await later).byteLength).toBe(1);
    });

    test('a close ends a read waiting on a chunk that never comes', async () => {
        // Two chunks; the second never arrives (offline, a worker that doesn't answer).
        const size = CHUNK + 100;
        const h = harness({
            decide: (_object, index) => (index === 1 ? new Promise(() => {}) : null),
        });
        const reader = h.manager.openReader(file('nv', size), 1, { tool: true, uncapped: true });
        const head = reader.read(0, CHUNK);
        await settle(100);
        expect((await head).byteLength).toBe(CHUNK);
        let outcome: unknown = 'waiting';
        const tail = reader.read(CHUNK, 100).then(
            () => 'read',
            (error: unknown) => error,
        );
        void tail.then((value) => (outcome = value));
        await settle(1_000);
        expect(outcome).toBe('waiting');
        // Closed: the read waiting on the second chunk ends now, so nothing holds the first one waiting on it.
        void reader.close();
        await settle(0);
        expect(outcome).toBeInstanceOf(Error);
    });

    test('a close lets go of a drain waiting on a tool’s padding, which is still fetched to the end', async () => {
        const size = 512 * 1024 * 1024 - 100;
        const sealed = { 'o-hd': { plaintextSize: size, thumbnailBytes: 1000 } };
        // The first padding chunk hangs, as one fetched offline would.
        let answer!: (value: { status: number; length: number }) => void;
        const h = harness({
            sealed,
            raw: (_v, index) =>
                index === 64 ? new Promise((resolve) => (answer = resolve)) : null,
        });
        const reader = h.manager.openReader(paddedFile('hd', size, 1000), 1, { tool: true });
        const read = reader.read(size - 10, 10);
        await settle(100);
        await read;
        let drained = false;
        const draining = reader.drain!().then(() => (drained = true));
        await settle(1_000);
        expect(drained).toBe(false);
        // Closed while the padding hangs: the drain returns now, not when the padding does.
        const closing = reader.close();
        await settle(0);
        expect(drained).toBe(true);
        await draining;
        // The padding is still fetched to its end, with the reader gone.
        answer({ status: 206, length: CHUNK + 16 });
        await settle(1_000);
        await closing;
        expect(h.raw).toEqual(['v-hd:64', 'v-hd:65']);
    });

    test('after the reader closed, each padding chunk is tried once', async () => {
        const size = 512 * 1024 * 1024 - 100;
        const sealed = { 'o-cz': { plaintextSize: size, thumbnailBytes: 1000 } };
        const h = harness({ sealed, raw: () => Promise.resolve({ status: 503, length: 0 }) });
        const reader = h.manager.openReader(paddedFile('cz', size, 1000), 1, { tool: true });
        const read = reader.read(size - 10, 10);
        read.catch(() => {});
        const closing = reader.close();
        await settle(10_000);
        await closing;
        expect(h.raw).toEqual(['v-cz:64', 'v-cz:65']);
    });

    test('a tool’s reader made to seek without end stops at four times the object', async () => {
        const size = 4 * CHUNK;
        const h = harness({});
        const reader = h.manager.openReader(file('cy', size), 1, { tool: true });
        let error: unknown = null;
        let reads = 0;
        // Chunks 0, 1 and 2 in turn past a cache of one: every read a fetch.
        while (!error && reads < 40) {
            const read = reader.read((reads++ % 3) * CHUNK, 1);
            read.catch((e: unknown) => (error = e));
            await settle(100);
        }
        expect(String(error)).toMatch(/more times than a tool needs/);
        const fetched = [...h.attempts.values()].reduce((sum, n) => sum + n, 0);
        expect(fetched).toBe(16);
        await reader.close();
    });

    test('an uncapped reader charges each chunk it fetches, not the bytes a read asked for', async () => {
        const size = 6 * CHUNK - 100;
        const h = harness({});
        const charged: number[] = [];
        const reader = h.manager.openReader(file('ch', size), 4, {
            tool: true,
            uncapped: true,
            onFetch: (bytes) => {
                if (charged.length === 12) throw new Error('Past the allowance.');
                charged.push(bytes);
            },
        });
        // One-byte reads cycling over chunks 0 to 4, past a cache of four: every read a fetch.
        let error: unknown = null;
        for (let read = 0; read < 20 && !error; read++) {
            reader.read((read % 5) * CHUNK, 1).catch((e: unknown) => (error = e));
            await settle(100);
        }
        expect(charged).toEqual(Array(12).fill(CHUNK));
        expect(String(error)).toMatch(/Past the allowance/);
        // Refused, nothing was fetched for it: the fetches are the ones charged.
        const fetched = [...h.attempts.values()].reduce((sum, n) => sum + n, 0);
        expect(fetched).toBe(12);
        // The file's last chunk is charged its own size.
        const tail = h.manager.openReader(file('ct', size), 4, {
            tool: true,
            uncapped: true,
            onFetch: (bytes) => charged.push(bytes),
        });
        void tail.read(size - 1, 1);
        await settle(100);
        expect(charged.at(-1)).toBe(CHUNK - 100);
        await reader.close();
        await tail.close();
    });

    test('a version whose envelope promises another chunk count than the listing is refused', async () => {
        // The listing said no thumbnail (one chunk); the envelope opened says a trailer (two).
        const size = CHUNK - 10;
        const h = harness({ sealed: { 'o-x': { plaintextSize: size, thumbnailBytes: 1000 } } });
        h.manager.download([paddedFile('x', size, 0)]);
        await settle(1_000);
        const item = h.manager.getState().downloads[0]!;
        expect(item.status).toBe('failed');
        expect(item.error).toMatch(/changed while it was being opened/);
    });

    test('pause holds the next chunk fetch and the sink; resume continues where it stopped', async () => {
        const h = harness({ lookahead: 0 });
        const id = h.manager.download([file('p', 4 * CHUNK)])!;
        await settle(60);
        const written = h.sinks[0]!.writes.length;
        expect(written).toBeGreaterThanOrEqual(1);
        h.manager.pause(id);
        expect(h.manager.getState().downloads[0]!.status).toBe('paused');
        const attemptsAtPause = h.attempts.size;
        await settle(2_000);
        // Nothing new was requested and nothing new was written while paused.
        expect(h.attempts.size).toBeLessThanOrEqual(attemptsAtPause + 1);
        const writtenWhilePaused = h.sinks[0]!.writes.length;
        await settle(2_000);
        expect(h.sinks[0]!.writes.length).toBe(writtenWhilePaused);
        expect(h.manager.getState().active).toBe(0);
        h.manager.resume(id);
        expect(h.manager.getState().downloads[0]!.status).toBe('downloading');
        await settle(2_000);
        const item = h.manager.getState().downloads[0]!;
        expect(item.status).toBe('done');
        expect(h.sinks[0]!.writes.length).toBe(4);
        // Every chunk was fetched exactly once: a pause is not a retry.
        expect([...h.attempts.values()].every((n) => n === 1)).toBe(true);
    });
});

describe('fetching a range as ciphertext only', () => {
    afterEach(() => vi.unstubAllGlobals());

    test('a store that sends the whole object is cut off past the length asked for', async () => {
        let pulled = 0;
        let cancelled = false;
        vi.stubGlobal(
            'fetch',
            vi.fn(
                async () =>
                    new Response(
                        new ReadableStream<Uint8Array>({
                            pull(controller) {
                                pulled++;
                                controller.enqueue(new Uint8Array(1024 * 1024));
                            },
                            cancel() {
                                cancelled = true;
                            },
                        }),
                        { status: 200 },
                    ),
            ),
        );
        const answer = await fetchCiphertextRange('https://store/o', 0, 99);
        expect(answer.length).toBeGreaterThan(100);
        expect(cancelled).toBe(true);
        // A megabyte or two, not the gigabytes it would have sent.
        expect(pulled).toBeLessThanOrEqual(3);
    });

    test('a store that goes quiet is given up after the idle timeout', async () => {
        vi.stubGlobal(
            'fetch',
            vi.fn(
                async (_url: string, init: RequestInit) =>
                    new Response(
                        new ReadableStream<Uint8Array>({
                            start(controller) {
                                init.signal?.addEventListener('abort', () =>
                                    controller.error(new DOMException('Aborted', 'AbortError')),
                                );
                            },
                        }),
                        { status: 206 },
                    ),
            ),
        );
        const answer = fetchCiphertextRange('https://store/o', 0, 99, 1_000);
        const failed = expect(answer).rejects.toThrow();
        await settle(1_500);
        await failed;
    });
});

/*
 * A zip of rows drawn before a key change. Its first file's folder is listed once for all of them; one
 * the change reached only after that listing is listed again, not called broken.
 */
test('a zip lists its files’ folder once, and again for a file the key change reached since', async () => {
    vi.useRealTimers();
    const behind = (id: string) => {
        const row = file(id, 10);
        return { ...row, currentVersion: { ...row.currentVersion!, contentKeyEnvelope: 'before' } };
    };
    // As the server lists the folder the first time (b not reached yet), and from then on.
    const sealed = [
        { a: 'after', b: 'before' },
        { a: 'after', b: 'after' },
    ];
    let listings = 0;
    const h = harness({
        zip: true,
        versionNow: async (row, shared) => {
            let listing = shared?.get(row.parentId!);
            if (!listing) {
                const answer = sealed[Math.min(listings++, 1)]!;
                listing = Promise.resolve({ children: answer } as unknown as FolderListing);
                shared?.set(row.parentId!, listing);
            }
            const envelope = ((await listing).children as unknown as Record<string, string>)[
                row.id
            ];
            return {
                ...row,
                currentVersion: { ...row.currentVersion!, contentKeyEnvelope: envelope! },
            };
        },
    });
    h.manager.download([behind('a'), behind('b')]);
    await vi.waitFor(() => expect(h.zipped.entries.map(({ name }) => name)).toEqual(['a', 'b']));
    expect(listings).toBe(2);
});
