import { describe, expect, test } from 'vitest';
import {
    CHUNK_SIZE,
    CHUNK_TAG_BYTES,
    chunkCount,
    chunkPlaintextLength,
    CONTENT_SUITE,
    contentLength,
    encryptChunk,
    encryptThumbnail,
    generateContentNonce,
    generateKey,
    LEGACY_CONTENT_SUITE,
} from './drive';
import { whichOpens, type FileRecord } from './stored-file';

const at = {
    workspaceId: '00000000-0000-4000-8000-000000000001',
    objectId: '00000000-0000-4000-8000-000000000002',
};
/* A file as it is stored, and what reads of it cost. */
async function stored(plaintextSize: number, thumbnailBytes: number, suite = CONTENT_SUITE) {
    const contentKey = generateKey();
    const contentNonce = generateContentNonce();
    const length = contentLength(suite, plaintextSize, thumbnailBytes);
    const count = chunkCount(length);
    const parts: Uint8Array[] = [];
    for (let index = 0; index < count; index++)
        parts.push(
            await encryptChunk(
                new Uint8Array(chunkPlaintextLength(length, index)),
                contentKey,
                contentNonce,
                { ...at, suite, index, chunkCount: count, plaintextSize, thumbnailBytes },
            ),
        );
    if (thumbnailBytes)
        parts.push(
            await encryptThumbnail(new Uint8Array(thumbnailBytes), contentKey, contentNonce, {
                ...at,
                suite,
                plaintextSize,
            }),
        );
    const bytes = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
    let offset = 0;
    for (const part of parts) {
        bytes.set(part, offset);
        offset += part.length;
    }
    const reads: number[] = [];
    const record: FileRecord = { contentKey, plaintextSize, thumbnailBytes, suite };
    const file = {
        ...at,
        contentNonce,
        async read(start: number, end: number) {
            if (start >= bytes.length) return null;
            const some = bytes.slice(start, end + 1);
            reads.push(some.length);
            return some;
        },
    };
    return { file, record, reads, bytes };
}
const other = (record: FileRecord): FileRecord => ({ ...record, contentKey: generateKey() });

describe.each([
    ['a photo with a thumbnail', 300_000, 20_000, CONTENT_SUITE],
    ['a file without one', 300_000, 0, CONTENT_SUITE],
    ['an empty file', 0, 0, CONTENT_SUITE],
    ['a file of several chunks', CHUNK_SIZE + 5_000, 0, CONTENT_SUITE],
    ['a file from before thumbnails', 300_000, 0, LEGACY_CONTENT_SUITE],
])('%s', (_, size, thumbnail, suite) => {
    test('is the record’s whose key opens it, whichever that is', async () => {
        const { file, record } = await stored(size, thumbnail, suite);
        expect(await whichOpens(file, record, other(record))).toBe('present');
        expect(await whichOpens(file, other(record), record)).toBe('kept');
        expect(await whichOpens(file, null, record)).toBe('kept');
        expect(await whichOpens(file, other(record), other(record))).toBe('neither');
        expect(await whichOpens(file, null, other(record))).toBe('neither');
    });
});

test('one key and another size: the one the file was stored with', async () => {
    // Within one step of the padding, so that the stored length can't say.
    const { file, record } = await stored(300_000, 20_000);
    const wrong = { ...record, plaintextSize: 300_001 };
    expect(await whichOpens(file, wrong, record)).toBe('kept');
    expect(await whichOpens(file, record, wrong)).toBe('present');
    const longer = { ...record, plaintextSize: 40 * CHUNK_SIZE };
    expect(await whichOpens(file, longer, record)).toBe('kept');
    const noThumbnail = { ...record, thumbnailBytes: 20_001 };
    expect(await whichOpens(file, noThumbnail, record)).toBe('kept');
});

test('a wrong size for the thumbnail doesn’t make the file’s own key the wrong one', async () => {
    const { file, record } = await stored(300_000, 0);
    const { contentKey } = record;
    expect(await whichOpens(file, null, { ...record, contentKey, thumbnailBytes: 0 })).toBe('kept');
    const damaged = await stored(300_000, 20_000);
    damaged.bytes[damaged.bytes.length - 1]! ^= 1;
    expect(await whichOpens(damaged.file, null, damaged.record)).toBe('kept');
});

test('a thumbnail is enough: no more of a long file is read', async () => {
    const { file, record, reads } = await stored(5_000_000, 20_000);
    expect(await whichOpens(file, null, record)).toBe('kept');
    expect(reads).toHaveLength(1);
    expect(reads[0]).toBeLessThanOrEqual(64 * 1024 + CHUNK_TAG_BYTES);
    // The version's own record is asked first: where it is right, the kept one costs nothing.
    reads.length = 0;
    expect(await whichOpens(file, record, other(record))).toBe('present');
    expect(reads).toHaveLength(1);
});

test('a store that can’t be asked decides nothing', async () => {
    const { file, record } = await stored(300_000, 20_000);
    const down = { ...file, read: () => Promise.reject(new TypeError('Failed to fetch')) };
    await expect(whichOpens(down, null, record)).rejects.toThrow('Failed to fetch');
});
