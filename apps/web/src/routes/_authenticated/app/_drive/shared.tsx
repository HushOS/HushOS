import { createFileRoute, Link, useNavigate } from '@tanstack/react-router';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { DriveNode, ShareMount } from '@hushos/drive/client';
import {
    ContactIcon,
    CopyIcon,
    EllipsisIcon,
    Link2Icon,
    Link2OffIcon,
    RotateCcwIcon,
    Share2Icon,
    TriangleAlertIcon,
    UsersIcon,
    UserXIcon,
} from 'lucide-react';
import { cn } from 'cn';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useContactFlow } from '@/components/drive/sharing/contact-flow';
import { useDrive } from '@/components/drive/drive-shell';
import { EmptyState, RowMenuButton, SkeletonRows } from '@/components/drive/file-list';
import { FileMark } from '@/components/drive/file-mark';
import { useMyAddLinks } from '@/components/drive/sharing/add-link';
import { describeAddLink, tellApart, whichLink } from '@/components/drive/sharing/add-link-words';
import { describeLink } from '@/components/drive/sharing/link-row';
import { Preview } from '@/components/drive/viewers/preview';
import { useListActions } from '@/components/drive/list-actions';
import { NodeMoreMenu, type MenuEntry } from '@/components/drive/node-actions';
import {
    outgoingWords,
    opensStill,
    outgoingItems,
    shortNames,
    type Outgoing,
    type OutgoingAddLink,
    type OutgoingLink,
    type OutgoingShare,
} from '@/components/drive/sharing/outgoing';
import { ShareDialog } from '@/components/drive/sharing/share-dialog';
import { UnverifiedMark } from '@/components/drive/sharing/unverified-mark';
import { Badge } from '@/components/ui/badge';
import { PageHeader } from '@/components/shared/page-header';
import { PersonAvatar } from '@/components/shared/person-avatar';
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
import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuGroup,
    DropdownMenuItem,
    DropdownMenuSeparator,
    DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { toast } from '@/components/ui/toast';
import { accountChangeOf, GUARD_UNREADABLE, useAccountChanges } from '@/lib/trust/contacts';
import {
    clientFor,
    driveClient,
    driveError,
    displayName,
    driveKeys,
    formatBytes,
    formatWhen,
    groupOfSpace,
    myAddLinksQueryOptions,
    mySharingQueryOptions,
    openOutgoing,
    nodeSize,
    sharedQueryOptions,
} from '@/lib/drive/drive';
import { downloadNodes } from '@/lib/drive/transfers/downloads';
import { afterTrustChanged } from '@/lib/trust/integrity';
import { rotateAfterRevoke } from '@/lib/drive/rotation';
import { useClosesWithFolder } from '@/lib/drive/closes-with-folder';
import { useClosesWithShare } from '@/lib/drive/share-ended';
import { cue } from '@/lib/platform/sounds';
import { folderTarget } from '@/lib/drive/everywhere';
import { capabilitiesQueryOptions } from '@/lib/families/families-shell';
import { NOT_UNLISTED } from '@/lib/families/family-share-words';
import { copySecret } from '@/lib/platform/clipboard';
import { segmentOn, segmentTrack } from '@/components/ui/segment';

export const Route = createFileRoute('/_authenticated/app/_drive/shared')({
    validateSearch: (search: Record<string, unknown>): { view?: 'by-me' } =>
        search.view === 'by-me' ? { view: 'by-me' } : {},
    head: () => ({ meta: [{ title: 'Shared · HushOS' }] }),
    component: Shared,
});

/*
 * Sharing in both directions. "With me": what other people gave this person a
 * key to, each a root of its own. "By me": every item this person shares, whom they share it
 * with in a sentence, and in its menu the means to stop each person and link, asked once.
 */
const firstName = (name: string) => name.trim().split(/\s+/)[0] ?? name;

