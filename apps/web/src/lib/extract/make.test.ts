import type { DriveNode } from '@hushos/drive/client';
import { QueryClient } from '@tanstack/react-query';
import { beforeEach, expect, test, vi } from 'vitest';
import { MANIFEST } from './protocol';

/*
 * Extract's run on the page against stand-ins for the save run and the worker, at the two moments a
 * stop or a failure is easy to lose: a Stop while the save run is still starting (its record and lock
 * must not outlive the stop, and nothing may be made), and an upload that fails while the worker is
 * still reading (the worker must stop at once, and the row say the upload's own words).
 */

const save = vi.hoisted(() => ({
    started: null as ((run: unknown) => void) | null,
    run: {
        folder: vi.fn(async (name: string) => ({ id: `folder-${name}`, name, workspaceId: 'w1' })),
        file: vi.fn(async () => ({})),
        cancel: vi.fn(async () => ({
            message: 'Cancelled. Nothing was saved.',
            cleanup: 'deleted',
        })),
    },
}));
vi.mock('@/lib/drive/runs/save-runs', () => ({
    startSaveRun: () =>
        new Promise((resolve) => {
            save.started = resolve;
        }),
    RunStopped: class extends Error {},
    SaveRefused: class extends Error {},
}));
vi.mock('@hushos/drive/save-runs', () => ({ endRun: async () => true }));
vi.mock('@/components/drive/dialogs/storage-full-dialog', () => ({ openStorageFull: vi.fn() }));
vi.mock('@/lib/drive/drive', () => ({
    folderQueryOptions: () => ({ queryKey: ['folder'], queryFn: async () => ({ ancestors: [] }) }),
}));
vi.mock('@/lib/drive/transfers/transfers', () => ({
    transfers: { cancel: vi.fn(), remove: vi.fn() },
}));
const rows = vi.hoisted(() => ({ lines: [] as string[], cancel: null as (() => void) | null }));
vi.mock('@/lib/drive/runs/tool-run-rows', () => ({
    toolRunRows: {
        add: (_row: unknown, cancel: () => void) => {
            rows.cancel = cancel;
            return {
                update: (patch: { line?: string }) => patch.line && rows.lines.push(patch.line),
            };
        },
    },
}));
vi.mock('@/lib/tools/sources', () => ({ driveSource: () => ({}) }));
/* A worker the test speaks for: the plan first, then whatever `files` hands back, until cancelled. */
const worker = vi.hoisted(() => ({
    cancelled: vi.fn(),
    onOutput: null as ((output: unknown) => void | Promise<void>) | null,
    fail: null as ((error: Error) => void) | null,
}));
vi.mock('@/lib/tools/run', () => {
    class ToolCancelled extends Error {}
    return {
        ToolCancelled,
        startToolRun: (options: { onOutput: (output: unknown) => void | Promise<void> }) => {
            worker.onOutput = options.onOutput;
            let fail!: (error: Error) => void;
            const result = new Promise((_resolve, reject) => (fail = reject));
            result.catch(() => {});
            worker.fail = fail;
            return {
                result,
                cancel: () => {
                    worker.cancelled();
                    fail(new ToolCancelled());
                },
            };
        },
    };
});

const { extractArchive } = await import('./make');
// The mocked class above, which takes a message alone.
const RunStopped = (await import('@/lib/drive/runs/save-runs')).RunStopped as unknown as new (
    message: string,
) => Error;
const { toolBudget } = await import('@/lib/tools/budget');

const archive = { id: 'zip', name: 'Photos.zip', parentId: 'top', workspaceId: 'w1' } as DriveNode;
const folder = { id: 'top', name: 'My files', workspaceId: 'w1' } as DriveNode;
const plan = new TextEncoder().encode(
    JSON.stringify({
        folders: [],
        files: [{ folder: 0, name: 'a.txt', size: 4, modified: null }],
        left: [],
        mac: 0,
        depth: 1,
        total: 4,
    }),
).buffer;
const output = (name: string, mime: string | null, bytes: ArrayBuffer) => ({
    name,
    mime,
    bytes,
    size: bytes.byteLength,
    release: () => {},
});
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

beforeEach(() => {
    vi.clearAllMocks();
    rows.lines = [];
    save.started = null;
    worker.onOutput = null;
});

test('a Stop while the save run starts cancels it when it arrives, and makes nothing', async () => {
    const running = extractArchive(new QueryClient(), { archive, folder, password: null });
    await vi.waitFor(() => expect(worker.onOutput).not.toBeNull());
    const planning = worker.onOutput!(output(MANIFEST, 'application/json', plan));
    await vi.waitFor(() => expect(save.started).not.toBeNull());
    // Stop: the worker ends at once, while the save run is still being started.
    rows.cancel!();
    await settle();
    save.started!(save.run);
    await planning?.catch(() => {});
    await running;
    expect(save.run.cancel).toHaveBeenCalled();
    expect(save.run.folder).not.toHaveBeenCalled();
    expect(rows.lines.at(-1)).toBe('Cancelled. Nothing was saved.');
});

