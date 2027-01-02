import { waitingNow, type WaitingNow } from '@hushos/drive/api';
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
import { formatQuota, formatSpace, storageQueryOptions, filesIn } from '@/lib/billing/queries';
import { afterMembershipChange, familyContext } from '@/lib/families/families';
import {
    familyBillingQueryOptions,
    lapsedEndsWords,
    lapsedPlanShown,
} from '@/lib/families/family-billing';
import { capabilitiesQueryOptions } from '@/lib/families/families-shell';
import { GroupApiError, lapsedPlansIn } from '@/lib/groups/api';
import { errorCopy } from '@/lib/groups/copy';
import { leaveFamily } from '@/lib/groups/sync';
import { WaitingLossLine } from '@/components/drive/waiting-loss';
import { NO_LOSS, useWaitingLoss, waitingInFamily } from '@/lib/drive/waiting-loss';
import { backsUp, backupRecord } from '@/lib/drive/backup-here';
import { driveKeys, groupOfSpace, myAddLinksQueryOptions } from '@/lib/drive/drive';
import { cue } from '@/lib/platform/sounds';

/* Leaving (route 20): asked once. This device then forgets the family; the settings pin stays a mark. */
export function LeaveDialog({
    userId,
    groupId,
    family,
    alone,
    paused = false,
    open,
    onOpenChange,
}: {
    userId: string;
    groupId: string;
    family: string;
    alone: boolean;
    /* By another manager, as far as this page was told: what becomes of their links is then a manager's to say. */
    paused?: boolean;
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
    const files = own && filesIn(own).toString();
    const over = own !== null && filesIn(own) > BigInt(own.allowanceBytes);
    const backup = useQuery({
        queryKey: [...driveKeys.all, 'backup', 'family', groupId],
        queryFn: () => backupRecord(userId).inside((space) => groupOfSpace(space) === groupId),
        enabled: open,
        staleTime: 0,
        gcTime: 0,
        retry: false,
    }).data;
    // Its folders go only with the last one in it, and what waits in them, sent through links, with them.
    // Refused because of those, they are the last one, whatever this page knew.
    // Of this question alone: somebody may have joined by the next.
    const [last, setLast] = useState(false);
    const [wasOpen, setWasOpen] = useState(open);
    if (wasOpen !== open) {
        setWasOpen(open);
        if (open) setLast(false);
    }
    const ends = alone || last;
    // Theirs go on, whoever takes in what they bring, but for somebody paused.
    const { data: capable } = useQuery(capabilitiesQueryOptions);
    const { data: links } = useQuery({
        ...myAddLinksQueryOptions,
        enabled: open && !ends && !paused && capable?.addLinks === true,
        select: (all) =>
            all.filter(({ node }) => groupOfSpace(node.workspaceId) === groupId).length,
    });
    const { loss, refused } = useWaitingLoss(open && ends, undefined, () =>
        waitingInFamily(groupId),
    );
    const lost = ends ? loss : NO_LOSS;
    // Asked again, the links go off first: somebody who goes on sending can't keep them in the family.
    const endLinks = lost.state === 'known' && lost.again !== undefined;
    const { queryKey: billingKey } = familyBillingQueryOptions(userId, groupId);
    const billing = useQuery(familyBillingQueryOptions(userId, groupId));
    // The answer that was here when the server said it had stopped their plan: it names that plan still, and
    // stays if it can't be read again.
    const [outdated, setOutdated] = useState<number | null>(null);
    const planShown =
        billing.dataUpdatedAt === outdated
            ? null
            : lapsedPlanShown(billing.data, { userId, you: true });
    // The plans the server named when the leave asked (`ends-lapsed`): said, and confirmed by id.
    const [asked, setAsked] = useState<{ line: string; ids: string[] } | null>(null);
    const planLine =
        asked?.line ?? (planShown ? lapsedEndsWords(family, [planShown], { you: true }) : null);
    const ownLine =
        !own || files === null
            ? null
            : over
              ? `Your files take ${formatSpace(files)}, more than your own ${formatQuota(own.allowanceBytes)}. You can still open them, but not upload until you make room.`
              : `Your files take ${formatSpace(files)} of your own ${formatQuota(own.allowanceBytes)}.`;

    async function leave() {
        setBusy(true);
        setError('');
        try {
            // This device forgets the family with it (chain, keys, records, outbox, folder mirrors);
            // the settings pin stays as a mark (D7). Its folders' clients go too.
            const { wiped } = await leaveFamily(familyContext(userId), groupId, {
                endsLapsed: asked?.ids ?? planShown?.ids ?? [],
                // A count that can't be had doesn't keep them here: the server says it as it refuses.
                waiting: lost.state === 'known' ? lost.told : [],
                ...(endLinks ? { endLinks } : {}),
            });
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
            const { data, message } = cause as GroupApiError & { data?: Partial<WaitingNow> };
            const stopped = waitingNow(cause) !== null && data?.planStopped === true;
            if (stopped) {
                setAsked(null);
                setOutdated(queryClient.getQueryState(billingKey)?.dataUpdatedAt ?? null);
            }
            // Its plan may have ended before the refusal: what is said of it is read again too.
            if (waitingNow(cause)) await queryClient.invalidateQueries({ queryKey: billingKey });
            if (await refused(cause)) {
                setLast(true);
                if (stopped) setError(message);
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
                        {ends
                            ? `You’re the only one in ${family}. Leaving ends it, and you lose the family folders.`
                            : 'You’ll lose the family folders.'}
                    </AlertDialogDescription>
                </AlertDialogHeader>
                {backup && backup.length > 0 && (
                    <p className="text-sm" data-leave-backup>
                        {backsUp(backup)}{' '}
                        {ends ? 'You lose those photos too.' : 'Those photos stay with the family.'}
                    </p>
                )}
                {!ends && !paused && links ? (
                    <p className="text-sm" data-leave-links>
                        {links === 1
                            ? 'Your link for adding files goes on.'
                            : `Your ${links} links for adding files go on.`}
                    </p>
                ) : null}
                <WaitingLossLine loss={lost} families />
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
                    <Button
                        variant="destructive"
                        disabled={busy || lost.state === 'asking'}
                        onClick={() => void leave()}
                    >
                        <PendingLabel
                            pending={busy}
                            idle={endLinks ? 'Turn off links and leave' : 'Leave family'}
                            busy="Leaving"
                        />
                    </Button>
                </AlertDialogFooter>
            </AlertDialogContent>
        </AlertDialog>
    );
}
