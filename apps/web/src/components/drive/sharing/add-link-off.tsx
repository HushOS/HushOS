import type { DriveNode } from '@hushos/drive/client';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link2Icon, Link2OffIcon } from 'lucide-react';
import { useState, useSyncExternalStore } from 'react';
import { useDrive } from '@/components/drive/drive-shell';
import {
    addLinksQueryOptions,
    refreshLinks,
    useAddLinksOffered,
    useFolderAddLinks,
    useLinkFamily,
} from '@/components/drive/sharing/add-link';
import {
    type AddLinkUndo,
    capital,
    describeAddLink,
    describeUndo,
    endedOf,
    endedRows,
    endedWhen,
    files,
    tellApart,
    type TitledAddLink,
    whichLink,
} from '@/components/drive/sharing/add-link-words';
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
    onSpacesChanged,
    refuseChange,
} from '@/lib/drive/drive';
import { FAMILY_BEING_CHECKED } from '@/lib/drive/space-registry';
import { cue } from '@/lib/platform/sounds';

/*
 * Turning off a link that lets people add files, and undoing what it did
 * (docs/editable-links-design.md 8): in the share sheet, and in a sheet of their own where the
 * family no longer lets somebody share but links of theirs still have something to undo.
 */

/*
 * Why nothing may be undone in a folder now, null where it may. In a folder that isn't in this person's
 * own drive only its family's yes counts: one that hasn't been checked here yet has given none.
 */
function undoRefusal(workspaceId: string, own: string) {
    if (workspaceId === own) return null;
    const refused = refuseChange(workspaceId);
    return refused === undefined ? FAMILY_BEING_CHECKED : refused;
}

