import type { DriveNode } from '@hushos/drive/client';
import { THUMBNAIL_MAX_BYTES } from '@hushos/drive/protocol';
import { endRun, type SaveRun } from '@hushos/drive/save-runs';
import type { QueryClient } from '@tanstack/react-query';
import { sessionNow } from '@/lib/account/device-session';
import { checkedNodes } from '@/lib/drive/checked';
import { clientFor, folderQueryOptions, nodeSize } from '@/lib/drive/drive';
import { placeTakesWrites } from '@/lib/drive/queued-writes';
import { startSaveRun } from '@/lib/drive/runs/save-runs';
import { purgeEarlierVersions } from './edit-save';
import { RESULT_MAX_BYTES, TOOL_FAILED } from '@/lib/tools/protocol';
import { startToolRun, ToolCancelled, type ToolRun } from '@/lib/tools/run';
import { driveSource } from '@/lib/tools/sources';
import { convertRefusals, imagesWorker } from './convert';
import { ConvertLedger } from './ledger';
import { CONVERT_MAX_BYTES, CONVERT_MAX_PIXELS } from './limits';
import {
    CLEAN_GONE,
    cleanedName,
    cleanPlan,
    COPY_CHANGED,
    COPY_LEFT,
    CopyKept,
    mayReplaceOriginal,
    NOT_YOURS_TO_REPLACE,
    sourceForCopy,
    type CleanMode,
} from './clean-plan';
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
export const CLEAN_STALE = (name: string) => `“${name}” changed, so nothing was shared. Try again.`;
/* The cleaned version landed but an earlier one is still there: sharing it would hand that one over. */
export const PURGE_INCOMPLETE = (name: string) =>
    `“${name}” was cleaned but not shared: earlier versions are still there. Delete them in Versions, then try again.`;
/* The same for whoever may not delete them there either. */
export const PURGE_NOT_YOURS = (name: string) =>
    `“${name}” was cleaned but not shared: earlier versions are still there.`;
export const PURGE_UNSUPPORTED = (name: string) =>
    `“${name}” was cleaned but not shared: this server can’t delete its earlier versions until it’s updated.`;
/* The save landed but which version it made can't be told: nothing is deleted or shared on a guess. */
export const VERSION_UNKNOWN = (name: string) =>
    `“${name}” was cleaned but not shared: HushOS couldn’t tell which version is new. Check Versions, then try again.`;
/* A moving image: only its first frame would come out. */
export const ANIMATED = (name: string) =>
    `“${name}” is animated, so it can’t be cleaned. Nothing was shared.`;
export const MOTION = (name: string) =>
    `“${name}” is a motion photo, so it can’t be cleaned. Nothing was shared.`;

export type Cleaned = {
    /* What the dialog shares or links now: the new copy, or the original once replaced. */
    node: DriveNode;
    /*
     * The cleaned version, as this save minted it: the share or link names it, and the server
     * refuses the grant once another version is current (a save made with the details still in it).
     */
    versionId: string;
    /*
     * The share or link wasn't made (refused, failed, or stopped before it was asked for): the copy
     * goes, only while it is still nothing but what this save made (`changed` and it stays: someone
     * saved over it or shared it; `left`: it couldn't be deleted). Nothing else deletes it: its run
     * is over, so no cancel, sign-out or recovery does. A replaced original stays as it now is (a
     * version that landed is never rolled back, file-tools-design.md section 3).
     */
    remove(): Promise<'gone' | 'changed' | 'left'>;
};

export type CleanJob = {
    node: DriveNode;
    mode: CleanMode;
    /*
     * The version the sheet opened: what a replacement saves on top of (someone else's since is
     * stale), never one a refresh has brought in meanwhile.
     */
    startedFrom: string;
    /*
     * The file's changes as "Replace and delete the original?" opened (`historyNow`): a replacement deletes only
     * the versions there then, and none where they couldn't be told (null).
     */
    counted: number | null;
    /* Asked before anything is made, and again between steps: closing the dialog stops it. */
    signal: AbortSignal;
    /*
     * Throws when this person may not share this any more (a family's setting or their role
     * changed): asked again before a replacement's earlier versions are deleted for good.
     */
    allowed: () => Promise<void>;
};

/*
 * Makes the cleaned image and saves it as `job.mode` asks; resolves with what to share. Throws
 * when nothing may be shared: a cancel (ToolCancelled), a refusal (in words), a moving image, a
 * stale original, a version that can't be told, or earlier versions that couldn't all be deleted.
 * On a throw, whatever new file it made is gone.
 */
