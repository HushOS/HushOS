import { recolourTag, removeTag, renameTag, type Tag, type TagColour } from '@hushos/drive/client';
import { useQueries, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import {
    EllipsisIcon,
    PaletteIcon,
    PencilIcon,
    PlusIcon,
    RotateCcwIcon,
    TagIcon,
    Trash2Icon,
} from 'lucide-react';
import { useRef, useState } from 'react';
import { useDrive } from '@/components/drive/drive-shell';
import { EmptyState, RowMenuButton, SkeletonRows } from '@/components/drive/file-list';
import { NewTagDialog } from '@/components/drive/tags/new-tag-dialog';
import { Swatch, TagColourPicker } from '@/components/drive/tags/tag-colour';
import { RenameTagDialog } from '@/components/drive/tags/tag-view';
import { PendingLabel } from '@/components/shared/motion';
import { PageHeader } from '@/components/shared/page-header';
import { Segmented } from '@/components/account/settings';
import { Alert, AlertAction, AlertDescription, AlertTitle } from '@/components/ui/alert';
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
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuGroup,
    DropdownMenuItem,
    DropdownMenuSeparator,
    DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Popover, PopoverContent } from '@/components/ui/popover';
import { toast } from '@/components/ui/toast';
import { driveError } from '@/lib/drive/drive';
import { removalCount } from '@/lib/drive/tag-counts';
import {
    invalidateTags,
    placeTagsQueryOptions,
    saveTags,
    useTagCounts,
    useTagCountsSettling,
} from '@/lib/drive/tags';
import { useTagPlaces, type TagPlace } from '@/lib/families/tag-places';
import { errorCopy } from '@/lib/groups/copy';
import { cue } from '@/lib/platform/sounds';

/* The filter: My files' tags, or the family's (every one of its folders'); all of them without one. */
export type TagFilter = 'mine' | 'family';

/*
 * Every tag this person can open, in one list: My files', then each family folder's, with where
 * each is used ("<family> › <folder>"). Tags stay the place's own, so one with the same name in
 * two places is two tags and two rows. With My files alone there is nothing to tell apart:
 * neither the filter nor the column shows.
 */
export function TagsView({
    filter,
    onFilter,
}: {
    filter?: TagFilter;
    onFilter: (filter: TagFilter | undefined) => void;
}) {
    const { userId } = useDrive();
    const { places, checking, error, retry } = useTagPlaces(userId);
    const [creating, setCreating] = useState(false);
    const several = places.length > 1;
    const family = places.find((place) => place.family !== null)?.family ?? null;
    const shown = places.filter(
        (place) => !several || !filter || (filter === 'mine') === (place.workspaceId === null),
    );
    const ready = shown.filter((place) => place.ready && !place.error);
    const lists = useQueries({ queries: ready.map((at) => placeTagsQueryOptions(at.workspaceId)) });
    const loading =
        lists.some((list) => list.isPending) ||
        shown.some((place) => !place.ready && !place.error) ||
        // The family's folders may still be on their way: not while only My files is asked for.
        (checking && filter !== 'mine');
    const count = lists.reduce((sum, list) => sum + (list.data?.tags.length ?? 0), 0);
    const failed = lists.some((list) => list.isError) || shown.some((place) => place.error);
    return (
        <div className="flex flex-1 flex-col">
            <PageHeader
                title="Tags"
                description={several || checking ? undefined : 'Only you see your tags.'}
            >
                <Button onClick={() => setCreating(true)}>
                    <PlusIcon />
                    New tag
                </Button>
            </PageHeader>
            {several && family && (
                <div className="px-5 pb-4 sm:px-8">
                    <Segmented
                        label="Used in"
                        options={[
                            { value: 'all', label: 'All' },
                            { value: 'mine', label: 'My files' },
                            { value: 'family', label: family },
                        ]}
                        value={filter ?? 'all'}
                        onChange={(next) => onFilter(next === 'all' ? undefined : next)}
                    />
                </div>
            )}
            <div className="flex flex-col gap-2 px-5 pb-4 empty:hidden sm:px-8">
                {error && (
                    <Trouble
                        title="Family folders couldn’t be opened"
                        body={errorCopy(error)}
                        retry={retry}
                    />
                )}
                {shown
                    .filter((place) => place.error)
                    .map((place) => (
                        <Trouble
                            key={place.workspaceId}
                            title={`${place.label} couldn’t be opened`}
                            body={errorCopy(place.error)}
                            retry={retry}
                        />
                    ))}
                {ready.map((place, index) =>
                    lists[index]?.isError ? (
                        <Trouble
                            key={place.workspaceId ?? 'mine'}
                            title={
                                place.workspaceId === null
                                    ? 'Your tags couldn’t be opened'
                                    : `The tags in ${place.label} couldn’t be opened`
                            }
                            body={driveError(lists[index].error)}
                            retry={() => void lists[index]?.refetch()}
                        />
                    ) : null,
                )}
            </div>
            {count > 0 && (
                <table aria-label="Tags" className="w-full table-fixed border-collapse">
                    <thead>
                        <tr className="h-10 border-b border-rule text-xs font-semibold text-muted-foreground">
                            <th scope="col" className="pl-5 text-left sm:pl-8">
                                Tag
                            </th>
                            {several && (
                                <th scope="col" className="hidden text-left sm:table-cell">
                                    Used in
                                </th>
                            )}
                            <th scope="col" className="hidden w-28 pr-6 text-right sm:table-cell">
                                Items
                            </th>
                            <th scope="col" className="w-16 pr-3 sm:w-20 sm:pr-5">
                                <span className="sr-only">Actions</span>
                            </th>
                        </tr>
                    </thead>
                    {ready.map((place) => (
                        <PlaceTags
                            key={place.workspaceId ?? 'mine'}
                            place={place}
                            several={several}
                        />
                    ))}
                </table>
            )}
            {loading && <SkeletonRows rows={count > 0 ? 2 : 4} />}
            {count === 0 && !loading && !failed && (
                <EmptyState
                    icon={TagIcon}
                    title="No tags yet"
                    body={
                        // No T to press where there's only a finger.
                        <>
                            Make one
                            <span className="pointer-coarse:hidden">
                                , or select items in a folder and press T
                            </span>
                            .
                        </>
                    }
                />
            )}
            {creating && (
                <NewTagDialog
                    // What is shown first; anywhere else this person can write is a choice in it.
                    places={places.filter((place) => place.writable && place.ready && !place.error)}
                    initial={
                        filter === 'family'
                            ? shown.find((place) => place.writable && place.ready && !place.error)
                                  ?.workspaceId
                            : null
                    }
                    onClose={() => setCreating(false)}
                />
            )}
        </div>
    );
}

