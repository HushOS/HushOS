import { useNavigate } from '@tanstack/react-router';
import { planTierName } from '@hushos/billing/protocol';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { cn } from 'cn';
import {
    CreditCardIcon,
    HistoryIcon,
    SparklesIcon,
    Trash2Icon,
    type LucideIcon,
} from 'lucide-react';
import { useEffect, useState } from 'react';
import { Button } from '@/components/ui/button';
import {
    Dialog,
    DialogContent,
    DialogDescription,
    DialogFooter,
    DialogHeader,
    DialogTitle,
} from '@/components/ui/dialog';
import { toast } from '@/components/ui/toast';
import { lapsedPlan, livePlan, planStanding } from '@hushos/billing/protocol';
import { billingQueryOptions, catalogueQueryOptions } from '@/lib/billing/billing';
import { driveClient, driveError, formatBytes, invalidateFolders } from '@/lib/drive/drive';
import { sessionNow } from '@/lib/account/device-session';
import { drainEarlierVersions, removableVersions } from '@/lib/billing/storage';
import { drainTrash } from '@/lib/drive/trash-place';
import { useWaitingLoss, waitingInMyTrash } from '@/lib/drive/waiting-loss';
import { WaitingLossLine } from '@/components/drive/waiting-loss';
import { formatQuota, storageQueryOptions, useBillingEnabled } from '@/lib/billing/queries';
import { cue } from '@/lib/platform/sounds';
import { onTransferEvent, transfers, useTransfers } from '@/lib/drive/transfers/transfers';

/*
 * When an upload is refused for lack of room, this offers the ways out in one
 * place: a bigger plan where one is on sale, emptying the trash, and dropping
 * files' earlier versions where they don't make room by themselves, each with the bytes it would free. Freeing space
 * retries the refused uploads; nothing is deleted without a click here.
 */

const OVER_QUOTA = 'over-quota';

/* "Make room" on a refused upload opens the dialog again after it was closed. */
const openers = new Set<() => void>();
export function openStorageFull() {
    for (const open of openers) open();
}

