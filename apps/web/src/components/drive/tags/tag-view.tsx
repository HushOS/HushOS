import { cn } from 'cn';
import {
    lastChanged,
    recolourTag,
    removeTag,
    renameTag,
    tagsOf,
    type DriveNode,
    type TagColour,
} from '@hushos/drive/client';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate } from '@tanstack/react-router';
import { PaletteIcon, PencilIcon, RotateCcwIcon, TagIcon, Trash2Icon } from 'lucide-react';
import { useId, useState, useSyncExternalStore } from 'react';
import { EmptyState, LIST_COLUMN, SkeletonRows, useSince } from '@/components/drive/file-list';
import { FileMark } from '@/components/drive/file-mark';
import { Swatch, TagColourPicker } from '@/components/drive/tags/tag-colour';
import { TagDialog } from '@/components/drive/tags/tag-dialog';
import { TagStamp, TagStamps } from '@/components/drive/tags/tag-stamp';
import { UnverifiedMark } from '@/components/drive/sharing/unverified-mark';
import { PendingLabel } from '@/components/shared/motion';
import { PageHeader } from '@/components/shared/page-header';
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
import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Input } from '@/components/ui/input';
import { toast } from '@/components/ui/toast';
import { useDrive } from '@/components/drive/drive-shell';
import {
    clientFor,
    displayName,
    driveClient,
    driveError,
    formatBytes,
    folderStands,
    formatWhen,
    nodeSize,
    onSpacesChanged,
    useCatalogueState,
} from '@/lib/drive/drive';
import { useOpenNode } from '@/lib/drive/open-node';
import { MY_FILES_PLACE, useTagPlaces, type TagPlace } from '@/lib/families/tag-places';
import { errorCopy } from '@/lib/groups/copy';
import { cue } from '@/lib/platform/sounds';
import { removalCount } from '@/lib/drive/tag-counts';
import { invalidateTags, placeTagsQueryOptions, saveTags } from '@/lib/drive/tags';

/*
 * One tag's page: in My files, or (`workspaceId`) in a family folder, whose
 * list is the family's. A family folder is found among those this person can
 * open here, opened as its own page opens it.
 */
export function TagView({ tagId, workspaceId }: { tagId: string; workspaceId: string | null }) {
    const since = useSince(`${workspaceId} ${tagId}`);
    if (workspaceId === null)
        return <PlaceTagView tagId={tagId} place={MY_FILES_PLACE} since={since} />;
    return <FamilyTagView tagId={tagId} workspaceId={workspaceId} since={since} />;
}

function FamilyTagView({
    tagId,
    workspaceId,
    since,
}: {
    tagId: string;
    workspaceId: string;
    since: number;
}) {
    const { userId } = useDrive();
    const { places, checking, error, retry } = useTagPlaces(userId, workspaceId);
    // Let go of here, the page goes at once, with what is open over it: its client goes first, and what
    // the places are read from says so a moment later.
    const stands = () => folderStands(workspaceId);
    const open = useSyncExternalStore(onSpacesChanged, stands, stands);
    const place = open ? places.find((at) => at.workspaceId === workspaceId) : undefined;
    // A folder that did not open, or a lookup that failed: said, with a retry, never "gone".
    const failed = place?.error ?? (place ? null : error);
    if (failed)
        return (
            <EmptyState
                icon={TagIcon}
                title="This folder couldn’t be opened"
                body={errorCopy(failed)}
            >
                <Button variant="outline" onClick={retry}>
                    <RotateCcwIcon />
                    Try again
                </Button>
            </EmptyState>
        );
    if (place?.ready) return <PlaceTagView tagId={tagId} place={place} since={since} />;
    if (place || checking)
        return (
            <div className="@container/list flex flex-1 flex-col">
                <PageHeader title={UNNAMED} />
                <TagWaiting since={since} />
            </div>
        );
    return (
        <EmptyState
            icon={TagIcon}
            title="This family folder isn’t open here"
            body="It may have been deleted, or you’re not in the family any more."
        />
    );
}

