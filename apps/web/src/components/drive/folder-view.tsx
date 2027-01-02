import { PageTitle, useBarWords } from '@/components/app/page-title';
import {
    AccessBanner,
    AccessCell,
    AccessMarker,
    accessSentence,
    useAccessIndex,
    useFamilyAccessIndex,
    type Access,
} from '@/components/drive/sharing/access';
import {
    folderCapabilities,
    placeOf,
    selectionCapabilities,
} from '@/lib/drive/folder-capabilities';
import { mergeAccess } from '@/lib/images/who-can-open';
import { CreateFolderDialog } from '@/components/drive/dialogs/create-folder-dialog';
import { toolRunRows } from '@/lib/drive/runs/tool-run-rows';
import { isPendingRow, markPendingShown, usePendingRows } from '@/lib/drive/pending-rows';
import { useEntrance } from '@/lib/drive/entrance';
import { useUploadsInto } from '@/lib/drive/transfers/transfers';
import { DetailsPanel } from '@/components/drive/details-panel';
import { FolderColourDialog } from '@/components/drive/dialogs/folder-colour-dialog';
import { useDrive } from '@/components/drive/drive-shell';
import { AreaNotice } from '@/components/drive/area-notice';
import { ArrivalsLine } from '@/components/drive/arrivals';
import { useFamilyArea, waitsForKeyChange, type FamilyArea } from '@/components/drive/family-area';
import {
    CornerCheck,
    EmptyState,
    HiddenSortToggle,
    MarqueeBox,
    ROW_FOCUS,
    ROW_FOCUS_WITHIN,
    RowName,
    SelectableMark,
    SkeletonRows,
    useQuiet,
    SortButton,
    TILE_FOCUS,
    TILE_FOCUS_WITHIN,
    useHiddenColumn,
    useListColumns,
    useListSelection,
    type ItemsIn,
    type Modifiers,
} from '@/components/drive/file-list';
import { useHoldFirstPaint } from '@/components/drive/first-paint';
import { folderTint } from '@/components/marks/folder-mark';
import { FileMark } from '@/components/drive/file-mark';
import { NodeFace } from '@/components/drive/node-face';
import { useIsMobile } from '@/hooks/use-mobile';
import { InfoDialog } from '@/components/drive/dialogs/info-dialog';
import { MoveDialog } from '@/components/drive/dialogs/move-dialog';
import {
    NodeContextMenuItems,
    nodeEntries,
    NodeMoreButton,
    NodeSelectionBar,
    SharedNodeMenu,
    SizeText,
    useNodeMenuHandle,
    useWideScreen,
    type NodeActions,
    type NodeMenuHandle,
} from '@/components/drive/node-actions';
import { Preview } from '@/components/drive/viewers/preview';
import { RenameDialog } from '@/components/drive/dialogs/rename-dialog';
import { ReportDialog } from '@/components/drive/dialogs/report-dialog';
import { ShareDialog } from '@/components/drive/sharing/share-dialog';
import { TagDialog } from '@/components/drive/tags/tag-dialog';
import { TagStamps } from '@/components/drive/tags/tag-stamp';
import { FrozenLine, useFrozen } from '@/components/drive/frozen-line';
import { RestoredLine, useRestoredLine } from '@/components/drive/restored-line';
import { UnverifiedMark } from '@/components/drive/sharing/unverified-mark';
import { inLayer, isTyping, keyLabel } from '@/components/drive/shortcuts';
import { AddFirst, AddMenu, DROP_HINT } from '@/components/drive/add-menu';
import {
    UploadInputs,
    DropNotice,
    useDropZone,
    usePasteUpload,
    type UploadPicker,
} from '@/components/drive/upload-controls';
import { VersionsDialog } from '@/components/drive/dialogs/versions-dialog';
import { VirtualGrid, VirtualTableBody } from '@/components/drive/virtual-list';
import { Button } from '@/components/ui/button';
import {
    ContextMenu,
    ContextMenuContent,
    ContextMenuItem,
    ContextMenuSeparator,
    ContextMenuShortcut,
    ContextMenuTrigger,
} from '@/components/ui/context-menu';
import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuItem,
    DropdownMenuRadioGroup,
    DropdownMenuRadioItem,
    DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { sessionNow } from '@/lib/account/device-session';
import { toast } from '@/components/ui/toast';
import { downloadNodes } from '@/lib/drive/transfers/downloads';
import {
    clientFor,
    copyInto,
    displayName,
    driveError,
    driveKeys,
    deviceFolderQueryOptions,
    sharedQueryOptions,
    folderQueryOptions,
    formatWhen,
    invalidateFolders,
    refuseWrite,
    sortNodesBy,
    DEFAULT_SORT,
    SORT_KEYS,
    type SortKey,
    type SortOrder,
} from '@/lib/drive/drive';
import { copyRun, whatIn } from '@/lib/drive/runs/copy-run';
import { useClosesWithFolder } from '@/lib/drive/closes-with-folder';
import { afterWait, copiesOf } from '@/lib/drive/room-wait';
import { saveCopy } from '@/lib/drive/save-copy';
import { mayReport } from '@/lib/drive/sent-by';
import { forgetUnshared, sayEnded, useSharedFolder } from '@/lib/drive/share-ended';
import { SHARE_ENDED, sharedRoles } from '@/lib/drive/shared-folder';
import { cue } from '@/lib/platform/sounds';
import { placeTagsQueryOptions } from '@/lib/drive/tags';
import { lastChanged, folderColour, tagsOf, type TagRegistry } from '@hushos/drive/client';
import { trashSelection } from '@/lib/drive/trash-selection';
import { restoredSeen } from '@/lib/drive/restored';
import { combine } from '@atlaskit/pragmatic-drag-and-drop/combine';
import {
    draggable,
    dropTargetForElements,
    monitorForElements,
} from '@atlaskit/pragmatic-drag-and-drop/element/adapter';
import { disableNativeDragPreview } from '@atlaskit/pragmatic-drag-and-drop/element/disable-native-drag-preview';
import type { DriveNode, FolderListing } from '@hushos/drive/client';
import { useHotkey } from '@tanstack/react-hotkeys';
import { lendPaletteContext, usePaletteOpen } from '@/lib/drive/palette';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate, useRouter, useSearch } from '@tanstack/react-router';
import { cn } from 'cn';
import {
    ArrowDownUpIcon,
    ArrowUpIcon,
    ChevronRightIcon,
    CopyIcon,
    FileUpIcon,
    FolderOpenIcon,
    FolderPlusIcon,
    FolderUpIcon,
    FolderXIcon,
    LayoutGridIcon,
    ListChecksIcon,
    ListIcon,
    RotateCcwIcon,
} from 'lucide-react';
import {
    lazy,
    memo,
    Suspense,
    useCallback,
    useEffect,
    useMemo,
    useRef,
    useState,
    useSyncExternalStore,
    type MouseEvent,
    type SyntheticEvent,
} from 'react';

/*
 * One folder at a time: its path as the page title, the rows, and the actions.
 * Selection follows desktop conventions (click, Mod-click, Shift-click, a box
 * drawn on empty space, arrows), a double click or Enter opens, and every action
 * is also a keyboard shortcut and a palette entry.
 */

/* A folder of one's own, or a family's: no share it came through. */
const NO_PATH: DriveNode[] = [];
const STAY = () => {};

// One PDF's dialog arrives when it is first asked for, not with the folder view.
const PdfPagesDialog = lazy(() =>
    import('@/components/drive/dialogs/pdf-pages-dialog').then((m) => ({
        default: m.PdfPagesDialog,
    })),
);
const ExtractDialog = lazy(() =>
    import('@/components/drive/dialogs/extract-dialog').then((m) => ({
        default: m.ExtractDialog,
    })),
);
const CompressDialog = lazy(() =>
    import('@/components/drive/dialogs/compress-dialog').then((m) => ({
        default: m.CompressDialog,
    })),
);
const ConvertImagesDialog = lazy(() =>
    import('@/components/drive/dialogs/convert-images-dialog').then((m) => ({
        default: m.ConvertImagesDialog,
    })),
);
const ImagesPdfDialog = lazy(() =>
    import('@/components/drive/dialogs/images-pdf-dialog').then((m) => ({
        default: m.ImagesPdfDialog,
    })),
);

/* Where a folder's page is: one's own Drive, or a family folder's under the family's folders. */
type Here = { rootId: string; groupId: string | null };
function folderLink(here: Here, folderId: string) {
    if (here.groupId) return { to: '/app/family/folders/$folderId', params: { folderId } } as const;
    return folderId === here.rootId
        ? ({ to: '/app/drive' } as const)
        : ({ to: '/app/drive/f/$folderId', params: { folderId } } as const);
}

const VIEW_KEY = 'hushos.drive.view';

/*
 * The name itself is a link, so a modifier-click opens the folder or the
 * viewer in a new tab and a plain click opens it here without selecting the
 * row. Selection stays on the rest of the row.
 */
