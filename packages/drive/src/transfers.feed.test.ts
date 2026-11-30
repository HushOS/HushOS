import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { FEED_RESTART, FEED_WINDOW_BYTES, type MemoryFile } from './transfers';
import { CHUNK, fakeFile, harness, node, settle } from './transfers.harness';
import { UploadFeed } from './upload-feed';

/*
 * A result fed to its upload as it is made (an extracted file too large to hold): its bytes reach
 * the store exactly, in order; the page and the worker hold at most a window of them, each piece
 * let go of once the store has it; the last part waits for the producer to say every byte checked
 * out; and a feed that ends short, runs long or fails never completes an upload. The fake worker
 * and API of transfers.harness.ts, no crypto.
 */

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

/* `size` bytes whose every chunk starts with its own number, so one swapped or read twice shows. */
function content(size: number) {
    const bytes = new Uint8Array(size);
    for (let i = 0; i < size; i++) bytes[i] = (i * 31 + 7) & 0xff;
    for (let start = 0; start + 4 <= size; start += CHUNK)
        new DataView(bytes.buffer).setUint32(start, start / CHUNK + 1, false);
    return bytes;
}

function fed(size: number) {
    const feed = new UploadFeed(size);
    const file: MemoryFile = {
        kind: 'memory',
        name: 'big.bin',
        size,
        type: '',
        lastModified: 1_000,
        parts: [],
        feed,
    };
    // What the producer still counts as held: pushed and not yet released.
    const count = { pushed: 0, released: 0, peak: 0 };
    const push = (bytes: Uint8Array) => {
        count.pushed += bytes.byteLength;
        count.peak = Math.max(count.peak, count.pushed - count.released);
        const length = bytes.byteLength;
        let given = false;
        return feed.push(bytes, () => {
            // Released once, never twice.
            expect(given).toBe(false);
            given = true;
            count.released += length;
        });
    };
    return { feed, file, count, push };
}

/* Each piece pushed in turn, the next only once the upload took the last, as the extraction does. */
async function produce(
    push: (bytes: Uint8Array) => Promise<void>,
    bytes: Uint8Array,
    piece = CHUNK,
) {
    for (let at = 0; at < bytes.length; at += piece) await push(bytes.slice(at, at + piece));
}

function sentBytes(h: ReturnType<typeof harness>, size: number) {
    const sourceId = [...h.readChunks.keys()][0]!.split(':')[0]!;
    const sent = new Uint8Array(size);
    for (let index = 0; index * CHUNK < size; index++) {
        const chunk = h.readChunks.get(`${sourceId}:${index}`);
        if (chunk) sent.set(chunk, index * CHUNK);
    }
    return sent;
}

