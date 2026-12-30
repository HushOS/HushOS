import type { DriveNode } from '@hushos/drive/client';
import type { Signer } from '@hushos/drive/api';
import {
    recordIssues,
    type IntegrityIssue,
    type RecordIntegrity,
    type RekeyNote,
} from '@hushos/drive/trust';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { DownloadIcon, EyeIcon, RotateCcwIcon, Trash2Icon } from 'lucide-react';
import { useState } from 'react';
import { VersionHistory } from '@/components/drive/dialogs/version-history';
import { FileMark } from '@/components/drive/file-mark';
import { UnverifiedMark } from '@/components/drive/sharing/unverified-mark';
import { Preview } from '@/components/drive/viewers/preview';
import { Spinner } from '@/components/shared/motion';
import {
    AlertDialog,
    AlertDialogAction,
    AlertDialogCancel,
    AlertDialogContent,
    AlertDialogDescription,
    AlertDialogFooter,
    AlertDialogHeader,
    AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Button } from '@/components/ui/button';
import {
    Dialog,
    DialogContent,
    DialogFooter,
    DialogHeader,
    DialogTitle,
} from '@/components/ui/dialog';
import { toast } from '@/components/ui/toast';
import { sessionNow } from '@/lib/account/device-session';
import { downloadAsShown } from '@/lib/drive/transfers/downloads';
import {
    clientFor,
    driveError,
    driveKeys,
    formatBytes,
    formatDay,
    formatTime,
    formatWhen,
    invalidateFolders,
    writableClientFor,
} from '@/lib/drive/drive';
import { capabilitiesQueryOptions } from '@/lib/families/families-shell';
import { cue } from '@/lib/platform/sounds';

/* "at 14:08" for today, "on 3 Sept" before. */
const replacedWhen = (iso: string) =>
    new Date(iso).toDateString() === new Date().toDateString()
        ? `at ${formatTime(iso)}`
        : `on ${formatDay(iso)}`;

/*
 * A file's versions: the current one and the one it displaced. The earlier
 * version can be opened in the viewer, downloaded as it was, restored (the two
 * swap, nothing is purged) or discarded now rather than at the next save or after 30 days.
 */
/* A listed version's own check: who added it, as the server says, and whether that holds. */
function versionIssues(version: {
    integrity: RecordIntegrity | null;
    signer?: Signer | null;
    rekeyed?: RekeyNote | null;
}): IntegrityIssue[] {
    if (!version.integrity) return [];
    // A re-keyed version names its writer, or for a re-key of its own the re-keyer.
    return recordIssues('version', version.integrity, version.signer ?? null, version.rekeyed);
}

/* Counts the dialog's openings, each with its own list (VersionList). */
let openings = 0;

export function VersionsDialog({
    node,
    open,
    onOpenChange,
    writable = true,
}: {
    node: DriveNode | null;
    open: boolean;
    onOpenChange: (open: boolean) => void;
    /* False in a family folder this device may not write: versions are seen, never restored or deleted. */
    writable?: boolean;
}) {
    // Undefined until the server has said: then the list waits, whichever it will be.
    const { data: keeps, isError } = useQuery({
        ...capabilitiesQueryOptions,
        select: (capabilities) => capabilities.keepVersions === true,
    });
    const List = keeps ? VersionHistory : VersionList;
    return (
        <Dialog open={open} onOpenChange={onOpenChange}>
            <DialogContent className="sm:max-w-[600px]">
                {node && (keeps !== undefined || isError) && (
                    <List node={node} onOpenChange={onOpenChange} writable={writable} />
                )}
            </DialogContent>
        </Dialog>
    );
}

