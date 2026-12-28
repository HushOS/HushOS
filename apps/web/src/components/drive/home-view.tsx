import {
    tagsOf,
    type DriveNode,
    type RecentNode,
    type Tag,
    type TagRegistry,
} from '@hushos/drive/client';
import { useQueries, useQuery } from '@tanstack/react-query';
import { useHotkey } from '@tanstack/react-hotkeys';
import { Link, useNavigate, useRouter, useSearch } from '@tanstack/react-router';
import { cn } from 'cn';
import { ArrowLeftIcon, CheckIcon, ClockIcon, FileUpIcon, HouseIcon, TagIcon } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent } from 'react';
import { AccessCell, FamilyAccess, useAccessIndex } from '@/components/drive/sharing/access';
import { AddFirst, AddMenu, DROP_HINT } from '@/components/drive/add-menu';
import { CreateFolderDialog } from '@/components/drive/dialogs/create-folder-dialog';
import { DetailsPanel } from '@/components/drive/details-panel';
import { useDrive } from '@/components/drive/drive-shell';
import {
    EmptyState,
    LIST_COLUMN,
    MarqueeBox,
    ROW_FOCUS,
    ROW_FOCUS_WITHIN,
    RowName,
    SelectableMark,
    SkeletonRows,
    useListSelection,
    useWidthInRem,
} from '@/components/drive/file-list';
import { FileMark } from '@/components/drive/file-mark';
import { ArrivalsLine } from '@/components/drive/arrivals';
import { FromOthers, useFromOthers } from '@/components/drive/from-others';
import { useListActions } from '@/components/drive/list-actions';
import {
    NodeContextMenu,
    NodeMoreMenu,
    NodeSelectionBar,
    SizeText,
    useWideScreen,
} from '@/components/drive/node-actions';
import {
    MOST_TILES,
    RecentTiles,
    SkeletonTiles,
    tileLayout,
} from '@/components/drive/recent-tiles';
import { SectionTitle } from '@/components/drive/section-title';
import { Preview } from '@/components/drive/viewers/preview';
import { inLayer, isTyping } from '@/components/drive/shortcuts';
import { Swatch } from '@/components/drive/tags/tag-colour';
import { TagStamps } from '@/components/drive/tags/tag-stamp';
import {
    UploadInputs,
    useDropZone,
    usePasteUpload,
    type UploadPicker,
} from '@/components/drive/upload-controls';
import { PageHeader } from '@/components/shared/page-header';
import { useIsMobile } from '@/hooks/use-mobile';
import { buttonVariants } from '@/components/ui/button';
import { ContextMenu, ContextMenuTrigger } from '@/components/ui/context-menu';
import { useMarkFirstRows } from '@/components/drive/first-paint';
import {
    clientFor,
    driveClient,
    folderQueryOptions,
    formatWhen,
    groupOfSpace,
    recentEverywhere,
    useCatalogueState,
    useCataloguesVersion,
    wantRecent,
} from '@/lib/drive/drive';
import { isPendingRow, markPendingShown, usePendingRows } from '@/lib/drive/pending-rows';
import { useEntrance } from '@/lib/drive/entrance';
import { useUploadsInto } from '@/lib/drive/transfers/transfers';
import { nodeTarget } from '@/lib/drive/everywhere';
import { usePaletteOpen } from '@/lib/drive/palette';
import { placeTagsQueryOptions, tagsQueryOptions } from '@/lib/drive/tags';
import { restoredSeen } from '@/lib/drive/restored';
import { useFamilyIndex } from '@/lib/families/family-index';

/*
 * Home, where the app opens, and All recent files, one press from it: what changed lately across
 * every folder, My files' and each family folder's, from the catalogues on this device. Home shows
 * the latest few as pictures (recent-tiles.tsx), then what came from other people
 * (from-others.tsx); All recent files is the whole list, narrowed by a tag (search finds things
 * by kind: "photos"). One component, as what a row does is the same on both: they select, open and offer the same
 * menu as in their folder, by each one's own place (components/drive/list-actions.tsx):
 * a family folder's item is renamed, tagged, moved or trashed from here as in its
 * family folder, through that folder's client. A folder opens where it lives; a file
 * of My files opens in the viewer over the page, a family folder's in its folder.
 */

const LIMIT = 50;

function folderLink(rootId: string, folderId: string) {
    return folderId === rootId
        ? ({ to: '/app/drive' } as const)
        : ({ to: '/app/drive/f/$folderId', params: { folderId } } as const);
}

/* The folders above a row, through its own place's client; none for a family folder forgotten here. */
function ancestorsOf(node: DriveNode) {
    try {
        return clientFor(node.workspaceId).ancestorsOf(node.id);
    } catch {
        return [];
    }
}

