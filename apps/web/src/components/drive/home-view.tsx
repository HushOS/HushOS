import { audience } from '@/lib/images/who-can-open';
import { tagsOf, type DriveNode, type Tag } from '@hushos/drive/client';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useHotkey } from '@tanstack/react-hotkeys';
import { Link, useNavigate, useRouter, useSearch } from '@tanstack/react-router';
import { cn } from 'cn';
import { CheckIcon, FileUpIcon, FolderPlusIcon } from 'lucide-react';
import { lazy, Suspense, useMemo, useRef, useState, type MouseEvent } from 'react';
import { MIXED_FOLDERS } from '@/lib/images-pdf/limits';
import { MIXED_FOLDERS as MIXED_CONVERT } from '@/lib/images/limits';
import { toolRunRows } from '@/lib/drive/runs/tool-run-rows';
import {
    AccessCell,
    FamilyAccess,
    useAccessIndex,
    useAccessReady,
} from '@/components/drive/sharing/access';
import { AddMenu } from '@/components/drive/add-menu';
import { CreateFolderDialog } from '@/components/drive/dialogs/create-folder-dialog';
import { DetailsPanel } from '@/components/drive/details-panel';
import { useDrive } from '@/components/drive/drive-shell';
import {
    EmptyState,
    LIST_COLUMN,
    MarqueeBox,
    ROW_FOCUS,
    ROW_FOCUS_WITHIN,
    reveal,
    RowName,
    SelectableMark,
    SkeletonRows,
    useListSelection,
} from '@/components/drive/file-list';
import { FileMark } from '@/components/drive/file-mark';
import { InfoDialog } from '@/components/drive/dialogs/info-dialog';
import { MoveDialog } from '@/components/drive/dialogs/move-dialog';
import {
    NodeContextMenu,
    nodeEntries,
    NodeMoreMenu,
    NodeSelectionBar,
    SizeText,
    useWideScreen,
    type NodeActions,
} from '@/components/drive/node-actions';
import { Preview } from '@/components/drive/viewers/preview';
import { RenameDialog } from '@/components/drive/dialogs/rename-dialog';
import { ShareDialog } from '@/components/drive/sharing/share-dialog';
import { isTyping } from '@/components/drive/shortcuts';
import { Swatch } from '@/components/drive/tags/tag-colour';
import { TagDialog } from '@/components/drive/tags/tag-dialog';
import { TagStamps } from '@/components/drive/tags/tag-stamp';
import { UploadInputs, useDropZone, type UploadPicker } from '@/components/drive/upload-controls';
import { VersionsDialog } from '@/components/drive/dialogs/versions-dialog';
import { PageHeader } from '@/components/shared/page-header';
import { useIsMobile } from '@/hooks/use-mobile';
import { Button } from '@/components/ui/button';
import { ContextMenu, ContextMenuTrigger } from '@/components/ui/context-menu';
import { toast } from '@/components/ui/toast';
import { downloadNodes } from '@/lib/drive/transfers/downloads';
import {
    driveClient,
    driveError,
    folderQueryOptions,
    formatWhen,
    groupOfSpace,
    placeOf,
    recentEverywhere,
    refreshFolders,
    refreshSharing,
    restoreNodes,
    trashNodes,
    useCatalogueState,
    useCataloguesVersion,
} from '@/lib/drive/drive';
import { nodeTarget } from '@/lib/drive/everywhere';
import { usePaletteOpen } from '@/lib/drive/palette';
import { cue } from '@/lib/platform/sounds';
import { DESTINATION_MISMATCH, isArchiveFolder } from '@/lib/extract/entry';
import { tagsQueryOptions } from '@/lib/drive/tags';

/*
 * Home: where the app opens. What changed lately across every folder, My files'
 * and each family folder's, from the catalogues on this device, narrowed by a tag
 * (search finds things by kind: "photos"). Rows select, open and offer the same
 * menu as in a folder; a folder opens where it lives, a file opens in the viewer
 * over Home. A family folder's row opens in its family folder, where it is
 * changed, and offers only what needs no family folder's page here.
 */

const LIMIT = 50;

function folderLink(rootId: string, folderId: string) {
    return folderId === rootId
        ? ({ to: '/app/drive' } as const)
        : ({ to: '/app/drive/f/$folderId', params: { folderId } } as const);
}

