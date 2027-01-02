/*
 * How much of the files being encrypted again (a saved copy, a move to other keys, a photo into another
 * space's album) is held in this tab at once. Each is read whole and stays in memory until its upload is
 * through, and a download is faster than an upload: without a bound, a selection of videos fills the tab
 * until the browser ends it. So the next one is read only once there is room for it beside the others, and
 * so is one taken up again from its stash, after a reload or from a tab that closed.
 *
 * As much as the largest one allowed (SAVE_COPY_MAX_BYTES), which then goes alone. For each tab: two tabs
 * don't know of each other's and may hold twice that. The files' own bytes are counted, not what sealing one
 * for its stash, or opening it, holds beside them meanwhile, nor the parts on their way.
 */
export const COPY_ROOM_BYTES = 256 * 1024 * 1024;
/* Said where what is held can't get any smaller by itself. */
export const COPIES_FAILED =
    'Earlier copies couldn’t be uploaded. Try them again, or remove them, first.';
/* Why one taken up again waits, where only the person can make it room. */
export const WAITS_FOR_COPIES = 'Waiting for paused or failed copies';

/*
 * The bytes copies hold now, by what becomes of them: `moving` ones go by themselves, `paused` and `failed`
 * ones stay for as long as the person leaves them.
 */
export type CopiesHeld = { moving: number; paused: number; failed: number };

/* Room for bytes that are being read, until whoever counts them otherwise (`held`) does, or they are gone. */
export type CopyHold = { release: () => void };

export type CopyRoom = CopyHold & {
    /*
     * Makes it room for `size` instead, where the file turns out larger than it was listed, or smaller. Waits
     * as at first where that isn't there, and says whether it did: what was known of the file is old by then.
     */
    fit: (size: number) => Promise<boolean>;
};

type Waiting = {
    size: number;
    /* Asked each time something changed: once it isn't so, it leaves the line. */
    still: () => boolean;
    /* Told as it has to wait, and each time after that something changed: whether only the person can make room. */
    waits?: (stuck: boolean) => void;
    /* It is refused (COPIES_FAILED), rather than kept waiting, where only failed ones are in its way. */
    refused?: boolean;
};

/*
 * One line for everything that waits, whoever came first going first. Nothing is kept count of but what is
 * being read: the rest is what `held` finds each time, so room can't stay taken for bytes that are gone. Nor
 * can two wait for each other: whoever is in the line holds nothing.
 */
export function createCopyRoom(options: {
    limit: number;
    held: () => CopiesHeld;
    /* What a copy is refused with once its session is over. */
    ended: () => Error;
}) {
    const reading = new Map<CopyHold, number>();
    const line: (Waiting & {
        settle: (hold: CopyHold | null) => void;
        refuse: (error: Error) => void;
    })[] = [];

    function hold(size: number) {
        const held: CopyHold = {
            release() {
                if (reading.delete(held)) look();
            },
        };
        reading.set(held, size);
        return held;
    }
    let looking = false;
    /* Lets in who fits now. Called whenever something held, or waiting, may have changed. */
    function look() {
        // Heard while it tells one that it waits: that changes nothing of what is held.
        if (looking || !line.length) return;
        looking = true;
        try {
            const held = options.held();
            const stays = held.paused + held.failed;
            let moving = held.moving;
            for (const size of reading.values()) moving += size;
            let turn = true;
            for (const next of line.slice()) {
                const leave = () => void line.splice(line.indexOf(next), 1);
                if (!next.still()) {
                    leave();
                    next.settle(null);
                    continue;
                }
                const all = moving + stays;
                if (turn && (!all || all + next.size <= options.limit)) {
                    leave();
                    moving += next.size;
                    next.settle(hold(next.size));
                    continue;
                }
                if (next.refused && !moving && !held.paused) {
                    leave();
                    next.refuse(new Error(COPIES_FAILED));
                    continue;
                }
                // Those behind one that the person keeps waiting go by it. Any other has its turn coming.
                const stuck = stays > 0 && stays + next.size > options.limit;
                if (!stuck) turn = false;
                next.waits?.(stuck);
            }
        } finally {
            looking = false;
        }
    }
    /* Room for `size`, once it is there; null where it isn't waited for any more. */
    function take(waiting: Waiting) {
        return new Promise<CopyHold | null>((settle, refuse) => {
            line.push({ ...waiting, settle, refuse });
            look();
        });
    }

    /*
     * Room for a copy about to be read, until its upload has its bytes (EnqueueInput.room). One that failed
     * still holds its bytes, for another try; where only such are left, that is said rather than waited for.
     * `stop`: it is waited for no longer, at once, and what it was aborted with is thrown.
     */
    async function roomForCopy(
        size: number,
        current: () => boolean,
        stop?: AbortSignal,
    ): Promise<CopyRoom> {
        let has: CopyHold | null = null;
        async function reserve() {
            let waited = false;
            const waits = () => void (waited = true);
            const still = () => current() && !stop?.aborted;
            stop?.addEventListener('abort', look);
            has = await take({ size, still, waits, refused: true }).finally(() =>
                stop?.removeEventListener('abort', look),
            );
            if (stop?.aborted) has?.release();
            stop?.throwIfAborted();
            if (!has) throw options.ended();
            // Over since it was let in.
            if (!current()) {
                has.release();
                throw options.ended();
            }
            return waited;
        }
        await reserve();
        return {
            async fit(now) {
                if (now === size) return false;
                const less = now < size;
                size = now;
                if (less && has) {
                    reading.set(has, now);
                    look();
                    return false;
                }
                // Given back while it waits: two that each wait for the other's would wait for ever.
                has?.release();
                return reserve();
            },
            release: () => has?.release(),
        };
    }
    return { look, take, roomForCopy };
}