function Shared() {
    const { view } = Route.useSearch();
    const byMe = view === 'by-me';
    const queryClient = useQueryClient();
    // The other tab's list is fetched alongside the open one, so switching shows it at once.
    useEffect(() => {
        if (byMe) void queryClient.prefetchQuery(sharedQueryOptions);
        else void queryClient.prefetchQuery(mySharingQueryOptions);
    }, [queryClient, byMe]);
    const tab = (on: boolean) =>
        cn(
            'flex h-8 items-center rounded-sm px-4 text-sm font-semibold transition-colors outline-none focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-ring',
            on ? segmentOn : 'text-muted-foreground hover:text-foreground',
        );
    return (
        <div className="flex flex-1 flex-col">
            <PageHeader title="Shared">
                <Link to="/app/contacts" className={buttonVariants({ variant: 'outline' })}>
                    <ContactIcon />
                    Contacts
                </Link>
            </PageHeader>
            <div className="px-5 pb-4 sm:px-8">
                <div
                    role="tablist"
                    aria-label="Direction"
                    className={cn('inline-flex rounded-md p-1', segmentTrack)}
                >
                    <Link
                        to="/app/shared"
                        search={{}}
                        role="tab"
                        aria-selected={!byMe}
                        className={tab(!byMe)}
                    >
                        With me
                    </Link>
                    <Link
                        to="/app/shared"
                        search={{ view: 'by-me' }}
                        role="tab"
                        aria-selected={byMe}
                        className={tab(byMe)}
                    >
                        By me
                    </Link>
                </div>
            </div>
            {byMe ? <ByMe /> : <WithMe />}
        </div>
    );
}

function Failed({ error, onRetry }: { error: unknown; onRetry: () => void }) {
    return (
        <EmptyState icon={Share2Icon} title="Couldn’t load what’s shared" body={driveError(error)}>
            <Button variant="outline" onClick={onRetry}>
                <RotateCcwIcon />
                Try again
            </Button>
        </EmptyState>
    );
}

/* A shared item's name: a folder opens as a folder, a file in the viewer. */
function ItemName({
    node,
    onPreview,
    family = groupOfSpace(node.workspaceId) !== null,
}: {
    node: DriveNode;
    onPreview: (node: DriveNode) => void;
    /* In a family's folder. By me passes it: such a folder may not have opened here yet. */
    family?: boolean;
}) {
    const className = 'truncate text-left text-[15px] font-medium hover:underline';
    return node.kind === 'folder' ? (
        <Link
            {...folderTarget(node.id, {
                // Only one's own top folder is My files; a family's is a folder of the family.
                rootId: node.parentId === null ? node.id : null,
                family,
            })}
            className={className}
        >
            {displayName(node)}
        </Link>
    ) : (
        <button
            type="button"
            className={cn('cursor-pointer', className)}
            onClick={() => onPreview(node)}
        >
            {node.name}
        </button>
    );
}

function WithMe() {
    const navigate = useNavigate();
    const shares = useQuery(sharedQueryOptions);
    const [previewing, setPreviewing] = useState<DriveNode | null>(null);
    // Each row's menu is what the table gives a share's top item, by the role it was shared
    // with (lib/drive/folder-capabilities.ts): a viewer's changes nothing, an editor's may be
    // renamed, coloured and have its earlier versions handled, as inside the shared folder.
    const roles = new Map(
        (shares.data ?? []).map((share) => [
            `${share.node.workspaceId}:${share.node.id}`,
            share.role,
        ]),
    );
    const list = useListActions({
        onOpen: (node) =>
            node.kind === 'folder'
                ? void navigate({ to: '/app/drive/f/$folderId', params: { folderId: node.id } })
                : setPreviewing(node),
        received: {
            editor: (node) => roles.get(`${node.workspaceId}:${node.id}`) === 'editor',
        },
    });
    useClosesWithShare(previewing ? [previewing, ...list.about] : list.about, () => {
        setPreviewing(null);
        list.close();
    });
    // A row renamed or coloured from here is read again once its dialog closes: the list is the
    // shares as the server lists them, not a folder the change refreshes.
    const queryClient = useQueryClient();
    const dialogWasOpen = useRef(false);
    useEffect(() => {
        if (dialogWasOpen.current && !list.open)
            void queryClient.invalidateQueries({ queryKey: driveKeys.shared });
        dialogWasOpen.current = list.open;
    }, [list.open, queryClient]);

    if (shares.isPending)
        return (
            <>
                <WithMeHeads />
                <SkeletonRows />
            </>
        );
    // Asked again and not answered: the list stays, with whatever is open from it.
    if (!shares.data) return <Failed error={shares.error} onRetry={() => void shares.refetch()} />;
    if (shares.data.length === 0)
        return (
            <EmptyState
                icon={Share2Icon}
                title="Nothing shared with you yet"
                body="What people share with you shows up here."
            />
        );
    const files = shares.data.flatMap((share) =>
        share.node.kind === 'file' && !share.error ? [share.node] : [],
    );
    return (
        <>
            <WithMeHeads />
            <ul aria-label="Shared with me" className="flex flex-col">
                {shares.data.map((share) => (
                    <WithMeRow
                        key={share.id}
                        share={share}
                        onPreview={setPreviewing}
                        entries={share.error ? [] : list.entriesFor(share.node)}
                    />
                ))}
            </ul>
            <Preview
                files={files}
                current={previewing}
                onChange={setPreviewing}
                onDownload={(node) => downloadNodes([node])}
                onInfo={list.openInfo}
            />
            {list.dialogs}
        </>
    );
}

