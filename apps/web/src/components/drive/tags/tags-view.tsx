import { removalCount } from '@/lib/drive/tag-counts';
import {
    addTag,
    recolourTag,
    removeTag,
    renameTag,
    type Tag,
    type TagColour,
    type TagRegistry,
} from '@hushos/drive/client';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { PaletteIcon, PencilIcon, PlusIcon, RotateCcwIcon, Trash2Icon } from 'lucide-react';
import { useId, useState } from 'react';
import { RenameTagDialog } from '@/components/drive/tags/tag-view';
import { useDrive } from '@/components/drive/drive-shell';
import { EmptyState, SkeletonRows } from '@/components/drive/file-list';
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
import { Swatch, TagColourButton, TagColourPicker } from '@/components/drive/tags/tag-colour';
import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Input } from '@/components/ui/input';
import { toast } from '@/components/ui/toast';
import { driveError } from '@/lib/drive/drive';
import { useTagPlaces, type TagPlace } from '@/lib/families/tag-places';
import { errorCopy } from '@/lib/groups/copy';
import { cue } from '@/lib/platform/sounds';
import {
    invalidateTags,
    placeTagsQueryOptions,
    saveTags,
    suggestedColour,
    useTagCounts,
    useTagCountsSettling,
} from '@/lib/drive/tags';

/*
 * Every tag list this person can open, one after another: My files', then each family folder's
 * under its place ("<family> › <folder>"). A tag with the same name in two places is two tags.
 */
export function TagsView() {
    const { userId } = useDrive();
    const { places, error, retry } = useTagPlaces(userId);
    const shared = places.length > 1;
    return (
        <div className="flex flex-col">
            <PageHeader
                title="Tags"
                description={
                    shared ? undefined : 'Only you see your tags. People you share with don’t.'
                }
            />
            {places.map((place) => (
                <PlaceTags
                    key={place.workspaceId ?? 'mine'}
                    place={place}
                    titled={shared}
                    retry={retry}
                />
            ))}
            {error && (
                <EmptyState title="Family folders couldn’t be opened" body={errorCopy(error)}>
                    <Button variant="outline" onClick={retry}>
                        <RotateCcwIcon />
                        Try again
                    </Button>
                </EmptyState>
            )}
        </div>
    );
}

/*
 * One place's list: every tag, how many items on this device carry it, and the three things
 * that can happen to a tag (only where this device may write there). Each row opens the tag's
 * page; a new tag is made here without applying it to anything.
 */
function PlaceTags({
    place,
    titled,
    retry,
}: {
    place: TagPlace;
    titled: boolean;
    retry: () => void;
}) {
    const headingId = useId();
    return (
        <section
            aria-labelledby={titled ? headingId : undefined}
            aria-label={titled ? undefined : 'My files'}
            data-tag-place={place.label}
            className={titled ? 'pb-6' : undefined}
        >
            {titled && (
                <h2
                    id={headingId}
                    className="px-5 pb-3 text-lg leading-tight font-bold tracking-[-0.015em] sm:px-8"
                >
                    {place.label}
                </h2>
            )}
            {place.error ? (
                <EmptyState title="This folder couldn’t be opened" body={errorCopy(place.error)}>
                    <Button variant="outline" onClick={retry}>
                        <RotateCcwIcon />
                        Try again
                    </Button>
                </EmptyState>
            ) : place.ready ? (
                <PlaceTagList place={place} />
            ) : (
                <SkeletonRows rows={2} />
            )}
        </section>
    );
}

