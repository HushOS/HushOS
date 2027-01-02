import type { DriveNode } from '@hushos/drive/client';
import { useQueryClient } from '@tanstack/react-query';
import { cn } from 'cn';
import { useEffect, useRef, useState } from 'react';
import { useFamilyArea } from '@/components/drive/family-area';
import { WaitingLossLine } from '@/components/drive/waiting-loss';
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
import { toast } from '@/components/ui/toast';
import { clientFor, clientHere, driveError, driveKeys } from '@/lib/drive/drive';
import { tryAgain as tryItAgain } from '@/lib/drive/kept-items';
import { NO_LOSS, useWaitingLoss, type WaitingLoss } from '@/lib/drive/waiting-loss';
import { cue } from '@/lib/platform/sounds';

/*
 * An item a key change set aside because nothing opened its key (docs/drive-design.md, "Items that
 * don't open in a key change"). Said where it is, quietly, as a restored item is: to the owner, or to
 * a family's managers, and only where it doesn't open here either. Nothing is said about keys.
 */
export const DOESNT_OPEN = 'Doesn’t open';

/* Whether this person is told: the server marks it, this device can't open it, and it is theirs to put right. */
export function useFrozen(node: Partial<Pick<DriveNode, 'frozen' | 'openError'>>) {
    const area = useFamilyArea();
    return node.frozen === true && Boolean(node.openError) && (!area || area.manager);
}

/* A row's second line, in the place a restored item's line takes. */
export function FrozenLine({ id, className }: { id?: string; className?: string }) {
    return (
        <span
            id={id}
            data-frozen
            className={cn('block truncate text-xs text-muted-foreground', className)}
        >
            {DOESNT_OPEN}
        </span>
    );
}

/*
 * Info's line, with what can be done: Try again, which looks first and gives it new keys if it opens
 * now; and Delete forever, offered only where this device's own look found that nothing opens it as it
 * is now. A server's word that it doesn't open is not enough to have something deleted for good.
 */
export function FrozenNote({ node }: { node: DriveNode }) {
    // Its questions are about one item: Info follows the selection.
    return <FrozenItem key={node.id} node={node} />;
}
function FrozenItem({ node: listed }: { node: DriveNode }) {
    // As a refused delete left it, until the page has it newer: what the next answer is about.
    const [back, setBack] = useState<DriveNode | null>(null);
    const newer = back !== null && Number(back.changeSeq) > Number(listed.changeSeq);
    const node = newer ? back : listed;
    const shown = useFrozen(node);
    const queryClient = useQueryClient();
    const [busy, setBusy] = useState<'trying' | 'deleting' | null>(null);
    const [asking, setAsking] = useState(false);
    const here = useRef(false);
    useEffect(() => {
        here.current = true;
        return () => void (here.current = false);
    }, []);
    // Sent through links to it, or to what is in it, and not added yet: deleted with it.
    const folder = node.kind === 'folder';
    const { loss, refused } = useWaitingLoss(asking && folder, ({ path }) =>
        path.includes(node.id),
    );
    const lost: WaitingLoss = folder ? loss : NO_LOSS;
    const client = clientHere(node.workspaceId);
    if (!shown || !client) return null;
    const deletable = client.opensNowhere(node);
    const refresh = () => queryClient.invalidateQueries({ queryKey: driveKeys.all });

    async function tryAgain() {
        setBusy('trying');
        try {
            const outcome = await tryItAgain(node);
            if (outcome === 'opened') {
                cue('success');
                toast.add({ type: 'success', title: 'It opens again' });
            } else if (outcome === 'outdated')
                // It opens, and only its new keys are missing.
                toast.add({
                    type: 'error',
                    title: 'Some keys haven’t changed yet',
                    description: 'Reload the page to update HushOS.',
                });
            else
                toast.add({
                    type: 'error',
                    title:
                        outcome === 'busy'
                            ? 'HushOS is busy with this drive. Try again in a moment.'
                            : 'It still doesn’t open',
                });
        } catch (error) {
            cue('error');
            toast.add({
                type: 'error',
                title: 'Couldn’t try again',
                description: driveError(error),
            });
        } finally {
            setBusy(null);
            void refresh();
        }
    }
    async function deleteForever() {
        if (lost.state !== 'known') return;
        setAsking(false);
        setBusy('deleting');
        try {
            const outcome = await clientFor(node.workspaceId).deleteShut(node, lost.told, setBack);
            cue(outcome === 'deleted' ? 'close' : 'success');
            toast.add({
                type: 'success',
                title:
                    outcome === 'deleted'
                        ? 'Deleted forever'
                        : outcome === 'opens'
                          ? 'It opens again'
                          : 'It opens again. It’s in the Trash.',
            });
        } catch (error) {
            // With another item in Info by now, it is said as any failure is.
            if ((await refused(error)) && here.current) return setAsking(true);
            cue('error');
            toast.add({
                type: 'error',
                title: 'Couldn’t delete it',
                description: driveError(error),
            });
        } finally {
            setBusy(null);
            void refresh();
        }
    }

    return (
        <div data-frozen-note className="flex flex-wrap items-center gap-x-3 gap-y-2">
            <p className="text-[13px] text-muted-foreground">{DOESNT_OPEN}</p>
            <span className="flex gap-2">
                <Button
                    variant="outline"
                    size="sm"
                    disabled={busy !== null}
                    onClick={() => void tryAgain()}
                >
                    {busy === 'trying' && <Spinner className="size-4" />}
                    Try again
                </Button>
                {deletable && (
                    <Button
                        variant="outline"
                        size="sm"
                        disabled={busy !== null}
                        onClick={() => setAsking(true)}
                    >
                        {busy === 'deleting' && <Spinner className="size-4" />}
                        Delete forever
                    </Button>
                )}
            </span>
            <AlertDialog open={asking} onOpenChange={setAsking}>
                <AlertDialogContent>
                    <AlertDialogHeader>
                        <AlertDialogTitle>Delete this item forever?</AlertDialogTitle>
                        <AlertDialogDescription>
                            It and everything in it are deleted. This can’t be undone.
                        </AlertDialogDescription>
                    </AlertDialogHeader>
                    <WaitingLossLine loss={lost} />
                    <AlertDialogFooter>
                        <AlertDialogCancel>Cancel</AlertDialogCancel>
                        <AlertDialogAction
                            disabled={lost.state !== 'known'}
                            onClick={() => void deleteForever()}
                        >
                            Delete forever
                        </AlertDialogAction>
                    </AlertDialogFooter>
                </AlertDialogContent>
            </AlertDialog>
        </div>
    );
}