/* One thing that couldn't be read, over the tags that could. */
function Trouble({ title, body, retry }: { title: string; body: string; retry: () => void }) {
    return (
        <Alert variant="warning">
            <AlertTitle>{title}</AlertTitle>
            <AlertDescription>{body}</AlertDescription>
            <AlertAction>
                <Button variant="outline" onClick={retry}>
                    <RotateCcwIcon />
                    Try again
                </Button>
            </AlertAction>
        </Alert>
    );
}

/*
 * One place's rows: each tag, how many items on this device carry it, and a menu of what can
 * happen to it, only where this device may write there. A name opens the tag's page.
 */
function PlaceTags({ place, several }: { place: TagPlace; several: boolean }) {
    const workspaceId = place.workspaceId;
    const queryClient = useQueryClient();
    const registry = useQuery(placeTagsQueryOptions(workspaceId));
    const counts = useTagCounts(workspaceId);
    const countsSettling = useTagCountsSettling(workspaceId);
    const [busy, setBusy] = useState<string | null>(null);
    const [renaming, setRenaming] = useState<Tag | null>(null);
    const [removing, setRemoving] = useState<Tag | null>(null);
    const [colouring, setColouring] = useState<string | null>(null);

    async function save(next: Parameters<typeof saveTags>[1], what: string) {
        try {
            await saveTags(workspaceId, next);
            await invalidateTags(queryClient);
            cue('success', { volume: 0.4 });
        } catch (error) {
            cue('error');
            toast.add({ type: 'error', title: what, description: driveError(error) });
        }
    }
    async function recolour(tag: Tag, colour: TagColour) {
        if (!registry.data) return;
        setBusy(tag.id);
        await save(recolourTag(registry.data, tag.id, colour), 'Couldn’t change the colour');
        setBusy(null);
    }
    async function remove(tag: Tag) {
        if (!registry.data) return;
        setBusy(tag.id);
        await save(removeTag(registry.data, tag.id), 'Couldn’t remove the tag');
        setBusy(null);
        setRemoving(null);
    }

    const tags = [...(registry.data?.tags ?? [])].sort((a, b) => a.name.localeCompare(b.name));
    return (
        <tbody data-tag-place={place.label}>
            {tags.map((tag) => (
                <tr
                    key={tag.id}
                    data-tag-id={tag.id}
                    className="h-14 border-b border-rule hover:bg-hover"
                >
                    <td className="min-w-0 pl-5 sm:pl-8">
                        <span className="flex min-w-0 flex-col">
                            <Link
                                to="/app/tags/$tagId"
                                params={{ tagId: tag.id }}
                                search={workspaceId !== null ? { in: workspaceId } : {}}
                                className="inline-flex max-w-full items-center gap-3 self-start text-[15px] font-semibold hover:underline"
                            >
                                <Swatch colour={tag.colour} className="size-3 rounded-full" />
                                <span className="truncate">{tag.name}</span>
                            </Link>
                            {several && (
                                <span className="truncate pl-6 text-[13px] text-muted-foreground sm:hidden">
                                    {place.label}
                                </span>
                            )}
                        </span>
                    </td>
                    {several && (
                        <td className="hidden truncate pr-4 text-[13px] text-muted-foreground sm:table-cell">
                            {place.label}
                        </td>
                    )}
                    <td className="hidden pr-6 text-right text-[13px] text-muted-foreground tabular-nums sm:table-cell">
                        {counts.get(tag.id) ?? 0}
                    </td>
                    <td className="pr-3 text-right sm:pr-5">
                        {place.writable && (
                            <TagMenu
                                tag={tag}
                                disabled={busy !== null}
                                colouring={colouring === tag.id}
                                onColouring={(on) => setColouring(on ? tag.id : null)}
                                onColour={(colour) => void recolour(tag, colour)}
                                onRename={() => setRenaming(tag)}
                                onRemove={() => setRemoving(tag)}
                            />
                        )}
                    </td>
                </tr>
            ))}
            {renaming && (
                <RenameTagDialog
                    key={renaming.id}
                    tag={renaming}
                    open
                    onOpenChange={(open) => !open && setRenaming(null)}
                    onRename={async (name) => {
                        if (!registry.data) return;
                        await saveTags(workspaceId, renameTag(registry.data, renaming.id, name));
                        await invalidateTags(queryClient);
                    }}
                />
            )}
            <AlertDialog
                open={removing !== null}
                onOpenChange={(open) => !open && busy === null && setRemoving(null)}
            >
                <AlertDialogContent>
                    <AlertDialogHeader>
                        <AlertDialogTitle>Remove “{removing?.name}”?</AlertDialogTitle>
                        <AlertDialogDescription>
                            The tag comes off{' '}
                            {removalCount(
                                removing ? (counts.get(removing.id) ?? 0) : 0,
                                countsSettling,
                            )}{' '}
                            and leaves {workspaceId !== null ? 'the family’s list' : 'your list'}.
                        </AlertDialogDescription>
                    </AlertDialogHeader>
                    <AlertDialogFooter>
                        <AlertDialogCancel disabled={busy !== null}>Cancel</AlertDialogCancel>
                        <AlertDialogAction
                            variant="destructive"
                            disabled={busy !== null}
                            onClick={() => removing && void remove(removing)}
                        >
                            <PendingLabel
                                pending={busy === removing?.id}
                                idle="Remove tag"
                                busy="Removing"
                            />
                        </AlertDialogAction>
                    </AlertDialogFooter>
                </AlertDialogContent>
            </AlertDialog>
        </tbody>
    );
}