/* The column heads, there before the rows are. */
function TagHeads() {
    return (
        <thead>
            <tr className="h-10 border-b border-rule text-xs font-semibold text-muted-foreground">
                <th scope="col" className="pl-5 text-left sm:pl-8">
                    Name
                </th>
                <th scope="col" className={cn(LIST_COLUMN.changedAlone, 'w-40 text-left')}>
                    Changed
                </th>
                <th
                    scope="col"
                    className={cn(LIST_COLUMN.sizeAlone, 'w-28 pr-5 text-right sm:pr-8')}
                >
                    Size
                </th>
            </tr>
        </thead>
    );
}
/* The page's heading before the tag's name is known: said, not shown. */
const UNNAMED = <span className="sr-only">Tag</span>;
function TagWaiting({ since }: { since: number }) {
    return (
        <>
            <table className="w-full table-fixed border-collapse">
                <TagHeads />
            </table>
            <SkeletonRows rows={4} since={since} />
        </>
    );
}

/*
 * Everything carrying one tag, across every folder of its place, from the
 * catalogue on this device; each item opens where it is. The tag itself is
 * edited here where this device may write in its place: its name, its colour,
 * and its removal, which takes it off every item with it.
 */
function PlaceTagView({ tagId, place, since }: { tagId: string; place: TagPlace; since: number }) {
    const workspaceId = place.workspaceId;
    const family = workspaceId !== null;
    const client = family ? clientFor(workspaceId) : driveClient;
    const drive = useDrive();
    const queryClient = useQueryClient();
    const navigate = useNavigate();
    const catalogue = useCatalogueState(client);
    const registry = useQuery(placeTagsQueryOptions(workspaceId));
    const { folderLink: driveFolderLink } = useOpenNode();
    const folderLink = (folderId: string) =>
        family
            ? ({ to: '/app/family/folders/$folderId', params: { folderId } } as const)
            : driveFolderLink(folderId);
    const [renaming, setRenaming] = useState(false);
    const [tagging, setTagging] = useState<DriveNode[] | null>(null);
    const [removing, setRemoving] = useState(false);
    const [busy, setBusy] = useState<string | null>(null);
    const tag = registry.data?.tags.find((entry) => entry.id === tagId) ?? null;
    // Read beside the catalogue state, so the list follows the build and the feed.
    const items: DriveNode[] =
        catalogue.phase === 'ready' || catalogue.phase === 'opening'
            ? client
                  .byTags([tagId])
                  .sort((a, b) =>
                      a.kind === b.kind
                          ? a.name.localeCompare(b.name)
                          : a.kind === 'folder'
                            ? -1
                            : 1,
                  )
            : [];
    // Not built, or holding rows not settled yet (checks still out): what is listed and counted may
    // grow, so an empty list is "not yet" and a count is no final word (DriveClient.settling).
    const building = client.settling();
    // Not on its way either: said with a retry.
    const failed = catalogue.phase === 'failed';

    async function recolour(colour: TagColour) {
        if (!registry.data || !tag) return;
        setBusy('colour');
        try {
            await saveTags(workspaceId, recolourTag(registry.data, tag.id, colour));
            await invalidateTags(queryClient);
            cue('success', { volume: 0.4 });
        } catch (error) {
            cue('error');
            toast.add({
                type: 'error',
                title: 'Couldn’t change the colour',
                description: driveError(error),
            });
        } finally {
            setBusy(null);
        }
    }

    /* The tag and its memberships leave the registry together; no item is touched. */
    async function remove() {
        if (!registry.data || !tag) return;
        setBusy('remove');
        try {
            await saveTags(workspaceId, removeTag(registry.data, tag.id));
            await invalidateTags(queryClient);
            cue('close');
            toast.add({ type: 'success', title: `Tag “${tag.name}” removed` });
            await navigate(family ? { to: '/app/tags' } : { to: '/app/drive' });
        } catch (error) {
            cue('error');
            toast.add({
                type: 'error',
                title: 'Couldn’t remove the tag',
                description: driveError(error),
            });
        } finally {
            setBusy(null);
            setRemoving(false);
        }
    }

    // A list that can't be read says nothing about the tag: never "No such tag".
    if (!tag && registry.isError)
        return (
            <EmptyState
                icon={TagIcon}
                title="Your tags couldn’t be opened"
                body={driveError(registry.error)}
            >
                <Button variant="outline" onClick={() => void registry.refetch()}>
                    <RotateCcwIcon />
                    Try again
                </Button>
            </EmptyState>
        );
    return (
        // Columns by the list's own width, as in a folder without Who can open (LIST_COLUMN).
        <div className="@container/list flex flex-1 flex-col">
            <PageHeader
                title={
                    tag ? (
                        <span className="flex items-center gap-3">
                            <Swatch colour={tag.colour} className="size-3.5 rounded-full" />
                            {tag.name}
                        </span>
                    ) : registry.isPending ? (
                        UNNAMED
                    ) : (
                        'No such tag'
                    )
                }
                description={
                    tag
                        ? [
                              family && `In ${place.label}.`,
                              building && !failed && 'Still loading, so there may be more.',
                          ]
                              .filter(Boolean)
                              .join(' ')
                        : registry.isPending
                          ? undefined
                          : 'This tag is gone.'
                }
            >
                {tag && place.writable && (
                    <>
                        <Button variant="outline" onClick={() => setRenaming(true)}>
                            <PencilIcon />
                            Rename tag
                        </Button>
                        <DropdownMenu>
                            <DropdownMenuTrigger
                                render={<Button variant="outline" disabled={busy !== null} />}
                            >
                                <PaletteIcon />
                                Change colour
                            </DropdownMenuTrigger>
                            <DropdownMenuContent align="end" className="w-auto p-3">
                                <TagColourPicker
                                    value={tag.colour}
                                    onChange={(colour) => void recolour(colour)}
                                    disabled={busy !== null}
                                />
                            </DropdownMenuContent>
                        </DropdownMenu>
                        <Button
                            variant="ghost"
                            disabled={busy !== null}
                            onClick={() => setRemoving(true)}
                        >
                            <Trash2Icon />
                            Remove tag
                        </Button>
                    </>
                )}
            </PageHeader>
            {tag && failed && (
                <EmptyState
                    icon={TagIcon}
                    title="Your files couldn’t be loaded"
                    body={catalogue.error}
                >
                    <Button
                        variant="outline"
                        onClick={() => {
                            const at = workspaceId ?? drive.workspaceId;
                            // How it went is the catalogue's state to say.
                            void client.buildCatalogue(at).catch(() => {});
                        }}
                    >
                        <RotateCcwIcon />
                        Try again
                    </Button>
                </EmptyState>
            )}
            {tag && !failed && items.length === 0 && (
                // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- an output can’t hold a heading
                <div role="status" className="flex flex-1 flex-col">
                    <EmptyState
                        icon={TagIcon}
                        title={building ? 'Nothing yet' : 'Nothing has this tag'}
                        body={building ? 'Still loading. More items may appear.' : undefined}
                    />
                </div>
            )}
            {registry.isPending && <TagWaiting since={since} />}
            {tag && items.length > 0 && (
                <table
                    aria-label={`Items tagged ${tag.name}`}
                    className="w-full table-fixed border-collapse"
                >
                    <TagHeads />
                    <tbody>
                        {items.map((node) => {
                            const size = nodeSize(node);
                            const path = client.ancestorsOf(node.id).map(displayName);
                            const target =
                                node.kind === 'folder'
                                    ? folderLink(node.id)
                                    : node.parentId
                                      ? {
                                            ...folderLink(node.parentId),
                                            search: { preview: node.id },
                                        }
                                      : family
                                        ? { to: '/app/family/folders' as const }
                                        : { to: '/app/drive' as const };
                            const others = registry.data
                                ? tagsOf(registry.data, node.id).filter((id) => id !== tag.id)
                                : [];
                            return (
                                <tr
                                    key={node.id}
                                    data-node-id={node.id}
                                    className="h-14 border-b border-rule hover:bg-hover"
                                >
                                    <td className="min-w-0 pr-5 pl-5 sm:pl-8">
                                        <span className="flex min-w-0 items-center gap-4">
                                            <Link
                                                {...target}
                                                className="flex min-w-0 items-center gap-4 text-[15px] font-medium hover:[&>span>span:first-child]:underline"
                                            >
                                                <FileMark node={node} size="list" />
                                                <span className="flex min-w-0 flex-col">
                                                    <span className="truncate">{node.name}</span>
                                                    <span className="truncate text-[13px] font-normal text-muted-foreground">
                                                        {path.join(' › ')}
                                                    </span>
                                                </span>
                                            </Link>
                                            <UnverifiedMark node={node} />
                                            <TagStamps
                                                tagIds={others}
                                                registry={registry.data}
                                                itemName={node.name}
                                                onEdit={
                                                    place.writable
                                                        ? () => setTagging([node])
                                                        : undefined
                                                }
                                                workspaceId={workspaceId}
                                                max={2}
                                            />
                                        </span>
                                    </td>
                                    <td
                                        className={cn(
                                            LIST_COLUMN.changedAlone,
                                            'text-[13px] text-muted-foreground tabular-nums',
                                        )}
                                    >
                                        {formatWhen(lastChanged(node))}
                                    </td>
                                    <td
                                        className={cn(
                                            LIST_COLUMN.sizeAlone,
                                            'pr-5 text-right text-[13px] text-muted-foreground tabular-nums sm:pr-8',
                                        )}
                                    >
                                        {node.kind === 'folder'
                                            ? '–'
                                            : Number.isNaN(size)
                                              ? 'Missing'
                                              : formatBytes(size!)}
                                    </td>
                                </tr>
                            );
                        })}
                    </tbody>
                </table>
            )}
            <TagDialog
                nodes={tagging ?? []}
                open={tagging !== null}
                onOpenChange={(open) => !open && setTagging(null)}
                workspaceId={workspaceId}
            />
            {tag && (
                <RenameTagDialog
                    tag={tag}
                    open={renaming}
                    onOpenChange={setRenaming}
                    onRename={async (name) => {
                        if (!registry.data) return;
                        await saveTags(workspaceId, renameTag(registry.data, tag.id, name));
                        await invalidateTags(queryClient);
                    }}
                />
            )}
            <AlertDialog
                open={removing}
                onOpenChange={(open) => !open && busy === null && setRemoving(false)}
            >
                <AlertDialogContent>
                    <AlertDialogHeader>
                        <AlertDialogTitle>Remove “{tag?.name}”?</AlertDialogTitle>
                        <AlertDialogDescription>
                            The tag comes off {removalCount(items.length, building)} and leaves{' '}
                            {family ? 'the family’s list' : 'your list'}.
                        </AlertDialogDescription>
                    </AlertDialogHeader>
                    <AlertDialogFooter>
                        <AlertDialogCancel disabled={busy !== null}>Cancel</AlertDialogCancel>
                        <AlertDialogAction
                            variant="destructive"
                            disabled={busy !== null}
                            onClick={() => void remove()}
                        >
                            <PendingLabel
                                pending={busy === 'remove'}
                                idle="Remove tag"
                                busy="Removing"
                            />
                        </AlertDialogAction>
                    </AlertDialogFooter>
                </AlertDialogContent>
            </AlertDialog>
        </div>
    );
}