function PlaceTagList({ place }: { place: TagPlace }) {
    const workspaceId = place.workspaceId;
    const queryClient = useQueryClient();
    const registry = useQuery(placeTagsQueryOptions(workspaceId));
    const counts = useTagCounts(workspaceId);
    const countsSettling = useTagCountsSettling(workspaceId);
    const id = useId();
    const [draft, setDraft] = useState('');
    const [picked, setPicked] = useState<TagColour | null>(null);
    const [busy, setBusy] = useState<string | null>(null);
    const [renaming, setRenaming] = useState<Tag | null>(null);
    const [removing, setRemoving] = useState<Tag | null>(null);
    const [error, setError] = useState('');

    async function save(next: TagRegistry, what: string) {
        try {
            await saveTags(workspaceId, next);
            await invalidateTags(queryClient);
            cue('success', { volume: 0.4 });
        } catch (error) {
            cue('error');
            toast.add({ type: 'error', title: what, description: driveError(error) });
        }
    }
    async function create() {
        const name = draft.trim();
        if (!name || !registry.data) return;
        setBusy('create');
        setError('');
        try {
            const { registry: next } = addTag(
                registry.data,
                name,
                picked ?? suggestedColour(registry.data),
            );
            if (next !== registry.data) await saveTags(workspaceId, next);
            await invalidateTags(queryClient);
            setDraft('');
            setPicked(null);
            cue('success', { volume: 0.4 });
        } catch (error) {
            cue('error');
            setError(driveError(error));
        } finally {
            setBusy(null);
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
    const writable = place.writable;
    const family = workspaceId !== null;
    return (
        <div className="flex flex-col">
            {writable && (
                <form
                    className="flex flex-col gap-2 px-5 pb-5 sm:px-8"
                    onSubmit={(event) => {
                        event.preventDefault();
                        void create();
                    }}
                    noValidate
                >
                    <div className="flex max-w-md items-center gap-2">
                        {registry.data && (
                            <TagColourButton
                                value={picked ?? suggestedColour(registry.data)}
                                onChange={setPicked}
                                disabled={busy !== null}
                            />
                        )}
                        <label htmlFor={id} className="sr-only">
                            New tag
                        </label>
                        <Input
                            id={id}
                            value={draft}
                            onChange={(event) => setDraft(event.target.value)}
                            placeholder="New tag"
                            autoComplete="off"
                            spellCheck={false}
                            maxLength={40}
                            className="h-9 flex-1 pointer-coarse:h-11"
                        />
                        <Button
                            type="submit"
                            variant="outline"
                            disabled={busy !== null || !draft.trim() || !registry.data}
                        >
                            <PlusIcon />
                            {busy === 'create' ? 'Adding…' : 'Add'}
                        </Button>
                    </div>
                    {error && (
                        <p role="alert" className="text-[13px] text-destructive">
                            {error}
                        </p>
                    )}
                </form>
            )}
            {registry.isPending && <SkeletonRows rows={4} />}
            {registry.isError && (
                <EmptyState title="Your tags couldn’t be opened" body={driveError(registry.error)}>
                    <Button variant="outline" onClick={() => void registry.refetch()}>
                        <RotateCcwIcon />
                        Try again
                    </Button>
                </EmptyState>
            )}
            {registry.data && tags.length === 0 && !family && (
                <EmptyState
                    title="No tags yet"
                    body="Make one above, or select items in a folder and press T."
                />
            )}
            {tags.length > 0 && (
                <table
                    aria-label={family ? `Tags in ${place.label}` : 'Tags'}
                    className="w-full table-fixed border-collapse"
                >
                    <thead>
                        <tr className="h-10 border-b border-rule text-xs font-semibold text-muted-foreground">
                            <th scope="col" className="pl-5 text-left sm:pl-8">
                                Tag
                            </th>
                            <th scope="col" className="hidden w-28 pr-6 text-right sm:table-cell">
                                Items
                            </th>
                            <th scope="col" className="w-36 pr-5 sm:pr-8 xl:w-[26rem]">
                                <span className="sr-only">Actions</span>
                            </th>
                        </tr>
                    </thead>
                    <tbody>
                        {tags.map((tag) => (
                            <tr
                                key={tag.id}
                                data-tag-id={tag.id}
                                className="h-14 border-b border-rule hover:bg-hover"
                            >
                                <td className="min-w-0 pl-5 sm:pl-8">
                                    <Link
                                        to="/app/tags/$tagId"
                                        params={{ tagId: tag.id }}
                                        search={workspaceId !== null ? { in: workspaceId } : {}}
                                        className="inline-flex max-w-full items-center gap-3 text-[15px] font-semibold hover:underline"
                                    >
                                        <Swatch
                                            colour={tag.colour}
                                            className="size-3 rounded-full"
                                        />
                                        <span className="truncate">{tag.name}</span>
                                    </Link>
                                </td>
                                <td className="hidden pr-6 text-right text-[13px] text-muted-foreground tabular-nums sm:table-cell">
                                    {counts.get(tag.id) ?? 0}
                                </td>
                                <td className="py-1.5 pr-5 text-right sm:pr-8">
                                    {writable && (
                                        <div className="flex justify-end gap-1.5">
                                            <Button
                                                variant="ghost"
                                                size="sm"
                                                disabled={busy !== null}
                                                onClick={() => setRenaming(tag)}
                                            >
                                                <PencilIcon />
                                                <span className="max-xl:sr-only">Rename tag</span>
                                            </Button>
                                            <DropdownMenu>
                                                <DropdownMenuTrigger
                                                    render={
                                                        <Button
                                                            variant="ghost"
                                                            size="sm"
                                                            disabled={busy !== null}
                                                            aria-label={`Colour of ${tag.name}`}
                                                        />
                                                    }
                                                >
                                                    <PaletteIcon />
                                                    <span className="max-xl:sr-only">
                                                        Change colour
                                                    </span>
                                                </DropdownMenuTrigger>
                                                <DropdownMenuContent
                                                    align="end"
                                                    className="w-auto p-3"
                                                >
                                                    <TagColourPicker
                                                        value={tag.colour}
                                                        onChange={(colour) =>
                                                            void recolour(tag, colour)
                                                        }
                                                        disabled={busy !== null}
                                                    />
                                                </DropdownMenuContent>
                                            </DropdownMenu>
                                            <Button
                                                variant="ghost"
                                                size="sm"
                                                aria-label={`Remove ${tag.name}`}
                                                disabled={busy !== null}
                                                onClick={() => setRemoving(tag)}
                                            >
                                                <Trash2Icon />
                                                <span className="max-xl:sr-only">Remove tag</span>
                                            </Button>
                                        </div>
                                    )}
                                </td>
                            </tr>
                        ))}
                    </tbody>
                </table>
            )}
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
                            and leaves {family ? 'the family’s list' : 'your list'}.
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
        </div>
    );
}
