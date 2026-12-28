import type { DriveNode } from '@hushos/drive/client';
import {
    CopyIcon,
    DownloadIcon,
    EllipsisIcon,
    EyeIcon,
    FileArchiveIcon,
    FileImageIcon,
    FileStackIcon,
    FolderOutputIcon,
    FileTextIcon,
    FlagIcon,
    FolderInputIcon,
    FolderPlusIcon,
    HistoryIcon,
    ImagePlusIcon,
    InfoIcon,
    ListChecksIcon,
    type LucideIcon,
    PaletteIcon,
    PencilIcon,
    Share2Icon,
    TagIcon,
    Trash2Icon,
    UserPlusIcon,
} from 'lucide-react';
import { RowMenuButton, SelectionAction, SelectionBar } from '@/components/drive/file-list';
import { keyLabel } from '@/components/drive/shortcuts';
import {
    ContextMenuContent,
    ContextMenuGroup,
    ContextMenuItem,
    ContextMenuSeparator,
    ContextMenuShortcut,
    ContextMenuSub,
    ContextMenuSubContent,
    ContextMenuSubTrigger,
} from '@/components/ui/context-menu';
import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuGroup,
    DropdownMenuItem,
    DropdownMenuSeparator,
    DropdownMenuShortcut,
    DropdownMenuSub,
    DropdownMenuSubContent,
    DropdownMenuSubTrigger,
    DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { formatBytes, nodeSize } from '@/lib/drive/drive';
import { pdfable } from '@/lib/images-pdf/limits';
import { isPdf } from '@/lib/pdf-tools/names';
import { isExtractable } from '@/lib/extract/entry';
import { Menu as MenuPrimitive } from '@base-ui/react/menu';
import { useEffect, useState, useSyncExternalStore } from 'react';

/*
 * What every list of items shares beyond selection itself: what a row's size
 * says, the row's menu (right-click and ⋯ alike), and the bar that acts on a
 * selection. Files and Home draw their rows from these, so an item offers the
 * same actions wherever it is listed.
 */

/* Whether there is room for the details panel beside the list; below this it is a dialog. */
export function useWideScreen() {
    return useSyncExternalStore(
        (onChange) => {
            const query = window.matchMedia('(min-width: 1024px)');
            query.addEventListener('change', onChange);
            return () => query.removeEventListener('change', onChange);
        },
        () => window.matchMedia('(min-width: 1024px)').matches,
        () => false,
    );
}

/* The store lost this file's bytes: the audit marked it, and the row says so instead of failing later. */
function unavailable(node: DriveNode) {
    return node.currentVersion?.objectStatus === 'missing';
}

const MISSING_HINT = 'This file is missing. Upload it again, or move it to Trash.';

/* What a row's or tile's size line says. */
export function SizeText({ node, folderWord }: { node: DriveNode; folderWord: string }) {
    if (node.kind === 'folder') return <>{folderWord}</>;
    if (unavailable(node))
        return (
            <span className="font-semibold text-destructive" title={MISSING_HINT}>
                Missing
            </span>
        );
    return <>{formatBytes(nodeSize(node))}</>;
}

export type MenuEntry = {
    label: string;
    icon: LucideIcon;
    onSelect: () => void;
    shortcut?: string;
    destructive?: boolean;
    /* A submenu: the entry opens these instead of acting itself. */
    children?: MenuEntry[];
};

