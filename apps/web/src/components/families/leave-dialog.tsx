import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { useState } from 'react';
import { PendingLabel } from '@/components/shared/motion';
import {
    AlertDialog,
    AlertDialogCancel,
    AlertDialogContent,
    AlertDialogDescription,
    AlertDialogFooter,
    AlertDialogHeader,
    AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Button } from '@/components/ui/button';
import { toast } from '@/components/ui/toast';
import { formatQuota, formatSpace, storageQueryOptions } from '@/lib/billing/queries';
import { afterMembershipChange, familyContext } from '@/lib/families/families';
import { familySynced } from '@/lib/families/families-keys';
import {
    familyBillingQueryOptions,
    lapsedEndsWords,
    lapsedPlanShown,
} from '@/lib/families/family-billing';
import { GroupApiError, lapsedPlansIn } from '@/lib/groups/api';
import { errorCopy } from '@/lib/groups/copy';
import { leaveFamily } from '@/lib/groups/sync';
import { useWaiting, waitingWords } from '@/lib/drive/arrivals';
import { backsUp, backupRecord } from '@/lib/drive/backup-here';
import { driveKeys, groupOfSpace } from '@/lib/drive/drive';
import { cue } from '@/lib/platform/sounds';

/* Leaving (route 20): asked once. This device then forgets the family; the settings pin stays a mark. */
export function LeaveDialog({
    userId,
    groupId,
    family,
    alone,
    open,
    onOpenChange,
}: {
    userId: string;
    groupId: string;
    family: string;
    alone: boolean;
    open: boolean;
    onOpenChange: (open: boolean) => void;
}) {
    const queryClient = useQueryClient();
    const navigate = useNavigate();
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState('');
    // While their files draw from this family's pool, what leaving does to them
    // (docs/families-shared-pool.md 3.4): back on the allowance they have on their own, and
    // over it, readable but closed to uploads. Nothing is deleted.
    const storage = useQuery(storageQueryOptions);
    const own = storage.data?.pool?.groupId === groupId ? storage.data.own : null;
    const over = own !== null && BigInt(own.usedBytes) > BigInt(own.allowanceBytes);
    const backup = useQuery({
        queryKey: [...driveKeys.all, 'backup', 'family', groupId],
        queryFn: () => backupRecord(userId).inside((space) => groupOfSpace(space) === groupId),
        enabled: open,
        staleTime: 0,
        gcTime: 0,
        retry: false,
    }).data;
    // Sent through their own links into its folders and not added yet: nobody else can open them.
    const lost = (useWaiting(open) ?? [])
        .filter(({ workspaceId }) => groupOfSpace(workspaceId) === groupId)
        .reduce((total, { files }) => total + files, 0);
    const billing = useQuery(familyBillingQueryOptions(userId, groupId));
    const planShown = lapsedPlanShown(billing.data, { userId, you: true });
    // The plans the server named when the leave asked (`ends-lapsed`): said, and confirmed by id.
    const [asked, setAsked] = useState<{ line: string; ids: string[] } | null>(null);
    const planLine =
        asked?.line ?? (planShown ? lapsedEndsWords(family, [planShown], { you: true }) : null);
    const ownLine = !own
        ? null
        : over
          ? `Your files take ${formatSpace(own.usedBytes)}, more than your own ${formatQuota(own.allowanceBytes)}. You can still open them, but not upload until you make room.`
          : `Your files take ${formatSpace(own.usedBytes)} of your own ${formatQuota(own.allowanceBytes)}.`;

    async function leave() {
        setBusy(true);
        setError('');
        try {
            // This device forgets the family with it (chain, keys, records, outbox, folder mirrors);
            // the settings pin stays as a mark (D7). Its folders' clients go too.
            const { wiped } = await leaveFamily(familyContext(userId), groupId, {
                endsLapsed: asked?.ids ?? planShown?.ids ?? [],
            });
            familySynced(groupId, { status: 'wiped' });
            cue('close');
            // The leave landed either way; a wipe that failed is said, not hidden behind it.
            if (wiped)
                toast.add({
                    type: 'success',
                    title: `You left ${family}`,
                    description:
                        own && over
                            ? `Your files take more than your own ${formatQuota(own.allowanceBytes)}. Make room or choose a plan to upload.`
                            : undefined,
                });
            else
                toast.add({
                    type: 'error',
                    title: `You left ${family}, but this device kept some of it`,
                    description: 'Lock or sign out to clear the rest from this device.',
                });
            onOpenChange(false);
            await afterMembershipChange(queryClient, userId);
            await navigate({ to: '/app/drive', replace: true });
        } catch (cause) {
            // A plan the page didn't show (or one since): said now, and the next press ends it.
            if (cause instanceof GroupApiError && cause.code === 'ends-lapsed') {
                const plans = lapsedPlansIn(cause.data);
                setAsked({
                    line: lapsedEndsWords(family, plans, { you: true }),
                    ids: plans.map((plan) => plan.id),
                });
                return;
            }
            cue('error');
            setError(errorCopy(cause, { family }));
        } finally {
            setBusy(false);
        }
    }

    return (
        <AlertDialog open={open} onOpenChange={(next) => !busy && onOpenChange(next)}>
            <AlertDialogContent>
                <AlertDialogHeader>
                    <AlertDialogTitle>Leave {family}?</AlertDialogTitle>
                    <AlertDialogDescription>
                        {alone
                            ? `You’re the only one in ${family}. Leaving ends it, and you lose the family folders.`
                            : 'You’ll lose the family folders.'}
                    </AlertDialogDescription>
                </AlertDialogHeader>
                {backup && backup.length > 0 && (
                    <p className="text-sm" data-leave-backup>
                        {backsUp(backup)}{' '}
                        {alone
                            ? 'You lose those photos too.'
                            : 'Those photos stay with the family.'}
                    </p>
                )}
                {lost > 0 && (
                    <p className="text-sm" data-leave-waiting>
                        {waitingWords(lost, 'your links')}
                    </p>
                )}
                {ownLine && (
                    <p className="text-sm" data-leave-storage={over ? 'over' : 'fits'}>
                        {ownLine}
                    </p>
                )}
                {planLine && (
                    <p className="text-sm" data-leave-plan-ends>
                        {planLine}
                    </p>
                )}
                {error && (
                    <p role="alert" className="text-sm text-destructive">
                        {error}
                    </p>
                )}
                <AlertDialogFooter>
                    <AlertDialogCancel disabled={busy}>Cancel</AlertDialogCancel>
                    <Button variant="destructive" disabled={busy} onClick={() => void leave()}>
                        <PendingLabel pending={busy} idle="Leave family" busy="Leaving" />
                    </Button>
                </AlertDialogFooter>
            </AlertDialogContent>
        </AlertDialog>
    );
}
