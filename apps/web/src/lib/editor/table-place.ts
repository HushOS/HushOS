/*
 * Where a pointer is among a table's rows or columns: the Table tab's + between two of them, and
 * where a dragged one would drop (components/drive/viewers/table-handles.tsx). A boundary is the line
 * before a row or column: 0 before the first, as many as there are after the last.
 */

/* Where each row or column ends along the axis, in order (the first starts at 0): an array, or the same worked out. */
export type Ends = { readonly length: number; at(index: number): number | undefined };

/* The boundary nearest to `at` along the axis. */
export function boundaryAt(ends: Ends, at: number) {
    // The first row or column that ends past `at`: the pointer is in it, nearer to one of its sides.
    let [low, high] = [0, ends.length];
    while (low < high) {
        const middle = (low + high) >> 1;
        if (ends.at(middle)! <= at) low = middle + 1;
        else high = middle;
    }
    if (low === ends.length) return low;
    const start = low === 0 ? 0 : ends.at(low - 1)!;
    return at - start < ends.at(low)! - at ? low : low + 1;
}

/* Where along the axis a boundary is. */
export const boundaryStart = (ends: Ends, boundary: number) =>
    boundary === 0 ? 0 : ends.at(boundary - 1)!;

/* The place a row or column dropped at a boundary takes, or null when that is where it is. */
export function dropPlace(from: number, boundary: number) {
    const to = boundary > from ? boundary - 1 : boundary;
    return to === from ? null : to;
}

/* How near an edge a drag scrolls the table, and how far each frame, in pixels, at the edge and past it. */
const EDGE = 40;
const FASTEST = 16;

/* How far the table scrolls this frame while a drag is at `at`, between the edges `start` and `end`. */
export function edgeScroll(at: number, start: number, end: number) {
    const into = (distance: number) => Math.min(1, Math.max(0, (EDGE - distance) / EDGE));
    return Math.round((into(end - at) - into(at - start)) * FASTEST);
}
