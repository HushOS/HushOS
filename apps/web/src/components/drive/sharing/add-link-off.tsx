import type { AddLinksView } from '@hushos/drive/api';
import type { DriveNode } from '@hushos/drive/client';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link2Icon, Link2OffIcon } from 'lucide-react';
import { useState } from 'react';
import { useDrive } from '@/components/drive/drive-shell';
import { useFamilyArea } from '@/components/drive/family-area';
import {
    addLinksQueryOptions,
    describeAddLink,
    files,
    refreshLinks,
    type TitledAddLink,
    useAddLinksOffered,
    useMakerName,
} from '@/components/drive/sharing/add-link';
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
import { storageQueryOptions } from '@/lib/billing/queries';
import {
    clientFor,
    displayName,
    driveError,
    driveKeys,
    formatTime,
    formatWhen,
    groupOfSpace,
} from '@/lib/drive/drive';
import { cue } from '@/lib/platform/sounds';

/*
 * Turning off a link that lets people add files, and undoing what it did
 * (docs/editable-links-design.md 8): in the share sheet, and in a sheet of their own where the
 * family no longer lets somebody share but links of theirs still have something to undo.
 */

export type AddLinkUndo = AddLinksView['undo'][number];

/* What undoing does, from what the server counted just now. It names only what it knows of: a tag counts for nothing there. */
export function describeUndo({ files: trashed, changed, waiting }: AddLinkUndo) {
    const does = [
        trashed ? `moves ${files(trashed)} it brought to the Trash for 30 days` : null,
        waiting ? `deletes ${files(waiting)} not added yet` : null,
    ].filter(Boolean);
    const stays = !changed
        ? ''
        : changed === 1
          ? ' 1 file stays, because it was renamed, moved, shared or saved since.'
          : ` ${changed} files stay, because they were renamed, moved, shared or saved since.`;
    return `Undo ${does.join(' and ')}.${stays}`;
}

/* "today, 14:08", "yesterday, 14:08" or "3 Dec, 14:08": links that ended on one day are told apart. */
function exactly(iso: string) {
    const day = formatWhen(iso, { lower: true });
    const time = formatTime(iso);
    return day.endsWith(time) ? day : `${day}, ${time}`;
}

/* The links that are over and have something to undo, in the order they were made. One past its date is over before the server has ended it. */
export const endedOf = ({ links, undo }: { links: TitledAddLink[]; undo: AddLinkUndo[] }) =>
    undo.filter(({ linkId }) => !links.some(({ link }) => link.id === linkId));

/*
 * What tells one that is over from the others: when it ended, who made it in a family, and when it
 * was made where another of theirs ended at the same moment, as all do that a family's setting ends. Its title
 * can't be said: the server deletes that with the link.
 */
function useEndedWords(node: DriveNode) {
    const { userId } = useDrive();
    const area = useFamilyArea();
    const inFamily = groupOfSpace(node.workspaceId) !== null;
    return (undo: AddLinkUndo, ended: readonly AddLinkUndo[]) => {
        const at = (one: AddLinkUndo) => (one.endedAt ? exactly(one.endedAt) : null);
        const alike = ended.some(
            (other) => other !== undo && other.madeById === undo.madeById && at(other) === at(undo),
        );
        const by = !inFamily
            ? null
            : undo.madeById === userId
              ? 'you'
              : (area?.members[undo.madeById]?.name ?? 'someone else');
        const made = [alike ? exactly(undo.createdAt) : null, by ? `by ${by}` : null].filter(
            Boolean,
        );
        return { ended: at(undo), made: made.length ? `made ${made.join(' ')}` : null };
    };
}

/* Turns one off, with `undo` what it did too, and says how it went. */
export function useTurnOffAddLink(node: DriveNode) {
    const queryClient = useQueryClient();
    return async (linkId: string, undo: AddLinkUndo | null, ended: boolean) => {
        try {
            const client = clientFor(node.workspaceId);
            const undone = undo
                ? await client.undoAddLink(node.workspaceId, linkId, undo.waitingUntil)
                : null;
            if (!undone) await client.stopAddLink(node.workspaceId, linkId);
            cue('close');
            toast.add({
                type: 'success',
                title: ended ? 'Changes undone' : 'Link turned off',
                description: undone?.trashed
                    ? `${files(undone.trashed)} moved to the Trash.`
                    : undefined,
            });
        } catch (cause) {
            cue('error');
            toast.add({
                type: 'error',
                title: ended ? 'Couldn’t undo it' : 'Couldn’t turn the link off',
                description: driveError(cause),
            });
        } finally {
            // As it stands now, done or not: an undo that was cut off has turned the link off first, and
            // may have done part. What went is out of the folder, the storage and the Trash's list.
            if (undo) {
                void queryClient.invalidateQueries({ queryKey: driveKeys.all });
                void queryClient.invalidateQueries({ queryKey: storageQueryOptions.queryKey });
            }
            await refreshLinks(queryClient, node);
        }
    };
}

