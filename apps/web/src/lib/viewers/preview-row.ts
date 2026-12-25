/*
 * Where the small pictures under an open photo stand, with the one in the middle wider and a gap on both
 * its sides (docs/photos-design.md 4.5): the phones' measures. In pixels from the middle of the row.
 */
export const ROW_STEP = 48;
const SIDE = 46;
const WIDER = 26;
const APART = WIDER / 2 + 8;

/* `off`: how many places from the middle, in parts of one while it slides. */
export function smallAt(off: number) {
    const width = SIDE + WIDER * Math.max(0, 1 - Math.abs(off));
    const middle = off * ROW_STEP + Math.max(-1, Math.min(1, off)) * APART;
    return { left: middle - width / 2, width };
}
/* The one at `x`, or nearest to it, of `count`; `now` is in the middle. */
export function smallUnder(x: number, now: number, count: number) {
    let [found, nearest] = [0, Infinity];
    const about = Math.round(now + x / ROW_STEP);
    for (let at = Math.max(0, about - 2); at <= Math.min(count - 1, about + 2); at++) {
        const { left, width } = smallAt(at - now);
        const far = Math.max(left - x, x - left - width, 0);
        if (far < nearest) [found, nearest] = [at, far];
    }
    return nearest === Infinity ? Math.min(count - 1, Math.max(0, about)) : found;
}
/* What is there at `to`, or fewer than `within` from it on its side of `from`: those further on come first. */
export function reached<T>(
    to: number,
    from: number,
    count: number,
    within: number,
    there: (at: number) => T | null,
): T | null {
    const way = to < from ? -1 : 1;
    for (let at = to; at >= 0 && at < count && Math.abs(at - to) < within; at += way) {
        const found = there(at);
        if (found) return found;
    }
    for (let at = to - way; (at - from) * way > 0 && Math.abs(at - to) < within; at -= way) {
        const found = there(at);
        if (found) return found;
    }
    return null;
}
