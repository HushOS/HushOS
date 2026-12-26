import type { DriveNode } from '@hushos/drive/client';
import { useHotkey } from '@tanstack/react-hotkeys';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { getRouteApi, Navigate, useRouter } from '@tanstack/react-router';
import {
    ChevronDownIcon,
    CircleCheckIcon,
    CircleIcon,
    FileUpIcon,
    ImageIcon,
    ListChecksIcon,
    RotateCcwIcon,
    UsersIcon,
    ZoomInIcon,
    ZoomOutIcon,
} from 'lucide-react';
import { useCallback, useMemo, useRef, useState } from 'react';
import { useDrive } from '@/components/drive/drive-shell';
import { EmptyState } from '@/components/drive/file-list';
import { useListActions } from '@/components/drive/list-actions';
import { NodeSelectionBar, type MenuEntry } from '@/components/drive/node-actions';
import { AccessCell, FamilyAccess, useAccessIndex } from '@/components/drive/sharing/access';
import { inLayer } from '@/components/drive/shortcuts';
import { UploadInputs, type UploadPicker } from '@/components/drive/upload-controls';
import { Preview } from '@/components/drive/viewers/preview';
import type { SmallPictures } from '@/components/drive/viewers/preview-row';
import { PhotoGrid, PhotoSkeleton, Squares, type FamilyMark } from '@/components/photos/photo-grid';
import { PageHeader } from '@/components/shared/page-header';
import { PersonAvatar } from '@/components/shared/person-avatar';
import { Button } from '@/components/ui/button';
import { toast } from '@/components/ui/toast';
import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuItem,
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
import { largerThan, smallerThan } from '@/lib/photos/layout';
import { setPhotoSize, usePhotoSize } from '@/lib/photos/size';
import { familiesSyncAllKey } from '@/lib/families/families-keys';
import { useFamilyIndex } from '@/lib/families/family-index';
import { useFamilyStanding } from '@/lib/families/your-family';
import { usePaletteOpen } from '@/lib/drive/palette';
import type { QueuedFile } from '@/lib/drive/transfers/uploads';
import { leftOutOfPhotos, leftOutWords } from '@/lib/images/photo-value';
import { groupOf, libraryOf, whoseOf, type Source, type Whose } from '@/lib/photos/library';
import { usePhotoSelection, type PhotoSelection } from '@/lib/photos/selecting';
import { pictures, usePhotos } from '@/lib/photos/photos';
import { usePicture } from '@/lib/photos/pictures';
import { reached } from '@/lib/viewers/preview-row';
import type { Photos } from '@/lib/photos/timeline';

/*
 * Photos (docs/photos-design.md 4.1): every photo and video by the month it was taken in, this person's own
 * or their family's. It draws from the index on this device; a photo opens once its own row has.
 */

const page = getRouteApi('/_authenticated/app/_drive/photos');
/* The viewer goes to the next photos either way; it is given no more of them at a time. */
const NEIGHBOURS = 50;

/* Someone who adds a photo here looks for it here. */
async function sayLeftOut(files: QueuedFile[]) {
    const title = leftOutWords(await leftOutOfPhotos(files));
    if (title) toast.add({ title });
}

/* Under an open photo, the timeline's own small pictures. */
const small: SmallPictures = {
    use: (node) => usePicture(pictures, node?.currentVersion?.id ?? ''),
    want: (nodes) => pictures.want(nodes),
};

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

    const catalogues = useCataloguesVersion();
    const { viewable, current, place, ended } = useViewed(photos, preview, catalogues);
    const selection = usePhotoSelection(photos, groupOf(whose) ?? 'yours', catalogues);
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
    const list = useListActions({
        onOpen: show,
        inherited,
        along: photos.whole,
        clear: selection.clear,
    });
    /* Whether the viewer is open: an address may name a photo that isn't here, and an editor outlasts one. */
    const [viewing, setViewing] = useState(false);
    const onMenu = usePhotoKeys(selection, list, !viewing);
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
                {library.shows === 'photos' && <SizeMenu />}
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
                        selection={selection}
                        menu={(photo) => entriesOf(photo, photos, selection, list)}
                        onMenu={onMenu}
                        viewing={viewing}
                        onOpen={(photo) => {
                            const node = photos.settled(photo);
                            if (node) show(node);
                        }}
                    />
                    {photos.early && <Squares after />}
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
                <UploadInputs
                    folder={top.folder}
                    known={top.children}
                    handle={picker}
                    onQueued={(files) => void sayLeftOut(files)}
                />
            )}
            <output className="sr-only">
                {selection.selecting && !selection.dragging && `${selection.nodes.length} selected`}
            </output>
            {selection.selecting && (
                <NodeSelectionBar
                    selection={selection.nodes}
                    allSelected={selection.nodes.length === photos.count}
                    trashing={list.trashing}
                    infoOpen={false}
                    onInfo={() => list.openInfo(selection.nodes[0]!)}
                    onSelectAll={() => selection.setAll(true)}
                    onClear={selection.clear}
                    {...list.barFor(selection.nodes)}
                />
            )}
            {list.dialogs}
            <Preview
                files={viewable}
                current={current}
                place={place}
                onChange={(node) => (ended && !node ? leaveEnded() : show(node, node !== null))}
                onEnded={ended ? leaveEnded : undefined}
                onOpen={setViewing}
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
                small={small}
                onPlace={(at) => {
                    const node = reached(at, place?.at ?? at, photos.count, NEIGHBOURS, (to) =>
                        photos.settled(to),
                    );
                    if (node) show(node, true);
                }}
            />
        </div>
    );
}

