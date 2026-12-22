import sodium from 'libsodium-wrappers';
import { describe, expect, it, vi } from 'vitest';
import { encode } from '../primitives/keys';
import { checkedHashes, chunkHash, contentRoot } from './content-root';
import {
    decryptSignedChunk,
    decryptSignedThumbnail,
    encryptSignedChunk,
    encryptSignedThumbnail,
    openSignedVersion,
    sealSignedVersion,
    signedContentLength,
    signedVersionContext,
} from './content-v4';
import {
    CHUNK_SIZE,
    chunkCount,
    chunkNonce,
    chunkPlaintextLength,
    decryptChunk,
    openVersion,
    rekeyEnvelope,
    seal,
} from './drive';

const workspaceId = '11111111-1111-4111-8111-111111111111';
const nodeId = '22222222-2222-4222-8222-222222222222';
const versionId = '33333333-3333-4333-8333-333333333333';
const objectId = '44444444-4444-4444-8444-444444444444';
const at = { workspaceId, nodeId, versionId, objectId };
const nodeKey = new Uint8Array(32).fill(1);
const contentKey = new Uint8Array(32).fill(2);
const contentNonce = new Uint8Array(16).fill(3);
const same = (one: Uint8Array, other: Uint8Array) => Buffer.compare(one, other) === 0;

/* A file as its writer stores it: the parts, their hashes, the root and the version record. */
async function store(plaintextSize: number, thumbnail: Uint8Array | null) {
    const thumbnailBytes = thumbnail?.length ?? 0;
    const length = signedContentLength(plaintextSize, thumbnailBytes);
    const count = chunkCount(length);
    const trailer = thumbnail
        ? await encryptSignedThumbnail(thumbnail, contentKey, contentNonce, {
              workspaceId,
              objectId,
              plaintextSize,
          })
        : null;
    const chunk = { workspaceId, objectId, chunkCount: count, plaintextSize, thumbnailBytes };
    const parts: Uint8Array[] = [];
    for (let index = 0; index < count; index++) {
        const plaintext = new Uint8Array(chunkPlaintextLength(length, index)).fill(index + 1);
        const sealed = await encryptSignedChunk(plaintext, contentKey, contentNonce, {
            ...chunk,
            index,
        });
        parts.push(
            index === count - 1 && trailer
                ? new Uint8Array(Buffer.concat([sealed, trailer.sealed]))
                : sealed,
        );
    }
    const hashes = new Uint8Array(Buffer.concat(await Promise.all(parts.map(chunkHash))));
    const object = {
        objectId,
        contentNonce,
        objectBytes: parts.reduce((bytes, part) => bytes + part.length, 0),
    };
    const root = await contentRoot(object, hashes);
    const version = {
        contentKey,
        plaintextSize,
        thumbnailBytes,
        thumbnailHash: trailer?.hash ?? null,
    };
    return { chunk, parts, hashes, object, root, version };
}

