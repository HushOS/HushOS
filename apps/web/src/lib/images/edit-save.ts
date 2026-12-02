import type { DriveNode } from '@hushos/drive/client';
import { editRedacts, type EditOp } from './edit-ops';
import type { WhoCanOpen } from './who-can-open';

/*
 * How an edited image is saved (docs/editing-design.md, section 2, "Redaction"; section 3). History
 * is not a hiding place: an earlier version stays 30 days for everyone who can open the file, so an
 * edit whose point is to remove something (a redaction, or a shared photo's location with Remove
 * location and camera details on) asks first,
 * and its default saves a new file beside the source, the original untouched. Replace and delete
 * the original saves a new version, then deletes every earlier one, as the versions dialog does
 * (`DELETE /api/drive/versions/:id`), and only once the version just saved is the current one.
 */

export type { WhoCanOpen };

/* What the next save asks first: nothing, the redaction's choices or the location's. */
export type SaveQuestion = 'redacted' | 'location' | null;

/* How a save goes: what it asks first, and why a new file is saved apart, for its name. */
export type SavePlan = { ask: SaveQuestion; mark: 'none' | 'redacted' | 'no-location' };

/* What a save renders: the operations, and whether the photo's details go. */
export type Edit = { ops: readonly EditOp[]; removeDetails: boolean };

/*
 * What the versions a save would leave behind it may still show, with nobody asked about it
 * (docs/editing-design.md, "As built: the photo's details", the table): `ops`, the operations every one
 * of them has, so a redaction past these is only in the new version; `location`, whether one of them
 * may name a place.
 */
export type Behind = { ops: readonly EditOp[]; location: boolean };

/* The file as opened: one version, with nothing done to it. */
export const behindOpened = (location: boolean): Behind => ({ ops: [], location });

/*
 * Save on top: behind it is someone else's version, which this session never read. It may hold anything
 * the edit removes, whatever was settled before it came.
 */
export const BEHIND_THEIRS: Behind = { ops: [], location: true };

/*
 * What is behind the next save, once one of `edit` landed over `behind`. `cleaned`: it left no other
 * version (a new file, or every earlier version deleted). `location`: the photo as opened has one, so a
 * version saved with its details does too.
 */
export function behindAfter(save: {
    behind: Behind;
    edit: Edit;
    cleaned: boolean;
    location: boolean;
}): Behind {
    const own = save.location && !save.edit.removeDetails;
    if (save.cleaned) return { ops: save.edit.ops, location: own };
    return {
        ops: save.edit.ops.slice(0, shared(save.edit.ops, save.behind.ops)),
        location: save.behind.location || own,
    };
}

/* How many operations two lists start with alike. */
function shared(a: readonly EditOp[], b: readonly EditOp[]) {
    let i = 0;
    while (i < a.length && i < b.length && a[i] === b[i]) i++;
    return i;
}

/*
 * The question a save of `edit` asks. A redaction that a version behind it doesn't have asks, whoever
 * can open the file. A photo's location asks only when this save removes it, a version behind it may
 * still show it, and the file the save writes is shared. A HEIC is never asked: it always saves a new
 * JPEG beside the original, whose name says the same (`mark`).
 */
export function savePlan({
    heic,
    edit,
    behind,
    whoCanOpen,
}: {
    heic: boolean;
    edit: Edit;
    behind: Behind;
    /* Of the file this save writes, now. Null where it can't be told: taken as shared. */
    whoCanOpen: WhoCanOpen | null;
}): SavePlan {
    const mark = editRedacts(edit.ops.slice(shared(edit.ops, behind.ops)))
        ? 'redacted'
        : edit.removeDetails && behind.location && isShared(whoCanOpen)
          ? 'no-location'
          : 'none';
    if (heic || mark === 'none') return { ask: null, mark };
    return { ask: mark === 'redacted' ? 'redacted' : 'location', mark };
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
    /* `whileCurrent`: the server deletes only while that version is still current (409 `stale` otherwise). */
    discardVersion(node: DriveNode, versionId: string, whileCurrent: string): Promise<void>;
};

export type Purged =
    /* Every earlier version deleted (none may have been left). */
    | { status: 'purged'; deleted: number }
    /*
     * Some couldn't be deleted (refused, or no answer; or `moved`: someone else's version became
     * current part way, and the rest were kept); they are still in the file's history.
     */
    | { status: 'partial'; deleted: number; left: number; moved?: boolean }
    /* The current version isn't the one this save made: nothing was deleted. */
    | { status: 'not-current' }
    /*
     * The server is from before deletes held to a version (it has no such route, 404): nothing was
     * deleted, and nothing is tried on the plain route, which it would serve under any version.
     */
    | { status: 'unsupported' };

