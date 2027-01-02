import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { encryptSignedChunk, encryptSignedThumbnail } from './drive/content-v4';
import { CHUNK_SIZE } from './drive/drive';
import { opensUnder } from './drive/ring';
import { concat, sessionOfFiles, withAChange, type SignedFile } from './testing';
import { NO_HASHES } from './protocol';

/*
 * Files in suite 4, read in the worker: each stored piece is held to the list its writer signed before it is opened,
 * however the server cut the file, and what isn't the writer's is shown to nobody.
 */
const WEBP = new Uint8Array(1200).fill(7);

/* What the store has, by address, and how it was asked. */
const store = new Map<string, Uint8Array>();
let asked: { url: string; init: RequestInit }[] = [];
beforeEach(() => {
    store.clear();
    asked = [];
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
        asked.push({ url, init });
        const [start, end] = (init.headers as { Range: string }).Range.slice('bytes='.length)
            .split('-')
            .map(Number) as [number, number];
        const bytes = store.get(url);
        return bytes
            ? new Response(bytes.slice(start, end + 1), { status: 206 })
            : new Response(null, { status: 403 });
    });
});
afterEach(() => void vi.unstubAllGlobals());

async function opened() {
    const files = await sessionOfFiles();
    const { call, at } = files;
    /* As the server has the file: in these pieces, with one address each. */
    const put = (file: SignedFile, object = file.object, ...cut: number[]) => {
        const address = file.cut(...cut);
        for (const { url, from, bytes } of address.pieces)
            store.set(url, object.slice(Number(from), Number(from) + Number(bytes)));
        return address;
    };
    const open = (file: SignedFile, hashes?: string) =>
        call('driveDownloadOpen', { reader: 'viewer', ...at(file), ...(hashes && { hashes }) });
    const chunk = (address: ReturnType<typeof put>, index: number, hash?: true) =>
        call('driveDownloadChunk', { reader: 'viewer', index, ...address, ...(hash && { hash }) });
    return { ...files, put, open, chunk };
}
const changed = (file: SignedFile, chunk: number, by = 9) =>
    withAChange(file.object, chunk * (CHUNK_SIZE + 16) + by);
const isDamaged = { ok: false, damaged: true };

describe('a file of several pieces', () => {
    test.each([
        ['in one', []],
        ['cut behind the first chunk', [1]],
        ['cut behind each', [1, 1]],
    ])('is read whole, stored %s, and its thumbnail', async (_, cut) => {
        const { call, make, at, put, open, chunk } = await opened();
        const file = await make(2 * CHUNK_SIZE + 5000, WEBP);
        const address = put(file, file.object, ...cut);
        expect(await open(file, file.hashes)).toMatchObject({ chunkCount: 3, listed: true });
        const read: number[] = [];
        for (let index = 0; index < 3; index++) {
            const { plaintext } = (await chunk(address, index)) as { plaintext: Uint8Array };
            read.push(plaintext.length);
            expect(
                plaintext.every((byte, n) => byte === (((index * CHUNK_SIZE + n) * 31) & 0xff)),
            ).toBe(true);
        }
        expect(read).toEqual([CHUNK_SIZE, CHUNK_SIZE, 5000]);
        expect(new Set(asked.map(({ url }) => url)).size).toBe(cut.length + 1);
        const thumbnail = await call('driveThumbnailFetch', { ...at(file), ...address });
        expect(thumbnail).toEqual({ plaintext: WEBP });
    });

    test('a changed byte is never shown, and a second look asks the store itself', async () => {
        const { make, put, open, chunk } = await opened();
        const file = await make(CHUNK_SIZE + 5000);
        await open(file, file.hashes);
        const address = put(file, changed(file, 1), 1);
        expect(await chunk(address, 0)).toMatchObject({ ok: true });
        expect(await chunk(address, 1)).toMatchObject(isDamaged);
        put(file, file.object, 1);
        expect(await chunk(address, 1)).toMatchObject({ ok: true });
        expect(asked.map(({ init }) => init.cache)).toEqual(Array(3).fill('no-store'));
    });

    test('a piece of another place, or another one sealed with the file’s own key, isn’t its writer’s', async () => {
        const { make, put, open, chunk } = await opened();
        const file = await make(2 * CHUNK_SIZE + 5000);
        await open(file, file.hashes);
        const [first, second, last] = file.chunks as [Uint8Array, Uint8Array, Uint8Array];
        const { content } = file;
        // As somebody can make it who may read the file: it opens, and nobody signed it.
        const theirs = await encryptSignedChunk(
            new Uint8Array(CHUNK_SIZE),
            content.contentKey,
            content.contentNonce,
            { ...content, index: 1, chunkCount: 3 },
        );
        const swapped = concat(second, first, last);
        const address = put(file, swapped);
        expect(await chunk(address, 0)).toMatchObject(isDamaged);
        put(file, concat(first, theirs, last));
        expect(await chunk(address, 1)).toMatchObject(isDamaged);
        expect(await chunk(address, 0)).toMatchObject({ ok: true });
    });

    test('a store that sends too little, or nothing, says nothing about the file', async () => {
        const { make, put, open, chunk } = await opened();
        const file = await make(CHUNK_SIZE + 5000);
        await open(file, file.hashes);
        const address = put(file, file.object.slice(0, -1));
        expect(await chunk(address, 1)).toMatchObject({ ok: false, retryable: true });
        expect(await chunk(address, 1)).not.toHaveProperty('damaged');
        store.clear();
        expect(await chunk(address, 1)).toMatchObject({ ok: false, status: 403 });
        expect(await chunk(address, 1)).not.toHaveProperty('damaged');
    });

    test('pieces that aren’t the file’s are read from nowhere', async () => {
        const { call, make, at, put, open } = await opened();
        const file = await make(2 * CHUNK_SIZE + 5000, WEBP);
        await open(file, file.hashes);
        const { pieces } = put(file, file.object, 1);
        for (const wrong of [[], [pieces[1]!], [pieces[0]!], [pieces[1]!, pieces[0]!]]) {
            const words = 'HushOS answered with something this app can’t read.';
            await expect(
                call('driveDownloadChunk', { reader: 'viewer', index: 0, pieces: wrong }),
            ).rejects.toThrow(words);
            await expect(
                call('driveThumbnailFetch', { ...at(file), pieces: wrong }),
            ).rejects.toThrow(words);
        }
        expect(asked).toEqual([]);
    });
});