/* Turns one off, with `undo` what it did too, and says how it went. */
export function useTurnOffAddLink(node: DriveNode) {
    const queryClient = useQueryClient();
    const { workspaceId } = useDrive();
    return async (linkId: string, undo: AddLinkUndo | null, ended: boolean) => {
        try {
            // To undo is to change the folder, so it is asked for as every change is. Turning a link off never is.
            const refused = undo && undoRefusal(node.workspaceId, workspaceId);
            if (refused) throw new Error(refused);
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
 * button holds its place, so that Cancel doesn't move under somebody's hand. Where the folder can't be
 * changed on this device it can't be pressed either, and why is said.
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
    const { userId, inFamily, nameOf } = useLinkFamily(node);
    const undo = counted.data?.undo.find((one) => one.linkId === linkId);
    const { workspaceId } = useDrive();
    const refusal = () => undoRefusal(node.workspaceId, workspaceId);
    const refused = useSyncExternalStore(onSpacesChanged, refusal, refusal);
    // As the row that was pressed called it.
    const { data: rows } = useQuery({ ...addLinksQueryOptions(node), enabled: false });
    const makerName = (id: string) => (!inFamily ? null : id === userId ? 'you' : nameOf(id));
    const [number] = useState(
        () =>
            endedRows(rows ? endedOf(rows) : [], makerName).find(
                (row) => row.undo.linkId === linkId,
            )?.number ?? null,
    );
    const live = rows?.links.find((entry) => entry.link.id === linkId);
    const which = live
        ? whichLink(live.title, {
              by: live.link.maker ? null : nameOf(live.link.madeById),
              ...tellApart(live, rows!.links),
          })
        : 'it';
    const over = undo && ended ? endedWhen(undo, makerName(undo.madeById)) : '';
    return (
        <>
            <DialogHeader>
                <DialogTitle>
                    {ended
                        ? `Undo what ${number ? `link ${number}` : 'this link'} did?`
                        : 'Turn off this link?'}
                </DialogTitle>
                <DialogDescription>
                    {!ended && `Nobody can add files with ${which} any more. `}
                    {over && `${capital(over)}. `}
                    {undo
                        ? refused
                            ? `You can’t undo what it did now. ${refused}`
                            : describeUndo(undo)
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
                        disabled={!undo || refused !== null}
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
/* A link that is over, while something it did can still be undone. */
export function EndedAddLinkRow({
    row: { undo, name, line },
    working,
    onUndo,
}: {
    row: ReturnType<typeof endedRows>[number];
    working: boolean;
    onUndo: () => void;
}) {
    return (
        <li data-link={undo.linkId} className="flex items-center gap-3 px-3 py-2.5">
            <Link2OffIcon
                className="size-[18px] shrink-0 text-muted-foreground"
                strokeWidth={2.2}
                aria-hidden="true"
            />
            <span className="flex min-w-0 flex-1 flex-col">
                <span className="text-sm font-semibold">{name}</span>
                <span className="text-[13px] text-muted-foreground">{line}</span>
            </span>
            <Button variant="outline" size="sm" disabled={working} onClick={onUndo}>
                {working ? (
                    'Undoing…'
                ) : (
                    <span>
                        Undo <span className="max-sm:sr-only">its changes</span>
                    </span>
                )}
            </Button>
        </li>
    );
}

/* The rows of a folder's links that are over, each with its maker's name in a family. */
export function useEndedRows(node: DriveNode, ended: readonly AddLinkUndo[]) {
    const { userId, inFamily, nameOf } = useLinkFamily(node);
    return endedRows(ended, (id) => (!inFamily ? null : id === userId ? 'you' : nameOf(id)));
}

/*
 * The links of a folder in a family that doesn't let somebody share, or not now: there is no share
 * sheet, and what their links did can still be undone. It makes none and opens nothing to anybody.
 * Everyone sees which there are, since anybody with one adds files here (docs/editable-links-design.md
 * 11); only a link's maker or a manager acts on it.
 */
export function ManageAddLinks({ node }: { node: DriveNode }) {
    const { offered } = useAddLinksOffered(node);
    const { manager } = useLinkFamily(node);
    const { data } = useFolderAddLinks(node, offered);
    const turnOff = useTurnOffAddLink(node);
    const [open, setOpen] = useState(false);
    const [over, setOver] = useState<{ linkId: string; ended: boolean } | null>(null);
    const [working, setWorking] = useState<string | null>(null);
    const live = data?.links ?? [];
    const ended = useEndedRows(node, data ? endedOf(data) : []);
    const theirs = ({ link }: TitledAddLink) => link.maker !== null || manager;
    const none = live.length + ended.length === 0;
    // Switched off meanwhile, an open question goes too.
    if (offered === false || (none && !open)) return null;
    return (
        <>
            <button
                type="button"
                onClick={() => setOpen(true)}
                className="cursor-pointer self-start text-[13px] font-semibold text-primary underline underline-offset-2 hover:text-primary-hover"
            >
                {ended.length || live.some(theirs) ? 'Manage links' : 'See links'}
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
                                    setWorking((now) => (now === over.linkId ? null : now)),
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
                                            node={node}
                                            entry={entry}
                                            among={live}
                                            working={working === entry.link.id}
                                            onTurnOff={
                                                theirs(entry)
                                                    ? () =>
                                                          setOver({
                                                              linkId: entry.link.id,
                                                              ended: false,
                                                          })
                                                    : null
                                            }
                                        />
                                    ))}
                                    {ended.map((row) => (
                                        <EndedAddLinkRow
                                            key={row.undo.linkId}
                                            row={row}
                                            working={working === row.undo.linkId}
                                            onUndo={() =>
                                                setOver({ linkId: row.undo.linkId, ended: true })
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
    node,
    entry,
    among,
    working,
    onTurnOff,
}: {
    node: DriveNode;
    entry: TitledAddLink;
    /* All the folder has, itself included: what it is told apart from. */
    among: readonly TitledAddLink[];
    working: boolean;
    /* Null where this person may not. */
    onTurnOff: (() => void) | null;
}) {
    const { link, title } = entry;
    const { nameOf } = useLinkFamily(node);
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
                    {describeAddLink(link, Boolean(title), {
                        by: link.maker ? null : nameOf(link.madeById),
                        ...tellApart(entry, among),
                    })}
                </span>
            </span>
            {onTurnOff && (
                <Button variant="outline" size="sm" disabled={working} onClick={onTurnOff}>
                    Turn off
                </Button>
            )}
        </li>
    );
}