describe('a stored file', () => {
    const picture = new Uint8Array(500).fill(9);
    it.each([
        [0, null],
        [1, picture],
        [CHUNK_SIZE - 1, null],
        [CHUNK_SIZE, picture],
        [CHUNK_SIZE + 1, picture],
    ])('of %i bytes opens part by part, each held to its hash', async (size, thumbnail) => {
        const { chunk, parts, hashes, object, root, version } = await store(size, thumbnail);
        const list = await checkedHashes(object, hashes, root);
        for (const [index, part] of parts.entries()) {
            const opened = await decryptSignedChunk(part, list, contentKey, contentNonce, {
                ...chunk,
                index,
            });
            expect(opened.every((byte) => byte === index + 1)).toBe(true);
        }
        if (thumbnail)
            expect(
                await decryptSignedThumbnail(parts.at(-1)!, version, contentNonce, {
                    workspaceId,
                    objectId,
                }),
            ).toEqual(thumbnail);
    });

    it('is refused where one bit differs, in a chunk, its padding or the thumbnail behind the last', async () => {
        const { parts, hashes, object, root } = await store(CHUNK_SIZE + 1, picture);
        const list = await checkedHashes(object, hashes, root);
        const last = parts.length - 1;
        for (const [index, byte] of [
            [0, 4_000_000],
            [last, 0],
            [last, parts[last]!.length - 600],
            [last, parts[last]!.length - 1],
        ] as const) {
            const changed = parts[index]!.slice();
            changed[byte]! ^= 1;
            expect(await list.holds(index, changed), `${index} at ${byte}`).toBe(false);
        }
        expect(await list.holds(0, parts[last]!)).toBe(false);
        expect(await list.holds(parts.length, parts[0]!)).toBe(false);
        // Counted from the end, this would be the first.
        expect(await list.holds(-parts.length, parts[0]!)).toBe(false);
        expect(await list.holds(last, parts[last]!.subarray(0, -1))).toBe(false);
    });

    it('is held to the list that was checked, whatever becomes of the caller’s copy', async () => {
        const { parts, hashes, object, root } = await store(CHUNK_SIZE + 1, null);
        const checking = checkedHashes(object, hashes, root);
        hashes.fill(0);
        const list = await checking;
        expect(await list.holds(0, parts[0]!)).toBe(true);
    });

    it('is refused with a list, a nonce, a size or an object that isn’t the one signed', async () => {
        const { hashes, object, root } = await store(CHUNK_SIZE + 1, null);
        const flipped = hashes.slice();
        flipped[40]! ^= 1;
        const swapped = new Uint8Array([...hashes.subarray(32), ...hashes.subarray(0, 32)]);
        const nonce = contentNonce.slice();
        nonce[15]! ^= 1;
        for (const [other, list] of [
            [object, flipped],
            [object, swapped],
            [object, hashes.subarray(0, 32)],
            [object, hashes.subarray(0, 40)],
            [{ ...object, contentNonce: nonce }, hashes],
            [{ ...object, objectBytes: object.objectBytes - 1 }, hashes],
            [{ ...object, objectId: versionId }, hashes],
        ] as const)
            await expect(checkedHashes(other, list, root)).rejects.toThrow('may be damaged');
        await expect(contentRoot({ ...object, objectBytes: 1 }, hashes)).rejects.toThrow();
        const short = { ...object, contentNonce: nonce.subarray(1) };
        await expect(contentRoot(short, hashes)).rejects.toThrow('Invalid content nonce.');
    });
});

describe('the thumbnail', () => {
    it('is held to the hash in the version, which another with the file’s key can’t change', async () => {
        const { version } = await store(10, new Uint8Array(500).fill(9));
        const forged = await encryptSignedThumbnail(
            new Uint8Array(500).fill(8),
            contentKey,
            contentNonce,
            { workspaceId, objectId, plaintextSize: 10 },
        );
        await expect(
            decryptSignedThumbnail(forged.sealed, version, contentNonce, { workspaceId, objectId }),
        ).rejects.toThrow('may be damaged');
        const good = await encryptSignedThumbnail(
            new Uint8Array(500).fill(9),
            contentKey,
            contentNonce,
            { workspaceId, objectId, plaintextSize: 10 },
        );
        const elsewhere = { workspaceId, objectId: versionId };
        await expect(
            decryptSignedThumbnail(good.sealed, version, contentNonce, elsewhere),
        ).rejects.toThrow('may be damaged');
        await expect(
            encryptSignedThumbnail(new Uint8Array(), contentKey, contentNonce, {
                ...elsewhere,
                plaintextSize: 10,
            }),
        ).rejects.toThrow('Invalid thumbnail size.');
    });
});

