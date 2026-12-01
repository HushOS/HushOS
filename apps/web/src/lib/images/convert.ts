import type { NodeView } from '@hushos/drive/api';
import type { DriveNode } from '@hushos/drive/client';
import { THUMBNAIL_MAX_BYTES } from '@hushos/drive/protocol';
import { endRun, type SaveRun } from '@hushos/drive/save-runs';
import type { QueryClient } from '@tanstack/react-query';
import { openStorageFull } from '@/components/drive/dialogs/storage-full-dialog';
import { nodeSize } from '@/lib/drive/drive';
import { RunStopped, SaveRefused, startSaveRun } from '@/lib/drive/runs/save-runs';
import { toolRunRows } from '@/lib/drive/runs/tool-run-rows';
import { transfers } from '@/lib/drive/transfers/transfers';
import { RESULT_MAX_BYTES, TOOL_FAILED } from '@/lib/tools/protocol';
import { startToolRun, ToolCancelled, type ToolRun, type ToolRunState } from '@/lib/tools/run';
import { driveSource } from '@/lib/tools/sources';
import { ConvertLedger, LedgerBroken } from './ledger';
import {
    CONVERT_MAX_BYTES,
    CONVERT_MAX_IMAGES,
    CONVERT_MAX_PIXELS,
    MIXED_FOLDERS,
    oneFolder,
    type ConvertFormat,
} from './limits';
import {
    VIPS_MODULE,
    type ConvertInput,
    type ConvertSummary,
    type LookInput,
    type LookSummary,
} from './protocol';
import { vipsModule } from './vips-module';

/*
 * Image conversion on the page (docs/file-tools-design.md, feature (e)): a save run into the
 * images' folder (room checked as the images' total plus 1%, the run recorded before anything is
 * made), then a tool run for each image in turn, in an image worker given that image alone. Each
 * result is saved beside its image as it comes, under the next free name, signed as its own image
 * is; the next image waits for the budget's room. It runs as a row in the transfers panel; Cancel, a
 * refusal, a lock or a sign-out leaves nothing (the save run deletes what it published).
 */

export type ConvertJob = {
    folder: DriveNode;
    /* The folder as the person knows it ("My files" for their own top folder). */
    folderName: string;
    images: DriveNode[];
    format: ConvertFormat;
    longest: number | null;
    strip: boolean;
};

const THUMBNAIL_EDGE = 512;

export function imagesWorker() {
    return new Worker(new URL('./images.tool-worker.ts', import.meta.url), {
        type: 'module',
        name: 'images',
    });
}

/* The person's words for each refusal the worker may send, image by image. */
export function convertRefusals(names: readonly string[]): Record<string, string> {
    const words: Record<string, string> = {};
    names.forEach((name, index) => {
        words[`damaged:${index}`] = `“${name}” is damaged, or isn’t an image HushOS can convert.`;
        words[`heic:${index}`] =
            `This browser can’t open HEIC photos such as “${name}”. Use Safari, or HushOS on your phone.`;
        words[`too-many-pixels:${index}`] =
            `“${name}” is larger than 100 megapixels, too large to convert here.`;
        words[`too-large-source:${index}`] =
            `“${name}” is larger than 64 MB, too large to convert here.`;
        words[`too-large:${index}`] =
            `“${name}” would be larger than 256 MB converted. Choose a smaller size or another format.`;
        words[`too-much-memory:${index}`] =
            `“${name}” is too large to convert to this format in the browser. Choose a smaller size or another format.`;
    });
    return words;
}

/*
 * The dialog's look: each image's stored size from its header, for the large-file card. A viewer's
 * look, so it never waits behind a run; null for an image whose header it couldn't read (the run
 * checks again, on the decoded image).
 */