/*
 * Deletes every version of `file` but `saved`, the version the save just made, only while `saved`
 * is the current one: a version someone else saved since stays, and so does everything under it.
 * The listing's look is only the first check: each delete names `saved` and the server refuses it,
 * in the delete's own transaction, once another version is current, and the purge stops there. A
 * server from before such deletes (404 on their route) stops it too, nothing deleted. Each earlier
 * version is deleted on its own; one that fails for any other reason leaves the rest to go on, and
 * then the history is read again: a delete that landed with its answer lost counts as done, so
 * only `saved` left, and current, is a purge. `stop`, once aborted, ends it before the next request.
 */
export async function purgeEarlierVersions(
    client: VersionsClient,
    file: DriveNode,
    saved: string,
    stop?: AbortSignal,
): Promise<Purged> {
    const listed = await client.versions(file);
    const current = listed.find((version) => version.current);
    if (!current || current.id !== saved) return { status: 'not-current' };
    const earlier = listed.filter((version) => !version.current && version.id !== saved);
    let deleted = 0;
    let left = 0;
    for (const version of earlier) {
        if (stop?.aborted) return { status: 'partial', deleted, left: earlier.length - deleted };
        try {
            await client.discardVersion(file, version.id, saved);
            deleted++;
        } catch (error) {
            // Someone else's version is current now: nothing more is deleted under it.
            if (isStale(error))
                return deleted
                    ? { status: 'partial', deleted, left: 0, moved: true }
                    : { status: 'not-current' };
            if (isTooOld(error)) return { status: 'unsupported' };
            left++;
        }
    }
    if (!left) return { status: 'purged', deleted };
    if (stop?.aborted) return { status: 'partial', deleted, left };
    // A failure may be a delete that landed and lost its answer: what the history holds now decides.
    const now = await client.versions(file).catch(() => null);
    if (now?.length === 1 && now[0]!.id === saved && now[0]!.current)
        return { status: 'purged', deleted: earlier.length };
    return { status: 'partial', deleted, left };
}

/*
 * A server without the held delete's route: its 501 for a Drive route it doesn't define (`unsupported`,
 * every server since such routes answered so), or an older one's 404 that isn't the route's own "no
 * such version".
 */
function isTooOld(error: unknown) {
    if (typeof error !== 'object' || error === null) return false;
    const { status, code } = error as { status?: unknown; code?: unknown };
    return status === 501 || (status === 404 && code !== 'not-found');
}

/* The server's refusal of a delete whose `whileCurrent` is no longer current. */
function isStale(error: unknown) {
    return (
        typeof error === 'object' &&
        error !== null &&
        'code' in error &&
        (error as { code?: unknown }).code === 'stale'
    );
}

/* A save that met someone else's newer version: a plain version, or Replace and delete the original. */
export type StaleAttempt =
    | { mode: 'version' }
    | { mode: 'replace'; mark: 'redacted' | 'no-location' };

/*
 * Save on top after `attempt` was refused stale: `plan` is what the same edit gets now, over their
 * version (BEHIND_THEIRS) and with who can open the file asked again, since it may have been shared
 * while the choices were up. A plain version
 * asks what that plan asks, else just goes. Replace and delete the original asks its confirmation
 * again, since what it deletes is now their version's history too, never a plain version that leaves
 * the original in it.
 */
export function saveOnTop(
    attempt: StaleAttempt,
    plan: SavePlan,
): { do: 'save' } | { do: 'ask' | 'confirm'; reason: Exclude<SaveQuestion, null> } {
    if (attempt.mode === 'replace')
        return { do: 'confirm', reason: attempt.mark === 'no-location' ? 'location' : 'redacted' };
    return plan.ask ? { do: 'ask', reason: plan.ask } : { do: 'save' };
}

/* Save as a copy after a stale save: a redacted or location-free edit's copy keeps its mark in its name. */
export function copyAfterStale(attempt: StaleAttempt) {
    return attempt.mode === 'replace'
        ? { mode: 'file' as const, mark: attempt.mark }
        : { mode: 'file' as const, mark: 'none' as const, asCopy: true };
}