/* A tag's verbs. Its colour is a popover over the same button, applied as each is chosen. */
function TagMenu({
    tag,
    disabled,
    colouring,
    onColouring,
    onColour,
    onRename,
    onRemove,
}: {
    tag: Tag;
    disabled: boolean;
    colouring: boolean;
    onColouring: (on: boolean) => void;
    onColour: (colour: TagColour) => void;
    onRename: () => void;
    onRemove: () => void;
}) {
    const button = useRef<HTMLButtonElement>(null);
    return (
        <>
            <DropdownMenu>
                <DropdownMenuTrigger
                    render={
                        <RowMenuButton
                            ref={button}
                            aria-label={`More for ${tag.name}`}
                            // Not while its colour is open: that hands the focus back here.
                            disabled={disabled && !colouring}
                        />
                    }
                >
                    <EllipsisIcon className="size-5" aria-hidden="true" />
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="w-52">
                    <DropdownMenuGroup>
                        <DropdownMenuItem onClick={onRename}>
                            <PencilIcon aria-hidden="true" />
                            Rename tag
                        </DropdownMenuItem>
                        <DropdownMenuItem onClick={() => onColouring(true)}>
                            <PaletteIcon aria-hidden="true" />
                            Change colour
                        </DropdownMenuItem>
                    </DropdownMenuGroup>
                    <DropdownMenuSeparator />
                    <DropdownMenuGroup>
                        <DropdownMenuItem variant="destructive" onClick={onRemove}>
                            <Trash2Icon aria-hidden="true" />
                            Remove tag
                        </DropdownMenuItem>
                    </DropdownMenuGroup>
                </DropdownMenuContent>
            </DropdownMenu>
            <Popover open={colouring} onOpenChange={onColouring}>
                <PopoverContent
                    anchor={button}
                    align="end"
                    finalFocus={button}
                    aria-label={`Colour of ${tag.name}`}
                    className="w-[min(392px,calc(100vw_-_32px))] max-w-none p-4 text-left"
                >
                    <TagColourPicker value={tag.colour} onChange={onColour} disabled={disabled} />
                </PopoverContent>
            </Popover>
        </>
    );
}