describe('the version envelope', () => {
    const record = {
        contentKey,
        plaintextSize: 5_000_000_000_000,
        thumbnailBytes: 500,
        thumbnailHash: new Uint8Array(32).fill(5),
    };

    it('gives back what was sealed, in 120 bytes, only at its own place', async () => {
        const envelope = await sealSignedVersion(record, nodeKey, at);
        expect(envelope).toHaveLength(120);
        expect(await openSignedVersion(envelope, nodeKey, at)).toEqual(record);
        const plain = { ...record, thumbnailBytes: 0, thumbnailHash: null };
        const without = await sealSignedVersion(plain, nodeKey, at);
        expect(await openSignedVersion(without, nodeKey, at)).toEqual(plain);
        for (const field of ['workspaceId', 'nodeId', 'versionId', 'objectId'] as const)
            await expect(
                openSignedVersion(envelope, nodeKey, {
                    ...at,
                    [field]: '55555555-5555-4555-8555-555555555555',
                }),
            ).rejects.toThrow();
        // Sealed again as a key change does it, it still opens; an app before suite 4 never opens it.
        const next = new Uint8Array(32).fill(6);
        const moved = await rekeyEnvelope(envelope, nodeKey, next, signedVersionContext(at));
        expect(await openSignedVersion(moved, next, at)).toEqual(record);
        for (const suite of [2, 3, 4])
            await expect(openVersion(envelope, nodeKey, { ...at, suite })).rejects.toThrow();
    });

    it('takes a thumbnail’s length and its hash together only', async () => {
        for (const wrong of [
            { thumbnailHash: null },
            { thumbnailBytes: 0 },
            { thumbnailHash: new Uint8Array(31) },
            { thumbnailBytes: 65_537 },
            { plaintextSize: -1 },
            { contentKey: new Uint8Array(31) },
        ])
            await expect(sealSignedVersion({ ...record, ...wrong }, nodeKey, at)).rejects.toThrow();
    });

    /* Whoever has the file's key can seal any bytes here. */
    it.each([
        ['another chunk size', 76, [0x01, 0, 0, 0], 'does not support'],
        ['a size past what a number holds', 32, [0x00, 0x20, 0, 0, 0, 0, 0, 0], 'Invalid version'],
        ['too long a thumbnail', 40, [0, 1, 0, 1], 'Invalid version'],
        ['a hash of no thumbnail', 40, [0, 0, 0, 0], 'Invalid version'],
    ])('is refused with %s', async (_, offset, bytes, message) => {
        const body = new Uint8Array(80);
        const view = new DataView(body.buffer);
        body.set(contentKey);
        view.setBigUint64(32, 1000n);
        view.setUint32(40, 500);
        body.fill(5, 44, 76);
        view.setUint32(76, CHUNK_SIZE);
        const good = await seal(body, nodeKey, signedVersionContext(at));
        expect((await openSignedVersion(good, nodeKey, at)).plaintextSize).toBe(1000);
        body.set(bytes, offset);
        const envelope = await seal(body, nodeKey, signedVersionContext(at));
        await expect(openSignedVersion(envelope, nodeKey, at)).rejects.toThrow(message);
        const short = await seal(body.subarray(0, 79), nodeKey, signedVersionContext(at));
        await expect(openSignedVersion(short, nodeKey, at)).rejects.toThrow('damaged');
    });
});

/* A checked list of any parts at all, as somebody with the file's key could have it signed. */
async function listOf(parts: Uint8Array[]) {
    const hashes = new Uint8Array(Buffer.concat(await Promise.all(parts.map(chunkHash))));
    const object = {
        objectId,
        contentNonce,
        objectBytes: parts.length === 1 ? parts[0]!.length : 2 * CHUNK_SIZE,
    };
    return checkedHashes(object, hashes, await contentRoot(object, hashes));
}

/*
 * A caller that fills its buffer again while the hash is awaited: `buffer` becomes `next` once the bytes
 * were hashed. Both are sealed with the file's key, so what was never checked would open.
 */
async function reused<T>(buffer: Uint8Array, next: Uint8Array, open: () => Promise<T>) {
    const real = crypto.subtle.digest.bind(crypto.subtle);
    const spy = vi.spyOn(crypto.subtle, 'digest').mockImplementation(async (name, data) => {
        const hash = await real(name, data);
        buffer.set(next);
        return hash;
    });
    try {
        const opened = await open();
        expect(same(buffer, next)).toBe(true);
        return opened;
    } finally {
        spy.mockRestore();
    }
}

