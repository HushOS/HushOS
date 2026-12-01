import type { DriveNode } from '@hushos/drive/client';
import { THUMBNAIL_MAX_BYTES } from '@hushos/drive/protocol';
import { endRun, type SaveRun } from '@hushos/drive/save-runs';
import type { QueryClient } from '@tanstack/react-query';
import { clientFor, folderQueryOptions, nodeSize } from '@/lib/drive/drive';
import { startSaveRun } from '@/lib/drive/runs/save-runs';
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

export type Cleaned = {
    /* What the dialog shares or links now: the new copy, or the original once replaced. */
    node: DriveNode;
    /* The share or link was made: the copy is kept and the run's record goes. */
    keep(): Promise<void>;
    /*
     * The share or link wasn't made (refused, failed, cancelled): the copy is deleted for good, so
     * nothing is left. A replaced original stays as it now is (a version that landed is never
     * rolled back, file-tools-design.md section 3).
     */
    drop(): Promise<void>;
};

export type CleanJob = {
    node: DriveNode;
    mode: CleanMode;
    /* Asked before anything is made, and again between steps: closing the dialog stops it. */
    signal: AbortSignal;
};

/*
 * Makes the cleaned image and saves it as `job.mode` asks; resolves with what to share. Throws
 * when nothing may be shared: a cancel (ToolCancelled), a refusal (in words), a stale original,
 * or earlier versions that couldn't all be deleted. On a throw, whatever new file it made is gone.
 */
export async function cleanForSharing(queryClient: QueryClient, job: CleanJob): Promise<Cleaned> {
    const { node, mode, signal } = job;
    const plan = cleanPlan(node);
    if (!plan || (mode === 'replace' && !plan.replaceable)) throw new Error(TOOL_FAILED);
    if ((nodeSize(node) ?? 0) > CONVERT_MAX_BYTES)
        throw new Error(`“${node.name}” is larger than 64 MB, too large to clean here.`);
    const startedFrom = node.currentVersion!.id;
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
            targets: [mode === 'copy' ? folder : node],
            results: [{ sourcesSize: nodeSize(node) ?? 0 }],
        });
        const run = save;
        stopped();
        const module = await vipsModule();
        stopped();
        // A copy is named "(cleaned)" by the worker itself (convertedName of this name); a
        // replacement keeps the original's name, which the save path doesn't change.
        const names = [mode === 'copy' ? sourceForCopy(node.name) : node.name];
        const ledger = new ConvertLedger(names, plan.format, false, THUMBNAIL_MAX_BYTES);
        let thumbnail: Uint8Array | null = null;
        let saving: Promise<string | null> | null = null;
        tool = startToolRun<ConvertInput, ConvertSummary>({
            label: `Removing location and camera details from ${node.name}`,
            worker: imagesWorker,
            input: {
                mode: 'convert',
                names,
                format: plan.format,
                // Its own size: never resized, so nothing but the details changes.
                longest: null,
                strip: true,
                maxPixels: CONVERT_MAX_PIXELS,
                thumbnail: { edge: 512, maxBytes: THUMBNAIL_MAX_BYTES },
            },
            modules: { [VIPS_MODULE]: module },
            sources: [driveSource(node)],
            maxOutputs: 2,
            maxTotalBytes: RESULT_MAX_BYTES + THUMBNAIL_MAX_BYTES,
            refusals: convertRefusals([node.name]),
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
                const sources = [{ node, source: 'drive' as const }];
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
                              })
                              .then((view) => {
                                  if (!view) throw new Error(TOOL_FAILED);
                                  return view.id;
                              })
                        : run
                              .version({
                                  file: node,
                                  folder,
                                  startedFrom,
                                  bytes,
                                  sources,
                                  mime: expected.mime,
                                  thumbnail,
                              })
                              .then((saved) => {
                                  if (saved.status === 'stale')
                                      throw new Error(CLEAN_STALE(node.name));
                                  return saved.versionId;
                              })
                ).finally(() => output.release());
                // Heard below; never an unhandled rejection meanwhile.
                saving.catch(() => {});
            },
        });
        const summary = await tool.result;
        if (!ledger.complete || summary.images?.length !== 1 || !saving)
            throw new Error(TOOL_FAILED);
        const made = await (saving as Promise<string | null>);
        stopped();
        if (mode === 'copy') {
            // The copy as this device opens it, from the folder as the server lists it now.
            const after = await queryClient.fetchQuery({
                ...folderQueryOptions(folder.id, folder.workspaceId),
                staleTime: 0,
            });
            const copy = after.children.find((child) => child.id === made);
            if (!copy) throw new Error(TOOL_FAILED);
            stopped();
            return {
                node: copy,
                keep: async () => {
                    signal.removeEventListener('abort', onAbort);
                    await endRun(run);
                },
                drop: async () => {
                    signal.removeEventListener('abort', onAbort);
                    await run.cancel().catch(() => null);
                },
            };
        }
        // The new version is kept whatever happens next: its run's record goes now.
        signal.removeEventListener('abort', onAbort);
        await endRun(run);
        save = null;
        const replaced = await purgeEarlier(queryClient, node, made);
        return { node: replaced, keep: async () => {}, drop: async () => {} };
    } catch (error) {
        signal.removeEventListener('abort', onAbort);
        tool?.cancel();
        if (save) await save.cancel().catch(() => null);
        if (signal.aborted) throw new ToolCancelled();
        throw error;
    }
}

/*
 * Deletes every version of `node` but the cleaned one (`kept`, the version this save published),
 * as the versions dialog deletes one, then reads the list again: only the cleaned version may be
 * left. Resolves with the file as listed now.
 */
async function purgeEarlier(queryClient: QueryClient, node: DriveNode, kept: string | null) {
    const client = clientFor(node.workspaceId);
    const listing = await queryClient.fetchQuery({
        ...folderQueryOptions(node.parentId!, node.workspaceId),
        staleTime: 0,
    });
    const now = listing.children.find((child) => child.id === node.id);
    // The version current now must be the one this save made: anything else is someone else's.
    if (!now || !now.currentVersion || (kept !== null && now.currentVersion.id !== kept))
        throw new Error(PURGE_INCOMPLETE(node.name));
    const current = now.currentVersion.id;
    for (const version of await client.versions(now)) {
        if (version.id === current) continue;
        await client.discardVersion(now, version.id).catch(() => {});
    }
    const left = await client.versions(now);
    if (left.length !== 1 || left[0]!.id !== current) throw new Error(PURGE_INCOMPLETE(node.name));
    return now;
}