function NodeName({
    node,
    here,
    folderId,
    onOpen,
}: {
    node: DriveNode;
    here: Here;
    folderId: string;
    onOpen: () => void;
}) {
    const target = node.kind === 'folder' ? node.id : folderId;
    const search = node.kind === 'folder' ? {} : { preview: node.id };
    const props = {
        draggable: false,
        className: `truncate hover:underline ${node.openError ? 'text-muted-foreground italic' : ''}`,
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
    if (here.groupId)
        return (
            <Link
                to="/app/family/folders/$folderId"
                params={{ folderId: target }}
                search={search}
                {...props}
            />
        );
    return target === here.rootId ? (
        <Link to="/app/drive" search={search} {...props} />
    ) : (
        <Link
            to="/app/drive/f/$folderId"
            params={{ folderId: target }}
            search={search}
            {...props}
        />
    );
}

/* What a row or tile calls back with; one object for the list's life, so rows can be memoized. */
type ItemCalls = {
    select: (id: string, event?: Modifiers) => void;
    toggle: (id: string) => void;
    open: (node: DriveNode) => void;
    /* The name link was followed (a file's viewer pushes a history entry). */
    opened: (node: DriveNode) => void;
    tag: (node: DriveNode) => void;
    /* The row's element registers for dragging (where it `moves`) and, for a folder, dropping as it is drawn. */
    dragRef: (
        node: DriveNode,
        moves: boolean,
    ) => (element: HTMLElement | null) => (() => void) | void;
};

/*
 * How a row or tile looks beyond its content: whether it arrives now (styles.css
 * [data-reveal]), its folder's colour (for a drop on it), and whether it is being dragged
 * or dropped on.
 */
function itemLook(node: DriveNode, entering: boolean, dragging: boolean, dropOver: boolean) {
    const tint = node.kind === 'folder' ? folderTint(folderColour(node)) : {};
    return {
        'data-reveal': entering ? '' : undefined,
        'data-folder-colour': tint['data-folder-colour'],
        'data-dragging': dragging || undefined,
        'data-drop-over': dropOver || undefined,
        style: tint.style,
    };
}

type ItemProps = {
    node: DriveNode;
    index: number;
    selected: boolean;
    /* The focus outline the arrows put here (useListSelection's focusShown). */
    focusShown: boolean;
    /* The empty check shows without a hover: a touch screen with a selection under way. */
    revealed: boolean;
    entering: boolean;
    dragging: boolean;
    dropOver: boolean;
    rootId: string;
    groupId: string | null;
    folderId: string;
    calls: ItemCalls;
    /*
     * Drawn before the server has it (lib/drive/pending-rows.ts): inert, as rows drawn from the
     * device are before they settle, so nothing picks, opens, drags or drops on it.
     */
    pending: boolean;
    /* Drags to move or copy; otherwise a drag from its blank part draws the selection's box. */
    moves: boolean;
};

/*
 * One row of the list. Memoized: as the list scrolls, only the rows coming into view
 * render, and a selection change renders only the rows it changes.
 */
const ListRow = memo(function ListRow({
    node,
    index,
    selected,
    focusShown,
    revealed,
    entering,
    dragging,
    dropOver,
    rootId,
    groupId,
    folderId,
    calls,
    pending,
    moves,
    mobile,
    registry,
    tagsIn,
    canTag,
    access,
    inherited,
    accessAlone,
    accessColumn,
    changedColumn,
    sizeColumn,
    tagsClass,
    menu,
}: ItemProps & {
    mobile: boolean;
    registry: TagRegistry | null;
    /* The family folder `registry` is the list of; null for My files. */
    tagsIn: string | null;
    /* The item's tags can be changed from here (folderCapabilities). */
    canTag: boolean;
    access: Access | undefined | null;
    inherited: boolean;
    /* Who opens an item nothing is shared from (AccessCell `alone`): the family, in its folder. */
    accessAlone?: string;
    /* The Shared with column's class (useListColumns), or null without one (shared folders). */
    accessColumn: string | null;
    changedColumn: string;
    sizeColumn: string;
    /* Where the tags go (useListColumns). */
    tagsClass: string;
    menu: NodeMenuHandle;
}) {
    const tagIds = registry ? tagsOf(registry, node.id) : [];
    return (
        <tr
            ref={pending ? markPendingShown : calls.dragRef(node, moves)}
            aria-selected={selected}
            aria-rowindex={index + 2}
            // Not a node yet: nothing that finds rows by their node (keys, menus, a box) finds it.
            data-node-id={pending ? undefined : node.id}
            data-pending-row={pending ? node.id : undefined}
            inert={pending}
            aria-busy={pending || undefined}
            {...itemLook(node, entering, dragging, dropOver)}
            onDoubleClick={pending ? undefined : () => calls.open(node)}
            className={cn(
                'group/row h-14 cursor-default border-b border-rule select-none',
                ROW_FOCUS_WITHIN,
                dropOver
                    ? 'bg-accent ring-2 ring-primary ring-inset'
                    : selected
                      ? 'bg-accent'
                      : 'hover:bg-hover',
                focusShown && ROW_FOCUS,
            )}
        >
            <td className="min-w-0 p-0">
                <RowName
                    node={node}
                    onSelect={(event) => {
                        if (!pending) calls.select(node.id, event);
                    }}
                    thumbnail={
                        <SelectableMark
                            name={node.name}
                            checked={selected}
                            revealed={revealed}
                            onToggle={() => calls.toggle(node.id)}
                        >
                            <FileMark node={node} size={mobile ? 'row' : 'list'} />
                        </SelectableMark>
                    }
                    name={
                        <NodeName
                            node={node}
                            here={{ rootId, groupId }}
                            folderId={folderId}
                            onOpen={() => calls.opened(node)}
                        />
                    }
                    tags={
                        tagIds.length > 0 && (
                            <TagStamps
                                tagIds={tagIds}
                                registry={registry}
                                itemName={node.name}
                                onEdit={canTag ? () => calls.tag(node) : undefined}
                                workspaceId={tagsIn}
                                max={2}
                            />
                        )
                    }
                    tagsClass={tagsClass}
                />
            </td>
            {accessColumn !== null && (
                <td className={cn(accessColumn, 'min-w-0 pr-4')}>
                    <AccessCell access={access} inherited={inherited} alone={accessAlone} />
                </td>
            )}
            <td className={cn(changedColumn, 'text-[13px] text-muted-foreground tabular-nums')}>
                {formatWhen(lastChanged(node))}
            </td>
            <td
                className={cn(
                    sizeColumn,
                    'pr-2 text-right text-[13px] text-muted-foreground tabular-nums',
                )}
            >
                <SizeText node={node} folderWord="–" />
            </td>
            <td className="pr-3 text-right sm:pr-5">
                <NodeMoreButton handle={menu} id={node.id} name={node.name} />
            </td>
        </tr>
    );
});

/* One tile of the grid, memoized as a row is. */
const GridTile = memo(function GridTile({
    node,
    index,
    count,
    selected,
    focusShown,
    revealed,
    entering,
    dragging,
    dropOver,
    rootId,
    groupId,
    folderId,
    calls,
    pending,
    moves,
}: ItemProps & { count: number }) {
    const { restored, id: restoredId } = useRestoredLine(node);
    const frozen = useFrozen(node);
    const lineId = frozen ? `frozen-${node.id}` : restoredId;
    return (
        <li
            ref={pending ? markPendingShown : calls.dragRef(node, moves)}
            aria-posinset={index + 1}
            aria-setsize={count}
            data-node-id={pending ? undefined : node.id}
            data-pending-row={pending ? node.id : undefined}
            inert={pending}
            aria-busy={pending || undefined}
            data-selected={selected || undefined}
            {...itemLook(node, entering, dragging, dropOver)}
            className={cn(
                'group/row relative flex cursor-default flex-col gap-2 rounded-xl p-2 select-none',
                TILE_FOCUS_WITHIN,
                dropOver || selected
                    ? 'bg-accent ring-2 ring-primary ring-inset'
                    : 'hover:bg-hover',
                focusShown && TILE_FOCUS,
            )}
        >
            <button
                type="button"
                aria-label={node.name}
                aria-describedby={lineId}
                aria-pressed={selected}
                data-row-name
                className="flex w-full min-w-0 cursor-default flex-col gap-2 text-left outline-none"
                onClick={(event) => {
                    if (!pending) calls.select(node.id, event);
                }}
                onDoubleClick={() => {
                    if (!pending) calls.open(node);
                }}
            >
                <span
                    data-tile-face
                    className="relative flex aspect-4/3 w-full items-center justify-center overflow-hidden rounded-md bg-muted"
                >
                    <NodeFace node={node} />
                </span>
                <span className="flex min-w-0 flex-col gap-0.5 px-1 pb-0.5">
                    <span className="truncate text-sm font-medium">
                        <NodeName
                            node={node}
                            here={{ rootId, groupId }}
                            folderId={folderId}
                            onOpen={() => calls.opened(node)}
                        />
                    </span>
                    {frozen ? (
                        <FrozenLine id={lineId} />
                    ) : restored ? (
                        <RestoredLine restored={restored} id={restoredId} short />
                    ) : (
                        <span className="truncate text-xs text-muted-foreground tabular-nums">
                            <SizeText node={node} folderWord="Folder" />
                        </span>
                    )}
                </span>
            </button>
            <CornerCheck
                name={node.name}
                checked={selected}
                revealed={revealed}
                onToggle={() => calls.toggle(node.id)}
                className="top-3.5 left-3.5 size-5 shadow-md"
                iconClassName="size-3"
            />
            <UnverifiedMark
                node={node}
                variant="icon"
                className="absolute top-3.5 right-3.5 bg-card shadow-md hover:bg-card"
            />
        </li>
    );
});

/*
 * What a folder's page draws: the folder's listing, but nothing while it isn't known which of a
 * family's folders it is in, whatever was read of it before.
 */
export const pageFolderQueryOptions = (folderId: string, area: FamilyArea | null) => {
    const options = deviceFolderQueryOptions(folderId, area?.workspaceId);
    return area?.finding
        ? {
              ...options,
              queryKey: [...driveKeys.all, 'finding'] as unknown as typeof options.queryKey,
              placeholderData: undefined,
          }
        : options;
};

/*
 * A folder's page (FolderPage says which folder, and when). `leaving`: another is on its way in, and
 * this one only stands until it is here: nothing acts on it, and nothing is asked for it.
 * `caughtUp`: the device's rows are settled (useFolderFirst, which FolderPage alone follows).
 * `since`: when this one was asked for, which its placeholders wait from.
 */
export function FolderView({
    folderId,
    leaving = false,
    caughtUp,
    since,
}: {
    folderId: string;
    leaving?: boolean;
    caughtUp: boolean;
    since?: number;
}) {
    const drive = useDrive();
    // A family folder's page (the family space), or this account's own Drive.
    const area = useFamilyArea();
    const rootId = area?.rootId ?? drive.rootId;
    const workspaceId = area?.workspaceId ?? drive.workspaceId;
    const here: Here = { rootId, groupId: area?.groupId ?? null };
    const navigate = useNavigate();
    const queryClient = useQueryClient();
    // Drawn from the device as soon as it holds the folder; the server's listing follows.
    const listing = useQuery({
        ...pageFolderQueryOptions(folderId, area),
        // A family folder whose family isn't checked yet: only what the device drew.
        enabled: !area?.device && !leaving,
    });
    // Rows drawn from the device's copy before this session's pull has reached the server's head
    // and been taken in are for showing: nothing acts on them (no selection, menu, key, drag,
    // drop or upload into the folder) until then, or until the server's listing replaces them, a
    // moment after the page opens. The rest of the tree may still be opening by then.
    // Nor on a family folder's while the page's own check of the family is out, whoever listed it
    // meanwhile, nor on a folder another is about to take the place of. Files given to it by a drop
    // or a paste are kept until it is ready (`waitingHere`).
    const fromDevice =
        leaving ||
        (listing.isPlaceholderData && !caughtUp) ||
        (area?.device === true && listing.data !== undefined) ||
        area?.unchecked === true;
    const [order, setOrder] = useSortOrder();
    const [sortMenuOpen, setSortMenuOpen] = useState(false);
    // The list's table, to tell when the column it is sorted by is hidden for room.
    const [table, setTable] = useState<HTMLTableElement | null>(null);
    const sortColumn = order.key === 'name' ? null : order.key;
    // Kind has no column of its own: the Name header says it, and carries its aria-sort.
    const sortHidden = useHiddenColumn(table, sortColumn) || order.key === 'kind';
    // While a folder loads for the first time, its path is already known from the
    // listing it was opened from, so the title never blanks on the way in.
    const knownPath = useMemo(() => {
        if (listing.data) return null;
        for (const [, cached] of queryClient.getQueriesData<FolderListing>({
            queryKey: [...driveKeys.all, 'folder'],
        })) {
            const child = cached?.children.find((node) => node.id === folderId);
            if (cached && child) return [...cached.ancestors, cached.folder, child];
        }
        // One somebody shared: Shared lists it, and with it who shared it.
        const mount = queryClient
            .getQueryData(sharedQueryOptions.queryKey)
            ?.find(({ node, error }) => node.id === folderId && !error);
        return mount ? [mount.node] : null;
    }, [listing.data, queryClient, folderId]);
    const crumbs = useMemo(
        () => (listing.data ? [...listing.data.ancestors, listing.data.folder] : (knownPath ?? [])),
        [listing.data, knownPath],
    );
    const shared = !area?.finding && crumbs.length > 0 && crumbs[0]!.workspaceId !== workspaceId;
    // Who this person is in a shared folder, and whether they still are anyone there.
    const { mounts, roles, ended, lost } = useSharedFolder(shared ? crumbs : NO_PATH, listing);
    // Trashed from here, or put back by Undo: the list changes as each lands, ahead of the
    // listing, until the one refresh after the batch has the listing say so itself.
    const [gone, setGone] = useState<ReadonlySet<string>>(new Set());
    const [back, setBack] = useState<ReadonlyMap<string, DriveNode>>(new Map());
    const rows = useMemo(() => {
        if (!listing.data || lost) return [];
        const listed = new Map(listing.data.children.map((node) => [node.id, node]));
        for (const [id, node] of back) if (!listed.has(id)) listed.set(id, node);
        return sortNodesBy(
            [...listed.values()].filter((node) => !gone.has(node.id)),
            order,
        );
    }, [listing.data, order, gone, back, lost]);
    const ids = useMemo(() => rows.map((row) => row.id), [rows]);
    // Folders being made here and files on their way, drawn among the rows but never acted on
    // (lib/drive/pending-rows.ts): only what is drawn reads them, never what selects, moves,
    // drops, pastes or checks names, which go by `rows`.
    const uploads = useUploadsInto(listing.data?.folder.id);
    const pendingRows = usePendingRows(
        lost ? undefined : listing.data?.folder,
        listing.data?.children,
        uploads,
    );
    const drawn = useMemo(
        () => (pendingRows.length ? sortNodesBy([...rows, ...pendingRows], order) : rows),
        [rows, pendingRows, order],
    );
    const drawnIds = useMemo(() => drawn.map((row) => row.id), [drawn]);
    const empty = listing.data !== undefined && drawn.length === 0 && !lost;
    /* The page, which takes dropped files even while the list in it is inert, and that list. */
    const dropRef = useRef<HTMLDivElement>(null);
    const listRef = useRef<HTMLDivElement>(null);
    const itemsIn = useRef<ItemsIn | null>(null);
    const mobile = useIsMobile();
    const {
        coarse,
        selected,
        setSelected,
        focused,
        holding,
        marquee,
        marqueeRef,
        select,
        toggle,
        clear,
        selectAll,
        moveFocus,
        focusShown,
    } = useListSelection(ids, listRef, itemsIn, drawnIds);
    const [creating, setCreating] = useState(false);
    const [renaming, setRenaming] = useState<DriveNode | null>(null);
    const [moving, setMoving] = useState<DriveNode[] | null>(null);
    const [copying, setCopying] = useState<DriveNode[] | null>(null);
    const [versionsOf, setVersionsOf] = useState<DriveNode | null>(null);
    // Details sit in a panel beside the list where there is room, and stay open as
    // the selection moves; on a narrow screen they are a dialog for one item.
    const [infoOf, setInfoOf] = useState<DriveNode | null>(null);
    const [detailsOpen, setDetailsOpen] = useState(false);
    const wide = useWideScreen();
    const [sharing, setSharing] = useState<DriveNode | null>(null);
    const [reporting, setReporting] = useState<DriveNode | null>(null);
    const [tagging, setTagging] = useState<DriveNode[] | null>(null);
    const [colouring, setColouring] = useState<DriveNode[] | null>(null);
    // Convert, then One PDF: the images, in the order they were selected in the list.
    const [pdfImages, setPdfImages] = useState<DriveNode[] | null>(null);
    // Convert, then Format or size.
    const [converting, setConverting] = useState<DriveNode[] | null>(null);
    const [pdfPages, setPdfPages] = useState<DriveNode[] | null>(null);
    const [extracting, setExtracting] = useState<DriveNode | null>(null);
    const [compressing, setCompressing] = useState<DriveNode[] | null>(null);
    // The place's own tag list: My files', or a family folder's, which the family shares (a
    // read-only one's tags show, unchanged from here). Items shared with this person carry none.
    const tagsIn = area?.workspaceId ?? null;
    const registry =
        useQuery({ ...placeTagsQueryOptions(tagsIn), enabled: !area?.device }).data ?? null;
    const [trashing, setTrashing] = useState(false);
    const paletteOpen = usePaletteOpen();
    // The viewer's state lives in the URL: opening a file pushes an entry, the
    // arrows replace it, and closing goes back, so the browser's back button
    // dismisses the viewer and a preview can be opened in a new tab.
    const router = useRouter();
    const search = useSearch({ strict: false }) as { preview?: string };
    const pushedPreview = useRef(false);
    /* The folder row or breadcrumb a drag is hovering, for its highlight. */
    const [dropOver, setDropOver] = useState<string | null>(null);
    // List or grid, remembered on this device. The view only mounts after unlock,
    // on the client, so reading storage in the initializer is safe.
    const [view, setView] = useState<'list' | 'grid'>(() => {
        try {
            return localStorage.getItem(VIEW_KEY) === 'grid' ? 'grid' : 'list';
        } catch {
            return 'list';
        }
    });
    useEffect(() => {
        try {
            localStorage.setItem(VIEW_KEY, view);
        } catch {
            /* Private mode or storage disabled: the choice lasts for the page. */
        }
    }, [view]);
    const [movingByDrag, setMovingByDrag] = useState(false);
    const picker = useRef<UploadPicker>(null);

    // Rows that vanished (moved, trashed elsewhere) drop out here; the routes remount
    // this view per folder, so a new folder always starts with nothing selected.
    const selection = rows.filter((row) => selected.has(row.id));
    const previewing = useMemo(
        () =>
            search.preview && !fromDevice
                ? (rows.find((row) => row.id === search.preview && row.kind === 'file') ?? null)
                : null,
        [rows, search.preview, fromDevice],
    );
    const dialogOpen =
        creating ||
        renaming !== null ||
        moving !== null ||
        copying !== null ||
        versionsOf !== null ||
        sharing !== null ||
        tagging !== null ||
        paletteOpen ||
        previewing !== null ||
        // One PDF's and Edit pages' dialogs: Delete or Enter there acts on their controls, never the files behind.
        pdfImages !== null ||
        converting !== null ||
        pdfPages !== null ||
        extracting !== null ||
        compressing !== null ||
        // Its options are not buttons: Enter and Delete there would also open or trash the selection.
        sortMenuOpen;
    const enabled = !dialogOpen && !fromDevice;
    const page = folderLink(here, folderId);
    function showPreview(node: DriveNode | null, replace = false) {
        if (node) {
            if (!replace) pushedPreview.current = true;
            void navigate({ ...page, search: { preview: node.id }, replace });
        } else if (pushedPreview.current) {
            pushedPreview.current = false;
            router.history.back();
        } else void navigate({ ...page, search: {}, replace: true });
    }

    // What was opened from this folder names what is in it: it closes with the rows.
    const [closed, setClosed] = useState(false);
    function closeAll() {
        for (const close of [
            setRenaming,
            setMoving,
            setCopying,
            setVersionsOf,
            setInfoOf,
            setSharing,
            setReporting,
            setTagging,
            setColouring,
            setPdfImages,
            setConverting,
            setPdfPages,
            setExtracting,
            setCompressing,
        ])
            close(null);
        setCreating(false);
    }
    if (lost !== closed) {
        setClosed(lost);
        closeAll();
    }
    useClosesWithFolder(area ? [area] : [], closeAll);
    /* The share this folder came through has ended: the page goes too, once nothing typed is open over it. */
    const left = useRef(false);
    const leaveEnded = useCallback(() => {
        if (left.current) return;
        left.current = true;
        sayEnded(crumbs.at(-1)!.name);
        void navigate({ to: '/app/shared', replace: true });
    }, [crumbs, navigate]);
    // Left by whatever way: what was listed here goes with the page, or Back would draw it again.
    useEffect(() => {
        if (!lost) return;
        return () => {
            // Once this page no longer watches its own listing.
            window.setTimeout(() => {
                queryClient.removeQueries({
                    queryKey: driveKeys.folder(folderId),
                    type: 'inactive',
                });
                forgetUnshared(queryClient, workspaceId);
            });
        };
    }, [lost, queryClient, folderId, workspaceId]);

    const selecting = selection.length > 0;
    const single = selection.length === 1 ? selection[0]! : null;
    const allSelected = rows.length > 0 && selection.length === rows.length;
    /*
     * What may be done here and to what is selected: lib/drive/folder-capabilities.ts, the one
     * place that decides it (docs/folder-capabilities.md). In a family folder nothing is changed
     * or added unless this device may write there (F9), and nothing new is wrapped under a
     * folder's key until a key change has reached it (D9).
     */
    const waiting = listing.data ? waitsForKeyChange(area, listing.data.folder) : false;
    function showInfo(node: DriveNode) {
        if (wide) {
            setSelected(new Set([node.id]));
            setDetailsOpen(true);
        } else setInfoOf(node);
    }
    /* The Info key: it opens the details, and puts an open panel away. */
    function toggleInfo() {
        if (wide && detailsOpen) setDetailsOpen(false);
        else if (selection.length === 1) showInfo(selection[0]!);
    }
    function open(node: DriveNode) {
        restoredSeen(node.id);
        if (node.kind === 'folder') void navigate(folderLink(here, node.id));
        else showPreview(node);
    }
    /* A name link followed: a file's viewer pushed an entry, which closing it goes back from. */
    function markOpened(node: DriveNode) {
        if (node.kind === 'file') pushedPreview.current = true;
    }
    /* A re-encrypted copy of something shared with this person, into the top of their own files. */
    async function saveToMyDrive(nodes: DriveNode[]) {
        if (!nodes.length) return;
        try {
            const made = await copyRun(
                `Copying ${whatIn(nodes)}`,
                async (went, room) => {
                    const root = await queryClient.fetchQuery(folderQueryOptions(drive.rootId));
                    return saveCopy(queryClient, nodes, root.folder, 'drive', went, room.signal);
                },
                'added',
            );
            if (made === null) return;
            cue('close');
            toast.add({
                type: 'success',
                // The same words as the Shared page: no keys, just where it lands.
                title:
                    made === 1 && nodes[0]!.kind === 'file'
                        ? `Saving “${nodes[0]!.name}” to your files`
                        : `Saving ${made} items to your files`,
            });
        } catch (error) {
            cue('error');
            toast.add({
                type: 'error',
                title: 'Couldn’t save a copy',
                description: driveError(error),
            });
        }
    }
    function download(nodes: DriveNode[]) {
        if (!nodes.length) return;
        const here = listing.data?.folder;
        downloadNodes(nodes, here?.parentId === null ? undefined : here?.name);
    }
    async function trash(nodes: DriveNode[]) {
        if (!nodes.length || trashing) return;
        setTrashing(true);
        try {
            await trashSelection(queryClient, nodes, { folders: [folderId], setGone, setBack });
        } finally {
            setTrashing(false);
        }
    }

    // Enter on a focused link or button in the view is that control's, not the selection's,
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
    useHotkey('Shift+ArrowDown', () => moveFocus(1, true), { enabled });
    useHotkey('Shift+ArrowUp', () => moveFocus(-1, true), { enabled });
    // Never inside a text field, where Mod+A means the text.
    useHotkey('Mod+A', selectAll, { enabled, ignoreInputs: true });
    useHotkey('Escape', clear, { enabled });

    const folder = listing.data?.folder;
    /* A folder's name as the path shows it: one's own top folder is "My files". */
    const crumbName = (crumb: DriveNode) =>
        crumb.parentId === null && !area && crumb.workspaceId === workspaceId
            ? 'My files'
            : crumb.name;
    const scope = {
        family: area
            ? { writable: area.write === 'writable', waiting, mayShare: area.mayShare }
            : null,
        workspaceId,
        editor: roles.editor,
        besideIt: roles.besideIt,
    };
    const capsOf = (nodes: DriveNode[]) =>
        selectionCapabilities(nodes.map((node) => placeOf(scope, node)));
    const can = capsOf(selection);
    // Nothing else acts on a selection while part of it is on its way to the trash.
    const idle = enabled && !trashing;
    useHotkey('F2', () => can.change && selection.length === 1 && setRenaming(selection[0]!), {
        enabled: idle,
    });
    useHotkey('M', () => can.change && selection.length > 0 && setMoving(selection), {
        enabled: idle,
    });
    useHotkey('C', () => can.copy && selection.length > 0 && setCopying(selection), {
        enabled: idle,
    });
    useHotkey('D', () => download(selection), { enabled: idle });
    useHotkey('I', toggleInfo, { enabled });
    useHotkey('T', () => can.tags && setTagging(selection), { enabled: idle });
    const trashPicked = (event: KeyboardEvent) => {
        if (can.change && !inLayer(event.target)) void trash(selection);
    };
    useHotkey('Backspace', trashPicked, { enabled });
    useHotkey('Delete', trashPicked, { enabled });
    /* This folder itself: what may be added to it, and whether Shared with is shown. */
    const folderNode = crumbs.at(-1);
    const thisFolder = folderCapabilities(
        folderNode
            ? placeOf(scope, folderNode)
            : scope.family
              ? { kind: 'family', ...scope.family }
              : { kind: 'mine' },
    );
    // Without a Shared with column (a family or shared folder), Changed and Size keep their room longer.
    // The column the list sits in, whose width decides its columns (useListColumns).
    const [listBox, setListBox] = useState<HTMLDivElement | null>(null);
    // Shared with (folderCapabilities `whoCanOpen`): in My files from this person's own sharing;
    // in a family folder from the folder's shares and links, which every member sees, as in Info.
    const showAccess = thisFolder.whoCanOpen;
    const ownAccess = showAccess && !area;
    const columns = useListColumns(listBox, !showAccess);
    const changedColumn = columns.changed;
    const sizeColumn = columns.size;
    // Where a move or a copy is picked from: the top of what is shared. A viewer's copy goes to their
    // own files, the one place it can.
    const topId = shared ? crumbs[0]!.id : rootId;
    // Drawn as soon as it is known what may be added here, though it acts only once the rows do:
    // a button that came with them would push the others aside.
    const mayAdd = thisFolder.add && !lost && folderNode !== undefined;
    const canAdd = thisFolder.add && !fromDevice && !area?.device && !lost;
    const canMakeFolder = thisFolder.makeFolder && !fromDevice && !area?.device && !lost;
    useHotkey('Shift+N', () => canMakeFolder && setCreating(true), { enabled });
    const title = folder ? crumbName(folder) : crumbs.length ? crumbName(crumbs.at(-1)!) : '';
    // Who can open what, from everything this person shares; each folder in the path that is
    // shared means everything here is open to the same people. A family folder is open to
    // the family, which its space page says; who outside the family can open it is said here,
    // to every member, and is managed by those who may share there.
    const ownIndex = useAccessIndex(ownAccess);
    const familyIndex = useFamilyAccessIndex(
        area && !area.device && showAccess ? area.workspaceId : null,
    );
    const access = area ? familyIndex : ownIndex;
    // Info of a folder on the path (from who can open it) says what is above it.
    const infoAt = crumbs.findIndex((crumb) => crumb.id === infoOf?.id);
    const infoLocation = crumbs
        .slice(0, infoAt < 0 ? undefined : infoAt)
        .map(crumbName)
        .join(' / ');
    const sharedPath = [...crumbs].reverse().filter((crumb) => access.has(crumb.id));
    const inheritedFrom = sharedPath[0] ?? null;
    const openTo =
        showAccess && inheritedFrom
            ? mergeAccess(sharedPath.map((crumb) => access.get(crumb.id)!))
            : null;
    const manageAccess =
        inheritedFrom && (!area || (!fromDevice && capsOf([inheritedFrom]).share))
            ? () => setSharing(inheritedFrom)
            : undefined;
    const sharedBy = shared
        ? (mounts?.find((mount) => mount.node.id === crumbs[0]?.id) ?? null)
        : null;
    // Whether it may be added to isn't known yet: what is dropped or pasted meanwhile waits for the
    // answer, and goes into this folder (lib/drive/transfers/held-files.ts).
    const undecided =
        !lost && (fromDevice || area?.device === true || listing.isPending || (shared && !mounts));
    const waitingHere = undecided
        ? { folderId, family: area !== null, workspaceId: area?.workspaceId || null }
        : undefined;
    // The whole view takes drops, not only the list: an empty folder has no list.
    const into = canAdd && !undecided ? folder : undefined;
    const taking = { folderId, title, folder: into, known: rows, waiting: waitingHere };
    const over = useDropZone(dropRef, taking);
    usePasteUpload(dropRef, taking, !dialogOpen);
    const paletteHandlers = useRef({ download, trash });
    useEffect(() => {
        paletteHandlers.current = { download, trash };
    });
    // The command center, mounted at the app's root, shows this folder's actions while it is on
    // screen: none while its rows are the device's, not yet settled.
    useEffect(() => {
        if (fromDevice) {
            lendPaletteContext(null);
            return;
        }
        lendPaletteContext({
            folders: rows.filter((row) => row.kind === 'folder'),
            parentId: folder?.parentId ?? null,
            selection,
            rows: rows.length,
            view,
            setView,
            selectAll: () => setSelected(new Set(rows.map((row) => row.id))),
            clearSelection: () => setSelected(new Set()),
            actions: {
                newFolder: () => canMakeFolder && setCreating(true),
                upload: () => canAdd && picker.current?.pickFiles(),
                // Like the hotkeys: nothing acts on a selection while part of it is being trashed.
                rename: () =>
                    !trashing && can.change && selection.length === 1 && setRenaming(selection[0]!),
                move: () => !trashing && can.change && selection.length > 0 && setMoving(selection),
                copy: () => !trashing && can.copy && selection.length > 0 && setCopying(selection),
                versions: () =>
                    !trashing &&
                    can.versions &&
                    selection.length === 1 &&
                    selection[0]!.kind === 'file' &&
                    setVersionsOf(selection[0]!),
                share: thisFolder.share
                    ? () =>
                          !trashing &&
                          can.share &&
                          selection.length === 1 &&
                          setSharing(selection[0]!)
                    : undefined,
                tags: thisFolder.tags
                    ? () => !trashing && can.tags && setTagging(selection)
                    : undefined,
                download: () => !trashing && paletteHandlers.current.download(selection),
                trash: () => can.change && void paletteHandlers.current.trash(selection),
            },
            allowed: {
                newFolder: canMakeFolder,
                upload: canAdd,
                rename: can.change,
                move: can.change,
                copy: can.copy,
                versions: can.versions,
                share: can.share,
                tags: can.tags,
                trash: can.change,
            },
        });
        // `setSelected` is a state setter and never changes.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [
        trashing,
        rows,
        folder,
        selection,
        can.share,
        can.tags,
        can.change,
        can.copy,
        can.versions,
        view,
        workspaceId,
        canAdd,
        canMakeFolder,
        thisFolder.share,
        thisFolder.tags,
        fromDevice,
    ]);
    useEffect(() => () => lendPaletteContext(null), []);

    /* Moves dragged rows into a folder row or a crumb further up; with Alt held, copies them. */
    async function moveTo(dragged: string[], destination: DriveNode, copy = false) {
        const nodes = rows.filter((row) => dragged.includes(row.id) && row.id !== destination.id);
        if (!nodes.length || movingByDrag || !capsOf(nodes)[copy ? 'copy' : 'change']) return;
        const refused = refuseWrite(destination);
        if (refused) {
            toast.add({ type: 'error', title: 'Couldn’t move', description: refused });
            return;
        }
        setMovingByDrag(true);
        const where =
            destination.parentId === null ? displayName(destination) : `“${destination.name}”`;
        let moved = 0;
        const here = sessionNow();
        try {
            if (copy) {
                const made = await copyRun(`Copying ${whatIn(nodes)}`, (went, room) =>
                    copyInto(
                        queryClient,
                        nodes,
                        destination,
                        (done) => {
                            moved = done;
                            went(done);
                        },
                        undefined,
                        undefined,
                        room,
                    ),
                );
                if (made === null) return;
                cue('close');
                toast.add({
                    type: 'success',
                    title:
                        nodes.length === 1 && nodes[0]!.kind === 'file'
                            ? `“${nodes[0]!.name}” copied to ${where}`
                            : `${moved} items copied to ${where}`,
                });
                return;
            }
            const done: DriveNode[] = [];
            for (const node of nodes) {
                done.push(await clientFor(node.workspaceId).move(node, destination));
                moved++;
            }
            const origin = folder;
            cue('close');
            toast.add({
                type: 'success',
                title:
                    moved === 1
                        ? `“${nodes[0]!.name}” moved to ${where}`
                        : `${moved} items moved to ${where}`,
                timeout: 8_000,
                actionProps: origin
                    ? { children: 'Undo', onClick: () => void moveBack(done, origin) }
                    : undefined,
            });
        } catch (error) {
            const ended = afterWait(error, here, () => ({ went: moved, of: copiesOf(nodes) }));
            if (ended === '') return;
            cue('error');
            toast.add({
                type: 'error',
                title: copy ? 'Couldn’t copy' : 'Couldn’t move',
                description: ended ?? driveError(error),
            });
        } finally {
            setMovingByDrag(false);
            await invalidateFolders(queryClient, folderId, destination.id);
        }
    }
    /* The Undo on a move made by dragging: everything goes back where it came from. */
    async function moveBack(nodes: DriveNode[], origin: DriveNode) {
        let back = 0;
        try {
            for (const node of nodes) {
                await clientFor(node.workspaceId).move(node, origin);
                back++;
            }
            cue('success');
            toast.add({
                type: 'success',
                title: back === 1 ? `“${nodes[0]!.name}” is back` : `${back} items are back`,
            });
        } catch (error) {
            cue('error');
            toast.add({
                type: 'error',
                title: back === 0 ? 'Couldn’t move it back' : `${back} of ${nodes.length} are back`,
                description: driveError(error),
            });
        } finally {
            await invalidateFolders(queryClient, origin.id, ...nodes.map((node) => node.parentId));
        }
    }
    /*
     * A folder in the path, dragged onto a crumb further up: the folder moves there,
     * with everything in it. The page stays where it is, since a folder's address is
     * its id, and the path redraws around it.
     */
    async function moveCrumb(id: string, destination: DriveNode) {
        const node = crumbs.find((crumb) => crumb.id === id);
        if (!node || movingByDrag || !capsOf([node]).change) return;
        const refused = refuseWrite(destination);
        if (refused) {
            toast.add({ type: 'error', title: 'Couldn’t move', description: refused });
            return;
        }
        setMovingByDrag(true);
        const where =
            destination.parentId === null ? displayName(destination) : `“${destination.name}”`;
        try {
            await clientFor(node.workspaceId).move(node, destination);
            cue('close');
            toast.add({ type: 'success', title: `“${node.name}” moved to ${where}` });
        } catch (error) {
            cue('error');
            toast.add({ type: 'error', title: 'Couldn’t move', description: driveError(error) });
        } finally {
            setMovingByDrag(false);
            await invalidateFolders(queryClient, folderId, node.parentId, destination.id);
        }
    }
    // Rows drag as themselves, or as the whole selection when they are part of it.
    // Folder rows and crumbs further up take the drop; the current folder does not.
    /* Whether a folder takes what is dropped on it: one further up the path by the share over it. */
    const takes = (destination: DriveNode) => {
        const at = crumbs.findIndex((crumb) => crumb.id === destination.id);
        if (at < 0) return capsOf([destination]).add;
        const above = sharedRoles(mounts ?? [], crumbs.slice(0, at + 1).reverse());
        return folderCapabilities(placeOf({ ...scope, ...above }, destination)).add;
    };
    /*
     * Whether an item drags: to move it, or, one that may only be read, to copy it with Alt while
     * something here takes a copy, looked for once a listing rather than at every selection.
     */
    const { family: inFamily, editor, besideIt } = scope;
    const copyLands = useMemo(
        () =>
            [...crumbs.slice(0, -1), ...rows].some(
                (other) => other.kind === 'folder' && takes(other),
            ),
        // What `takes` reads; the family's own state by its values, as `scope` is made each time.
        // eslint-disable-next-line react-hooks/exhaustive-deps
        [crumbs, rows, mounts, workspaceId, editor, besideIt, inFamily?.writable, waiting],
    );
    const moves = (node: DriveNode) => {
        const may = capsOf([node]);
        return may.change || (may.copy && copyLands);
    };
    const dragState = useRef({ selected, select, moveTo, moveCrumb, rows, crumbs, takes });
    useEffect(() => {
        dragState.current = { selected, select, moveTo, moveCrumb, rows, crumbs, takes };
    });
    /* A drop target for a folder row or a crumb; `destination` reads the folder as it is now. */
    const [dropTarget] = useState(
        () => (element: HTMLElement, destination: () => DriveNode | undefined) =>
            dropTargetForElements({
                element,
                canDrop: ({ source }) => {
                    const folder = destination();
                    // One nothing may be added to (shared to view, a family's read here) is no target.
                    if (!folder || !dragState.current.takes(folder)) return false;
                    if (source.data.type === 'drive-crumb') {
                        // Only upward, and past its own parent: anything else is where it already is, or inside itself.
                        const path = dragState.current.crumbs;
                        const from = path.findIndex((crumb) => crumb.id === source.data.id);
                        const to = path.findIndex((crumb) => crumb.id === folder.id);
                        return to >= 0 && from > 0 && to < from - 1;
                    }
                    return (
                        source.data.type === 'drive-nodes' &&
                        !(source.data.ids as string[]).includes(folder.id)
                    );
                },
                onDragEnter: () => setDropOver(destination()?.id ?? null),
                onDragLeave: () => setDropOver(null),
                onDrop: ({ source, location }) => {
                    setDropOver(null);
                    const folder = destination();
                    if (!folder) return;
                    if (source.data.type === 'drive-crumb') {
                        void dragState.current.moveCrumb(source.data.id as string, folder);
                        return;
                    }
                    void dragState.current.moveTo(
                        source.data.ids as string[],
                        folder,
                        location.current.input.altKey,
                    );
                },
            }),
    );
    /*
     * Each drawn row registers itself as it is drawn and lets go as it leaves, through a ref
     * kept per item, so a long list registers only the rows on screen. The handlers read the
     * latest rows and selection, so a refetch mid-drag (new objects for the same items)
     * never tears a row's handlers down, which would cancel the drag.
     */
    const rowRefs = useRef(new Map<string, (element: HTMLElement | null) => (() => void) | void>());
    const [dragRef] = useState(() => (node: DriveNode, moves: boolean) => {
        const key = `${node.kind}:${node.id}:${moves}`;
        let ref = rowRefs.current.get(key);
        if (!ref) {
            const id = node.id;
            const folder = node.kind === 'folder';
            ref = (element) => {
                if (!element) return;
                const dragged = () =>
                    dragState.current.selected.has(id) ? [...dragState.current.selected] : [id];
                return combine(
                    moves
                        ? draggable({
                              element,
                              getInitialData: () => ({ type: 'drive-nodes', ids: dragged() }),
                              onGenerateDragPreview: ({ nativeSetDragImage }) =>
                                  disableNativeDragPreview({ nativeSetDragImage }),
                              onDragStart: () => {
                                  if (!dragState.current.selected.has(id))
                                      dragState.current.select(id);
                              },
                          })
                        : () => {},
                    folder
                        ? dropTarget(element, () =>
                              dragState.current.rows.find((row) => row.id === id),
                          )
                        : () => {},
                );
            };
            rowRefs.current.set(key, ref);
        }
        return ref;
    });
    /* The rows' callbacks, read from the latest render when called. */
    const latestCalls = useRef({ select, toggle, open, markOpened });
    useEffect(() => {
        latestCalls.current = { select, toggle, open, markOpened };
    });
    const [itemCalls] = useState<ItemCalls>(() => ({
        select: (id, event) => latestCalls.current.select(id, event),
        toggle: (id) => latestCalls.current.toggle(id),
        open: (node) => latestCalls.current.open(node),
        opened: (node) => latestCalls.current.markOpened(node),
        tag: (node) => setTagging([node]),
        dragRef,
    }));
    /*
     * The crumbs register again whenever the path changes, but not during a drag: tearing
     * the handlers down then cancels the drag, so the drop lands on nothing. The handlers
     * catch up once the drag ends.
     */
    const [dragging, setDragging] = useState(false);
    const registered = useRef<(() => void) | null>(null);
    const barWords = useBarWords();
    useEffect(() => () => registered.current?.(), []);
    useEffect(() => {
        if (dragging) return;
        registered.current?.();
        registered.current = null;
        const root = dropRef.current;
        if (!root) return;
        const cleanups: (() => void)[] = [];
        for (const element of root.querySelectorAll<HTMLElement>('[data-crumb-id]')) {
            const id = element.dataset.crumbId;
            if (crumbs.some((crumb) => crumb.id === id))
                cleanups.push(
                    dropTarget(element, () =>
                        dragState.current.crumbs.find((crumb) => crumb.id === id),
                    ),
                );
        }
        // Every folder in the path but the top one can be picked up, the open folder included.
        const sources: { element: HTMLElement; id: string; canDrag?: () => boolean }[] = [
            ...root.querySelectorAll<HTMLElement>('[data-crumb-drag]'),
        ].map((element) => ({ element, id: element.dataset.crumbDrag! }));
        // In a narrow window the open folder's name is the top bar's. It can be picked up only while
        // a folder it could move to is drawn: narrower still, they are all in the "…" menu.
        const open = root.querySelector<HTMLElement>('h1[data-crumb-drag]');
        if (open && barWords) {
            const parent = crumbs.at(-2)?.id;
            sources.push({
                element: barWords,
                id: open.dataset.crumbDrag!,
                canDrag: () =>
                    [...root.querySelectorAll<HTMLElement>('[data-crumb-id]')].some(
                        (crumb) =>
                            crumb.dataset.crumbId !== parent && crumb.getClientRects().length > 0,
                    ),
            });
        }
        for (const { element, id, canDrag } of sources) {
            cleanups.push(
                draggable({
                    element,
                    canDrag,
                    getInitialData: () => ({ type: 'drive-crumb', id }),
                    onGenerateDragPreview: ({ nativeSetDragImage }) =>
                        disableNativeDragPreview({ nativeSetDragImage }),
                }),
            );
        }
        registered.current = combine(...cleanups);
    }, [crumbs, dragging, dropTarget, barWords]);

    /* The card that follows the pointer while rows or a crumb are dragged, in place of the browser's snapshot. */
    const [ghost, setGhost] = useState<{
        x: number;
        y: number;
        /* What was picked up, as it was then: a move that lands mid-animation leaves the card whole. */
        nodes: DriveNode[];
        copy: boolean;
        /* Where the card goes on a drop: the centre of the target folder's mark. */
        landing?: { x: number; y: number };
    } | null>(null);
    /* The row a drag picked up: kept drawn while the list scrolls under the drag. */
    const [dragFrom, setDragFrom] = useState<string | null>(null);
    // The rows and crumbs as last drawn, for the monitor, which is set up once.
    const shown = useRef<DriveNode[]>([]);
    useEffect(() => {
        shown.current = [...rows, ...crumbs];
    }, [rows, crumbs]);
    // A drop's landing, cancelled by the next drag so it never clears that one's card.
    const landingTimer = useRef<number | undefined>(undefined);
    useEffect(() => {
        const stop = monitorForElements({
            canMonitor: ({ source }) =>
                source.data.type === 'drive-nodes' || source.data.type === 'drive-crumb',
            onDragStart: ({ source, location }) => {
                window.clearTimeout(landingTimer.current);
                setDragging(true);
                setDragFrom(
                    source.data.type === 'drive-nodes'
                        ? (source.element.dataset.nodeId ?? null)
                        : null,
                );
                const ids =
                    source.data.type === 'drive-crumb'
                        ? [source.data.id as string]
                        : (source.data.ids as string[]);
                setGhost({
                    x: location.current.input.clientX,
                    y: location.current.input.clientY,
                    nodes: shown.current.filter(
                        (node, index, all) =>
                            ids.includes(node.id) &&
                            all.findIndex((other) => other.id === node.id) === index,
                    ),
                    copy: source.data.type === 'drive-nodes' && location.current.input.altKey,
                });
            },
            onDrag: ({ source, location }) =>
                setGhost((current) =>
                    current
                        ? {
                              ...current,
                              x: location.current.input.clientX,
                              y: location.current.input.clientY,
                              copy:
                                  source.data.type === 'drive-nodes' &&
                                  location.current.input.altKey,
                          }
                        : current,
                ),
            onDrop: ({ location }) => {
                setDragging(false);
                setDragFrom(null);
                // Dropped on a folder, the card shrinks into its mark and goes; cancelled,
                // or under reduced motion, it goes at once.
                const target = location.current.dropTargets[0]?.element;
                const calm = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
                if (!target || calm) {
                    setGhost(null);
                    return;
                }
                // A row's mark, a tile's face, or the crumb itself.
                const mark =
                    target.querySelector('[data-row-thumb] > *, [data-tile-face]') ?? target;
                const rect = mark.getBoundingClientRect();
                setGhost((current) =>
                    current
                        ? {
                              ...current,
                              landing: {
                                  x: rect.left + rect.width / 2,
                                  y: rect.top + rect.height / 2,
                              },
                          }
                        : current,
                );
                landingTimer.current = window.setTimeout(() => setGhost(null), LANDING_MS);
            },
        });
        return () => {
            stop();
            window.clearTimeout(landingTimer.current);
        };
    }, []);
    const ghostNodes = ghost?.nodes ?? [];
    const ghostTarget = dropOver
        ? [...rows, ...crumbs].find((node) => node.id === dropOver)
        : undefined;
    // Rows that arrive while the folder is on screen enter; those it opens with are there at once,
    // as is the server's row for one drawn pending (lib/drive/entrance.ts).
    const isEntering = useEntrance(listing.data ? rows : null, pendingRows, fromDevice);
    const held = useMemo(() => new Set(ghost?.nodes.map((node) => node.id)), [ghost?.nodes]);
    /* What a row or tile shows of the list's state; plain values, so unchanged rows skip rendering. */
    const itemState = (node: DriveNode, index: number) => ({
        node,
        index,
        pending: isPendingRow(node.id),
        moves: moves(node),
        selected: selected.has(node.id),
        focusShown: focusShown(node.id),
        revealed: coarse && selecting,
        entering: isEntering(node.id),
        dragging: held.has(node.id),
        dropOver: dropOver === node.id,
        rootId,
        groupId: area?.groupId ?? null,
        folderId,
        calls: itemCalls,
    });
    /*
     * One right-click menu for the whole list: a row's when the click was on a row, the
     * space's otherwise. It reads which from where the press began, before it opens.
     */
    const [menuFor, setMenuFor] = useState<string | null>(null);
    const menuNode = menuFor ? (rows.find((row) => row.id === menuFor) ?? null) : null;
    // A row's menu closes when the row leaves the list (trashed or moved elsewhere), rather than
    // turning into the space's menu under a pointer on its way to Move to Trash.
    const [contextOpen, setContextOpen] = useState(false);
    const rowGone = menuFor !== null && menuNode === null;
    if (rowGone && contextOpen) setContextOpen(false);
    const aimMenu = (event: SyntheticEvent) => {
        const target = event.target instanceof Element ? event.target : null;
        const found = target?.closest<HTMLElement>('[data-node-id]')?.dataset.nodeId ?? null;
        // A pending row has no menu of its own: the space's opens.
        const id = found && !isPendingRow(found) ? found : null;
        setMenuFor(id);
        return id;
    };
    /* A right-click on a row outside the selection selects it, so the menu acts on that row. */
    const aimRowMenu = (event: SyntheticEvent) => {
        const id = aimMenu(event);
        if (id && !selected.has(id)) select(id);
    };
    const moreMenu = useNodeMenuHandle();
    /* The row whose ⋯ menu is open: kept drawn, so the menu keeps its anchor and its way back. */
    const [moreFor, setMoreFor] = useState<string | null>(null);
    /*
     * Rows drawn wherever the list is scrolled: the one the arrows are on, the one holding the
     * keys, the one being dragged, the one whose ⋯ menu is open, and the one being renamed
     * (the dialog gives the keys back to it, wherever the list has scrolled meanwhile).
     */
    const keep = [focused, holding, dragFrom, moreFor, renaming?.id].flatMap((id) => {
        const index = id ? drawnIds.indexOf(id) : -1;
        return index >= 0 ? [index] : [];
    });
    /* What the list holds in place as Info opens or closes: the item picked, or the last of several. */
    const beside = {
        open: wide && detailsOpen,
        picked: single?.id ?? (focused && selected.has(focused) ? focused : null),
    };

    const actions: NodeActions = {
        onOpen: open,
        onDownload: download,
        onRename: setRenaming,
        onMove: setMoving,
        onCopy: setCopying,
        onVersions: setVersionsOf,
        onInfo: showInfo,
        onTags: (nodes) => setTagging(nodes),
        onShare: setSharing,
        onSaveCopy: (nodes) => void saveToMyDrive(nodes),
        onReport: setReporting,
        onTrash: (nodes) => void trash(nodes),
        onImagesPdf: setPdfImages,
        onConvertImages: setConverting,
        onPdfPages: setPdfPages,
        onExtract: setExtracting,
        onCompress: setCompressing,
    };
    /*
     * A node's menu: its own actions, or the selection's when it is part of one. A family
     * folder's items are copied and tagged within it (judged by the family) but not shared or
     * reported from here, and nothing in one is changed while this device may not write there.
     */
    function entriesFor(node: DriveNode) {
        const isSelected = selected.has(node.id);
        const targets = isSelected && selection.length > 1 ? selection : [node];
        const may = capsOf(targets);
        return nodeEntries(node, targets, {
            ...actions,
            onTags: may.tags ? actions.onTags : null,
            onShare: may.share ? actions.onShare : null,
            onSaveCopy: may.saveCopy ? actions.onSaveCopy : null,
            onReport: may.report || mayReport(targets) ? actions.onReport : null,
            onCopy: may.copy ? actions.onCopy : null,
            onRename: may.change ? actions.onRename : null,
            onMove: may.change ? actions.onMove : null,
            onTrash: may.change ? actions.onTrash : null,
            onColour: may.change ? setColouring : null,
            onVersions: may.versions ? actions.onVersions : null,
            // A result is a new file here: only where files may be added.
            onImagesPdf: may.tools && thisFolder.tools ? actions.onImagesPdf : null,
            onConvertImages: may.tools && thisFolder.tools ? actions.onConvertImages : null,
            onPdfPages: may.tools && thisFolder.tools ? actions.onPdfPages : null,
            onExtract: may.tools && thisFolder.tools ? actions.onExtract : null,
            onCompress: may.tools && thisFolder.tools ? actions.onCompress : null,
        });
    }

    const contents = (
        <div
            ref={listRef}
            inert={fromDevice}
            aria-busy={fromDevice || undefined}
            className={cn('relative flex flex-[1_0_auto] flex-col', marquee && 'select-none')}
        >
            <MarqueeBox ref={marqueeRef} />
            {ghost && ghostNodes.length > 0 && (
                <DragCard
                    x={ghost.x}
                    y={ghost.y}
                    nodes={ghostNodes}
                    copy={ghost.copy}
                    target={ghostTarget ? crumbName(ghostTarget) : null}
                    landing={ghost.landing}
                />
            )}
            <div className="flex shrink-0 items-center justify-between gap-3 px-5 pt-1 pb-3 sm:gap-6 sm:px-8 sm:pb-4">
                <div className="flex min-w-0 items-center gap-3">
                    <FolderPath
                        crumbs={crumbs}
                        title={title}
                        shared={shared}
                        here={here}
                        area={area}
                        workspaceId={workspaceId}
                        dropOver={dropOver}
                        crumbName={crumbName}
                    />
                    {/* Beside the path where there is room for both; narrower, the banner below says it. */}
                    {openTo && inheritedFrom && (
                        <AccessMarker
                            access={openTo}
                            family={area?.family}
                            via={
                                inheritedFrom.id === folder?.id || sharedPath.length > 1
                                    ? null
                                    : crumbName(inheritedFrom)
                            }
                            onOpen={manageAccess ?? (() => setInfoOf(inheritedFrom))}
                            className="max-lg:hidden"
                        />
                    )}
                </div>
                <div className="flex shrink-0 items-center gap-1">
                    {/* Nothing to sort or see another way in an empty folder, or one that couldn’t open. */}
                    {!empty && !lost && (!listing.isError || listing.data) && (
                        <>
                            <SortMenu
                                order={order}
                                onOrder={setOrder}
                                open={sortMenuOpen}
                                onOpenChange={setSortMenuOpen}
                            />
                            {/* The other way to see the folder: one button, named by what it does. */}
                            <Button
                                variant="ghost"
                                size="icon"
                                aria-label={view === 'list' ? 'Show as grid' : 'Show as list'}
                                title={view === 'list' ? 'Show as grid' : 'Show as list'}
                                onClick={() => setView(view === 'list' ? 'grid' : 'list')}
                                className="text-muted-foreground hover:text-foreground"
                            >
                                {view === 'list' ? (
                                    <LayoutGridIcon aria-hidden="true" />
                                ) : (
                                    <ListIcon aria-hidden="true" />
                                )}
                            </Button>
                        </>
                    )}
                    {/* An empty folder's own buttons add to it. */}
                    {mayAdd && !empty && (!listing.isError || folder) && (
                        <div className="contents" inert={!canAdd || !folder}>
                            <AddMenu
                                picker={picker}
                                onNewFolder={thisFolder.makeFolder ? () => setCreating(true) : null}
                            />
                        </div>
                    )}
                    {folder && <UploadInputs folder={folder} known={rows} handle={picker} />}
                </div>
            </div>
            {openTo && (
                <div className="lg:hidden">
                    <AccessBanner
                        text={accessSentence(openTo, area?.family)}
                        action={manageAccess && 'Manage access'}
                        onAction={manageAccess}
                    />
                </div>
            )}
            {area && <AreaNotice area={area} waiting={waiting} />}
            {!shared && <ArrivalsLine folderId={folderId} />}
            {sharedBy && (
                <AccessBanner
                    text={`Shared by ${sharedBy.granter.name}. You can ${
                        sharedBy.role === 'editor' ? 'view, add and change' : 'view and download'
                    } what’s inside.`}
                />
            )}
            {/* Always there in the grid, the same height, so selecting never moves the tiles. */}
            {view === 'grid' && listing.isPending && <div className="h-8 shrink-0" />}
            {view === 'grid' && rows.length > 0 && (
                <div className="flex h-8 shrink-0 items-center gap-3 px-5 text-[13px] text-muted-foreground tabular-nums sm:px-8">
                    {selecting
                        ? `${selection.length} of ${rows.length} selected`
                        : `${rows.length} ${rows.length === 1 ? 'item' : 'items'}`}
                    <button
                        type="button"
                        onClick={allSelected ? clear : selectAll}
                        className="cursor-pointer font-semibold text-primary underline underline-offset-2 hover:text-primary-hover"
                    >
                        {allSelected ? 'Deselect all' : 'Select all'}
                    </button>
                </div>
            )}

            <div className="flex min-h-0 flex-1">
                {/* The space itself has a menu too: what you can do here, without a selection. */}
                <ContextMenu open={contextOpen && !rowGone} onOpenChange={setContextOpen}>
                    <ContextMenuTrigger
                        render={<div />}
                        ref={setListBox}
                        className="flex min-h-0 min-w-0 flex-1 flex-col"
                        onContextMenuCapture={aimRowMenu}
                        onTouchStartCapture={aimMenu}
                    >
                        {(listing.isError || lost) && (
                            <EmptyState
                                icon={FolderXIcon}
                                title="This folder couldn’t be opened"
                                body={ended ? SHARE_ENDED : driveError(listing.error)}
                            >
                                <Button onClick={() => void listing.refetch()}>
                                    <RotateCcwIcon />
                                    Try again
                                </Button>
                            </EmptyState>
                        )}
                        {empty && (
                            <EmptyState
                                icon={FolderOpenIcon}
                                title="Nothing here yet"
                                // A finger can't drop files.
                                body={mayAdd && !coarse && DROP_HINT}
                            >
                                {mayAdd && (
                                    <AddFirst
                                        picker={picker}
                                        onNewFolder={
                                            thisFolder.makeFolder ? () => setCreating(true) : null
                                        }
                                    />
                                )}
                            </EmptyState>
                        )}
                        {/* The column heads are there before the rows, which then only take their place under them. */}
                        {(listing.isPending || drawn.length > 0) && view === 'list' && (
                            <table
                                ref={setTable}
                                aria-label={`Contents of ${title || 'folder'}`}
                                aria-multiselectable="true"
                                // Only the rows near the screen are drawn: the count says how many there are.
                                aria-rowcount={listing.data ? drawn.length + 1 : undefined}
                                className="w-full table-fixed border-collapse"
                            >
                                <thead>
                                    <tr aria-rowindex={1} className="h-10 border-b border-rule">
                                        <th
                                            scope="col"
                                            // While the sorted column is hidden, its order is said here.
                                            aria-sort={
                                                sortHidden
                                                    ? ariaSort(order, order.key)
                                                    : ariaSort(order, 'name')
                                            }
                                            className="pl-5 text-left sm:pl-8"
                                        >
                                            <span className="flex items-center gap-3 md:gap-4">
                                                <span className="w-8 shrink-0 md:w-10" />
                                                {/* Kind has no column: it is said right after Name, and reversed there. */}
                                                <span className="flex items-center gap-1.5">
                                                    <SortButton
                                                        label="Name"
                                                        {...sortProps(order, 'name', setOrder)}
                                                    />
                                                    {order.key === 'kind' && (
                                                        <>
                                                            <span
                                                                aria-hidden="true"
                                                                className="text-xs font-semibold text-muted-foreground"
                                                            >
                                                                ·
                                                            </span>
                                                            <SortButton
                                                                label="Kind"
                                                                {...sortProps(
                                                                    order,
                                                                    'kind',
                                                                    setOrder,
                                                                )}
                                                            />
                                                        </>
                                                    )}
                                                </span>
                                                {sortHidden &&
                                                    sortColumn &&
                                                    sortColumn !== 'kind' && (
                                                        <span className="ml-auto pr-2">
                                                            <HiddenSortToggle
                                                                label={SORT_WORDS[sortColumn].by}
                                                                ascending={order.ascending}
                                                                order={sortDirection(order)}
                                                                onClick={() =>
                                                                    setOrder({
                                                                        key: sortColumn,
                                                                        ascending: !order.ascending,
                                                                    })
                                                                }
                                                            />
                                                        </span>
                                                    )}
                                            </span>
                                        </th>
                                        {showAccess && (
                                            <th
                                                scope="col"
                                                className={cn(
                                                    columns.access,
                                                    'w-44 text-left text-xs font-semibold text-muted-foreground',
                                                )}
                                            >
                                                Shared with
                                            </th>
                                        )}
                                        <th
                                            scope="col"
                                            data-column="modified"
                                            aria-sort={ariaSort(order, 'modified')}
                                            className={cn(changedColumn, 'w-40 text-left')}
                                        >
                                            <SortButton
                                                label="Changed"
                                                {...sortProps(order, 'modified', setOrder)}
                                            />
                                        </th>
                                        <th
                                            scope="col"
                                            data-column="size"
                                            aria-sort={ariaSort(order, 'size')}
                                            className={cn(sizeColumn, 'w-28 pr-2 text-right')}
                                        >
                                            <SortButton
                                                label="Size"
                                                align="end"
                                                {...sortProps(order, 'size', setOrder)}
                                            />
                                        </th>
                                        <th scope="col" className="w-14 pr-3 sm:w-16 sm:pr-5">
                                            <span className="sr-only">More</span>
                                        </th>
                                    </tr>
                                </thead>
                                {listing.data && (
                                    <VirtualTableBody
                                        ids={drawnIds}
                                        estimate={57}
                                        keep={keep}
                                        beside={beside}
                                        itemsIn={itemsIn}
                                        row={(index) => {
                                            const node = drawn[index]!;
                                            return (
                                                <ListRow
                                                    key={node.id}
                                                    {...itemState(node, index)}
                                                    mobile={mobile}
                                                    registry={registry}
                                                    tagsIn={tagsIn}
                                                    canTag={capsOf([node]).tags}
                                                    access={access.get(node.id)}
                                                    inherited={inheritedFrom !== null}
                                                    accessAlone={area?.family}
                                                    accessColumn={
                                                        showAccess ? columns.access : null
                                                    }
                                                    changedColumn={changedColumn}
                                                    sizeColumn={sizeColumn}
                                                    tagsClass={columns.tags}
                                                    menu={moreMenu}
                                                />
                                            );
                                        }}
                                    />
                                )}
                            </table>
                        )}
                        {listing.isPending &&
                            (view === 'list' ? (
                                <SkeletonRows since={since} />
                            ) : (
                                <SkeletonGrid since={since} />
                            ))}
                        {drawn.length > 0 && view === 'grid' && (
                            <VirtualGrid
                                aria-label={`Contents of ${title || 'folder'}`}
                                className={GRID}
                                ids={drawnIds}
                                keep={keep}
                                beside={beside}
                                itemsIn={itemsIn}
                                tile={(index) => {
                                    const node = drawn[index]!;
                                    return (
                                        <GridTile
                                            key={node.id}
                                            {...itemState(node, index)}
                                            count={drawn.length}
                                        />
                                    );
                                }}
                            />
                        )}
                    </ContextMenuTrigger>
                    <ContextMenuContent className={menuFor ? 'w-60' : undefined}>
                        {menuFor ? (
                            // Empty for the moment it fades out after its row has gone.
                            menuNode && (
                                // oxlint-disable-next-line react/refs -- nodeEntries only wraps the actions into onSelect closures; the refs they touch are read when an entry is chosen
                                <NodeContextMenuItems entries={entriesFor(menuNode)} />
                            )
                        ) : (
                            <>
                                {canAdd && (
                                    <>
                                        <ContextMenuItem
                                            disabled={!canMakeFolder}
                                            onClick={() => setCreating(true)}
                                        >
                                            <FolderPlusIcon aria-hidden="true" />
                                            New folder
                                            <ContextMenuShortcut>
                                                {keyLabel('Shift')}N
                                            </ContextMenuShortcut>
                                        </ContextMenuItem>
                                        <ContextMenuItem
                                            onClick={() => picker.current?.pickFiles()}
                                        >
                                            <FileUpIcon aria-hidden="true" />
                                            Upload files
                                        </ContextMenuItem>
                                        <ContextMenuItem
                                            onClick={() => picker.current?.pickFolder()}
                                        >
                                            <FolderUpIcon aria-hidden="true" />
                                            Upload folder
                                        </ContextMenuItem>
                                        <ContextMenuSeparator />
                                    </>
                                )}
                                <ContextMenuItem disabled={!rows.length} onClick={selectAll}>
                                    <ListChecksIcon aria-hidden="true" />
                                    Select all
                                    <ContextMenuShortcut>{keyLabel('Mod')}A</ContextMenuShortcut>
                                </ContextMenuItem>
                            </>
                        )}
                    </ContextMenuContent>
                </ContextMenu>
                <SharedNodeMenu
                    handle={moreMenu}
                    onRow={setMoreFor}
                    entriesFor={(id) => {
                        const node = rows.find((row) => row.id === id);
                        return node ? entriesFor(node) : null;
                    }}
                />
                {wide && detailsOpen && (
                    <DetailsPanel
                        node={single}
                        location={crumbs.map(crumbName).join(' / ')}
                        onTags={
                            single && capsOf([single]).tags
                                ? (node) => setTagging([node])
                                : undefined
                        }
                        onShare={single && capsOf([single]).share ? setSharing : undefined}
                        inherited={inheritedFrom !== null}
                        onClose={() => setDetailsOpen(false)}
                    />
                )}
            </div>

            {selecting && (
                <NodeSelectionBar
                    selection={selection}
                    allSelected={allSelected}
                    trashing={trashing}
                    infoOpen={wide && detailsOpen}
                    onShare={can.share ? setSharing : null}
                    onDownload={() => download(selection)}
                    onMove={can.change ? () => setMoving(selection) : null}
                    onCopy={can.copy ? () => setCopying(selection) : null}
                    onRename={can.change ? setRenaming : null}
                    onTags={can.tags ? () => setTagging(selection) : null}
                    onTrash={can.change ? () => void trash(selection) : null}
                    onVersions={can.versions ? setVersionsOf : null}
                    onInfo={toggleInfo}
                    onSelectAll={selectAll}
                    onClear={clear}
                    onColour={can.change ? () => setColouring(selection) : null}
                    onImagesPdf={can.tools && thisFolder.tools ? setPdfImages : null}
                    onConvertImages={can.tools && thisFolder.tools ? setConverting : null}
                    onPdfPages={can.tools && thisFolder.tools ? setPdfPages : null}
                    onExtract={can.tools && thisFolder.tools ? setExtracting : null}
                    onCompress={can.tools && thisFolder.tools ? setCompressing : null}
                />
            )}
            {folder && (
                <CreateFolderDialog parent={folder} open={creating} onOpenChange={setCreating} />
            )}
            {folder && extracting && (
                <Suspense fallback={null}>
                    <ExtractDialog
                        folder={folder}
                        archive={extracting}
                        onOpenChange={(open) => !open && setExtracting(null)}
                        onExtract={(password) => {
                            const archive = extracting;
                            clear();
                            // A lock while the engine loads drops this start before it names anything.
                            const from = toolRunRows.epoch();
                            void import('@/lib/extract/make').then(({ extractArchive }) => {
                                if (toolRunRows.epoch() !== from) return;
                                void extractArchive(queryClient, { archive, folder, password });
                            });
                        }}
                    />
                </Suspense>
            )}
            {folder && compressing && (
                <Suspense fallback={null}>
                    <CompressDialog
                        folder={folder}
                        folderTitle={folder.parentId === null ? null : folder.name}
                        nodes={compressing}
                        onOpenChange={(open) => !open && setCompressing(null)}
                        onCompress={({ walked, name }) => {
                            clear();
                            // A lock while the engine loads drops this start before it names anything.
                            const from = toolRunRows.epoch();
                            void import('@/lib/compress/make').then(({ compressSelection }) => {
                                if (toolRunRows.epoch() !== from) return;
                                void compressSelection(queryClient, {
                                    folder,
                                    folderName: crumbName(folder),
                                    walked,
                                    name,
                                });
                            });
                        }}
                    />
                </Suspense>
            )}
            {folder && pdfPages && (
                <Suspense fallback={null}>
                    <PdfPagesDialog
                        folder={folder}
                        files={pdfPages}
                        onOpenChange={(open) => !open && setPdfPages(null)}
                        onSave={(choice) => {
                            const sources = pdfPages;
                            clear();
                            // A lock while the engine loads drops this start before it names anything.
                            const from = toolRunRows.epoch();
                            void import('@/lib/pdf-tools/make').then(({ savePdfPages }) => {
                                if (toolRunRows.epoch() !== from) return;
                                void savePdfPages(queryClient, {
                                    folder,
                                    folderName: crumbName(folder),
                                    sources,
                                    ...choice,
                                });
                            });
                        }}
                    />
                </Suspense>
            )}
            {folder && converting && (
                <Suspense fallback={null}>
                    <ConvertImagesDialog
                        images={converting}
                        onOpenChange={(open) => !open && setConverting(null)}
                        onConvert={(choice) => {
                            clear();
                            // A lock while the engine loads drops this start before it names anything.
                            const from = toolRunRows.epoch();
                            void import('@/lib/images/convert').then(({ convertImages }) => {
                                if (toolRunRows.epoch() !== from) return;
                                void convertImages(queryClient, {
                                    folder,
                                    folderName: crumbName(folder),
                                    ...choice,
                                });
                            });
                        }}
                    />
                </Suspense>
            )}
            {folder && pdfImages && (
                <Suspense fallback={null}>
                    <ImagesPdfDialog
                        folder={folder}
                        images={pdfImages}
                        onOpenChange={(open) => !open && setPdfImages(null)}
                        onMake={(choice) => {
                            clear();
                            // A lock while the engine loads drops this start before it names anything.
                            const from = toolRunRows.epoch();
                            void import('@/lib/images-pdf/make').then(({ makeImagesPdf }) => {
                                if (toolRunRows.epoch() !== from) return;
                                void makeImagesPdf(queryClient, {
                                    folder,
                                    folderName: crumbName(folder),
                                    ...choice,
                                });
                            });
                        }}
                    />
                </Suspense>
            )}
            <RenameDialog
                node={renaming}
                siblings={rows}
                open={renaming !== null}
                onOpenChange={(open) => !open && setRenaming(null)}
            />
            <MoveDialog
                nodes={moving ?? []}
                rootId={topId}
                open={moving !== null}
                onOpenChange={(open) => !open && setMoving(null)}
            />
            <MoveDialog
                nodes={copying ?? []}
                rootId={thisFolder.add ? topId : rootId}
                mode="copy"
                open={copying !== null}
                onOpenChange={(open) => !open && setCopying(null)}
            />
            <VersionsDialog
                node={versionsOf}
                writable={versionsOf !== null && capsOf([versionsOf]).change}
                open={versionsOf !== null}
                onOpenChange={(open) => !open && setVersionsOf(null)}
            />
            <InfoDialog
                node={infoOf}
                location={infoLocation}
                onShare={
                    infoOf && capsOf([infoOf]).share
                        ? (node) => {
                              setInfoOf(null);
                              setSharing(node);
                          }
                        : undefined
                }
                onTags={
                    infoOf && capsOf([infoOf]).tags
                        ? (node) => {
                              setInfoOf(null);
                              setTagging([node]);
                          }
                        : undefined
                }
                inherited={inheritedFrom !== null}
                open={infoOf !== null}
                onOpenChange={(open) => !open && setInfoOf(null)}
            />
            <ShareDialog
                node={sharing}
                open={sharing !== null}
                onOpenChange={(open) => !open && setSharing(null)}
            />
            <FolderColourDialog
                nodes={colouring}
                onOpenChange={(open) => !open && setColouring(null)}
            />
            <TagDialog
                nodes={tagging ?? []}
                open={tagging !== null}
                onOpenChange={(open) => !open && setTagging(null)}
                workspaceId={tagsIn}
            />
            <ReportDialog
                node={reporting}
                via={{ share: true }}
                signedIn
                open={reporting !== null}
                onOpenChange={(open) => !open && setReporting(null)}
            />
            <Preview
                files={rows.filter((row) => row.kind === 'file')}
                current={previewing}
                onChange={(node) =>
                    ended && !node ? leaveEnded() : showPreview(node, node !== null)
                }
                onEnded={ended ? leaveEnded : lost ? STAY : undefined}
                onDownload={(node) => download([node])}
                onShare={thisFolder.share ? setSharing : undefined}
                onInfo={setInfoOf}
                // An owner, a family folder this device may write, or in someone else's folder the
                // grant nearest the file (its own, then each folder up) when that is an editor's.
                editable={(node) => capsOf([node]).edit}
                viewOnly={(node) => (area ? area.write === 'read-only' : !capsOf([node]).change)}
                access={
                    !ownAccess
                        ? undefined
                        : (node) => (
                              <AccessCell
                                  access={access.get(node.id)}
                                  inherited={inheritedFrom !== null}
                                  alone="Only you"
                              />
                          )
                }
            />
        </div>
    );
    return (
        <div ref={dropRef} className="relative flex flex-[1_0_auto] flex-col">
            {contents}
            {over && <DropNotice {...over} />}
        </div>
    );
}

/* The grid of tiles, and the placeholders standing in for them. */
const GRID =
    'grid grid-cols-2 content-start gap-2 px-3 pt-1 pb-6 sm:grid-cols-[repeat(auto-fill,minmax(10.5rem,1fr))] sm:gap-3 sm:px-6';
function SkeletonGrid({ since }: { since?: number }) {
    useHoldFirstPaint();
    const quiet = useQuiet(since);
    return (
        <output aria-label="Loading" className={GRID} style={quiet}>
            {Array.from({ length: 6 }, (_, index) => (
                <span key={index} className="flex flex-col gap-2 p-2">
                    <span className="aspect-4/3 w-full animate-pulse rounded-md bg-muted" />
                    <span className="mx-1 mt-1 h-3 w-3/5 animate-pulse rounded-full bg-muted" />
                </span>
            ))}
        </output>
    );
}

/* How long the drag card takes to shrink into a folder on a drop (styles.css [data-landing]). */
const LANDING_MS = 240;

/*
 * What is being dragged and what the drop will do, beside the pointer: the first
 * item's thumbnail on a small pile when there are several, then "Move to …" over a
 * folder or a crumb, or "Copy to …" while Alt (⌥) is held.
 */
function DragCard({
    x,
    y,
    nodes,
    copy,
    target,
    landing,
}: {
    x: number;
    y: number;
    nodes: DriveNode[];
    copy: boolean;
    target: string | null;
    landing?: { x: number; y: number };
}) {
    const first = nodes[0]!;
    // Up to three marks, fanned behind the first, so a stack looks like what it carries.
    const fan = nodes.slice(0, 3);
    const verb = copy ? 'Copy' : 'Move';
    return (
        <div
            aria-hidden="true"
            data-drag-card
            data-landing={landing ? '' : undefined}
            className="pointer-events-none fixed z-[60] flex max-w-80 items-center gap-3 rounded-xl border border-edge bg-popover py-2 pr-4 pl-2 shadow-xl"
            // The first mark's centre sits 26px into the card; landing puts it on the target's mark.
            style={{
                left: landing ? landing.x - 26 : x + 14,
                top: landing ? landing.y - 26 : y + 10,
            }}
        >
            <span className="relative h-9 shrink-0" style={{ width: 36 + (fan.length - 1) * 9 }}>
                {fan.map((node, index) => (
                    <span
                        key={node.id}
                        data-drag-mark
                        className="absolute inset-y-0 left-0 flex w-9 items-center justify-center"
                        style={{
                            zIndex: fan.length - index,
                            transform:
                                index === 0
                                    ? undefined
                                    : `translate(${index * 9}px, ${-index * 2}px) rotate(${index === 1 ? 12 : -10}deg)`,
                        }}
                    >
                        <FileMark node={node} size="list" />
                    </span>
                ))}
            </span>
            <span className="flex min-w-0 flex-col leading-tight">
                <span className="truncate text-sm font-semibold">
                    {nodes.length === 1 ? first.name : `${nodes.length} items`}
                </span>
                <span className="flex items-center gap-1 text-xs text-muted-foreground">
                    {copy && <CopyIcon className="size-3 shrink-0" aria-hidden="true" />}
                    <span className="truncate">
                        {target ? `${verb} to “${target}”` : 'Drop on a folder'}
                        {!copy && ` · hold ${keyLabel('Alt')} to copy`}
                    </span>
                </span>
            </span>
        </div>
    );
}

/*
 * The folder path is the page title: folders above are links, the folder you are in
 * is the heading. One row at every depth, so nothing moves as you go in and out of
 * folders. A deep path folds its middle into "…". Where the row is short of room
 * the folders above give it up first, down to a few letters each, and on a phone a
 * path with more than one folder above folds them all into "…", so the heading that
 * says where you are is the last thing to be cut. Crumbs take dropped rows, and every
 * folder in the path but the top one can be dragged onto a crumb further up.
 */
function FolderPath({
    crumbs,
    title,
    shared,
    here,
    area,
    workspaceId,
    dropOver,
    crumbName,
}: {
    crumbs: DriveNode[];
    title: string;
    shared: boolean;
    here: Here;
    area: FamilyArea | null;
    workspaceId: string;
    dropOver: string | null;
    crumbName: (crumb: DriveNode) => string;
}) {
    const above = crumbs.slice(0, -1);
    const current = crumbs.at(-1);
    const folded = above.length > 3 ? above.slice(1, -2) : [];
    const shown = above.length > 3 ? [above[0]!, null, ...above.slice(-2)] : above;
    const draggableCrumb = (crumb: DriveNode, index: number) =>
        index > 0 && crumb.workspaceId === workspaceId ? crumb.id : undefined;
    const crumbClass =
        '-mx-1.5 min-w-0 truncate rounded-md px-1.5 py-0.5 text-[15px] font-semibold tracking-[-0.01em] text-foreground transition-colors hover:bg-hover md:text-2xl md:tracking-[-0.02em]';
    // The "…" menus: a 44px target on touch, as every control there.
    const foldClass =
        'inline-flex shrink-0 cursor-pointer items-center justify-center pointer-coarse:min-h-11 pointer-coarse:min-w-11';
    // On a phone, two or more places above fold into one "…" menu holding them all.
    const fold = (area ? 1 : 0) + (shared ? 1 : 0) + above.length > 1;
    // Each folder above gives up its room before the heading loses a pixel, down to about three
    // letters (a mere hundred times faster still cost the heading a fraction, enough for its
    // ellipsis).
    const aboveClass = cn(
        'flex min-w-[3.25rem] shrink-[100000] items-center gap-1',
        fold && 'max-sm:hidden',
    );
    // Between two places. The last way up leads to the title, which a phone has in its top bar.
    const chevron = (last: boolean) => (
        <ChevronRightIcon
            className={cn('size-5 shrink-0 text-muted-foreground', last && 'max-md:hidden')}
            strokeWidth={2.2}
            aria-hidden="true"
        />
    );
    return (
        // On a phone the title is in the top bar: only the ways up are here, after an arrow that says so.
        <nav aria-label="Folder path" className="flex h-11 min-w-0 items-center gap-1">
            {(area || shared || above.length > 0) && (
                <ArrowUpIcon
                    className="mr-1 size-4 shrink-0 text-muted-foreground md:hidden"
                    aria-hidden="true"
                />
            )}
            {fold && (
                <span className="flex shrink-0 items-center gap-1 sm:hidden">
                    <DropdownMenu>
                        <DropdownMenuTrigger
                            aria-label="Folders above"
                            className={cn(crumbClass, foldClass)}
                        >
                            …
                        </DropdownMenuTrigger>
                        <DropdownMenuContent align="start" className="min-w-48">
                            {area && (
                                <DropdownMenuItem render={<Link to="/app/family/folders" />}>
                                    {area.family}
                                </DropdownMenuItem>
                            )}
                            {shared && (
                                <DropdownMenuItem render={<Link to="/app/shared" />}>
                                    Shared with me
                                </DropdownMenuItem>
                            )}
                            {above.map((crumb) => (
                                <DropdownMenuItem
                                    key={crumb.id}
                                    render={<Link {...folderLink(here, crumb.id)} />}
                                >
                                    {crumbName(crumb)}
                                </DropdownMenuItem>
                            ))}
                        </DropdownMenuContent>
                    </DropdownMenu>
                </span>
            )}
            {area && (
                <span className={aboveClass}>
                    <Link to="/app/family/folders" title={area.family} className={crumbClass}>
                        {area.family}
                    </Link>
                    {chevron(!shared && above.length === 0)}
                </span>
            )}
            {shared && (
                <span className={aboveClass}>
                    <Link to="/app/shared" title="Shared with me" className={crumbClass}>
                        Shared with me
                    </Link>
                    {chevron(above.length === 0)}
                </span>
            )}
            {shown.map((crumb, index) => (
                <span
                    key={crumb?.id ?? 'fold'}
                    className={
                        crumb
                            ? aboveClass
                            : cn('flex shrink-0 items-center gap-1', fold && 'max-sm:hidden')
                    }
                >
                    {crumb ? (
                        <Link
                            {...folderLink(here, crumb.id)}
                            data-crumb-id={crumb.id}
                            data-crumb-drag={draggableCrumb(crumb, crumbs.indexOf(crumb))}
                            title={crumbName(crumb)}
                            className={cn(
                                crumbClass,
                                dropOver === crumb.id &&
                                    'bg-accent text-accent-foreground outline-2 outline-solid outline-primary',
                            )}
                        >
                            {crumbName(crumb)}
                        </Link>
                    ) : (
                        <DropdownMenu>
                            <DropdownMenuTrigger
                                aria-label="More folders"
                                className={cn(crumbClass, foldClass)}
                            >
                                …
                            </DropdownMenuTrigger>
                            <DropdownMenuContent align="start" className="min-w-48">
                                {folded.map((hidden) => (
                                    <DropdownMenuItem
                                        key={hidden.id}
                                        render={<Link {...folderLink(here, hidden.id)} />}
                                    >
                                        {hidden.name}
                                    </DropdownMenuItem>
                                ))}
                            </DropdownMenuContent>
                        </DropdownMenu>
                    )}
                    {chevron(index === shown.length - 1)}
                </span>
            ))}
            <PageTitle
                aria-current="page"
                data-crumb-drag={
                    current && crumbs.length > 1 && current.workspaceId === workspaceId
                        ? current.id
                        : undefined
                }
                className="min-w-0 truncate text-xl leading-tight font-extrabold tracking-[-0.03em] sm:text-[28px]"
            >
                {title || '…'}
            </PageTitle>
        </nav>
    );
}

const SORT_STORAGE = 'hushos.folder-sort';
const sortListeners = new Set<() => void>();
/* Set by a choice this session, so the order applies even where storage is blocked. */
let sortChosen: string | null = null;

function readSort() {
    if (sortChosen !== null) return sortChosen;
    try {
        return window.localStorage.getItem(SORT_STORAGE) ?? '';
    } catch {
        return '';
    }
}

function parseSort(raw: string): SortOrder {
    try {
        const saved = JSON.parse(raw || 'null') as SortOrder | null;
        if (saved && SORT_KEYS.includes(saved.key)) return saved;
    } catch {
        /* Unreadable: the default order. */
    }
    return DEFAULT_SORT;
}

/*
 * The order folder lists use, remembered in this browser. The server snapshot is
 * the default, so the rendered markup and the first client render agree; the saved
 * order takes over right after hydration.
 */
function useSortOrder() {
    const raw = useSyncExternalStore(
        (listener) => {
            sortListeners.add(listener);
            return () => sortListeners.delete(listener);
        },
        readSort,
        () => '',
    );
    const order = useMemo(() => parseSort(raw), [raw]);
    const update = (next: SortOrder) => {
        sortChosen = JSON.stringify(next);
        try {
            window.localStorage.setItem(SORT_STORAGE, sortChosen);
        } catch {
            /* Not remembered, still applied. */
        }
        for (const listener of sortListeners) listener();
    };
    return [order, update] as const;
}

function ariaSort(order: SortOrder, key: SortKey) {
    if (order.key !== key) return undefined;
    return order.ascending ? ('ascending' as const) : ('descending' as const);
}

/*
 * Each order's words, as the phones say them: its name in the sort menu, how the Name header
 * says it while its column is hidden (Kind has none), and its two directions as a sentence
 * says them (the menu starts them with a capital).
 */
const SORT_WORDS: Record<SortKey, { label: string; by: string; up: string; down: string }> = {
    name: { label: 'Name', by: 'name', up: 'A to Z', down: 'Z to A' },
    modified: { label: 'Changed', by: 'date changed', up: 'oldest first', down: 'newest first' },
    size: { label: 'Size', by: 'size', up: 'smallest first', down: 'largest first' },
    kind: { label: 'Kind', by: 'kind', up: 'A to Z', down: 'Z to A' },
};

const sentence = (words: string) => words.charAt(0).toUpperCase() + words.slice(1);

function sortDirection(order: SortOrder) {
    const words = SORT_WORDS[order.key];
    return order.ascending ? words.up : words.down;
}

/* Picking an order again reverses it; a new one starts A to Z for names and kinds, newest and largest first otherwise. */
function nextOrder(order: SortOrder, key: SortKey): SortOrder {
    return order.key === key
        ? { key, ascending: !order.ascending }
        : { key, ascending: key === 'name' || key === 'kind' };
}

/* A column's sort state; a second click flips the direction. */
function sortProps(order: SortOrder, key: SortKey, onOrder: (order: SortOrder) => void) {
    return {
        active: order.key === key,
        ascending: order.ascending,
        onClick: () => onOrder(nextOrder(order, key)),
    };
}

/*
 * Sort by, as the phones' menu has it: every order, Kind among them, which has no column, and
 * the grid, which has no headers. The order in force is checked with its direction; picking it
 * again reverses it, and the menu stays open to show that.
 */
function SortMenu({
    order,
    onOrder,
    open,
    onOpenChange,
}: {
    order: SortOrder;
    onOrder: (order: SortOrder) => void;
    /* Held by the view, which turns its own shortcuts off while the menu is open. */
    open: boolean;
    onOpenChange: (open: boolean) => void;
}) {
    return (
        <DropdownMenu open={open} onOpenChange={onOpenChange}>
            <DropdownMenuTrigger
                render={<Button variant="ghost" size="icon" aria-label="Sort" title="Sort" />}
                className="text-muted-foreground hover:text-foreground"
            >
                <ArrowDownUpIcon aria-hidden="true" />
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" sideOffset={6} className="w-56">
                <DropdownMenuRadioGroup value={order.key} aria-label="Sort by">
                    {SORT_KEYS.map((key) => (
                        <DropdownMenuRadioItem
                            key={key}
                            value={key}
                            onClick={() => onOrder(nextOrder(order, key))}
                        >
                            {SORT_WORDS[key].label}
                            {order.key === key && (
                                <span className="ml-auto text-[13px] font-normal">
                                    {sentence(sortDirection(order))}
                                </span>
                            )}
                        </DropdownMenuRadioItem>
                    ))}
                </DropdownMenuRadioGroup>
            </DropdownMenuContent>
        </DropdownMenu>
    );
}
