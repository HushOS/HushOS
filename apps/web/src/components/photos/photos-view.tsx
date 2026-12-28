import type { DriveNode } from '@hushos/drive/client';
import { useHotkey } from '@tanstack/react-hotkeys';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { getRouteApi, Link, Navigate, useRouter } from '@tanstack/react-router';
import {
    ChevronDownIcon,
    ChevronLeftIcon,
    CircleCheckIcon,
    CircleIcon,
    EllipsisIcon,
    FileUpIcon,
    ImageIcon,
    ImagePlusIcon,
    ImagesIcon,
    ListChecksIcon,
    PencilIcon,
    PlusIcon,
    RotateCcwIcon,
    Share2Icon,
    Trash2Icon,
    UsersIcon,
    ZoomInIcon,
    ZoomOutIcon,
} from 'lucide-react';
import { useCallback, useMemo, useRef, useState } from 'react';
import { Segmented } from '@/components/account/settings';
import { useIsMobile } from '@/hooks/use-mobile';
import { useDrive } from '@/components/drive/drive-shell';
import { EmptyState } from '@/components/drive/file-list';
import { useListActions } from '@/components/drive/list-actions';
import { NodeSelectionBar, type MenuEntry } from '@/components/drive/node-actions';
import { AccessCell, FamilyAccess, useAccessIndex } from '@/components/drive/sharing/access';
import { inLayer } from '@/components/drive/shortcuts';
import { UploadInputs, type UploadPicker } from '@/components/drive/upload-controls';
import { Preview } from '@/components/drive/viewers/preview';
import type { SmallPictures } from '@/components/drive/viewers/preview-row';
import { AddToAlbumDialog, type ToAdd } from '@/components/photos/add-to-album-dialog';
import { AlbumsGrid, changeCover } from '@/components/photos/albums';
import { CoverDialog } from '@/components/photos/cover-dialog';
import { PhotoGrid, PhotoSkeleton, Squares, type FamilyMark } from '@/components/photos/photo-grid';
import { PageHeader } from '@/components/shared/page-header';
import { PersonAvatar } from '@/components/shared/person-avatar';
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
import { Button, buttonVariants } from '@/components/ui/button';
import { toast } from '@/components/ui/toast';
import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuItem,
    DropdownMenuRadioGroup,
    DropdownMenuRadioItem,
    DropdownMenuSeparator,
    DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { sessionNow } from '@/lib/account/device-session';
import { useClosesWithFolder } from '@/lib/drive/closes-with-folder';
import {
    driveClient,
    familyAccessOf,
    folderQueryOptions,
    groupOfSpace,
    mayShareNow,
    useCataloguesVersion,
} from '@/lib/drive/drive';
import { capabilitiesQueryOptions, familiesQueryOptions } from '@/lib/families/families-shell';
import { albumHomes } from '@/lib/photos/album-homes';
import { albumsOf, besides, besidesWords, photosWord, type Album } from '@/lib/photos/albums';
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
 * or their family's, and a family's albums. It draws from the index on this device; a photo opens once its
 * own row has.
 */

const page = getRouteApi('/_authenticated/app/_drive/photos');
const TABS = [
    { value: 'all', label: 'All' },
    { value: 'albums', label: 'Albums' },
] as const;
/* The viewer goes to the next photos either way; it is given no more of them at a time. */
const NEIGHBOURS = 50;

