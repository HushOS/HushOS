import type { CryptoRequests, CryptoResults } from '@hushos/crypto';
import { CHUNK_SIZE } from '@hushos/crypto/drive';
import { KEY_UNOPENED, NO_HASHES } from '@hushos/crypto/protocol';
import { sessionOfFiles, withAChange, type SignedFile } from '@hushos/crypto/testing';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { DriveApiError, type AddressView, type DriveApi } from './api';
import type { DriveNode, Rpc } from './client';
import { createDownloadManager, type DownloadManagerOptions } from './downloads';
import { createReach } from './reach';

/*
 * Files in suite 4 from the address to the bytes a reader gets, the worker being the real one: what is asked of the
 * server and the store, and what is said where the bytes aren't what their writer stored.
 */
type Files = Awaited<ReturnType<typeof sessionOfFiles>>;
let files: Files;
/* How the store answers, by address: bytes, or a status. The first of several answers the first read. */
const store = new Map<string, (Uint8Array | number)[]>();
let read: string[] = [];
beforeEach(async () => {
    files = await sessionOfFiles();
    store.clear();
    read = [];
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
        const range = (init.headers as { Range: string }).Range.slice('bytes='.length);
        read.push(`${url.split('/').slice(4).join('/')} ${range}`);
        const [start, end] = range.split('-').map(Number) as [number, number];
        const answers = store.get(url) ?? [403];
        const answer = answers.length > 1 ? answers.shift()! : answers[0]!;
        return typeof answer === 'number'
            ? new Response(null, { status: answer })
            : new Response(answer.slice(start, end + 1), { status: 206 });
    });
});
afterEach(() => void vi.unstubAllGlobals());

/* The file as the store has it, in these pieces under this name; the later ones answer later reads. */
function put(file: SignedFile, name: string, cut: number[] = [], ...objects: Uint8Array[]) {
    const pieces = file.cut(...cut).pieces.map((piece, at) => {
        const url = `https://store/object/${name}/${at}`;
        const [from, bytes] = [Number(piece.from), Number(piece.bytes)];
        const some = (objects.length ? objects : [file.object]).map((object) =>
            object.slice(from, from + bytes),
        );
        store.set(url, some);
        return { ...piece, url };
    });
    return { pieces };
}
function nodeOf(file: SignedFile, patch: Partial<DriveNode['currentVersion'] & object> = {}) {
    const { version, contentNonce } = files.at(file);
    const { plaintextSize, thumbnailBytes } = file.content;
    return {
        id: files.at(file).nodeId,
        workspaceId: files.at(file).workspaceId,
        parentId: 'folder',
        kind: 'file',
        name: 'film.mp4',
        keyEpoch: 1,
        integrity: null,
        metadata: null,
        updatedAt: '2027-01-02T00:00:00.000Z',
        currentVersion: {
            ...version,
            contentNonce,
            status: 'ready',
            objectStatus: 'ready',
            chunkSize: CHUNK_SIZE,
            chunkCount: file.chunks.length,
            ciphertextSize: String(file.object.length),
            ...patch,
        },
        content: { plaintextSize, thumbnailBytes },
    } as unknown as DriveNode;
}