export type NodeActions = {
    onOpen: (node: DriveNode) => void;
    onDownload: (nodes: DriveNode[]) => void;
    /* Rename, Move, Copy and Trash are absent where nothing may be changed (a family folder this device may not write). */
    onRename: ((node: DriveNode) => void) | null;
    onMove: ((nodes: DriveNode[]) => void) | null;
    onCopy: ((nodes: DriveNode[]) => void) | null;
    /* Versions are absent where its place offers none (a viewer's share); Info is everywhere it is passed. */
    onVersions: ((node: DriveNode) => void) | null;
    onInfo: ((node: DriveNode) => void) | null;
    /* Absent where tags are not changed from here: shared items, a read-only family folder (docs/folder-capabilities.md). */
    onTags: ((nodes: DriveNode[]) => void) | null;
    /* A folder's colour, where its record may be changed (as a rename). */
    onColour?: ((nodes: DriveNode[]) => void) | null;
    /* Absent for a node in someone else's workspace: only its owner shares it. */
    onShare: ((node: DriveNode) => void) | null;
    /* Present only for a node in someone else's workspace: a re-encrypted copy into one's own. */
    onSaveCopy: ((nodes: DriveNode[]) => void) | null;
    /* Present only for someone else's node: the operators get its key, sealed here. */
    onReport: ((node: DriveNode) => void) | null;
    onTrash: ((nodes: DriveNode[]) => void) | null;
    /* What that is called here, where it isn't "Move to Trash". */
    trashLabel?: string;
    /* Convert, then One PDF: where results may be saved into the folder these items are in. */
    onImagesPdf?: ((nodes: DriveNode[]) => void) | null;
    /* Convert, then Format or size: where results may be saved into the folder these items are in. */
    onConvertImages?: ((nodes: DriveNode[]) => void) | null;
    /* Edit pages on PDFs: where results may be saved into the folder these items are in. */
    onPdfPages?: ((nodes: DriveNode[]) => void) | null;
    /* Extract a zip into a new folder beside it: where results may be saved into its folder. */
    onExtract?: ((node: DriveNode) => void) | null;
    /* Compress a selection into a zip beside it: where results may be saved into its folder. */
    onCompress?: ((nodes: DriveNode[]) => void) | null;
};

/* Compress for any selection of files and folders not in the Trash, or null. */
export function compressEntry(
    targets: DriveNode[],
    onCompress: ((nodes: DriveNode[]) => void) | null | undefined,
): MenuEntry | null {
    if (!onCompress || targets.length === 0 || targets.some((node) => node.trashedAt)) return null;
    return { label: 'Compress', icon: FileArchiveIcon, onSelect: () => onCompress(targets) };
}

/* Extract for one zip, or null. */
export function extractEntry(
    targets: DriveNode[],
    onExtract: ((node: DriveNode) => void) | null | undefined,
): MenuEntry | null {
    const [only] = targets;
    if (!onExtract || targets.length !== 1 || !only || !isExtractable(only)) return null;
    return { label: 'Extract', icon: FolderOutputIcon, onSelect: () => onExtract(only) };
}

/* Edit pages for a selection that is all PDFs (one is edited, several are merged), or null. */
export function pdfPagesEntry(
    targets: DriveNode[],
    onPdfPages: ((nodes: DriveNode[]) => void) | null | undefined,
): MenuEntry | null {
    if (!onPdfPages || targets.length === 0 || !targets.every(isPdf)) return null;
    return { label: 'Edit pages', icon: FileStackIcon, onSelect: () => onPdfPages(targets) };
}

/* Convert's entry for a selection that is all images (JPEG, PNG, HEIC, WebP, AVIF, GIF, BMP), or null. */
export function convertEntry(
    targets: DriveNode[],
    onImagesPdf: ((nodes: DriveNode[]) => void) | null | undefined,
    onConvertImages?: ((nodes: DriveNode[]) => void) | null,
): MenuEntry | null {
    if ((!onImagesPdf && !onConvertImages) || targets.length === 0 || !targets.every(pdfable))
        return null;
    const children: MenuEntry[] = [];
    if (onConvertImages)
        children.push({
            label: 'Format or size',
            icon: FileImageIcon,
            onSelect: () => onConvertImages(targets),
        });
    if (onImagesPdf)
        children.push({
            label: 'One PDF',
            icon: FileTextIcon,
            onSelect: () => onImagesPdf(targets),
        });
    return { label: 'Convert', icon: FileImageIcon, onSelect: () => {}, children };
}