/* Someone who adds a photo here looks for it here. */
async function sayLeftOut(files: QueuedFile[]) {
    const here = sessionNow();
    const title = leftOutWords(await leftOutOfPhotos(files));
    if (title && here()) toast.add({ title });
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
    const { of, show: showing, album: albumId, preview } = page.useSearch();
    const navigate = page.useNavigate();
    const router = useRouter();
    const queryClient = useQueryClient();
    const known = useFamilyStanding(userId);
    const family = known.family ?? null;
    const whose = whoseOf(of, known);
    const {
        photos: all,
        photosFor,
        backup,
        retry,
    } = usePhotos(userId, workspaceId, groupOf(whose));
    const phone = useIsMobile();
    const catalogues = useCataloguesVersion();
    /* What goes into an album, or null for one made empty; closed, neither. */
    const [adding, setAdding] = useState<{ picked: ToAdd | null; from: string } | null>(null);
    /* The album whose cover is being chosen. */
    const [covering, setCovering] = useState<string | null>(null);
    /* The album that is asked about before it goes, for what else is in it (`besides`). */
    const [deleting, setDeleting] = useState<{
        folder: DriveNode;
        others: DriveNode[] | null;
        open: boolean;
    } | null>(null);
    const theirs = typeof whose === 'object';
    const tab = albumId ? null : showing === 'albums' ? 'albums' : 'all';
    const scope = `${groupOf(whose)} ${tab ?? albumId}`;
    const familys = useMemo(
        // Nobody's, where there is no family: never one's own.
        () => (theirs ? all : photosFor(adding && family ? family.id : '')),
        [theirs, all, photosFor, adding, family],
    );
    // Going through every photo, so only where albums are on the screen.
    const albums = useAlbums(theirs && tab === 'all' && !adding ? null : familys, catalogues);
    const album = albums.find(({ folder }) => folder.id === albumId);
    const albumFamily = album && family ? family.id : '';
    const inAlbum = useMemo(
        () => photosFor(albumFamily, albumId),
        [photosFor, albumFamily, albumId],
    );
    // What is open over the photos goes with them: other photos are shown, or the album was deleted.
    if (adding && (adding.from !== scope || !family || (albumId && !album))) setAdding(null);
    if (covering && covering !== album?.folder.id) setCovering(null);
    if (deleting && deleting.folder.id !== album?.folder.id) setDeleting(null);
    useClosesWithFolder(
        [
            ...(adding?.picked && 'nodes' in adding.picked ? adding.picked.nodes : []),
            ...(album && (adding || covering || deleting) ? [album.folder] : []),
        ],
        () => {
            setAdding(null);
            setCovering(null);
            setDeleting(null);
        },
    );
    const photos = albumId ? inAlbum : all;
    const cover = album && album.cover !== null ? familys.idAt(album.cover) : null;
    const homes = family ? albumHomes(family.id) : [];
    const familyIndex = useFamilyIndex(userId);
    // One that is known to be there is only empty: nothing else is waited for.
    const library = libraryOf(whose, tab === 'albums' ? albums.length : photos.count, {
        list: known.list,
        familyIndex,
        // An album that isn't found yet may be in any of the family's folders.
        spaces: albumId && !album ? all.read : photos.read,
        backup,
    });
    const top = useQuery(folderQueryOptions(rootId)).data;
    const mayChange = album?.settled === true && familyAccessOf(album.folder)?.writable === true;
    // As the family's managers set it; Share itself asks again.
    const mayShare = useQuery({
        queryKey: ['photos', 'may-share', album?.folder.workspaceId],
        queryFn: () => mayShareNow(album!.folder),
        enabled: mayChange,
        staleTime: 60_000,
    }).data;
    const picker = useRef<UploadPicker>(null);
    const pushed = useRef(false);

    const { viewable, current, place, ended } = useViewed(photos, preview, catalogues);
    const selection = usePhotoSelection(photos, scope, catalogues);
    const access = useAccessIndex(true);
    const inherited = (node: DriveNode) =>
        driveClient.ancestorsOf(node.id).some((above) => access.has(above.id));
    function show(node: DriveNode | null, replace = false) {
        if (node) {
            if (!replace) pushed.current = true;
            void navigate({ search: { of, album: albumId, preview: node.id }, replace });
        } else if (pushed.current) {
            pushed.current = false;
            router.history.back();
        } else void navigate({ search: { of, album: albumId }, replace: true });
    }
    const list = useListActions({
        onOpen: show,
        inherited,
        along: photos.whole,
        clear: selection.clear,
        ...(albumId && { trashLabel: 'Remove from album', mayShare }),
    });
    const add = (nodes: DriveNode[]) => setAdding({ picked: { nodes }, from: scope });
    const over = adding !== null || covering !== null || deleting?.open === true;
    /* Whether the viewer is open: an address may name a photo that isn't here, and an editor outlasts one. */
    const [viewing, setViewing] = useState(false);
    const onMenu = usePhotoKeys(selection, list, !viewing && !over && tab !== 'albums');
    const showWhose = (theirs: boolean) =>
        void navigate({ search: theirs ? { of: 'family' } : {} });
    const leaveEnded = useCallback(() => {
        pushed.current = false;
        void navigate({ search: { of, album: albumId }, replace: true });
    }, [navigate, of, albumId]);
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
    function trashAlbum(folder: DriveNode) {
        // Another page may be open by the time what is in it was read.
        if (router.state.location.search.album === folder.id)
            void navigate({ search: { of, show: 'albums' }, replace: true });
        void list.trash([folder]);
    }
    async function deleteAlbum() {
        if (!album) return;
        const here = sessionNow();
        const others = await besides(queryClient, album, inAlbum);
        if (!here()) return;
        if (others && !others.length) trashAlbum(album.folder);
        else setDeleting({ folder: album.folder, others, open: true });
    }
    const tryAgain = () => library.failed.forEach((source) => again[source]());

    const inside = useQuery({
        ...folderQueryOptions(album?.folder.id ?? '', album?.folder.workspaceId),
        enabled: mayChange,
    }).data;
    // What is added from here goes to the album that is open, or among one's own files. What was read of an
    // album stays, also once it may no longer be changed.
    const target = album ? (mayChange ? inside : undefined) : whose === 'yours' ? top : undefined;
    const pick = () => picker.current?.pickFiles();
    const upload = target && (
        <Button onClick={pick}>
            {album ? <PlusIcon /> : <FileUpIcon />}
            {album ? 'Add photos' : 'Upload'}
        </Button>
    );
    const make = homes.length > 0 && (
        <Button onClick={() => setAdding({ picked: null, from: scope })}>
            <PlusIcon />
            New album
        </Button>
    );
    return (
        <div className="relative flex flex-[1_0_auto] flex-col">
            {albumId ? (
                <AlbumHeader
                    album={album}
                    mayChange={mayChange}
                    // An empty one offers it in the middle.
                    onAdd={target && photos.count > 0 ? pick : undefined}
                    onCover={() => album && setCovering(album.folder.id)}
                    onRename={list.rename}
                    onShare={mayChange && list.capsOf([album.folder]).share ? list.share : null}
                    onDelete={() => void deleteAlbum()}
                />
            ) : (
                <PageHeader
                    title="Photos"
                    // The first month's heading brings its own room.
                    className={tab === 'albums' ? 'pb-3 md:pb-4' : 'pb-0 md:pb-1'}
                    titleAction={
                        (family || whose === 'waiting' || whose === 'failed') && (
                            <WhoseMenu family={family} whose={whose} onShow={showWhose} />
                        )
                    }
                >
                    {tab === 'all' && library.shows === 'photos' && <SizeMenu />}
                    {tab === 'all' && library.shows === 'photos' && upload}
                    {tab === 'albums' && library.shows === 'photos' && !phone && make}
                </PageHeader>
            )}
            {theirs && tab && (
                <div className="flex items-center justify-between gap-3 px-5 pb-2 sm:px-8 lg:absolute lg:top-2.25 lg:left-1/2 lg:-translate-x-1/2 lg:p-0">
                    <Segmented
                        label="Show"
                        options={TABS}
                        value={tab}
                        onChange={(next) =>
                            void navigate({
                                search: { of, ...(next === 'albums' && { show: 'albums' }) },
                            })
                        }
                    />
                    {phone && tab === 'albums' && library.shows === 'photos' && make}
                </div>
            )}
            {library.shows === 'photos' && tab === 'albums' ? (
                <>
                    {library.failed.length > 0 && (
                        <div className="relative h-10 shrink-0">
                            <NotAll onRetry={tryAgain} />
                        </div>
                    )}
                    <AlbumsGrid photos={familys} albums={albums} />
                </>
            ) : library.shows === 'photos' ? (
                <div className="relative flex flex-col pb-8 md:px-8">
                    {library.failed.length > 0 && <NotAll onRetry={tryAgain} />}
                    <PhotoGrid
                        // Another's photos begin at their own top.
                        key={albumId ?? groupOf(whose) ?? 'yours'}
                        photos={photos}
                        marks={whose === 'yours'}
                        heading={albumId && photosWord(photos.count)}
                        family={family}
                        selection={selection}
                        menu={(photo) =>
                            entriesOf(photo, photos, selection, list, {
                                add: homes.length > 0 ? add : null,
                                cover:
                                    mayChange && cover !== photos.idAt(photo)
                                        ? () =>
                                              void changeCover(
                                                  queryClient,
                                                  album.folder,
                                                  photos.idAt(photo),
                                              )
                                        : null,
                            })
                        }
                        onMenu={onMenu}
                        viewing={viewing || over}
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
            ) : library.shows === 'loading' ? (
                <div className="md:px-8">
                    <PhotoSkeleton />
                </div>
            ) : albumId && !album ? (
                <EmptyState icon={ImagesIcon} title="This album isn’t here">
                    <Link
                        from="/app/photos"
                        to="/app/photos"
                        search={{ of: 'family', show: 'albums' }}
                        className={buttonVariants({ variant: 'outline' })}
                    >
                        Albums
                    </Link>
                </EmptyState>
            ) : tab === 'albums' ? (
                <EmptyState icon={ImagesIcon} title="No albums yet">
                    {make}
                </EmptyState>
            ) : (
                <EmptyState icon={ImageIcon} title="No photos yet">
                    {upload}
                </EmptyState>
            )}
            {target && (
                <UploadInputs
                    key={target.folder.id}
                    folder={target.folder}
                    known={target.children}
                    handle={picker}
                    // Into an album: who can see them is said first. There every picture shows, dated or not.
                    onQueued={(files) => void sayLeftOut(files)}
                    onPicked={
                        album &&
                        ((files) => {
                            setAdding({ picked: { files, album: target.folder }, from: scope });
                        })
                    }
                />
            )}
            {family && (
                <AddToAlbumDialog
                    open={adding !== null}
                    picked={adding?.picked ?? null}
                    whole={photos.whole}
                    family={family}
                    homes={homes}
                    photos={familys}
                    albums={albums}
                    onOpenChange={(open) => !open && setAdding(null)}
                    onAdded={selection.clear}
                />
            )}
            {album && (
                <CoverDialog
                    photos={photos}
                    cover={cover === null ? null : photos.indexOf(cover)}
                    open={covering !== null}
                    onOpenChange={(open) => !open && setCovering(null)}
                    onPick={(photo) => {
                        setCovering(null);
                        void changeCover(queryClient, album.folder, photo);
                    }}
                />
            )}
            {deleting && (
                <AlertDialog
                    open={deleting.open}
                    onOpenChange={(open) => !open && setDeleting({ ...deleting, open })}
                >
                    <AlertDialogContent>
                        <AlertDialogHeader>
                            <AlertDialogTitle>Delete “{deleting.folder.name}”?</AlertDialogTitle>
                            <AlertDialogDescription>
                                {besidesWords(deleting.others)}
                            </AlertDialogDescription>
                        </AlertDialogHeader>
                        <AlertDialogFooter>
                            <AlertDialogCancel>Cancel</AlertDialogCancel>
                            <AlertDialogAction
                                variant="destructive"
                                onClick={() => trashAlbum(deleting.folder)}
                            >
                                Delete album
                            </AlertDialogAction>
                        </AlertDialogFooter>
                    </AlertDialogContent>
                </AlertDialog>
            )}
            <output className="sr-only">
                {selection.selecting && !selection.dragging && `${selection.nodes.length} selected`}
            </output>
            {selection.selecting && tab !== 'albums' && (
                <NodeSelectionBar
                    selection={selection.nodes}
                    allSelected={selection.nodes.length === photos.count}
                    trashing={list.trashing}
                    infoOpen={false}
                    onInfo={() => list.openInfo(selection.nodes[0]!)}
                    onSelectAll={() => selection.setAll(true)}
                    onClear={selection.clear}
                    {...list.barFor(selection.nodes)}
                    onAddToAlbum={homes.length > 0 ? () => add(selection.nodes) : null}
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
    /* Null where there is no album it could go into, or none whose cover it could be. */
    to: { add: ((nodes: DriveNode[]) => void) | null; cover: (() => void) | null },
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
    const picked = selected ? selection.nodes : [node];
    const album: MenuEntry[] = [];
    const { add, cover } = to;
    if (cover && picked.length === 1)
        album.push({ label: 'Set as cover', icon: ImageIcon, onSelect: cover });
    if (add)
        album.push({ label: 'Add to album', icon: ImagePlusIcon, onSelect: () => add(picked) });
    return [select, album, ...list.entriesFor(node, picked)].filter(({ length }) => length > 0);
}

function useAlbums(photos: Photos | null, catalogues: number) {
    return useMemo(
        () => (photos ? albumsOf(photos) : []),
        // The version stands in for the catalogues' contents.
        // eslint-disable-next-line react-hooks/exhaustive-deps
        [photos, catalogues],
    );
}

/* An album's own title row: the way back to the others, its name, and what can be done with it. */
function AlbumHeader({
    album,
    mayChange,
    onAdd,
    onCover,
    onRename,
    onShare,
    onDelete,
}: {
    album: Album | undefined;
    mayChange: boolean;
    /* Absent until it is known what is in it, and where nothing may be added. */
    onAdd: (() => void) | undefined;
    onCover: () => void;
    onRename: (folder: DriveNode) => void;
    /* Null where the family keeps sharing to others, or to itself. */
    onShare: ((folder: DriveNode) => void) | null;
    onDelete: () => void;
}) {
    const folder = album?.folder;
    const phone = useIsMobile();
    return (
        <PageHeader
            title={folder?.name ?? 'Album'}
            className="pb-0 md:pb-1"
            back={
                <Link
                    from="/app/photos"
                    to="/app/photos"
                    search={{ of: 'family', show: 'albums' }}
                    aria-label="Albums"
                    className={buttonVariants({ variant: 'ghost', size: 'icon' })}
                >
                    <ChevronLeftIcon />
                </Link>
            }
        >
            {onAdd && !phone && (
                <Button variant={onShare ? 'outline' : 'default'} onClick={onAdd}>
                    <PlusIcon />
                    Add photos
                </Button>
            )}
            {folder && onShare && (
                <Button
                    aria-label="Share"
                    variant={phone ? 'ghost' : 'default'}
                    size={phone ? 'icon' : 'default'}
                    onClick={() => onShare(folder)}
                >
                    <Share2Icon />
                    {!phone && 'Share'}
                </Button>
            )}
            {folder && mayChange && (
                <DropdownMenu>
                    <DropdownMenuTrigger
                        render={
                            <Button
                                variant="ghost"
                                size="icon"
                                aria-label={`More for ${folder.name}`}
                            />
                        }
                    >
                        <EllipsisIcon />
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end" className="w-52">
                        {onAdd && phone && (
                            <DropdownMenuItem onClick={onAdd}>
                                <PlusIcon />
                                Add photos
                            </DropdownMenuItem>
                        )}
                        {album.count > 1 && (
                            <DropdownMenuItem onClick={onCover}>
                                <ImageIcon />
                                Change cover
                            </DropdownMenuItem>
                        )}
                        <DropdownMenuItem onClick={() => onRename(folder)}>
                            <PencilIcon />
                            Rename
                        </DropdownMenuItem>
                        <DropdownMenuSeparator />
                        <DropdownMenuItem variant="destructive" onClick={onDelete}>
                            <Trash2Icon />
                            Delete album
                        </DropdownMenuItem>
                    </DropdownMenuContent>
                </DropdownMenu>
            )}
        </PageHeader>
    );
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
