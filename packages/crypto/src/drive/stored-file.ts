import { CryptoError } from '../primitives/errors';
import {
    chunkCount,
    chunkRange,
    contentLength,
    decryptChunk,
    decryptThumbnail,
    thumbnailRange,
} from './drive';

/*
 * Which of two records of one file version is the stored file's, by opening some of the file: what
 * replaced.ts asks where a signature doesn't say. Only bytes that open decide, so a wrong answer from
 * the store can make neither right, never the wrong one.
 *
 * The thumbnail at the file's end is asked first, a window of 64 KiB: it is sealed under a key derived
 * from the content key, for this file. It says nothing of the file's size, so where both records have
 * one content key, and wherever there is no thumbnail or it doesn't open, the last chunk is asked: every
 * chunk is bound to the size as well as the key, and the last is the shortest.
 */
export type FileRecord = {
    contentKey: Uint8Array;
    plaintextSize: number;
    thumbnailBytes: number;
    suite: number;
};
export type StoredFile = {
    workspaceId: string;
    objectId: string;
    contentNonce: Uint8Array;
    /* Those bytes of it, or null where it has none there. Throws where the store can't be asked. */
    read: (start: number, end: number) => Promise<Uint8Array | null>;
};

/* What `open` throws only where the bytes aren't the record's. */
async function opens(open: () => Promise<Uint8Array>) {
    try {
        (await open()).fill(0);
        return true;
    } catch (error) {
        if (error instanceof CryptoError) return false;
        throw error;
    }
}
async function thumbnailOpens(file: StoredFile, record: FileRecord) {
    const { contentKey, suite, plaintextSize, thumbnailBytes } = record;
    if (thumbnailBytes < 1) return null;
    const { start, end } = thumbnailRange(suite, plaintextSize, thumbnailBytes);
    const bytes = await file.read(start, end);
    const at = { workspaceId: file.workspaceId, objectId: file.objectId };
    return (
        bytes !== null &&
        opens(() =>
            decryptThumbnail(bytes, contentKey, file.contentNonce, {
                ...at,
                suite,
                plaintextSize,
                thumbnailBytes,
            }),
        )
    );
}
async function lastChunkOpens(file: StoredFile, record: FileRecord) {
    const { contentKey, suite, plaintextSize, thumbnailBytes } = record;
    const count = chunkCount(contentLength(suite, plaintextSize, thumbnailBytes));
    const { start, end } = chunkRange(suite, plaintextSize, thumbnailBytes, count - 1);
    const bytes = await file.read(start, end);
    return (
        bytes !== null &&
        opens(() =>
            decryptChunk(bytes, contentKey, file.contentNonce, {
                workspaceId: file.workspaceId,
                objectId: file.objectId,
                suite,
                index: count - 1,
                chunkCount: count,
                plaintextSize,
                thumbnailBytes,
            }),
        )
    );
}

/* `present` is null where the version's own record doesn't open: then it is the kept one or neither. */
export async function whichOpens(
    file: StoredFile,
    present: FileRecord | null,
    kept: FileRecord,
): Promise<'present' | 'kept' | 'neither'> {
    if (present?.contentKey.every((byte, at) => byte === kept.contentKey[at])) {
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
