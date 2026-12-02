import type { DriveNode } from '@hushos/drive/client';
import { THUMBNAIL_MAX_BYTES } from '@hushos/drive/protocol';
import { endRun, type SaveRun } from '@hushos/drive/save-runs';
import type { QueryClient } from '@tanstack/react-query';
import { clientFor, folderQueryOptions, nodeSize } from '@/lib/drive/drive';
import { startSaveRun, type RunStopped } from '@/lib/drive/runs/save-runs';
import { purgeEarlierVersions } from './edit-save';
import { RESULT_MAX_BYTES, TOOL_FAILED } from '@/lib/tools/protocol';
import { startToolRun, ToolCancelled, type ToolRun } from '@/lib/tools/run';
import { driveSource } from '@/lib/tools/sources';
import { convertRefusals, imagesWorker } from './convert';
import { ConvertLedger } from './ledger';
import { CONVERT_MAX_BYTES, CONVERT_MAX_PIXELS } from './limits';
import { cleanPlan, sourceForCopy, type CleanMode } from './clean-plan';
import { VIPS_MODULE, type ConvertInput, type ConvertSummary } from './protocol';
import { vipsModule } from './vips-module';

/*
 * Sharing a photo without where it was taken (docs/editing-design.md, section 2, "Location and
 * camera data", and "As built: cleaned share copies"): the share dialog's Remove location and
 * camera details. The image goes through the conversion path (feature (e), `convert.ts`) in its
 * own format at its own size, with everything but the colour profile removed and the orientation
 * baked into the pixels, and is saved through the save path, signed as its source is. Then either:
 *
 * - a new file beside the original, "<name> (cleaned).<ext>" (the next free name on a clash), which
 *   the dialog shares or links in its place; the original is not touched; or
 * - a new version of the original, after which every earlier version is deleted for good, so the
 *   one the dialog shares no longer holds them one click away. Only where the format is kept.
 *
 * Nothing changes on upload: this runs only when the person asks for it, and only for the kinds the
 * image module reads and writes again in the same family (JPEG, PNG, WebP; HEIC as JPEG).
 */

/* Someone else saved a version of the original since the dialog opened: nothing was replaced. */
export const CLEAN_STALE = (name: string) =>
    `“${name}” changed since you opened it, so nothing was replaced or shared. Try again.`;
/* The cleaned version landed but an earlier one is still there: sharing it would hand that one over. */
export const PURGE_INCOMPLETE = (name: string) =>
    `“${name}” was saved without location and camera details, but its earlier versions couldn’t all be deleted, so nothing was shared. Delete them from Versions, then try again.`;
export const PURGE_UNSUPPORTED = (name: string) =>
    `“${name}” was saved without location and camera details, but this server can’t yet delete its earlier versions safely, so nothing was deleted or shared. Whoever runs it needs to update HushOS.`;
/* The save landed but which version it made can't be told: nothing is deleted or shared on a guess. */
export const VERSION_UNKNOWN = (name: string) =>
    `“${name}” was saved without location and camera details, but HushOS couldn’t tell which version that is, so nothing was deleted or shared. Check Versions, then try again.`;
/* A moving image: only its first frame would come out. */
export const ANIMATED = (name: string) =>
    `“${name}” moves, and only its first frame would be kept, so it wasn’t cleaned or shared.`;
export const MOTION = (name: string) =>
    `“${name}” is a motion photo, and its video would be lost, so it wasn’t cleaned or shared.`;

export type Cleaned = {
    /* What the dialog shares or links now: the new copy, or the original once replaced. */
    node: DriveNode;
    /*
     * The cleaned version, as this save minted it: the share or link names it, and the server
     * refuses the grant once another version is current (a save made with the details still in it).
     */
    versionId: string;
    /* The share or link was made: the copy is kept and the run's record goes. */
    keep(): Promise<void>;
    /*
     * The share or link wasn't made (refused, failed, cancelled): the copy is deleted for good.
     * Resolves with how its clean-up ended (null when there was no copy to delete), so a copy that
     * may still be there is said. A replaced original stays as it now is (a version that landed is
     * never rolled back, file-tools-design.md section 3).
     */
    drop(): Promise<RunStopped | null>;
};

export type CleanJob = {
    node: DriveNode;
    mode: CleanMode;
    /*
     * The version the sheet opened: what a replacement saves on top of (someone else's since is
     * stale), never one a refresh has brought in meanwhile.
     */
    startedFrom: string;
    /* Asked before anything is made, and again between steps: closing the dialog stops it. */
    signal: AbortSignal;
};