/* Whether a row is a family folder's: it opens, and is changed, in that folder. */
const inFamily = (node: DriveNode) => groupOfSpace(node.workspaceId) !== null;

// One PDF's dialog arrives when it is first asked for, not with Home.
const CompressDialog = lazy(() =>
    import('@/components/drive/dialogs/compress-dialog').then((m) => ({
        default: m.CompressDialog,
    })),
);
const ExtractDialog = lazy(() =>
    import('@/components/drive/dialogs/extract-dialog').then((m) => ({
        default: m.ExtractDialog,
    })),
);
const PdfPagesDialog = lazy(() =>
    import('@/components/drive/dialogs/pdf-pages-dialog').then((m) => ({
        default: m.PdfPagesDialog,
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

export function HomeView() {
    const { rootId, workspaceId } = useDrive();
    const navigate = useNavigate();
    const router = useRouter();
    const queryClient = useQueryClient();
    const catalogue = useCatalogueState();
    // Family folders' catalogues too: their rows merge in as each is built.
    const catalogues = useCataloguesVersion();
    const top = useQuery(folderQueryOptions(rootId));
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
    const rows = useMemo(() => {
        const keep = (node: DriveNode) =>
            !gone.has(node.id) &&
            // What was inside a folder trashed from here goes with it, not into the folder's place.
            (gone.size === 0 ||
                !driveClient.ancestorsOf(node.id).some((folder) => gone.has(folder.id))) &&
            (!tag || (registry !== null && tagsOf(registry, node.id).includes(tag.id)));
        return recentEverywhere(LIMIT, keep, [...back.values(), ...(top.data?.children ?? [])]);
        // The catalogue states stand in for the catalogues' contents, which they follow.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [catalogue, catalogues, top.data, tag, registry, gone, back]);
    const ids = useMemo(() => rows.map((row) => row.id), [rows]);
    const dropRef = useRef<HTMLDivElement>(null);
    const mobile = useIsMobile();
    const {
        coarse,
        selected,
        setSelected,
        marquee,
        select,
        toggle,
        clear,
        selectAll,
        moveFocus,
        focusShown,
    } = useListSelection(ids, dropRef);
    const picker = useRef<UploadPicker>(null);
    const [creating, setCreating] = useState(false);
    const [renaming, setRenaming] = useState<DriveNode | null>(null);
    const [pdfFor, setPdfFor] = useState<{
        folder: DriveNode;
        name: string;
        images: DriveNode[];
    } | null>(null);
    const [convertFor, setConvertFor] = useState<{
        folder: DriveNode;
        name: string;
        images: DriveNode[];
    } | null>(null);
    const [pagesFor, setPagesFor] = useState<{
        folder: DriveNode;
        name: string;
        files: DriveNode[];
    } | null>(null);
    const [extractFor, setExtractFor] = useState<{ folder: DriveNode; archive: DriveNode } | null>(
        null,
    );
    const [compressFor, setCompressFor] = useState<{
        folder: DriveNode;
        name: string;
        nodes: DriveNode[];
    } | null>(null);
    const [moving, setMoving] = useState<DriveNode[] | null>(null);
    const [copying, setCopying] = useState<DriveNode[] | null>(null);
    const [versionsOf, setVersionsOf] = useState<DriveNode | null>(null);
    const [infoOf, setInfoOf] = useState<DriveNode | null>(null);
    const [detailsOpen, setDetailsOpen] = useState(false);
    const wide = useWideScreen();
    const [sharing, setSharing] = useState<DriveNode | null>(null);
    const [tagging, setTagging] = useState<DriveNode[] | null>(null);
    const [trashing, setTrashing] = useState(false);
    const paletteOpen = usePaletteOpen();
    const search = useSearch({ strict: false }) as { preview?: string };
    const pushedPreview = useRef(false);

    const selection = rows.filter((row) => selected.has(row.id));
    // Sharing and tags are for one's own items alone (lib/drive/folder-capabilities.ts).
    const own = selection.every((node) => node.workspaceId === workspaceId);
    // A selection holding a family folder's row is only opened or downloaded from here.
    const mine = selection.every((node) => !inFamily(node));
    const single = selection.length === 1 ? selection[0]! : null;
    const allSelected = rows.length > 0 && selection.length === rows.length;
    const previewing = useMemo(
        () =>
            search.preview
                ? (rows.find(
                      (row) => row.id === search.preview && row.kind === 'file' && !inFamily(row),
                  ) ?? null)
                : null,
        [rows, search.preview],
    );
    const enabled = !(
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
        pdfFor !== null ||
        convertFor !== null ||
        pagesFor !== null ||
        extractFor !== null ||
        compressFor !== null
    );

    const access = useAccessIndex(true);
    const accessReady = useAccessReady(true);
    const inherited = (node: DriveNode) =>
        driveClient.ancestorsOf(node.id).some((ancestor) => access.has(ancestor.id));
    const location = (node: DriveNode) => {
        const path = placeOf(node);
        if (!path.length) return node.parentId === rootId ? 'My files' : undefined;
        return path.join(' / ');
    };
    const siblings = (node: DriveNode) =>
        node.parentId === rootId
            ? (top.data?.children ?? [])
            : node.parentId
              ? (driveClient.localListing(node.parentId)?.children ?? [])
              : [];

    function showPreview(node: DriveNode | null, replace = false) {
        if (node) {
            if (!replace) pushedPreview.current = true;
            void navigate({ to: '/app', search: { preview: node.id }, replace });
        } else if (pushedPreview.current) {
            pushedPreview.current = false;
            router.history.back();
        } else void navigate({ to: '/app', search: {}, replace: true });
    }
    function open(node: DriveNode) {
        if (inFamily(node)) {
            const target = nodeTarget(node, { rootId, family: true });
            if (target) void navigate(target);
        } else if (node.kind === 'folder') void navigate(folderLink(rootId, node.id));
        else showPreview(node);
    }
    function showInfo(node: DriveNode) {
        if (inFamily(node)) return;
        if (wide) {
            setSelected(new Set([node.id]));
            setDetailsOpen(true);
        } else setInfoOf(node);
    }
    function toggleInfo() {
        if (wide && detailsOpen) setDetailsOpen(false);
        else if (selection.length === 1) showInfo(selection[0]!);
    }
    function download(nodes: DriveNode[]) {
        if (nodes.length) downloadNodes(nodes);
    }
    /*
     * The toast's Undo: puts back what moved, a few at a time, each row returning as it
     * lands. The toast itself says it is working, and then how it went.
     */
    async function undoTrash(nodes: DriveNode[], toastId: string) {
        const one = nodes.length === 1;
        toast.update(toastId, {
            type: 'loading',
            title: one ? `Putting “${nodes[0]!.name}” back` : `Putting ${nodes.length} items back`,
            description: undefined,
            actionProps: undefined,
            timeout: 0,
        });
        const { back: returned, error } = await restoreNodes(nodes, (landed) => {
            const ids = new Set(landed.map((node) => node.id));
            setGone((current) => new Set([...current].filter((id) => !ids.has(id))));
            setBack(
                (current) =>
                    new Map([...current, ...landed.map((node) => [node.id, node] as const)]),
            );
        });
        if (returned.length > 0) void refreshSharing(queryClient);
        if (returned.length === nodes.length) {
            cue('success');
            toast.update(toastId, {
                type: 'success',
                title: one ? `“${nodes[0]!.name}” is back` : `${returned.length} items are back`,
                timeout: 3_500,
            });
        } else {
            cue('error');
            toast.update(toastId, {
                type: 'error',
                title:
                    returned.length === 0
                        ? 'Couldn’t bring it back'
                        : `${returned.length} of ${nodes.length} are back`,
                description: `${driveError(error)} The rest are still in Trash.`,
                timeout: 8_000,
            });
        }
        // One refresh for the whole batch, in the background; then the catalogue holds them,
        // and whatever came back inside them, itself.
        const ids = new Set(returned.map((node) => node.id));
        void refreshFolders(queryClient, ...nodes.map((node) => node.parentId)).then(() =>
            setBack((current) => new Map([...current].filter(([id]) => !ids.has(id)))),
        );
    }
    async function trash(nodes: DriveNode[]) {
        if (!nodes.length || trashing) return;
        setTrashing(true);
        let went: string[] = [];
        try {
            const result = await trashNodes(nodes, (ids) => {
                setGone((current) => new Set([...current, ...ids]));
                setBack((current) => new Map([...current].filter(([id]) => !ids.includes(id))));
            });
            const { moved } = result;
            went = result.gone;
            // Everything picked is in the trash, itself or inside a folder that went.
            if (went.length === nodes.length) {
                cue('close');
                const id = toast.add({
                    type: 'success',
                    title:
                        nodes.length === 1
                            ? `“${nodes[0]!.name}” moved to Trash`
                            : `${nodes.length} items moved to Trash`,
                    description:
                        nodes.length === 1
                            ? 'It stays in Trash for 30 days.'
                            : 'They stay in Trash for 30 days.',
                    timeout: 8_000,
                    actionProps: { children: 'Undo', onClick: () => void undoTrash(moved, id) },
                });
            } else {
                cue('error');
                const id = toast.add({
                    type: 'error',
                    title:
                        moved.length === 0
                            ? 'Couldn’t move to Trash'
                            : `${went.length} of ${nodes.length} moved to Trash`,
                    description: driveError(result.error),
                    ...(moved.length > 0 && {
                        timeout: 8_000,
                        actionProps: {
                            children: 'Undo',
                            onClick: () => void undoTrash(moved, id),
                        },
                    }),
                });
            }
        } finally {
            setTrashing(false);
            // One refresh for the whole batch, in the background: the rows have already gone,
            // and once the catalogue has caught up it leaves them out itself.
            const ids = new Set(went);
            void refreshFolders(queryClient, ...nodes.map((node) => node.parentId)).then(() =>
                setGone((current) => new Set([...current].filter((id) => !ids.has(id)))),
            );
        }
    }

    // Nothing else acts on a selection while part of it is on its way to the trash.
    const idle = enabled && !trashing;
    useHotkey('F2', () => selection.length === 1 && setRenaming(selection[0]!), {
        enabled: idle && mine,
    });
    useHotkey('M', () => selection.length > 0 && setMoving(selection), { enabled: idle && mine });
    useHotkey('C', () => selection.length > 0 && setCopying(selection), { enabled: idle && mine });
    useHotkey('D', () => download(selection), { enabled: idle });
    useHotkey('I', toggleInfo, { enabled: enabled && mine });
    useHotkey('Shift+N', () => setCreating(true), {
        enabled: enabled && Boolean(top.data?.folder),
    });
    useHotkey('T', () => selection.length > 0 && setTagging(selection), {
        enabled: idle && mine,
    });
    useHotkey('Backspace', () => void trash(selection), { enabled: enabled && mine });
    useHotkey('Delete', () => void trash(selection), { enabled: enabled && mine });
    // Enter on a focused link or button is that control's, not the selection's,
    // except a selected row's own name or thumbnail: Enter there opens the row when it is
    // the whole selection, and otherwise keeps the selection the button's click would collapse.
    useHotkey(
        'Enter',
        (event) => {
            if (!(event.target instanceof Element)) return;
            if (isTyping(event.target)) return;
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
    useHotkey('Mod+A', selectAll, { enabled, ignoreInputs: true });
    useHotkey('Escape', clear, { enabled });

    const actions: NodeActions = {
        onOpen: open,
        onDownload: download,
        onRename: setRenaming,
        onMove: setMoving,
        onCopy: setCopying,
        onVersions: setVersionsOf,
        onInfo: showInfo,
        // The catalogue holds only one's own items, so each can be tagged and shared.
        onTags: (nodes) => setTagging(nodes),
        onShare: setSharing,
        onSaveCopy: null,
        onReport: null,
        onTrash: (nodes) => void trash(nodes),
        onImagesPdf: (nodes) => void imagesInto(nodes, setPdfFor, MIXED_FOLDERS),
        onConvertImages: (nodes) => void imagesInto(nodes, setConvertFor, MIXED_CONVERT),
        onPdfPages: (nodes) => void editPages(nodes),
        onExtract: (node) => void extract(node),
        onCompress: (nodes) => void compress(nodes),
    };
    /* Compress from Home: into the folder the items are in, all of them in that one folder. */
    async function compress(nodes: DriveNode[]) {
        const [first] = nodes;
        if (!first?.parentId) return;
        if (
            nodes.some(
                (node) =>
                    node.parentId !== first.parentId || node.workspaceId !== first.workspaceId,
            )
        ) {
            const { compressWords } = await import('@/lib/compress/words');
            toast.add({ type: 'error', title: compressWords.mixedFolders });
            return;
        }
        try {
            const listing = await queryClient.fetchQuery(
                folderQueryOptions(first.parentId, first.workspaceId),
            );
            const target = listing.folder;
            setCompressFor({
                folder: target,
                name: target.parentId === null ? 'My files' : target.name,
                nodes,
            });
        } catch (error) {
            toast.add({ type: 'error', title: driveError(error) });
        }
    }
    /* Extract from Home: into the folder the archive is in (the catalogue holds only one's own). */
    async function extract(node: DriveNode) {
        if (!node.parentId) return;
        try {
            const listing = await queryClient.fetchQuery(
                folderQueryOptions(node.parentId, node.workspaceId),
            );
            // The listing must be of the archive's own folder, in its own workspace, or nothing is offered.
            if (!isArchiveFolder(node, listing.folder)) {
                toast.add({ type: 'error', title: DESTINATION_MISMATCH });
                return;
            }
            setExtractFor({ folder: listing.folder, archive: node });
        } catch (error) {
            toast.add({ type: 'error', title: driveError(error) });
        }
    }
    /*
     * Convert, from Home (One PDF, or Format or size): into the folder the images are in (the catalogue
     * holds only one's own), the same folder for all of them, or the same refusal as everywhere else,
     * never a result of some of them.
     */
    async function imagesInto(
        nodes: DriveNode[],
        open: (target: { folder: DriveNode; name: string; images: DriveNode[] }) => void,
        mixed: string,
    ) {
        const [first] = nodes;
        if (!first?.parentId) return;
        if (
            nodes.some(
                (node) =>
                    node.parentId !== first.parentId || node.workspaceId !== first.workspaceId,
            )
        ) {
            toast.add({ type: 'error', title: mixed });
            return;
        }
        try {
            const listing = await queryClient.fetchQuery(
                folderQueryOptions(first.parentId, first.workspaceId),
            );
            const target = listing.folder;
            open({
                folder: target,
                name: target.parentId === null ? 'My files' : target.name,
                images: nodes,
            });
        } catch (error) {
            toast.add({ type: 'error', title: driveError(error) });
        }
    }
    /* Edit pages from Home: into the folder the PDFs are in, all of them in that one folder. */
    async function editPages(nodes: DriveNode[]) {
        const [first] = nodes;
        if (!first?.parentId) return;
        if (
            nodes.some(
                (node) =>
                    node.parentId !== first.parentId || node.workspaceId !== first.workspaceId,
            )
        ) {
            const { MIXED_FOLDERS: mixed } = await import('@/lib/pdf-tools/names');
            toast.add({ type: 'error', title: mixed });
            return;
        }
        try {
            const listing = await queryClient.fetchQuery(
                folderQueryOptions(first.parentId, first.workspaceId),
            );
            const target = listing.folder;
            setPagesFor({
                folder: target,
                name: target.parentId === null ? 'My files' : target.name,
                files: nodes,
            });
        } catch (error) {
            toast.add({ type: 'error', title: driveError(error) });
        }
    }
    /* A family folder's rows are opened or downloaded from here; the rest is done in their folder. */
    const familyActions: NodeActions = {
        onOpen: open,
        onDownload: download,
        onRename: null,
        onMove: null,
        onCopy: null,
        onVersions: null,
        onInfo: null,
        onTags: null,
        onShare: null,
        onSaveCopy: null,
        onReport: null,
        onTrash: null,
    };
    const entriesFor = (node: DriveNode) => {
        const targets = selected.has(node.id) && selection.length > 1 ? selection : [node];
        return nodeEntries(node, targets, targets.some(inFamily) ? familyActions : actions);
    };

    // The whole page takes dropped files, into the top folder, as a folder page does.
    const folder = top.data?.folder;
    const over = useDropZone(dropRef, folder, top.data?.children ?? []);
    // A brand-new account: nothing in the top folder means nothing anywhere.
    const firstRun =
        top.data !== undefined &&
        top.data.children.length === 0 &&
        gone.size === 0 &&
        // Unfiltered: a tag that matches nothing keeps its pills and says so (FilterEmpty).
        tag === null &&
        // A family folder's files show here too.
        rows.length === 0;
    const building =
        catalogue.phase === 'idle' ||
        catalogue.phase === 'pulling' ||
        catalogue.phase === 'opening';
    const heading = tag ? tag.name : 'Recent';

    return (
        <div
            ref={dropRef}
            className={cn('relative flex flex-[1_0_auto] flex-col', marquee && 'select-none')}
        >
            <MarqueeBox marquee={marquee} />
            {over && folder && (
                <div
                    aria-hidden="true"
                    className="pointer-events-none absolute inset-x-3 top-0 bottom-3 z-20 flex flex-col items-center justify-center gap-3 rounded-2xl border-2 border-dashed border-primary bg-[color-mix(in_oklab,var(--accent)_88%,transparent)] sm:inset-x-6 sm:bottom-6"
                >
                    <FileUpIcon className="size-8 text-primary" strokeWidth={1.8} />
                    <p className="px-6 text-center text-xl font-bold text-accent-foreground">
                        Drop to add to “My files”
                    </p>
                    <p className="text-sm text-accent-foreground">
                        Files and whole folders both work.
                    </p>
                </div>
            )}
            <PageHeader title="Home">
                {/* Adds into My files, as dropping onto Home does. */}
                {folder && <AddMenu picker={picker} onNewFolder={() => setCreating(true)} />}
            </PageHeader>
            {firstRun ? (
                <EmptyState
                    title="Nothing here yet"
                    body="Files you add or change show up here. Drop some anywhere on this page to start."
                    className="sm:pt-16"
                >
                    {/* Outline: the header's Add is the page's one blue button. */}
                    <Button variant="outline" onClick={() => picker.current?.pickFiles()}>
                        <FileUpIcon />
                        Upload files
                    </Button>
                    <Button variant="outline" onClick={() => setCreating(true)}>
                        <FolderPlusIcon />
                        New folder
                    </Button>
                </EmptyState>
            ) : (
                <>
                    {/* Recent is the page: its title first, then its tags. */}
                    <h2 className="shrink-0 px-5 pb-3 text-lg leading-tight font-bold tracking-[-0.015em] sm:px-8 sm:text-[22px]">
                        {heading}
                    </h2>
                    {/* Hidden until there is a tag to choose. */}
                    {tags.length > 0 && (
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
                        <div className="@container/list flex min-h-0 min-w-0 flex-1 flex-col">
                            {rows.length === 0 &&
                                (building || top.isPending ? (
                                    <SkeletonRows rows={5} />
                                ) : (
                                    <FilterEmpty tagged={tag !== null} />
                                ))}
                            {rows.length > 0 && (
                                <table
                                    aria-label={heading}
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
                                                Who can open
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
                                        {/* oxlint-disable-next-line react/refs -- nodeEntries only wraps the actions into onSelect closures; the refs they touch are read when an entry is chosen */}
                                        {rows.map((node, index) => {
                                            const isSelected = selected.has(node.id);
                                            const entries = entriesFor(node);
                                            return (
                                                <ContextMenu key={node.id}>
                                                    <ContextMenuTrigger
                                                        render={
                                                            <tr
                                                                aria-selected={isSelected}
                                                                data-node-id={node.id}
                                                                {...reveal(index)}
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
                                                                name={
                                                                    <HomeName
                                                                        node={node}
                                                                        rootId={rootId}
                                                                        onOpen={() => {
                                                                            if (
                                                                                node.kind ===
                                                                                    'file' &&
                                                                                !inFamily(node)
                                                                            )
                                                                                pushedPreview.current = true;
                                                                        }}
                                                                    />
                                                                }
                                                                tags={
                                                                    registry !== null &&
                                                                    tagsOf(registry, node.id)
                                                                        .length > 0 && (
                                                                        <TagStamps
                                                                            tagIds={
                                                                                registry
                                                                                    ? tagsOf(
                                                                                          registry,
                                                                                          node.id,
                                                                                      )
                                                                                    : []
                                                                            }
                                                                            registry={registry}
                                                                            itemName={node.name}
                                                                            onEdit={() =>
                                                                                setTagging([node])
                                                                            }
                                                                            max={2}
                                                                        />
                                                                    )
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
                                <p className="px-5 py-3 text-[13px] text-muted-foreground sm:px-8">
                                    Only your top folder is shown. HushOS couldn’t look through your
                                    other folders in this browser, and tries again next time you
                                    open it.
                                </p>
                            )}
                        </div>
                        {wide && detailsOpen && (
                            <DetailsPanel
                                // A family folder's item has its details in its folder.
                                node={single && !inFamily(single) ? single : null}
                                location={single ? location(single) : undefined}
                                onTags={(node) => setTagging([node])}
                                onShare={setSharing}
                                inherited={single ? inherited(single) : false}
                                onClose={() => setDetailsOpen(false)}
                            />
                        )}
                    </div>
                </>
            )}

            {selection.length > 0 && (
                <NodeSelectionBar
                    selection={selection}
                    allSelected={allSelected}
                    trashing={trashing}
                    infoOpen={wide && detailsOpen}
                    onShare={own ? setSharing : null}
                    onDownload={() => download(selection)}
                    onMove={mine ? () => setMoving(selection) : null}
                    onCopy={mine ? () => setCopying(selection) : null}
                    onRename={mine ? setRenaming : null}
                    onTags={own ? () => setTagging(selection) : null}
                    onTrash={mine ? () => void trash(selection) : null}
                    onVersions={mine ? setVersionsOf : null}
                    onInfo={mine ? toggleInfo : null}
                    onSelectAll={selectAll}
                    onClear={clear}
                    onImagesPdf={
                        mine ? (nodes) => void imagesInto(nodes, setPdfFor, MIXED_FOLDERS) : null
                    }
                    onConvertImages={
                        mine
                            ? (nodes) => void imagesInto(nodes, setConvertFor, MIXED_CONVERT)
                            : null
                    }
                    onPdfPages={mine ? (nodes) => void editPages(nodes) : null}
                    onExtract={mine ? (node) => void extract(node) : null}
                    onCompress={mine ? (nodes) => void compress(nodes) : null}
                />
            )}
            {compressFor && (
                <Suspense fallback={null}>
                    <CompressDialog
                        folder={compressFor.folder}
                        folderTitle={
                            compressFor.folder.parentId === null ? null : compressFor.folder.name
                        }
                        nodes={compressFor.nodes}
                        onOpenChange={(open) => !open && setCompressFor(null)}
                        onCompress={({ walked, name }) => {
                            const { folder: into, name: folderName } = compressFor;
                            clear();
                            // A lock while the engine loads drops this start before it names anything.
                            const from = toolRunRows.epoch();
                            void import('@/lib/compress/make').then(({ compressSelection }) => {
                                if (toolRunRows.epoch() !== from) return;
                                void compressSelection(queryClient, {
                                    folder: into,
                                    folderName,
                                    walked,
                                    name,
                                });
                            });
                        }}
                    />
                </Suspense>
            )}
            {extractFor && (
                <Suspense fallback={null}>
                    <ExtractDialog
                        folder={extractFor.folder}
                        archive={extractFor.archive}
                        onOpenChange={(open) => !open && setExtractFor(null)}
                        onExtract={(password) => {
                            const { folder: into, archive } = extractFor;
                            clear();
                            // A lock while the engine loads drops this start before it names anything.
                            const from = toolRunRows.epoch();
                            void import('@/lib/extract/make').then(({ extractArchive }) => {
                                if (toolRunRows.epoch() !== from) return;
                                void extractArchive(queryClient, {
                                    archive,
                                    folder: into,
                                    password,
                                });
                            });
                        }}
                    />
                </Suspense>
            )}
            {pagesFor && (
                <Suspense fallback={null}>
                    <PdfPagesDialog
                        folder={pagesFor.folder}
                        files={pagesFor.files}
                        onOpenChange={(open) => !open && setPagesFor(null)}
                        onSave={(choice) => {
                            const { folder: into, name, files } = pagesFor;
                            clear();
                            // A lock while the engine loads drops this start before it names anything.
                            const from = toolRunRows.epoch();
                            void import('@/lib/pdf-tools/make').then(({ savePdfPages }) => {
                                if (toolRunRows.epoch() !== from) return;
                                void savePdfPages(queryClient, {
                                    folder: into,
                                    folderName: name,
                                    sources: files,
                                    ...choice,
                                });
                            });
                        }}
                    />
                </Suspense>
            )}
            {convertFor && (
                <Suspense fallback={null}>
                    <ConvertImagesDialog
                        images={convertFor.images}
                        onOpenChange={(open) => !open && setConvertFor(null)}
                        onConvert={(choice) => {
                            const { folder: into, name } = convertFor;
                            clear();
                            // A lock while the engine loads drops this start before it names anything.
                            const from = toolRunRows.epoch();
                            void import('@/lib/images/convert').then(({ convertImages }) => {
                                if (toolRunRows.epoch() !== from) return;
                                void convertImages(queryClient, {
                                    folder: into,
                                    folderName: name,
                                    ...choice,
                                });
                            });
                        }}
                    />
                </Suspense>
            )}
            {pdfFor && (
                <Suspense fallback={null}>
                    <ImagesPdfDialog
                        folder={pdfFor.folder}
                        images={pdfFor.images}
                        onOpenChange={(open) => !open && setPdfFor(null)}
                        onMake={(choice) => {
                            const { folder: into, name } = pdfFor;
                            clear();
                            // A lock while the engine loads drops this start before it names anything.
                            const from = toolRunRows.epoch();
                            void import('@/lib/images-pdf/make').then(({ makeImagesPdf }) => {
                                if (toolRunRows.epoch() !== from) return;
                                void makeImagesPdf(queryClient, {
                                    folder: into,
                                    folderName: name,
                                    ...choice,
                                });
                            });
                        }}
                    />
                </Suspense>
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
            <RenameDialog
                node={renaming}
                siblings={renaming ? siblings(renaming) : []}
                open={renaming !== null}
                onOpenChange={(open) => !open && setRenaming(null)}
            />
            <MoveDialog
                nodes={moving ?? []}
                rootId={rootId}
                open={moving !== null}
                onOpenChange={(open) => !open && setMoving(null)}
            />
            <MoveDialog
                nodes={copying ?? []}
                rootId={rootId}
                mode="copy"
                open={copying !== null}
                onOpenChange={(open) => !open && setCopying(null)}
            />
            <VersionsDialog
                node={versionsOf}
                open={versionsOf !== null}
                onOpenChange={(open) => !open && setVersionsOf(null)}
            />
            <InfoDialog
                node={infoOf}
                location={infoOf ? location(infoOf) : undefined}
                onShare={(node) => {
                    setInfoOf(null);
                    setSharing(node);
                }}
                onTags={(node) => {
                    setInfoOf(null);
                    setTagging([node]);
                }}
                inherited={infoOf ? inherited(infoOf) : false}
                open={infoOf !== null}
                onOpenChange={(open) => !open && setInfoOf(null)}
            />
            <ShareDialog
                node={sharing}
                open={sharing !== null}
                onOpenChange={(open) => !open && setSharing(null)}
            />
            <TagDialog
                nodes={tagging ?? []}
                open={tagging !== null}
                onOpenChange={(open) => !open && setTagging(null)}
            />
            <Preview
                // One's own files: a family folder's open in their folder, never over Home.
                files={rows.filter((row) => row.kind === 'file' && !inFamily(row))}
                current={previewing}
                onChange={(node) => showPreview(node, node !== null)}
                onDownload={(node) => download([node])}
                onShare={setSharing}
                access={(node) => (
                    <AccessCell access={access.get(node.id)} inherited={inherited(node)} />
                )}
                editable={(node) => node.workspaceId === workspaceId}
                whoCanOpen={(node) => {
                    const chain = [node, ...driveClient.ancestorsOf(node.id)];
                    return audience({
                        ready: accessReady,
                        // Whole only up to the top folder: a folder not loaded leaves it unknown.
                        complete:
                            chain.at(-1)!.parentId === null || chain.at(-1)!.parentId === rootId,
                        entries: chain.map((item) => access.get(item.id)),
                    });
                }}
            />
        </div>
    );
}

/*
 * The name is the link: a folder opens where it lives, a file opens in the viewer
 * over Home. A modifier-click opens it in a new tab; selection stays on the row.
 */
function HomeName({
    node,
    rootId,
    onOpen,
}: {
    node: DriveNode;
    rootId: string;
    onOpen: () => void;
}) {
    const props = {
        draggable: false,
        className: cn('truncate hover:underline', node.openError && 'text-muted-foreground italic'),
        onClick: (event: MouseEvent) => {
            event.stopPropagation();
            if (!(event.metaKey || event.ctrlKey || event.shiftKey || event.altKey)) onOpen();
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
        <Link to="/app" search={{ preview: node.id }} {...props} />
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

/* Recent with nothing in it, or a tag that matches nothing, says so. */
function FilterEmpty({ tagged }: { tagged: boolean }) {
    if (tagged)
        return (
            <EmptyState
                title="Nothing has this tag yet"
                body="Select items and press T to tag them."
                className="sm:py-12"
            />
        );
    return (
        <EmptyState
            title="No recent files yet"
            body="Files you add or change show up here."
            className="sm:py-12"
        />
    );
}