test('an upload that fails stops the worker at once and is said in its own words', async () => {
    save.run.file.mockRejectedValueOnce(new Error('The server refused this file.'));
    const running = extractArchive(new QueryClient(), { archive, folder, password: null });
    await vi.waitFor(() => expect(worker.onOutput).not.toBeNull());
    const planning = worker.onOutput!(output(MANIFEST, 'application/json', plan));
    await vi.waitFor(() => expect(save.started).not.toBeNull());
    save.started!(save.run);
    await planning;
    // The worker hands back the file, then goes on reading: it is never told it is done.
    void worker.onOutput!(output('0', null, new ArrayBuffer(4)));
    await vi.waitFor(() => expect(worker.cancelled).toHaveBeenCalled());
    await running;
    expect(rows.lines.at(-1)).toBe('The server refused this file.');
    expect(save.run.cancel).toHaveBeenCalled();
});

test('damage found while an upload is pending is said as the damage, not as the cancel that cleans up', async () => {
    const damaged = 'This archive is damaged, or isn’t something HushOS can read.';
    // The file's upload is still on its way when the worker finds the damage; cancelling the save run rejects it.
    let pending!: (error: Error) => void;
    save.run.file.mockImplementationOnce(
        () => new Promise((_resolve, reject) => (pending = reject)),
    );
    save.run.cancel.mockImplementationOnce(async () => {
        pending(new RunStopped('Cancelled. Nothing was saved.'));
        await settle();
        return { message: 'Cancelled. Nothing was saved.', cleanup: 'deleted' };
    });
    const running = extractArchive(new QueryClient(), { archive, folder, password: null });
    await vi.waitFor(() => expect(worker.onOutput).not.toBeNull());
    const planning = worker.onOutput!(output(MANIFEST, 'application/json', plan));
    await vi.waitFor(() => expect(save.started).not.toBeNull());
    save.started!(save.run);
    await planning;
    void worker.onOutput!(output('0', null, new ArrayBuffer(4)));
    await vi.waitFor(() => expect(save.run.file).toHaveBeenCalled());
    worker.fail!(new Error(damaged));
    await running;
    expect(save.run.cancel).toHaveBeenCalled();
    expect(rows.lines.at(-1)).toBe(damaged);
});

test('a folder that is not the archive’s own, in its own workspace, is never written into', async () => {
    // The same folder id answered for another mounted workspace.
    const elsewhere = { ...folder, workspaceId: 'w2' } as DriveNode;
    await extractArchive(new QueryClient(), { archive, folder: elsewhere, password: null });
    expect(worker.onOutput).toBeNull();
    expect(save.started).toBeNull();
    expect(rows.lines.at(-1)).toMatch(/isn’t in that folder any more/);
    // Nor a folder the archive isn't in.
    await extractArchive(new QueryClient(), {
        archive,
        folder: { ...folder, id: 'other' } as DriveNode,
        password: null,
    });
    expect(worker.onOutput).toBeNull();
});

test('the next file is asked for only once it fits beside what waits for upload, not merely under the limit', async () => {
    const big = new TextEncoder().encode(
        JSON.stringify({
            folders: [],
            files: [
                { folder: 0, name: 'a.bin', size: 4, modified: null },
                { folder: 0, name: 'b.bin', size: 200 * 1024 * 1024, modified: null },
            ],
            left: [],
            mac: 0,
            depth: 1,
            total: 4 + 200 * 1024 * 1024,
        }),
    ).buffer;
    // 412 MiB already waiting for upload: under 512, but the next file's 200 MiB doesn't fit beside it.
    const waiting = 412 * 1024 * 1024;
    toolBudget.take(waiting);
    try {
        const running = extractArchive(new QueryClient(), { archive, folder, password: null });
        await vi.waitFor(() => expect(worker.onOutput).not.toBeNull());
        const planning = worker.onOutput!(output(MANIFEST, 'application/json', big));
        await vi.waitFor(() => expect(save.started).not.toBeNull());
        save.started!(save.run);
        await planning;
        let asked = false;
        const accepted = worker.onOutput!(output('0', null, new ArrayBuffer(4)));
        void accepted?.then(() => (asked = true));
        await settle();
        expect(asked).toBe(false);
        // The uploads drain: now it fits.
        toolBudget.release(waiting);
        await vi.waitFor(() => expect(asked).toBe(true));
        rows.cancel!();
        await running;
    } finally {
        toolBudget.release(waiting);
    }
});