/*
 * What a row or tile's menu offers, in groups: getting at it, organising it, what
 * it is, and Trash last on its own. The same order as the phones. `targets` is
 * the selection when the node is part of it.
 */
export function nodeEntries(
    node: DriveNode,
    targets: DriveNode[],
    actions: NodeActions,
): MenuEntry[][] {
    const { onTags, onShare, onSaveCopy, onReport, onRename, onMove, onCopy, onTrash } = actions;
    const many = targets.length > 1;
    const open: MenuEntry[] = [
        {
            label: node.kind === 'folder' ? 'Open' : 'Preview',
            icon: EyeIcon,
            onSelect: () => actions.onOpen(node),
            shortcut: keyLabel('Enter'),
        },
    ];
    if (onShare && !many)
        open.push({ label: 'Share', icon: UserPlusIcon, onSelect: () => onShare(node) });
    open.push({
        label: many ? `Download ${targets.length} items` : 'Download',
        icon: DownloadIcon,
        onSelect: () => actions.onDownload(targets),
        shortcut: 'D',
    });
    if (onSaveCopy)
        open.push({
            label: 'Save a copy to My files',
            icon: FolderPlusIcon,
            onSelect: () => onSaveCopy(targets),
        });
    const convert = convertEntry(targets, actions.onImagesPdf, actions.onConvertImages);
    if (convert) open.push(convert);
    const pages = pdfPagesEntry(targets, actions.onPdfPages);
    if (pages) open.push(pages);
    const extract = extractEntry(targets, actions.onExtract);
    if (extract) open.push(extract);
    const compress = compressEntry(targets, actions.onCompress);
    if (compress) open.push(compress);
    const organise: MenuEntry[] = [];
    if (onRename && !many)
        organise.push({
            label: 'Rename',
            icon: PencilIcon,
            onSelect: () => onRename(node),
            shortcut: 'F2',
        });
    if (onMove)
        organise.push({
            label: 'Move',
            icon: FolderInputIcon,
            onSelect: () => onMove(targets),
            shortcut: 'M',
        });
    if (onCopy)
        organise.push({
            label: 'Copy',
            icon: CopyIcon,
            onSelect: () => onCopy(targets),
            shortcut: 'C',
        });
    if (onTags)
        organise.push({
            label: 'Tags',
            icon: TagIcon,
            onSelect: () => onTags(targets),
            shortcut: 'T',
        });
    if (actions.onColour && targets.every((target) => target.kind === 'folder'))
        organise.push({
            label: 'Colour',
            icon: PaletteIcon,
            onSelect: () => actions.onColour?.(targets),
        });
    const about: MenuEntry[] = [];
    const { onVersions, onInfo } = actions;
    if (!many && node.kind === 'file' && onVersions)
        about.push({
            label: 'Versions',
            icon: HistoryIcon,
            onSelect: () => onVersions(node),
        });
    if (!many && onInfo)
        about.push({
            label: 'Info',
            icon: InfoIcon,
            onSelect: () => onInfo(node),
            shortcut: 'I',
        });
    const groups = [open, organise, about];
    if (onReport && !many)
        groups.push([{ label: 'Report', icon: FlagIcon, onSelect: () => onReport(node) }]);
    if (onTrash)
        groups.push([
            {
                label: actions.trashLabel ?? 'Move to Trash',
                icon: Trash2Icon,
                onSelect: () => onTrash(targets),
                shortcut: keyLabel('Backspace'),
                destructive: true,
            },
        ]);
    return groups.filter((group) => group.length > 0);
}

