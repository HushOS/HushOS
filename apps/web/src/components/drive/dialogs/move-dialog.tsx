import type { BackupPlace } from '@hushos/crypto/backup-record';
import type { BackupSaid } from '@hushos/drive/backup';
import type { DriveNode } from '@hushos/drive/client';
import { MAKING_ROOM } from '@hushos/drive/making-room';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ChevronRightIcon } from 'lucide-react';
import { useState } from 'react';
import { useDrive } from '@/components/drive/drive-shell';
import { FileMark } from '@/components/drive/file-mark';
import { firstName } from '@/components/drive/sharing/add-someone';
import { PendingLabel, Spinner } from '@/components/shared/motion';
import { Button } from '@/components/ui/button';
import {
    Dialog,
    DialogContent,
    DialogDescription,
    DialogFooter,
    DialogHeader,
    DialogTitle,
} from '@/components/ui/dialog';
import {
    backsUp,
    backupRecord,
    newAmong,
    seen,
    seersOf,
    soon,
    type Seer,
} from '@/lib/drive/backup-here';
import {
    clientFor,
    clientHere,
    copyInto,
    displayName,
    driveError,
    folderQueryOptions,
    groupOfSpace,
    inShare,
    invalidateFolders,
    moveRefusal,
    mySharingQueryOptions,
    refuseChange,
    refuseWrite,
    sharedQueryOptions,
    sortNodes,
} from '@/lib/drive/drive';
import {
    activeFamily,
    familiesQueryOptions,
    useGroupsEnabled,
} from '@/lib/families/families-shell';
import { folderCapabilities } from '@/lib/drive/folder-capabilities';
import { staying, staysWords, withTheirs } from '@/lib/drive/move-out';
import { saveCopy } from '@/lib/drive/save-copy';
import { sharedRoles } from '@/lib/drive/shared-folder';
import { sessionNow } from '@/lib/account/device-session';
import { toast } from '@/components/ui/toast';
import { afterWait, copiesOf, useRoomWait } from '@/lib/drive/room-wait';
import { cue } from '@/lib/platform/sounds';

/*
 * A folder picker that browses from the root, for moving or copying. A move
 * offers neither the item itself nor its current folder; the server refuses a
 * move into a descendant anyway, and reports it as a cycle if a person gets
 * there. A copy may land in the same folder, under a "(copy)" name.
 *
 * A move also reaches the person's other places: My files and each of their
 * family's folders, under Places. Moving between them is a re-encryption on
 * this device (lib/drive/move-across.ts), and the dialog says what that loses and
 * costs before it starts (docs/families-shared-pool.md 3.8).
 */
/* Where something that isn't in the drive yet goes: a folder of `workspaceId`, `from` left out. */
export function PickFolderDialog({
    title,
    workspaceId,
    rootId,
    from,
    onPick,
    open,
    onOpenChange,
}: {
    title: string;
    workspaceId: string;
    rootId: string;
    from: string;
    onPick: (folder: DriveNode) => Promise<void>;
    open: boolean;
    onOpenChange: (open: boolean) => void;
}) {
    return (
        <Dialog open={open} onOpenChange={onOpenChange}>
            <DialogContent className="sm:max-w-[520px]">
                <MovePicker
                    nodes={[]}
                    rootId={rootId}
                    mode="move"
                    pick={{ title, workspaceId, from, onPick }}
                    onOpenChange={onOpenChange}
                />
            </DialogContent>
        </Dialog>
    );
}

export function MoveDialog({
    nodes,
    picked,
    rootId,
    mode = 'move',
    open,
    onOpenChange,
}: {
    nodes: DriveNode[];
    /* Those of them the person picked, where others go along (a Live Photo's video). */
    picked?: DriveNode[];
    rootId: string;
    mode?: 'move' | 'copy';
    open: boolean;
    onOpenChange: (open: boolean) => void;
}) {
    return (
        <Dialog open={open} onOpenChange={onOpenChange}>
            <DialogContent className="sm:max-w-[520px]">
                <MovePicker
                    nodes={nodes}
                    picked={picked}
                    rootId={rootId}
                    mode={mode}
                    onOpenChange={onOpenChange}
                />
            </DialogContent>
        </Dialog>
    );
}