/* `answers`: what the server says of the file's address, one after the other, the last again and again. */
function engine(
    answers: (AddressView & { lasts?: number; takes?: number })[],
    options: Partial<DownloadManagerOptions> = {},
    batch?: (AddressView & { versionId: string })[],
) {
    const asked: unknown[][] = [];
    const until = (lasts = 3600_000) => new Date(Date.now() + lasts).toISOString();
    const api = {
        downloadUrl: async (...input: unknown[]) => {
            asked.push(input);
            const {
                lasts,
                takes = 0,
                ...given
            } = answers.length > 1 ? answers.shift()! : answers[0]!;
            if (takes) await new Promise((resolve) => setTimeout(resolve, takes));
            // As the server does: the list, or why there is none, only for who asks for it.
            const { hashes, hashesLeftOut, ...address } = given as {
                hashes?: string;
                hashesLeftOut?: string;
            };
            const list = { ...(hashes && { hashes }), ...(hashesLeftOut && { hashesLeftOut }) };
            const answer = input[2] ? { ...address, ...list } : address;
            return { ...answer, urlExpiresAt: until(lasts), node: {}, version: {} };
        },
        downloadUrls: async (...input: unknown[]) => {
            asked.push(input);
            if (!batch) throw new DriveApiError('No batch.', 'unavailable', 503);
            return { urls: batch, urlExpiresAt: until() };
        },
    } as unknown as DriveApi;
    const sink = { bytes: 0, log: [] as string[] };
    const manager = createDownloadManager({
        rpc: (<K extends keyof CryptoRequests>(
            operation: K,
            input: CryptoRequests[K],
            { onProgress }: { onProgress?: (value: unknown) => void } = {},
        ) =>
            files.call(operation, input, { progress: onProgress }) as Promise<
                CryptoResults[K]
            >) as Rpc,
        api,
        openSink: async () => ({
            write: async (chunk) => void (sink.bytes += chunk.length),
            close: async () => void sink.log.push('close'),
            abort: async () => void sink.log.push('abort'),
        }),
        listFolder: async () => ({ children: [] }) as never,
        ensureOpen: async () => {},
        reach: createReach({ ask: async () => true }),
        maxAttempts: 2,
        ...options,
    });
    return { manager, asked, sink };
}
const wholeOf = (size: number) => Uint8Array.from({ length: size }, (_, at) => (at * 31) & 0xff);
const isSame = (a: Uint8Array, b: Uint8Array) => Buffer.from(a).equals(Buffer.from(b));
const SIZE = 2 * CHUNK_SIZE + 5000;
const chunkAt = (index: number) => `${index * (CHUNK_SIZE + 16)}-`;
async function ended(manager: ReturnType<typeof engine>['manager'], id: string) {
    await vi.waitFor(() => expect(manager.getState().downloads[0]!.status).toMatch(/done|failed/), {
        timeout: 20_000,
    });
    return manager.getState().downloads.find((each) => each.id === id)!;
}

describe('a file in suite 4', () => {
    test('its list is asked for once, with the address, and a new address may cut it otherwise', async () => {
        const file = await files.make(SIZE);
        const first = put(file, 'first', [1]);
        const { manager, asked } = engine([
            // Good for this moment only: each later chunk asks for a new one.
            { ...first, hashes: file.hashes, lasts: 1000 },
            put(file, 'second', [2]),
        ]);
        const reader = manager.openReader(nodeOf(file));
        const at = CHUNK_SIZE - 10;
        const got = await reader.read(at, CHUNK_SIZE + 20);
        expect(isSame(got, wholeOf(SIZE).slice(at, at + CHUNK_SIZE + 20))).toBe(true);
        const { workspaceId, version } = files.at(file);
        expect(asked).toEqual([
            [workspaceId, version.id, true],
            [workspaceId, version.id],
        ]);
        expect(read.every((each) => each.startsWith('second/'))).toBe(true);
        await reader.close();
    });

    test('a file of one chunk is read by its address alone', async () => {
        const file = await files.make(5000);
        const { manager, asked } = engine([put(file, 'small')]);
        const got = await manager.openReader(nodeOf(file)).read(0, 5000);
        expect(isSame(got, wholeOf(5000))).toBe(true);
        expect(asked).toEqual([[files.at(file).workspaceId, files.at(file).version.id]]);
        expect(read).toHaveLength(1);
    });

    test('a tool that asks for the end first gets the list too, and the padding', async () => {
        // The thumbnail and the padding need a third chunk, which holds nothing of the file.
        const size = 2 * CHUNK_SIZE - 100;
        const file = await files.make(size, new Uint8Array(1200));
        expect(file.chunks).toHaveLength(3);
        // The padding is asked for while the folder is still being opened.
        const ensureOpen = () => new Promise<void>((resolve) => setTimeout(resolve, 50));
        const answer = { ...put(file, 'padded', [2]), hashes: file.hashes, takes: 100 };
        const { manager } = engine([answer], { ensureOpen });
        const reader = manager.openReader(nodeOf(file), 2, { tool: true });
        const got = await reader.read(size - 50, 50);
        expect(isSame(got, wholeOf(size).slice(-50))).toBe(true);
        await reader.drain!();
        expect(read.some((each) => each.startsWith('padded/1 0-'))).toBe(true);
        await reader.close();
    });
});