/* Each question counts anew. */
let questions = 0;

/*
 * "Turn off this link?", or "Undo what this link did?" for one that is over. What undoing does is
 * counted as it is asked, and until that is there it can't be pressed: files come in meanwhile. Its
 * button holds its place, so that Cancel doesn't move under somebody's hand.
 */
export function TurnOffAddLink({
    node,
    linkId,
    ended,
    onCancel,
    onOff,
}: {
    node: DriveNode;
    linkId: string;
    /* It is off already: what is left is to undo what it did. */
    ended: boolean;
    onCancel: () => void;
    /* With what is to be undone, or null to turn it off alone. */
    onOff: (undo: AddLinkUndo | null) => void;
}) {
    const [question] = useState(() => ++questions);
    const counted = useQuery({
        queryKey: [...driveKeys.all, 'links', node.id, 'undo', question],
        queryFn: () => clientFor(node.workspaceId).addLinks(node),
        staleTime: 0,
        gcTime: 0,
    });
    const wordsOf = useEndedWords(node);
    const undo = counted.data?.undo.find((one) => one.linkId === linkId);
    const words = undo && ended ? wordsOf(undo, counted.data!.undo) : null;
    const which = words
        ? [words.ended && `ended ${words.ended}`, words.made].filter(Boolean).join(' · ')
        : '';
    return (
        <>
            <DialogHeader>
                <DialogTitle>
                    {ended ? 'Undo what this link did?' : 'Turn off this link?'}
                </DialogTitle>
                <DialogDescription>
                    {!ended && 'Nobody can add files with it any more. '}
                    {which && `${capital(which)}. `}
                    {undo
                        ? describeUndo(undo)
                        : counted.isPending
                          ? 'Checking what it brought.'
                          : ended && counted.data && 'Nothing is left to undo.'}
                </DialogDescription>
            </DialogHeader>
            {counted.isError && !counted.data && (
                <div className="flex flex-wrap items-center gap-3" role="alert">
                    <p className="text-[13px] text-destructive">{driveError(counted.error)}</p>
                    <Button variant="outline" size="sm" onClick={() => void counted.refetch()}>
                        Try again
                    </Button>
                </div>
            )}
            <DialogFooter>
                <Button variant="outline" onClick={onCancel}>
                    Cancel
                </Button>
                {(undo || !counted.data) && (
                    <Button
                        variant={ended ? 'destructive' : 'outline'}
                        disabled={!undo}
                        onClick={() => undo && onOff(undo)}
                    >
                        {ended ? 'Undo' : 'Turn off and undo'}
                    </Button>
                )}
                {!ended && (
                    <Button variant="destructive" onClick={() => onOff(null)}>
                        Turn off link
                    </Button>
                )}
            </DialogFooter>
        </>
    );
}
const capital = (text: string) => text.replace(/^./, (first) => first.toUpperCase());

/* A link that is over, while something it did can still be undone. */
export function EndedAddLinkRow({
    node,
    undo,
    ended,
    working,
    onUndo,
}: {
    node: DriveNode;
    undo: AddLinkUndo;
    /* All that are over, itself included: what it is told apart from. */
    ended: readonly AddLinkUndo[];
    working: boolean;
    onUndo: () => void;
}) {
    const words = useEndedWords(node)(undo, ended);
    return (
        <li data-link={undo.linkId} className="flex items-center gap-3 px-3 py-2.5">
            <Link2OffIcon
                className="size-[18px] shrink-0 text-muted-foreground"
                strokeWidth={2.2}
                aria-hidden="true"
            />
            <span className="flex min-w-0 flex-1 flex-col">
                <span className="text-sm font-semibold">Link ended</span>
                <span className="text-[13px] text-muted-foreground">
                    {capital(
                        [
                            words.ended,
                            words.made,
                            undo.files ? `brought ${files(undo.files)}` : null,
                            undo.waiting ? `${files(undo.waiting)} not added yet` : null,
                        ]
                            .filter(Boolean)
                            .join(' · '),
                    )}
                </span>
            </span>
            <Button variant="outline" size="sm" disabled={working} onClick={onUndo}>
                {working ? 'Undoing…' : 'Undo its changes'}
            </Button>
        </li>
    );
}