describe('a fed upload', () => {
    test('sends the bytes exactly, holding no more than its window, each piece let go of once stored', async () => {
        const h = harness();
        const size = 9 * CHUNK + 100;
        const bytes = content(size);
        const { feed, file, count, push } = fed(size);
        const [id] = h.manager.enqueue([
            { file, parent: node('root', null), origin: 'result', produced: {} },
        ]);
        const producing = produce(push, bytes).then(() => feed.end());
        for (let i = 0; i < 20 && h.item(id!).status !== 'done'; i++) await settle(1_000);
        await producing;
        expect(h.item(id!).status).toBe('done');
        expect(h.server.completed).toHaveLength(1);
        expect(h.server.completed[0]!.parts).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
        expect(Buffer.compare(sentBytes(h, size), bytes)).toBe(0);
        // Never the whole file held: the worker's window, and one piece waiting on the page.
        expect(h.peakStreamed()).toBeLessThanOrEqual(FEED_WINDOW_BYTES);
        expect(count.peak).toBeLessThanOrEqual(FEED_WINDOW_BYTES + CHUNK);
        expect(count.peak).toBeLessThan(size);
        // Every piece let go of, here and in the worker.
        expect(count.released).toBe(size);
        expect(h.streams.size).toBe(0);
    });

    test('keeps the last part back until the producer ends, and a failure then completes nothing', async () => {
        const h = harness();
        const size = 3 * CHUNK + 5;
        const bytes = content(size);
        const { feed, file, count, push } = fed(size);
        const [id] = h.manager.enqueue([
            { file, parent: node('root', null), origin: 'result', produced: {} },
        ]);
        // Every byte came, but the producer never said they checked out (an entry's CRC still unread).
        void produce(push, bytes).catch(() => {});
        await settle(5_000);
        expect(h.item(id!).status).toBe('uploading');
        const sourceId = [...h.readChunks.keys()][0]!.split(':')[0]!;
        expect(h.readChunks.has(`${sourceId}:3`)).toBe(false);
        expect(h.server.completed).toHaveLength(0);
        // Its CRC failed: the upload fails with the producer's words, and its reservation goes when its run cancels it.
        feed.fail(new Error('This archive is damaged, or isn’t something HushOS can read.'));
        await settle(1_000);
        expect(h.item(id!).status).toBe('failed');
        expect(h.item(id!).error).toBe(
            'This archive is damaged, or isn’t something HushOS can read.',
        );
        await h.manager.cancel(id!);
        await settle(1_000);
        expect(h.server.completed).toHaveLength(0);
        expect(h.server.aborted).toHaveLength(1);
        expect(count.released).toBe(count.pushed);
    });

    test('a feed that ends short, or runs past its size, fails its upload with nothing completed', async () => {
        for (const lie of ['short', 'long'] as const) {
            const h = harness();
            const size = 2 * CHUNK + 9;
            const real = content(lie === 'short' ? size - 1 : size + 1);
            const { feed, file, count, push } = fed(size);
            const [id] = h.manager.enqueue([
                { file, parent: node('root', null), origin: 'result', produced: {} },
            ]);
            const producing = produce(push, real).then(
                () => feed.end(),
                (error: Error) => error,
            );
            await settle(5_000);
            const refused = await producing;
            expect(h.item(id!).status, lie).toBe('failed');
            expect(h.item(id!).error, lie).toMatch(
                lie === 'short' ? 'Fewer bytes came' : 'More bytes came',
            );
            if (lie === 'long') expect(refused).toBeInstanceOf(Error);
            await h.manager.cancel(id!);
            await settle(1_000);
            expect(h.server.completed, lie).toHaveLength(0);
            expect(count.released, lie).toBe(count.pushed);
        }
    });

    test('one that would have to start over after letting bytes go fails, never sent again', async () => {
        let refuse = false;
        const h = harness({
            send: async (_objectId, index) =>
                refuse && index > 0
                    ? { ok: false, status: 500, retryable: false, message: 'Refused.' }
                    : { ok: true, etag: `etag-${index}`, bytes: CHUNK + 16 },
        });
        const size = 3 * CHUNK;
        const { feed, file, push } = fed(size);
        const [id] = h.manager.enqueue([
            { file, parent: node('root', null), origin: 'result', produced: {} },
        ]);
        void push(content(CHUNK));
        await settle(2_000);
        refuse = true;
        // Ended only once every piece was taken: ended early, it would fail short, not refused.
        void produce(push, content(2 * CHUNK)).then(
            () => feed.end(),
            () => {},
        );
        await settle(2_000);
        expect(h.item(id!).status).toBe('failed');
        expect(h.item(id!).error).toBe('Refused.');
        // The store has dropped the upload: a retry would start over, from bytes let go of.
        const uploadId = h.server.begins.length ? [...h.server.uploads.keys()][0]! : '';
        h.server.uploads.get(uploadId)!.status = 'aborted';
        refuse = false;
        await h.manager.retry(id!);
        await settle(2_000);
        expect(h.item(id!).status).toBe('failed');
        expect(h.item(id!).error).toBe(FEED_RESTART);
        expect(h.server.begins).toHaveLength(1);
        expect(h.server.completed).toHaveLength(0);
    });

    test('sends each part once, however many pieces come while its address is still being fetched', async () => {
        // One address with the begin; the rest from a lookup that takes a while, as one past the first 64 does.
        const sent = new Map<number, number>();
        let release!: () => void;
        const held = new Promise<void>((resolve) => (release = resolve));
        const h = harness({
            firstUrls: 1,
            urlsHold: () => held,
            send: async (_objectId, index) => {
                sent.set(index, (sent.get(index) ?? 0) + 1);
                return { ok: true, etag: `etag-${index}`, bytes: CHUNK + 16 };
            },
        });
        const size = 3 * CHUNK;
        const bytes = content(size);
        const { feed, file, push } = fed(size);
        const [id] = h.manager.enqueue([
            { file, parent: node('root', null), origin: 'result', produced: {} },
        ]);
        // Every piece comes, each scheduling again, while the lookup for parts 2 and 3 waits.
        const producing = produce(push, bytes).then(() => feed.end());
        await settle(2_000);
        release();
        await producing;
        for (let i = 0; i < 10 && h.item(id!).status !== 'done'; i++) await settle(1_000);
        expect(h.item(id!).status).toBe('done');
        expect([...sent.entries()].sort(([a], [b]) => a - b)).toEqual([
            [0, 1],
            [1, 1],
            [2, 1],
        ]);
        expect(h.server.completed[0]!.parts).toEqual([1, 2, 3]);
    });

    test('a part let go of because its upload paused while its address was fetched frees its slot for another upload', async () => {
        let release!: () => void;
        const held = new Promise<void>((resolve) => (release = resolve));
        const sent: string[] = [];
        // No address comes with a begin: every part looks one up, and the look waits.
        const h = harness({
            firstUrls: 0,
            urlsHold: () => held,
            send: async (objectId, index) => {
                sent.push(`${objectId}:${index}`);
                return { ok: true, etag: `etag-${index}`, bytes: CHUNK + 16 };
            },
        });
        const [a] = h.manager.enqueue([
            { file: fakeFile(3 * CHUNK, 'a.bin'), parent: node('root', null) },
        ]);
        await settle(1_000);
        const [b] = h.manager.enqueue([
            { file: fakeFile(CHUNK, 'b.bin'), parent: node('root', null) },
        ]);
        await settle(1_000);
        // A holds every part slot, each part waiting for its address; B is ready and waits for a slot.
        expect(h.item(a!).status).toBe('uploading');
        expect(h.item(b!).status).toBe('uploading');
        await h.manager.pause(a!);
        release();
        for (let i = 0; i < 10 && h.item(b!).status !== 'done'; i++) await settle(1_000);
        expect(h.item(b!).status).toBe('done');
        expect(h.item(a!).status).toBe('paused');
    });

    test('a stored piece is given back only once the worker says it let go of it, and a refused trim gives back nothing', async () => {
        for (const answer of ['confirmed', 'refused'] as const) {
            let settleTrim!: (ok: boolean) => void;
            const h = harness({
                trimAnswer: () =>
                    new Promise<void>((resolve, reject) => {
                        settleTrim = (ok) =>
                            ok ? resolve() : reject(new Error('No such source.'));
                    }),
            });
            const size = 6 * CHUNK;
            const { feed, file, count, push } = fed(size);
            const [id] = h.manager.enqueue([
                { file, parent: node('root', null), origin: 'result', produced: {} },
            ]);
            void produce(push, content(size)).then(
                () => feed.end(),
                () => {},
            );
            await settle(2_000);
            // Parts landed, their trim asked for and not answered: nothing given back yet.
            expect(h.item(id!).partsDone, answer).toBeGreaterThan(0);
            expect(count.released, answer).toBe(0);
            if (answer === 'confirmed') {
                settleTrim(true);
                await settle(100);
                expect(count.released).toBeGreaterThanOrEqual(CHUNK);
                await h.manager.cancel(id!);
                continue;
            }
            settleTrim(false);
            await settle(100);
            // Refused: the upload fails, and no piece the worker may still hold was given back.
            expect(h.item(id!).status).toBe('failed');
            expect(h.item(id!).error).toBe('No such source.');
            expect(count.released).toBe(count.pushed - feed.holding);
            expect(feed.holding).toBeGreaterThan(0);
            await h.manager.cancel(id!);
        }
    });

    test('a whole file pushed as one piece as large as the window still drains and completes', async () => {
        const h = harness();
        const size = FEED_WINDOW_BYTES;
        const bytes = content(size);
        const { feed, file, count, push } = fed(size);
        const [id] = h.manager.enqueue([
            { file, parent: node('root', null), origin: 'result', produced: {} },
        ]);
        const producing = push(bytes).then(() => feed.end());
        for (let i = 0; i < 20 && h.item(id!).status !== 'done'; i++) await settle(1_000);
        await producing;
        expect(h.item(id!).status).toBe('done');
        expect(h.server.completed[0]!.parts).toEqual([1, 2, 3, 4]);
        expect(Buffer.compare(sentBytes(h, size), content(size))).toBe(0);
        expect(h.peakStreamed()).toBeLessThanOrEqual(FEED_WINDOW_BYTES);
        // The one piece let go of once, after its last chunk was stored.
        expect(count.released).toBe(size);
        expect(h.streams.size).toBe(0);
    });

    test('pieces that are views onto one buffer each arrive whole: the second is not detached by the first', async () => {
        const h = harness();
        const size = 2 * CHUNK;
        const bytes = content(size);
        const { feed, file, push } = fed(size);
        const [id] = h.manager.enqueue([
            { file, parent: node('root', null), origin: 'result', produced: {} },
        ]);
        // Two views of one allocation, as a producer cutting one buffer into pieces makes.
        const producing = push(bytes.subarray(0, CHUNK))
            .then(() => push(bytes.subarray(CHUNK)))
            .then(() => feed.end());
        for (let i = 0; i < 10 && h.item(id!).status !== 'done'; i++) await settle(1_000);
        await producing;
        expect(h.item(id!).status).toBe('done');
        expect(Buffer.compare(sentBytes(h, size), content(size))).toBe(0);
    });
});