/*
 * Makes the cleaned image and saves it as `job.mode` asks; resolves with what to share. Throws
 * when nothing may be shared: a cancel (ToolCancelled), a refusal (in words), a moving image, a
 * stale original, a version that can't be told, or earlier versions that couldn't all be deleted.
 * On a throw, whatever new file it made is gone.
 */
export async function cleanForSharing(queryClient: QueryClient, job: CleanJob): Promise<Cleaned> {
    const { node, mode, signal, startedFrom } = job;
    const plan = cleanPlan(node);
    if (!plan || (mode === 'replace' && !plan.replaceable)) throw new Error(TOOL_FAILED);
    if ((nodeSize(node) ?? 0) > CONVERT_MAX_BYTES)
        throw new Error(`“${node.name}” is larger than 64 MB, too large to clean here.`);
    const stopped = () => {
        if (signal.aborted) throw new ToolCancelled();
    };
    stopped();
    const listing = await queryClient.fetchQuery({
        ...folderQueryOptions(node.parentId!, node.workspaceId),
        staleTime: 0,
    });
    const folder = listing.folder;
    if (folder.id !== node.parentId || folder.workspaceId !== node.workspaceId)
        throw new Error(TOOL_FAILED);
    // What is read is the version the sheet opened; a replacement of a file that moved on since is
    // stale before a byte is read, never saved over someone else's version.
    const listed = listing.children.find((child) => child.id === node.id);
    if (!listed) throw new Error(CLEAN_STALE(node.name));
    if (mode === 'replace' && listed.currentVersion?.id !== startedFrom)
        throw new Error(CLEAN_STALE(node.name));
    if (node.currentVersion?.id !== startedFrom) throw new Error(CLEAN_STALE(node.name));
    const source = node;
    stopped();
    let save: SaveRun | null = null;
    let tool: ToolRun<ConvertSummary> | null = null;
    const onAbort = () => {
        tool?.cancel();
        void save?.cancel();
    };
    signal.addEventListener('abort', onAbort);
    try {
        save = await startSaveRun(queryClient, {
            targets: [mode === 'copy' ? folder : source],
            results: [{ sourcesSize: nodeSize(source) ?? 0 }],
        });
        const run = save;
        stopped();
        const module = await vipsModule();
        stopped();
        // A copy is named "(cleaned)" by the worker itself (convertedName of this name); a
        // replacement keeps the original's name, which the save path doesn't change.
        const names = [mode === 'copy' ? sourceForCopy(source.name) : source.name];
        const ledger = new ConvertLedger(names, plan.format, false, THUMBNAIL_MAX_BYTES);
        let thumbnail: Uint8Array | null = null;
        let saving: Promise<{ nodeId: string; versionId: string | null }> | null = null;
        tool = startToolRun<ConvertInput, ConvertSummary>({
            label: `Removing location and camera details from ${source.name}`,
            worker: imagesWorker,
            input: {
                mode: 'convert',
                names,
                format: plan.format,
                // Its own size: never resized, so nothing but the details changes.
                longest: null,
                strip: true,
                // All of it or nothing: a moving image would come out as its first frame.
                stillOnly: true,
                maxPixels: CONVERT_MAX_PIXELS,
                thumbnail: { edge: 512, maxBytes: THUMBNAIL_MAX_BYTES },
            },
            modules: { [VIPS_MODULE]: module },
            sources: [driveSource(source)],
            maxOutputs: 2,
            maxTotalBytes: RESULT_MAX_BYTES + THUMBNAIL_MAX_BYTES,
            refusals: {
                ...convertRefusals([source.name]),
                'animated:0': ANIMATED(source.name),
                'motion:0': MOTION(source.name),
            },
            onOutput: (output) => {
                let expected;
                try {
                    expected = ledger.take(output.name, output.mime, output.size);
                } catch (error) {
                    output.release();
                    throw error;
                }
                if (expected.kind === 'thumbnail') {
                    thumbnail = output.size ? new Uint8Array(output.bytes).slice() : null;
                    output.release();
                    return;
                }
                const bytes = new Uint8Array(output.bytes);
                // Signed as its source is: a cleaned copy never launders the original's mark.
                const sources = [{ node: source, source: 'drive' as const }];
                let minted: string | null = null;
                saving = (
                    mode === 'copy'
                        ? run
                              .file({
                                  name: expected.name,
                                  bytes,
                                  mime: expected.mime,
                                  sources,
                                  thumbnail,
                                  into: folder,
                                  onVersion: (versionId) => {
                                      minted = versionId;
                                  },
                              })
                              .then((view) => {
                                  if (!view) throw new Error(TOOL_FAILED);
                                  return { nodeId: view.id, versionId: minted };
                              })
                        : run
                              .version({
                                  file: source,
                                  folder,
                                  startedFrom,
                                  bytes,
                                  sources,
                                  mime: expected.mime,
                                  thumbnail,
                              })
                              .then((saved) => {
                                  if (saved.status === 'stale')
                                      throw new Error(CLEAN_STALE(source.name));
                                  return { nodeId: source.id, versionId: saved.versionId };
                              })
                ).finally(() => output.release());
                // Heard below; never an unhandled rejection meanwhile.
                saving.catch(() => {});
            },
        });
        const summary = await tool.result;
        if (!ledger.complete || summary.images?.length !== 1 || !saving)
            throw new Error(TOOL_FAILED);
        const made = await (saving as Promise<{ nodeId: string; versionId: string | null }>);
        stopped();
        if (mode === 'copy') {
            // Its version as minted, or the grant can't be held to it: the copy goes.
            if (!made.versionId) throw new Error(TOOL_FAILED);
            // The copy as this device opens it, from the folder as the server lists it now.
            const after = await queryClient.fetchQuery({
                ...folderQueryOptions(folder.id, folder.workspaceId),
                staleTime: 0,
            });
            const copy = after.children.find((child) => child.id === made.nodeId);
            if (!copy) throw new Error(TOOL_FAILED);
            stopped();
            return {
                node: copy,
                versionId: made.versionId,
                keep: async () => {
                    signal.removeEventListener('abort', onAbort);
                    await endRun(run);
                },
                drop: async () => {
                    signal.removeEventListener('abort', onAbort);
                    return run.cancel().catch(() => null);
                },
            };
        }
        // The new version is kept whatever happens next: its run's record goes now.
        signal.removeEventListener('abort', onAbort);
        await endRun(run);
        save = null;
        if (!made.versionId) throw new Error(VERSION_UNKNOWN(source.name));
        const replaced = await purgeEarlier(queryClient, source, made.versionId, signal);
        return {
            node: replaced,
            versionId: made.versionId,
            keep: async () => {},
            drop: async () => null,
        };
    } catch (error) {
        signal.removeEventListener('abort', onAbort);
        tool?.cancel();
        if (save) await save.cancel().catch(() => null);
        if (signal.aborted) throw new ToolCancelled();
        throw error;
    }
}

