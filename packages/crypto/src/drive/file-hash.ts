import { createSHA256 } from 'hash-wasm';
import sodium from 'libsodium-wrappers';
import { CryptoError } from '../primitives/errors';
import { encode } from '../primitives/keys';

/*
 * A new file read once before it is sent, for the fingerprint in its record (./photo): the record is
 * sealed and published to the server at begin, before a byte is encrypted, so the hash can't come out
 * of the encryption. A file that changes in between must never leave the old hash on new bytes, so
 * what every chunk held is kept as well, and each chunk gives its `check` again as it is encrypted:
 * where one differs the upload starts over, its record saying "not known".
 *
 * A check is a hash of the chunk's hash, keyed under the upload's content key: the journal keeps the
 * checks on the device, and an unkeyed hash there would let whoever holds the device confirm a
 * guessed file. Hashed in two steps because a begin the server refuses is made again under a fresh
 * content key, and the file is not read again for it.
 */

export async function chunkHash(plaintext: Uint8Array) {
    await sodium.ready;
    return new Uint8Array(sodium.crypto_generichash(32, plaintext, null));
}

export async function chunkCheck(hash: Uint8Array, contentKey: Uint8Array) {
    await sodium.ready;
    const key = sodium.crypto_kdf_derive_from_key(32, 4, 'hushchck', contentKey);
    try {
        return encode(new Uint8Array(sodium.crypto_generichash(32, hash, key)));
    } finally {
        key.fill(0);
    }
}

export type FileHash = Awaited<ReturnType<typeof createFileHash>>;

export async function createFileHash(size: number) {
    // WebAssembly, twice as fast as JavaScript's; the browser's own can't hash a file in pieces.
    const whole = await createSHA256();
    whole.init();
    const chunks: Uint8Array[] = [];
    let read = 0;
    let digest: Uint8Array | null = null;
    /* Every byte was read: until then it is the hash of something else. */
    const hashed = () => read === size && chunks.length > 0;
    return {
        size,
        hashed,
        async add(chunk: Uint8Array, index: number) {
            if (index !== chunks.length || digest)
                throw new CryptoError('This file’s parts were read out of order.');
            whole.update(chunk);
            chunks.push(await chunkHash(chunk));
            read += chunk.byteLength;
        },
        /* SHA-256 of the whole file, base64url; null until all of it was read. */
        fingerprint() {
            if (!hashed()) return null;
            digest ??= whole.digest('binary');
            return encode(digest);
        },
        /* What each chunk must give under `contentKey`; null until all of it was read. */
        async checks(contentKey: Uint8Array) {
            if (!hashed()) return null;
            const checks: string[] = [];
            for (const chunk of chunks) checks.push(await chunkCheck(chunk, contentKey));
            return checks;
        },
    };
}