/* Thumbnail, name, from whom, when, size, menu: the columns drop away as the window narrows. */
// A link button inside a line of text keeps the line's height; on a touch screen its hit area
// reaches past the words instead.
const INLINE_LINK =
    'relative h-auto align-baseline text-[13px] font-semibold pointer-coarse:h-auto pointer-coarse:after:absolute pointer-coarse:after:-inset-3';

const WITH_ME =
    'grid grid-cols-[2.5rem_minmax(0,1fr)_3.5rem] items-center gap-x-4 pr-3 pl-5 sm:grid-cols-[2.5rem_minmax(0,1fr)_8rem_4rem] sm:pr-5 sm:pl-8 md:grid-cols-[2.5rem_minmax(0,1fr)_minmax(0,16rem)_8rem_4rem] lg:grid-cols-[2.5rem_minmax(0,1fr)_minmax(0,16rem)_8rem_6rem_4rem]';

/* The column heads, there before the rows are. */
function WithMeHeads() {
    return (
        <div
            aria-hidden="true"
            className={cn(
                WITH_ME,
                'h-10 border-b border-rule text-xs font-semibold text-muted-foreground',
            )}
        >
            <span className="col-span-2">Name</span>
            <span className="max-md:hidden">From</span>
            <span className="max-sm:hidden">Shared</span>
            <span className="text-right max-lg:hidden">Size</span>
            <span />
        </div>
    );
}