export function lookAtImages(images: DriveNode[]) {
    const look = startToolRun<LookInput, LookSummary>({
        label: 'Reading the images',
        worker: imagesWorker,
        input: { mode: 'look' },
        sources: images.map(driveSource),
        viewer: true,
    });
    const result = look.result.then(({ sizes }) => {
        if (!Array.isArray(sizes) || sizes.length !== images.length) throw new Error(TOOL_FAILED);
        return sizes.map((size) =>
            size &&
            Number.isSafeInteger(size.width) &&
            Number.isSafeInteger(size.height) &&
            size.width > 0 &&
            size.height > 0
                ? { width: size.width, height: size.height }
                : null,
        );
    });
    return { result, cancel: () => look.cancel() };
}

/*
 * Starts a conversion; its row in the transfers panel says how it goes. Resolves once it has ended,
 * however it ended; never throws.
 */
export async function convertImages(queryClient: QueryClient, job: ConvertJob) {
    let cancelled = false;
    let save: SaveRun | null = null;
    let tool: ToolRun<ConvertSummary> | null = null;
    const count = job.images.length;
    const title = count === 1 ? `Converting ${job.images[0]!.name}` : `Converting ${count} images`;
    const claims = new Set<string>();
    // The first upload that fails stops the run at once; its words are the row's.
    let uploadFailed: unknown = null;
    const row = toolRunRows.add(
        {
            title,
            cancelQuestion: 'Stop converting?',
            cancelWarning: 'What was converted so far is deleted.',
            phase: 'making',
            line: 'Starting',
            progress: null,
            uploadId: null,
            claims,
        },
        () => {
            if (cancelled) return;
            cancelled = true;
            row.update({ phase: 'stopping', line: 'Stopping' });
            tool?.cancel();
            void save?.cancel();
        },
    );
    try {
        // Each result goes beside its image: all of them in this one folder, or none is converted.
        if (
            !oneFolder(job.images) ||
            job.images.some(
                (node) =>
                    node.parentId !== job.folder.id || node.workspaceId !== job.folder.workspaceId,
            )
        )
            throw new Error(MIXED_FOLDERS);
        if (count === 0 || count > CONVERT_MAX_IMAGES)
            throw new Error(`Convert at most ${CONVERT_MAX_IMAGES} images at a time.`);
        if (job.images.some((node) => (nodeSize(node) ?? 0) > CONVERT_MAX_BYTES))
            throw new Error('One of these images is larger than 64 MB, too large to convert here.');
        save = await startSaveRun(queryClient, {
            targets: [job.folder],
            results: job.images.map((node) => ({ sourcesSize: nodeSize(node) ?? 0 })),
        });
        const run = save;
        if (cancelled) throw new ToolCancelled();
        // The WebAssembly is fetched now, the first time; a failure stops the run (its record goes with it).
        const module = await vipsModule();
        if (cancelled) throw new ToolCancelled();
        const saving: Promise<NodeView | null>[] = [];
        let saved = 0;
        /*
         * One worker an image, each given that image alone: what it hands back can only be made
         * from it, so each result is signed as its own image is, never another's mark laundered
         * onto it (a worker given the whole batch could put an unverified image's pixels under a
         * verified one's name). Each also starts with a fresh heap, as the memory plan assumes.
         */
        for (const [index, source] of job.images.entries()) {
            if (cancelled) throw new ToolCancelled();
            const ledger = new ConvertLedger(
                [source.name],
                job.format,
                job.longest !== null,
                THUMBNAIL_MAX_BYTES,
            );
            let thumbnail: Uint8Array | null = null;
            const one = startToolRun<ConvertInput, ConvertSummary>({
                label: title,
                worker: imagesWorker,
                input: {
                    mode: 'convert',
                    names: [source.name],
                    format: job.format,
                    longest: job.longest,
                    strip: job.strip,
                    maxPixels: CONVERT_MAX_PIXELS,
                    thumbnail: { edge: THUMBNAIL_EDGE, maxBytes: THUMBNAIL_MAX_BYTES },
                },
                modules: { [VIPS_MODULE]: module },
                sources: [driveSource(source)],
                maxOutputs: 2,
                maxTotalBytes: RESULT_MAX_BYTES + THUMBNAIL_MAX_BYTES,
                refusals: convertRefusals([source.name]),
                onOutput: (output) => {
                    let expected;
                    try {
                        expected = ledger.take(output.name, output.mime, output.size);
                    } catch (error) {
                        output.release();
                        throw error;
                    }
                    if (expected.kind === 'thumbnail') {
                        // Kept as a copy (an empty one is none); the image it belongs to comes next.
                        thumbnail = output.size ? new Uint8Array(output.bytes).slice() : null;
                        output.release();
                        return;
                    }
                    let queued: string | null = null;
                    const saved$ = run
                        .file({
                            name: expected.name,
                            bytes: new Uint8Array(output.bytes),
                            mime: expected.mime,
                            // Signed as its own image is, the one its worker was given.
                            sources: [{ node: source, source: 'drive' }],
                            thumbnail,
                            into: job.folder,
                            onQueued: (uploadId) => {
                                queued = uploadId;
                                claims.add(uploadId);
                            },
                        })
                        .then((view) => {
                            // Landed: its upload leaves the panel's list, the run's row says it.
                            if (queued) {
                                claims.delete(queued);
                                transfers.remove(queued);
                            }
                            saved++;
                            return view;
                        })
                        .finally(() => output.release());
                    thumbnail = null;
                    saved$.catch((error: unknown) => {
                        if (uploadFailed !== null) return;
                        uploadFailed = error;
                        tool?.cancel();
                    });
                    saving.push(saved$);
                },
            });
            tool = one;
            const show = (state: ToolRunState) => {
                if (cancelled || tool !== one) return;
                if (state.status === 'waiting')
                    row.update({
                        phase: 'waiting',
                        line: `Waiting for ${lower(state.behind)} to finish`,
                    });
                if (state.status === 'running')
                    row.update({
                        phase: 'making',
                        line: `${index} of ${count} ${count === 1 ? 'image' : 'images'}`,
                        progress: { value: index + Math.min(state.done, 1), max: count },
                    });
            };
            // As it is now (waiting behind another run, perhaps), then as it changes.
            show(one.getState());
            one.subscribe(show);
            const summary = await one.result;
            if (!ledger.complete || summary.images?.length !== 1) throw new Error(TOOL_FAILED);
            if (uploadFailed !== null) throw uploadFailed;
        }
        row.update({ phase: 'saving', line: 'Saving', progress: null });
        await Promise.all(saving);
        // Saved either way: a record this device wouldn't retire only means the next open asks about it.
        const retired = await endRun(run);
        const outcome = `${saved} ${saved === 1 ? 'image' : 'images'} converted`;
        row.update({
            phase: 'done',
            line: retired
                ? `Saved in ${job.folderName}`
                : `Saved in ${job.folderName}. You may be asked about it next time.`,
            progress: null,
            outcome,
        });
    } catch (caught) {
        const error = uploadFailed ?? caught;
        tool?.cancel();
        const stopped = save ? await save.cancel().catch(() => null) : null;
        if (error instanceof SaveRefused && error.reason === 'no-room' && error.room)
            openStorageFull();
        row.update({
            phase: 'failed',
            line: failureWords(error, stopped, cancelled),
            progress: null,
        });
    } finally {
        // Each upload this run queued leaves the panel with it: its image is in the folder, or gone.
        for (const id of claims)
            void Promise.resolve(transfers.cancel(id))
                .catch(() => {})
                .then(() => transfers.remove(id));
    }
}

function failureWords(error: unknown, stopped: RunStopped | null, cancelled: boolean) {
    if (error instanceof RunStopped) return error.message;
    if (error instanceof SaveRefused) return error.message;
    if (error instanceof LedgerBroken)
        return stopped?.cleanup === 'left' ? stopped.message : TOOL_FAILED;
    // The run's clean-up says it all when it couldn't finish, or when the run was asked to stop.
    if (stopped && (cancelled || error instanceof ToolCancelled || stopped.cleanup === 'left'))
        return stopped.message;
    if (cancelled || error instanceof ToolCancelled) return 'Cancelled. Nothing was saved.';
    return error instanceof Error && error.message ? error.message : TOOL_FAILED;
}

const lower = (label: string) => label.charAt(0).toLowerCase() + label.slice(1);
