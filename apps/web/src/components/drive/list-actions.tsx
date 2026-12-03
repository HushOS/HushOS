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
import {
    clientFor,
    driveError,
    familyAccessOf,
    familySpaceOf,
    folderQueryOptions,
    placeOf as pathOf,
    refreshFolders,
    refreshSharing,
    restoreNodes,
    trashNodes,
} from '@/lib/drive/drive';
import {
    listCapabilities,
    listedPlaceOf,
    type FolderPlace,
    type ListCapabilities,
} from '@/lib/drive/folder-capabilities';
import { toolRunRows } from '@/lib/drive/runs/tool-run-rows';
import { saveCopy } from '@/lib/drive/save-copy';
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

export type ListActionsOptions = {
    /* Opening a row: where it lives, or the viewer over the list. */
    onOpen: (node: DriveNode) => void;
    /* Info beside the list where there is room (Home's details panel); a dialog otherwise. */
    onInfo?: (node: DriveNode) => void;
    /* The names beside an item, for Rename; by default the listing its own client holds. */
    siblings?: (node: DriveNode) => DriveNode[];
    /* Whether the Who can open an item shows comes from a folder above it. */
    inherited?: (node: DriveNode) => boolean;
    /* The list's selection, cleared as a tool starts on it. */
    clear?: () => void;
    /*
     * Rows trashed from the list, and put back by Undo: the list changes as each lands, ahead of
     * the catalogue, until the refresh after the batch has the catalogue say so itself.
     */
    optimistic?: {
        setGone: Dispatch<SetStateAction<ReadonlySet<string>>>;
        setBack: Dispatch<SetStateAction<ReadonlyMap<string, DriveNode>>>;
    };
    /*
     * Shared with me: every item is the top of a share received, and `editor` says whose
     * (listCapabilities' `top`). Elsewhere these lists hold this account's own items and its
     * family folders' (the catalogues on this device); anything else is taken for a viewer's.
     */
    received?: { editor: (node: DriveNode) => boolean };
};

