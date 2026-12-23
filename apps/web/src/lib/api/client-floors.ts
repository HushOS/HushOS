import { compareVersions } from '@hushos/drive/protocol';
import { groupWriteMinimums } from '@/lib/groups/group-write-floor';

/*
 * The oldest apps this server serves. The operator says so with DRIVE_CLIENT_MINIMUMS, and what is turned on
 * brings its own floor along: an app from before it would fail at it without a word, while every app tells its
 * person to update when it isn't served at all. The variable can only set it higher.
 */

/* By client name, any there is; one without a floor is served. The Mac app (`macos`) walks key changes as the phones do. */
const FLOORS = {
    /* DRIVE_PAST_KEYS_ENABLED: key changes that take a file's past keys along. */
    pastKeys: { web: '2.0.0', ios: '2.0.0', android: '2.0.0', macos: '2.0.0' },
} as const;

export type Floors = Record<keyof typeof FLOORS, boolean>;

/*
 * `configured` with the floors of what is on. The web's is never above `here`, this server's own version, which
 * is what the page it serves says: before the release the floor names, that page would be refused for good.
 */
export function servedMinimums(
    configured: ReadonlyMap<string, string>,
    on: Floors,
    here: string,
): ReadonlyMap<string, string> {
    let minimums = configured;
    for (const [feature, floor] of Object.entries(FLOORS)) {
        if (!on[feature as keyof Floors]) continue;
        const web = compareVersions(floor.web, here) > 0 ? here : floor.web;
        minimums = groupWriteMinimums(minimums, new Map(Object.entries({ ...floor, web })));
    }
    return minimums;
}
