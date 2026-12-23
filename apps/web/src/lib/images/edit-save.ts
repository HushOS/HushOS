import type { DriveNode } from '@hushos/drive/client';
import { hidesMore, type TextInk } from './edit-marks';
import { editedName, type EditOp, type Size } from './edit-ops';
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

/* What a version shows of what an edit can take away: the operations it has, and whether it may name a place. */
export type Shown = { ops: readonly EditOp[]; location: boolean };

/*
 * A photo this editor never writes over: it could only write a HEIC as a JPEG, and a motion photo without its
 * video. The first save makes a new file beside it, and the session goes on with that.
 */
export const savedApart = ({ kind, motion }: { kind: string; motion: boolean }) =>
    kind === 'heif' || motion;

/* A version this session never read: the photo as it may have been, everything an edit takes away in sight. */
export const UNREAD: Shown = { ops: [], location: true };

/*
 * The versions of the file being written that this session knows (docs/editing-design.md, "As built: the
 * photo's details", the table): the one it was opened at, or a copy's first, and each it saved since.
 */
export type Known = ReadonlyMap<string, Shown>;

export const knownOpened = (versionId: string | null, shown: Shown): Known =>
    new Map(versionId ? [[versionId, shown]] : []);

/* `edit` saved as `versionId` of the same file, of a photo that had a location or not. */
export const knownSaved = (
    known: Known,
    versionId: string | null,
    edit: Edit,
    location: boolean,
): Known => new Map([...known, ...knownOpened(versionId, shownBy(edit, location))]);

export const shownBy = (edit: Edit, location: boolean): Shown => ({
    ops: edit.ops,
    location: location && !edit.removeDetails,
});

/*
 * What a save over the version `over` would leave in the history: what each version there shows, from
 * the file's list as the server has it now. Any of them this session doesn't know may show anything,
 * whatever version is current and however old it is. No list, or one without the version the save goes
 * over, says nothing.
 */
export function behind(
    known: Known,
    listed: readonly { id: string }[] | null,
    over: string | null,
): readonly Shown[] {
    if (!listed?.some((version) => version.id === over)) return [UNREAD];
    return [...new Set(listed.map((version) => known.get(version.id) ?? UNREAD))];
}

/*
 * The question a save of `edit` asks. A redaction asks, whoever can open the file, where the save would
 * hide anything a version behind it shows: each is compared with the edit as a picture (`hidesMore`),
 * since a mark moved or changed in place hides or uncovers without an operation more. A photo's location
 * asks only when this save removes it, a version behind it may still show it, and the file the save
 * writes is shared. A HEIC or a motion photo (`apart`) is never asked: its first save always makes a new
 * picture beside it, whose name says the same (`mark`).
 */
export function savePlan({
    apart,
    source,
    textInk,
    edit,
    behind,
    whoCanOpen,
}: {
    /* This save makes a new file, whatever it does (`savedApart`, or into the person's own files). */
    apart: boolean;
    /* The photo's upright size, which every list here starts from. */
    source: Size;
    /* Where this browser's font puts a text's letters. */
    textInk: TextInk;
    edit: Edit;
    behind: readonly Shown[];
    /* Of the file this save writes, now. Null where it can't be told: taken as shared. */
    whoCanOpen: WhoCanOpen | null;
}): SavePlan {
    const mark = behind.some((shown) => hidesMore(source, shown.ops, edit.ops, textInk))
        ? 'redacted'
        : edit.removeDetails && behind.some((shown) => shown.location) && isShared(whoCanOpen)
          ? 'no-location'
          : 'none';
    if (apart || mark === 'none') return { ask: null, mark };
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
    /* Every version there is, or null where this account isn't told of all of them. */
    versionsNow(node: DriveNode): Promise<readonly { id: string; current: boolean }[] | null>;
    /* `whileCurrent`: the server deletes only while that version is still current (409 `stale` otherwise). */
    discardVersion(node: DriveNode, versionId: string, whileCurrent: string): Promise<void>;
    /* Waits until the file's place takes writes again (DriveClient): its news first, or a key change. */
    admitQueued(workspaceId: string): Promise<void>;
};

