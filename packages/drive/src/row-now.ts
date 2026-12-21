import { KEY_UNOPENED } from '@hushos/crypto/protocol';
import type { DriveNode } from './client';

/*
 * A file read from a row while its keys change. The worker holds one key for an item, the newest: the
 * browser that walks a key change has an item's new key as soon as the server took it, and a listing
 * opened elsewhere brings it too. A row drawn before that still has its content key sealed under the
 * old one, so it doesn't open, and nothing is wrong with the file.
 */

/* How often a row is read again: a key change may get to the item once more meanwhile. */
const LOOKS = 2;

/*
 * `read` from the row, and from the row as the server has it now where its content key doesn't open.
 * Only while that brings another envelope: one that is still the same is broken, and is said to be.
 */
export async function fromRowNow<T>(
    node: DriveNode,
    /* The same version of the file as it is now; undefined when it isn't there. */
    rowNow: (node: DriveNode) => Promise<DriveNode | undefined>,
    read: (node: DriveNode) => Promise<T>,
): Promise<T> {
    for (let row = node, looks = 0; ; looks++) {
        try {
            return await read(row);
        } catch (error) {
            const unopened = error instanceof Error && error.message === KEY_UNOPENED;
            if (!unopened || looks === LOOKS) throw error;
            const now = await rowNow(row).catch(() => undefined);
            const sealed = now?.currentVersion;
            const tried = row.currentVersion;
            if (
                sealed?.id !== tried?.id ||
                sealed?.contentKeyEnvelope === tried?.contentKeyEnvelope
            )
                throw error;
            row = now!;
        }
    }
}
