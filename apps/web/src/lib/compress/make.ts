import type { DriveNode } from '@hushos/drive/client';
import { endRun, MAY_ASK_AGAIN, type SaveRun } from '@hushos/drive/save-runs';
import { UploadFeed } from '@hushos/drive/upload-feed';
import type { QueryClient } from '@tanstack/react-query';
import { openStorageFull } from '@/components/drive/dialogs/storage-full-dialog';
import { checkedSources } from '@/lib/drive/checked';
import { folderQueryOptions } from '@/lib/drive/drive';
import { RunStopped, SaveRefused, startSaveRun } from '@/lib/drive/runs/save-runs';
import { toolRunRows } from '@/lib/drive/runs/tool-run-rows';
import { toolBudget } from '@/lib/tools/budget';
import { OUTPUT_MIN_CHARGE, TOOL_FAILED } from '@/lib/tools/protocol';
import { startToolRun, ToolCancelled, type ToolOutput, type ToolRunState } from '@/lib/tools/run';
import { driveSource } from '@/lib/tools/sources';
import { COMPRESS_LIMITS, zipLength } from './format';
import { SIZES, SIZES_MAX_BYTES, ZIP, type CompressInput, type Sizes } from './protocol';
import type { Walked } from './selection';
import { selectionSource } from './source';
import { compressRefusals, compressWords } from './words';

/*
 * Compress on the page (docs/file-tools-design.md, feature (f)). A save run into the folder first
 * (the room for the zip at its most, every file stored, checked and the run's record written before
 * anything is read), then one tool run over the selection's files (source.ts) whose first result is
 * what it measured. From that the page works out the zip's length itself (format.ts) and begins one
 * upload of exactly that length; the zip follows in pieces of exactly 8 MiB but the last, each held to
 * the length:
 *
 * - a zip of at most 256 MiB is gathered and saved whole when its last piece comes, so its upload can
 *   start over like any other;
 * - a longer one streams: each piece is fed to its one upload (@hushos/drive/upload-feed) as the
 *   upload makes room and released once the store has it, so the budget counts the pieces held, never
 *   the zip. The feed ends only once every byte came and the worker said it is done.
 *
 * All or nothing: a cancel, a refusal, a failure, a 402, a lock or a sign-out cancels the save run,
 * which aborts the upload (its reservation let go) or deletes the zip if it landed. A closed tab
 * leaves the run's row, which the next open offers to delete.
 */

export function compressWorker() {
    return new Worker(new URL('./compress.tool-worker.ts', import.meta.url), {
        type: 'module',
        name: 'compress',
    });
}

export type CompressJob = {
    folder: DriveNode;
    /* The folder as the person knows it ("My files" for their own top folder). */
    folderName: string;
    walked: Walked;
    /* The zip's name, as the dialog showed it: the save path takes the next free one. */
    name: string;
};

/* The page's own reading of what the worker measured: refused unless every entry is in shape. */
export function readSizes(walked: Walked, output: Pick<ToolOutput, 'name' | 'mime' | 'bytes'>) {
    if (output.name !== SIZES || output.mime !== 'application/json') throw new Error(TOOL_FAILED);
    if (output.bytes.byteLength > SIZES_MAX_BYTES) throw new Error(TOOL_FAILED);
    let sizes: Sizes;
    try {
        sizes = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(output.bytes));
    } catch {
        throw new Error(TOOL_FAILED);
    }
    const { entries } = walked.plan;
    if (
        !Array.isArray(sizes?.stored) ||
        !Array.isArray(sizes?.packed) ||
        sizes.stored.length !== entries.length ||
        sizes.packed.length !== entries.length
    )
        throw new Error(TOOL_FAILED);
    entries.forEach((entry, i) => {
        const stored = sizes.stored[i];
        const packed = sizes.packed[i];
        if (
            typeof stored !== 'boolean' ||
            typeof packed !== 'number' ||
            !Number.isSafeInteger(packed)
        )
            throw new Error(TOOL_FAILED);
        // Stored: its own size. Deflated: smaller than it (else it would be stored), and never what is stored by name.
        const fine = stored
            ? packed === entry.size
            : !entry.stored && packed >= 0 && packed < entry.size;
        if (!fine) throw new Error(TOOL_FAILED);
    });
    return zipLength(entries, sizes.packed);
}

