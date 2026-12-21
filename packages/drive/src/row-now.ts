import { KEY_UNOPENED } from '@hushos/crypto/protocol';
import type { DriveNode } from './client';
import { PENDING, type RecordIntegrity } from './trust';

/*
 * A file read from a row while its keys change. The worker holds one key for an item, the newest: the
 * browser that walks a key change has an item's new key as soon as the server took it, and a listing
 * opened elsewhere brings it too. A row drawn before that still has its content key sealed under the
 * old one, so it doesn't open, and nothing is wrong with the file.
 */

/* How often a row is read again: a key change may get to the item once more meanwhile. */
const LOOKS = 2;

/*
 * How good a version's verdict is, worst first: a row read again is taken only with one at least as
 * good, so a server can't put other bytes under the mark the person saw. A clean verdict takes only
 * itself or better.
 */
const STANDING: Record<RecordIntegrity, number> = {
    'key-conflict': 0,
    'bad-signature': 1,
    'retired-key': 2,
    'former-member': 3,
    'unknown-signer': 4,
    unsigned: 5,
    resealed: 6,
    unchecked: 7,
    'saved-from-link': 8,
    seen: 9,
    verified: 10,
};
function standing(row: DriveNode) {
    const integrity = row.integrity;
    if (integrity === PENDING) return undefined;
    // Not checked where it was drawn (a link's): as good as a record nobody could check.
    return STANDING[integrity?.version ?? 'unchecked'];
}

/*
 * `read` from the row, and from the row as the server has it now where its content key doesn't open:
 * only while that brings another envelope, written by the same person, whose check is in and no worse
 * than the row's. Otherwise what the row says is what is said.
 */
export async function fromRowNow<T>(
    node: DriveNode,
    /* The same version of the file as it is now, checked; undefined when it isn't there. `look` counts from 0. */
    rowNow: (node: DriveNode, look: number) => Promise<DriveNode | undefined>,
    read: (node: DriveNode) => Promise<T>,
): Promise<T> {
    for (let row = node, looks = 0; ; looks++) {
        try {
            return await read(row);
        } catch (error) {
            const unopened = error instanceof Error && error.message === KEY_UNOPENED;
            if (!unopened || looks === LOOKS) throw error;
            const now = await rowNow(row, looks).catch(() => undefined);
            const sealed = now?.currentVersion;
            const tried = row.currentVersion;
            const was = standing(node);
            const is = now && standing(now);
            if (
                !now ||
                sealed?.id !== tried?.id ||
                sealed?.contentKeyEnvelope === tried?.contentKeyEnvelope ||
                (sealed?.signer?.id ?? null) !== (tried?.signer?.id ?? null) ||
                is === undefined ||
                is < (was ?? STANDING.unchecked)
            )
                throw error;
            row = now;
        }
    }
}
