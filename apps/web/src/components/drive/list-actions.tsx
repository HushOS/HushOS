import type { DriveNode } from '@hushos/drive/client';
import { useQueryClient } from '@tanstack/react-query';
import { lazy, Suspense, useState, type Dispatch, type SetStateAction } from 'react';
import { useDrive } from '@/components/drive/drive-shell';
import { FolderColourDialog } from '@/components/drive/dialogs/folder-colour-dialog';
import { InfoDialog } from '@/components/drive/dialogs/info-dialog';
import { MoveDialog } from '@/components/drive/dialogs/move-dialog';
import { RenameDialog } from '@/components/drive/dialogs/rename-dialog';
import { ReportDialog } from '@/components/drive/dialogs/report-dialog';
import { VersionsDialog } from '@/components/drive/dialogs/versions-dialog';
import { nodeEntries, type MenuEntry, type NodeActions } from '@/components/drive/node-actions';
import { ShareDialog } from '@/components/drive/sharing/share-dialog';
import { TagDialog } from '@/components/drive/tags/tag-dialog';
import { toast } from '@/components/ui/toast';
import { useClosesWithFolder } from '@/lib/drive/closes-with-folder';
import {
    clientFor,
    driveError,
    familyAccessOf,
    familySpaceOf,
    folderQueryOptions,
    outermost,
    placeOf as pathOf,
} from '@/lib/drive/drive';
import {
    listCapabilities,
    listedPlaceOf,
    type FolderPlace,
    type ListCapabilities,
} from '@/lib/drive/folder-capabilities';
import { copyRun, whatIn } from '@/lib/drive/runs/copy-run';
import { toolRunRows } from '@/lib/drive/runs/tool-run-rows';
import { saveCopy } from '@/lib/drive/save-copy';
import { mayReport } from '@/lib/drive/sent-by';
import { trashSelection } from '@/lib/drive/trash-selection';
import { downloadNodes } from '@/lib/drive/transfers/downloads';
import { DESTINATION_MISMATCH, isArchiveFolder } from '@/lib/extract/entry';
import { MIXED_FOLDERS } from '@/lib/images-pdf/limits';
import { MIXED_FOLDERS as MIXED_CONVERT } from '@/lib/images/limits';
import { cue } from '@/lib/platform/sounds';

/*
 * What a list outside a folder screen does with its items: Home's Recent and tag lists, and the
 * search results. Each item's actions are its own place's (lib/drive/folder-capabilities.ts,
 * listedPlaceOf), decided as the folder screen it lives in decides them, and each goes through
 * that place's Drive client: a family folder's item is renamed, moved, tagged, coloured and
 * trashed by its family folder's client, behind the same write checks as on its folder's page
 * (the folder's write state, refuseWrite on a destination, the tag list's refuseChange).
 */

// The file tools' dialogs arrive when first asked for, not with the list.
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

/* A tool's run: the folder its results land in (the items' own), as its page names it. */
type Beside<T> = { folder: DriveNode; name: string } & T;

/* What a dialog acts on, and what of it the person picked: the rest goes along, and isn't counted. */
type Taken = { nodes: DriveNode[]; picked: DriveNode[] };

export type ListActionsOptions = {
    /* Opening a row: where it lives, or the viewer over the list. */
    onOpen: (node: DriveNode) => void;
    /* Info beside the list where there is room (Home's details panel); a dialog otherwise. */
    onInfo?: (node: DriveNode) => void;
    /* The names beside an item, for Rename; by default the listing its own client holds. */
    siblings?: (node: DriveNode) => DriveNode[];
    /* Whether the Who can open an item shows comes from a folder above it. */
    inherited?: (node: DriveNode) => boolean;
    /* What goes along with items that are moved, copied, downloaded or deleted: a Live Photo's video. */
    along?: (nodes: DriveNode[]) => DriveNode[];
    /* The list's selection, cleared as a tool starts on it. */
    clear?: () => void;
    /* What Move to Trash is called in this list. */
    trashLabel?: string;
    /* Whether this person may share what is in its family folder, where the list knows. */
    mayShare?: boolean;
    /*
     * Rows trashed from the list, and put back by Undo: the list changes as each lands, ahead of
     * the catalogue, until the refresh after the batch has the catalogue say so itself.
     */
    optimistic?: {
        setGone: Dispatch<SetStateAction<ReadonlySet<string>>>;
        setBack: Dispatch<SetStateAction<ReadonlyMap<string, DriveNode>>>;
    };
    /*
     * The list holds shares received: which items are the top of one (listCapabilities' `top`),
     * every one by default, as on Shared with me, and whose `editor` this person is. Elsewhere
     * these lists hold this account's own items and its family folders' (the catalogues on this
     * device); anything else is taken for a viewer's.
     */
    received?: {
        top?: (node: DriveNode) => boolean;
        editor: (node: DriveNode) => boolean;
    };
};

