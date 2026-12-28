import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { cn } from 'cn';
import { useState, type ReactNode } from 'react';
import { Setting, SettingsGroup } from '@/components/account/settings';
import {
    AlertDialog,
    AlertDialogCancel,
    AlertDialogContent,
    AlertDialogDescription,
    AlertDialogFooter,
    AlertDialogHeader,
    AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Button, buttonVariants } from '@/components/ui/button';
import { toast } from '@/components/ui/toast';
import { driveError, formatBytes } from '@/lib/drive/drive';
import { formatQuota, formatSpace, storageQueryOptions } from '@/lib/billing/queries';
import { cue } from '@/lib/platform/sounds';
import {
    removableVersions,
    removeEarlierVersions,
    storageBreakdownQueryOptions,
} from '@/lib/billing/storage';

/*
 * How much room is left and what is using it: files, earlier versions and the
 * trash, each with the way to clear it. When the breakdown can't be read (a
 * locked device opens no Drive), the meter shows the total alone.
 */

const tone = {
    files: 'bg-primary',
    versions: 'bg-[color-mix(in_oklab,var(--primary)_45%,var(--card))]',
    trash: 'bg-muted-foreground',
} as const;

function Swatch({ kind }: { kind: keyof typeof tone }) {
    return <span className={cn('size-2.5 shrink-0 rounded-full', tone[kind])} aria-hidden="true" />;
}

/* A part's label, with the colour it has in the bar when the bar shows it. */
function Part({ kind, children }: { kind: keyof typeof tone | null; children: ReactNode }) {
    return (
        <span className="flex items-center gap-2">
            {kind && <Swatch kind={kind} />}
            {children}
        </span>
    );
}

export function StorageMeter({
    used,
    quota,
    parts,
    className,
}: {
    used: number;
    quota: number;
    parts: { files: number; versions: number; trash: number } | null;
    className?: string;
}) {
    // Anything at all gets a sliver, so a few kilobytes of trash still shows.
    const width = (n: number) => (n <= 0 ? '0%' : `${Math.max(0.8, (n / quota) * 100)}%`);
    return (
        <>
            {/* The segments are drawn for the eye; the meter itself is read out. */}
            <meter
                className="sr-only"
                min={0}
                max={quota}
                value={used}
                aria-label={`Storage used: ${formatSpace(used)} of ${formatQuota(quota)}`}
            />
            <span
                aria-hidden="true"
                className={cn(
                    'flex w-full gap-[2px] overflow-hidden rounded-full bg-rule',
                    className,
                )}
            >
                {parts ? (
                    <>
                        <span className={tone.files} style={{ width: width(parts.files) }} />
                        <span className={tone.versions} style={{ width: width(parts.versions) }} />
                        <span className={tone.trash} style={{ width: width(parts.trash) }} />
                    </>
                ) : (
                    <span className="rounded-full bg-primary" style={{ width: width(used) }} />
                )}
            </span>
        </>
    );
}

