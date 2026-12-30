import { useQueries, useQueryClient } from '@tanstack/react-query';
import { useState, type ReactNode } from 'react';
import { Setting } from '@/components/account/settings';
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
import {
    folderBreakdownQueryOptions,
    removableVersions,
    removeEarlierVersions,
    type Emptied,
} from '@/lib/billing/storage';
import { driveError, formatBytes } from '@/lib/drive/drive';
import { cue } from '@/lib/platform/sounds';

/* How much goes. A server that can't tell all of it has only the least it is (removableVersions). */
export const goingWords = ({ bytes, all }: { bytes: bigint; all: boolean }) =>
    bytes === 0n ? 'every earlier version' : `${all ? '' : 'at least '}${formatBytes(bytes)}`;

/* Remove, and its question: `children` says what goes. `drives` as they were shown is what goes, once that is pressed. */
export function RemoveVersions({
    userId,
    drives,
    children,
}: {
    userId: string;
    drives: readonly Emptied[];
    children: ReactNode;
}) {
    const queryClient = useQueryClient();
    const [asked, setAsked] = useState<{ drives: readonly Emptied[]; words: ReactNode } | null>(
        null,
    );
    const [open, setOpen] = useState(false);
    const [removing, setRemoving] = useState(false);

    async function remove() {
        if (!asked) return;
        setRemoving(true);
        try {
            const done = await removeEarlierVersions(queryClient, userId, asked.drives);
            // Signed out or locked meanwhile: nothing more is deleted, and nothing is said.
            if (done === null) return;
            const { purged, failure } = done;
            setOpen(false);
            // Only its answer was lost where nothing is left.
            if (failure && failure.left?.any !== false) {
                cue('error');
                toast.add({
                    type: 'error',
                    title: 'Couldn’t remove the earlier versions',
                    description:
                        purged > 0 && failure.left?.bytes
                            ? `${formatBytes(failure.left.bytes)} left. Try again.`
                            : driveError(failure.cause),
                });
                return;
            }
            cue('close');
            toast.add({
                type: 'success',
                title: purged === 1 ? 'Earlier version removed' : 'Earlier versions removed',
            });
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
        <>
            <Button
                variant="destructive-outline"
                onClick={() => {
                    setAsked({ drives, words: children });
                    setOpen(true);
                }}
            >
                Remove
            </Button>
            <AlertDialog open={open} onOpenChange={(next) => !removing && setOpen(next)}>
                <AlertDialogContent>
                    <AlertDialogHeader>
                        <AlertDialogTitle>Remove earlier versions?</AlertDialogTitle>
                        <AlertDialogDescription>{asked?.words}</AlertDialogDescription>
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
        </>
    );
}

/* What the earlier versions in all of a family's folders take together, for whoever may remove them. */
export function FamilyVersions({
    userId,
    family,
    folders,
}: {
    userId: string;
    family: string;
    folders: readonly string[];
}) {
    const { known, bytes, all, drives } = useQueries({
        queries: folders.map(folderBreakdownQueryOptions),
        combine: (each) => ({
            known: each.every(({ data }) => data !== undefined),
            bytes: each.reduce((sum, { data }) => sum + removableVersions(data).bytes, 0n),
            all: each.every(({ data }) => removableVersions(data).all),
            drives: each.flatMap(({ data }, at) =>
                data && removableVersions(data).any
                    ? [{ folder: folders[at]!, upTo: data.removableUpTo }]
                    : [],
            ),
        }),
    });
    // Without one of them the sum would be too small.
    if (!known) return null;
    return (
        <Setting
            label="Earlier versions"
            data={{ 'data-usage-versions': true }}
            action={
                drives.length > 0 && (
                    <RemoveVersions userId={userId} drives={drives}>
                        This deletes {goingWords({ bytes, all })} in {family} and can’t be undone.
                    </RemoveVersions>
                )
            }
        >
            <span className="tabular-nums">{formatBytes(bytes)}</span>
        </Setting>
    );
}