/*
 * Deletes every version of `node` but `kept`, the version this save minted, by the image editor's
 * own purge (edit-save.ts `purgeEarlierVersions`): nothing goes unless `kept` is current in the list
 * deleted from, and each delete names `kept` (`whileCurrent`), so the server refuses it, in the
 * delete's own transaction, once another version is current (a save or a restore since) and the
 * purge stops there. A sheet closed meanwhile stops before the next deletion. The list is read again
 * after: only `kept` may be left. Resolves with the file as listed now, still at `kept`.
 */
async function purgeEarlier(
    queryClient: QueryClient,
    node: DriveNode,
    kept: string,
    signal: AbortSignal,
) {
    const client = clientFor(node.workspaceId);
    const purged = await purgeEarlierVersions(
        {
            versions: (file) => client.versions(file),
            discardVersion: (file, versionId, whileCurrent) =>
                client.discardVersion(file, versionId, whileCurrent),
        },
        node,
        kept,
        signal,
    );
    if (signal.aborted) throw new ToolCancelled();
    if (purged.status === 'unsupported') throw new Error(PURGE_UNSUPPORTED(node.name));
    if (purged.status !== 'purged') throw new Error(PURGE_INCOMPLETE(node.name));
    const left = await client.versions(node);
    if (left.length !== 1 || left[0]!.id !== kept || !left[0]!.current)
        throw new Error(PURGE_INCOMPLETE(node.name));
    const listing = await queryClient.fetchQuery({
        ...folderQueryOptions(node.parentId!, node.workspaceId),
        staleTime: 0,
    });
    const now = listing.children.find((child) => child.id === node.id);
    if (!now || now.currentVersion?.id !== kept) throw new Error(PURGE_INCOMPLETE(node.name));
    return now;
}
