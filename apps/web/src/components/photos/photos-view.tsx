import type { DriveNode } from '@hushos/drive/client';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { getRouteApi, Navigate, useRouter } from '@tanstack/react-router';
import { ChevronDownIcon, FileUpIcon, ImageIcon, RotateCcwIcon, UsersIcon } from 'lucide-react';
import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useDrive } from '@/components/drive/drive-shell';
import { EmptyState } from '@/components/drive/file-list';
import { useListActions } from '@/components/drive/list-actions';
import { AccessCell, FamilyAccess, useAccessIndex } from '@/components/drive/sharing/access';
import { UploadInputs, type UploadPicker } from '@/components/drive/upload-controls';
import { Preview } from '@/components/drive/viewers/preview';
import { PhotoGrid, PhotoSkeleton, type FamilyMark } from '@/components/photos/photo-grid';
import { PageHeader } from '@/components/shared/page-header';
import { PersonAvatar } from '@/components/shared/person-avatar';
import { Button } from '@/components/ui/button';
import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuRadioGroup,
    DropdownMenuRadioItem,
    DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import {
    driveClient,
    folderQueryOptions,
    groupOfSpace,
    useCataloguesVersion,
} from '@/lib/drive/drive';
import { capabilitiesQueryOptions, familiesQueryOptions } from '@/lib/families/families-shell';
import { familiesSyncAllKey } from '@/lib/families/families-keys';
import { useFamilyIndex } from '@/lib/families/family-index';
import { useFamilyStanding } from '@/lib/families/your-family';
import { groupOf, libraryOf, whoseOf, type Source, type Whose } from '@/lib/photos/library';
import { usePhotos } from '@/lib/photos/photos';
import type { Photos } from '@/lib/photos/timeline';

/*
 * Photos (docs/photos-design.md 4.1): every photo and video by the month it was taken in, this person's own
 * or their family's. It draws from the index on this device; a photo opens once its own row has.
 */

const page = getRouteApi('/_authenticated/app/_drive/photos');
/* The viewer goes to the next photos either way; it is given no more of them at a time. */
const NEIGHBOURS = 50;

export function PhotosView() {
    const capabilities = useQuery(capabilitiesQueryOptions);
    // A bookmark, on a server where Photos is off.
    if (capabilities.data && !capabilities.data.photos) return <Navigate to="/app" replace />;
    if (capabilities.data) return <Timeline />;
    if (capabilities.isError) return <NotLoaded onRetry={() => void capabilities.refetch()} />;
    return <PhotoSkeleton />;
}

