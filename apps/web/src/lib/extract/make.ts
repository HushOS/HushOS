import type { DriveNode } from '@hushos/drive/client';
import { endRun, MAY_ASK_AGAIN, type SaveRun } from '@hushos/drive/save-runs';
import { UploadFeed } from '@hushos/drive/upload-feed';
import type { QueryClient } from '@tanstack/react-query';
import { openStorageFull } from '@/components/drive/dialogs/storage-full-dialog';
import { checkedNodes } from '@/lib/drive/checked';
import { folderQueryOptions } from '@/lib/drive/drive';
import { RunStopped, SaveRefused, startSaveRun } from '@/lib/drive/runs/save-runs';
import { toolRunRows } from '@/lib/drive/runs/tool-run-rows';
import { transfers } from '@/lib/drive/transfers/transfers';
import { OUTPUT_MIN_CHARGE, TOOL_FAILED } from '@/lib/tools/protocol';
import { startToolRun, ToolCancelled, type ToolOutput } from '@/lib/tools/run';
import { toolBudget } from '@/lib/tools/budget';
import { driveSource } from '@/lib/tools/sources';
import { archiveFormatOf } from '@/lib/archives/format';
import { DESTINATION_MISMATCH, isArchiveFolder } from './entry';
import { EXTRACT_LIMITS } from './plan';
import { ExtractLedger, ExtractMismatch, fitsBelow, readManifest } from './ledger';
import {
    MANIFEST_MAX_BYTES,
    type ExtractInput,
    type InspectSummary,
    type Manifest,
} from './protocol';
import { extractRefusals, extractWords, folderNameFor, leftWords } from './words';

/*
 * Extract on the page (docs/file-tools-design.md, feature (d)).
 *
 * - **The dialog's look** (`inspectArchive`) is a viewer's look in the extraction's worker: what
 *   the archive holds, whether the password opens it, or why it is refused before anything is made.
 * - **The run** (`extractArchive`) is one tool run whose first result is the plan. Holding the worker
 *   there (the harness accepts the plan only once its promise settles), the page checks the plan,
 *   the depth below the destination, and the room for every file declared (a save run, refused
 *   before anything exists), then makes the new folder and its whole tree. Only then is the first
 *   file inflated; each is saved into its folder as it comes, and released as its upload lands, so
 *   at most 512 MiB wait for upload. A file too large to hold whole comes in pieces, each fed to
 *   its one upload (@hushos/drive/upload-feed) as the upload makes room and released once the
 *   store has it: the budget counts the pieces held, never the file's size. Its last piece comes
 *   only once the worker checked the entry, so a damaged one never completes its upload.
 * - **All or nothing**: a cancel, a refusal, a failure, a 402, a lock or a sign-out cancels the
 *   save run, which deletes the new folder forever with everything in it (or trashes it where the
 *   person may not delete forever). A closed tab leaves the run's row, which the next open offers
 *   to delete ("Extracting into a folder was interrupted").
 */

export function extractWorker() {
    return new Worker(new URL('./extract.tool-worker.ts', import.meta.url), {
        type: 'module',
        name: 'extract',
    });
}

export type Inspected = { ok: true; summary: InspectSummary } | { ok: false; message: string };

/* What the archive holds, for the dialog; `cancel` stops the look (the dialog closed). */
export function inspectArchive(node: DriveNode, password: string | null) {
    const run = startToolRun<ExtractInput, InspectSummary>({
        label: extractWords.reading,
        worker: extractWorker,
        input: {
            kind: 'inspect',
            password,
            format: archiveFormatOf(node.name, node.metadata?.mime) ?? 'zip',
        },
        sources: [driveSource(node)],
        viewer: true,
        maxOutputs: 1,
        maxTotalBytes: 1,
        refusals: extractRefusals,
    });
    const result = run.result.then(
        (raw): Inspected => {
            const value = raw as Record<string, unknown>;
            const counts = ['files', 'folders', 'total', 'depth', 'left', 'mac'] as const;
            const password = value?.password;
            if (
                counts.some(
                    (key) => typeof value?.[key] !== 'number' || !Number.isSafeInteger(value[key]),
                ) ||
                !['none', 'needed', 'ok', 'wrong'].includes(password as string)
            )
                throw new Error(TOOL_FAILED);
            return { ok: true, summary: value as unknown as InspectSummary };
        },
        (error: unknown): Inspected => {
            if (error instanceof ToolCancelled) throw error;
            return { ok: false, message: error instanceof Error ? error.message : TOOL_FAILED };
        },
    );
    return { result, cancel: () => run.cancel() };
}

