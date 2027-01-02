import { createMD5 } from 'hash-wasm';
import sodium from 'libsodium-wrappers';
import { CryptoError } from '../primitives/errors';
import { copyOf, decode, encode } from '../primitives/keys';
import { CHUNK_HASH_BYTES, chunkHash, contentRoot } from './content-root';
import { encryptSignedChunk, unlistedChunk } from './content-v4';
import { ciphertextSize } from './drive';
import { chunksOf, type StoredContent } from './stored-content';

/*
 * A file in suite 4 as it is uploaded (docs/identity-v3-design.md 5): its parts sealed one at a time, in any order, and
 * the root over all of them for its writer to sign. `known`: the hash of each part that was sealed before, by index, as
 * the device wrote it down. One key and nonce never go with two contents of a part, so a part that comes out as another
 * than the one before is never handed out (`same` false): the upload begins anew, with a new key and nonce.
 */
export type SignedUpload = ReturnType<typeof createSignedUpload>;
export type SealedPart = { part: Uint8Array<ArrayBuffer>; hash: string; md5?: string };

export function createSignedUpload(asked: StoredContent, known: readonly (string | null)[] = []) {
    const file = {
        ...asked,
        contentKey: copyOf(asked.contentKey),
        contentNonce: copyOf(asked.contentNonce),
    };
    const chunkCount = chunksOf(file);
    const hashes = new Map<number, string>();
    for (const [index, hash] of known.entries()) {
        if (hash === null) continue;
        decode(hash, CHUNK_HASH_BYTES);
        hashes.set(index, hash);
    }

    return {
        /*
         * Part `index` as the store gets it, the last with the thumbnail behind it. Opened again before its hash is
         * taken: nobody reads what was sealed wrong, and only this device still has the file.
         */
        async seal(
            index: number,
            plaintext: Uint8Array,
            { trailer, md5 }: { trailer: Uint8Array | null; md5?: boolean },
        ): Promise<(SealedPart & { same: true }) | { same: false; hash: string }> {
            const at = { ...file, index, chunkCount };
            const { contentKey, contentNonce } = file;
            let part = await encryptSignedChunk(plaintext, contentKey, contentNonce, at);
            const opened = unlistedChunk(part, contentKey, contentNonce, at);
            const right = sodium.memcmp(opened, plaintext);
            opened.fill(0);
            if (!right) throw new CryptoError('This file could not be encrypted. Try again.');
            if (trailer && index === chunkCount - 1) {
                const whole = new Uint8Array(part.length + trailer.length);
                whole.set(part);
                whole.set(trailer, part.length);
                part = whole;
            }
            const hash = encode(await chunkHash(part));
            const before = hashes.get(index);
            if (before !== undefined && before !== hash) {
                part.fill(0);
                return { same: false, hash };
            }
            hashes.set(index, hash);
            return { same: true, part, hash, ...(md5 && { md5: await md5Of(part) }) };
        },
        /* What the version is signed for, once every part was sealed. */
        async root() {
            const list = new Uint8Array(chunkCount * CHUNK_HASH_BYTES);
            for (let index = 0; index < chunkCount; index++) {
                const hash = hashes.get(index);
                if (hash === undefined)
                    throw new CryptoError('This upload isn’t finished. Start it again.');
                list.set(decode(hash, CHUNK_HASH_BYTES), index * CHUNK_HASH_BYTES);
            }
            const { suite, objectId, contentNonce, plaintextSize, thumbnailBytes } = file;
            const objectBytes = ciphertextSize(suite, plaintextSize, thumbnailBytes);
            return contentRoot({ objectId, contentNonce, objectBytes }, list);
        },
        /* The record of its bytes, to be sealed under another key. */
        record: () => file,
        end: () => void file.contentKey.fill(0),
    };
}

/* What a part's PUT may have to say beside its bytes, as its address came with it: each has to do with what they hash to. */
export type PartHeaders = readonly { name: string; value: string }[];
export const PART_HEADERS: ReadonlySet<string> = new Set([
    'x-amz-checksum-sha256',
    'x-amz-content-sha256',
    'content-md5',
]);

/* For a store that checks a part by nothing else. */
async function md5Of(part: Uint8Array) {
    return encode((await createMD5()).init().update(part).digest('binary'));
}