/*
 * Starts Compress; its row in the transfers panel says how it goes. Resolves once it has ended,
 * however it ended; never throws.
 */
export async function compressSelection(queryClient: QueryClient, job: CompressJob) {
    let cancelled = false;
    let save: SaveRun | null = null;
    let tool: { cancel(): void } | null = null;
    const row = toolRunRows.add(
        {
            title: compressWords.rowTitle(job.name),
            cancelQuestion: compressWords.cancelQuestion,
            cancelWarning: compressWords.cancelWarning,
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
    // What stops the run from inside a callback: the sizes out of shape, a piece not the next.
    let failure: unknown = null;
    const stop = (error: unknown) => {
        failure ??= error;
        tool?.cancel();
    };
    let stopFit = () => {};
    // A zip held whole: its pieces, released together once its upload lands, or here when it never
    // starts (a worker that ends short leaves its results with the run, charged to the budget).
    const held: ToolOutput[] = [];
    let heldUploading = false;
    const { walked } = job;
    try {
        // The zip goes beside what it is made of: the folder they are all in, in its workspace.
        const top = walked.items.flatMap((item, i) =>
            item.parent === null ? [walked.nodes[i]!] : [],
        );
        if (
            top.some(
                (node) =>
                    node.parentId !== job.folder.id || node.workspaceId !== job.folder.workspaceId,
            )
        )
            throw new Error(compressWords.mixedFolders);
        const sources = await checkedSources(walked.sources, walked.nodes);
        save = await startSaveRun(queryClient, {
            targets: [job.folder],
            results: [{ size: walked.plan.most, thumbnail: false }],
        });
        if (cancelled) throw new ToolCancelled();
        const run = save;
        const { entries } = walked.plan;
        const files = entries.filter((entry) => !entry.folder);
        const piece = COMPRESS_LIMITS.pieceBytes;
        /* Settles once `charge` more fits under the budget (at once if it does); let go of when the run ends. */
        const fits = (charge: number) =>
            new Promise<void>((resolve) => {
                stopFit = toolBudget.whenFits(Math.max(charge, OUTPUT_MIN_CHARGE), resolve);
            });
        let length: number | null = null;
        let received = 0;
        let saving: Promise<unknown> | null = null;
        let feed: UploadFeed | null = null;
        const save_ = (bytes: Uint8Array[] | UploadFeed) => {
            const saved = run.file({
                name: job.name,
                bytes,
                mime: 'application/zip',
                sources,
                thumbnail: null,
                into: job.folder,
                onQueued: (uploadId) => row.update({ phase: 'saving', line: 'Saving', uploadId }),
            });
            // The first failure stops the run at once, said in its own words.
            saved.catch((error: unknown) => stop(error));
            return saved;
        };
        const tool_ = startToolRun<CompressInput, { entries: number }>({
            label: compressWords.rowTitle(job.name),
            worker: compressWorker,
            input: {
                entries,
                keepBytes: COMPRESS_LIMITS.keepBytes,
                pieceBytes: piece,
            },
            sources: [
                selectionSource(
                    files.map((entry) => ({
                        size: entry.size,
                        open: () => driveSource(walked.nodes[entry.item]!),
                    })),
                ),
            ],
            // The sizes, then the zip in pieces, at most its length at its most: the page's own caps.
            maxOutputs: 1 + Math.ceil(walked.plan.most / piece),
            maxTotalBytes: SIZES_MAX_BYTES + walked.plan.most,
            refusals: compressRefusals,
            onOutput: (output: ToolOutput) => {
                if (length === null) {
                    try {
                        length = readSizes(walked, output);
                    } catch (error) {
                        output.release();
                        stop(error);
                        return;
                    }
                    output.release();
                    if (length > COMPRESS_LIMITS.holdBytes) {
                        feed = new UploadFeed(length);
                        const fed = feed;
                        saving = save_(fed);
                        // An upload that ends before its feed did lets every piece go.
                        saving.catch((error: unknown) => {
                            fed.fail(error instanceof Error ? error : new Error(TOOL_FAILED));
                            fed.close();
                        });
                    } else
                        row.update({
                            line: compressWords.packing,
                            progress: { value: 0, max: length },
                        });
                    return fits(Math.min(piece, length));
                }
                // Each piece exactly the next of the zip: 8 MiB, the last what is left.
                const expected = Math.min(piece, length - received);
                if (
                    output.name !== ZIP ||
                    output.mime !== null ||
                    expected <= 0 ||
                    output.size !== expected
                ) {
                    output.release();
                    stop(new Error(TOOL_FAILED));
                    return;
                }
                received += output.size;
                const last = received === length;
                const rest = Math.min(piece, length - received);
                if (!feed) {
                    held.push(output);
                    if (!cancelled) row.update({ progress: { value: received, max: length } });
                    if (last) {
                        heldUploading = true;
                        saving = save_(held.map((each) => new Uint8Array(each.bytes)));
                        void saving
                            .finally(() => {
                                for (const each of held) each.release();
                            })
                            .catch(() => {});
                    }
                    return last ? undefined : fits(rest);
                }
                const fed = feed;
                const pushed = fed.push(new Uint8Array(output.bytes), () => output.release());
                // Taken by the upload is not let go of: the pieces it holds are still charged.
                return pushed.then(
                    () => (last ? undefined : fits(rest)),
                    (error: unknown) => stop(error),
                );
            },
        });
        tool = tool_;
        const show = (state: ToolRunState) => {
            if (cancelled || length !== null) return;
            if (state.status === 'waiting')
                row.update({
                    phase: 'waiting',
                    line: `Waiting for ${lower(state.behind)} to finish`,
                });
            if (state.status === 'running' && state.total !== null && state.done >= 0)
                row.update({
                    phase: 'making',
                    line: compressWords.reading(state.done, files.length),
                    progress: { value: state.done, max: Math.max(1, files.length) },
                });
        };
        show(tool_.getState());
        tool_.subscribe(show);
        await tool_.result.catch((error: unknown) => {
            throw failure ?? error;
        });
        if (failure) throw failure;
        if (length === null || received !== length || !saving) throw new Error(TOOL_FAILED);
        // Every byte came and the worker checked every file: the upload may complete.
        (feed as UploadFeed | null)?.end();
        await (saving as Promise<unknown>);
        const retired = await endRun(run);
        void queryClient.invalidateQueries({
            queryKey: folderQueryOptions(job.folder.id, job.folder.workspaceId).queryKey,
        });
        row.update({
            phase: 'done',
            line: retired
                ? compressWords.savedIn(job.folderName)
                : `${compressWords.savedIn(job.folderName)}. ${MAY_ASK_AGAIN}`,
            progress: null,
        });
    } catch (error) {
        const cause = failure ?? error;
        tool?.cancel();
        const stopped = save ? await (save as SaveRun).cancel().catch(() => null) : null;
        if (error instanceof SaveRefused && error.reason === 'no-room' && error.room)
            openStorageFull();
        row.update({
            phase: 'failed',
            line: failureWords(cause, stopped, cancelled),
            progress: null,
        });
        void queryClient.invalidateQueries({
            queryKey: folderQueryOptions(job.folder.id, job.folder.workspaceId).queryKey,
        });
    } finally {
        stopFit();
        if (!heldUploading) for (const each of held.splice(0)) each.release();
    }
}

function failureWords(error: unknown, stopped: RunStopped | null, cancelled: boolean) {
    if (error instanceof RunStopped) return error.message;
    if (error instanceof SaveRefused) return error.message;
    if (stopped && (cancelled || error instanceof ToolCancelled || stopped.cleanup === 'left'))
        return stopped.message;
    if (cancelled || error instanceof ToolCancelled) return 'Cancelled. Nothing was saved.';
    return error instanceof Error && error.message ? error.message : TOOL_FAILED;
}

const lower = (label: string) => label.charAt(0).toLowerCase() + label.slice(1);