describe('bytes that aren’t what was saved', () => {
    const changed = (file: SignedFile) => withAChange(file.object, CHUNK_SIZE + 16 + 9);

    test('are fetched once more, and a good answer is all there is to it', async () => {
        const file = await files.make(SIZE);
        const savedBy = vi.fn(async () => 'Maya');
        const address = put(file, 'film', [], changed(file), file.object);
        const { manager } = engine([{ ...address, hashes: file.hashes }], { savedBy });
        const got = await manager.openReader(nodeOf(file)).read(CHUNK_SIZE, 100);
        expect(isSame(got, wholeOf(SIZE).slice(CHUNK_SIZE, CHUNK_SIZE + 100))).toBe(true);
        expect(read.filter((each) => each.includes(` ${chunkAt(1)}`))).toHaveLength(2);
        expect(savedBy).not.toHaveBeenCalled();
    });

    test.each([
        ['Maya', 'This file was changed or damaged after Maya saved it.'],
        [null, 'This file is damaged or was changed.'],
    ])('twice, and it is said, with %s', async (who, words) => {
        const file = await files.make(SIZE);
        const address = put(file, 'film', [], changed(file));
        const { manager } = engine([{ ...address, hashes: file.hashes }], {
            savedBy: async () => who,
        });
        await expect(manager.openReader(nodeOf(file)).read(CHUNK_SIZE, 100)).rejects.toThrow(
            new Error(words),
        );
        expect(read).toHaveLength(2);
    });

    test('who saved it is asked once for an open file, whichever pieces are changed, and every one says the same', async () => {
        const file = await files.make(SIZE);
        const twice = withAChange(changed(file), 2 * (CHUNK_SIZE + 16) + 9);
        const address = { ...put(file, 'film', [], twice), hashes: file.hashes };
        let tells = (_who: string | null) => {};
        const savedBy = vi.fn(() => new Promise<string | null>((done) => (tells = done)));
        const reader = engine([address], { savedBy }).manager.openReader(nodeOf(file));
        const words = (index: number) =>
            reader.read(index * CHUNK_SIZE, 10).catch((error: Error) => error.message);
        const both = [words(1), words(2)];
        await vi.waitFor(() => expect(read).toHaveLength(4));
        await vi.waitFor(() => expect(savedBy).toHaveBeenCalled());
        tells(null);
        const nobody = 'This file is damaged or was changed.';
        expect(await Promise.all(both)).toEqual([nobody, nobody]);
        expect(await words(1)).toBe(nobody);
        expect(savedBy).toHaveBeenCalledOnce();

        // Closed meanwhile, it says nothing of the file any more.
        const closed = engine([address], { savedBy }).manager.openReader(nodeOf(file));
        const said = closed.read(CHUNK_SIZE, 10).catch((error: Error) => error.message);
        await vi.waitFor(() => expect(savedBy).toHaveBeenCalledTimes(2));
        const over = closed.close();
        tells('Maya');
        expect(await said).not.toMatch(/Maya|damaged/);
        await over;
    });

    test('nobody is named where nobody can be asked who', async () => {
        const file = await files.make(5000);
        const savedBy = async () => Promise.reject(new Error('This device was locked.'));
        const { manager } = engine([put(file, 'small', [], withAChange(file.object, 9))], {
            savedBy,
        });
        await expect(manager.openReader(nodeOf(file)).read(0, 10)).rejects.toThrow(
            new Error('This file is damaged or was changed.'),
        );
    });

    test('once, and no answer after: the store’s words, and nothing about the file', async () => {
        const file = await files.make(SIZE);
        const savedBy = vi.fn(async () => 'Maya');
        const address = put(file, 'film', [], changed(file));
        store.get(address.pieces[0]!.url)!.push(400);
        const { manager } = engine([{ ...address, hashes: file.hashes }], { savedBy });
        await expect(manager.openReader(nodeOf(file)).read(CHUNK_SIZE, 100)).rejects.toThrow(
            new Error('The storage server answered 400.'),
        );
        expect(savedBy).not.toHaveBeenCalled();
    });

    test('a download ends there and is never saved as a whole file', async () => {
        const file = await files.make(SIZE);
        const address = put(file, 'film', [], changed(file));
        const { manager, sink } = engine([{ ...address, hashes: file.hashes }]);
        const item = await ended(manager, manager.download([nodeOf(file)])!);
        expect(item).toMatchObject({
            status: 'failed',
            error: 'This file is damaged or was changed.',
        });
        expect(sink).toEqual({ bytes: CHUNK_SIZE, log: ['abort'] });
    });
});

