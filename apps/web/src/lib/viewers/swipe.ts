/*
 * Swiping between the folder's files in the viewer, on a touch screen: whether a finger's move is a
 * swipe at all, and whether a finished one goes to the previous or the next file. The same rule as
 * iOS's ViewerSwipe and Android's pager: a quarter of the width, or a flick of 400 points a second.
 */

/* How far a finger moves before the move is read as across or along (CSS pixels). */
export const SWIPE_SLOP = 10;
/* A move is across when it goes this many times further sideways than down. */
export const SWIPE_ACROSS = 1.2;
/* A swipe past this share of the viewer's width goes on to the next file. */
export const SWIPE_DISTANCE = 0.25;
/* A flick this fast (pixels per millisecond, 400 a second) goes on however short it was... */
export const SWIPE_FLICK = 0.4;
/* ...once it has moved this far: a tap that slips is not a flick. */
export const SWIPE_FLICK_MIN = 20;

export type SwipeAxis = 'across' | 'along';

/* What a move reads as so far: nothing yet (still within the slop), across (a swipe), or along (a scroll). */
export function swipeAxis(dx: number, dy: number): SwipeAxis | null {
    if (Math.hypot(dx, dy) < SWIPE_SLOP) return null;
    return Math.abs(dx) > Math.abs(dy) * SWIPE_ACROSS ? 'across' : 'along';
}

/*
 * Where a finished swipe goes: -1 to the previous file (the finger moved right), 1 to the next,
 * 0 to stay. `velocity` is the finger's speed across at the end, in pixels per millisecond.
 * `from`: how far the file is from its place, which is further than the finger went when it caught
 * one still sliding: how far is measured by it, a flick by this touch's own movement.
 */
export function swipeStep({
    dx,
    from = dx,
    dy,
    velocity,
    width,
}: {
    dx: number;
    from?: number;
    dy: number;
    velocity: number;
    width: number;
}): -1 | 0 | 1 {
    // Ended up more down than across: a scroll that wandered, not a swipe.
    if (Math.abs(dy) >= Math.abs(dx)) return 0;
    // Never against the finger: a file caught far out and brought nearer its place stays.
    const far =
        width > 0 && Math.abs(from) >= width * SWIPE_DISTANCE && Math.sign(from) === Math.sign(dx);
    // A flick counts only in the direction the finger went.
    const flick =
        Math.abs(dx) >= SWIPE_FLICK_MIN &&
        Math.abs(velocity) >= SWIPE_FLICK &&
        Math.sign(velocity) === Math.sign(dx);
    if (!far && !flick) return 0;
    return dx < 0 ? 1 : -1;
}

/*
 * Whether a swipe may start at all: not while the text editor or an earlier version is open (where
 * stepping is off), not with one file, and not while the page is pinch-zoomed in (the finger pans
 * the picture then).
 */
export function swipeAllowed({
    editing,
    version,
    files,
    zoom,
}: {
    editing: boolean;
    version: boolean;
    files: number;
    zoom: number;
}): boolean {
    return !editing && !version && files > 1 && zoom <= 1.01;
}

/* How far the content follows the finger: all the way towards a file, a quarter of it past the ends. */
export function swipeOffset(dx: number, hasPrevious: boolean, hasNext: boolean): number {
    const towards = dx > 0 ? hasPrevious : hasNext;
    return towards ? dx : dx / 4;
}

/*
 * The move that would have put the content at `offset` (swipeOffset the other way round): what a
 * finger landing on content still sliding has already moved, so it goes on from there.
 */
export function swipeFrom(offset: number, hasPrevious: boolean, hasNext: boolean): number {
    const towards = offset > 0 ? hasPrevious : hasNext;
    return towards ? offset : offset * 4;
}

/* A finger that rests this long (milliseconds) before it lifts has stopped: no flick, as Android's VelocityTracker reads it. */
export const SWIPE_STOPPED = 40;

/*
 * The finger's speed across at the end of a move (pixels per millisecond), over the moves in its last
 * tenth of a second; none when it rested before lifting at `liftedAt`.
 */
export function swipeVelocity(
    samples: readonly { x: number; t: number }[],
    liftedAt?: number,
): number {
    const last = samples.at(-1);
    if (!last) return 0;
    if (liftedAt !== undefined && liftedAt - last.t > SWIPE_STOPPED) return 0;
    const first = samples.find((sample) => last.t - sample.t <= 100) ?? last;
    return last.t > first.t ? (last.x - first.x) / (last.t - first.t) : 0;
}