export function useListActions({
    onOpen,
    onInfo,
    siblings,
    inherited = () => false,
    along = (nodes) => nodes,
    clear = () => {},
    trashLabel,
    mayShare,
    optimistic,
    received,
}: ListActionsOptions) {
    const { rootId, workspaceId } = useDrive();
    const queryClient = useQueryClient();
    const [renaming, setRenaming] = useState<DriveNode | null>(null);
    const [moving, setMoving] = useState<Taken | null>(null);
    const [copying, setCopying] = useState<Taken | null>(null);
    /*
     * What takes a folder with all it holds (Move, Copy, Download, Save a copy, Compress) is given the
     * outermost items; the rest (Info, Tags, Colour, the count) the whole selection.
     */
    const taken = (nodes: DriveNode[]): Taken => {
        const picked = outermost(nodes);
        return { picked, nodes: along(picked) };
    };
    const move = (nodes: DriveNode[]) => setMoving(taken(nodes));
    const copy = (nodes: DriveNode[]) => setCopying(taken(nodes));
    const [versionsOf, setVersionsOf] = useState<DriveNode | null>(null);
    const [infoOf, setInfoOf] = useState<DriveNode | null>(null);
    const [sharing, setSharing] = useState<DriveNode | null>(null);
    const [reporting, setReporting] = useState<DriveNode | null>(null);
    // The tag list is fixed as the dialog opens: a family folder forgotten meanwhile is refused by its own
    // gate when saving, never written into My files' list.
    const [tagging, setTaggingState] = useState<{
        nodes: DriveNode[];
        workspaceId: string | null;
    } | null>(null);
    const setTagging = (nodes: DriveNode[]) =>
        setTaggingState({ nodes, workspaceId: nodes[0] ? tagPlaceOf(nodes[0]) : null });
    const [colouring, setColouring] = useState<DriveNode[] | null>(null);
    const [pdfFor, setPdfFor] = useState<Beside<{ images: DriveNode[] }> | null>(null);
    const [convertFor, setConvertFor] = useState<Beside<{ images: DriveNode[] }> | null>(null);
    const [pagesFor, setPagesFor] = useState<Beside<{ files: DriveNode[] }> | null>(null);
    const [extractFor, setExtractFor] = useState<{ folder: DriveNode; archive: DriveNode } | null>(
        null,
    );
    const [compressFor, setCompressFor] = useState<Beside<Taken> | null>(null);
    const [trashing, setTrashing] = useState(false);

    /* Where an item is: its family folder's, this account's own, or someone's share. */
    const placeOf = (node: DriveNode): FolderPlace =>
        listedPlaceOf(
            {
                workspaceId,
                family: (item) => {
                    const access = familyAccessOf(item);
                    return access && mayShare !== undefined ? { ...access, mayShare } : access;
                },
                editor: received?.editor ?? (() => false),
            },
            node,
        );
    const capsOf = (nodes: DriveNode[]): ListCapabilities =>
        listCapabilities(
            nodes.map((node) => ({
                workspaceId: node.workspaceId,
                place: placeOf(node),
                top: received !== undefined && (received.top?.(node) ?? true),
            })),
        );
    /* The tag list an item's tags are in: its family folder's, or My files' (null). */
    const tagPlaceOf = (node: DriveNode) =>
        // Tags are never offered for someone else's share: any other workspace is a family folder's.
        node.workspaceId === workspaceId ? null : node.workspaceId;
    /* Where an item is, as words: its family and folders, or My files and its folders. */
    const location = (node: DriveNode) => {
        const path = pathOf(node);
        if (!path.length) return node.parentId === rootId ? 'My files' : undefined;
        return path.join(' / ');
    };
    /* The top folder a move or copy starts from: the items' own place's. */
    const startOf = (nodes: DriveNode[]) => {
        const [first] = nodes;
        if (!first || first.workspaceId === workspaceId) return rootId;
        try {
            return clientFor(first.workspaceId).ancestorsOf(first.id)[0]?.id ?? first.parentId!;
        } catch {
            return first.parentId ?? rootId;
        }
    };
    const namesBeside = (node: DriveNode) => {
        if (siblings) return siblings(node);
        if (!node.parentId) return [];
        try {
            return clientFor(node.workspaceId).localListing(node.parentId)?.children ?? [];
        } catch {
            return [];
        }
    };

    function showInfo(node: DriveNode) {
        if (onInfo) onInfo(node);
        else setInfoOf(node);
    }
    function download(nodes: DriveNode[]) {
        if (nodes.length) downloadNodes(taken(nodes).nodes);
    }
    /* A re-encrypted copy of something shared with this person, into the top of their own files. */
    async function saveToMine(picked: DriveNode[]) {
        const nodes = outermost(picked);
        try {
            const made = await copyRun(
                `Copying ${whatIn(nodes)}`,
                async (went, room) => {
                    const root = await queryClient.fetchQuery(folderQueryOptions(rootId));
                    return saveCopy(queryClient, nodes, root.folder, 'drive', went, room.signal);
                },
                'added',
            );
            if (made === null) return;
            cue('close');
            toast.add({
                type: 'success',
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

    /* Move to Trash, each item through its own place's client (lib/drive/trash-batch.ts). */
    async function trash(nodes: DriveNode[]) {
        if (!nodes.length || trashing || !capsOf(nodes).trash) return;
        setTrashing(true);
        try {
            await trashSelection(queryClient, nodes, {
                folders: nodes.map((node) => node.parentId),
                along,
                ...optimistic,
            });
        } finally {
            setTrashing(false);
        }
    }

    /*
     * The folder the items are in, where a tool's results land beside them: all of them in
     * that one folder, listed by its own place's client, or the tool's refusal for a mix.
     */
    async function folderOf(nodes: DriveNode[], mixed: string | (() => Promise<string>)) {
        const [first] = nodes;
        if (!first?.parentId) return null;
        if (
            nodes.some(
                (node) =>
                    node.parentId !== first.parentId || node.workspaceId !== first.workspaceId,
            )
        ) {
            toast.add({
                type: 'error',
                title: typeof mixed === 'string' ? mixed : await mixed(),
            });
            return null;
        }
        try {
            const listing = await queryClient.fetchQuery(
                folderQueryOptions(first.parentId, first.workspaceId),
            );
            const folder = listing.folder;
            // Top folders by their place's name, as their own pages say it.
            const name =
                folder.parentId !== null
                    ? folder.name
                    : (familySpaceOf(folder)?.folder ??
                      (folder.workspaceId === workspaceId ? 'My files' : folder.name));
            return { folder, name };
        } catch (error) {
            toast.add({ type: 'error', title: driveError(error) });
            return null;
        }
    }
    async function imagesInto(
        nodes: DriveNode[],
        open: (target: Beside<{ images: DriveNode[] }>) => void,
        mixed: string,
    ) {
        const at = await folderOf(nodes, mixed);
        if (at) open({ ...at, images: nodes });
    }
    async function editPages(nodes: DriveNode[]) {
        const at = await folderOf(nodes, async () => {
            const { MIXED_FOLDERS: mixed } = await import('@/lib/pdf-tools/names');
            return mixed;
        });
        if (at) setPagesFor({ ...at, files: nodes });
    }
    async function compress(selected: DriveNode[]) {
        const what = taken(selected);
        const at = await folderOf(what.nodes, async () => {
            const { compressWords } = await import('@/lib/compress/words');
            return compressWords.mixedFolders;
        });
        if (at) setCompressFor({ ...at, ...what });
    }
    /* Extract: into the folder the archive is in, its own, in its own workspace, or nothing. */
    async function extract(node: DriveNode) {
        const at = await folderOf([node], '');
        if (!at) return;
        if (!isArchiveFolder(node, at.folder)) {
            toast.add({ type: 'error', title: DESTINATION_MISMATCH });
            return;
        }
        setExtractFor({ folder: at.folder, archive: node });
    }

    /*
     * Every action for `targets` (the selection when `node` is part of it), each where every
     * item's place allows it, as its folder's own menu offers it.
     */
    function actionsFor(targets: DriveNode[]): NodeActions {
        const may = capsOf(targets);
        return {
            onOpen,
            onDownload: download,
            onRename: may.change ? setRenaming : null,
            onMove: may.move ? move : null,
            onCopy: may.copy ? copy : null,
            onVersions: may.versions ? setVersionsOf : null,
            onInfo: showInfo,
            onTags: may.tags ? setTagging : null,
            onColour: may.change ? setColouring : null,
            onShare: may.share ? setSharing : null,
            onSaveCopy: may.saveCopy ? (nodes) => void saveToMine(nodes) : null,
            onReport: may.report || mayReport(targets) ? setReporting : null,
            onTrash: may.trash ? (nodes) => void trash(nodes) : null,
            trashLabel,
            // A result is a new file beside the items: only where their folder takes one.
            onImagesPdf: may.tools
                ? (nodes) => void imagesInto(nodes, setPdfFor, MIXED_FOLDERS)
                : null,
            onConvertImages: may.tools
                ? (nodes) => void imagesInto(nodes, setConvertFor, MIXED_CONVERT)
                : null,
            onPdfPages: may.tools ? (nodes) => void editPages(nodes) : null,
            onExtract: may.tools ? (node) => void extract(node) : null,
            onCompress: may.tools ? (nodes) => void compress(nodes) : null,
        };
    }
    const entriesFor = (node: DriveNode, targets: DriveNode[] = [node]): MenuEntry[][] =>
        nodeEntries(node, targets, actionsFor(targets));
    /* The selection bar's actions, each as the menu offers it for the whole selection. */
    function barFor(selection: DriveNode[]) {
        const may = actionsFor(selection);
        return {
            onShare: may.onShare,
            onDownload: () => download(selection),
            onMove: may.onMove ? () => move(selection) : null,
            onCopy: may.onCopy ? () => copy(selection) : null,
            onRename: may.onRename,
            onTags: may.onTags ? () => setTagging(selection) : null,
            onTrash: may.onTrash ? () => void trash(selection) : null,
            trashLabel,
            onVersions: may.onVersions,
            onSaveCopy: may.onSaveCopy,
            onReport: may.onReport,
            onColour: may.onColour ? () => setColouring(selection) : null,
            onImagesPdf: may.onImagesPdf,
            onConvertImages: may.onConvertImages,
            onPdfPages: may.onPdfPages,
            onExtract: may.onExtract,
            onCompress: may.onCompress,
        };
    }

    /* The items the open dialogs are about. */
    const about = [
        renaming,
        versionsOf,
        infoOf,
        sharing,
        reporting,
        extractFor?.archive,
        ...(moving?.nodes ?? []),
        ...(copying?.nodes ?? []),
        ...(tagging?.nodes ?? []),
        ...(colouring ?? []),
        ...(pdfFor?.images ?? []),
        ...(convertFor?.images ?? []),
        ...(pagesFor?.files ?? []),
        ...(compressFor?.nodes ?? []),
    ].filter((node) => node != null);
    // Delete or Enter in one of these acts on its controls, never the items behind.
    const open = about.length > 0;
    function close() {
        for (const set of [
            setRenaming,
            setVersionsOf,
            setInfoOf,
            setSharing,
            setReporting,
            setExtractFor,
            setMoving,
            setCopying,
            setTaggingState,
            setColouring,
            setPdfFor,
            setConvertFor,
            setPagesFor,
            setCompressFor,
        ])
            set(null);
    }
    useClosesWithFolder(about, close);

    /* A tool started: the selection it ran on is let go, and a lock while it loads drops it. */
    function start<M>(load: () => Promise<M>, run: (module: M) => void) {
        clear();
        const from = toolRunRows.epoch();
        void load().then((module) => {
            if (toolRunRows.epoch() === from) run(module);
        });
    }

    const dialogs = (
        <>
            {compressFor && (
                <Suspense fallback={null}>
                    <CompressDialog
                        folder={compressFor.folder}
                        folderTitle={
                            compressFor.folder.parentId === null ? null : compressFor.folder.name
                        }
                        nodes={compressFor.nodes}
                        picked={compressFor.picked}
                        onOpenChange={(next) => !next && setCompressFor(null)}
                        onCompress={({ walked, name }) => {
                            const { folder, name: folderName } = compressFor;
                            start(
                                () => import('@/lib/compress/make'),
                                ({ compressSelection }) =>
                                    void compressSelection(queryClient, {
                                        folder,
                                        folderName,
                                        walked,
                                        name,
                                    }),
                            );
                        }}
                    />
                </Suspense>
            )}
            {extractFor && (
                <Suspense fallback={null}>
                    <ExtractDialog
                        folder={extractFor.folder}
                        archive={extractFor.archive}
                        onOpenChange={(next) => !next && setExtractFor(null)}
                        onExtract={(password) => {
                            const { folder, archive } = extractFor;
                            start(
                                () => import('@/lib/extract/make'),
                                ({ extractArchive }) =>
                                    void extractArchive(queryClient, { archive, folder, password }),
                            );
                        }}
                    />
                </Suspense>
            )}
            {pagesFor && (
                <Suspense fallback={null}>
                    <PdfPagesDialog
                        folder={pagesFor.folder}
                        files={pagesFor.files}
                        onOpenChange={(next) => !next && setPagesFor(null)}
                        onSave={(choice) => {
                            const { folder, name, files } = pagesFor;
                            start(
                                () => import('@/lib/pdf-tools/make'),
                                ({ savePdfPages }) =>
                                    void savePdfPages(queryClient, {
                                        folder,
                                        folderName: name,
                                        sources: files,
                                        ...choice,
                                    }),
                            );
                        }}
                    />
                </Suspense>
            )}
            {convertFor && (
                <Suspense fallback={null}>
                    <ConvertImagesDialog
                        images={convertFor.images}
                        onOpenChange={(next) => !next && setConvertFor(null)}
                        onConvert={(choice) => {
                            const { folder, name } = convertFor;
                            start(
                                () => import('@/lib/images/convert'),
                                ({ convertImages }) =>
                                    void convertImages(queryClient, {
                                        folder,
                                        folderName: name,
                                        ...choice,
                                    }),
                            );
                        }}
                    />
                </Suspense>
            )}
            {pdfFor && (
                <Suspense fallback={null}>
                    <ImagesPdfDialog
                        folder={pdfFor.folder}
                        images={pdfFor.images}
                        onOpenChange={(next) => !next && setPdfFor(null)}
                        onMake={(choice) => {
                            const { folder, name } = pdfFor;
                            start(
                                () => import('@/lib/images-pdf/make'),
                                ({ makeImagesPdf }) =>
                                    void makeImagesPdf(queryClient, {
                                        folder,
                                        folderName: name,
                                        ...choice,
                                    }),
                            );
                        }}
                    />
                </Suspense>
            )}
            <RenameDialog
                node={renaming}
                siblings={renaming ? namesBeside(renaming) : []}
                open={renaming !== null}
                onOpenChange={(next) => !next && setRenaming(null)}
            />
            <MoveDialog
                nodes={moving?.nodes ?? []}
                picked={moving?.picked}
                rootId={startOf(moving?.nodes ?? [])}
                open={moving !== null}
                onOpenChange={(next) => !next && setMoving(null)}
            />
            <MoveDialog
                nodes={copying?.nodes ?? []}
                picked={copying?.picked}
                rootId={startOf(copying?.nodes ?? [])}
                mode="copy"
                open={copying !== null}
                onOpenChange={(next) => !next && setCopying(null)}
            />
            <VersionsDialog
                node={versionsOf}
                // Restoring or deleting an earlier version is a change, as a rename.
                writable={versionsOf !== null && capsOf([versionsOf]).change}
                open={versionsOf !== null}
                onOpenChange={(next) => !next && setVersionsOf(null)}
            />
            <InfoDialog
                node={infoOf}
                location={infoOf ? location(infoOf) : undefined}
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
                inherited={infoOf ? inherited(infoOf) : false}
                open={infoOf !== null}
                onOpenChange={(next) => !next && setInfoOf(null)}
            />
            <ShareDialog
                node={sharing}
                open={sharing !== null}
                onOpenChange={(next) => !next && setSharing(null)}
            />
            <FolderColourDialog
                nodes={colouring}
                onOpenChange={(next) => !next && setColouring(null)}
            />
            <TagDialog
                nodes={tagging?.nodes ?? []}
                open={tagging !== null}
                onOpenChange={(next) => !next && setTaggingState(null)}
                // One place's list: a selection across places is never offered Tags.
                workspaceId={tagging?.workspaceId ?? null}
            />
            <ReportDialog
                node={reporting}
                via={{ share: true }}
                signedIn
                open={reporting !== null}
                onOpenChange={(next) => !next && setReporting(null)}
            />
        </>
    );

    return {
        placeOf,
        capsOf,
        tagPlaceOf,
        location,
        entriesFor,
        barFor,
        trash,
        trashing,
        download,
        open,
        about,
        close,
        dialogs,
        /* Each a menu's own way in, for a list's keys and its details panel. */
        rename: (node: DriveNode) => capsOf([node]).change && setRenaming(node),
        move: (nodes: DriveNode[]) => nodes.length > 0 && capsOf(nodes).move && move(nodes),
        copy: (nodes: DriveNode[]) => nodes.length > 0 && capsOf(nodes).copy && copy(nodes),
        tag: (nodes: DriveNode[]) => nodes.length > 0 && capsOf(nodes).tags && setTagging(nodes),
        share: (node: DriveNode) => capsOf([node]).share && setSharing(node),
        showInfo,
        /* Info as a dialog whatever the width: over the viewer, which covers the panel. */
        openInfo: (node: DriveNode) => setInfoOf(node),
    };
}
