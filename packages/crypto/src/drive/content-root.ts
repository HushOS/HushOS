import { CryptoError } from '../primitives/errors';
import { copyOf, decode, encode } from '../primitives/keys';
import { digest, statement } from '../primitives/signatures';
import { CHUNK_SIZE, CONTENT_NONCE_BYTES, id, validObjectSize } from './drive';

/*
 * The hash of a stored file (docs/identity-v3-design.md 5): one SHA-256 for
 * each sealed chunk, kept beside the object, and a root over their list that
 * the writer signs with the version.
 *
 *   leaf_i = sha256(sealed chunk i), the last one of everything to the end of
 *            the object, so of the thumbnail behind the last chunk too
 *   root   = sha256(["hushos/drive/content-root", 1, objectId, contentNonce,
 *            chunkBytes, n, objectBytes, sha256(leaf_0 ... leaf_(n-1))])
 *
 * It is over the sealed bytes, so it takes no key to work out and says nothing
 * about the contents.
 */
export const CHUNK_HASH_BYTES = 32;

/* An object as the server's row has it: nothing here is secret. */
export type StoredObject = {
    objectId: string;
    contentNonce: Uint8Array;
    objectBytes: number;
};

/* The hash of one part as it is stored: a sealed chunk, the last with the thumbnail behind it. */
export async function chunkHash(part: Uint8Array) {
    return new Uint8Array(await crypto.subtle.digest('SHA-256', part as Uint8Array<ArrayBuffer>));
}

/* The root of an object from its whole list, 32 bytes a chunk, or a refusal where the list can't be this object's. */
export async function contentRoot(object: StoredObject, hashes: Uint8Array) {
    const chunks = hashes.length / CHUNK_HASH_BYTES;
    if (!validObjectSize(object.objectBytes, chunks)) throw new CryptoError('Invalid file size.');
    if (object.contentNonce.length !== CONTENT_NONCE_BYTES)
        throw new CryptoError('Invalid content nonce.');
    return digest(
        statement([
            'hushos/drive/content-root',
            1,
            id(object.objectId, 'object id'),
            encode(object.contentNonce),
            CHUNK_SIZE,
            chunks,
            object.objectBytes,
            await digest(hashes),
        ]),
    );
}

const DAMAGED = 'This file could not be opened. It may be damaged.';

/*
 * The list as a reader may use it. Only checkedHashes makes one: the class
 * itself isn't exported, so nothing else can pass for a checked list.
 */
class HashList {
    readonly #hashes: Uint8Array;
    constructor(hashes: Uint8Array) {
        this.#hashes = hashes;
    }

    /* Whether `part` is chunk `index` as its writer stored it. */
    async holds(index: number, part: Uint8Array) {
        if (!Number.isSafeInteger(index) || index < 0) return false;
        const expected = this.#hashes.subarray(
            index * CHUNK_HASH_BYTES,
            (index + 1) * CHUNK_HASH_BYTES,
        );
        const found = await chunkHash(part);
        return found.every((byte, at) => byte === expected[at]);
    }
}
export type CheckedHashes = HashList;

/* The list held to the root the version's signature covers, once, before any chunk is opened by it. */
export async function checkedHashes(
    object: StoredObject,
    hashes: Uint8Array,
    root: string,
): Promise<CheckedHashes> {
    decode(root, CHUNK_HASH_BYTES);
    // A copy of its own, taken first: what is checked is what is kept, whatever becomes of the caller's.
    const list = copyOf(hashes);
    let found: string;
    try {
        found = await contentRoot(object, list);
    } catch {
        throw new CryptoError(DAMAGED);
    }
    if (found !== root) throw new CryptoError(DAMAGED);
    return new HashList(list);
}