test('a row that doesn’t say what the file’s writer signed opens nothing, and says nothing of the file', async () => {
    const { call, make, at } = await opened();
    const file = await make(5000);
    const { version, ...of } = at(file);
    for (const contentRoot of [null, undefined])
        await expect(
            call('driveDownloadOpen', {
                ...of,
                reader: 'viewer',
                version: { ...version, contentRoot },
            }),
        ).rejects.toThrow('HushOS answered with something this app can’t read.');
});

test('a record of another suite’s length names no key of the file: that is no answer, not “under none of them”', async () => {
    const { make, at } = await opened();
    const { version, ...of } = at(await make(5000));
    const short = { ...version, contentKeyEnvelope: 'A'.repeat(112) };
    await expect(opensUnder(of, short, new Uint8Array(32))).rejects.toThrow('Invalid file record.');
    expect(await opensUnder(of, version, new Uint8Array(32))).toBe(false);
});

describe('without the list', () => {
    test('a file of several chunks isn’t read, nor with one that isn’t what was signed', async () => {
        const { make, put, open, chunk } = await opened();
        const file = await make(CHUNK_SIZE + 5000);
        const other = await make(CHUNK_SIZE + 5000);
        const address = put(file);
        for (const hashes of [undefined, other.hashes, file.hashes.slice(0, 43), 'no list']) {
            expect(await open(file, hashes)).toMatchObject({ listed: false });
            await expect(chunk(address, 0)).rejects.toThrow(NO_HASHES);
        }
    });

    test('it is made of the whole file, and then the file is read', async () => {
        const { make, put, open, chunk } = await opened();
        const file = await make(2 * CHUNK_SIZE + 5000);
        await open(file);
        const address = put(file, file.object, 2);
        for (const index of [2, 0])
            expect(await chunk(address, index, true)).toMatchObject({ ok: true });
        // Until the last of them was heard there is nothing to hold a chunk to.
        await expect(chunk(address, 0)).rejects.toThrow(NO_HASHES);
        expect(await chunk(address, 1, true)).toMatchObject({ ok: true });
        const { plaintext } = (await chunk(address, 2)) as { plaintext: Uint8Array };
        expect(plaintext.length).toBe(5000);
        // And it holds as any other does.
        put(file, changed(file, 0), 2);
        expect(await chunk(address, 0)).toMatchObject(isDamaged);
    });

    test('made of a file with a changed byte it isn’t what was signed, and nothing opens', async () => {
        const { make, put, open, chunk } = await opened();
        const file = await make(CHUNK_SIZE + 5000);
        await open(file);
        const address = put(file, changed(file, 0));
        expect(await chunk(address, 0, true)).toMatchObject({ ok: true });
        expect(await chunk(address, 1, true)).toMatchObject(isDamaged);
        await expect(chunk(address, 1)).rejects.toThrow(NO_HASHES);
    });

    test('made once, it serves whoever opens the file again, and no other file, until the session ends', async () => {
        const { make, put, open, chunk, session } = await opened();
        const [file, other] = [await make(CHUNK_SIZE + 5000), await make(CHUNK_SIZE + 5000)];
        await open(file);
        const address = put(file);
        for (const index of [0, 1]) await chunk(address, index, true);
        expect(await open(file)).toMatchObject({ listed: true });
        expect(await chunk(address, 0)).toMatchObject({ ok: true });
        expect(await open(other)).toMatchObject({ listed: false });
        // Another file under this one's root is no more this file than before.
        expect(await open({ ...other, root: file.root })).toMatchObject({ listed: false });
        session.reset();
        const again = await opened();
        expect(await again.open(await again.make(CHUNK_SIZE + 5000))).toMatchObject({
            listed: false,
        });
    });

    test('a file of one chunk is hashed from what was fetched, once', async () => {
        const { make, put, open, chunk } = await opened();
        const file = await make(5000, WEBP);
        expect(await open(file)).toMatchObject({ chunkCount: 1, listed: true });
        const address = put(file, changed(file, 0));
        expect(await chunk(address, 0)).toMatchObject(isDamaged);
        put(file);
        expect(await chunk(address, 0)).toMatchObject({ ok: true });
        expect(asked).toHaveLength(2);
    });
});