function WithMeRow({
    share,
    onPreview,
    entries,
}: {
    share: ShareMount;
    onPreview: (node: DriveNode) => void;
    /* Its menu (components/drive/list-actions.tsx). */
    entries: MenuEntry[][];
}) {
    const { userId } = useDrive();
    const queryClient = useQueryClient();
    useAccountChanges();
    const openFlow = useContactFlow();
    const [opening, setOpening] = useState(false);
    // A family share says who made it and in which family, whoever sealed it last (a key change
    // seals it again under a manager's keys): docs/family-sharing-design.md 5.
    const from = share.fromFamily
        ? `${firstName(share.fromFamily.sharer)} in ${share.fromFamily.family}`
        : firstName(share.granter.name);
    const role = share.role === 'editor' ? 'can edit' : 'can view';
    // Who shared it and when are known without opening it. Its size is not: the exact size is
    // sealed inside it, and the stored size is padded (to 256 bytes at the least), so a file not
    // opened yet leaves the cell empty rather than show a size it isn't. A folder has none.
    const size =
        share.node.kind === 'folder' ? null : share.error ? undefined : nodeSize(share.node);
    const facts = (
        <>
            <span className="flex min-w-0 items-center gap-2 text-[13px] max-md:hidden">
                <PersonAvatar
                    name={share.fromFamily?.sharer ?? share.granter.name}
                    seed={share.family?.sharedBy?.id ?? share.granter.id}
                    size={24}
                />
                <span className="truncate" title={share.granter.email}>
                    From {from} · {role}
                </span>
            </span>
            <span className="text-[13px] text-muted-foreground tabular-nums max-sm:hidden">
                {formatWhen(share.createdAt)}
            </span>
            <span
                data-size
                className="text-right text-[13px] text-muted-foreground tabular-nums max-lg:hidden"
            >
                {size === null ? '–' : size === undefined ? '' : formatBytes(size)}
            </span>
        </>
    );

    /* The person opening this share: someone removed is added back, a succession followed, then it opens. */
    async function openIt() {
        setOpening(true);
        try {
            await driveClient.openShare(share.id);
            // What they wrote now reads as theirs, and the rest of what they shared opens too.
            afterTrustChanged(queryClient);
            await queryClient.invalidateQueries({ queryKey: driveKeys.shared });
        } catch (cause) {
            // A change found on the way is said on the row itself (the notice), not as an error.
            await queryClient.invalidateQueries({ queryKey: driveKeys.shared });
            if (!accountChangeOf(userId, share.granter.id)) {
                cue('error');
                toast.add({
                    type: 'error',
                    title: 'Couldn’t open this',
                    description: driveError(cause),
                });
            }
        } finally {
            setOpening(false);
        }
    }

    if (share.error) {
        // Waiting on the person, said calmly (6.4): an account that changed, one to open (which
        // adds or follows them), a check that couldn't run, or someone who can't be added yet.
        // Anything else couldn't open.
        const change = accountChangeOf(userId, share.granter.id);
        const unchecked = share.error === GUARD_UNREADABLE;
        const waiting = !change && share.waiting;
        const calm = change !== null || unchecked || share.unverified || waiting;
        return (
            <li
                data-shared={share.node.name}
                data-waiting={
                    change ? 'changed' : unchecked ? 'unchecked' : waiting ? 'open' : undefined
                }
                className={cn(WITH_ME, 'min-h-16 border-b border-rule py-2')}
            >
                {waiting ? (
                    <span className="flex size-10 items-center justify-center">
                        <FileMark node={share.node} size="list" />
                    </span>
                ) : (
                    <span
                        className={cn(
                            'flex size-10 shrink-0 items-center justify-center rounded-full',
                            calm
                                ? 'bg-muted text-muted-foreground'
                                : 'bg-destructive-soft text-destructive',
                        )}
                    >
                        <TriangleAlertIcon className="size-[18px]" aria-hidden="true" />
                    </span>
                )}
                <span className="flex min-w-0 flex-col">
                    <span className="truncate text-[15px] font-medium">
                        {share.node.kind === 'folder' ? 'Shared folder' : 'Shared file'}
                    </span>
                    {change ? (
                        <span className="text-[13px] text-muted-foreground">
                            {from}’s account changed. Review to open this.{' '}
                            <Button
                                variant="link"
                                className={INLINE_LINK}
                                onClick={() => openFlow({ kind: 'changed', change })}
                            >
                                Review
                            </Button>
                        </span>
                    ) : waiting ? (
                        <span className="text-[13px] text-muted-foreground">
                            {share.error}{' '}
                            <Button
                                variant="link"
                                className={INLINE_LINK}
                                disabled={opening}
                                onClick={() => void openIt()}
                            >
                                Open
                            </Button>
                        </span>
                    ) : unchecked ? (
                        <span className="text-[13px] text-muted-foreground">
                            {GUARD_UNREADABLE}{' '}
                            <Button
                                variant="link"
                                className={INLINE_LINK}
                                onClick={() =>
                                    void queryClient.invalidateQueries({
                                        queryKey: driveKeys.shared,
                                    })
                                }
                            >
                                Try again
                            </Button>
                        </span>
                    ) : share.unverified ? (
                        <span className="text-[13px] text-muted-foreground">
                            {share.error}{' '}
                            <Link
                                to="/app/contacts"
                                className="font-semibold underline underline-offset-2"
                            >
                                Go to Contacts
                            </Link>
                        </span>
                    ) : (
                        <span role="alert" className="text-[13px] text-destructive">
                            Couldn’t open this. {share.error}{' '}
                            <Link
                                to="/app/contacts"
                                className="font-semibold underline underline-offset-2"
                            >
                                Go to Contacts
                            </Link>
                        </span>
                    )}
                </span>
                {facts}
                <span />
            </li>
        );
    }
    return (
        <li
            data-shared={share.node.name}
            className={cn(WITH_ME, 'h-14 border-b border-rule hover:bg-hover')}
        >
            <span className="flex size-10 items-center justify-center">
                <FileMark node={share.node} size="list" />
            </span>
            <span className="flex min-w-0 flex-col">
                <span className="flex min-w-0 items-center gap-3">
                    <ItemName node={share.node} onPreview={onPreview} />
                    {/* A family share is judged by its maker's record; anything else by its writers'. */}
                    {share.fromFamily ? (
                        !share.fromFamily.verified && (
                            <Badge variant="warning" data-family-unverified>
                                Unverified
                            </Badge>
                        )
                    ) : (
                        <UnverifiedMark node={share.node} />
                    )}
                </span>
                <span className="truncate text-[13px] text-muted-foreground md:hidden">
                    From {from} · {role}
                </span>
            </span>
            {facts}
            <span className="flex justify-end">
                <NodeMoreMenu name={share.node.name} entries={entries} />
            </span>
        </li>
    );
}