export function useListActions({
    onOpen,
    onInfo,
    siblings,
    inherited = () => false,
    clear = () => {},
    optimistic,
    received,
}: ListActionsOptions) {
    const { rootId, workspaceId } = useDrive();
    const queryClient = useQueryClient();
    const [renaming, setRenaming] = useState<DriveNode | null>(null);
    const [moving, setMoving] = useState<DriveNode[] | null>(null);
    const [copying, setCopying] = useState<DriveNode[] | null>(null);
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
    const [compressFor, setCompressFor] = useState<Beside<{ nodes: DriveNode[] }> | null>(null);
    const [trashing, setTrashing] = useState(false);

    /* Where an item is: its family folder's, this account's own, or someone's share. */
    const placeOf = (node: DriveNode): FolderPlace =>
        listedPlaceOf(
            { workspaceId, family: familyAccessOf, editor: received?.editor ?? (() => false) },
            node,
        );
    const capsOf = (nodes: DriveNode[]): ListCapabilities =>
        listCapabilities(
            nodes.map((node) => ({
                workspaceId: node.workspaceId,
                place: placeOf(node),
                top: received !== undefined,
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
        if (nodes.length) downloadNodes(nodes);
    }
    /* A re-encrypted copy of something shared with this person, into the top of their own files. */
    async function saveToMine(nodes: DriveNode[]) {
        try {
            const root = (await queryClient.fetchQuery(folderQueryOptions(rootId))).folder;
            const made = await saveCopy(queryClient, nodes, root, 'drive');
            cue('close');
            toast.add({
                type: 'success',
                title:
                    made === 1 && nodes[0]!.kind === 'file'
                        ? `Saving “${nodes[0]!.name}” to your files`
                        : `Saving ${made} items to your files`,
                description:
                    made === 1
                        ? 'It shows up in My files as it copies.'
                        : 'They show up in My files as they copy.',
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

    /*
     * The toast's Undo: puts back what moved, a few at a time, each row returning as it
     * lands, through each item's own client. The toast says it is working, and then how it went.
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
            optimistic?.setGone((current) => new Set([...current].filter((id) => !ids.has(id))));
            optimistic?.setBack(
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
            optimistic?.setBack((current) => new Map([...current].filter(([id]) => !ids.has(id)))),
        );
    }
    /* Move to Trash, each item through its own place's client (lib/drive/trash-batch.ts). */
    async function trash(nodes: DriveNode[]) {
        if (!nodes.length || trashing || !capsOf(nodes).trash) return;
        setTrashing(true);
        let went: string[] = [];
        try {
            const result = await trashNodes(nodes, (ids) => {
                optimistic?.setGone((current) => new Set([...current, ...ids]));
                optimistic?.setBack(
                    (current) => new Map([...current].filter(([id]) => !ids.includes(id))),
                );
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
                optimistic?.setGone(
                    (current) => new Set([...current].filter((id) => !ids.has(id))),
                ),
            );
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
    async function compress(nodes: DriveNode[]) {
        const at = await folderOf(nodes, async () => {
            const { compressWords } = await import('@/lib/compress/words');
            return compressWords.mixedFolders;
        });
        if (at) setCompressFor({ ...at, nodes });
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
            onMove: may.move ? setMoving : null,
            onCopy: may.copy ? setCopying : null,
            onVersions: may.versions ? setVersionsOf : null,
            onInfo: showInfo,
            onTags: may.tags ? setTagging : null,
            onColour: may.change ? setColouring : null,
            onShare: may.share ? setSharing : null,
            onSaveCopy: may.saveCopy ? (nodes) => void saveToMine(nodes) : null,
            onReport: may.report ? setReporting : null,
            onTrash: may.trash ? (nodes) => void trash(nodes) : null,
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
            onMove: may.onMove ? () => setMoving(selection) : null,
            onCopy: may.onCopy ? () => setCopying(selection) : null,
            onRename: may.onRename,
            onTags: may.onTags ? () => setTagging(selection) : null,
            onTrash: may.onTrash ? () => void trash(selection) : null,
            onVersions: may.onVersions,
            onColour: may.onColour ? () => setColouring(selection) : null,
            onImagesPdf: may.onImagesPdf,
            onConvertImages: may.onConvertImages,
            onPdfPages: may.onPdfPages,
            onExtract: may.onExtract,
            onCompress: may.onCompress,
        };
    }

    // Delete or Enter in one of these acts on its controls, never the items behind.
    const open =
        renaming !== null ||
        moving !== null ||
        copying !== null ||
        versionsOf !== null ||
        infoOf !== null ||
        sharing !== null ||
        reporting !== null ||
        tagging !== null ||
        colouring !== null ||
        pdfFor !== null ||
        convertFor !== null ||
        pagesFor !== null ||
        extractFor !== null ||
        compressFor !== null;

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
                nodes={moving ?? []}
                rootId={startOf(moving ?? [])}
                open={moving !== null}
                onOpenChange={(next) => !next && setMoving(null)}
            />
            <MoveDialog
                nodes={copying ?? []}
                rootId={startOf(copying ?? [])}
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
        dialogs,
        /* Each a menu's own way in, for a list's keys and its details panel. */
        rename: (node: DriveNode) => capsOf([node]).change && setRenaming(node),
        move: (nodes: DriveNode[]) => nodes.length > 0 && capsOf(nodes).move && setMoving(nodes),
        copy: (nodes: DriveNode[]) => nodes.length > 0 && capsOf(nodes).copy && setCopying(nodes),
        tag: (nodes: DriveNode[]) => nodes.length > 0 && capsOf(nodes).tags && setTagging(nodes),
        share: (node: DriveNode) => capsOf([node]).share && setSharing(node),
        showInfo,
        /* Info as a dialog whatever the width: over the viewer, which covers the panel. */
        openInfo: (node: DriveNode) => setInfoOf(node),
    };
}