/* `title` names the group where the page holds more than storage. */
export function StorageCard({ userId, title }: { userId: string; title?: string }) {
    const queryClient = useQueryClient();
    const storage = useQuery(storageQueryOptions);
    const breakdown = useQuery(storageBreakdownQueryOptions(queryClient, userId));
    const [asking, setAsking] = useState(false);
    const [removing, setRemoving] = useState(false);
    if (!storage.data)
        return (
            <SettingsGroup title={title}>
                <div
                    className={cn(
                        'h-[290px] animate-pulse rounded-xl border border-rule bg-muted/40',
                        title && 'mt-2',
                    )}
                />
            </SettingsGroup>
        );
    const used = Number(storage.data.usedBytes);
    const quota = Number(storage.data.quotaBytes);
    // While the person's files draw from their family's pool, the figures above are the pool's
    // (every member's files and the family folders, counted in whole GB); the breakdown is of
    // their own files, from their own exact bytes (docs/families-shared-pool.md 3.9).
    const pool = storage.data.pool;
    const own = storage.data.own ? Number(storage.data.own.usedBytes) : used;
    const trash = breakdown.data ? Number(breakdown.data.trashBytes) : null;
    const versions = breakdown.data ? Number(breakdown.data.supersededBytes) : null;
    // What Remove deletes: those of files in the Trash too, which the Trash's own figure has.
    const removable = removableVersions(breakdown.data);
    const parts =
        trash !== null && versions !== null
            ? { files: Math.max(0, own - trash - versions), versions, trash }
            : null;
    const full = pool !== null && BigInt(storage.data.availableBytes) <= 0n;

    async function remove() {
        setRemoving(true);
        try {
            const purged = await removeEarlierVersions(queryClient, userId);
            // Signed out or locked meanwhile: nothing more is deleted, and nothing is said.
            if (purged === null) return;
            cue('close');
            toast.add({
                type: 'success',
                title: purged === 1 ? 'Earlier version removed' : 'Earlier versions removed',
            });
            setAsking(false);
        } catch (cause) {
            cue('error');
            toast.add({
                type: 'error',
                title: 'Couldn’t remove the earlier versions',
                description: driveError(cause),
            });
        } finally {
            setRemoving(false);
        }
    }

    return (
        <SettingsGroup title={title} outlined>
            <div className="flex flex-col gap-4 px-4 py-5">
                <p className="flex flex-wrap items-baseline gap-x-2">
                    <span className="text-[28px] leading-none font-extrabold tracking-[-0.03em] tabular-nums">
                        {formatSpace(used)}
                    </span>
                    <span className="text-[15px] text-muted-foreground">
                        of {formatQuota(quota)} used
                    </span>
                </p>
                {pool && (
                    <p
                        className={cn(
                            '-mt-2 text-sm',
                            full ? 'text-destructive' : 'text-muted-foreground',
                        )}
                        data-pool-line
                    >
                        Shared by the whole family. Your files take {formatSpace(own)}.{' '}
                        {full
                            ? 'The family’s storage is full.'
                            : `${formatSpace(storage.data.availableBytes)} free.`}
                    </p>
                )}
                <StorageMeter
                    used={used}
                    quota={quota}
                    parts={pool ? null : parts}
                    className="h-2.5"
                />
            </div>
            {parts && (
                <>
                    <Setting
                        label={
                            <Part kind={pool ? null : 'files'}>
                                {pool ? 'Your files' : 'Files'}
                            </Part>
                        }
                    >
                        <span className="text-muted-foreground tabular-nums">
                            {formatBytes(parts.files)}
                        </span>
                    </Setting>
                    <Setting
                        label={<Part kind={pool ? null : 'versions'}>Earlier versions</Part>}
                        action={
                            removable.any && (
                                <Button
                                    variant="destructive-outline"
                                    onClick={() => setAsking(true)}
                                >
                                    Remove
                                </Button>
                            )
                        }
                    >
                        <span className="text-muted-foreground tabular-nums">
                            {formatBytes(parts.versions)}
                        </span>
                    </Setting>
                    <Setting
                        label={
                            <Part kind={pool ? null : 'trash'}>
                                {pool ? 'Your trash' : 'Trash'}
                            </Part>
                        }
                        action={
                            <Link
                                to="/app/trash"
                                className={buttonVariants({ variant: 'outline' })}
                            >
                                Open trash
                            </Link>
                        }
                    >
                        <span className="text-muted-foreground tabular-nums">
                            {formatBytes(parts.trash)}
                        </span>
                    </Setting>
                </>
            )}
            <p className="py-3 text-[13px] text-muted-foreground">
                {pool && 'The family’s figures are rounded up to whole GB. '}
                Trash and earlier versions count too. Trash empties itself after 30 days.
            </p>
            <AlertDialog open={asking} onOpenChange={(open) => !removing && setAsking(open)}>
                <AlertDialogContent>
                    <AlertDialogHeader>
                        <AlertDialogTitle>Remove earlier versions?</AlertDialogTitle>
                        <AlertDialogDescription>
                            This deletes{' '}
                            {removable.bytes === 0n
                                ? 'every earlier version'
                                : `${removable.all ? '' : 'at least '}${formatBytes(removable.bytes)}`}
                            {(!removable.all || removable.bytes > BigInt(parts?.versions ?? 0)) &&
                                ', including from files in the Trash,'}{' '}
                            and can’t be undone.
                        </AlertDialogDescription>
                    </AlertDialogHeader>
                    <AlertDialogFooter>
                        <AlertDialogCancel disabled={removing}>Cancel</AlertDialogCancel>
                        <Button
                            variant="destructive"
                            disabled={removing}
                            onClick={() => void remove()}
                        >
                            {removing ? 'Removing…' : 'Remove earlier versions'}
                        </Button>
                    </AlertDialogFooter>
                </AlertDialogContent>
            </AlertDialog>
        </SettingsGroup>
    );
}