/* The entries as a right-click menu's items. */
export function NodeContextMenuItems({ entries }: { entries: MenuEntry[][] }) {
    return entries.map((group, index) => (
        <ContextMenuGroup key={group[0]!.label}>
            {index > 0 && <ContextMenuSeparator />}
            {group.map((entry) =>
                entry.children ? (
                    <ContextMenuSub key={entry.label}>
                        <ContextMenuSubTrigger>
                            <entry.icon aria-hidden="true" />
                            {entry.label}
                        </ContextMenuSubTrigger>
                        <ContextMenuSubContent className="w-44">
                            {entry.children.map((child) => (
                                <ContextMenuItem key={child.label} onClick={child.onSelect}>
                                    <child.icon aria-hidden="true" />
                                    {child.label}
                                </ContextMenuItem>
                            ))}
                        </ContextMenuSubContent>
                    </ContextMenuSub>
                ) : (
                    <ContextMenuItem
                        key={entry.label}
                        variant={entry.destructive ? 'destructive' : 'default'}
                        onClick={entry.onSelect}
                    >
                        <entry.icon aria-hidden="true" />
                        {entry.label}
                        {entry.shortcut && (
                            <ContextMenuShortcut>{entry.shortcut}</ContextMenuShortcut>
                        )}
                    </ContextMenuItem>
                ),
            )}
        </ContextMenuGroup>
    ));
}

/* The same entries as a right-click menu. */
export function NodeContextMenu({ entries }: { entries: MenuEntry[][] }) {
    return (
        <ContextMenuContent className="w-60">
            <NodeContextMenuItems entries={entries} />
        </ContextMenuContent>
    );
}

function NodeMoreContent({ entries }: { entries: MenuEntry[][] }) {
    return (
        <DropdownMenuContent align="end" sideOffset={4} className="w-60">
            {entries.map((group, index) => (
                <DropdownMenuGroup key={group[0]!.label}>
                    {index > 0 && <DropdownMenuSeparator />}
                    {group.map((entry) =>
                        entry.children ? (
                            <SubmenuEntry key={entry.label} entry={entry} />
                        ) : (
                            <DropdownMenuItem
                                key={entry.label}
                                variant={entry.destructive ? 'destructive' : 'default'}
                                onClick={entry.onSelect}
                            >
                                <entry.icon aria-hidden="true" />
                                {entry.label}
                                {entry.shortcut && (
                                    <DropdownMenuShortcut>{entry.shortcut}</DropdownMenuShortcut>
                                )}
                            </DropdownMenuItem>
                        ),
                    )}
                </DropdownMenuGroup>
            ))}
        </DropdownMenuContent>
    );
}

/* An entry that opens a submenu (Convert), in a dropdown: the row's ⋯ menu or the selection bar's More. */
function SubmenuEntry({ entry, className }: { entry: MenuEntry; className?: string }) {
    return (
        <DropdownMenuSub>
            <DropdownMenuSubTrigger className={className}>
                <entry.icon aria-hidden="true" />
                {entry.label}
            </DropdownMenuSubTrigger>
            <DropdownMenuSubContent className="w-44">
                {entry.children?.map((child) => (
                    <DropdownMenuItem key={child.label} onClick={child.onSelect}>
                        <child.icon aria-hidden="true" />
                        {child.label}
                    </DropdownMenuItem>
                ))}
            </DropdownMenuSubContent>
        </DropdownMenuSub>
    );
}

/* And as the row's ⋯ button, for people who never right-click. */
export function NodeMoreMenu({
    name,
    entries,
    onOpenChange,
}: {
    name: string;
    entries: MenuEntry[][];
    /* For a page whose own shortcuts rest while the menu is open. The same function on every render. */
    onOpenChange?: (open: boolean) => void;
}) {
    const [open, setOpen] = useState(false);
    useEffect(() => {
        if (!open) return;
        onOpenChange?.(true);
        // Closed, or gone with its row, which closes it without a word.
        return () => onOpenChange?.(false);
    }, [open, onOpenChange]);
    return (
        <DropdownMenu open={open} onOpenChange={setOpen}>
            <DropdownMenuTrigger render={<RowMenuButton aria-label={`More for ${name}`} />}>
                <EllipsisIcon className="size-5" aria-hidden="true" />
            </DropdownMenuTrigger>
            <NodeMoreContent entries={entries} />
        </DropdownMenu>
    );
}

