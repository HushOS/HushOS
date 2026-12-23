/*
 * A request that never reached the server fails with the browser's own words:
 * "Failed to fetch" (Chromium), "Load failed" (Safari), "NetworkError when
 * attempting to fetch resource." (Firefox). Said instead as what to do.
 */
export const OFFLINE_WORDS = 'Couldn’t reach HushOS. Check your connection and try again.';
export function isNetworkFailure(message: string | null | undefined) {
    return Boolean(message && /^(failed to fetch|load failed|networkerror\b)/i.test(message));
}
