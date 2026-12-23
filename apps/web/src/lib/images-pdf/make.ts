import type { NodeView } from '@hushos/drive/api';
import type { DriveNode } from '@hushos/drive/client';
import { THUMBNAIL_MAX_BYTES } from '@hushos/drive/protocol';
import { endRun, MAY_ASK_AGAIN, type SaveRun } from '@hushos/drive/save-runs';
import type { QueryClient } from '@tanstack/react-query';
import { openStorageFull } from '@/components/drive/dialogs/storage-full-dialog';
import { checkedNodes } from '@/lib/drive/checked';
import { nodeSize } from '@/lib/drive/drive';
import { RunStopped, SaveRefused, startSaveRun } from '@/lib/drive/runs/save-runs';
import { toolRunRows } from '@/lib/drive/runs/tool-run-rows';
import { TOOL_FAILED } from '@/lib/tools/protocol';
import { startToolRun, ToolCancelled, type ToolRun, type ToolRunState } from '@/lib/tools/run';
import { driveSource } from '@/lib/tools/sources';
import type { PageSize } from './geometry';
import { MIXED_FOLDERS } from './limits';
import { PDF_MAX_BYTES, THUMBNAIL, type ImagesPdfInput, type ImagesPdfSummary } from './protocol';

/*
 * One PDF on the page (docs/file-tools-design.md, feature (b)): a save run into the folder (room
 * checked and the run's record written before anything is made), then a tool run in the PDF
 * worker over the images in the order chosen, its PDF saved as a new file under the next free
 * name, signed as the weakest of the images. It runs as a row in the transfers panel; Cancel, a
 * refusal, a lock or a sign-out leaves nothing (the save run deletes what it published).
 */

export type ImagesPdfJob = {
    folder: DriveNode;
    /* The folder as the person knows it ("My files" for their own top folder). */
    folderName: string;
    images: DriveNode[];
    size: PageSize;
    margin: boolean;
    name: string;
};

const THUMBNAIL_EDGE = 512;

/* The person's words for each refusal the worker may send, image by image. */
export function imagesPdfRefusals(names: readonly string[]): Record<string, string> {
    const words: Record<string, string> = {
        'too-large': 'The PDF would be too large. Choose fewer images.',
    };
    names.forEach((name, index) => {
        words[`damaged:${index}`] =
            `“${name}” is damaged, or isn’t an image HushOS can put in a PDF.`;
        words[`unsupported:${index}`] = `HushOS can’t put “${name}” in a PDF.`;
        words[`heic:${index}`] =
            `This browser can’t open HEIC photos such as “${name}”. Use Safari or the HushOS app.`;
        words[`too-many-pixels:${index}`] = `“${name}” is too large to put in a PDF here.`;
        words[`animated:${index}`] = `“${name}” is animated. HushOS can’t put it in a PDF.`;
        words[`too-large-to-decode:${index}`] =
            `“${name}” is too large here. Save it as a JPEG or PNG first.`;
    });
    return words;
}

export function imagesPdfWorker() {
    return new Worker(new URL('./images-pdf.tool-worker.ts', import.meta.url), {
        type: 'module',
        name: 'images-pdf',
    });
}

/*
 * Starts One PDF; its row in the transfers panel says how it goes. Resolves once it has ended,
 * however it ended; never throws.
 */
