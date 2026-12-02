/*
 * What a person is told when a family folder's list of shares fell behind what
 * the server did (docs/family-sharing-design.md 3): a share or link it granted
 * that the list didn't take (Android says the same), or one it ended that the
 * list still holds. Kept apart from family-sharing.ts so Drive's share sheet
 * doesn't load the families layer for two sentences.
 */
export const NOT_LISTED =
    'Shared, but your family’s list of shares didn’t update, so a key change may end it. Share it again to fix it.';
/* The server's words for a share the family's setting doesn't allow (packages/drive server `family-sharing`). */
export const MAY_NOT_SHARE = 'Your family’s managers haven’t turned on sharing for you.';
export const NOT_UNLISTED =
    'Ended, but your family’s list of shares didn’t update yet. HushOS tries again the next time it checks your family.';