/*
 * A long list's ⋯ menus: one menu for the whole list (`SharedNodeMenu`), and on each row
 * only a button that opens it with that row's id (`NodeMoreButton`). A menu per row cost a
 * menu's state and listeners on every row, drawn or not, before anyone opened one; the
 * entries are worked out only for the row whose menu is open.
 */
export type NodeMenuHandle = MenuPrimitive.Handle<unknown>;

export function useNodeMenuHandle(): NodeMenuHandle {
    return useState(() => MenuPrimitive.createHandle<unknown>())[0];
}

export function NodeMoreButton({
    handle,
    id,
    name,
}: {
    handle: NodeMenuHandle;
    id: string;
    name: string;
}) {
    return (
        <DropdownMenuTrigger
            handle={handle}
            payload={id}
            render={<RowMenuButton aria-label={`More for ${name}`} />}
        >
            <EllipsisIcon className="size-5" aria-hidden="true" />
        </DropdownMenuTrigger>
    );
}

export function SharedNodeMenu({
    handle,
    entriesFor,
    onRow,
}: {
    handle: NodeMenuHandle;
    /* The entries for the row with this id, or null once it has left the list. */
    entriesFor: (id: string) => MenuEntry[][] | null;
    /* The row whose menu is open, and null once it has closed, for the list to keep it drawn. */
    onRow?: (id: string | null) => void;
}) {
    return (
        <DropdownMenu
            handle={handle}
            onOpenChange={(open, details) => {
                if (!open) return;
                const row = details.trigger?.closest<HTMLElement>('[data-node-id]');
                onRow?.(row?.dataset.nodeId ?? null);
            }}
            // After the closing animation, so the trigger is still there to take the focus back.
            onOpenChangeComplete={(open) => {
                if (!open) onRow?.(null);
            }}
        >
            {({ payload }) => {
                const entries = typeof payload === 'string' ? entriesFor(payload) : null;
                return entries && <NodeMoreContent entries={entries} />;
            }}
        </DropdownMenu>
    );
}

/*
 * The floating bar for a selection of items: the common actions as buttons, the
 * rest, and on a phone everything the bar has no room for, under More. An action
 * absent here is one the selection may not have (lib/drive/folder-capabilities.ts).
 */
