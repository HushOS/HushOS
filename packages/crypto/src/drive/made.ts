import { hmac } from '@noble/hashes/hmac.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js';

/*
 * What a clean-up says it is deleting forever: an item it made and everything it put below it, as it
 * made them. The server deletes the item only while that is still all there is
 * (packages/db/src/drive.ts `purgeNodes`), so nothing anyone has added, saved over, renamed, moved or
 * shared since goes with it.
 *
 * `count` is how many items, the one deleted included. `digest` is the XOR of one HMAC-SHA-256 per
 * item, under `key`, of the line madeLine writes. All in lowercase hex. Being an XOR, it doesn't
 * depend on order and takes one more item at a time: a run keeps this much however many files it
 * makes, and the server answers from one query. Adding the same item twice takes it out again (the
 * count then gives it away).
 *
 * The key is why an editor of a shared folder can't forge it. Every id in a line is there for them to
 * read, and an XOR of plain hashes can be steered: with a file of the owner's moved in and some of the
 * run's renamed until the digest was the old one, the owner's own clean-up would delete that file.
 * 32 random bytes for each of a run's items (nothingMade), kept in the run's record on its device and
 * sent to the server with the purge alone, leave them nothing to compute with. It proves nothing
 * about whoever sends it: that person may delete the item forever without it.
 *
 * The core's `made_with` (crates/hushos-core/src/drive/made.rs) is the same rule for the phones;
 * crates/hushos-core/fixtures/made-cases.json holds both to it.
 */
export type Made = { key: string; count: number; digest: string };

/*
 * What a new item's metadata is signed as: each change of it after (a new name, a folder's colour) is
 * one more. Tags aren't in it: they are kept in the workspace's own sealed document.
 */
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

const KEY_BYTES = 32;

const madeLine = (item: MadeItem) =>
    `${item.id} ${item.parentId} ${item.metadataVersion} ${item.versionId ?? '-'}`.toLowerCase();

/* Nothing yet, under a key of its own: a new one, or the one a `Made` to compare with came with. */
export function nothingMade(
    key = bytesToHex(crypto.getRandomValues(new Uint8Array(KEY_BYTES))),
): Made {
    return { key, count: 0, digest: '00'.repeat(sha256.outputLen) };
}

/* `made` with `item` in it too. */
export function madeWith(made: Made, item: MadeItem): Made {
    const one = hmac(sha256, hexToBytes(made.key), new TextEncoder().encode(madeLine(item)));
    const before = hexToBytes(made.digest);
    return {
        key: made.key,
        count: made.count + 1,
        digest: bytesToHex(one.map((byte, at) => byte ^ before[at]!)),
    };
}