type Stop =
    | { kind: 'share'; share: OutgoingShare }
    | { kind: 'link'; link: OutgoingLink }
    | { kind: 'add-link'; link: OutgoingAddLink };

function ByMe() {
    const queryClient = useQueryClient();
    const { workspaceId } = useDrive();
    // Fetched again each time the page opens: an item trashed a moment ago leaves the list,
    // without waiting for the feed's next poll.
    const mine = useQuery({ ...mySharingQueryOptions, refetchOnMount: 'always' });
    const capabilities = useQuery(capabilitiesQueryOptions);
    const offered = capabilities.data?.addLinks === true;
    const adding = useMyAddLinks(offered);
    const [previewing, setPreviewing] = useState<DriveNode | null>(null);
    const [sharing, setSharing] = useState<DriveNode | null>(null);
    const [asked, setStopping] = useState<Stop | null>(null);
    // Switched off meanwhile, a question about a link to add files goes with it.
    const stopping = asked?.kind === 'add-link' && !offered ? null : asked;
    const [busy, setBusy] = useState<string | null>(null);
    useClosesWithFolder(
        [
            previewing,
            sharing,
            stopping?.kind === 'share' ? stopping.share.node : stopping?.link.node,
        ].filter((node) => node != null),
        () => {
            setPreviewing(null);
            setSharing(null);
            setStopping(null);
        },
    );

    /* Its sheet, for the item as its own folder's client opens it: a family's folder may have opened since the list was read. */
    async function openSharing(node: DriveNode) {
        setSharing(node.openError ? await openOutgoing(node) : node);
    }
    /* What it brought stays: to undo that too is offered in the folder's sheet, also after this. */
    async function stopAdding(link: OutgoingAddLink) {
        const { node, id } = link;
        setBusy(id);
        try {
            const client = clientFor(node.workspaceId);
            await client.awaitFeed(node.workspaceId);
            await client.stopAddLink(node.workspaceId, link);
            cue('close');
            toast.add({ type: 'success', title: 'Link turned off' });
        } catch (cause) {
            cue('error');
            toast.add({
                type: 'error',
                title: 'Couldn’t turn the link off',
                description: driveError(cause),
            });
        } finally {
            await queryClient.invalidateQueries({ queryKey: myAddLinksQueryOptions.queryKey });
            void queryClient.invalidateQueries({ queryKey: [...driveKeys.all, 'links', node.id] });
            setBusy(null);
        }
    }
    async function stop(target: Stop) {
        if (target.kind === 'add-link') return stopAdding(target.link);
        const node = target.kind === 'share' ? target.share.node : target.link.node;
        setBusy(target.kind === 'share' ? target.share.id : target.link.id);
        try {
            // Through the item's own folder's client: a family folder's keeps its list of shares.
            const client = clientFor(node.workspaceId);
            await client.awaitFeed(node.workspaceId);
            const ended =
                target.kind === 'share'
                    ? await client.revokeShare(node, target.share)
                    : await client.revokeLink(node, target.link);
            await queryClient.invalidateQueries({ queryKey: driveKeys.mine });
            cue('close');
            toast.add(
                target.kind === 'share'
                    ? {
                          type: ended.listed ? 'success' : 'warning',
                          title: `${target.share.grantee.name} can’t open “${displayName(node)}” any more`,
                          ...(ended.listed ? {} : { description: NOT_UNLISTED }),
                      }
                    : {
                          type: ended.listed ? 'success' : 'warning',
                          title: 'Link turned off',
                          description: ended.listed
                              ? `“${displayName(node)}” no longer opens from it.`
                              : NOT_UNLISTED,
                      },
            );
            // New keys either way; in a family folder through its own client, which carries the
            // family's other shares (family sharing, 4).
            if (!groupOfSpace(node.workspaceId)) void rotateAfterRevoke(queryClient, node);
            else void client.rekeyItem(node.workspaceId, node.id).catch(() => {});
        } catch (cause) {
            cue('error');
            toast.add({
                type: 'error',
                title:
                    target.kind === 'share'
                        ? 'Couldn’t stop sharing'
                        : 'Couldn’t turn the link off',
                description: driveError(cause),
            });
        } finally {
            setBusy(null);
        }
    }
    async function copy(link: OutgoingLink | OutgoingAddLink) {
        try {
            const { node } = link;
            const client = clientFor(node.workspaceId);
            const { origin } = window.location;
            const url = await ('maker' in link
                ? client.addLinkUrl(node.workspaceId, link, origin)
                : client.linkUrl(node, link, origin));
            if (!url) throw new Error('This older link can’t be shown again. Make a new one.');
            await copySecret(url);
            cue('success', { volume: 0.4 });
            toast.add({ type: 'success', title: 'Link copied' });
        } catch (cause) {
            cue('error');
            toast.add({
                type: 'error',
                title: 'Couldn’t copy the link',
                description: driveError(cause),
            });
        }
    }

    if (mine.isPending || capabilities.isPending || adding.isLoading)
        return (
            <>
                <ByMeHeads />
                <SkeletonRows />
            </>
        );
    // Without either list, or whether there is a second, the page would leave somebody out.
    const failed =
        [mine, adding].find((list) => list.isError) ??
        (capabilities.data ? undefined : capabilities);
    if (failed || !mine.data)
        return <Failed error={failed?.error} onRetry={() => void failed?.refetch()} />;
    const items = outgoingItems({ ...mine.data, adding: adding.data });
    if (items.length === 0)
        return (
            <EmptyState
                icon={Share2Icon}
                title="You haven’t shared anything yet"
                body="Choose Share on a file or folder."
            />
        );
    const files = items.flatMap(({ node }) => (node.kind === 'file' ? [node] : []));
    return (
        <>
            <ByMeHeads />
            <ul aria-label="Shared by me" className="flex flex-col pb-8">
                {items.map((item) => (
                    <OutgoingRow
                        key={item.node.id}
                        item={item}
                        busy={busy !== null}
                        onPreview={setPreviewing}
                        onOpenSharing={() => void openSharing(item.node)}
                        onCopy={(link) => void copy(link)}
                        onStop={setStopping}
                    />
                ))}
            </ul>
            <Preview
                files={files}
                current={previewing}
                onChange={setPreviewing}
                onDownload={(node) => downloadNodes([node])}
                // What this person shared is theirs to change.
                editable={(node) => node.workspaceId === workspaceId}
            />
            <ShareDialog
                node={sharing}
                open={sharing !== null}
                onOpenChange={(open) => {
                    if (open) return;
                    setSharing(null);
                    void queryClient.invalidateQueries({ queryKey: driveKeys.mine });
                }}
            />
            <AlertDialog
                open={stopping !== null}
                onOpenChange={(open) => !open && setStopping(null)}
            >
                <AlertDialogContent>
                    <AlertDialogHeader>
                        <AlertDialogTitle>
                            {stopping && stopping.kind !== 'share'
                                ? 'Turn off this link?'
                                : stopping
                                  ? `Stop sharing “${displayName(stopping.share.node)}”?`
                                  : ''}
                        </AlertDialogTitle>
                        <AlertDialogDescription>
                            {stopping?.kind === 'link'
                                ? `“${displayName(stopping.link.node)}” stops opening for everyone who has this link.`
                                : stopping?.kind === 'add-link'
                                  ? `Nobody can add files to “${displayName(stopping.link.node)}” with ${whichLink(stopping.link.title, apartOf(stopping.link, adding.data ?? []))} any more. What it brought stays.`
                                  : stopping
                                    ? `${stopping.share.grantee.name} can’t open “${displayName(stopping.share.node)}” any more. Copies they saved stay with them.`
                                    : ''}
                        </AlertDialogDescription>
                    </AlertDialogHeader>
                    <AlertDialogFooter>
                        <AlertDialogCancel>Cancel</AlertDialogCancel>
                        <Button
                            variant="destructive"
                            onClick={() => {
                                const target = stopping;
                                setStopping(null);
                                if (target) void stop(target);
                            }}
                        >
                            {stopping?.kind === 'share' ? 'Stop sharing' : 'Turn off link'}
                        </Button>
                    </AlertDialogFooter>
                </AlertDialogContent>
            </AlertDialog>
        </>
    );
}