export function NodeSelectionBar({
    selection,
    allSelected,
    trashing,
    infoOpen,
    onShare,
    onDownload,
    onMove,
    onCopy,
    onRename,
    onTags,
    onTrash,
    trashLabel,
    onAddToAlbum,
    onVersions,
    onInfo,
    onSelectAll,
    onClear,
    onSaveCopy,
    onReport,
    onColour,
    onImagesPdf,
    onConvertImages,
    onPdfPages,
    onExtract,
    onCompress,
}: {
    selection: DriveNode[];
    allSelected: boolean;
    trashing: boolean;
    /* The details panel is open beside the list, so Info puts it away. */
    infoOpen: boolean;
    onShare: ((node: DriveNode) => void) | null;
    onDownload: () => void;
    /* Absent where nothing may be changed, or (Copy) copied out, here. */
    onMove: (() => void) | null;
    onCopy: (() => void) | null;
    onRename: ((node: DriveNode) => void) | null;
    onTags: (() => void) | null;
    onTrash: (() => void) | null;
    trashLabel?: string;
    /* Only in Photos, for somebody whose family has a folder they may add to. */
    onAddToAlbum?: (() => void) | null;
    /* Absent where its place offers none (a viewer's share). */
    onVersions: ((node: DriveNode) => void) | null;
    onInfo: (() => void) | null;
    onSelectAll: () => void;
    onClear: () => void;
    /* Only for a selection of shares received (Home's From others): a copy into one's own files. */
    onSaveCopy?: ((nodes: DriveNode[]) => void) | null;
    /* Only for one item someone else shared. */
    onReport?: ((node: DriveNode) => void) | null;
    /* Absent where nothing may be changed here. */
    onColour?: (() => void) | null;
    /* Convert, then One PDF; absent where results may not be saved here. */
    onImagesPdf?: ((nodes: DriveNode[]) => void) | null;
    /* Convert, then Format or size; absent where results may not be saved here. */
    onConvertImages?: ((nodes: DriveNode[]) => void) | null;
    /* Edit pages; absent where results may not be saved here. */
    onPdfPages?: ((nodes: DriveNode[]) => void) | null;
    /* Extract; absent where results may not be saved here. */
    onExtract?: ((node: DriveNode) => void) | null;
    /* Compress; absent where results may not be saved here. */
    onCompress?: ((nodes: DriveNode[]) => void) | null;
}) {
    // Rows leave the list as each lands in the trash. The bar keeps what it was acting on until
    // the batch is done: its count and its actions (Share and Rename would appear for the last
    // one) hold still, so the centred bar never shifts or grows under the pointer.
    const key = selection.map((node) => node.id).join();
    const [held, setHeld] = useState({ key, selection });
    if (!trashing && held.key !== key) setHeld({ key, selection });
    const items = trashing ? held.selection : selection;
    const [moreOpen, setMoreOpen] = useState(false);
    const single = items.length === 1 ? items[0]! : null;
    const canColour = Boolean(onColour) && items.every((node) => node.kind === 'folder');
    const convert = convertEntry(items, onImagesPdf, onConvertImages);
    const pages = pdfPagesEntry(items, onPdfPages);
    const extract = extractEntry(items, onExtract);
    const compress = compressEntry(items, onCompress);
    /* What More holds on a wide screen: Convert, Edit pages, Colour, Versions, Info, Select all. */
    const moreWide =
        Boolean(convert) ||
        Boolean(pages) ||
        Boolean(extract) ||
        Boolean(compress) ||
        Boolean(onSaveCopy) ||
        canColour ||
        (items.length === 1 && Boolean(onInfo)) ||
        !allSelected;
    return (
        <SelectionBar label={`${items.length} selected`} onClear={onClear}>
            {onAddToAlbum && (
                <SelectionAction
                    icon={ImagePlusIcon}
                    label="Add to album"
                    disabled={trashing}
                    onClick={onAddToAlbum}
                />
            )}
            {single && onShare && (
                <SelectionAction
                    disabled={trashing}
                    icon={Share2Icon}
                    label="Share"
                    className="max-sm:hidden"
                    onClick={() => onShare(single)}
                />
            )}
            <SelectionAction
                icon={DownloadIcon}
                label="Download"
                disabled={trashing}
                onClick={onDownload}
            />
            {onMove && (
                <SelectionAction
                    icon={FolderInputIcon}
                    label="Move"
                    disabled={trashing}
                    onClick={onMove}
                />
            )}
            {onCopy && (
                <SelectionAction
                    disabled={trashing}
                    icon={CopyIcon}
                    label="Copy"
                    secondary
                    className="max-sm:hidden"
                    onClick={onCopy}
                />
            )}
            {single && onRename && (
                <SelectionAction
                    disabled={trashing}
                    icon={PencilIcon}
                    label="Rename"
                    secondary
                    className="max-sm:hidden"
                    onClick={() => onRename(single)}
                />
            )}
            {onTags && (
                <SelectionAction
                    disabled={trashing}
                    icon={TagIcon}
                    label="Tags"
                    secondary
                    className="max-sm:hidden"
                    onClick={onTags}
                />
            )}
            {onTrash && (
                <SelectionAction
                    icon={Trash2Icon}
                    label={trashLabel ?? 'Move to Trash'}
                    pending={trashing}
                    pendingLabel={trashLabel ? 'Removing' : 'Moving to Trash'}
                    onClick={onTrash}
                />
            )}
            {/* The less common actions, and on a phone every action the bar has no room for. */}
            {/* Refused, and closed, while a batch is trashing: none of it may act on items mid-way. */}
            <DropdownMenu
                open={moreOpen && !trashing}
                onOpenChange={(open) => setMoreOpen(open && !trashing)}
            >
                <DropdownMenuTrigger
                    render={
                        <SelectionAction
                            icon={EllipsisIcon}
                            label="More actions"
                            iconOnly
                            disabled={trashing}
                            // On a wide screen everything else has its own button; with
                            // nothing left to offer there, More would open empty.
                            className={moreWide ? undefined : 'sm:hidden'}
                        />
                    }
                />
                <DropdownMenuContent side="top" align="end" sideOffset={10} className="w-52">
                    {single && onShare && (
                        <DropdownMenuItem className="sm:hidden" onClick={() => onShare(single)}>
                            <Share2Icon aria-hidden="true" /> Share
                        </DropdownMenuItem>
                    )}
                    {onCopy && (
                        <DropdownMenuItem className="sm:hidden" onClick={onCopy}>
                            <CopyIcon aria-hidden="true" /> Copy
                        </DropdownMenuItem>
                    )}
                    {single && onRename && (
                        <DropdownMenuItem className="sm:hidden" onClick={() => onRename(single)}>
                            <PencilIcon aria-hidden="true" /> Rename
                        </DropdownMenuItem>
                    )}
                    {onTags && (
                        <DropdownMenuItem className="sm:hidden" onClick={onTags}>
                            <TagIcon aria-hidden="true" /> Tags
                        </DropdownMenuItem>
                    )}
                    {onSaveCopy && (
                        <DropdownMenuItem onClick={() => onSaveCopy(items)}>
                            <FolderPlusIcon aria-hidden="true" /> Save a copy to My files
                        </DropdownMenuItem>
                    )}
                    {convert && <SubmenuEntry entry={convert} />}
                    {pages && (
                        <DropdownMenuItem onClick={pages.onSelect}>
                            <FileStackIcon aria-hidden="true" /> {pages.label}
                        </DropdownMenuItem>
                    )}
                    {extract && (
                        <DropdownMenuItem onClick={extract.onSelect}>
                            <FolderOutputIcon aria-hidden="true" /> {extract.label}
                        </DropdownMenuItem>
                    )}
                    {compress && (
                        <DropdownMenuItem onClick={compress.onSelect}>
                            <FileArchiveIcon aria-hidden="true" /> {compress.label}
                        </DropdownMenuItem>
                    )}
                    {canColour && (
                        <DropdownMenuItem onClick={() => onColour?.()}>
                            <PaletteIcon aria-hidden="true" /> Colour
                        </DropdownMenuItem>
                    )}
                    {single?.kind === 'file' && onVersions && (
                        <DropdownMenuItem onClick={() => onVersions(single)}>
                            <HistoryIcon aria-hidden="true" /> Versions
                        </DropdownMenuItem>
                    )}
                    {single && onInfo && (
                        <DropdownMenuItem onClick={onInfo}>
                            <InfoIcon aria-hidden="true" />
                            {infoOpen ? 'Hide info' : 'Info'}
                        </DropdownMenuItem>
                    )}
                    {single && onReport && (
                        <DropdownMenuItem onClick={() => onReport(single)}>
                            <FlagIcon aria-hidden="true" /> Report
                        </DropdownMenuItem>
                    )}
                    {!allSelected && (
                        <DropdownMenuItem onClick={onSelectAll}>
                            <ListChecksIcon aria-hidden="true" /> Select all
                        </DropdownMenuItem>
                    )}
                </DropdownMenuContent>
            </DropdownMenu>
        </SelectionBar>
    );
}
