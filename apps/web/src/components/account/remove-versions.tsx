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
import { useSessionQuestion } from '@/lib/account/session-question';
import { toast } from '@/components/ui/toast';
import {
    folderBreakdownQueryOptions,
    removableVersions,
    removeEarlierVersions,
    removeWords,
    type Emptied,
} from '@/lib/billing/storage';
import { driveError, formatBytes } from '@/lib/drive/drive';
import { cue } from '@/lib/platform/sounds';

/* What was on screen when removing was pressed: the question's words, and how far its requests go. */
export type AskedVersions = { drives: readonly Emptied[]; words: ReactNode };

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
    const [asked, setAsked] = useState<AskedVersions | null>(null);
    const [open, setOpen] = useState(false);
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
            <RemoveVersionsQuestion
                userId={userId}
                asked={asked}
                open={open}
                onOpenChange={setOpen}
            />
        </>
    );
}

/*
 * The question, and the removing once it is answered. `asked` stays as it was at the press. `next`: what follows once
 * they are gone, with what is said of it.
 */
export function RemoveVersionsQuestion({
    userId,
    asked,
    open,
    onOpenChange,
    next,
}: {
    userId: string;
    asked: AskedVersions | null;
    open: boolean;
    onOpenChange: (open: boolean) => void;
    next?: { says?: string; go: () => void };
}) {
    const queryClient = useQueryClient();
    const [removing, setRemoving] = useState(false);
    const stands = useSessionQuestion(open, () => onOpenChange(false));

    async function remove() {
        if (!asked) return;
        setRemoving(true);
        try {
            const done = await removeEarlierVersions(queryClient, userId, asked.drives, stands);
            // Signed out or locked meanwhile: nothing more is deleted, and nothing is said.
            if (done === null) return;
            const { purged, failure } = done;
            onOpenChange(false);
            // Only its answer was lost where nothing is left.
            if (failure && failure.left?.any !== false) {
                cue('error');
                toast.add({
                    type: 'error',
                    title: failure.unknown
                        ? 'Couldn’t check that the earlier versions were removed'
                        : 'Couldn’t remove the earlier versions',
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
                description: next?.says,
            });
            next?.go();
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
        <AlertDialog open={open} onOpenChange={(value) => !removing && onOpenChange(value)}>
            <AlertDialogContent>
                <AlertDialogHeader>
                    <AlertDialogTitle>Remove earlier versions?</AlertDialogTitle>
                    <AlertDialogDescription>{asked?.words}</AlertDialogDescription>
                </AlertDialogHeader>
                <AlertDialogFooter>
                    <AlertDialogCancel disabled={removing}>Cancel</AlertDialogCancel>
                    <Button variant="destructive" disabled={removing} onClick={() => void remove()}>
                        {removing ? 'Removing…' : 'Remove earlier versions'}
                    </Button>
                </AlertDialogFooter>
            </AlertDialogContent>
        </AlertDialog>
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
                        {removeWords({ bytes, all }, { family })}
                    </RemoveVersions>
                )
            }
        >
            <span className="tabular-nums">{formatBytes(bytes)}</span>
        </Setting>
    );
}
