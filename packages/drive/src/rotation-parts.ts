import { halvesIn } from '@hushos/crypto/half-id';
import { MAX_SIGNATURE_BATCHES, ROTATION_REQUEST_BYTES } from './protocol';

const utf8 = new TextEncoder();
const bytes = (value: unknown) => utf8.encode(JSON.stringify(value)).length;
/*
 * What goes along for each signature of version 2, and for each batch of them, at most: a place with the longest path a
 * batch has (eight steps of 32 bytes), and an ML-DSA-87 signature. They are made as a part leaves, so they are weighed
 * before they are there.
 */
const PLACE_BYTES = 480;
const BATCH_BYTES = 6_250;
const IN_A_BATCH = 256;
const MOST_SIGNATURES = MAX_SIGNATURE_BATCHES * IN_A_BATCH;
const halvesWeigh = (signatures: number) =>
    signatures && signatures * PLACE_BYTES + Math.ceil(signatures / IN_A_BATCH) * BATCH_BYTES;

/*
 * A rotation batch cut into requests, in order, each body (`{"workspaceId":…,"nodes":[…]}`, with its halves) at
 * most `limit` bytes and with no more signatures of version 2 than a request takes. A node is never cut: one heavier
 * than the limit is a request of its own.
 */
export function rotationParts<T>(
    workspaceId: string,
    nodes: readonly T[],
    limit = ROTATION_REQUEST_BYTES,
): T[][] {
    const empty = bytes({ workspaceId, nodes: [] });
    const parts: T[][] = [];
    let part: T[] = [];
    let size = empty;
    let signatures = 0;
    for (const node of nodes) {
        const weight = bytes(node);
        const more = signaturesOf(node).length;
        // A node after the first in a part costs its separating comma too.
        if (
            part.length &&
            (size + 1 + weight + halvesWeigh(signatures + more) > limit ||
                signatures + more > MOST_SIGNATURES)
        ) {
            parts.push(part);
            part = [];
            size = empty;
            signatures = 0;
        }
        size += (part.length ? 1 : 0) + weight;
        signatures += more;
        part.push(node);
    }
    if (part.length) parts.push(part);
    return parts;
}

/* The signatures of version 2 in one node of a batch. */
export function signaturesOf(node: unknown) {
    const { rotated } = node as { rotated?: Parameters<typeof halvesIn>[0] | null };
    return rotated ? halvesIn(rotated) : [];
}
