/*
 * How long the drive takes to show its first rows (docs/fast-open-design.md, section 4), as User Timing marks counted from
 * the page's start (`open:catalogue-ready`, the whole tree open, is made in packages/drive): `performance.getEntriesByType('mark')` in the console or a browser test, and the Performance panel's
 * Timings track. Each mark is made once per page load; a later unlock or a move between pages adds nothing.
 *
 * A family's folder has two of its own (docs/family-fast-open-design.md, section 5): `open:family-rows`, its first rows on
 * the screen, wherever they came from, and `open:family-ready`, the family checked with the server and the folder's keys
 * open from what it served, after which anything may be done there.
 */
export type OpenMark =
    | 'open:unlocked'
    | 'open:drive-opened'
    | 'open:first-rows'
    | 'open:family-rows'
    | 'open:family-ready';

const made = new Set<OpenMark>();

export function markOpen(name: OpenMark) {
    if (made.has(name) || typeof performance === 'undefined' || !performance.mark) return;
    made.add(name);
    performance.mark(name);
}
