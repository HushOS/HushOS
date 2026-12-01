import type { DriveNode } from '@hushos/drive/client';
import { editRedacts, type EditOp } from './edit-ops';
import type { WhoCanOpen } from './who-can-open';

/*
 * How an edited image is saved (docs/editing-design.md, section 2, "Redaction"; section 3). History
 * is not a hiding place: an earlier version stays 30 days for everyone who can open the file, so an
 * edit whose point is to remove something (a redaction, or a shared photo's location) asks first,
 * and its default saves a new file beside the source, the original untouched. Replace and delete
 * the original saves a new version, then deletes every earlier one, as the versions dialog does
 * (`DELETE /api/drive/versions/:id`), and only once the version just saved is the current one.
 */

export type { WhoCanOpen };

/* What the next save asks first: nothing, the redaction's choices or the location's. */
export type SaveQuestion = 'redacted' | 'location' | null;

/*
 * The question a save asks. `sinceSave`: the operations recorded since this session's last save
 * (all of them before the first). A redaction added since then asks, whatever was saved before: the
 * version that save left in the history doesn't have it. A shared photo's location asks only at the
 * first save: once saved, the current version carries none, and an earlier one that does was this
 * question's to settle. A HEIC is never asked: it always saves a new JPEG beside the original.
 */
export function saveQuestion(edit: {
    heic: boolean;
    sinceSave: readonly EditOp[];
    firstSave: boolean;
    location: boolean;
    /* Null where it isn't known (a list that doesn't say): taken as shared. */
    whoCanOpen: WhoCanOpen | null | undefined;
}): SaveQuestion {
    if (edit.heic) return null;
    if (editRedacts(edit.sinceSave)) return 'redacted';
    if (!edit.firstSave || !edit.location) return null;
    return isShared(edit.whoCanOpen) ? 'location' : null;
}

export function isShared(who: WhoCanOpen | null | undefined) {
    if (!who) return true;
    return who.kind === 'others' || who.people.length > 0 || who.links > 0;
}

/* "Sam, Alex and anyone with the link": who could already have opened or kept it; null when nobody. */
export function whoCouldHaveIt(who: WhoCanOpen | null | undefined): string | null {
    if (!who || who.kind === 'others') return 'People who can open this folder';
    const parts = who.people.map((person) => person.name.trim() || 'Someone');
    if (who.links > 0) parts.push(parts.length ? 'anyone with the link' : 'Anyone with the link');
    if (!parts.length) return null;
    return parts.length === 1 ? parts[0]! : `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}`;
}

export type VersionsClient = {
    versions(node: DriveNode): Promise<readonly { id: string; current: boolean }[]>;
    discardVersion(node: DriveNode, versionId: string): Promise<void>;
};

export type Purged =
    /* Every earlier version deleted (none may have been left). */
    | { status: 'purged'; deleted: number }
    /* Some couldn't be deleted (refused, or no answer); they are still in the file's history. */
    | { status: 'partial'; deleted: number; left: number }
    /* The current version isn't the one this save made: nothing was deleted. */
    | { status: 'not-current' };

/*
 * Deletes every version of `file` but `saved`, the version the save just made, only while `saved`
 * is the current one: a version someone else saved since stays, and so does everything under it.
 * Each earlier version is deleted on its own; one that fails leaves the rest to go on.
 */
export async function purgeEarlierVersions(
    client: VersionsClient,
    file: DriveNode,
    saved: string,
): Promise<Purged> {
    const listed = await client.versions(file);
    const current = listed.find((version) => version.current);
    if (!current || current.id !== saved) return { status: 'not-current' };
    let deleted = 0;
    let left = 0;
    for (const version of listed) {
        if (version.current || version.id === saved) continue;
        try {
            await client.discardVersion(file, version.id);
            deleted++;
        } catch {
            left++;
        }
    }
    return left ? { status: 'partial', deleted, left } : { status: 'purged', deleted };
}
