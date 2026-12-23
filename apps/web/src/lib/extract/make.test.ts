import type { DriveNode } from '@hushos/drive/client';
import { QueryClient } from '@tanstack/react-query';
import { UploadFeed } from '@hushos/drive/upload-feed';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { OUTPUT_MIN_CHARGE } from '@/lib/tools/protocol';
import { EXTRACT_LIMITS } from './plan';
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
        file: vi.fn(async (_result: { bytes: unknown }): Promise<unknown> => ({})),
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
/* Each source as it checks now, which is what a result is signed by, not what its row said. */
const NOW = vi.hoisted(() => ({ metadata: 'verified', version: 'retired-key' }));
const clientFor = vi.hoisted(() => () => ({
    checkNow: async (nodes: { id: string }[]) => new Map(nodes.map(({ id }) => [id, NOW])),
}));
vi.mock('@/lib/drive/drive', () => ({
    folderQueryOptions: () => ({ queryKey: ['folder'], queryFn: async () => ({ ancestors: [] }) }),
    clientFor,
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
    expect(save.run.folder).toHaveBeenCalledWith(
        'Photos',
        expect.objectContaining({
            sources: [{ node: { ...archive, integrity: NOW }, source: 'drive' }],
        }),
    );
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

describe('a file too large to hold', () => {
    const MiB = 1024 * 1024;
    const piece = EXTRACT_LIMITS.pieceBytes;
    const size = 300 * MiB + 5;
    const plan = (files: { name: string; size: number }[]) =>
        new TextEncoder().encode(
            JSON.stringify({
                folders: [],
                files: files.map((file) => ({ ...file, folder: 0, modified: null })),
                left: [],
                mac: 0,
                depth: 1,
                total: files.reduce((total, file) => total + file.size, 0),
            }),
        ).buffer;
    /* A result as the tool run hands it on: charged to the budget until released, once. */
    const charged = (name: string, bytes: ArrayBuffer) => {
        const charge = Math.max(bytes.byteLength, OUTPUT_MIN_CHARGE);
        toolBudget.take(charge);
        let released = false;
        return {
            ...output(name, null, bytes),
            release: () => {
                if (released) return;
                released = true;
                toolBudget.release(charge);
            },
        };
    };
    /* Piece `n` of the big file, its first four bytes its number, so one out of order shows. */
    const pieceOf = (n: number) => {
        const bytes = new ArrayBuffer(Math.min(piece, size - n * piece));
        new DataView(bytes).setUint32(0, n + 1);
        return bytes;
    };

    test('reaches its one upload a piece at a time, each counted until the store has it, never the whole file', async () => {
        // Other uploads hold 450 MiB: the big file's first piece fits beside them, the file never would.
        const others = 450 * MiB;
        toolBudget.take(others);
        const before = toolBudget.waiting;
        const seen: number[] = [];
        let peak = 0;
        let ended = false;
        save.run.file.mockImplementationOnce(async () => ({}));
        save.run.file.mockImplementationOnce(async (result: { bytes: unknown }) => {
            const feed = result.bytes as UploadFeed;
            expect(feed).toBeInstanceOf(UploadFeed);
            expect(feed.size).toBe(size);
            // As the engine takes them: each piece held until "stored", then let go of.
            for (let at = 0; ;) {
                const bytes = await feed.take();
                if (!bytes) break;
                at += bytes.byteLength;
                seen.push(new DataView(bytes.buffer, bytes.byteOffset).getUint32(0));
                // Held now, so counted now: never released before the store has it.
                expect(toolBudget.waiting - before).toBeGreaterThanOrEqual(bytes.byteLength);
                peak = Math.max(peak, toolBudget.waiting - before);
                await settle();
                feed.trim(at);
            }
            ended = true;
            feed.close();
            return {};
        });
        try {
            const running = extractArchive(new QueryClient(), { archive, folder, password: null });
            await vi.waitFor(() => expect(worker.onOutput).not.toBeNull());
            const planning = worker.onOutput!(
                output(
                    MANIFEST,
                    'application/json',
                    plan([
                        { name: 'a.txt', size: 4 },
                        { name: 'big.bin', size },
                    ]),
                ),
            );
            await vi.waitFor(() => expect(save.started).not.toBeNull());
            save.started!(save.run);
            await planning;
            // The small file, then the next asked for: a piece fits beside 450 MiB, 300 MiB wouldn't.
            await worker.onOutput!(charged('0', new ArrayBuffer(4)));
            const count = Math.ceil(size / piece);
            for (let n = 0; n < count; n++) await worker.onOutput!(charged('1', pieceOf(n)));
            await vi.waitFor(() => expect(ended).toBe(true));
            expect(seen).toEqual(Array.from({ length: count }, (_, n) => n + 1));
            // A piece or two at a time: the window, never the file.
            expect(peak).toBeLessThanOrEqual(2 * piece);
            rows.cancel!();
            await running;
        } finally {
            toolBudget.release(others);
        }
        // Every piece's room went back.
        expect(toolBudget.waiting).toBe(0);
    });

    test('the next piece is asked for only once it fits beside what waits, the pieces its upload holds included', async () => {
        // 500 MiB of other results wait: one 8 MiB piece fits beside them, a second (516 MiB) doesn't.
        const others = 500 * MiB;
        toolBudget.take(others);
        let taken = 0;
        save.run.file.mockImplementationOnce(async (result: { bytes: unknown }) => {
            const feed = result.bytes as UploadFeed;
            // Takes what comes and holds it, as an upload whose parts are still on their way does.
            for (;;) if (await feed.take()) taken++;
        });
        try {
            const running = extractArchive(new QueryClient(), { archive, folder, password: null });
            await vi.waitFor(() => expect(worker.onOutput).not.toBeNull());
            const planning = worker.onOutput!(
                output(MANIFEST, 'application/json', plan([{ name: 'big.bin', size }])),
            );
            await vi.waitFor(() => expect(save.started).not.toBeNull());
            save.started!(save.run);
            await planning;
            let asked = false;
            void worker.onOutput!(charged('0', pieceOf(0)))?.then(() => (asked = true));
            await vi.waitFor(() => expect(taken).toBe(1));
            await settle();
            expect(asked).toBe(false);
            // The other uploads drain: now the next piece fits.
            toolBudget.release(others);
            await vi.waitFor(() => expect(asked).toBe(true));
            rows.cancel!();
            await running;
        } finally {
            toolBudget.release(others);
        }
    });

    test('the plan is acknowledged only once the first file’s first piece fits beside what waits', async () => {
        // 510 MiB already wait for upload (an earlier run's): an 8 MiB piece would take it to 518.
        const others = 510 * MiB;
        const start = toolBudget.waiting;
        toolBudget.take(others);
        // Whether the clean-up still owns the charge: released once, never twice (release clamps at
        // zero, so a second one would hide a leak).
        let held = true;
        try {
            const running = extractArchive(new QueryClient(), { archive, folder, password: null });
            await vi.waitFor(() => expect(worker.onOutput).not.toBeNull());
            let acknowledged = false;
            void worker.onOutput!(
                output(MANIFEST, 'application/json', plan([{ name: 'big.bin', size }])),
            )?.then(() => (acknowledged = true));
            await vi.waitFor(() => expect(save.started).not.toBeNull());
            save.started!(save.run);
            // The plan is in hand and the tree made, but the worker is not let go to inflate file zero.
            await vi.waitFor(() => expect(save.run.folder).toHaveBeenCalled());
            for (let i = 0; i < 5; i++) await settle();
            expect(acknowledged).toBe(false);
            // The earlier uploads drain: now it fits.
            toolBudget.release(others);
            held = false;
            await vi.waitFor(() => expect(acknowledged).toBe(true));
            rows.cancel!();
            await running;
        } finally {
            if (held) toolBudget.release(others);
        }
        expect(toolBudget.waiting).toBe(start);
    });

    test('a Stop while the first file waits to fit ends the run', async () => {
        const others = 510 * MiB;
        const start = toolBudget.waiting;
        toolBudget.take(others);
        try {
            const running = extractArchive(new QueryClient(), { archive, folder, password: null });
            await vi.waitFor(() => expect(worker.onOutput).not.toBeNull());
            void worker.onOutput!(
                output(MANIFEST, 'application/json', plan([{ name: 'big.bin', size }])),
            )?.catch(() => {});
            await vi.waitFor(() => expect(save.started).not.toBeNull());
            save.started!(save.run);
            await vi.waitFor(() => expect(save.run.folder).toHaveBeenCalled());
            rows.cancel!();
            await running;
            expect(save.run.cancel).toHaveBeenCalled();
            expect(rows.lines.at(-1)).toBe('Cancelled. Nothing was saved.');
        } finally {
            // Never released in the test's body: this is its only release.
            toolBudget.release(others);
        }
        expect(toolBudget.waiting).toBe(start);
    });

    test('damage found part-way never ends its feed, so its upload can’t complete', async () => {
        const damaged = 'This archive is damaged, or isn’t something HushOS can read.';
        let finished: boolean | null = null;
        let pending!: (error: Error) => void;
        save.run.file.mockImplementationOnce(async (result: { bytes: unknown }) => {
            const feed = result.bytes as UploadFeed;
            return new Promise((_resolve, reject) => {
                pending = reject;
                void (async () => {
                    try {
                        while (await feed.take());
                        finished = true;
                    } catch {
                        finished = false;
                    }
                })();
            });
        });
        save.run.cancel.mockImplementationOnce(async () => {
            pending(new RunStopped('Cancelled. Nothing was saved.'));
            await settle();
            return { message: 'Cancelled. Nothing was saved.', cleanup: 'deleted' };
        });
        const running = extractArchive(new QueryClient(), { archive, folder, password: null });
        await vi.waitFor(() => expect(worker.onOutput).not.toBeNull());
        const planning = worker.onOutput!(
            output(MANIFEST, 'application/json', plan([{ name: 'big.bin', size }])),
        );
        await vi.waitFor(() => expect(save.started).not.toBeNull());
        save.started!(save.run);
        await planning;
        await worker.onOutput!(charged('0', pieceOf(0)));
        await worker.onOutput!(charged('0', pieceOf(1)));
        // The worker finds the CRC wrong at the entry's end: it never hands over the last piece.
        worker.fail!(new Error(damaged));
        await running;
        expect(save.run.cancel).toHaveBeenCalled();
        expect(rows.lines.at(-1)).toBe(damaged);
        // The upload ended without every byte: the feed failed, never read to its end.
        await vi.waitFor(() => expect(finished).toBe(false));
        expect(toolBudget.waiting).toBe(0);
    });
});