function Timeline() {
    const { rootId, userId, workspaceId } = useDrive();
    const { of, preview } = page.useSearch();
    const navigate = page.useNavigate();
    const router = useRouter();
    const queryClient = useQueryClient();
    const known = useFamilyStanding(userId);
    const family = known.family ?? null;
    const whose = whoseOf(of, known);
    const { photos, backup, retry } = usePhotos(userId, workspaceId, groupOf(whose));
    const familyIndex = useFamilyIndex(userId);
    const library = libraryOf(whose, photos.count, {
        list: known.list,
        familyIndex,
        spaces: photos.read,
        backup,
    });
    const top = useQuery(folderQueryOptions(rootId)).data;
    const picker = useRef<UploadPicker>(null);
    const pushed = useRef(false);

    const { viewable, current, place, ended } = useViewed(photos, preview);
    const access = useAccessIndex(true);
    const inherited = (node: DriveNode) =>
        driveClient.ancestorsOf(node.id).some((above) => access.has(above.id));
    function show(node: DriveNode | null, replace = false) {
        if (node) {
            if (!replace) pushed.current = true;
            void navigate({ search: { of, preview: node.id }, replace });
        } else if (pushed.current) {
            pushed.current = false;
            router.history.back();
        } else void navigate({ search: { of }, replace: true });
    }
    const list = useListActions({ onOpen: show, inherited });
    // A folder that is no longer here takes Info and the share sheet of its photo along, as it does the viewer.
    const left = list.about.some((node) => !photos.holds(node.workspaceId));
    useLayoutEffect(() => {
        if (left) list.close();
    });
    const showWhose = (theirs: boolean) =>
        void navigate({ search: theirs ? { of: 'family' } : {} });
    const leaveEnded = useCallback(() => {
        pushed.current = false;
        void navigate({ search: { of }, replace: true });
    }, [navigate, of]);
    const again: Record<Source, () => void> = {
        list() {
            void queryClient.refetchQueries({ queryKey: capabilitiesQueryOptions.queryKey });
            void queryClient.refetchQueries({ queryKey: familiesQueryOptions(userId).queryKey });
        },
        familyIndex: () =>
            void queryClient.refetchQueries({ queryKey: familiesSyncAllKey(userId) }),
        spaces: () => retry('spaces'),
        backup: () => retry('backup'),
    };
    const tryAgain = () => library.failed.forEach((source) => again[source]());

    const upload = top && whose === 'yours' && (
        <Button onClick={() => picker.current?.pickFiles()}>
            <FileUpIcon />
            Upload
        </Button>
    );
    return (
        <div className="flex flex-[1_0_auto] flex-col">
            <PageHeader
                title="Photos"
                // The first month's heading brings its own room.
                className="pb-0 md:pb-1"
                titleAction={
                    (family || whose === 'waiting' || whose === 'failed') && (
                        <WhoseMenu family={family} whose={whose} onShow={showWhose} />
                    )
                }
            >
                {library.shows === 'photos' && upload}
            </PageHeader>
            {library.shows === 'photos' ? (
                <div className="relative flex flex-col pb-8 md:px-8">
                    {library.failed.length > 0 && <NotAll onRetry={tryAgain} />}
                    <PhotoGrid
                        // Another's photos begin at their own top.
                        key={groupOf(whose) ?? 'yours'}
                        photos={photos}
                        marks={whose === 'yours'}
                        family={family}
                        onOpen={(photo) => {
                            const node = photos.settled(photo);
                            if (node) show(node);
                        }}
                    />
                </div>
            ) : library.shows === 'failed' ? (
                <NotLoaded onRetry={tryAgain} />
            ) : library.shows === 'no-family' ? (
                <EmptyState icon={UsersIcon} title="You’re not in a family">
                    <Button variant="outline" onClick={() => showWhose(false)}>
                        Your photos
                    </Button>
                </EmptyState>
            ) : library.shows === 'empty' ? (
                <EmptyState icon={ImageIcon} title="No photos yet">
                    {upload}
                </EmptyState>
            ) : (
                <div className="md:px-8">
                    <PhotoSkeleton />
                </div>
            )}
            {top && whose === 'yours' && (
                <UploadInputs folder={top.folder} known={top.children} handle={picker} />
            )}
            {list.dialogs}
            <Preview
                files={viewable}
                current={current}
                place={place}
                onChange={(node) => (ended && !node ? leaveEnded() : show(node, node !== null))}
                onEnded={ended ? leaveEnded : undefined}
                onDownload={(node) => list.download([node])}
                onShare={current && list.capsOf([current]).share ? list.share : undefined}
                onInfo={list.openInfo}
                access={(node) =>
                    node.workspaceId === workspaceId ? (
                        <AccessCell
                            access={access.get(node.id)}
                            inherited={inherited(node)}
                            alone="Only you"
                        />
                    ) : (
                        // Of a folder that is no longer here, nothing is known.
                        groupOfSpace(node.workspaceId) !== null && <FamilyAccess node={node} />
                    )
                }
                editable={(node) => list.capsOf([node]).edit}
            />
        </div>
    );
}

function NotLoaded({ onRetry }: { onRetry: () => void }) {
    return (
        <EmptyState icon={ImageIcon} title="Photos couldn’t be loaded">
            <Button variant="outline" onClick={onRetry}>
                <RotateCcwIcon />
                Try again
            </Button>
        </EmptyState>
    );
}

