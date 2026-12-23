import type { DriveNode } from '@hushos/drive/client';
import { UploadFeed } from '@hushos/drive/upload-feed';
import { QueryClient } from '@tanstack/react-query';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { OUTPUT_MIN_CHARGE } from '@/lib/tools/protocol';
import { COMPRESS_LIMITS, compressPlan, zipLength, type CompressItem } from './format';
import { SIZES, ZIP } from './protocol';
import type { Walked } from './selection';

/*
 * Compress's run on the page against stand-ins for the save run and the worker: the room asked for
 * before anything is read, the worker's sizes never taken on its word, the zip held to the length
 * the page worked out, a long zip streamed through one upload a piece at a time under the budget, and
 * a Stop or a bad piece leaving an upload that never completes and a save run cancelled.
 */

const save = vi.hoisted(() => ({
    plans: [] as unknown[],
    refuse: null as Error | null,
    run: {
        file: vi.fn(async (_result: { bytes: unknown }): Promise<unknown> => ({})),
        cancel: vi.fn(async () => ({
            message: 'Cancelled. Nothing was saved.',
            cleanup: 'deleted',
        })),
    },
}));
vi.mock('@/lib/drive/runs/save-runs', () => ({
    startSaveRun: async (_client: unknown, plan: unknown) => {
        save.plans.push(plan);
        if (save.refuse) throw save.refuse;
        return save.run;
    },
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
    folderQueryOptions: () => ({ queryKey: ['folder'] }),
    clientFor,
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
/* A worker the test speaks for. */
const worker = vi.hoisted(() => ({
    started: 0,
    cancelled: vi.fn(),
    onOutput: null as ((output: unknown) => void | Promise<void>) | null,
    finish: null as (() => void) | null,
    fail: null as ((error: Error) => void) | null,
}));
vi.mock('@/lib/tools/run', () => {
    class ToolCancelled extends Error {}
    return {
        ToolCancelled,
        startToolRun: (options: { onOutput: (output: unknown) => void | Promise<void> }) => {
            worker.started++;
            worker.onOutput = options.onOutput;
            let fail!: (error: Error) => void;
            let finish!: () => void;
            const result = new Promise<unknown>((resolve, reject) => {
                fail = reject;
                finish = () => resolve({ entries: 1 });
            });
            result.catch(() => {});
            worker.fail = fail;
            worker.finish = finish;
            return {
                result,
                getState: () => ({ status: 'running', done: 0, total: null }),
                subscribe: () => () => {},
                cancel: () => {
                    worker.cancelled();
                    fail(new ToolCancelled());
                },
            };
        },
    };
});

const { compressSelection, readSizes } = await import('./make');
const { toolBudget } = await import('@/lib/tools/budget');

const MiB = 1024 * 1024;
const piece = COMPRESS_LIMITS.pieceBytes;
const folder = { id: 'top', name: 'Work', workspaceId: 'w1', parentId: 'root' } as DriveNode;

function walkedOf(items: CompressItem[]): Walked {
    const plan = compressPlan(items);
    const nodes = items.map(
        (item, i) =>
            ({
                id: `n${i}`,
                kind: 'file',
                name: item.name,
                parentId: 'top',
                workspaceId: 'w1',
            }) as DriveNode,
    );
    return {
        items,
        nodes,
        sources: nodes.map((node) => ({ node, source: 'drive' })),
        plan,
    };
}
const file = (name: string, size: number): CompressItem => ({
    parent: null,
    name,
    folder: false,
    size,
    modifiedMillis: null,
    offsetSeconds: 0,
});
const json = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).buffer;
/* A result as the tool run hands it on: charged to the budget until released, once. */
const charged = (name: string, mime: string | null, bytes: ArrayBuffer) => {
    const charge = Math.max(bytes.byteLength, OUTPUT_MIN_CHARGE);
    toolBudget.take(charge);
    let released = false;
    return {
        name,
        mime,
        bytes,
        size: bytes.byteLength,
        release: () => {
            if (released) return;
            released = true;
            toolBudget.release(charge);
        },
    };
};
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
const sizesOf = (walked: Walked) =>
    charged(
        SIZES,
        'application/json',
        json({
            stored: walked.plan.entries.map(() => true),
            packed: walked.plan.entries.map((entry) => entry.size),
        }),
    );
/* Piece `n` of a zip of `length`, its first four bytes its number, so one out of order shows. */
const pieceOf = (n: number, length: number) => {
    const bytes = new ArrayBuffer(Math.min(piece, length - n * piece));
    new DataView(bytes).setUint32(0, n + 1);
    return bytes;
};

beforeEach(() => {
    vi.clearAllMocks();
    rows.lines = [];
    save.plans = [];
    save.refuse = null;
    worker.started = 0;
    worker.onOutput = null;
});

describe('the sizes the worker measured', () => {
    const walked = walkedOf([file('notes.txt', 1000), file('photo.jpg', 2000)]);
    const read = (value: unknown) =>
        readSizes(walked, { name: SIZES, mime: 'application/json', bytes: json(value) });

    test('give the zip’s length as the page works it out', () => {
        expect(read({ stored: [false, true], packed: [300, 2000] })).toBe(
            zipLength(walked.plan.entries, [300, 2000]),
        );
    });

    test('are refused when they lie', () => {
        // A file stored by its name claimed deflated, which would make the zip shorter than it is.
        expect(() => read({ stored: [false, false], packed: [300, 1500] })).toThrow();
        // Deflated, yet no smaller: it would be stored.
        expect(() => read({ stored: [false, true], packed: [1000, 2000] })).toThrow();
        // Stored at another size than the file's.
        expect(() => read({ stored: [true, true], packed: [999, 2000] })).toThrow();
        // Not one per entry.
        expect(() => read({ stored: [true], packed: [1000] })).toThrow();
        expect(() =>
            readSizes(walked, { name: ZIP, mime: 'application/json', bytes: json({}) }),
        ).toThrow();
    });
});

test('asks for room for the zip at its most before anything is read, and reads nothing without it', async () => {
    const walked = walkedOf([file('a.txt', 5000)]);
    save.refuse = new Error('Your storage is full.');
    await compressSelection(new QueryClient(), {
        folder,
        folderName: 'Work',
        walked,
        name: 'a.txt.zip',
    });
    expect(save.plans).toEqual([
        { targets: [folder], results: [{ size: walked.plan.most, thumbnail: false }] },
    ]);
    expect(worker.started).toBe(0);
    expect(rows.lines.at(-1)).toBe('Your storage is full.');
});

test('refuses items that aren’t in the folder written into', async () => {
    const walked = walkedOf([file('a.txt', 5)]);
    walked.nodes[0] = { ...walked.nodes[0]!, parentId: 'elsewhere' } as DriveNode;
    await compressSelection(new QueryClient(), {
        folder,
        folderName: 'Work',
        walked,
        name: 'a.zip',
    });
    expect(save.plans).toEqual([]);
    expect(rows.lines.at(-1)).toMatch(/one folder at a time/);
});

test('a zip that can be held is saved whole once its last piece comes', async () => {
    const walked = walkedOf([file('a.mp4', 20 * MiB)]);
    const length = walked.plan.most;
    const running = compressSelection(new QueryClient(), {
        folder,
        folderName: 'Work',
        walked,
        name: 'a.mp4.zip',
    });
    await vi.waitFor(() => expect(worker.onOutput).not.toBeNull());
    await worker.onOutput!(sizesOf(walked));
    const count = Math.ceil(length / piece);
    for (let n = 0; n < count; n++) {
        expect(save.run.file).not.toHaveBeenCalled();
        await worker.onOutput!(charged(ZIP, null, pieceOf(n, length)));
    }
    expect(save.run.file).toHaveBeenCalledTimes(1);
    expect(save.run.file.mock.calls[0]![0]).toMatchObject({
        sources: [{ node: { id: 'n0', integrity: NOW }, source: 'drive' }],
    });
    const parts = save.run.file.mock.calls[0]![0].bytes as Uint8Array[];
    expect(parts.map((part) => new DataView(part.buffer).getUint32(0))).toEqual(
        Array.from({ length: count }, (_, n) => n + 1),
    );
    expect(parts.reduce((sum, part) => sum + part.byteLength, 0)).toBe(length);
    worker.finish!();
    await running;
    expect(rows.lines.at(-1)).toBe('Saved in Work');
    expect(toolBudget.waiting).toBe(0);
});

describe('a zip too long to hold', () => {
    const walked = walkedOf([file('film.mov', 300 * MiB)]);
    const length = walked.plan.most;
    const count = Math.ceil(length / piece);

    test('streams into one upload of its exact length, ended only once the worker is done', async () => {
        const seen: number[] = [];
        let ended = false;
        save.run.file.mockImplementationOnce(async (result: { bytes: unknown }) => {
            const feed = result.bytes as UploadFeed;
            expect(feed).toBeInstanceOf(UploadFeed);
            expect(feed.size).toBe(length);
            for (let at = 0; ;) {
                const bytes = await feed.take();
                if (!bytes) break;
                at += bytes.byteLength;
                seen.push(new DataView(bytes.buffer, bytes.byteOffset).getUint32(0));
                await settle();
                feed.trim(at);
            }
            ended = true;
            feed.close();
            return {};
        });
        const running = compressSelection(new QueryClient(), {
            folder,
            folderName: 'Work',
            walked,
            name: 'film.mov.zip',
        });
        await vi.waitFor(() => expect(worker.onOutput).not.toBeNull());
        await worker.onOutput!(sizesOf(walked));
        for (let n = 0; n < count; n++)
            await worker.onOutput!(charged(ZIP, null, pieceOf(n, length)));
        await settle();
        // Every byte came, but the worker hasn't said it is done: the upload may not complete.
        expect(ended).toBe(false);
        worker.finish!();
        await running;
        expect(ended).toBe(true);
        expect(seen).toEqual(Array.from({ length: count }, (_, n) => n + 1));
        expect(toolBudget.waiting).toBe(0);
    });

    test('the next piece is asked for only once it fits beside what waits', async () => {
        const others = 500 * MiB;
        toolBudget.take(others);
        let taken = 0;
        save.run.file.mockImplementationOnce(async (result: { bytes: unknown }) => {
            const feed = result.bytes as UploadFeed;
            // Takes what comes and holds it, as an upload whose parts are still on their way does.
            for (;;) if (await feed.take()) taken++;
        });
        try {
            const running = compressSelection(new QueryClient(), {
                folder,
                folderName: 'Work',
                walked,
                name: 'film.mov.zip',
            });
            await vi.waitFor(() => expect(worker.onOutput).not.toBeNull());
            await worker.onOutput!(sizesOf(walked));
            let asked = false;
            void worker.onOutput!(charged(ZIP, null, pieceOf(0, length)))?.then(
                () => (asked = true),
            );
            await vi.waitFor(() => expect(taken).toBe(1));
            await settle();
            expect(asked).toBe(false);
            toolBudget.release(others);
            await vi.waitFor(() => expect(asked).toBe(true));
            rows.cancel!();
            await running;
        } finally {
            toolBudget.release(others);
        }
    });

    test('a piece of the wrong size stops the run and its upload never completes', async () => {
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
            pending(new Error('Cancelled. Nothing was saved.'));
            await settle();
            return { message: 'Cancelled. Nothing was saved.', cleanup: 'deleted' };
        });
        const running = compressSelection(new QueryClient(), {
            folder,
            folderName: 'Work',
            walked,
            name: 'film.mov.zip',
        });
        await vi.waitFor(() => expect(worker.onOutput).not.toBeNull());
        await worker.onOutput!(sizesOf(walked));
        await worker.onOutput!(charged(ZIP, null, pieceOf(0, length)));
        // One byte short of a piece: past it, the zip would not be the length the upload was begun at.
        await worker.onOutput!(charged(ZIP, null, new ArrayBuffer(piece - 1)));
        await running;
        expect(worker.cancelled).toHaveBeenCalled();
        expect(save.run.cancel).toHaveBeenCalled();
        await vi.waitFor(() => expect(finished).toBe(false));
        expect(toolBudget.waiting).toBe(0);
    });

    test('a Stop part-way cancels the save run, and the upload never completes', async () => {
        let finished: boolean | null = null;
        let pending!: (error: Error) => void;
        save.run.file.mockImplementationOnce(async (result: { bytes: unknown }) => {
            const feed = result.bytes as UploadFeed;
            return new Promise((_resolve, reject) => {
                pending = reject;
                void (async () => {
                    try {
                        for (let at = 0; ;) {
                            const bytes = await feed.take();
                            if (!bytes) break;
                            at += bytes.byteLength;
                            feed.trim(at);
                        }
                        finished = true;
                    } catch {
                        finished = false;
                    }
                })();
            });
        });
        save.run.cancel.mockImplementationOnce(async () => {
            pending(new Error('Cancelled. Nothing was saved.'));
            await settle();
            return { message: 'Cancelled. Nothing was saved.', cleanup: 'deleted' };
        });
        const running = compressSelection(new QueryClient(), {
            folder,
            folderName: 'Work',
            walked,
            name: 'film.mov.zip',
        });
        await vi.waitFor(() => expect(worker.onOutput).not.toBeNull());
        await worker.onOutput!(sizesOf(walked));
        for (let n = 0; n < 3; n++) await worker.onOutput!(charged(ZIP, null, pieceOf(n, length)));
        rows.cancel!();
        await running;
        expect(save.run.cancel).toHaveBeenCalled();
        expect(rows.lines.at(-1)).toBe('Cancelled. Nothing was saved.');
        await vi.waitFor(() => expect(finished).toBe(false));
        expect(toolBudget.waiting).toBe(0);
    });
});

test('a worker that finishes short of a held zip lets go of the pieces it handed over', async () => {
    const walked = walkedOf([file('a.mp4', 20 * MiB)]);
    const length = walked.plan.most;
    const start = toolBudget.waiting;
    const running = compressSelection(new QueryClient(), {
        folder,
        folderName: 'Work',
        walked,
        name: 'a.mp4.zip',
    });
    await vi.waitFor(() => expect(worker.onOutput).not.toBeNull());
    await worker.onOutput!(sizesOf(walked));
    await worker.onOutput!(charged(ZIP, null, pieceOf(0, length)));
    await worker.onOutput!(charged(ZIP, null, pieceOf(1, length)));
    // Done, two pieces short of the zip: nothing is saved, and its pieces' room goes back.
    worker.finish!();
    await running;
    expect(save.run.file).not.toHaveBeenCalled();
    expect(toolBudget.waiting).toBe(start);
});
