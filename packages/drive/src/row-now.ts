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
 * itself or better, and a re-sealed one no record that couldn't be checked.
 */
const STANDING: Record<RecordIntegrity, number> = {
    'key-conflict': 0,
    'bad-signature': 1,
    'retired-key': 2,
    'former-member': 3,
    'unknown-signer': 4,
    untold: 4,
    unsigned: 5,
    unchecked: 6,
    'newer-app': 6,
    resealed: 7,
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
/* Who wrote a version: its writer, not whoever locked it again in a key change. */
const writerOf = (row: DriveNode) => {
    const version = row.currentVersion;
    return version?.rekey?.origin.signer?.id ?? version?.signer?.id ?? null;
};

/*
 * Whether `now`, the row read again, may stand for `shown`: its version's check is in and no worse,
 * and its writer is the same, or it is this person (`self`) with no other writer behind them: their
 * own key change re-signs in a personal drive what it re-keys, keeping no origin (no server can sign
 * as them).
 */
export function checkedAsShown(shown: DriveNode, now: DriveNode, self: string | null) {
    const is = standing(now);
    if (is === undefined || is < (standing(shown) ?? STANDING.unchecked)) return false;
    const writer = writerOf(now);
    // This person's own signature only where it is the record's: a re-keyed one names another writer.
    const own =
        self !== null && !now.currentVersion?.rekey && now.currentVersion?.signer?.id === self;
    return writer === writerOf(shown) || own;
}

/*
 * What a version's content key is sealed in: an earlier one's record stays as it is in a key change, and the
 * past key it is under is sealed again.
 */
const envelopes = ({ currentVersion: version }: DriveNode) => {
    const { pastKey } = (version ?? {}) as { pastKey?: { keyEnvelope: string | null } };
    return `${version?.contentKeyEnvelope}/${pastKey?.keyEnvelope}`;
};

/*
 * `read` from the row, and from the row as the server has it now where its content key doesn't open:
 * only while that brings another envelope of the same version, or of the past key it is under.
 * Otherwise what the row says is what is said. `rowNow` answers only a row that may stand for the one shown (`checkedAsShown`).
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
            if (
                !now ||
                now.currentVersion?.id !== row.currentVersion?.id ||
                // The same stored bytes too: what is being read was held to this root.
                (now.currentVersion?.contentRoot ?? null) !==
                    (row.currentVersion?.contentRoot ?? null) ||
                envelopes(now) === envelopes(row)
            )
                throw error;
            row = now;
        }
    }
}
