import { SignedOutError, type UploadItem } from '@hushos/drive/transfers';
import { transfers } from '@/lib/drive/transfers/transfers';

/*
 * How much of the files being encrypted again (a saved copy, a move to other keys, a photo into another
 * space's album) is held in this tab at once. Each is read whole and stays in memory until its upload is
 * through, and a download is faster than an upload: without a bound, a selection of videos fills the tab
 * until the browser ends it. So the next one is read only once there is room for it beside the others.
 *
 * As much as the largest one allowed (SAVE_COPY_MAX_BYTES), which then goes alone.
 */
export const COPY_ROOM_BYTES = 256 * 1024 * 1024;
/* Said where what is held can't get any smaller by itself. */
export const COPIES_FAILED =
    'Earlier copies couldn’t be uploaded. Try them again, or remove them, first.';

type Hold = { size: number; upload: string | null };
const holds = new Set<Hold>();
const waiting = new Set<() => void>();
const look = () => {
    for (const again of waiting) again();
};
transfers.subscribe(look);

export type CopyRoom = {
    /*
     * Makes it room for `size` instead, where the file turns out larger than it was listed, or smaller. Waits
     * as at first where that isn't there, and says whether it did: what was known of the file is old by then.
     */
    fit: (size: number) => Promise<boolean>;
    /* The bytes are this upload's from now on, and the room comes back once it is through. */
    heldBy: (upload: string, bytes: number) => void;
    /* Nothing is held after all. */
    release: () => void;
};

/*
 * Waits until `size` more bytes may be held. `current` is asked each time something changed: once it isn't
 * so (a sign-out), nothing is waited for. One that failed still holds its bytes, for another try; where only
 * such are left, that is said rather than waited for.
 */
export async function roomForCopy(size: number, current: () => boolean): Promise<CopyRoom> {
    const hold: Hold = { size, upload: null };
    await take(hold, current);
    return {
        async fit(size) {
            if (size === hold.size) return false;
            // Given back while it waits: two that each wait for the other's would wait for ever.
            holds.delete(hold);
            hold.size = size;
            look();
            return take(hold, current);
        },
        heldBy(upload, bytes) {
            Object.assign(hold, { upload, size: bytes });
            // One that looked in between saw it twice: as this hold, and as an upload nobody held.
            look();
        },
        release() {
            holds.delete(hold);
            look();
        },
    };
}
/*
 * A copy that nobody here holds: from before a reload, which goes on by itself from the bytes this browser
 * kept. They are in memory from when it opens them, unless that failed.
 */
const holdsBytes = ({ origin, status, needsFile, hasHandle, error }: UploadItem) =>
    origin === 'copy' &&
    status !== 'done' &&
    status !== 'cancelled' &&
    (!needsFile || (hasHandle && !error));
/* Counts `hold` in once it fits. Says whether that took a wait. */
async function take(hold: Hold, current: () => boolean) {
    for (let waited = false; ; waited = true) {
        if (!current()) throw new SignedOutError();
        const uploads = new Map(transfers.getState().uploads.map((item) => [item.id, item]));
        let held = 0;
        let moving = false;
        const known = new Set([...holds].map(({ upload }) => upload));
        for (const item of uploads.values()) {
            if (known.has(item.id) || !holdsBytes(item)) continue;
            held += item.size;
            moving ||= item.status !== 'failed';
        }
        for (const hold of holds) {
            const item = hold.upload === null ? null : uploads.get(hold.upload);
            const through =
                item === undefined ||
                item?.status === 'done' ||
                item?.status === 'cancelled' ||
                (item?.status === 'failed' && item.needsFile);
            if (through) {
                holds.delete(hold);
                continue;
            }
            held += hold.size;
            moving ||= item?.status !== 'failed';
        }
        if (!held || held + hold.size <= COPY_ROOM_BYTES) {
            holds.add(hold);
            return waited;
        }
        if (!moving) throw new Error(COPIES_FAILED);
        await new Promise<void>((resolve) => {
            const again = () => {
                waiting.delete(again);
                resolve();
            };
            waiting.add(again);
        });
    }
}
