import { createHash } from 'node:crypto';
import { contentRoot } from '@hushos/crypto/content-root';
import { partLength, validObjectSize } from '@hushos/crypto/drive';
import { damagedObjectsRepository } from '@hushos/db';
import { HASH_BYTES, PART_SIZE, isPart, readRange, sha256, within } from './copy-object';
import type { ObjectStore } from './storage';

/*
 * What a stored file in content suite 4 is held to wherever its bytes are read anyway: the list of the hashes of its
 * parts, which its writer signed. Nothing is ever read for this alone.
 */

/*
 * The list a stored file's bytes are held to. Null: it is of an older suite, which has none. `hashes` null: its list is
 * lost, that is gone, of another size than the file, or not the one its writer signed. The root of a deleted file went
 * with its row: a list that isn't the signed one then shows as a part that doesn't fit.
 */
export async function signedList(objectId: string) {
    const object = await damagedObjectsRepository.signedObject(objectId);
    if (!object) return null;
    const { hashes, size, root, contentNonce } = object;
    const bytes = Number(size);
    const good =
        hashes &&
        (root && contentNonce
            ? await isSigned(hashes, { objectId, contentNonce, objectBytes: bytes }, root)
            : validObjectSize(bytes, hashes.length / HASH_BYTES));
    return { hashes: good ? hashes : null, size: bytes };
}

/* Whether a list is the one this root is over, for a file of this size. */
export async function isSigned(
    hashes: Uint8Array,
    stored: { objectId: string; contentNonce: Uint8Array; objectBytes: number },
    root: Buffer,
) {
    return root.toString('base64url') === (await contentRoot(stored, hashes).catch(() => null));
}

/*
 * The hashes of an object's parts as it goes by, in pieces of any size, for a copy that is made whatever it is: evidence
 * is kept as it was found. `take` gets the pieces in order, and fills `into`, a list of the right length. `length`: how
 * many bytes there were. A part that never came whole has none.
 */
export function hashing(into: Uint8Array, size: number) {
    const count = into.length / HASH_BYTES;
    let length = 0;
    let part = 1;
    let left = partLength(size, count, part);
    let hash = createHash('sha256');
    return {
        take: (bytes: Uint8Array) => {
            length += bytes.length;
            for (let at = 0; at < bytes.length && part <= count;) {
                const piece = bytes.subarray(at, at + left);
                hash.update(piece);
                at += piece.length;
                left -= piece.length;
                if (left) continue;
                into.set(hash.digest(), (part - 1) * HASH_BYTES);
                part++;
                left = part <= count ? partLength(size, count, part) : 0;
                hash = createHash('sha256');
            }
        },
        length: () => length,
    };
}
/* The parts, by their number, that aren't as they were signed. */
export const unfitParts = (hashes: Uint8Array, found: Uint8Array) =>
    Array.from({ length: hashes.length / HASH_BYTES }, (_, index) => index + 1).filter(
        (part) => !isPart(hashes, part, found.subarray((part - 1) * HASH_BYTES, part * HASH_BYTES)),
    );

/* Whether a part of an object is as its list says, read by itself: what the second look at one is. */
export async function isAsSigned(
    store: ObjectStore,
    key: string,
    { hashes, size, part }: { hashes: Uint8Array; size: number; part: number },
) {
    const length = partLength(size, hashes.length / HASH_BYTES, part);
    const bytes = await within(60_000, undefined, (signal) =>
        readRange(store, key, { from: (part - 1) * PART_SIZE, length }, { signal }),
    );
    return isPart(hashes, part, sha256(bytes));
}