describe('a buffer the caller uses again', () => {
    it('gives the chunk that was checked, not the one that came after it', async () => {
        const { chunk, parts } = await store(10, null);
        const list = await listOf([parts[0]!]);
        const at = { ...chunk, index: 0 };
        const other = new Uint8Array(chunkPlaintextLength(signedContentLength(10, 0), 0)).fill(7);
        const next = await encryptSignedChunk(other, contentKey, contentNonce, at);
        const buffer = parts[0]!.slice();
        const opened = await reused(buffer, next, () =>
            decryptSignedChunk(buffer, list, contentKey, contentNonce, at),
        );
        expect(opened[0]).toBe(1);
    });

    it('gives the thumbnail that was checked, not the one that came after it', async () => {
        const ctx = { workspaceId, objectId };
        const { parts, version } = await store(10, new Uint8Array(500).fill(9));
        const next = parts[0]!.slice();
        const { sealed } = await encryptSignedThumbnail(
            new Uint8Array(500).fill(8),
            contentKey,
            contentNonce,
            { ...ctx, plaintextSize: 10 },
        );
        next.set(sealed, next.length - sealed.length);
        const buffer = parts[0]!.slice();
        const opened = await reused(buffer, next, () =>
            decryptSignedThumbnail(buffer, version, contentNonce, ctx),
        );
        expect(opened).toEqual(new Uint8Array(500).fill(9));
    });
});

describe('a chunk', () => {
    it('opens only as the chunk it was sealed as', async () => {
        const { chunk, parts } = await store(CHUNK_SIZE + 1, null);
        // A list in which the part is right at either place, so that it is the place it was sealed for that refuses it.
        const list = await listOf([parts[0]!, parts[0]!]);
        const open = (changed: object) =>
            decryptSignedChunk(parts[0]!, list, contentKey, contentNonce, {
                ...chunk,
                index: 0,
                ...changed,
            });
        expect((await open({})).length).toBe(CHUNK_SIZE);
        for (const wrong of [
            { index: 1 },
            { chunkCount: 3 },
            { plaintextSize: CHUNK_SIZE + 2 },
            { objectId: versionId },
            { workspaceId: versionId },
        ])
            await expect(open(wrong)).rejects.toThrow('may be damaged');
        // Only the last part has something behind it.
        const longer = new Uint8Array([...parts[0]!, 0]);
        await expect(
            decryptSignedChunk(longer, await listOf([longer, longer]), contentKey, contentNonce, {
                ...chunk,
                index: 0,
            }),
        ).rejects.toThrow('may be damaged');
        // Nor as suite 3's, whose layout is the same.
        await expect(
            decryptChunk(parts[0]!, contentKey, contentNonce, { ...chunk, index: 0, suite: 3 }),
        ).rejects.toThrow();
        await expect(
            encryptSignedChunk(new Uint8Array(5), contentKey, contentNonce, { ...chunk, index: 0 }),
        ).rejects.toThrow('Invalid chunk.');
        const whole = new Uint8Array(CHUNK_SIZE);
        const miscounted = { ...chunk, index: 0, chunkCount: 3 };
        await expect(
            encryptSignedChunk(whole, contentKey, contentNonce, miscounted),
        ).rejects.toThrow('Invalid chunk.');
    });

    it('is bound to exactly what the note names', async () => {
        await sodium.ready;
        const { parts } = await store(CHUNK_SIZE + 1, null);
        const context = `["hushos/drive/content",4,"${workspaceId}","${objectId}",1,2,8388609,8388608]`;
        const opened = sodium.crypto_aead_xchacha20poly1305_ietf_decrypt(
            null,
            parts[1]!,
            context,
            chunkNonce(contentNonce, 1),
            contentKey,
        );
        expect(opened[0]).toBe(2);
    });

    it('is numbered through the whole file, also past the first 8,192', () => {
        expect(encode(chunkNonce(contentNonce, 8192))).not.toBe(
            encode(chunkNonce(contentNonce, 0)),
        );
        expect(
            same(
                chunkNonce(contentNonce, 8192).subarray(16),
                Uint8Array.of(0, 0, 0, 0, 0, 0, 32, 0),
            ),
        ).toBe(true);
    });
});
