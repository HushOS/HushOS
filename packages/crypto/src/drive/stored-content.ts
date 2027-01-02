import sodium from 'libsodium-wrappers';
import { CryptoError } from '../primitives/errors';
import { NO_HASHES } from '../protocol';
import { copyOf, decode, encode } from '../primitives/keys';
import { CHUNK_HASH_BYTES, checkedHashes, chunkHash, type CheckedHashes } from './content-root';
import {
    decryptSignedChunk,
    decryptSignedThumbnail,
    movedFrom,
    openSignedVersion,
    sealSignedVersion,
    SIGNED_CONTENT_SUITE,
    unlistedChunk,
} from './content-v4';
import {
    chunkCount,
    ciphertextSize,
    contentLength,
    decryptChunk,
    decryptThumbnail,
    openVersion,
    sealVersion,
    type ContentKeyContext,
    type OpenedVersion,
} from './drive';

/*
 * A stored file of any suite: its version's record, where its bytes are, and a part of it opened. Everything that
 * reads files reads them through here, so that the check of suite 4 has one place: a part is opened once it is held
 * to the list its writer signed, or, of a thumbnail, to the hash in the version's record.
 */

/* What a version's record says of its file. `thumbnailHash`: in suite 4 alone, and null for a file without one. */
export type FileRecord = {
    suite: number;
    contentKey: Uint8Array;
    plaintextSize: number;
    thumbnailBytes: number;
    thumbnailHash: Uint8Array | null;
};
export type StoredFileAt = { workspaceId: string; objectId: string; contentNonce: Uint8Array };
export type StoredContent = FileRecord & StoredFileAt;

/* A caller may use its bytes again while it waits for an answer, so what is asked about is a copy of its own. */
const own = <File extends FileRecord>(file: File) => ({
    ...file,
    contentKey: copyOf(file.contentKey),
    thumbnailHash: file.thumbnailHash && copyOf(file.thumbnailHash),
});
const ownFile = (file: StoredContent) => ({
    ...own(file),
    contentNonce: copyOf(file.contentNonce),
});

export async function openVersionRecord(
    envelope: Uint8Array,
    nodeKey: Uint8Array,
    ctx: ContentKeyContext,
): Promise<OpenedVersion & { thumbnailHash: Uint8Array | null }> {
    const [sealed, key, at] = [copyOf(envelope), copyOf(nodeKey), { ...ctx }];
    try {
        if (at.suite === SIGNED_CONTENT_SUITE) return await openSignedVersion(sealed, key, at);
        return { ...(await openVersion(sealed, key, at)), thumbnailHash: null };
    } finally {
        key.fill(0);
    }
}
/* The same record under another key, in the suite its object is stored in. */
export async function sealVersionRecord(
    file: FileRecord,
    nodeKey: Uint8Array,
    ctx: Omit<ContentKeyContext, 'suite'>,
) {
    const { suite, ...record } = own(file);
    const key = copyOf(nodeKey);
    try {
        return await (suite === SIGNED_CONTENT_SUITE
            ? sealSignedVersion(record, key, { ...ctx })
            : sealVersion(record, key, { ...ctx, suite }));
    } finally {
        key.fill(0);
        record.contentKey.fill(0);
    }
}

type Sizes = Pick<FileRecord, 'suite' | 'plaintextSize' | 'thumbnailBytes'>;
export const chunksOf = ({ suite, plaintextSize, thumbnailBytes }: Sizes) =>
    chunkCount(contentLength(suite, plaintextSize, thumbnailBytes));
const objectOf = (file: StoredContent) => ({
    objectId: file.objectId,
    contentNonce: file.contentNonce,
    // By the sizes in the record, never by what the server says the object has.
    objectBytes: ciphertextSize(file.suite, file.plaintextSize, file.thumbnailBytes),
});
/* The list a server gave for a file in suite 4, if its version's root, the one the version is judged with, is over it. */
export async function hashesOf(asked: StoredContent, hashes: string, root: string) {
    const file = ownFile(asked);
    try {
        return await checkedHashes(objectOf(file), decode(hashes), root);
    } catch (error) {
        if (error instanceof CryptoError) return null;
        throw error;
    } finally {
        file.contentKey.fill(0);
    }
}

/*
 * The list of a file whose server has none, made of the file itself: every chunk as it is stored, in any order, none of
 * them opened before the whole list fits the root.
 */
