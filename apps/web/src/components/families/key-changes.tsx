import { useQueryClient } from '@tanstack/react-query';
import { Spinner } from '@/components/shared/motion';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { toast } from '@/components/ui/toast';
import { keptFirst } from '@/lib/drive/kept-items';
import { useFamilyWork } from '@/lib/families/family-work';
import { afterFamilyChange, familyContext } from '@/lib/families/families';
import { errorCopy, outcomeCopy } from '@/lib/groups/copy';
import { replaceKeys } from '@/lib/groups/removal';
import type { AreaState } from '@/lib/groups/sync';
import { cue } from '@/lib/platform/sounds';
import { useFamilyWalks, type FamilyWalk } from '@/lib/families/spaces';

/*
 * Key changes on the family page (1c step 7): how far the walk of each family
 * folder has got after a removal, a departure or Replace keys (the walk runs
 * in the background on a manager's device and resumes on the next open), and
 * Replace keys itself, under Technical details for those who manage the
 * family. Folder names are sealed in their top folders; one that did not open
 * here is "A family folder".
 */

export function KeyChangeNotice({
    groupId,
    family,
    areas,
    manager,
}: {
    groupId: string;
    family: string;
    areas: readonly AreaState[];
    manager: boolean;
}) {
    const walks = useFamilyWalks(groupId);
    const work = useFamilyWork(groupId);
    const nameOf = (workspaceId: string) =>
        areas.find((area) => area.workspaceId === workspaceId)?.name ?? 'A family folder';
    const running = areas.filter((area) => area.view.rotation !== null);
    // What only a manager's device can put right: a member is told who finishes it.
    const failed = walks.filter(
        (walk) =>
            walk.error !== null &&
            !walk.waiting &&
            // An updated app may have finished it meanwhile, on another device.
            (walk.retry !== 'update' ||
                running.some((area) => area.workspaceId === walk.workspaceId)),
    );
    // Items with a share or link wait for the folder's list: said with the walk, as what comes next.
    const waiting = walks.find((walk) => walk.waiting)?.error ?? null;
    const done = walks.reduce((sum, walk) => sum + walk.done, 0);
    return (
        <>
            {running.length > 0 && (
                <Alert variant="info" data-key-change="walking">
                    <AlertTitle>Replacing keys in the family folders</AlertTitle>
                    <AlertDescription>
                        {running.length === 1
                            ? `${nameOf(running[0]!.workspaceId)} is getting new keys.`
                            : `${running.length} folders are getting new keys.`}{' '}
                        {done > 0 ? `${done} ${done === 1 ? 'item' : 'items'} done so far. ` : ''}
                        You can still open everything; uploads wait until it’s done.
                        {waiting ? ` ${waiting}` : ''}
                    </AlertDescription>
                </Alert>
            )}
            {failed.map((walk) => (
                <Alert key={walk.workspaceId} variant="warning" data-key-change="stopped">
                    <AlertTitle>
                        {(manager && walk.unopened?.title) ||
                            `Replacing keys in ${nameOf(walk.workspaceId)} stopped`}
                    </AlertTitle>
                    <AlertDescription>
                        {walk.unopened && !manager
                            ? MANAGER_FINISHES
                            : `${walk.unopened?.description ?? walk.error} ${retryWords(walk.retry)}`}
                    </AlertDescription>
                </Alert>
            ))}
            {work.error && (
                <Alert variant="warning" data-family-work="stopped">
                    <AlertTitle>HushOS couldn’t finish an earlier change to {family}</AlertTitle>
                    <AlertDescription>{work.error} HushOS tries again by itself.</AlertDescription>
                </Alert>
            )}
        </>
    );
}

/* Said to a member whose walk met what only a manager's newer app can put right. */
export const MANAGER_FINISHES =
    'This finishes once a family manager opens HushOS on an updated app.';

/* When a stopped walk is tried again, as this tab has it lined up (lib/families/spaces.ts FamilyWalk). */
function retryWords(retry: FamilyWalk['retry']) {
    // The walk's own words ask for the update.
    if (retry === 'update') return '';
    if (retry === 'online') return 'HushOS tries again when you’re back online.';
    if (retry === null) return 'HushOS tries again by itself.';
    const at = new Date(retry).toLocaleTimeString(undefined, {
        hour: 'numeric',
        minute: '2-digit',
    });
    return `HushOS tries again at ${at}, while it’s open here.`;
}

/* Technical details: each family folder's key version, and Replace keys for managers. */
export function FolderKeys({
    userId,
    groupId,
    family,
    areas,
    manager,
    busy,
    setBusy,
}: {
    userId: string;
    groupId: string;
    family: string;
    areas: readonly AreaState[];
    manager: boolean;
    /* The folder whose keys are being replaced: kept by whoever shows this, which may close meanwhile. */
    busy: string | null;
    setBusy: (workspaceId: string | null) => void;
}) {
    const queryClient = useQueryClient();

    async function replace(area: AreaState) {
        const name = area.name ?? 'the family folder';
        setBusy(area.workspaceId);
        try {
            await keptFirst(area.workspaceId);
            const staged = await replaceKeys(familyContext(userId), groupId, area.workspaceId);
            const failed =
                staged.status === 'sent'
                    ? outcomeCopy(staged.outcome, { family })
                    : `Couldn’t check ${family}. Try again.`;
            if (failed) throw new Error(failed);
            cue('success');
            toast.add({
                type: 'success',
                title: `Replacing the keys of “${name}”`,
            });
        } catch (cause) {
            cue('error');
            toast.add({
                type: 'error',
                title: 'Couldn’t replace the keys',
                description: errorCopy(cause, { family }),
            });
        } finally {
            setBusy(null);
            void afterFamilyChange(queryClient, userId);
        }
    }

    if (areas.length === 0) return null;
    return (
        <ul className="mt-3 flex flex-col gap-2" aria-label="Family folder keys">
            {areas.map((area) => (
                <li
                    key={area.workspaceId}
                    data-folder-keys={area.name ?? area.workspaceId}
                    className="flex items-center gap-3"
                >
                    <span className="min-w-0 flex-1">
                        <span className="block truncate font-medium">
                            {area.name ?? 'A family folder'}
                        </span>
                        <span className="block text-muted-foreground tabular-nums">
                            Key version {area.view.workspaceKeyVersion}
                            {area.view.rotation ? ' · Updating this folder…' : ''}
                        </span>
                    </span>
                    {manager && (
                        <Button
                            variant="outline"
                            disabled={busy !== null || area.view.rotation !== null || !area.opened}
                            onClick={() => void replace(area)}
                        >
                            {busy === area.workspaceId && <Spinner className="size-4" />}
                            Replace keys
                        </Button>
                    )}
                </li>
            ))}
        </ul>
    );
}