export async function cleanForSharing(queryClient: QueryClient, job: CleanJob): Promise<Cleaned> {
    const { node, mode, signal, startedFrom } = job;
    const stands = sessionNow();
    if (!cleanPlan(node)) throw new Error(CLEAN_GONE(node.name));
    if ((nodeSize(node) ?? 0) > CONVERT_MAX_BYTES)
        throw new Error(`“${node.name}” is over 64 MB, too large to clean.`);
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
    // As its folder lists it now, not as the sheet had it: a rename since may have taken away all that
    // said it is a photo, with its version still the same.
    const plan = cleanPlan(listed);
    if (!plan) throw new Error(CLEAN_GONE(listed.name));
    if (mode === 'replace') {
        if (!plan.replaceable) throw new Error(TOOL_FAILED);
        // Before anything is saved: a replacement whose original can't be deleted is never made.
        if (!mayReplaceOriginal(await clientFor(node.workspaceId).versionsNow(node)))
            throw new Error(NOT_YOURS_TO_REPLACE(listed.name));
    }
    const [checked] = await checkedNodes([node]);
    const source = { ...checked!, name: listed.name, metadata: listed.metadata };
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
        // As it was saved: another file may have the plain cleaned name already.
        let savedName = cleanedName(source.name, plan.format);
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
                                  onVersion: (versionId, name) => {
                                      minted = versionId;
                                      savedName = name;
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
        if (mode === 'copy') {
            // Its version as minted, or neither the grant nor the clean-up can be held to it: the run
            // takes it back at once.
            if (!made.versionId) throw new Error(TOOL_FAILED);
            const { versionId } = made;
            // In sight of everyone in the folder from here on: the run is over, and only the guarded
            // delete ever removes the copy (never by its id, whatever was saved over it since).
            signal.removeEventListener('abort', onAbort);
            const retired = await endRun(run);
            save = null;
            const client = clientFor(folder.workspaceId);
            const remove = () =>
                client.removeUnsharedCopy(
                    { id: made.nodeId, workspaceId: folder.workspaceId },
                    versionId,
                    folder.id,
                );
            try {
                // Its record still here, the next open would take it for an interrupted save and delete
                // it by its id, whoever it was shared with by then: not shared.
                if (!retired) throw new Error(TOOL_FAILED);
                stopped();
                // The copy as this device opens it, from the folder as the server lists it now.
                const after = await queryClient.fetchQuery({
                    ...folderQueryOptions(folder.id, folder.workspaceId),
                    staleTime: 0,
                });
                const copy = after.children.find((child) => child.id === made.nodeId);
                if (!copy) throw new Error(TOOL_FAILED);
                stopped();
                return { node: copy, versionId, remove };
            } catch (error) {
                const removed = await remove();
                if (removed === 'gone') throw signal.aborted ? new ToolCancelled() : error;
                // Not shared, and still there: said, with why unless the person stopped it.
                const words = (removed === 'changed' ? COPY_CHANGED : COPY_LEFT)(savedName);
                if (signal.aborted) throw new CopyKept(words);
                throw new CopyKept(
                    `${error instanceof Error ? error.message : TOOL_FAILED} ${words}`,
                );
            }
        }
        stopped();
        // The new version is kept whatever happens next: its run's record goes now.
        signal.removeEventListener('abort', onAbort);
        await endRun(run);
        save = null;
        if (!made.versionId) throw new Error(VERSION_UNKNOWN(source.name));
        // Nothing is deleted for good for a share that won't be made.
        await job.allowed();
        stopped();
        const replaced = await purgeEarlier(
            queryClient,
            source,
            made.versionId,
            job.counted,
            stands,
            signal,
        );
        return { node: replaced, versionId: made.versionId, remove: async () => 'gone' };
    } catch (error) {
        signal.removeEventListener('abort', onAbort);
        tool?.cancel();
        const ended = save ? await save.cancel().catch(() => null) : null;
        // Closed as it landed, and its clean-up couldn't finish: said, as after the hand-over.
        if (signal.aborted && (ended?.cleanup === 'left' || ended?.cleanup === 'no-access'))
            throw new CopyKept(ended.message);
        if (signal.aborted && !(error instanceof CopyKept)) throw new ToolCancelled();
        throw error;
    }
}

/*
 * Deletes every version of `node` but `kept`, the version this save minted, by the image editor's
 * own purge (edit-save.ts `purgeEarlierVersions`): all go or none, only those `counted` as the question opened, and
 * only while `kept` is current; the server
 * refuses it once another version is (a save or a restore since). A sheet closed meanwhile stops before it. The list
 * is read again after: only `kept` may be left. A sign-out or a lock ends it there too (`stands`), like a closed
 * sheet. Resolves with the file as listed now, still at `kept`.
 */
async function purgeEarlier(
    queryClient: QueryClient,
    node: DriveNode,
    kept: string,
    counted: number | null,
    stands: () => boolean,
    signal: AbortSignal,
) {
    const client = clientFor(node.workspaceId);
    const purged = await purgeEarlierVersions(
        {
            historyNow: (file) => client.historyNow(file),
            discardHistory: (...asked) => client.discardHistory(...asked),
            admitQueued: placeTakesWrites,
        },
        node,
        kept,
        counted,
        stands,
        signal,
    );
    if (signal.aborted || !stands()) throw new ToolCancelled();
    if (purged.status === 'unsupported') throw new Error(PURGE_UNSUPPORTED(node.name));
    if (purged.status === 'not-yours' || purged.status === 'unknown')
        throw new Error(PURGE_NOT_YOURS(node.name));
    if (purged.status !== 'purged') throw new Error(PURGE_INCOMPLETE(node.name));
    const left = await client.historyNow(node);
    if (!stands()) throw new ToolCancelled();
    if (!left?.alone || left.currentVersionId !== kept)
        throw new Error(PURGE_INCOMPLETE(node.name));
    const listing = await queryClient.fetchQuery({
        ...folderQueryOptions(node.parentId!, node.workspaceId),
        staleTime: 0,
    });
    const now = listing.children.find((child) => child.id === node.id);
    if (!now || now.currentVersion?.id !== kept) throw new Error(PURGE_INCOMPLETE(node.name));
    return now;
}