describe('a list nobody has', () => {
    const LEFT_OUT = { hashesLeftOut: 'none' } as const;
    test('what the app fetches by itself reads nothing of the file', async () => {
        const file = await files.make(SIZE);
        const { manager } = engine([{ ...put(file, 'film'), ...LEFT_OUT }]);
        await expect(manager.openReader(nodeOf(file)).read(0, 10)).rejects.toThrow(NO_HASHES);
        expect(read).toEqual([]);
    });

    test('a tool nobody asked for ends the same way, with the padding fetched beside it', async () => {
        const size = 2 * CHUNK_SIZE - 100;
        const file = await files.make(size, new Uint8Array(1200));
        const ensureOpen = () => new Promise<void>((resolve) => setTimeout(resolve, 50));
        const { manager } = engine([{ ...put(file, 'padded'), ...LEFT_OUT }], { ensureOpen });
        const reader = manager.openReader(nodeOf(file), 1, { tool: true });
        await expect(reader.read(size - 50, 50)).rejects.toThrow(NO_HASHES);
        await reader.drain!();
        await reader.close();
        // Nothing of the file itself, and the padding once.
        expect(read.map((each) => each.split(' ')[1]!.split('-')[0])).toEqual([
            chunkAt(2).slice(0, -1),
        ]);
    });

    test.each([
        ['none', () => ({}), LEFT_OUT],
        ['a word this app doesn’t know', () => ({}), { hashesLeftOut: 'later' as 'none' }],
        ['another file’s', (other: SignedFile) => ({ hashes: other.hashes }), {}],
    ])('a person who opens the file gets it all the same: %s', async (_, wrong, left) => {
        const [file, other] = [await files.make(SIZE), await files.make(SIZE)];
        const { manager, asked } = engine([{ ...put(file, 'film'), ...wrong(other), ...left }]);
        const reader = manager.openReader(nodeOf(file), 1, { asked: true });
        const seen: number[] = [];
        reader.watch!((fetched) => seen.push(fetched));
        const got = await reader.read(0, SIZE);
        expect(isSame(got, wholeOf(SIZE))).toBe(true);
        // Once over for the list, and once to be read; nobody is told that it is half there before it is read.
        expect(read).toHaveLength(6);
        expect(Math.max(...seen)).toBe(SIZE);
        expect(seen.every((fetched, at) => at === 0 || fetched >= seen[at - 1]!)).toBe(true);
        expect(asked).toHaveLength(1);
    });

    test('made for one reader, it is there for the next: the file isn’t read over for each of them', async () => {
        const file = await files.make(SIZE);
        const { manager } = engine([{ ...put(file, 'zip'), ...LEFT_OUT }]);
        const first = manager.openReader(nodeOf(file), 1, { asked: true });
        await first.read(0, 10);
        expect(read).toHaveLength(4);
        for (let fork = 0; fork < 3; fork++) {
            const reader = manager.openReader(nodeOf(file), 1, { tool: true, asked: true });
            await reader.read(0, 10);
            await reader.close();
        }
        expect(read).toHaveLength(7);
    });

    test('closed while it is made: the store’s answers aren’t waited for, and the key goes', async () => {
        const file = await files.make(SIZE);
        const ended: string[] = [];
        vi.stubGlobal(
            'fetch',
            (url: string, { signal }: RequestInit) =>
                new Promise((_, reject) =>
                    signal!.addEventListener('abort', () => {
                        ended.push(url);
                        reject(new DOMException('Aborted', 'AbortError'));
                    }),
                ),
        );
        const call = vi.spyOn(files, 'call');
        const { manager } = engine([{ ...put(file, 'film'), ...LEFT_OUT }]);
        const reader = manager.openReader(nodeOf(file), 1, { asked: true });
        const reading = reader.read(0, 10).catch((error: Error) => error.message);
        const chunks = () => call.mock.calls.filter(([what]) => what === 'driveDownloadChunk');
        await vi.waitFor(() => expect(chunks().length).toBeGreaterThan(0));
        await new Promise((resolve) => setTimeout(resolve, 50));
        await reader.close();
        expect(await reading).toEqual(expect.any(String));
        await vi.waitFor(() => expect(ended.length).toBe(chunks().length));
        const { reader: name } = chunks()[0]![1] as { reader: string };
        await expect(
            files.call('driveDownloadChunk', { reader: name, index: 0, ...put(file, 'film') }),
        ).rejects.toThrow('no longer open');
    });

    test('a download makes it, and one of a changed file says so without naming anybody', async () => {
        const file = await files.make(SIZE);
        const good = engine([{ ...put(file, 'film'), ...LEFT_OUT }]);
        const whole = await ended(good.manager, good.manager.download([nodeOf(file)])!);
        expect(whole.status).toBe('done');
        expect(good.sink).toEqual({ bytes: SIZE, log: ['close'] });
        read = [];
        const other = await files.make(SIZE);
        const address = put(other, 'changed', [], withAChange(other.object, 9));
        const bad = engine([{ ...address, ...LEFT_OUT }], { savedBy: async () => 'Maya' });
        const item = await ended(bad.manager, bad.manager.download([nodeOf(other)])!);
        expect(item.error).toBe('This file is damaged or was changed.');
        expect(bad.sink.bytes).toBe(0);
        expect(read).toHaveLength(3);
    });
});