export function StorageFullDialog() {
    const [open, setOpen] = useState(false);
    const [working, setWorking] = useState<'trash' | 'versions' | null>(null);
    const queryClient = useQueryClient();
    const state = useTransfers();
    // A tool's results are its run's to report (lib/drive/runs/save-runs.ts): in someone else's share this
    // dialog would show the person's own figures, and a run cancels what it refused, so there is
    // nothing here to send again.
    const refused = state.uploads.filter(
        (item) =>
            item.status === 'failed' &&
            item.errorCode === OVER_QUOTA &&
            item.origin !== 'result' &&
            // Someone else's storage is theirs to free: the row says it has no room.
            !item.shared,
    );
    const needed = refused.reduce((sum, item) => sum + item.total, 0);

    useEffect(() => {
        const open = () => {
            void queryClient.invalidateQueries({ queryKey: storageQueryOptions.queryKey });
            setOpen(true);
        };
        openers.add(open);
        return () => {
            openers.delete(open);
        };
    }, [queryClient]);

    useEffect(
        () =>
            onTransferEvent((event) => {
                if (event.type !== 'failed' || event.item.errorCode !== OVER_QUOTA) return;
                if (event.item.origin === 'result' || event.item.shared) return;
                // The figures shown must be the server's now, not the sidebar's cached copy.
                void queryClient.invalidateQueries({ queryKey: storageQueryOptions.queryKey });
                setOpen(true);
            }),
        [queryClient],
    );

    const storage = useQuery({ ...storageQueryOptions, enabled: open });
    const breakdown = useQuery({
        queryKey: ['drive', 'storage', 'breakdown'],
        queryFn: () => driveClient.storageBreakdown(),
        enabled: open,
        staleTime: 0,
    });
    const { loss: lost, refused: moreCame } = useWaitingLoss(open, undefined, waitingInMyTrash);
    const billing = useBillingEnabled();
    const catalogue = useQuery({ ...catalogueQueryOptions, enabled: open && billing });
    const summary = useQuery({ ...billingQueryOptions, enabled: open && billing });
    const current = livePlan(summary.data?.subscription);
    // A plan whose payment failed (or that is paused) gives nothing until it is fixed: said first.
    const lapsed = storage.data?.pool ? null : lapsedPlan(summary.data?.subscription);
    // The smallest plan with more room than this one: what "Get more room" leads to. None while
    // the person's files draw from a family's pool: a plan of their own wouldn't add to it.
    const bigger =
        billing && !storage.data?.pool
            ? catalogue.data?.plans
                  .filter(
                      (plan) =>
                          BigInt(plan.quotaBytes) > (current ? BigInt(current.quotaBytes) : 0n),
                  )
                  .sort((a, b) => (BigInt(a.quotaBytes) < BigInt(b.quotaBytes) ? -1 : 1))[0]
            : undefined;
    const canUpgrade = Boolean(bigger);
    const navigate = useNavigate();
    const again =
        refused.length === 1 ? `Uploading “${refused[0]!.name}” again.` : 'Uploading them again.';
    const removable = removableVersions(breakdown.data);
    // Then they made room already: what the Trash gives back is without its own.
    const makeRoom = storage.data?.versionsMakeRoom === true;
    const trashBytes =
        BigInt(breakdown.data?.trashBytes ?? '0') -
        (makeRoom ? removable.bytes - BigInt(breakdown.data?.supersededBytes ?? '0') : 0n);

    async function retryRefused() {
        await queryClient.invalidateQueries({ queryKey: storageQueryOptions.queryKey });
        for (const item of refused) await transfers.retry(item.id);
    }

    async function emptyTrash() {
        if (lost.state !== 'known') return;
        // One drive's, this person's own.
        const [told = { files: 0, until: null }] = lost.told;
        setWorking('trash');
        try {
            const step = (check: () => void) =>
                driveClient.emptyTrash(check, { files: told.files, until: told.until });
            // Signed out or locked meanwhile: nothing more is deleted, and nothing is said.
            if ((await drainTrash(step, sessionNow())) === null) return;
            cue('close');
            toast.add({
                type: 'success',
                title: 'Trash emptied',
                description: again,
            });
            await invalidateFolders(queryClient);
            setOpen(false);
            await retryRefused();
        } catch (error) {
            if (moreCame(error)) return;
            cue('error');
            toast.add({
                type: 'error',
                title: 'The Trash couldn’t be emptied',
                description: driveError(error),
            });
        } finally {
            setWorking(null);
        }
    }

    async function discardVersions() {
        const stands = sessionNow();
        setWorking('versions');
        try {
            const purged = await drainEarlierVersions(stands, breakdown.data?.removableUpTo);
            if (purged === null) return;
            cue('close');
            toast.add({
                type: 'success',
                title: purged === 1 ? 'Earlier version removed' : 'Earlier versions removed',
                description: again,
            });
            await invalidateFolders(queryClient);
            if (!stands()) return;
            setOpen(false);
            await retryRefused();
        } catch (error) {
            if (!stands()) return;
            cue('error');
            toast.add({
                type: 'error',
                title: 'Couldn’t remove the earlier versions',
                description: driveError(error),
            });
        } finally {
            setWorking(null);
        }
    }

    const available = storage.data ? BigInt(storage.data.availableBytes) : null;
    const nothingToFree = breakdown.data && trashBytes === 0n && (makeRoom || !removable.any);

    return (
        <Dialog open={open} onOpenChange={(value) => !working && setOpen(value)}>
            <DialogContent className="sm:max-w-[500px]">
                <DialogHeader>
                    <DialogTitle>Not enough room</DialogTitle>
                    <DialogDescription>
                        {refused.length === 1
                            ? `“${refused[0]!.name}” needs ${formatBytes(needed)}`
                            : `${refused.length} files need ${formatBytes(needed)} together`}
                        {available !== null && `, and ${formatBytes(available)} is free`}.{' '}
                        {makeRoom ? 'Trash counts too.' : 'Trash and earlier versions count too.'}
                    </DialogDescription>
                </DialogHeader>
                <div className="flex flex-col gap-2">
                    {lapsed && (
                        <Way
                            icon={CreditCardIcon}
                            label="Open your plan"
                            detail={planStanding(lapsed) === 'paused' ? 'Paused' : 'Payment failed'}
                            primary
                            disabled={working !== null}
                            onClick={() => {
                                setOpen(false);
                                void navigate({ to: '/app/settings/storage' });
                            }}
                        />
                    )}
                    {bigger && !lapsed && (
                        <Way
                            icon={SparklesIcon}
                            label="Get more room"
                            detail={`${planTierName({ name: bigger.name })} is ${formatQuota(bigger.quotaBytes)}`}
                            primary
                            disabled={working !== null}
                            onClick={() => {
                                setOpen(false);
                                void navigate({ to: '/app/settings/storage' });
                            }}
                        />
                    )}
                    <Way
                        icon={Trash2Icon}
                        label="Empty trash"
                        detail={
                            working === 'trash'
                                ? 'Emptying…'
                                : breakdown.isPending
                                  ? ''
                                  : trashBytes === 0n
                                    ? 'Nothing in it'
                                    : `Frees ${formatBytes(trashBytes)}`
                        }
                        disabled={
                            working !== null ||
                            breakdown.isPending ||
                            trashBytes === 0n ||
                            lost.state !== 'known'
                        }
                        onClick={() => void emptyTrash()}
                    />
                    {trashBytes > 0n && <WaitingLossLine loss={lost} />}
                    {storage.data && !makeRoom && (
                        <Way
                            icon={HistoryIcon}
                            label="Remove earlier versions"
                            detail={
                                working === 'versions'
                                    ? 'Removing…'
                                    : breakdown.isPending
                                      ? ''
                                      : !removable.any
                                        ? 'None'
                                        : removable.bytes === 0n
                                          ? ''
                                          : `Frees ${removable.all ? '' : 'at least '}${formatBytes(removable.bytes)}`
                            }
                            disabled={working !== null || breakdown.isPending || !removable.any}
                            onClick={() => void discardVersions()}
                        />
                    )}
                    {nothingToFree && !canUpgrade && (
                        <p className="text-sm text-muted-foreground">
                            Move files you don’t need to the trash, empty it, then try again.
                        </p>
                    )}
                </div>
                <DialogFooter>
                    <Button
                        variant="outline"
                        disabled={working !== null}
                        onClick={() => setOpen(false)}
                    >
                        Not now
                    </Button>
                </DialogFooter>
            </DialogContent>
        </Dialog>
    );
}

/* One way out: what it does, and what it frees. */
function Way({
    icon: Icon,
    label,
    detail,
    primary,
    disabled,
    onClick,
}: {
    icon: LucideIcon;
    label: string;
    detail: string;
    primary?: boolean;
    disabled?: boolean;
    onClick: () => void;
}) {
    return (
        <button
            type="button"
            disabled={disabled}
            onClick={onClick}
            className={cn(
                'flex h-14 w-full cursor-pointer items-center gap-3 rounded-md border px-4 text-left outline-none focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-ring disabled:cursor-default disabled:opacity-60',
                primary
                    ? 'border-primary bg-accent text-accent-foreground'
                    : 'border-rule enabled:hover:bg-hover',
            )}
        >
            <Icon className="size-[18px] shrink-0" aria-hidden="true" />
            <span className="flex-1 text-[15px] font-semibold">{label}</span>
            <span
                className={cn(
                    'text-sm tabular-nums',
                    primary ? 'text-accent-foreground' : 'text-muted-foreground',
                )}
            >
                {detail}
            </span>
        </button>
    );
}