test('a chunk that is as its writer stored it and doesn’t open isn’t said to have been changed', async () => {
    const { make, put, open, chunk } = await opened();
    const file = await make(CHUNK_SIZE + 5000);
    const contentKey = crypto.getRandomValues(new Uint8Array(32));
    await open({ ...file, ...(await file.withRecord({ contentKey })) }, file.hashes);
    await expect(chunk(put(file), 0)).rejects.toThrow('could not be decrypted');
    await open({ ...file, ...(await file.withRecord({ contentKey })) }, file.hashes);
    expect(await chunk(put(file, changed(file, 0)), 0)).toMatchObject(isDamaged);
});

test('a thumbnail is held to its hash, fresh and as this device kept it', async () => {
    const { call, make, at, put } = await opened();
    const file = await make(5000, WEBP);
    const fetched = (await call('driveThumbnailFetch', {
        ...at(file),
        keep: true,
        ...put(file),
    })) as {
        sealed: Uint8Array;
    };
    const kept = (url: Uint8Array) => call('driveThumbnailFetch', { ...at(file), url });
    expect(await kept(fetched.sealed.slice())).toEqual({ plaintext: WEBP });
    const { content } = file;
    const { sealed: theirs } = await encryptSignedThumbnail(
        new Uint8Array(WEBP.length).fill(9),
        content.contentKey,
        content.contentNonce,
        content,
    );
    const object = concat(file.object.slice(0, -theirs.length), theirs);
    for (const wrong of [withAChange(file.object, file.object.length - 9), object]) {
        await expect(
            call('driveThumbnailFetch', { ...at(file), ...put(file, wrong) }),
        ).rejects.toThrow('thumbnail could not be decrypted');
        await expect(kept(wrong)).rejects.toThrow('thumbnail could not be decrypted');
    }
});

test('a key change carries the file over whole: its record opens, its list holds, and so does its thumbnail', async () => {
    const { call, make, at, put, row, userId } = await opened();
    const file = await make(CHUNK_SIZE + 5000, WEBP);
    const { version, contentNonce, ...of } = at(file);
    const { nodes } = await call('driveRotateNodes', {
        workspaceId: of.workspaceId,
        targetEpoch: 9,
        granterUserId: userId,
        signers: {},
        nodes: [
            {
                ...row,
                kind: 'file',
                wrappedParentKeyEpoch: 1,
                metadataSigner: userId,
                // Nobody signed it, which holds no key change up: whatever is there is sealed again as it is.
                versions: [{ ...version, signer: null, signature: null }],
                shares: [],
                links: [],
            },
        ],
    });
    const [node] = nodes;
    if (!node || 'error' in node) throw new Error(node?.error);
    const { keyEnvelope, metadataEnvelope } = node;
    const sealed = { ...row, keyEpoch: 9, keyEnvelope, metadataEnvelope };
    await call('driveOpenNodes', { workspaceId: of.workspaceId, nodes: [sealed] });
    const { contentKeyEnvelope, signature } = node.versions[0]!;
    expect(signature).toBeTruthy();
    expect(contentKeyEnvelope).not.toBe(version.contentKeyEnvelope);
    const now = { ...of, contentNonce, version: { ...version, contentKeyEnvelope } };
    const opening = { ...now, reader: 'viewer', hashes: file.hashes };
    expect(await call('driveDownloadOpen', opening)).toMatchObject({ listed: true });
    const address = put(file);
    for (const index of [0, 1])
        expect(
            await call('driveDownloadChunk', { reader: 'viewer', index, ...address }),
        ).toMatchObject({ ok: true });
    expect(await call('driveThumbnailFetch', { ...now, ...address })).toEqual({ plaintext: WEBP });
});