/*
 * The way to somebody's links in a folder of a family that doesn't let them share, or not now: there
 * is no share sheet, and what their links did can still be undone. It makes none and opens nothing to
 * anybody. Nothing at all where there is no link of theirs, or of anyone's for a manager.
 */
export function ManageAddLinks({ node }: { node: DriveNode }) {
    const { offered } = useAddLinksOffered(node);
    const manager = useFamilyArea()?.manager === true;
    const { data } = useQuery({ ...addLinksQueryOptions(node), enabled: offered === true });
    const turnOff = useTurnOffAddLink(node);
    const [open, setOpen] = useState(false);
    const [over, setOver] = useState<{ linkId: string; ended: boolean } | null>(null);
    const [working, setWorking] = useState<string | null>(null);
    const live = data?.links.filter(({ link }) => link.maker || manager) ?? [];
    const ended = data ? endedOf(data) : [];
    const none = live.length + ended.length === 0;
    if (none && !open) return null;
    return (
        <>
            <button
                type="button"
                onClick={() => setOpen(true)}
                className="cursor-pointer self-start text-[13px] font-semibold text-primary underline underline-offset-2 hover:text-primary-hover"
            >
                Manage links
            </button>
            <Dialog
                open={open}
                onOpenChange={(next) => {
                    if (!next && over) setOver(null);
                    else setOpen(next);
                }}
            >
                <DialogContent className="max-h-[92svh] overflow-y-auto sm:max-w-[560px]">
                    {over ? (
                        <TurnOffAddLink
                            node={node}
                            {...over}
                            onCancel={() => setOver(null)}
                            onOff={(undo) => {
                                setOver(null);
                                setWorking(over.linkId);
                                void turnOff(over.linkId, undo, over.ended).finally(() =>
                                    setWorking(null),
                                );
                            }}
                        />
                    ) : (
                        <>
                            <DialogHeader>
                                <DialogTitle>Links</DialogTitle>
                                <DialogDescription className="wrap-anywhere">
                                    {displayName(node)}
                                </DialogDescription>
                            </DialogHeader>
                            {none ? (
                                <p className="rounded-xl bg-muted p-4 text-sm text-muted-foreground">
                                    No links left.
                                </p>
                            ) : (
                                <ul className="flex flex-col divide-y divide-rule rounded-xl border border-rule">
                                    {live.map((entry) => (
                                        <LiveRow
                                            key={entry.link.id}
                                            entry={entry}
                                            working={working === entry.link.id}
                                            onTurnOff={() =>
                                                setOver({ linkId: entry.link.id, ended: false })
                                            }
                                        />
                                    ))}
                                    {ended.map((undo) => (
                                        <EndedAddLinkRow
                                            key={undo.linkId}
                                            node={node}
                                            undo={undo}
                                            ended={ended}
                                            working={working === undo.linkId}
                                            onUndo={() =>
                                                setOver({ linkId: undo.linkId, ended: true })
                                            }
                                        />
                                    ))}
                                </ul>
                            )}
                            <DialogFooter>
                                <Button variant="outline" onClick={() => setOpen(false)}>
                                    Done
                                </Button>
                            </DialogFooter>
                        </>
                    )}
                </DialogContent>
            </Dialog>
        </>
    );
}
function LiveRow({
    entry: { link, title },
    working,
    onTurnOff,
}: {
    entry: TitledAddLink;
    working: boolean;
    onTurnOff: () => void;
}) {
    const maker = useMakerName(link);
    return (
        <li data-link={link.id} className="flex items-center gap-3 px-3 py-2.5">
            <Link2Icon
                className="size-[18px] shrink-0 text-primary"
                strokeWidth={2.2}
                aria-hidden="true"
            />
            <span className="flex min-w-0 flex-1 flex-col">
                <span className="text-sm font-semibold wrap-anywhere">
                    {title || 'Anyone with the link can add files'}
                </span>
                <span className="text-[13px] text-muted-foreground">
                    {describeAddLink(link, Boolean(title), maker)}
                </span>
            </span>
            <Button variant="outline" size="sm" disabled={working} onClick={onTurnOff}>
                Turn off
            </Button>
        </li>
    );
}
