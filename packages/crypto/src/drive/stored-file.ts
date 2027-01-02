import { sameBytes } from '../primitives/canonical';
import { CryptoError } from '../primitives/errors';
import { chunkRange, SIGNED_CONTENT_SUITE, thumbnailRange } from './drive';
import { chunksOf, openThumbnail, opensLastChunk, type FileRecord } from './stored-content';

/*
 * Which of two records of one file version is the stored file's, by opening some of the file: what
 * replaced.ts asks where a signature doesn't say. Only bytes that open decide, so a wrong answer from
 * the store can make neither right, never the wrong one.
 *
 * The thumbnail at the file's end is asked first, a window of 64 KiB: it is sealed under a key derived
 * from the content key, for this file. It says nothing of the file's size, so where both records have
 * one content key, and wherever there is no thumbnail or it doesn't open, the last chunk is asked: every
 * chunk is bound to the size as well as the key, and the last is the shortest.
 *
 * In suite 4 the thumbnail is held to the hash in the record that is asked about, and the last chunk to its tag alone:
 * the file's list hangs on a root that only one of the two records may have signed. So the answer says which record the
 * file goes by, never that the file is whole or whose it is.
 */
export type StoredFile = {
    workspaceId: string;
    objectId: string;
    contentNonce: Uint8Array;
    /* Those bytes of it, or null where it has none there. Throws where the store can't be asked. */
    read: (start: number, end: number) => Promise<Uint8Array | null>;
};

async function thumbnailOpens(file: StoredFile, record: FileRecord) {
    const { suite, plaintextSize, thumbnailBytes } = record;
    if (thumbnailBytes < 1) return null;
    const { start, end } = thumbnailRange(suite, plaintextSize, thumbnailBytes);
    const bytes = await file.read(start, end);
    if (bytes === null) return false;
    try {
        (await openThumbnail({ ...record, ...file }, bytes)).fill(0);
        return true;
    } catch (error) {
        if (error instanceof CryptoError) return false;
        throw error;
    }
}
async function lastChunkOpens(file: StoredFile, record: FileRecord) {
    const { suite, plaintextSize, thumbnailBytes } = record;
    const last = chunksOf(record) - 1;
    const { start, end } = chunkRange(suite, plaintextSize, thumbnailBytes, last);
    const bytes = await file.read(start, end);
    return bytes !== null && opensLastChunk({ ...record, ...file }, bytes);
}

const same = (one: Uint8Array | null, other: Uint8Array | null) =>
    one === other || (!!one && !!other && sameBytes(one, other));
/*
 * In suite 4 a chunk is sealed with the file's size but not with its thumbnail's: unless the padding differs, it opens
 * with either of two records that agree but for that, and says of neither that it is the file's.
 */
const thumbnailsDiffer = (present: FileRecord, kept: FileRecord) =>
    present.suite === SIGNED_CONTENT_SUITE &&
    present.plaintextSize === kept.plaintextSize &&
    (present.thumbnailBytes !== kept.thumbnailBytes ||
        !same(present.thumbnailHash, kept.thumbnailHash));

/*
 * `present` is null where the version's own record doesn't open: then it is the kept one or neither. `unreachable`: the
 * file can't say which, now.
 */
export async function whichOpens(
    file: StoredFile,
    present: FileRecord | null,
    kept: FileRecord,
): Promise<'present' | 'kept' | 'neither' | 'unreachable'> {
    const oneKey = present !== null && sameBytes(present.contentKey, kept.contentKey);
    if (oneKey && thumbnailsDiffer(present, kept)) {
        if (await thumbnailOpens(file, present)) return 'present';
        if (await thumbnailOpens(file, kept)) return 'kept';
        const here = await lastChunkOpens(file, present);
        const there = await lastChunkOpens(file, kept);
        if (here && there) return 'unreachable';
        if (here) return 'present';
        return there ? 'kept' : 'neither';
    }
    if (oneKey) {
        // They differ in the sizes alone.
        const whole = async (record: FileRecord) =>
            (await lastChunkOpens(file, record)) && (await thumbnailOpens(file, record)) !== false;
        if (await whole(present)) return 'present';
        if (await whole(kept)) return 'kept';
        if (await lastChunkOpens(file, present)) return 'present';
        return (await lastChunkOpens(file, kept)) ? 'kept' : 'neither';
    }
    if (present && (await thumbnailOpens(file, present))) return 'present';
    if (await thumbnailOpens(file, kept)) return 'kept';
    if (present && (await lastChunkOpens(file, present))) return 'present';
    return (await lastChunkOpens(file, kept)) ? 'kept' : 'neither';
}
