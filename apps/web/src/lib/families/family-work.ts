import { folderWalkLock } from '@/lib/drive/folder-walk-lock';
import { keptFirst } from '@/lib/drive/kept-items';
import { familyContext } from '@/lib/families/families';
import { continueRemovals, replaceKeys, runDue } from '@/lib/groups/removal';
import { standing, standingFolder } from '@/lib/families/families-keys';
import {
    openArea,
    seeFamilyShares,
    walkArea,
    walkLeftForUpdate,
    walkPending,
} from '@/lib/families/spaces';
import { itemRunToWalk } from '@/lib/groups/walks';
import { readPending } from '@/lib/families/family-sharing';
import { setFamilyWork } from '@/lib/families/family-work-state';

export { useFamilyWork, type FamilyWork } from '@/lib/families/family-work-state';

/*
 * What a family page does on its own after each sync (1c step 7): first the
 * removals that stopped part way, then what route 3 says is due (grants for
 * everyone; for those who manage the family, departures marked left,
 * fold-ins, folders owed new keys, a previous top-folder key to repair), then
 * every key change still walking a folder, in the background. One pass per
 * family at a time; the latest sync that came while one ran starts the next.
 * Loaded with the family pages only.
 *
 * It takes no answer along: a pass may start long after the check that asked for it, and goes on for
 * long, so what stands for the family (families-keys.ts) is asked as it starts and before each step.
 * Once an answer closes the family, nothing more of it is begun.
 */

/* The family's folders, each as it stands when its turn comes; one let go of meanwhile is passed over. */
function* folders(groupId: string) {
    for (const { workspaceId } of standing(groupId)?.areas ?? []) {
        const now = standingFolder(groupId, workspaceId);
        if (now) yield now;
    }
}

const passes = new Map<string, Promise<void>>();
/* A sync that came while a pass ran: the next pass starts from it once this one ends. */
const queued = new Map<string, () => void>();

/*
 * After a sync of the family: what is due, then the walks. `onChanged` runs
 * when a removal ended or what was due moved something (a roster landed), so
 * the pages sync again and show it; a walk that ends says so itself (walks.ts familyWalkEndings).
 */
export function startFamilyWork(
    userId: string,
    groupId: string,
    options: {
        manager: boolean;
        /* The family's name, for what a removal that goes on here says. */
        family: string;
        onChanged: () => void;
    },
) {
    if (passes.has(groupId)) {
        queued.set(groupId, () => startFamilyWork(userId, groupId, options));
        return;
    }
    const ctx = familyContext(userId);
    setFamilyWork(groupId, { running: true });
    const pass = (async () => {
        // Something due landed, and the pages don't know yet.
        let untold = false;
        try {
            // Before any folder's keys change: what members' moves there replaced, put right first.
            if (options.manager)
                for (const area of folders(groupId))
                    if (area.write === 'writable') await keptFirst(area.workspaceId);
            if (!standing(groupId)) return;
            // A removal confirmed here that stopped part way goes on, before anything else that is due.
            // Asked on every device: one kept by someone who doesn't manage the family now is let go of.
            const removed = await continueRemovals(ctx, groupId, options.family);
            if (removed) options.onChanged();
            const now = standing(groupId);
            if (!now) return;
            const report = await runDue(ctx, groupId, {
                manager: options.manager,
                areas: now.areas,
                largerKeyWaits: now.view.largerKeyWaits === true,
                onLanded: () => (untold = true),
            });
            setFamilyWork(groupId, { error: null, needsCheck: report.needsCheck });
            untold = false;
            if (report.done.length > 0) options.onChanged();
            // What is shared now, seen at every check, on every member's device: any of them may walk
            // the key change after someone leaves, and carries what that person shared only if it
            // saw it listed while they were here.
            const after = standing(groupId);
            if (after) await seeFamilyShares(userId, groupId, after.view);
        } catch (error) {
            setFamilyWork(groupId, {
                error: error instanceof Error ? error.message : 'Please try again.',
            });
            // What landed before it shows all the same.
            if (untold) options.onChanged();
        }
        // A share or link this browser ended whose record a folder's list still holds (its write
        // failed) comes off it now, before a walk carries shares by that list.
        for (const area of folders(groupId)) {
            if (area.write !== 'writable' || readPending(userId, area.workspaceId).length === 0)
                continue;
            try {
                const { client } = await openArea(userId, groupId, area);
                await client.retryFamilyRemovals(area.workspaceId);
            } catch {
                // Kept, and tried again at the next sync or list write.
            }
        }
        // Everyone walks what is running (the server lets any member): a walk resumes from the
        // server's state at every sync, one tab per folder.
        const areas = standing(groupId)?.areas;
        if (areas) walkPending(userId, groupId, areas, { manager: options.manager });
        // A manager's device gives new keys to every item whose family share ended and that
        // still has none (the device that ended it may have stopped, or a setting ended many):
        // a Drive key change each, and the top folder's through Replace keys.
        if (options.manager)
            for (const area of folders(groupId)) {
                if (area.write !== 'writable') continue;
                const rotation = area.view.rotation;
                // An item's key change that stopped part way holds every later one: finished
                // first (joining the walk walkPending started), then the rest that is due.
                // A member list's own key change is the roster's to finish.
                if (rotation && !itemRunToWalk(area, { userId, manager: true })) continue;
                // Nor is one that only an update finishes walked again at every check.
                if (walkLeftForUpdate(area)) continue;
                try {
                    if (rotation)
                        await walkArea(userId, groupId, {
                            workspaceId: area.workspaceId,
                            rotationId: rotation.id,
                            nodeId: rotation.nodeId,
                            targetEpoch: rotation.targetEpoch,
                        });
                    const { client } = await openArea(userId, groupId, area);
                    const done = await folderWalkLock(area.workspaceId, () =>
                        client.rekeyDue(area.workspaceId),
                    );
                    if (done.some((item) => item.result === 'top'))
                        await replaceKeys(ctx, groupId, area.workspaceId);
                    if (done.length > 0) options.onChanged();
                } catch {
                    // Taken up again at the next sync.
                }
            }
    })().finally(() => {
        passes.delete(groupId);
        setFamilyWork(groupId, { running: false });
        const next = queued.get(groupId);
        queued.delete(groupId);
        next?.();
    });
    passes.set(groupId, pass);
}