/* Beside the photos there are: in the first month's line, where it moves none of them. */
function NotAll({ onRetry }: { onRetry: () => void }) {
    return (
        <p className="absolute top-0 right-0 z-10 flex h-12 items-end gap-2 pb-3 text-[13px] leading-tight max-md:right-5 md:right-8">
            <span className="text-muted-foreground max-[22rem]:sr-only">Not all loaded</span>
            <button
                type="button"
                onClick={onRetry}
                className="relative cursor-pointer rounded-sm font-semibold text-primary outline-none after:absolute after:-inset-x-2 after:-top-5 after:-bottom-3 hover:text-primary-hover focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background"
            >
                Try again
            </button>
        </p>
    );
}

/*
 * The photo open in the viewer and those either side of it, each as the server last had it: one
 * deleted, moved to the Trash or in a family folder that closed is in neither. `ended`: the one that was
 * open is in a folder no longer here, so an editor over it closes too (Preview's `onEnded`).
 */
function useViewed(photos: Photos, preview: string | undefined) {
    const catalogues = useCataloguesVersion();
    const [opened, setOpened] = useState<{ id: string; workspaceId: string } | null>(null);
    const viewed = useMemo(() => {
        const at = preview === undefined ? -1 : photos.indexOf(preview);
        if (at < 0) return { viewable: [], current: null, place: null };
        const viewable: DriveNode[] = [];
        const last = Math.min(photos.count - 1, at + NEIGHBOURS);
        for (let photo = Math.max(0, at - NEIGHBOURS); photo <= last; photo++) {
            const node = photos.settled(photo);
            if (node) viewable.push(node);
        }
        return {
            viewable,
            current: viewable.find((node) => node.id === preview) ?? null,
            place: { at, of: photos.count },
        };
        // The version stands in for the catalogues' contents.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [photos, preview, catalogues]);
    const { current } = viewed;
    if (current && current.id !== opened?.id)
        setOpened({ id: current.id, workspaceId: current.workspaceId });
    const ended =
        !current && opened !== null && opened.id === preview && !photos.holds(opened.workspaceId);
    return { ...viewed, ended };
}

/* Whose photos: this person's, or their family's. Not there at all for somebody without one. */
function WhoseMenu({
    family,
    whose,
    onShow,
}: {
    /* Null while it isn't known, and was asked for. */
    family: FamilyMark | null;
    whose: Whose;
    onShow: (family: boolean) => void;
}) {
    const shown = whose !== 'yours';
    const name = family?.name ?? 'Your family';
    return (
        <DropdownMenu>
            <DropdownMenuTrigger
                render={
                    <Button
                        variant="ghost"
                        // A long name gives way to the title, on a phone's top bar too.
                        className="min-w-0 shrink-[99999] text-primary max-md:gap-1 max-md:px-2"
                        aria-label={`Whose photos: ${shown ? name : 'Yours'}`}
                    />
                }
            >
                {shown && family && <PersonAvatar name={name} seed={family.id} size={20} />}
                <span className="truncate">{shown ? name : 'Yours'}</span>
                <ChevronDownIcon aria-hidden="true" />
            </DropdownMenuTrigger>
            <DropdownMenuContent
                align="start"
                sideOffset={6}
                className="w-auto max-w-[min(24rem,calc(100vw-2rem))] min-w-56"
            >
                <DropdownMenuRadioGroup
                    value={shown ? 'family' : 'yours'}
                    aria-label="Whose photos"
                >
                    <DropdownMenuRadioItem closeOnClick value="yours" onClick={() => onShow(false)}>
                        Yours
                    </DropdownMenuRadioItem>
                    <DropdownMenuRadioItem closeOnClick value="family" onClick={() => onShow(true)}>
                        <span className="min-w-0 wrap-anywhere">{name}</span>
                    </DropdownMenuRadioItem>
                </DropdownMenuRadioGroup>
            </DropdownMenuContent>
        </DropdownMenu>
    );
}
