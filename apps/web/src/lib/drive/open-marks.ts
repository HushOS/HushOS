/*
 * How long the drive takes to show its first rows (docs/fast-open-design.md, section 4), as User Timing marks counted from
 * the page's start (`open:catalogue-ready`, the whole tree open, is made in packages/drive): `performance.getEntriesByType('mark')` in the console or a browser test, and the Performance panel's
 * Timings track. Each mark is made once per page load; a later unlock or a move between pages adds nothing.
 */
export type OpenMark = 'open:unlocked' | 'open:drive-opened' | 'open:first-rows';

const made = new Set<OpenMark>();

export function markOpen(name: OpenMark) {
    if (made.has(name) || typeof performance === 'undefined' || !performance.mark) return;
    made.add(name);
    performance.mark(name);
}