function VersionList({
    node,
    onOpenChange,
    writable,
}: {
    node: DriveNode;
    onOpenChange: (open: boolean) => void;
    writable: boolean;
}) {
    const queryClient = useQueryClient();
    // Read once when the dialog opens: "deleted in N days" doesn't need to tick.
    const [openedAt] = useState(() => Date.now());
    const [pending, setPending] = useState<'restore' | 'discard' | null>(null);
    const [confirming, setConfirming] = useState<string | null>(null);
    const [viewing, setViewing] = useState(false);
    // Its own entry for each opening: what an earlier opening listed, or a request it left on its
    // way, never stands in for this one's. Invalidating the file's versions reaches it all the same.
    const [opening] = useState(() => ++openings);
    const versions = useQuery({
        queryKey: [...driveKeys.versions(node.id), opening],
        queryFn: () => clientFor(node.workspaceId).versions(node),
        staleTime: 0,
        gcTime: 0,
    });

    async function refresh() {
        await Promise.all([
            queryClient.invalidateQueries({ queryKey: driveKeys.versions(node.id) }),
            invalidateFolders(queryClient, node.parentId),
        ]);
    }
    // Both are held to the session they begin in: once a sign-out starts, in any tab, or the device
    // locks, nothing is sent and an answer still on its way says nothing.
    async function restore(versionId: string) {
        const stands = sessionNow();
        if (!stands()) return;
        setPending('restore');
        try {
            await writableClientFor(node.workspaceId).restoreVersion(node, versionId);
            if (!stands()) return;
            cue('success');
            toast.add({
                type: 'success',
                title: `Earlier version of “${node.name}” restored`,
            });
            onOpenChange(false);
        } catch (error) {
            if (!stands()) return;
            cue('error');
            toast.add({
                type: 'error',
                title: 'Couldn’t restore the earlier version',
                description: driveError(error),
            });
        } finally {
            setPending(null);
            if (stands()) await refresh();
        }
    }
    async function discard(versionId: string) {
        const stands = sessionNow();
        if (!stands()) return;
        setPending('discard');
        try {
            await writableClientFor(node.workspaceId).discardVersion(node, versionId);
            if (!stands()) return;
            cue('close');
            toast.add({ type: 'success', title: `Earlier version of “${node.name}” deleted` });
        } catch (error) {
            if (!stands()) return;
            cue('error');
            toast.add({
                type: 'error',
                title: 'Couldn’t delete the earlier version',
                description: driveError(error),
            });
        } finally {
            setPending(null);
            if (stands()) await refresh();
        }
    }

    // Only while this opening's last request answered: a list from before a restore or a save
    // elsewhere, kept beside an error, would have Download, Restore or Delete act on a version the
    // file no longer has where it was shown.
    const listed = versions.isSuccess ? versions.data : undefined;
    const current = listed?.find((version) => version.current);
    const earlier = listed?.find((version) => !version.current);
    // The earlier version goes 30 days after it was replaced. Not after the current one landed: a
    // restored one landed long before.
    const replacedAt = Date.parse(earlier?.supersededAt ?? '');
    // Never more than 30: the dialog may have opened before the earlier version was replaced (an
    // upload finishing while it is open), or the server's clock may run ahead of this one.
    const daysLeft = Number.isFinite(replacedAt)
        ? Math.max(0, 30 - Math.floor(Math.max(0, openedAt - replacedAt) / 86_400_000))
        : null;
    // The node as of one version: its content (size, thumbnail) must be that version's, not the current one's.
    const asOf = (version: NonNullable<typeof current>): DriveNode => ({
        ...node,
        currentVersion: version,
        content: version.content,
    });
    const download = (version: DriveNode) => void downloadAsShown(version, { ask: true });
    const sizeOf = (version: NonNullable<typeof current>) =>
        version.content ? formatBytes(version.content.plaintextSize) : 'Size unknown';
    return (
        <>
            <DialogHeader>
                <DialogTitle>Versions of “{node.name}”</DialogTitle>
            </DialogHeader>
            <div className="flex flex-col rounded-xl border border-rule">
                {!listed && !versions.isError && (
                    <div className="flex h-[136px] items-center justify-center text-muted-foreground">
                        <Spinner />
                    </div>
                )}
                {versions.isError && (
                    <p className="px-3 py-5 text-sm text-destructive">
                        {driveError(versions.error)}
                    </p>
                )}
                {current && (
                    <div className="flex min-h-[68px] items-center gap-3 border-b border-rule px-3 py-2 last:border-0">
                        <FileMark node={node} size="list" />
                        <span className="flex min-w-0 flex-1 flex-col">
                            <span className="flex items-center gap-2">
                                <span className="text-[15px] font-semibold">Current version</span>
                                <UnverifiedMark issues={versionIssues(current)} />
                            </span>
                            <span className="text-[13px] text-muted-foreground tabular-nums">
                                {formatWhen(current.readyAt ?? current.createdAt)} ·{' '}
                                {sizeOf(current)}
                                {current.objectStatus === 'missing' && ' · missing'}
                            </span>
                        </span>
                        <Button
                            variant="outline"
                            size="sm"
                            aria-label="Download current version"
                            disabled={current.objectStatus !== 'ready'}
                            onClick={() => download(asOf(current))}
                        >
                            <DownloadIcon />
                            <span className="max-sm:sr-only">Download</span>
                        </Button>
                    </div>
                )}
                {listed &&
                    (earlier ? (
                        <div className="flex min-h-[68px] flex-wrap items-center gap-x-3 gap-y-2 px-3 py-2">
                            <FileMark node={node} size="list" className="opacity-70" />
                            <span className="flex min-w-0 flex-1 flex-col">
                                <span className="flex items-center gap-2">
                                    <span className="text-[15px] font-semibold">
                                        Earlier version
                                    </span>
                                    <UnverifiedMark issues={versionIssues(earlier)} />
                                </span>
                                <span className="text-[13px] text-muted-foreground tabular-nums">
                                    {formatWhen(earlier.readyAt ?? earlier.createdAt)} ·{' '}
                                    {sizeOf(earlier)}
                                    {earlier.objectStatus === 'missing'
                                        ? ' · missing'
                                        : daysLeft !== null &&
                                          ` · deleted in ${daysLeft} ${daysLeft === 1 ? 'day' : 'days'}`}
                                </span>
                            </span>
                            <span className="flex items-center gap-1">
                                {writable && (
                                    <Button
                                        variant="outline"
                                        size="sm"
                                        aria-label="Restore earlier version"
                                        disabled={
                                            pending !== null || earlier.objectStatus !== 'ready'
                                        }
                                        onClick={() => void restore(earlier.id)}
                                    >
                                        {pending === 'restore' ? <Spinner /> : <RotateCcwIcon />}
                                        {pending === 'restore' ? 'Restoring…' : 'Restore'}
                                    </Button>
                                )}
                                <Button
                                    variant="ghost"
                                    size="icon-sm"
                                    aria-label="Preview earlier version"
                                    title="Preview"
                                    disabled={earlier.objectStatus !== 'ready'}
                                    onClick={() => setViewing(true)}
                                >
                                    <EyeIcon />
                                </Button>
                                <Button
                                    variant="ghost"
                                    size="icon-sm"
                                    aria-label="Download earlier version"
                                    title="Download"
                                    disabled={earlier.objectStatus !== 'ready'}
                                    onClick={() => download(asOf(earlier))}
                                >
                                    <DownloadIcon />
                                </Button>
                                {writable && earlier.mayDelete && (
                                    <Button
                                        variant="ghost"
                                        size="icon-sm"
                                        aria-label="Delete earlier version"
                                        title="Delete"
                                        className="text-destructive hover:bg-destructive-soft hover:text-destructive"
                                        disabled={pending !== null}
                                        onClick={() => setConfirming(earlier.id)}
                                    >
                                        <Trash2Icon />
                                    </Button>
                                )}
                            </span>
                        </div>
                    ) : (
                        <p className="px-3 py-5 text-sm text-muted-foreground">
                            The version before stays for up to 30 days.
                        </p>
                    ))}
            </div>
            <DialogFooter>
                <Button variant="outline" onClick={() => onOpenChange(false)}>
                    Done
                </Button>
            </DialogFooter>
            {earlier && (
                <Preview
                    files={[]}
                    current={viewing ? asOf(earlier) : null}
                    onChange={(next) => !next && setViewing(false)}
                    onDownload={download}
                    version={{
                        meta: `Earlier version · ${formatWhen(earlier.readyAt ?? earlier.createdAt)} · ${sizeOf(earlier)}`,
                        banner: `Replaced${earlier.supersededAt ? ` ${replacedWhen(earlier.supersededAt)}` : ''}${
                            daysLeft !== null
                                ? `; it stays ${daysLeft} more ${daysLeft === 1 ? 'day' : 'days'}.`
                                : '.'
                        }`,
                        restoring: pending === 'restore',
                        onRestore: writable ? () => void restore(earlier.id) : undefined,
                    }}
                />
            )}
            <AlertDialog
                open={confirming !== null}
                onOpenChange={(open) => !open && setConfirming(null)}
            >
                <AlertDialogContent>
                    <AlertDialogHeader>
                        <AlertDialogTitle>Delete the earlier version?</AlertDialogTitle>
                        <AlertDialogDescription>It’s deleted for good.</AlertDialogDescription>
                    </AlertDialogHeader>
                    <AlertDialogFooter>
                        <AlertDialogCancel>Cancel</AlertDialogCancel>
                        <AlertDialogAction
                            variant="destructive"
                            onClick={() => {
                                const target = confirming;
                                setConfirming(null);
                                if (target) void discard(target);
                            }}
                        >
                            Delete version
                        </AlertDialogAction>
                    </AlertDialogFooter>
                </AlertDialogContent>
            </AlertDialog>
        </>
    );
}
