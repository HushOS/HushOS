import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js';

/*
 * What a clean-up says it is deleting forever: an item it made and everything it put below it, as it
 * made them. The server deletes the item only while that is still all there is
 * (packages/db/src/drive.ts `purgeNodes`), so nothing anyone has added, saved over, renamed, moved or
 * shared since goes with it.
 *
 * `count` is how many items, the one deleted included. `digest` is the XOR of one SHA-256 per item,
 * of the line madeLine writes, in lowercase hex. Being an XOR, it doesn't depend on order and takes
 * one more item at a time: a run keeps this much however many files it makes, and the server answers
 * from one query. Adding the same item twice takes it out again (the count then gives it away).
 *
 * A precondition, not a proof: it catches what changed, and authenticates nothing. Whoever may
 * delete the item forever may do so without it.
 *
 * The core's `made_with` (crates/hushos-core/src/drive/made.rs) is the same rule for the phones;
 * crates/hushos-core/fixtures/made-cases.json holds both to it.
 */
export type Made = { count: number; digest: string };

/* What a new item's metadata is signed as: each rename or tag after it is one more. */
export const CREATED_METADATA_VERSION = 1;

export type MadeItem = {
    id: string;
    /* The folder it was made in: a move changes it. */
    parentId: string;
    /* CREATED_METADATA_VERSION as made; a key change's re-seal doesn't raise it. */
    metadataVersion: number;
    /* A file's version; null for a folder. */
    versionId: string | null;
};

const madeLine = (item: MadeItem) =>
    `${item.id} ${item.parentId} ${item.metadataVersion} ${item.versionId ?? '-'}`.toLowerCase();

/* `made` with `item` in it too; `undefined` is nothing yet. */
export function madeWith(made: Made | undefined, item: MadeItem): Made {
    const one = sha256(new TextEncoder().encode(madeLine(item)));
    const before = made ? hexToBytes(made.digest) : new Uint8Array(one.length);
    return {
        count: (made?.count ?? 0) + 1,
        digest: bytesToHex(one.map((byte, at) => byte ^ before[at]!)),
    };
}