/* Mark, name, whom it is shared with, since when, menu: under the name on a narrow screen. */
const BY_ME =
    'grid grid-cols-[2.5rem_minmax(0,1fr)_3.5rem] items-center gap-x-4 pr-3 pl-5 sm:grid-cols-[2.5rem_minmax(0,1fr)_8rem_4rem] sm:pr-5 sm:pl-8 md:grid-cols-[2.5rem_minmax(0,1fr)_minmax(0,1fr)_8rem_4rem]';
function ByMeHeads() {
    return (
        <div
            aria-hidden="true"
            className={cn(
                BY_ME,
                'h-10 border-b border-rule text-xs font-semibold text-muted-foreground',
            )}
        >
            <span className="col-span-2">Name</span>
            <span className="max-md:hidden">Shared with</span>
            <span className="max-sm:hidden">Since</span>
            <span />
        </div>
    );
}
/* A menu names this many people and this many links; Who can open has the rest. */
const NAMED = 5;

function OutgoingRow({
    item,
    busy,
    onPreview,
    onOpenSharing,
    onCopy,
    onStop,
}: {
    item: Outgoing;
    /* Something is being stopped: one at a time. */
    busy: boolean;
    onPreview: (node: DriveNode) => void;
    onOpenSharing: () => void;
    onCopy: (link: OutgoingLink | OutgoingAddLink) => void;
    onStop: (stop: Stop) => void;
}) {
    const { node, shares, links, adding } = item;
    const { workspaceId } = useDrive();
    const nameOf = shortNames(shares);
    const live = links.filter((link) => opensStill(link));
    // The menu's: those that open first, then ended ones, which can only be turned off.
    const listed = [...live, ...links.filter((link) => !live.includes(link))].slice(0, NAMED);
    const addListed = adding.slice(0, NAMED);
    // Nothing but links past their end: nobody has it from here, and the menu still turns them off.
    const ended = links.length === 1 ? 'Its link has ended' : 'Its links have ended';
    const { shared: words, links: byLink } = outgoingWords(item);
    const { shared: all } = outgoingWords(item, { most: Infinity });
    const capital = (text: string) => text.replace(/^a/, 'A');
    const whole = [all && `Shared with ${all}`, byLink].filter(Boolean).join('. ');
    const several = shares.length + links.length + adding.length > 1;
    // Told apart by when they were made, as in the Share window.
    const about = (link: OutgoingLink) =>
        links.length > 1
            ? `Made ${formatWhen(link.createdAt, { lower: true })} · ${describeLink(link)}`
            : describeLink(link);
    const aboutAdding = (link: OutgoingAddLink) =>
        describeAddLink(link, true, apartOf(link, adding));
    const more = [
        [shares.length - NAMED, 'person', 'people'] as const,
        [links.length - listed.length + adding.length - addListed.length, 'link', 'links'] as const,
    ]
        .filter(([count]) => count > 0)
        .map(([count, one, many]) => `${count} more ${count === 1 ? one : many}`)
        .join(' and ');
    return (
        <li
            data-outgoing={displayName(node)}
            data-by-me={
                shares.length ? shares.map((share) => share.grantee.email).join(' ') : undefined
            }
            data-links={links.length}
            data-add-links={adding.length || undefined}
            className={cn(BY_ME, 'min-h-14 border-b border-rule py-2 hover:bg-hover')}
        >
            <span className="flex size-10 items-center justify-center">
                <FileMark node={node} size="list" />
            </span>
            <span className="flex min-w-0 flex-col">
                <ItemName
                    node={node}
                    onPreview={onPreview}
                    family={node.workspaceId !== workspaceId}
                />
                <span className="line-clamp-3 text-[13px] text-muted-foreground md:hidden">
                    {[words && `Shared with ${words}`, byLink].filter(Boolean).join('. ') || ended}
                </span>
            </span>
            <span className="flex min-w-0 items-center gap-2 text-[13px] max-md:hidden">
                {shares.length > 0 && (
                    <span className="flex shrink-0 -space-x-1.5">
                        {shares.slice(0, 3).map((share) => (
                            <PersonAvatar
                                key={share.id}
                                name={share.grantee.name}
                                seed={share.grantee.id}
                                size={24}
                                className="ring-2 ring-background"
                            />
                        ))}
                    </span>
                )}
                {(live.length > 0 || byLink) && (
                    <Link2Icon
                        className="size-3.5 shrink-0 text-primary"
                        strokeWidth={2.4}
                        aria-hidden="true"
                    />
                )}
                <span className="line-clamp-2" title={whole || ended}>
                    {/* The column's header says it for the eye alone. */}
                    {words && <span className="sr-only">Shared with </span>}
                    {/* "Anyone with the link" on its own starts the cell. */}
                    {[words && (shares.length ? words : capital(words)), byLink]
                        .filter(Boolean)
                        .join('. ') || ended}
                </span>
            </span>
            <span className="text-[13px] text-muted-foreground tabular-nums max-sm:hidden">
                {formatWhen(item.since)}
            </span>
            <span className="flex justify-end">
                <DropdownMenu>
                    <DropdownMenuTrigger
                        render={
                            <RowMenuButton
                                aria-label={`More for ${displayName(node)}`}
                                disabled={busy}
                            />
                        }
                    >
                        <EllipsisIcon className="size-5" aria-hidden="true" />
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end" className="w-72">
                        <DropdownMenuGroup>
                            {listed
                                .filter((link) => live.includes(link))
                                .map((link) => (
                                    <Entry
                                        key={link.id}
                                        icon={<CopyIcon aria-hidden="true" />}
                                        label="Copy link"
                                        about={about(link)}
                                        onClick={() => onCopy(link)}
                                    />
                                ))}
                            {addListed
                                .filter((link) => opensStill(link))
                                .map((link) => (
                                    <Entry
                                        key={link.id}
                                        icon={<CopyIcon aria-hidden="true" />}
                                        label={
                                            link.title ? `Copy link “${link.title}”` : 'Copy link'
                                        }
                                        about={aboutAdding(link)}
                                        onClick={() => onCopy(link)}
                                    />
                                ))}
                            <Entry
                                icon={<UsersIcon aria-hidden="true" />}
                                label="Who can open"
                                about={more}
                                onClick={onOpenSharing}
                            />
                        </DropdownMenuGroup>
                        <DropdownMenuSeparator />
                        <DropdownMenuGroup>
                            {shares.slice(0, NAMED).map((share) => (
                                <Entry
                                    key={share.id}
                                    destructive
                                    icon={<UserXIcon aria-hidden="true" />}
                                    label={`Stop sharing with ${nameOf(share)}`}
                                    about={
                                        several
                                            ? `${share.role === 'editor' ? 'Can edit' : 'Can view'} · since ${formatWhen(share.createdAt, { lower: true })}`
                                            : ''
                                    }
                                    onClick={() => onStop({ kind: 'share', share })}
                                />
                            ))}
                            {listed.map((link) => (
                                <Entry
                                    key={link.id}
                                    destructive
                                    icon={<Link2OffIcon aria-hidden="true" />}
                                    label="Turn off link"
                                    about={links.length + adding.length > 1 ? about(link) : ''}
                                    onClick={() => onStop({ kind: 'link', link })}
                                />
                            ))}
                            {addListed.map((link) => (
                                <Entry
                                    key={link.id}
                                    destructive
                                    icon={<Link2OffIcon aria-hidden="true" />}
                                    label={
                                        link.title
                                            ? `Turn off link “${link.title}”`
                                            : 'Turn off link'
                                    }
                                    about={
                                        links.length + adding.length > 1 ? aboutAdding(link) : ''
                                    }
                                    onClick={() => onStop({ kind: 'add-link', link })}
                                />
                            ))}
                        </DropdownMenuGroup>
                    </DropdownMenuContent>
                </DropdownMenu>
            </span>
        </li>
    );
}

/* What tells a link to add files from another of this person's in the folder just like it. */
function apartOf(link: OutgoingAddLink, all: readonly OutgoingAddLink[]) {
    const at = (one: OutgoingAddLink) => ({ link: one, title: one.title });
    return tellApart(at(link), all.filter(({ node }) => node.id === link.node.id).map(at));
}

/* One of the row's menu: the verb, and under it which person or link it is about. */
function Entry({
    icon,
    label,
    about,
    destructive = false,
    onClick,
}: {
    icon: ReactNode;
    label: string;
    about: string;
    destructive?: boolean;
    onClick: () => void;
}) {
    return (
        <DropdownMenuItem
            variant={destructive ? 'destructive' : 'default'}
            onClick={onClick}
            className="items-start [&>svg]:mt-0.5"
        >
            {icon}
            <span className="flex min-w-0 flex-col gap-0.5">
                <span className="truncate">{label}</span>{' '}
                {about && <span className="text-[13px] text-muted-foreground">{about}</span>}
            </span>
        </DropdownMenuItem>
    );
}