export type HashMaker = ReturnType<typeof createHashMaker>;
export function createHashMaker(file: StoredContent) {
    const chunks = chunksOf(file);
    const hashes: (Uint8Array | undefined)[] = Array.from({ length: chunks });
    return {
        async add(index: number, part: Uint8Array) {
            if (!Number.isSafeInteger(index) || index < 0 || index >= chunks)
                throw new CryptoError('Invalid chunk index.');
            hashes[index] = await chunkHash(part);
        },
        whole: () => hashes.every((hash) => hash !== undefined),
        finish(root: string) {
            const list = new Uint8Array(chunks * CHUNK_HASH_BYTES);
            for (const [index, hash] of hashes.entries()) list.set(hash!, index * CHUNK_HASH_BYTES);
            return checkedHashes(objectOf(file), list, root);
        },
    };
}

/*
 * The lists made here, for as long as a session: a file whose server has none is read over once, however many readers
 * open it after that (an archive has one for each thing taken out of it). By everything a list was held to, so that one
 * is never another file's.
 */
const MADE_LISTS = 32;
export function createMadeLists() {
    const lists = new Map<string, CheckedHashes>();
    const nameOf = (file: StoredContent, root: string) => {
        const { objectId, contentNonce, objectBytes } = objectOf(file);
        return JSON.stringify([objectId.toLowerCase(), encode(contentNonce), objectBytes, root]);
    };
    return {
        get: (file: StoredContent, root: string) => lists.get(nameOf(file, root)) ?? null,
        keep(file: StoredContent, root: string, list: CheckedHashes) {
            lists.set(nameOf(file, root), list);
            for (const oldest of lists.keys()) {
                if (lists.size <= MADE_LISTS) break;
                lists.delete(oldest);
            }
        },
        forget: () => lists.clear(),
    };
}

/*
 * Chunk `index` opened, `part` being as it is stored. In suite 4 not at all without the list. The part is handed over:
 * the caller's buffer is empty afterwards, and 8 MB aren't held twice.
 */
export async function openChunk(
    file: StoredContent,
    hashes: CheckedHashes | null,
    index: number,
    part: Uint8Array,
) {
    const { workspaceId, objectId, suite, plaintextSize, thumbnailBytes } = file;
    const chunkCount = chunksOf(file);
    const at = { workspaceId, objectId, suite, plaintextSize, thumbnailBytes, index, chunkCount };
    // First of all: where it can't be moved, no copy of the key is left behind.
    const stored = movedFrom(part);
    const [key, nonce] = [copyOf(file.contentKey), copyOf(file.contentNonce)];
    try {
        if (suite !== SIGNED_CONTENT_SUITE) return await decryptChunk(stored, key, nonce, at);
        if (!hashes) throw new CryptoError(NO_HASHES);
        return await decryptSignedChunk(stored, hashes, key, nonce, at, { handOver: true });
    } finally {
        key.fill(0);
    }
}
/* The thumbnail at the end of `window`. */
export async function openThumbnail(asked: StoredContent, window: Uint8Array) {
    const [file, bytes] = [ownFile(asked), copyOf(window)];
    try {
        if (file.suite !== SIGNED_CONTENT_SUITE)
            return await decryptThumbnail(bytes, file.contentKey, file.contentNonce, file);
        return await decryptSignedThumbnail(bytes, file, file.contentNonce, file);
    } finally {
        file.contentKey.fill(0);
    }
}
/*
 * Whether the record's key opens the last chunk, which in suite 4 is held to its tag alone: the list hangs on a root
 * that only one of two records may have signed. For which of them is the file's (stored-file.ts): nothing of it is shown.
 */
export async function opensLastChunk(asked: StoredContent, part: Uint8Array) {
    const [file, bytes] = [ownFile(asked), copyOf(part)];
    await sodium.ready;
    const count = chunksOf(file);
    const at = { ...file, index: count - 1, chunkCount: count };
    const open = file.suite === SIGNED_CONTENT_SUITE ? unlistedChunk : decryptChunk;
    try {
        (await open(bytes, file.contentKey, file.contentNonce, at)).fill(0);
        return true;
    } catch (error) {
        if (error instanceof CryptoError) return false;
        throw error;
    } finally {
        file.contentKey.fill(0);
    }
}