/* Where the picker is: a folder of one place, or the list of places itself. */
type At = { folderId: string; workspaceId: string | null } | null;

/* What the backup record said of what moves. */
type Told = { said: BackupSaid | null };

const placeOf = ({ id, workspaceId }: DriveNode): BackupPlace => ({
    space: workspaceId,
    folder: id,
});

const counted = (count: number, one: string, many: string) =>
    `${count} ${count === 1 ? one : many}`;

function MovePicker({
    nodes,
    picked = nodes,
    rootId,
    mode,
    pick,
    onOpenChange,
}: {
    nodes: DriveNode[];
    picked?: DriveNode[];
    rootId: string;
    mode: 'move' | 'copy';
    /* PickFolderDialog's: nothing of the drive moves. */
    pick?: {
        title: string;
        workspaceId: string;
        from: string;
        onPick: (folder: DriveNode) => Promise<void>;
    };
    onOpenChange: (open: boolean) => void;
}) {
    const queryClient = useQueryClient();
    const { userId } = useDrive();
    // Out of someone else's drive nothing moves: what is in it moves within it.
    const fromShare = nodes[0] !== undefined && inShare(nodes[0]);
    const groups = useGroupsEnabled() && !fromShare && !pick;
    const sourceWorkspace = pick?.workspaceId ?? nodes[0]?.workspaceId ?? null;
    const [at, setAt] = useState<At>({ folderId: rootId, workspaceId: sourceWorkspace });
    /* This opening of it, in the keys of what is asked for it alone. */
    const [opening] = useState(() => crypto.randomUUID());
    const [pending, setPending] = useState(false);
    const [progress, setProgress] = useState(0);
    const [error, setError] = useState('');
    /* Somewhere else in the picker: what stopped a move to the folder before says nothing of this one. */
    function go(to: At) {
        setError('');
        setAt(to);
    }
    // My files and the family's folders, for a move by someone in a family: loaded with the
    // families layer, and only then.
    const families = useQuery({
        ...familiesQueryOptions(userId),
        enabled: mode === 'move' && groups,
    });
    const places = useQuery({
        queryKey: ['drive', 'move-places', userId],
        queryFn: async () =>
            (await import('@/lib/drive/move-across')).movePlaces(queryClient, userId),
        enabled: mode === 'move' && groups && activeFamily(families.data) !== undefined,
        staleTime: 60_000,
    });
    // Never from a share, whose places another dialog may have left in the cache.
    const reachable =
        !pick && !fromShare && places.data && places.data.length > 1 ? places.data : null;
    // A family folder's items move within it, listed by its own client.
    const listing = useQuery({
        ...folderQueryOptions(at?.folderId ?? rootId, at?.workspaceId ?? sourceWorkspace),
        enabled: at !== null,
    });
    const sharing = useQuery({ ...mySharingQueryOptions, enabled: reachable !== null });
    const moving = new Set(nodes.map((node) => node.id));
    const currentParent = pick?.from ?? nodes[0]?.parentId ?? null;
    const sameParent = nodes.every((node) => node.parentId === currentParent);
    const destination = at !== null ? listing.data?.folder : undefined;
    const across =
        mode === 'move' && destination !== undefined && destination.workspaceId !== sourceWorkspace;
    // In someone else's drive, by this person's role in the folder picked, not in the one they came from.
    const toShare = destination !== undefined && inShare(destination);
    const shares = useQuery({ ...sharedQueryOptions, enabled: toShare });
    const takes =
        !toShare ||
        folderCapabilities({
            kind: 'shared',
            editor:
                sharedRoles(
                    shares.data ?? [],
                    [...(listing.data?.ancestors ?? []), destination].reverse(),
                ).folder === 'editor',
            besideIt: false,
        }).add;
    const disabled =
        !destination ||
        !takes ||
        // What was sent to a drive goes to a folder of that drive.
        (pick !== undefined && destination.workspaceId !== pick.workspaceId) ||
        moving.has(destination.id) ||
        (mode === 'move' && sameParent && destination.id === currentParent);

    const outOfFamily =
        across && sourceWorkspace !== null && groupOfSpace(sourceWorkspace) !== null;
    // Out of a family folder, by somebody who doesn't manage the family: what may not go stands here before the
    // button can be pressed. Without an answer the move goes on, and the server decides file by file.
    const items = withTheirs(nodes, picked);
    const asksOut = outOfFamily && !clientHere(sourceWorkspace)?.manages();
    const behindKey = ['move-out', opening];
    const behind = useQuery({
        queryKey: behindKey,
        queryFn: ({ signal }) =>
            staying(
                items,
                async ({ id, workspaceId }) => {
                    // As this device has it, where it is settled: a large tree costs no request a folder.
                    const listing =
                        clientHere(workspaceId)?.settledListing(id) ??
                        (await queryClient.fetchQuery(folderQueryOptions(id, workspaceId)));
                    return listing.children;
                },
                signal,
            ),
        enabled: asksOut,
        staleTime: Infinity,
        gcTime: 0,
        retry: false,
    });
    const held = (asksOut && behind.data) || new Set<string>();
    const stays = items.filter(([item]) => held.has(item!.id));
    const goes = items.filter(([item]) => !held.has(item!.id));
    const going = goes.flat();
    // None of it may go: a copy is what it offers instead.
    const copies = mode === 'copy' || (stays.length > 0 && !going.length);
    /* Again of the tree as it goes: somebody may have added to it since. Nothing of it is made before this. */
    async function askOut(childrenOf: (folder: DriveNode) => Promise<DriveNode[]>) {
        const more = await staying(goes, childrenOf);
        if (!more.size) return;
        queryClient.setQueryData(behindKey, new Set([...held, ...more]));
        throw new Error('What can move has just changed. Check it and try again.');
    }

    // The folders a phone backs photos up to among what moves, and who sees them where they go. The button
    // waits for both, as Share does (`soon`). Not readable, or not in time: nothing is said and no yes
    // saved, and the phone asks.
    const mayBackUp = mode === 'move' && !fromShare && going.some(({ kind }) => kind === 'folder');
    const backupKey = ['backup-moves', opening, 'said', ...stays.map(([item]) => item!.id)];
    /* `said` null: none of them is one. No answer, or none in time, is no `Told` at all. */
    const askBackup = async (): Promise<Told> => ({
        said: await backupRecord(userId).said(going, { moving: true }),
    });
    const backup = useQuery({
        queryKey: backupKey,
        queryFn: () => soon(askBackup()),
        enabled: mayBackUp,
        staleTime: Infinity,
        gcTime: 0,
        retry: false,
    });
    const family = across
        ? (reachable?.find((place) => place.workspaceId === destination.workspaceId)?.family ??
          null)
        : null;
    const seersKey = (folderId?: string) => ['backup-moves', opening, folderId];
    const seers = useQuery({
        queryKey: seersKey(destination?.id),
        queryFn: () => soon(seersOf(queryClient, userId, destination!, family)),
        enabled: Boolean(backup.data?.said) && destination !== undefined && !toShare && !disabled,
        staleTime: Infinity,
        gcTime: 0,
        retry: false,
    });
    const reading = backup.isLoading || seers.isLoading || (asksOut && behind.isLoading);

    const room = useRoomWait();
    async function submit() {
        if (!destination) return;
        setPending(true);
        setProgress(0);
        setError('');
        // What was said by the press, and who can open the folder at it. Written down once the move is done, for
        // as much of it as was.
        let said: BackupSaid | null = null;
        let open: Seer[] = [];
        let asking = false;
        const record = backupRecord(userId);
        let copied = 0;
        const here = sessionNow();
        try {
            if (pick) {
                if (destination.workspaceId !== pick.workspaceId) return;
                const refused = refuseWrite(destination);
                if (refused) throw new Error(refused);
                await pick.onPick(destination);
            } else if (mode === 'move' && copies) {
                const { copyAcross } = await import('@/lib/drive/move-across');
                await copyAcross(queryClient, nodes, destination, { onProgress: setProgress });
            } else if (mode === 'copy')
                // Out of someone else's drive a copy is encrypted again under this account's keys.
                await (fromShare && destination.workspaceId !== sourceWorkspace
                    ? saveCopy(queryClient, nodes, destination, 'drive', setProgress)
                    : copyInto(
                          queryClient,
                          nodes,
                          destination,
                          (done) => setProgress((copied = done)),
                          undefined,
                          undefined,
                          room.begin(),
                      ));
            else {
                const refused =
                    refuseWrite(destination) ??
                    // Where they come from, as it stands now: not as when the menu offered Move.
                    nodes.map((node) => refuseChange(node.workspaceId)).find(Boolean) ??
                    null;
                if (refused) throw new Error(refused);
                if (mayBackUp && !toShare && backup.data?.said !== null) {
                    /*
                     * Asked again right before it moves: somebody may have been let in since the names were
                     * read. Whoever is let in between this answer and the move is not caught: the server holds
                     * a move against nobody's names, and that short moment is accepted. A move to another place
                     * goes on for as long as its files take, and isn't asked about again. Either way the yes
                     * names only those of this answer, so the phone asks about anybody later.
                     *
                     * The record too, where it gave no answer when this was opened; in the same two seconds.
                     */
                    asking = true;
                    const answer = await soon(
                        (async () => {
                            const told = backup.data ?? (await askBackup());
                            const now = told.said
                                ? await seersOf(queryClient, userId, destination, family)
                                : [];
                            return { told, now };
                        })(),
                    ).catch(() => null);
                    if (!here()) return onOpenChange(false);
                    const added = answer ? newAmong(seers.data ?? [], answer.now) : [];
                    if (answer && added.length) {
                        queryClient.setQueryData(seersKey(destination.id), answer.now);
                        queryClient.setQueryData(backupKey, answer.told);
                        // The folder it is about, wherever the person has gone in the picker meanwhile.
                        setAt({ folderId: destination.id, workspaceId: destination.workspaceId });
                        const isLink = ({ kind }: Seer) => kind === 'link';
                        throw new Error(
                            !seers.data
                                ? 'Check who can see this folder and try again.'
                                : // The names stay as they are then: "anyone with the link" was there already.
                                  added.every(isLink) && seers.data.some(isLink)
                                  ? 'There’s a new link to this folder. Try again to move it anyway.'
                                  : 'Who can see this folder has just changed. Check it and try again.',
                        );
                    }
                    // Never on names that couldn't be confirmed. With none said, the phone asks, as ever.
                    if (!answer && seers.data?.length)
                        throw new Error(
                            `Couldn’t check who can open ${displayName(destination)}. Try again in a moment.`,
                        );
                    asking = false;
                    if (answer) [said, open] = [answer.told.said, answer.now];
                }
                if (across) {
                    const { moveAcross } = await import('@/lib/drive/move-across');
                    await moveAcross(queryClient, going, destination, {
                        onProgress: setProgress,
                        ...(asksOut && {
                            ahead: async (childrenOf) => {
                                asking = true;
                                await askOut(childrenOf);
                                asking = false;
                            },
                        }),
                        // Long after this is closed, maybe: each folder once it is through. The phone goes
                        // on backing up to one that isn't.
                        onMoved: (folders) =>
                            void record.moved(
                                folders.map(({ from, to }) => ({
                                    from: placeOf(from),
                                    to: placeOf(to),
                                })),
                                said,
                                open,
                            ),
                    });
                } else {
                    for (const node of nodes) {
                        // Again before each: a family sync may have changed either end meanwhile.
                        const now = moveRefusal(node, destination);
                        if (now) throw new Error(now);
                        await clientFor(node.workspaceId).move(node, destination);
                    }
                    if (said && open.length) void record.moved([], said, open);
                }
                await invalidateFolders(queryClient, currentParent, destination.id);
            }
            cue('success');
            onOpenChange(false);
        } catch (error) {
            const ended = afterWait(error, here, () => ({ went: copied, of: copiesOf(nodes) }));
            if (ended === '') return onOpenChange(false);
            cue('error');
            const message = ended ?? driveError(error);
            setError(message);
            if ((copies || asking) && room.closed() && here())
                toast.add({
                    type: 'error',
                    title: copies ? 'Couldn’t copy' : 'Couldn’t move',
                    description: message,
                });
            await invalidateFolders(queryClient, currentParent, destination.id);
        } finally {
            setPending(false);
        }
    }

    const verb = pick ? 'Add' : mode === 'copy' ? 'Copy' : 'Move';
    const label = picked.length === 1 ? `“${picked[0]!.name}”` : `${picked.length} items`;
    const placeName = (folder: DriveNode) => displayName(folder);
    const already = mode === 'move' && sameParent && destination?.id === currentParent;
    const trail =
        at !== null && listing.data ? [...listing.data.ancestors, listing.data.folder] : [];

    // What a move to another place loses, said before it starts (docs/families-shared-pool.md
    // 3.8): earlier versions, shares and links on what moves, and a family folder's writers.
    const revoked = (() => {
        if (!across || !sharing.data) return null;
        const sent = new Set(going.map(({ id }) => id));
        const inside = (nodeId: string) =>
            sent.has(nodeId) ||
            // A family folder forgotten here meanwhile lists nothing; the move itself says so.
            (clientHere(sourceWorkspace)?.ancestorsOf(nodeId) ?? []).some((node) =>
                sent.has(node.id),
            );
        const shares = sharing.data.shares.filter((share) => inside(share.node.id)).length;
        const links = sharing.data.links.filter((link) => inside(link.node.id)).length;
        if (shares === 0 && links === 0) return null;
        const parts = [
            ...(shares ? [counted(shares, 'share', 'shares')] : []),
            ...(links ? [counted(links, 'link', 'links')] : []),
        ];
        return `Moving revokes ${parts.join(' and ')}.`;
    })();
    const stayWords = staysWords(
        stays.map(([item]) => item!),
        items.length,
    );

    return (
        <>
            <DialogHeader>
                <DialogTitle>{pick ? pick.title : `${verb} ${label}`}</DialogTitle>
                <DialogDescription render={<nav aria-label="Location" />}>
                    <span className="flex flex-wrap items-center gap-1">
                        {reachable &&
                            (at === null ? (
                                <span
                                    aria-current="location"
                                    className="font-semibold text-foreground"
                                >
                                    Places
                                </span>
                            ) : (
                                <button
                                    type="button"
                                    className="cursor-pointer font-semibold text-primary underline underline-offset-2 hover:text-primary-hover"
                                    onClick={() => go(null)}
                                >
                                    Places
                                </button>
                            ))}
                        {at !== null && trail.length === 0 && '…'}
                        {trail.map((crumb, index) => (
                            <span key={crumb.id} className="flex items-center gap-1">
                                {(index > 0 || reachable) && (
                                    <ChevronRightIcon className="size-3.5" aria-hidden="true" />
                                )}
                                {index === trail.length - 1 ? (
                                    <span
                                        aria-current="location"
                                        className="font-semibold text-foreground"
                                    >
                                        {placeName(crumb)}
                                    </span>
                                ) : (
                                    <button
                                        type="button"
                                        className="cursor-pointer font-semibold text-primary underline underline-offset-2 hover:text-primary-hover"
                                        onClick={() =>
                                            go({
                                                folderId: crumb.id,
                                                workspaceId: crumb.workspaceId,
                                            })
                                        }
                                    >
                                        {placeName(crumb)}
                                    </button>
                                )}
                            </span>
                        ))}
                    </span>
                </DialogDescription>
            </DialogHeader>
            <div className="flex h-[260px] flex-col overflow-y-auto rounded-xl border border-rule">
                {at === null &&
                    reachable?.map((place) => (
                        <button
                            key={place.workspaceId}
                            type="button"
                            onClick={() =>
                                go({ folderId: place.rootId, workspaceId: place.workspaceId })
                            }
                            className="flex h-14 w-full shrink-0 cursor-pointer items-center gap-3 border-b border-rule px-3 text-left last:border-0 hover:bg-hover"
                        >
                            <FileMark kind="folder" name={place.name} />
                            <span className="min-w-0 flex-1 truncate text-[15px] font-semibold">
                                {place.name}
                            </span>
                            <ChevronRightIcon
                                className="size-4 shrink-0 text-muted-foreground"
                                aria-hidden="true"
                            />
                        </button>
                    ))}
                {at !== null && listing.isPending && (
                    <div className="m-auto text-muted-foreground">
                        <Spinner />
                    </div>
                )}
                {at !== null && listing.isError && (
                    <p className="m-auto px-4 text-center text-sm text-destructive">
                        {driveError(listing.error)}
                    </p>
                )}
                {at !== null &&
                    listing.data &&
                    (() => {
                        const folders = sortNodes(listing.data.children).filter(
                            (child) => child.kind === 'folder',
                        );
                        if (!folders.length)
                            return (
                                <p className="m-auto text-sm text-muted-foreground">
                                    No folders in here.
                                </p>
                            );
                        return folders.map((folder) => {
                            const blocked = moving.has(folder.id);
                            return (
                                <button
                                    key={folder.id}
                                    type="button"
                                    disabled={blocked}
                                    title={
                                        blocked
                                            ? `${verb === 'Move' ? 'Moving' : 'Copying'} this one`
                                            : undefined
                                    }
                                    onClick={() =>
                                        go({
                                            folderId: folder.id,
                                            workspaceId: folder.workspaceId,
                                        })
                                    }
                                    className="flex h-14 w-full shrink-0 cursor-pointer items-center gap-3 border-b border-rule px-3 text-left last:border-0 hover:bg-hover disabled:cursor-default disabled:opacity-40 disabled:hover:bg-transparent"
                                >
                                    <FileMark kind="folder" name={folder.name} />
                                    <span className="min-w-0 flex-1 truncate text-[15px] font-semibold">
                                        {folder.name}
                                    </span>
                                    <ChevronRightIcon
                                        className="size-4 shrink-0 text-muted-foreground"
                                        aria-hidden="true"
                                    />
                                </button>
                            );
                        });
                    })()}
            </div>
            {stayWords && (
                <output className="text-[13px] text-foreground wrap-anywhere">{stayWords}</output>
            )}
            {!copies && backup.data?.said && seers.data?.length ? (
                <p className="text-[13px] text-foreground wrap-anywhere">
                    {backsUp(backup.data.said.folders)} {seen(seers.data, firstName)} will see{' '}
                    {backup.data.said.folders.length === 1 ? 'its' : 'their'} photos, and new ones.
                </p>
            ) : null}
            {across && !copies && (
                <div
                    data-move-across
                    className="flex flex-col gap-1.5 text-[13px] text-muted-foreground"
                >
                    <p>
                        Only the current version of each file moves. Earlier versions are deleted.
                    </p>
                    {revoked && <p>{revoked}</p>}
                    {outOfFamily && (
                        <>
                            <p>It’s removed for everyone in the family, and skips their Trash.</p>
                            <p>Files will say you added them.</p>
                        </>
                    )}
                </div>
            )}
            {error && (
                <p role="alert" className="text-[13px] text-destructive wrap-anywhere">
                    {error}
                </p>
            )}
            <DialogFooter>
                <Button
                    variant="outline"
                    onClick={() => (room.making ? room.cancel() : onOpenChange(false))}
                    disabled={pending && !room.making}
                >
                    Cancel
                </Button>
                <Button onClick={() => void submit()} disabled={pending || disabled || reading}>
                    <PendingLabel
                        pending={pending}
                        idle={already && !pick ? 'Already here' : `${copies ? 'Copy' : verb} here`}
                        busy={
                            room.making
                                ? MAKING_ROOM
                                : copies || across
                                  ? progress > 0
                                      ? `${copies ? 'Copying' : 'Moving'}… ${progress}`
                                      : `${copies ? 'Copying' : 'Moving'}…`
                                  : pick
                                    ? 'Adding…'
                                    : 'Moving…'
                        }
                    />
                </Button>
            </DialogFooter>
        </>
    );
}