test('a row read again after a key change opens the same stored bytes, never others put in their place', async () => {
    const [file, other] = [await files.make(5000), await files.make(5000)];
    const behind = nodeOf(file, { contentKeyEnvelope: other.envelope.replace(/.{4}$/, 'AAAA') });
    for (const [now, opens] of [
        [nodeOf(file), true],
        [nodeOf(file, { contentRoot: other.root }), false],
    ] as const) {
        const { manager } = engine([put(file, 'small')], { versionNow: async () => now });
        const read = manager.openReader(behind).read(0, 10);
        if (opens) expect(isSame(await read, wholeOf(5000).slice(0, 10))).toBe(true);
        else await expect(read).rejects.toThrow(KEY_UNOPENED);
    }
});

test('a zip asks for its files’ lists together, and alone for one that was left out', async () => {
    const file = await files.make(SIZE);
    const small = await files.make(5000);
    const { workspaceId, version } = files.at(file);
    const id = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
    const zip = (entries: AsyncIterable<{ input: ReadableStream<Uint8Array> }>) => ({
        size: null,
        stream: new ReadableStream<Uint8Array>({
            async start(controller) {
                for await (const { input } of entries)
                    for await (const bytes of input) controller.enqueue(bytes);
                controller.close();
            },
        }),
    });
    const nodes = [nodeOf(file), { ...nodeOf(small), id: id(4) }];
    const batch = [
        { versionId: version.id, ...put(file, 'film'), hashesLeftOut: 'ask-alone' as const },
    ];
    const alone = [{ ...put(file, 'film'), hashes: file.hashes }];
    const { manager, asked, sink } = engine(alone, { zip }, batch);
    const done = await ended(manager, manager.download([nodes[0]!, nodes[0]!], 'two')!);
    expect(done.error).toBeNull();
    expect(sink.bytes).toBe(2 * SIZE);
    expect(asked[0]).toEqual([workspaceId, [version.id, version.id], true]);
    // Each of them once by itself, and no file read whole only to make what the server has.
    expect(asked.slice(1)).toEqual(Array(2).fill([workspaceId, version.id, true]));
    expect(read).toHaveLength(6);
    // Files of one chunk need none, so nothing else is asked of the server than before.
    const few = engine([put(small, 'small')], { zip }, [
        { versionId: version.id, ...put(small, 'small') },
    ]);
    const other = await ended(few.manager, few.manager.download([nodes[1]!, nodes[1]!], 'two')!);
    expect(other.error).toBeNull();
    expect(few.asked).toEqual([[workspaceId, [version.id, version.id]]]);
    // One whose thumbnail or padding comes to a second chunk does, and is asked for with the others.
    const padded = await files.make(CHUNK_SIZE - 100, new Uint8Array(1200));
    expect(padded.chunks).toHaveLength(2);
    const node = nodeOf(padded);
    const two = engine([put(padded, 'padded')], { zip }, [
        { versionId: version.id, ...put(padded, 'padded'), hashes: padded.hashes },
    ]);
    const last = await ended(two.manager, two.manager.download([node, node], 'two')!);
    expect(last.error).toBeNull();
    expect(two.asked).toEqual([[workspaceId, [version.id, version.id], true]]);
});

test('pieces that aren’t the file’s say nothing about the file', async () => {
    const file = await files.make(SIZE);
    const { pieces } = put(file, 'film', [1]);
    const savedBy = vi.fn(async () => 'Maya');
    const { manager } = engine([{ pieces: pieces.slice(0, 1), hashes: file.hashes }], { savedBy });
    await expect(manager.openReader(nodeOf(file)).read(0, 10)).rejects.toThrow(
        'HushOS answered with something this app can’t read.',
    );
    expect(savedBy).not.toHaveBeenCalled();
    expect(read).toEqual([]);
});

test('a file as only a later app reads it: to update, and nothing is asked for', async () => {
    const file = await files.make(5000);
    const { manager, asked } = engine([put(file, 'small')]);
    for (const patch of [{ contentSuite: 5 }, { chunkSize: 2 * CHUNK_SIZE }]) {
        const node = { ...nodeOf(file, patch), content: null };
        expect(() => manager.openReader(node)).toThrow('Update HushOS to open this file.');
    }
    expect(asked).toEqual([]);
});