export type Purged =
    /* Every earlier version deleted (none may have been left). */
    | { status: 'purged'; deleted: number }
    /*
     * Some couldn't be deleted (refused, or no answer; or `moved`: someone else's version became
     * current part way, and the rest were kept); they are still in the file's history.
     */
    | { status: 'partial'; deleted: number; left: number; moved?: boolean }
    /* What the file's history holds can't be told, by somebody who may only read it by now: nothing was deleted. */
    | { status: 'unknown' }
    /* The current version isn't the one this save made: nothing was deleted. */
    | { status: 'not-current' }
    /* A sign-out started, or the device locked, part way: nothing more was asked, and nobody is told. */
    | { status: 'over' }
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
 * only `saved` left, and current, is a purge, by a list that has every version. `stands` is asked before every request, the listings
 * included (lib/account/device-session.ts `sessionNow`, taken as the save began): a confirmed deletion
 * never goes on into a sign-out, or for whoever signs in next. Each waits for the file's place to take
 * writes: news from elsewhere that moment would otherwise leave the original in the history. `stop`, once aborted, ends it before the
 * next deletion.
 */
export async function purgeEarlierVersions(
    client: VersionsClient,
    file: DriveNode,
    saved: string,
    stands: () => boolean,
    stop?: AbortSignal,
): Promise<Purged> {
    if (!stands()) return { status: 'over' };
    const listed = await client.versionsNow(file);
    if (!listed) return { status: 'unknown' };
    const current = listed.find((version) => version.current);
    if (!current || current.id !== saved) return { status: 'not-current' };
    const earlier = listed.filter((version) => !version.current && version.id !== saved);
    let deleted = 0;
    let left = 0;
    for (const version of earlier) {
        if (!stands()) return { status: 'over' };
        if (stop?.aborted) return { status: 'partial', deleted, left: earlier.length - deleted };
        try {
            await client.admitQueued(file.workspaceId);
            if (!stands()) return { status: 'over' };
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
    if (!stands()) return { status: 'over' };
    // A failure may be a delete that landed and lost its answer: what the history holds now decides.
    const now = await client.versionsNow(file).catch(() => null);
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

/*
 * A save that met someone else's newer version, or its folder gone: a plain version, Replace and delete
 * the original, or a new file, held with what decided its name.
 */
export type StaleAttempt =
    | { mode: 'version' }
    | { mode: 'file'; mark: SavePlan['mark']; asCopy?: boolean }
    | { mode: 'replace'; mark: 'redacted' | 'no-location' };

/*
 * What a save does with its plan. Save on top of a Replace and delete (`attempt`, refused as stale) asks
 * its confirmation again whatever the plan says now, since what it deletes is also their version's
 * history, and never becomes a plain version that leaves the original in it. Where the versions there
 * now aren't all this person's to delete (`mayReplace`), it asks the question, whose answer is a new file.
 */
export function nextStep(
    plan: SavePlan,
    attempt: StaleAttempt | null,
    mayReplace: boolean,
): { do: 'save' } | { do: 'ask' | 'confirm'; reason: Exclude<SaveQuestion, null> } {
    if (attempt?.mode === 'replace')
        return {
            do: mayReplace ? 'confirm' : 'ask',
            reason: attempt.mark === 'no-location' ? 'location' : 'redacted',
        };
    return plan.ask ? { do: 'ask', reason: plan.ask } : { do: 'save' };
}

/* What a refused save was, for its choices. */
export function attemptOf(how: {
    mode: StaleAttempt['mode'];
    mark?: SavePlan['mark'];
    asCopy?: boolean;
}): StaleAttempt {
    if (how.mode === 'file') return { mode: 'file', mark: how.mark ?? 'none', asCopy: how.asCopy };
    return how.mode === 'replace' && how.mark && how.mark !== 'none'
        ? { mode: 'replace', mark: how.mark }
        : { mode: 'version' };
}

/*
 * Save as a copy, or to My files, after a stale save: a redacted or location-free edit's copy keeps its
 * mark in its name, and a refused new file is the same new file again.
 */
export function copyAfterStale(attempt: StaleAttempt) {
    if (attempt.mode === 'file') return attempt;
    return attempt.mode === 'replace'
        ? { mode: 'file' as const, mark: attempt.mark }
        : { mode: 'file' as const, mark: 'none' as const, asCopy: true };
}

/* A new file's name: the photo's own, marked, a HEIC's as the JPEG it became; `asCopy`, the name of the file being written. */
export const newFileName = (
    photo: { name: string; heic: boolean },
    target: string,
    how: { mark: SavePlan['mark']; asCopy?: boolean },
) => (how.asCopy ? target : (editedName(photo.name, photo.heic, how.mark) ?? target));