export type ExtractJob = {
    archive: DriveNode;
    /* The folder the archive is in, where the new folder goes. */
    folder: DriveNode;
    password: string | null;
};

/* Runs `make` for each item with at most `limit` at a time; each waits on what it needs itself. */
function pool(limit: number) {
    let active = 0;
    const waiting: (() => void)[] = [];
    return async <T>(work: () => Promise<T>) => {
        if (active >= limit) await new Promise<void>((go) => waiting.push(go));
        active++;
        try {
            return await work();
        } finally {
            active--;
            waiting.shift()?.();
        }
    };
}

/*
 * Starts the extraction; its row in the transfers panel says how it goes. Resolves once it has
 * ended, however it ended; never throws.
 */
export async function extractArchive(queryClient: QueryClient, job: ExtractJob) {
    let cancelled = false;
    let save: SaveRun | null = null;
    let tool: { cancel(): void } | null = null;
    // The uploads this run queued: the panel shows them under the run's row, never as rows of their own.
    const claims = new Set<string>();
    const row = toolRunRows.add(
        {
            title: extractWords.rowTitle(job.archive.name),
            cancelQuestion: extractWords.cancelQuestion,
            cancelWarning: extractWords.cancelWarning,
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
    // What stops the run from inside a callback: the plan out of shape, a file not the next planned.
    let failure: unknown = null;
    const stop = (error: unknown) => {
        failure ??= error;
        tool?.cancel();
    };
    let manifest: Manifest | null = null;
    // The plan's handling, which starts the save run: a stop waits for it, so a run it starts late is cancelled too.
    let planning: Promise<void> | null = null;
    // A wait for the next file to fit: let go of when the run ends.
    let stopFit = () => {};
    let top = '';
    try {
        // The folder written into is the archive's own, in its own workspace: a listing answered for another
        // (a folder id cached from another mounted workspace) is never written into.
        if (!isArchiveFolder(job.archive, job.folder)) throw new Error(DESTINATION_MISMATCH);
        const listing = await queryClient.fetchQuery(
            folderQueryOptions(job.folder.id, job.folder.workspaceId),
        );
        const [archive] = await checkedNodes([job.archive]);
        // Stopped while the folder was looked up: no worker starts.
        if (cancelled) throw new ToolCancelled();
        const destinationDepth = listing.ancestors.length;
        const sources = [{ node: archive!, source: 'drive' as const }];
        const saving: Promise<unknown>[] = [];
        let ledger: ExtractLedger | null = null;
        let into: DriveNode[] = [];
        let saved = 0;
        let savedBytes = 0;
        const make = pool(4);
        // The file being streamed now, if any, its upload, and how many of its bytes came.
        let feed: UploadFeed | null = null;
        let streaming: Promise<unknown> | null = null;
        let streamed = 0;
        /* Settles once `charge` more fits under the budget (at once if it does); let go of when the run ends. */
        const fits = (charge: number) =>
            new Promise<void>((resolve) => {
                stopFit = toolBudget.whenFits(Math.max(charge, OUTPUT_MIN_CHARGE), resolve);
            });
        /*
         * The next file is inflated only once it fits under the 512 MiB budget beside what waits for
         * upload (anything fits when nothing waits), not merely once the total dips under it: a file
         * held whole by its size, one that streams by a piece.
         */
        const fitNext = (index: number) => {
            // -1: the first planned file, before the plan is acknowledged.
            const next = manifest!.files[index + 1];
            if (!next) return;
            return fits(
                ledger!.held(index + 1)
                    ? next.size
                    : Math.min(EXTRACT_LIMITS.pieceBytes, next.size),
            );
        };
        const run = startToolRun<ExtractInput, { files: number }>({
            label: extractWords.rowTitle(job.archive.name),
            worker: extractWorker,
            input: {
                kind: 'extract',
                password: job.password,
                format: archiveFormatOf(job.archive.name, job.archive.metadata?.mime) ?? 'zip',
            },
            sources: [driveSource(job.archive)],
            // The plan, then every file (a streamed one in pieces): the page's own caps, whatever the worker says.
            maxOutputs:
                EXTRACT_LIMITS.entries +
                1 +
                Math.ceil(EXTRACT_LIMITS.totalBytes / EXTRACT_LIMITS.pieceBytes),
            maxTotalBytes: EXTRACT_LIMITS.totalBytes + MANIFEST_MAX_BYTES,
            refusals: extractRefusals,
            onOutput: (output: ToolOutput) => {
                if (!manifest) {
                    planning = planned(output);
                    // The plan is acknowledged once the first file fits too, as every later one is
                    // (fitNext): with 510 MiB already waiting, file zero's first 8 MiB would not.
                    // Outside `planning`, which a stop waits for: this wait is let go of instead.
                    return planning.then(() => fitNext(-1));
                }
                let taken: ReturnType<ExtractLedger['take']>;
                try {
                    taken = ledger!.take(output.name, output.mime, output.size);
                } catch (error) {
                    output.release();
                    stop(error);
                    return;
                }
                const { index, first, last } = taken;
                const file = manifest.files[index]!;
                if (first) {
                    // Held whole: its bytes, released once its upload lands. Too large: a feed of
                    // its pieces, each released once the store has it (UploadFeed).
                    const held = last;
                    feed = held ? null : new UploadFeed(file.size);
                    streamed = 0;
                    let queued: string | null = null;
                    const saving_ = save!
                        .file({
                            name: file.name,
                            bytes: feed ?? new Uint8Array(output.bytes),
                            mime: null,
                            sources,
                            thumbnail: null,
                            into: into[file.folder]!,
                            ...(file.modified !== null && { modified: file.modified }),
                            onQueued: (id) => {
                                queued = id;
                                claims.add(id);
                            },
                        })
                        .then(() => {
                            // Landed: its upload leaves the panel's list (thousands would otherwise wait there).
                            if (queued) {
                                claims.delete(queued);
                                transfers.remove(queued);
                            }
                            saved++;
                            savedBytes += file.size;
                            if (!cancelled)
                                row.update({
                                    line: extractWords.files(saved, manifest!.files.length),
                                    progress: {
                                        value: savedBytes,
                                        max: Math.max(1, manifest!.total),
                                    },
                                });
                        });
                    if (held) void saving_.finally(() => output.release()).catch(() => {});
                    else {
                        // An upload that ends before its feed did (refused, stopped: its uploads cancelled
                        // first, their bytes let go of in the worker) lets every piece go.
                        const fed = feed!;
                        void saving_.catch((error: unknown) => {
                            fed.fail(error instanceof Error ? error : new Error(TOOL_FAILED));
                            fed.close();
                        });
                    }
                    // The first upload that fails stops the run at once, said in its own words.
                    saving_.catch((error: unknown) => stop(error));
                    saving.push(saving_);
                    streaming = saving_;
                }
                if (!feed) return fitNext(index);
                // A piece: the worker waits until the upload took it (its window has room). Its room
                // in the budget goes back when the store has it, or the upload ends.
                const fed = feed;
                const upload = streaming!;
                const pushed = fed.push(new Uint8Array(output.bytes), () => output.release());
                streamed += output.size;
                if (last) {
                    // Every byte came, the entry checked out by the worker: its last parts may go.
                    fed.end();
                    feed = null;
                }
                // Taken by the upload is not let go of: the pieces it holds are still charged, so the next
                // piece waits for its own room under the budget, as the next file does.
                const rest = file.size - streamed;
                return pushed.then(
                    () => (last ? fitNext(index) : fits(Math.min(EXTRACT_LIMITS.pieceBytes, rest))),
                    // Refused: the upload ended. Its own words stop the run (the save path's), else these.
                    (error: unknown) =>
                        upload.then(
                            () => stop(error),
                            (ended: unknown) => stop(ended),
                        ),
                );
            },
        });
        tool = run;

        /* The plan: checked, room and depth asked, the tree made; the worker waits until this settles. */
        async function planned(output: ToolOutput) {
            try {
                if (output.size > MANIFEST_MAX_BYTES) throw new ExtractMismatch();
                const plan = readManifest(output.name, output.mime, output.bytes);
                output.release();
                if (!fitsBelow(destinationDepth, plan.depth))
                    throw new Error(extractRefusals['too-deep-here']);
                const run = await startSaveRun(queryClient, {
                    targets: [job.folder],
                    results: plan.files.map((file) => ({ size: file.size, thumbnail: false })),
                    tool: 'extract',
                });
                save = run;
                // Stopped while the run started: it is cancelled before anything is made (its row and lock go).
                if (cancelled || failure) throw failure ?? new ToolCancelled();
                const made = await run.folder(folderNameFor(job.archive.name), {
                    into: job.folder,
                    sources,
                });
                top = made.name;
                // Every folder after its parent, four at a time.
                const folders: Promise<DriveNode>[] = [Promise.resolve(made)];
                let done = 0;
                const total = plan.folders.length;
                if (total)
                    row.update({
                        line: extractWords.folders(0, total),
                        progress: { value: 0, max: total },
                    });
                for (const folder of plan.folders)
                    folders.push(
                        folders[folder.parent]!.then((parent) =>
                            make(() => run.folder(folder.name, { into: parent, sources })),
                        ).then((node) => {
                            done++;
                            if (!cancelled)
                                row.update({
                                    line: extractWords.folders(done, total),
                                    progress: { value: done, max: total },
                                });
                            return node;
                        }),
                    );
                for (const folder of folders) folder.catch(() => {});
                into = await Promise.all(folders);
                if (cancelled) throw new ToolCancelled();
                ledger = new ExtractLedger(plan.files);
                manifest = plan;
                row.update({
                    line: extractWords.files(0, plan.files.length),
                    progress: { value: 0, max: Math.max(1, plan.total) },
                });
            } catch (error) {
                output.release();
                stop(error);
                throw error;
            }
        }

        await run.result.catch((error: unknown) => {
            throw failure ?? error;
        });
        if (failure) throw failure;
        ledger!.complete();
        // Every file read: the line goes on counting what has landed.
        row.update({ phase: 'saving' });
        await Promise.all(saving);
        const retired = await endRun(save!);
        // The new folder in its place in the list.
        void queryClient.invalidateQueries({
            queryKey: folderQueryOptions(job.folder.id, job.folder.workspaceId).queryKey,
        });
        const said = [extractWords.done(top), leftWords(manifest!.left)].filter(Boolean).join('. ');
        row.update({
            phase: 'done',
            line: retired ? said : `${said}. ${MAY_ASK_AGAIN}`,
            outcome: extractWords.extracted(job.archive.name),
            progress: null,
        });
    } catch (error) {
        // What stopped the run, taken before the clean-up: cancelling the save run rejects the uploads
        // still pending, and their stop() would otherwise put "cancelled" in place of, say, the damage.
        const cause = failure ?? error;
        tool?.cancel();
        // A save run the plan is still starting is waited for, then cancelled with the rest.
        await (planning as Promise<void> | null)?.catch(() => {});
        const stopped = save ? await (save as SaveRun).cancel().catch(() => null) : null;
        if (error instanceof SaveRefused && error.reason === 'no-room' && error.room)
            openStorageFull();
        row.update({
            phase: 'failed',
            line: failureWords(cause, stopped, cancelled),
            outcome: extractWords.notExtracted(job.archive.name),
            progress: null,
        });
        void queryClient.invalidateQueries({
            queryKey: folderQueryOptions(job.folder.id, job.folder.workspaceId).queryKey,
        });
    } finally {
        stopFit();
        // Each upload this run queued leaves the panel with it: its files are in their folder, or gone.
        for (const id of claims)
            void Promise.resolve(transfers.cancel(id))
                .catch(() => {})
                .then(() => transfers.remove(id));
    }
}

function failureWords(error: unknown, stopped: RunStopped | null, cancelled: boolean) {
    if (error instanceof ExtractMismatch)
        return stopped?.cleanup === 'left' ? stopped.message : TOOL_FAILED;
    if (error instanceof RunStopped) return error.message;
    if (error instanceof SaveRefused) return error.message;
    if (stopped && (cancelled || error instanceof ToolCancelled || stopped.cleanup === 'left'))
        return stopped.message;
    if (cancelled || error instanceof ToolCancelled) return 'Cancelled. Nothing was saved.';
    // The worker's refusal in words already; anything else is the tools' one sentence.
    const message = error instanceof Error && error.message ? error.message : TOOL_FAILED;
    return stopped && stopped.cleanup !== 'nothing' && stopped.cleanup !== 'deleted'
        ? `${message} ${stopped.message}`
        : message;
}