export async function makeImagesPdf(queryClient: QueryClient, job: ImagesPdfJob) {
    let cancelled = false;
    let save: SaveRun | null = null;
    let tool: ToolRun<ImagesPdfSummary> | null = null;
    const row = toolRunRows.add(
        {
            title: `Making ${job.name}`,
            cancelQuestion: 'Stop making the PDF?',
            cancelWarning: 'What was made so far is deleted.',
            phase: 'making',
            line: 'Starting',
            progress: null,
            uploadId: null,
        },
        () => {
            if (cancelled) return;
            cancelled = true;
            row.update({ phase: 'stopping', line: 'Stopping' });
            tool?.cancel();
            void save?.cancel();
        },
    );
    const total = job.images.reduce((sum, node) => sum + (nodeSize(node) ?? 0), 0);
    try {
        // The PDF goes beside its images: all of them in this one folder, or none is converted.
        if (
            job.images.some(
                (node) =>
                    node.parentId !== job.folder.id || node.workspaceId !== job.folder.workspaceId,
            )
        )
            throw new Error(MIXED_FOLDERS);
        const images = await checkedNodes(job.images);
        save = await startSaveRun(queryClient, {
            targets: [job.folder],
            results: [{ sourcesSize: total }],
        });
        if (cancelled) throw new ToolCancelled();
        const sources = images.map((node) => ({ node, source: 'drive' as const }));
        let thumbnail: Uint8Array | null = null;
        // Set by onOutput, below: a cast, so the checker doesn't take it for null forever.
        let saving = null as Promise<NodeView | null> | null;
        const run = save;
        tool = startToolRun<ImagesPdfInput, ImagesPdfSummary>({
            label: `Making ${job.name}`,
            worker: imagesPdfWorker,
            input: {
                name: job.name,
                size: job.size,
                margin: job.margin,
                thumbnail: { edge: THUMBNAIL_EDGE, maxBytes: THUMBNAIL_MAX_BYTES },
            },
            sources: job.images.map(driveSource),
            maxOutputs: 2,
            maxTotalBytes: PDF_MAX_BYTES + THUMBNAIL_MAX_BYTES,
            refusals: imagesPdfRefusals(job.images.map((node) => node.name)),
            onOutput: (output) => {
                // The thumbnail comes first, if at all: small, a JPEG, kept as a copy.
                if (output.name === THUMBNAIL && !saving) {
                    if (output.mime === 'image/jpeg' && output.size <= THUMBNAIL_MAX_BYTES)
                        thumbnail = new Uint8Array(output.bytes).slice();
                    output.release();
                    return;
                }
                if (saving || output.mime !== 'application/pdf') {
                    output.release();
                    return;
                }
                row.update({ phase: 'saving', line: 'Saving', progress: null });
                saving = run
                    .file({
                        name: job.name,
                        bytes: new Uint8Array(output.bytes),
                        mime: 'application/pdf',
                        sources,
                        thumbnail,
                        into: job.folder,
                        onQueued: (uploadId) => row.update({ uploadId }),
                    })
                    .finally(() => output.release());
                // Heard once it settles below; a rejection here is never left unheard.
                saving.catch(() => {});
            },
        });
        const count = images.length;
        const show = (state: ToolRunState) => {
            if (cancelled) return;
            if (state.status === 'waiting')
                row.update({
                    phase: 'waiting',
                    line: `Waiting for ${lower(state.behind)} to finish`,
                });
            if (state.status === 'running' && !saving) {
                const done = Math.min(state.done, count);
                row.update({
                    phase: 'making',
                    line: `${done} of ${count} ${count === 1 ? 'image' : 'images'}`,
                    progress: { value: state.done, max: state.total ?? count + 1 },
                });
            }
        };
        // As it is now (waiting behind another run, perhaps), then as it changes.
        show(tool.getState());
        tool.subscribe(show);
        await tool.result;
        if (!saving) throw new Error(TOOL_FAILED);
        await saving;
        // Saved either way: a record this device wouldn't retire only means the next open asks about it.
        const retired = await endRun(save);
        row.update({
            phase: 'done',
            line: retired
                ? `Saved in ${job.folderName}`
                : `Saved in ${job.folderName}. ${MAY_ASK_AGAIN}`,
            progress: null,
        });
    } catch (error) {
        tool?.cancel();
        const stopped = save ? await save.cancel().catch(() => null) : null;
        if (error instanceof SaveRefused && error.reason === 'no-room' && error.room)
            openStorageFull();
        row.update({
            phase: 'failed',
            line: failureWords(error, stopped, cancelled),
            progress: null,
            // Its upload, if one began, stays claimed: one failed row, never a second with the PDF's name.
        });
    }
}

function failureWords(error: unknown, stopped: RunStopped | null, cancelled: boolean) {
    if (error instanceof RunStopped) return error.message;
    if (error instanceof SaveRefused) return error.message;
    // The run's clean-up says it all when it couldn't finish, or when the run was asked to stop.
    if (stopped && (cancelled || error instanceof ToolCancelled || stopped.cleanup === 'left'))
        return stopped.message;
    if (cancelled || error instanceof ToolCancelled) return 'Cancelled. Nothing was saved.';
    return error instanceof Error && error.message ? error.message : TOOL_FAILED;
}

const lower = (label: string) => label.charAt(0).toLowerCase() + label.slice(1);