/* What a photo's menu offers: for all that is selected where it is one of those, and else for itself. */
function entriesOf(
    photo: number,
    photos: Photos,
    selection: PhotoSelection,
    list: ReturnType<typeof useListActions>,
): MenuEntry[][] | null {
    const node = photos.settled(photo);
    if (!node) return null;
    const selected = selection.chosen.has(node.id);
    const select: MenuEntry[] = [
        {
            label: selected ? 'Deselect' : 'Select',
            icon: selected ? CircleIcon : CircleCheckIcon,
            onSelect: () => selection.toggle(photo),
        },
    ];
    if (selection.selecting && selection.anchored)
        select.push({
            label: 'Select up to here',
            icon: ListChecksIcon,
            onSelect: () => selection.rangeTo(node.id),
        });
    return [select, ...list.entriesFor(node, selected ? selection.nodes : [node])];
}

/* The keys a list of files has, for what is selected here. The arrows and Enter are the grid's own. */
function usePhotoKeys(
    selection: PhotoSelection,
    list: ReturnType<typeof useListActions>,
    /* Nothing is open in the viewer. */
    bare: boolean,
) {
    const [menu, onMenu] = useState(false);
    const paletteOpen = usePaletteOpen();
    const { nodes, clear } = selection;
    const enabled = bare && !list.open && !paletteOpen && !menu;
    // Nothing else acts on a selection while part of it is on its way to the trash.
    const idle = enabled && !list.trashing;
    useHotkey('Mod+A', () => selection.setAll(true), { enabled, ignoreInputs: true });
    useHotkey('Escape', clear, { enabled });
    useHotkey('F2', () => nodes.length === 1 && list.rename(nodes[0]!), { enabled: idle });
    useHotkey('M', () => list.move(nodes), { enabled: idle });
    useHotkey('C', () => list.copy(nodes), { enabled: idle });
    useHotkey('D', () => list.download(nodes), { enabled: idle });
    useHotkey('T', () => list.tag(nodes), { enabled: idle });
    useHotkey('I', () => nodes.length === 1 && list.openInfo(nodes[0]!), { enabled });
    const trash = (event: globalThis.KeyboardEvent) => {
        if (!inLayer(event.target)) void list.trash(nodes);
    };
    useHotkey('Backspace', trash, { enabled: idle });
    useHotkey('Delete', trash, { enabled: idle });
    return onMenu;
}

/* For one hand, a mouse and a screen reader: two fingers do the same (photo-grid.tsx). */
function SizeMenu() {
    const size = usePhotoSize();
    const [larger, smaller] = [largerThan(size), smallerThan(size)];
    return (
        <DropdownMenu>
            <DropdownMenuTrigger
                render={<Button variant="ghost" size="icon" aria-label="Photo size" />}
            >
                <ZoomInIcon />
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-48">
                <DropdownMenuItem disabled={!larger} onClick={() => larger && setPhotoSize(larger)}>
                    <ZoomInIcon />
                    Larger photos
                </DropdownMenuItem>
                <DropdownMenuItem
                    disabled={!smaller}
                    onClick={() => smaller && setPhotoSize(smaller)}
                >
                    <ZoomOutIcon />
                    Smaller photos
                </DropdownMenuItem>
            </DropdownMenuContent>
        </DropdownMenu>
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
function useViewed(photos: Photos, preview: string | undefined, catalogues: number) {
    const [opened, setOpened] = useState<{ id: string; workspaceId: string } | null>(null);
    const viewed = useMemo(() => {
        const at = preview === undefined ? -1 : photos.indexOf(preview);
        if (at < 0) return { viewable: [], current: null, place: null };
        const viewable: DriveNode[] = [];
        const all: number[] = [];
        const last = Math.min(photos.count - 1, at + NEIGHBOURS);
        for (let photo = Math.max(0, at - NEIGHBOURS); photo <= last; photo++) {
            const node = photos.settled(photo);
            if (!node) continue;
            viewable.push(node);
            all.push(photo);
        }
        return {
            viewable,
            current: viewable.find((node) => node.id === preview) ?? null,
            place: { at, of: photos.count, all },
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