export function RenameTagDialog({
    tag,
    open,
    onOpenChange,
    onRename,
}: {
    tag: { id: string; name: string; colour: TagColour };
    open: boolean;
    onOpenChange: (open: boolean) => void;
    onRename: (name: string) => Promise<void>;
}) {
    const id = useId();
    const [value, setValue] = useState(tag.name);
    const [pending, setPending] = useState(false);
    const [error, setError] = useState('');
    async function submit() {
        const name = value.trim();
        if (!name || name === tag.name) {
            onOpenChange(false);
            return;
        }
        setPending(true);
        setError('');
        try {
            await onRename(name);
            cue('success');
            onOpenChange(false);
        } catch (error) {
            cue('error');
            setError(driveError(error));
        } finally {
            setPending(false);
        }
    }
    return (
        <Dialog open={open} onOpenChange={onOpenChange}>
            <DialogContent>
                <form
                    className="contents"
                    onSubmit={(event) => {
                        event.preventDefault();
                        void submit();
                    }}
                    noValidate
                >
                    <DialogHeader>
                        <DialogTitle>Rename tag</DialogTitle>
                    </DialogHeader>
                    <div className="flex flex-col gap-2">
                        <label htmlFor={id} className="text-[13px] font-semibold">
                            Name
                        </label>
                        <div className="flex items-center gap-3">
                            <TagStamp name={value.trim() || tag.name} colour={tag.colour} />
                            <Input
                                id={id}
                                value={value}
                                onChange={(event) => setValue(event.target.value)}
                                autoComplete="off"
                                spellCheck={false}
                                aria-invalid={Boolean(error)}
                                maxLength={40}
                            />
                        </div>
                        {error && (
                            <p role="alert" className="text-xs text-destructive">
                                {error}
                            </p>
                        )}
                    </div>
                    <DialogFooter>
                        <Button
                            type="button"
                            variant="outline"
                            onClick={() => onOpenChange(false)}
                            disabled={pending}
                        >
                            Cancel
                        </Button>
                        <Button type="submit" disabled={pending || !value.trim()}>
                            <PendingLabel pending={pending} idle="Rename" busy="Renaming" />
                        </Button>
                    </DialogFooter>
                </form>
            </DialogContent>
        </Dialog>
    );
}
