/*
 * How long an upload takes to show and to land, as User Timing marks: `upload:picked` as files
 * are queued, `upload:pending-shown` once a pending row is drawn (usePendingRows), `upload:begin`
 * once the server has begun it, `upload:complete` once it is published, `upload:row-shown` once
 * its own row is in the listing.
 */
export type UploadMark = 'upload:picked' | 'upload:begin' | 'upload:complete' | 'upload:row-shown';
export function markUpload(name: UploadMark) {
    if (typeof performance !== 'undefined' && performance.mark) performance.mark(name);
}
