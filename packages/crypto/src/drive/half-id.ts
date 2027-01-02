import { sha256 } from '@noble/hashes/sha2.js';
import { decode, encode } from '../primitives/keys';
import { BATCH_MAX, BATCH_STEP, SIZES } from '../primitives/sizes';
import { readRecordSignature } from './record-signature';

/*
 * What the lattice half of a version 2 signature is asked for by (POST /drive/workspaces/:id/signature-halves), and
 * whether what came is one at all. On its own because the page asks, and must not load what checks signatures for it.
 */

/* The Ed25519 half of a row's signature, whichever version it is in. */
export const edHalf = (signature: Uint8Array) => signature.slice(-SIZES.ed25519.signature);
/* The SHA-256 of that half, as the server has it. */
export const halfIdOf = (ed25519: Uint8Array) => encode(sha256(ed25519));
/* The same of a signature as a row has it; null for one in version 1, which has no other half, or that can't be read. */
export function halfId(signature: string | null | undefined) {
    try {
        const bytes = decode(signature ?? '');
        return bytes.length > SIZES.writerSignature[1] ? halfIdOf(edHalf(bytes)) : null;
    } catch {
        return null;
    }
}
/* Whether it is a signature of version 2, by its form: of nothing else is a half kept. */
export function hasHalf(signature: string) {
    try {
        return readRecordSignature(decode(signature)).is === 'v2';
    } catch {
        return false;
    }
}

/*
 * Whether what is served can be a lattice half, by its form alone: whether it holds is the worker's to say. One that
 * can't be was garbled on its way, so it is as one that isn't here.
 */
export const isHalfOver = ({ count, signature }: { count: number; signature: string }) =>
    Number.isSafeInteger(count) &&
    count >= 1 &&
    count <= BATCH_MAX &&
    lengthOf(signature) === SIZES.mlDsa[87].signature;
/* Its record's place among `count`, with the path that place has (batchRoot). */
export function isPlace(count: number, index: number, path: string) {
    if (!Number.isSafeInteger(index) || index < 0 || index >= count) return false;
    let steps = 0;
    for (let at = index, width = count; width > 1; at >>= 1, width = (width + 1) >> 1)
        if ((at ^ 1) < width) steps++;
    // One alone in its batch has none.
    return (path === '' ? 0 : lengthOf(path)) === steps * BATCH_STEP;
}
function lengthOf(value: string) {
    try {
        return decode(value).length;
    } catch {
        return null;
    }
}

/* One item of a key change, as far as what it is signed with goes: as the worker gives it, and as it is sent. */
type ChangedItem = {
    metadataSignature: string | null;
    metadataRekey?: { signature: string } | null;
    versions: readonly { signature: string | null; rekey?: { signature: string } | null }[];
    ring?: { closes: readonly { signature: string }[] } | null;
};
/* Every signature in it that has a lattice half. */
export const halvesIn = ({ metadataSignature, metadataRekey, versions, ring }: ChangedItem) =>
    [
        metadataSignature,
        metadataRekey?.signature,
        ...versions.flatMap(({ signature, rekey }) => [signature, rekey?.signature]),
        ...(ring?.closes ?? []).map(({ signature }) => signature),
    ].filter((signature) => signature != null && halfId(signature) !== null) as string[];
