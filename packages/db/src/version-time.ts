import { db } from './client';
import { isHeld, lockWorkspace } from './drive';
import {
    drivePlans,
    letGoAt,
    settingChangesAt,
    settingNow,
    setVersionTime,
    timeOf,
    type VersionTime,
} from './earlier-versions';
import { isHolder } from './kept';

export { goneByShorter } from './version-stays';

/*
 * How long a drive keeps its earlier versions, as somebody reads or chooses it (docs/version-history-design.md 1): for
 * their own files, or for a family's folders, which any manager may do.
 */

/* Both what was chosen and what counts: a shorter time counts a day later, and none of them without a plan. */
export async function readVersionTime(workspaceId: string, userId: string) {
    const drive = (await drivePlans(db, [workspaceId])).get(workspaceId);
    if (!drive) return null;
    const { keep } = timeOf(drive);
    const goesAt = letGoAt(drive);
    return {
        chosen: drive.keep,
        /* Null where that isn't known: the family has a plan that billing can't read, or never had one. */
        now: keep,
        /* For as long as the choice counts, which it does for a while after the plan's end too. */
        changesAt:
            keep === settingNow(drive, drive.now) ? settingChangesAt(drive, drive.now) : null,
        /* When a drive whose plan ended begins to keep them for 30 days only. Null until that is settled, and once it does. */
        goesAt: goesAt !== null && drive.now < goesAt ? goesAt : null,
        mayChoose:
            drive.known &&
            drive.live &&
            (await isHolder(db, workspaceId, userId)) &&
            !(await isHeld(db, userId, workspaceId)),
    };
}

/*
 * Only on a plan, as nothing else would come of it. What was chosen stays when the plan ends, and counts again with the
 * next one. All of it is asked under the drive's lock: they may have stopped managing the family since.
 */
export async function chooseVersionTime(
    workspaceId: string,
    userId: string,
    keep: VersionTime,
    shown?: VersionTime,
) {
    return db.transaction(async (tx) => {
        await lockWorkspace(tx, workspaceId, userId);
        if (!(await isHolder(tx, workspaceId, userId))) return 'forbidden' as const;
        const drive = (await drivePlans(tx, [workspaceId])).get(workspaceId);
        if (!drive?.known) return 'unknown' as const;
        if (!drive.live) return 'no-plan' as const;
        const set = await setVersionTime(tx, workspaceId, keep, shown);
        return set === 'stale' ? set : ('ok' as const);
    });
}