/* A file of My files by its id, as this device has it, wherever it is; null for anything else. */
function ownFile(id: string): RecentNode | null {
    const parent = driveClient.parentOf(id);
    const file = parent
        ? driveClient.localListing(parent)?.children.find((child) => child.id === id)
        : undefined;
    return file?.kind === 'file' ? { ...file, recentAt: file.updatedAt } : null;
}

/* Whether a row is a family folder's: it opens in that folder, and reads that folder's tag list. */
const inFamily = (node: DriveNode) => groupOfSpace(node.workspaceId) !== null;

type RecentPage = '/app' | '/app/recent';

export function HomeView() {
    return <RecentView page="/app" />;
}
export function RecentFilesView() {
    return <RecentView page="/app/recent" />;
}

/* The time now, again each minute: what "10 min ago" is counted from. */
function useNow() {
    const [now, setNow] = useState(() => Date.now());
    useEffect(() => {
        const timer = window.setInterval(() => setNow(Date.now()), 60_000);
        return () => window.clearInterval(timer);
    }, []);
    return now;
}

function RecentView({ page }: { page: RecentPage }) {
    const home = page === '/app';
    const { rootId, userId } = useDrive();
    const navigate = useNavigate();
    const router = useRouter();
    const catalogue = useCatalogueState();
    // Family folders' catalogues too: their rows merge in as each is built.
    const catalogues = useCataloguesVersion();
    const familyIndex = useFamilyIndex(userId);
    const search = useSearch({ strict: false }) as { preview?: string };
    // Home draws only its tiles; the viewer open over it goes through everything recent.
    const limit = home ? MOST_TILES : LIMIT;
    const asked = search.preview;
    const viewing = asked !== undefined;
    // What the viewer has been on since it opened: each stays in its list until it closes.
    const [visited, setVisited] = useState<readonly string[]>([]);
    if (asked === undefined ? visited.length > 0 : !visited.includes(asked))
        setVisited(asked === undefined ? [] : [...visited, asked]);
    // Recent's rows open first in every catalogue, family folders' as they come.
    useEffect(() => wantRecent(viewing ? LIMIT : limit), [catalogues, limit, viewing]);
    const top = useQuery(folderQueryOptions(rootId));
    // Folders being made in the top folder and files on their way into it, drawn at once and
    // never acted on (lib/drive/pending-rows.ts).
    const uploads = useUploadsInto(top.data?.folder.id);
    const pendingRows = usePendingRows(top.data?.folder, top.data?.children, uploads);
    const registry = useQuery(tagsQueryOptions).data ?? null;
    const tags = registry?.tags ?? [];
    const [tagId, setTagId] = useState<string | null>(null);
    // A tag removed elsewhere stops filtering here.
    const tag = tags.find((entry) => entry.id === tagId) ?? null;
    // Trashed from here, or put back by Undo: the list changes as each lands, ahead of the
    // catalogue, until the one refresh after the batch has the catalogue say so itself.
    const [gone, setGone] = useState<ReadonlySet<string>>(new Set());
    const [back, setBack] = useState<ReadonlyMap<string, DriveNode>>(new Map());

    // The catalogue knows every folder; the top folder's own listing is fresher right after
    // something is added here, and a row put back is ahead of it until the refresh, so both win
    // for the items they hold. A folder stands in for what it holds, after the tag.
    // What was inside a folder trashed from here goes with it, not into the folder's place:
    // its folders as its own place's catalogue knows them (a family folder's too).
    const hidden = useCallback(
        (node: DriveNode) =>
            gone.size > 0 &&
            (gone.has(node.id) || ancestorsOf(node).some((folder) => gone.has(folder.id))),
        [gone],
    );
    const latest = useMemo(() => {
        const keep = (node: DriveNode) =>
            !hidden(node) &&
            (!tag || (registry !== null && tagsOf(registry, node.id).includes(tag.id)));
        const fresher = [...pendingRows, ...back.values(), ...(top.data?.children ?? [])];
        return (count: number) => recentEverywhere(count, keep, fresher);
        // The catalogue states stand in for the catalogues' contents, which they follow.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [catalogue, catalogues, top.data, tag, registry, hidden, back, pendingRows]);
    // Each sorts every catalogue, so neither is worked out again as the viewer goes from file to file.
    const recent = useMemo(() => latest(limit), [latest, limit]);
    const listed = useMemo(() => {
        if (!viewing || limit === LIMIT) return recent;
        // More rows is another list, not a longer one: a folder that comes into it stands in for a
        // file shown here (collapseRecent). The viewer keeps those shown, and goes on to the rest.
        const known = new Set(recent.map((row) => row.id));
        return [...recent, ...latest(LIMIT).filter((row) => !known.has(row.id))];
    }, [recent, latest, limit, viewing]);
    // A file asked for opens even where its folder stands in for it, or it is older.
    const viewable = useMemo(() => {
        const known = new Set(listed.map((row) => row.id));
        const others = visited.flatMap((id) =>
            known.has(id) || gone.has(id) ? [] : (ownFile(id) ?? []),
        );
        return others.length > 0 ? [...listed, ...others] : listed;
    }, [listed, visited, gone]);
    const [pane, setPane] = useState<HTMLElement | null>(null);
    const layout = tileLayout(useWidthInRem(pane));
    const [detailsOpen, setDetailsOpen] = useState(false);
    // Info beside the tiles leaves room for fewer: the ones there as it opened stay, or the one it
    // is about could go.
    const [kept, setKept] = useState(0);
    const shown = Math.max(layout.shown, detailsOpen ? kept : 0);
    // What is on the page, which is all that can be selected.
    const rows = useMemo(() => (home ? recent.slice(0, shown) : recent), [home, recent, shown]);
    useMarkFirstRows(rows.length);
    // Rows drawn from the device's copy are for showing: none is acted on until it is settled
    // (DriveClient.rowSettled: its catalogue's pull at the server's head and taken in, the row
    // not waiting to open again), or is the server's own (the top folder's listing, one put back
    // here). Each on its own: the others, tags and uploads go on working, whatever another
    // catalogue's state. An item may have changed elsewhere since the copy was made.
    const unsettled = useMemo(() => {
        const fresh = new Set([...back.keys(), ...(top.data?.children ?? []).map((c) => c.id)]);
        const settled = (node: DriveNode) => {
            if (isPendingRow(node.id)) return false;
            if (fresh.has(node.id)) return true;
            try {
                return clientFor(node.workspaceId).rowSettled(node.id);
            } catch {
                return false;
            }
        };
        return new Set(viewable.filter((row) => !settled(row)).map((row) => row.id));
        // The catalogue states stand in for the catalogues' contents, which they follow.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [viewable, top.data, back, catalogue, catalogues]);
    // A brand-new account: nothing in the top folder means nothing anywhere.
    const firstRun =
        top.data !== undefined &&
        top.data.children.length === 0 &&
        gone.size === 0 &&
        // Unfiltered: a tag that matches nothing keeps its pills and says so (FilterEmpty).
        tag === null &&
        // A family folder's files show here too: no rows says so only once every folder is in.
        rows.length === 0 &&
        (familyIndex === 'none' || familyIndex === 'whole');
    const building =
        catalogue.phase === 'idle' ||
        catalogue.phase === 'pulling' ||
        catalogue.phase === 'opening' ||
        // The tags are My files', so a tag's rows never wait for the family's.
        (tag === null && familyIndex === 'pending');
    const loading = rows.length === 0 && (building || top.isPending);
    // What arrives while this is on screen enters, and only that (lib/drive/entrance.ts). By all
    // that is recent, not what fits: a wider window shows more, and nothing arrived.
    const isEntering = useEntrance(
        recent,
        pendingRows,
        building || top.isPending,
        `${tag?.id ?? ''}:${limit}`,
    );
    // After the page's own rows, so it never holds them up; a new account can have something
    // from others already.
    const showOthers = home && (firstRun || !loading);
    const others = useFromOthers(showOthers, hidden);
    const recentIds = useMemo(() => new Set<string>(rows.map((row) => row.id)), [rows]);
    // Everything on the page is one selection, in the order it stands. Something in both lists
    // is one item with two rows (`ids`), and shows as selected in both. Only settled rows can be
    // selected, so no key, menu or bar acts on the others.
    const items = useMemo(() => {
        const all = new Map<string, DriveNode>();
        for (const row of rows) if (!unsettled.has(row.id)) all.set(row.id, row);
        for (const node of others.nodes) if (!recentIds.has(node.id)) all.set(node.id, node);
        return [...all.values()];
    }, [rows, unsettled, others.nodes, recentIds]);
    const ids = useMemo(
        () =>
            [...rows, ...others.nodes].flatMap((node) => (unsettled.has(node.id) ? [] : [node.id])),
        [rows, unsettled, others.nodes],
    );
    const dropRef = useRef<HTMLDivElement>(null);
    const mobile = useIsMobile();
    const {
        coarse,
        selected,
        setSelected,
        marquee,
        marqueeRef,
        select,
        toggle,
        clear,
        selectAll,
        moveFocus,
        focusShown,
    } = useListSelection(ids, dropRef);
    const picker = useRef<UploadPicker>(null);
    const [creating, setCreating] = useState(false);
    const wide = useWideScreen();
    const paletteOpen = usePaletteOpen();
    const pushedPreview = useRef(false);

    const selection = items.filter((item) => selected.has(item.id));
    const single = selection.length === 1 ? selection[0]! : null;
    const allSelected = items.length > 0 && selection.length === items.length;
    const previewing = useMemo(
        () =>
            search.preview && !unsettled.has(search.preview)
                ? (viewable.find(
                      (row) => row.id === search.preview && row.kind === 'file' && !inFamily(row),
                  ) ?? null)
                : null,
        [viewable, search.preview, unsettled],
    );
    const access = useAccessIndex(true);
    const inherited = (node: DriveNode) =>
        driveClient.ancestorsOf(node.id).some((ancestor) => access.has(ancestor.id));
    // The top folder's listing is fresher than the cache's right after something is added here. A
    // family folder forgotten while its Rename is open lists nothing; the rename itself is refused.
    const siblings = (node: DriveNode) => {
        if (node.parentId === rootId) return top.data?.children ?? [];
        if (!node.parentId) return [];
        try {
            return clientFor(node.workspaceId).localListing(node.parentId)?.children ?? [];
        } catch {
            return [];
        }
    };

    function showPreview(node: DriveNode | null, replace = false) {
        if (node) {
            if (!replace) pushedPreview.current = true;
            void navigate({ to: page, search: { preview: node.id }, replace });
        } else if (pushedPreview.current) {
            pushedPreview.current = false;
            router.history.back();
        } else void navigate({ to: page, search: {}, replace: true });
    }
    function open(node: DriveNode) {
        restoredSeen(node.id);
        if (others.isShare(node) && node.kind === 'file') others.setPreviewing(node);
        else if (inFamily(node)) {
            const target = nodeTarget(node, { rootId, family: true });
            if (target) void navigate(target);
        } else if (node.kind === 'folder') void navigate(folderLink(rootId, node.id));
        else showPreview(node);
    }
    // Beside the rows where there is room; an empty Recent has no list for it to stand beside.
    const panel = wide && !firstRun;
    function showInfo(node: DriveNode) {
        if (panel) {
            setSelected(new Set([node.id]));
            if (!detailsOpen) setKept(rows.length);
            setDetailsOpen(true);
        } else list.showInfo(node);
    }
    function toggleInfo() {
        if (panel && detailsOpen) setDetailsOpen(false);
        else if (selection.length === 1) showInfo(selection[0]!);
    }
    // What each row offers, by its own place, and the dialogs it opens (list-actions.tsx).
    const list = useListActions({
        onOpen: open,
        onInfo: panel ? showInfo : undefined,
        siblings,
        inherited,
        clear,
        optimistic: { setGone, setBack },
        // From others' shares, among this account's own items and its family folders'.
        received: { top: others.isShare, editor: others.isEditor },
    });
    const { trashing, download } = list;
    const can = list.capsOf(selection);
    // A row's menu, or something of From others', open over the page.
    const [layer, setLayer] = useState(false);
    const enabled = !(creating || list.open || paletteOpen || previewing !== null || layer);
    // Nothing else acts on a selection while part of it is on its way to the trash.
    const idle = enabled && !trashing;
    // Each as the menu offers it for the selection, by every item's own place.
    useHotkey('F2', () => selection.length === 1 && list.rename(selection[0]!), {
        enabled: idle,
    });
    useHotkey('M', () => list.move(selection), { enabled: idle });
    useHotkey('C', () => list.copy(selection), { enabled: idle });
    useHotkey('D', () => download(selection), { enabled: idle });
    useHotkey('I', toggleInfo, { enabled });
    useHotkey('Shift+N', () => setCreating(true), {
        enabled: enabled && Boolean(top.data?.folder),
    });
    useHotkey('T', () => list.tag(selection), { enabled: idle });
    const trashPicked = (event: KeyboardEvent) => {
        if (can.trash && !inLayer(event.target)) void list.trash(selection);
    };
    useHotkey('Backspace', trashPicked, { enabled });
    useHotkey('Delete', trashPicked, { enabled });
    // Enter on a focused link or button is that control's, not the selection's,
    // except a selected row's own name or thumbnail: Enter there opens the row when it is
    // the whole selection, and otherwise keeps the selection the button's click would collapse.
    useHotkey(
        'Enter',
        (event) => {
            if (!(event.target instanceof Element)) return;
            // A menu's Enter is its item's, though choosing one has closed it by now.
            if (isTyping(event.target) || inLayer(event.target)) return;
            const control = event.target.closest('a, button');
            const id = control?.matches('[data-row-name], [data-row-thumb]')
                ? control.closest<HTMLElement>('[data-node-id]')?.dataset.nodeId
                : undefined;
            if (id && selected.has(id)) {
                event.preventDefault();
                if (selection.length === 1) open(selection[0]!);
                return;
            }
            if (control) return;
            if (selection.length === 1) open(selection[0]!);
        },
        { enabled, preventDefault: false, ignoreInputs: false },
    );
    useHotkey('ArrowDown', () => moveFocus(1), { enabled });
    useHotkey('ArrowUp', () => moveFocus(-1), { enabled });
    // Home's tiles stand side by side, so the sideways arrows are the ones a person tries first.
    useHotkey('ArrowRight', () => moveFocus(1), { enabled: enabled && home });
    useHotkey('ArrowLeft', () => moveFocus(-1), { enabled: enabled && home });
    useHotkey('Shift+ArrowRight', () => moveFocus(1, true), { enabled: enabled && home });
    useHotkey('Shift+ArrowLeft', () => moveFocus(-1, true), { enabled: enabled && home });
    useHotkey('Shift+ArrowDown', () => moveFocus(1, true), { enabled });
    useHotkey('Shift+ArrowUp', () => moveFocus(-1, true), { enabled });
    useHotkey('Mod+A', selectAll, { enabled, ignoreInputs: true });
    useHotkey('Escape', clear, { enabled });

    const entriesFor = (node: DriveNode) =>
        list.entriesFor(node, selected.has(node.id) && selection.length > 1 ? selection : [node]);
    // A family folder's rows carry its own tag list's tags, as in its folder.
    const familySpaces = [...new Set(rows.filter(inFamily).map((node) => node.workspaceId))];
    const familyRegistries = useQueries({
        queries: familySpaces.map((space) => placeTagsQueryOptions(space)),
    });
    const registryOf = (node: DriveNode): TagRegistry | null => {
        const place = list.tagPlaceOf(node);
        if (place === null) return registry;
        return familyRegistries[familySpaces.indexOf(place)]?.data ?? null;
    };

    // The whole page takes dropped files, into the top folder, as a folder page does.
    const folder = top.data?.folder;
    const over = useDropZone(dropRef, folder, top.data?.children ?? []);
    usePasteUpload(dropRef, folder, top.data?.children ?? [], enabled);
    const now = useNow();
    const nameOf = (node: DriveNode) => (
        <HomeName
            node={node}
            rootId={rootId}
            page={page}
            onOpen={() => {
                if (node.kind === 'file' && !inFamily(node)) pushedPreview.current = true;
            }}
        />
    );

    const fromOthers = showOthers && (
        <FromOthers
            others={others}
            list={list}
            now={now}
            onLayer={setLayer}
            selected={selected}
            // Of an item in Recent too, this is the second row.
            focusShown={(id) => focusShown(id, Number(recentIds.has(id)))}
            revealed={coarse && selection.length > 0}
            entriesFor={entriesFor}
            onSelect={(id, event) => select(id, event, Number(recentIds.has(id)))}
            onToggle={(id) => toggle(id, Number(recentIds.has(id)))}
            onOpen={open}
        />
    );

    return (
        <div
            ref={dropRef}
            className={cn('relative flex flex-[1_0_auto] flex-col', marquee && 'select-none')}
        >
            <MarqueeBox ref={marqueeRef} />
            {over && folder && (
                <div
                    aria-hidden="true"
                    className="pointer-events-none absolute inset-x-3 top-0 bottom-3 z-20 flex flex-col items-center justify-center gap-3 rounded-2xl border-2 border-dashed border-primary bg-[color-mix(in_oklab,var(--accent)_88%,transparent)] sm:inset-x-6 sm:bottom-6"
                >
                    <FileUpIcon className="size-8 text-primary" strokeWidth={1.8} />
                    <p className="px-6 text-center text-xl font-bold text-accent-foreground">
                        Drop to add to “My files”
                    </p>
                </div>
            )}
            <PageHeader
                title={home ? 'Home' : 'Recent files'}
                back={
                    !home && (
                        <Link
                            to="/app"
                            aria-label="Home"
                            className={cn(
                                buttonVariants({ variant: 'ghost', size: 'icon' }),
                                '-ml-2.5',
                            )}
                        >
                            <ArrowLeftIcon />
                        </Link>
                    )
                }
            >
                {/* Adds into My files, as dropping onto the page does. */}
                {folder && !firstRun && (
                    <AddMenu picker={picker} onNewFolder={() => setCreating(true)} />
                )}
            </PageHeader>
            {home && <ArrivalsLine folderId={null} />}
            {firstRun ? (
                <EmptyState
                    icon={home ? HouseIcon : ClockIcon}
                    title="Nothing here yet"
                    // A finger can't drop files.
                    body={!coarse && DROP_HINT}
                >
                    <AddFirst picker={picker} onNewFolder={() => setCreating(true)} />
                </EmptyState>
            ) : (
                <>
                    {/* Hidden until there is a tag to choose. */}
                    {!home && tags.length > 0 && (
                        <div className="flex shrink-0 flex-wrap items-center gap-2 px-5 pb-4 sm:px-8">
                            {tags.map((entry) => (
                                <TagPill
                                    key={entry.id}
                                    tag={entry}
                                    selected={tag?.id === entry.id}
                                    onClick={() => setTagId(tag?.id === entry.id ? null : entry.id)}
                                />
                            ))}
                            <Link
                                to="/app/tags"
                                className="pl-1 text-[13px] font-semibold text-primary underline underline-offset-2 hover:text-primary-hover"
                            >
                                Manage tags
                            </Link>
                        </div>
                    )}
                    <div className="flex min-h-0 flex-1">
                        <div
                            ref={setPane}
                            className="@container/list flex min-h-0 min-w-0 flex-1 flex-col"
                        >
                            {home && (
                                <SectionTitle
                                    action={
                                        <Link
                                            to="/app/recent"
                                            // Its few lines come with Home, so it opens offline too.
                                            preload="render"
                                            className="text-link text-[13px] font-semibold whitespace-nowrap"
                                        >
                                            All recent files
                                        </Link>
                                    }
                                >
                                    Recent
                                </SectionTitle>
                            )}
                            {loading &&
                                (home ? <SkeletonTiles {...layout} /> : <SkeletonRows rows={5} />)}
                            {rows.length === 0 && !loading && <RecentEmpty tag={tag} home={home} />}
                            {home && rows.length > 0 && (
                                <RecentTiles
                                    rows={rows}
                                    columns={layout.columns}
                                    now={now}
                                    selected={selected}
                                    focusShown={focusShown}
                                    revealed={coarse && selection.length > 0}
                                    unsettled={unsettled}
                                    isEntering={isEntering}
                                    entriesFor={entriesFor}
                                    name={nameOf}
                                    onSelect={select}
                                    onToggle={toggle}
                                    onOpen={open}
                                    onMenu={setLayer}
                                />
                            )}
                            {!home && rows.length > 0 && (
                                <table
                                    aria-label={tag ? tag.name : 'Recent files'}
                                    aria-multiselectable="true"
                                    className="w-full table-fixed border-collapse"
                                >
                                    <thead>
                                        <tr className="h-10 border-b border-rule text-xs font-semibold text-muted-foreground">
                                            <th scope="col" className="pl-5 text-left sm:pl-8">
                                                <span className="flex items-center gap-3 md:gap-4">
                                                    <span className="w-8 shrink-0 md:w-10" />
                                                    Name
                                                </span>
                                            </th>
                                            <th
                                                scope="col"
                                                className={cn(LIST_COLUMN.access, 'w-44 text-left')}
                                            >
                                                Shared with
                                            </th>
                                            <th
                                                scope="col"
                                                className={cn(
                                                    LIST_COLUMN.changed,
                                                    'w-40 text-left',
                                                )}
                                            >
                                                Changed
                                            </th>
                                            <th
                                                scope="col"
                                                className={cn(
                                                    LIST_COLUMN.size,
                                                    'w-28 pr-2 text-right',
                                                )}
                                            >
                                                Size
                                            </th>
                                            <th scope="col" className="w-14 pr-3 sm:w-16 sm:pr-5">
                                                <span className="sr-only">More</span>
                                            </th>
                                        </tr>
                                    </thead>
                                    <tbody>
                                        {rows.map((node) => {
                                            const isSelected = selected.has(node.id);
                                            const entries = entriesFor(node);
                                            return (
                                                <ContextMenu key={node.id} onOpenChange={setLayer}>
                                                    <ContextMenuTrigger
                                                        render={
                                                            <tr
                                                                aria-selected={isSelected}
                                                                // Shown, not yet the server's: nothing acts on it.
                                                                inert={unsettled.has(node.id)}
                                                                aria-busy={
                                                                    unsettled.has(node.id) ||
                                                                    undefined
                                                                }
                                                                ref={
                                                                    isPendingRow(node.id)
                                                                        ? markPendingShown
                                                                        : undefined
                                                                }
                                                                // A pending row is no node yet (lib/drive/pending-rows.ts).
                                                                data-node-id={
                                                                    isPendingRow(node.id)
                                                                        ? undefined
                                                                        : node.id
                                                                }
                                                                data-pending-row={
                                                                    isPendingRow(node.id)
                                                                        ? node.id
                                                                        : undefined
                                                                }
                                                                data-reveal={
                                                                    isEntering(node.id)
                                                                        ? ''
                                                                        : undefined
                                                                }
                                                                onDoubleClick={() => open(node)}
                                                                onContextMenu={(event) => {
                                                                    event.stopPropagation();
                                                                    if (!isSelected)
                                                                        select(node.id);
                                                                }}
                                                            />
                                                        }
                                                        className={cn(
                                                            'group/row h-14 cursor-default border-b border-rule select-none',
                                                            ROW_FOCUS_WITHIN,
                                                            isSelected
                                                                ? 'bg-accent'
                                                                : 'hover:bg-hover',
                                                            focusShown(node.id) && ROW_FOCUS,
                                                        )}
                                                    >
                                                        <td className="min-w-0 p-0">
                                                            <RowName
                                                                node={node}
                                                                onSelect={(event) =>
                                                                    select(node.id, event)
                                                                }
                                                                thumbnail={
                                                                    <SelectableMark
                                                                        name={node.name}
                                                                        checked={isSelected}
                                                                        revealed={
                                                                            coarse &&
                                                                            selection.length > 0
                                                                        }
                                                                        onToggle={() =>
                                                                            toggle(node.id)
                                                                        }
                                                                    >
                                                                        <FileMark
                                                                            node={node}
                                                                            size={
                                                                                mobile
                                                                                    ? 'row'
                                                                                    : 'list'
                                                                            }
                                                                        />
                                                                    </SelectableMark>
                                                                }
                                                                name={nameOf(node)}
                                                                tags={
                                                                    <RowTags
                                                                        node={node}
                                                                        registry={registryOf(node)}
                                                                        workspaceId={list.tagPlaceOf(
                                                                            node,
                                                                        )}
                                                                        onEdit={
                                                                            list.capsOf([node]).tags
                                                                                ? () =>
                                                                                      list.tag([
                                                                                          node,
                                                                                      ])
                                                                                : undefined
                                                                        }
                                                                    />
                                                                }
                                                            />
                                                        </td>
                                                        <td
                                                            className={cn(
                                                                LIST_COLUMN.access,
                                                                'min-w-0 pr-4',
                                                            )}
                                                        >
                                                            {inFamily(node) ? (
                                                                <FamilyAccess node={node} />
                                                            ) : (
                                                                <AccessCell
                                                                    access={access.get(node.id)}
                                                                    inherited={inherited(node)}
                                                                />
                                                            )}
                                                        </td>
                                                        <td
                                                            className={cn(
                                                                LIST_COLUMN.changed,
                                                                'text-[13px] text-muted-foreground tabular-nums',
                                                            )}
                                                        >
                                                            {formatWhen(node.recentAt)}
                                                        </td>
                                                        <td
                                                            className={cn(
                                                                LIST_COLUMN.size,
                                                                'pr-2 text-right text-[13px] text-muted-foreground tabular-nums',
                                                            )}
                                                        >
                                                            <SizeText node={node} folderWord="–" />
                                                        </td>
                                                        <td className="pr-3 text-right sm:pr-5">
                                                            <NodeMoreMenu
                                                                name={node.name}
                                                                entries={entries}
                                                                onOpenChange={setLayer}
                                                            />
                                                        </td>
                                                    </ContextMenuTrigger>
                                                    <NodeContextMenu entries={entries} />
                                                </ContextMenu>
                                            );
                                        })}
                                    </tbody>
                                </table>
                            )}
                            {catalogue.phase === 'failed' && (
                                <p className="px-5 pb-6 text-[13px] text-muted-foreground sm:px-8">
                                    Only your top folder is shown. HushOS couldn’t look through the
                                    others in this browser.
                                </p>
                            )}
                            {fromOthers}
                        </div>
                        {panel && detailsOpen && (
                            <DetailsPanel
                                node={single}
                                location={single ? list.location(single) : undefined}
                                onTags={
                                    single && list.capsOf([single]).tags
                                        ? (node) => list.tag([node])
                                        : undefined
                                }
                                onShare={
                                    single && list.capsOf([single]).share ? list.share : undefined
                                }
                                inherited={single ? inherited(single) : false}
                                onClose={() => setDetailsOpen(false)}
                            />
                        )}
                    </div>
                </>
            )}

            {firstRun && fromOthers}
            {/*
             * The bar's room, kept while there is none: with nothing above to scroll, it would take
             * it from the empty state, and the rows would move under the pointer.
             */}
            {firstRun && ids.length > 0 && selection.length === 0 && (
                <div aria-hidden="true" className="h-16 shrink-0 sm:h-18" />
            )}

            {selection.length > 0 && (
                <NodeSelectionBar
                    selection={selection}
                    allSelected={allSelected}
                    trashing={trashing}
                    infoOpen={panel && detailsOpen}
                    {...list.barFor(selection)}
                    onInfo={toggleInfo}
                    onSelectAll={selectAll}
                    onClear={clear}
                />
            )}
            {folder && (
                <>
                    <UploadInputs
                        folder={folder}
                        known={top.data?.children ?? []}
                        handle={picker}
                    />
                    <CreateFolderDialog
                        parent={folder}
                        open={creating}
                        onOpenChange={setCreating}
                    />
                </>
            )}
            {list.dialogs}
            <Preview
                // One's own files: a family folder's open in their folder, never over Home. The
                // arrows step only to settled ones, as only those open here.
                files={viewable.filter(
                    (row) => row.kind === 'file' && !inFamily(row) && !unsettled.has(row.id),
                )}
                current={previewing}
                onChange={(node) => showPreview(node, node !== null)}
                onDownload={(node) => download([node])}
                onShare={list.share}
                onInfo={list.openInfo}
                access={(node) => (
                    <AccessCell
                        access={access.get(node.id)}
                        inherited={inherited(node)}
                        alone="Only you"
                    />
                )}
                editable={(node) => list.capsOf([node]).edit}
                viewOnly={(node) => !list.capsOf([node]).change}
            />
        </div>
    );
}

/* A row's tags, from its own place's tag list; edited from here where that place allows it. */
function RowTags({
    node,
    registry,
    workspaceId,
    onEdit,
}: {
    node: DriveNode;
    registry: TagRegistry | null;
    workspaceId: string | null;
    onEdit: (() => void) | undefined;
}) {
    const tagIds = registry ? tagsOf(registry, node.id) : [];
    if (tagIds.length === 0) return null;
    return (
        <TagStamps
            tagIds={tagIds}
            registry={registry}
            itemName={node.name}
            onEdit={onEdit}
            workspaceId={workspaceId}
            max={2}
        />
    );
}

/*
 * The name is the link: a folder opens where it lives, a file opens in the viewer
 * over the page. A modifier-click opens it in a new tab; selection stays on the row.
 */
function HomeName({
    node,
    rootId,
    page,
    onOpen,
}: {
    node: DriveNode;
    rootId: string;
    page: RecentPage;
    onOpen: () => void;
}) {
    const props = {
        draggable: false,
        className: cn('truncate hover:underline', node.openError && 'text-muted-foreground italic'),
        onClick: (event: MouseEvent) => {
            event.stopPropagation();
            // Into a new tab or window: this one hasn't shown it.
            if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
            restoredSeen(node.id);
            onOpen();
        },
        onDoubleClick: (event: MouseEvent) => event.stopPropagation(),
        children: node.name,
    };
    // A family folder's item opens in its family folder: its folder, or previewed in its folder.
    const family = inFamily(node) ? nodeTarget(node, { rootId, family: true }) : null;
    if (family) return <Link {...family} {...props} />;
    return node.kind === 'folder' ? (
        <Link {...folderLink(rootId, node.id)} {...props} />
    ) : (
        <Link to={page} search={{ preview: node.id }} {...props} />
    );
}

/* A tag to narrow Recent by: its colour and name; chosen, a tint and a check. */
function TagPill({ tag, selected, onClick }: { tag: Tag; selected: boolean; onClick: () => void }) {
    return (
        <button
            type="button"
            aria-pressed={selected}
            onClick={onClick}
            className={cn(
                'flex h-7 shrink-0 cursor-pointer items-center gap-1.5 rounded-full border px-2.5 text-[13px] font-semibold transition-colors outline-none focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-ring pointer-coarse:h-10',
                selected
                    ? 'border-primary bg-accent text-accent-foreground'
                    : 'border-rule bg-panel text-foreground hover:bg-hover',
            )}
        >
            {selected ? (
                <CheckIcon className="size-3.5" strokeWidth={3} aria-hidden="true" />
            ) : (
                <Swatch colour={tag.colour} className="size-2 rounded-full" />
            )}
            <span className="max-w-32 truncate">{tag.name}</span>
        </button>
    );
}

/* Recent with nothing in it, or a tag that matches nothing in it, says so. */
function RecentEmpty({ tag, home }: { tag: Tag | null; home: boolean }) {
    return tag ? (
        <EmptyState icon={TagIcon} title={`Nothing tagged ${tag.name}`} />
    ) : (
        <EmptyState
            icon={ClockIcon}
            title="No recent files yet"
            className={home ? 'flex-none' : undefined}
        />
    );
}
