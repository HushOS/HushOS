import type { DriveNode } from '@hushos/drive/client';
import { QueryClient, queryOptions } from '@tanstack/react-query';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanedName, cleanPlan } from './clean-plan';
import { convertedName } from './limits';

/*
 * Sharing a photo without its location and camera details (docs/editing-design.md, "As built:
 * cleaned share copies"). The save run, the image worker and the server are stand-ins; the worker
 * hands back what its input asks for, named as the real one names it. What must hold: what the
 * dialog shares is the cleaned image, made with every detail but the colour profile removed and
 * at its own size; a copy leaves the original alone; a copy that isn't shared is deleted; a
 * replacement deletes every earlier version and refuses to go on while one is left.
 */

const run = vi.hoisted(() => ({
    file: vi.fn(async (_result: Record<string, unknown>) => ({ id: 'copy-1' }) as unknown),
    version: vi.fn(
        async (_result: Record<string, unknown>) =>
            ({ status: 'saved', node: null, versionId: 'v-clean' }) as unknown,
    ),
    cancel: vi.fn(async () => ({ message: 'Cancelled.', cleanup: 'deleted' })),
}));
const ended = vi.hoisted(() => vi.fn(async () => true));
vi.mock('@/lib/drive/runs/save-runs', () => ({ startSaveRun: async () => run }));
vi.mock('@hushos/drive/save-runs', () => ({ endRun: ended }));
vi.mock('./vips-module', () => ({ vipsModule: async () => ({}) }));
vi.mock('./convert', () => ({ imagesWorker: () => null, convertRefusals: () => ({}) }));
vi.mock('@/lib/tools/sources', () => ({ driveSource: (node: { id: string }) => node.id }));

/* The server's view: the folder's children, and each file's versions. */
const server = vi.hoisted(() => ({
    children: [] as unknown[],
    versions: [] as { id: string }[],
    // Versions that refuse to go (the server answered an error for them).
    stuck: new Set<string>(),
    discarded: [] as string[],
}));
vi.mock('@/lib/drive/drive', () => ({
    nodeSize: () => 1000,
    folderQueryOptions: (id: string) =>
        queryOptions({
            queryKey: ['folder', id],
            queryFn: async () => ({
                folder: { id, kind: 'folder', workspaceId: 'w1', parentId: null },
                ancestors: [],
                children: server.children,
            }),
        }),
    clientFor: () => ({
        versions: async () => server.versions,
        discardVersion: async (_node: unknown, id: string) => {
            server.discarded.push(id);
            if (server.stuck.has(id)) throw new Error('refused');
            server.versions = server.versions.filter((version) => version.id !== id);
        },
    }),
}));

/* The worker: records what it was asked, holds its result until `release` when asked to. */
const workers = vi.hoisted(
    () =>
        [] as {
            input: { names: string[]; format: string; longest: number | null; strip: boolean };
            sources: string[];
            cancelled: boolean;
        }[],
);
const gate = vi.hoisted(() => ({ hold: false, release: () => {} }));
vi.mock('@/lib/tools/run', async () => {
    const { convertedName: named } = await import('./limits');
    class ToolCancelled extends Error {}
    return {
        ToolCancelled,
        startToolRun: (options: {
            input: {
                names: string[];
                format: 'jpeg' | 'png' | 'webp';
                longest: number | null;
                strip: boolean;
            };
            sources: string[];
            onOutput: (output: unknown) => void;
        }) => {
            const worker = { input: options.input, sources: options.sources, cancelled: false };
            workers.push(worker);
            let stop: (error: Error) => void = () => {};
            const result = new Promise((resolve, reject) => {
                stop = reject;
                const finish = () => {
                    if (worker.cancelled) return;
                    options.onOutput({
                        name: '\u0000thumbnail',
                        mime: 'image/webp',
                        bytes: new ArrayBuffer(0),
                        size: 0,
                        release: () => {},
                    });
                    const mime = { jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp' }[
                        options.input.format
                    ];
                    options.onOutput({
                        name: named(options.input.names[0]!, options.input.format, false),
                        mime,
                        bytes: new ArrayBuffer(4),
                        size: 4,
                        release: () => {},
                    });
                    resolve({ images: [{ width: 1, height: 1, resized: false }] });
                };
                if (gate.hold) gate.release = finish;
                else queueMicrotask(finish);
            });
            return {
                result,
                cancel: () => {
                    worker.cancelled = true;
                    stop(new ToolCancelled());
                },
            };
        },
    };
});

const { cleanForSharing, CLEAN_STALE, PURGE_INCOMPLETE } = await import('./clean-copy');
const { ToolCancelled } = await import('@/lib/tools/run');

const photo = (name: string, mime: string | null = null) =>
    ({
        id: 'photo-1',
        kind: 'file',
        name,
        parentId: 'f1',
        workspaceId: 'w1',
        metadata: mime ? { mime } : null,
        currentVersion: { id: 'v-original', objectStatus: 'ready' },
    }) as unknown as DriveNode;
const copyRow = (name: string) =>
    ({
        id: 'copy-1',
        kind: 'file',
        name,
        parentId: 'f1',
        workspaceId: 'w1',
    }) as unknown as DriveNode;

beforeEach(() => {
    run.file.mockClear();
    run.version.mockClear();
    run.version.mockResolvedValue({ status: 'saved', node: null, versionId: 'v-clean' });
    run.cancel.mockClear();
    ended.mockClear();
    workers.length = 0;
    gate.hold = false;
    server.children = [];
    server.versions = [];
    server.stuck = new Set();
    server.discarded = [];
});

describe('which images offer it, and the copy’s name', () => {
    test.each([
        ['IMG_0001.jpg', null, { format: 'jpeg', replaceable: true }],
        ['scan', 'image/jpeg', { format: 'jpeg', replaceable: true }],
        ['Beach.PNG', null, { format: 'png', replaceable: true }],
        ['sticker.webp', null, { format: 'webp', replaceable: true }],
        // HEIC is written as JPEG: never a version in another format, so never replaced.
        ['IMG_0002.HEIC', null, { format: 'jpeg', replaceable: false }],
        ['IMG_0003', 'image/heif', { format: 'jpeg', replaceable: false }],
    ])('%s (%s) is cleaned as %o', (name, mime, plan) => {
        expect(cleanPlan(photo(name, mime))).toEqual(plan);
    });

    test.each([
        ['animation.gif', null],
        ['photo.avif', null],
        ['bitmap.bmp', null],
        ['notes.md', 'text/markdown'],
        ['report.pdf', null],
        // A typed kind wins over the name: a PDF named like a photo isn't offered.
        ['looks-like.jpg', 'application/pdf'],
    ])('%s is not offered', (name, mime) => {
        expect(cleanPlan(photo(name, mime))).toBeNull();
    });

    test('folders and files with no object are not offered', () => {
        expect(cleanPlan({ ...photo('Photos'), kind: 'folder' } as DriveNode)).toBeNull();
        expect(
            cleanPlan({
                ...photo('IMG.jpg'),
                currentVersion: { id: 'v', objectStatus: 'missing' },
            } as unknown as DriveNode),
        ).toBeNull();
    });

    test('the copy is "(cleaned)" in the cleaned format, and the worker names it so', () => {
        expect(cleanedName('IMG_0001.HEIC', 'jpeg')).toBe('IMG_0001 (cleaned).jpg');
        expect(cleanedName('Beach.png', 'png')).toBe('Beach (cleaned).png');
        expect(cleanedName('.hidden.jpeg', 'jpeg')).toBe('.hidden (cleaned).jpg');
        expect(cleanedName('no-extension', 'jpeg')).toBe('no-extension (cleaned).jpg');
        // The worker names its result convertedName(<what it was told>): the same name, so the
        // ledger takes it and the save path saves it under it.
        expect(convertedName('IMG_0001 (cleaned).HEIC', 'jpeg', false)).toBe(
            cleanedName('IMG_0001.HEIC', 'jpeg'),
        );
    });
});

describe('a cleaned copy', () => {
    test('is what is shared: the copy beside the original, cleaned, the original untouched', async () => {
        server.children = [copyRow('IMG_0002 (cleaned).jpg')];
        const source = photo('IMG_0002.HEIC');
        const cleaned = await cleanForSharing(new QueryClient(), {
            node: source,
            mode: 'copy',
            signal: new AbortController().signal,
        });
        // Every detail but the colour profile removed, at its own size, as JPEG.
        expect(workers).toHaveLength(1);
        expect(workers[0]!.input).toMatchObject({ format: 'jpeg', longest: null, strip: true });
        expect(workers[0]!.sources).toEqual(['photo-1']);
        // A new file in the original's folder, signed as the original is.
        expect(run.file).toHaveBeenCalledTimes(1);
        const saved = run.file.mock.calls[0]![0];
        expect(saved).toMatchObject({
            name: 'IMG_0002 (cleaned).jpg',
            mime: 'image/jpeg',
            into: { id: 'f1' },
        });
        expect(saved.sources).toEqual([{ node: source, source: 'drive' }]);
        // The original gets no new version, and nothing of it is deleted.
        expect(run.version).not.toHaveBeenCalled();
        expect(server.discarded).toEqual([]);
        // What the dialog shares next is the copy, as the folder lists it now.
        expect(cleaned.node.id).toBe('copy-1');
        expect(cleaned.node.id).not.toBe(source.id);
        await cleaned.keep();
        expect(ended).toHaveBeenCalledTimes(1);
        expect(run.cancel).not.toHaveBeenCalled();
    });

    test('that isn’t shared after all is deleted again', async () => {
        server.children = [copyRow('IMG (cleaned).jpg')];
        const cleaned = await cleanForSharing(new QueryClient(), {
            node: photo('IMG.jpg'),
            mode: 'copy',
            signal: new AbortController().signal,
        });
        await cleaned.drop();
        // The run's cancel deletes forever what it published: the copy.
        expect(run.cancel).toHaveBeenCalledTimes(1);
        expect(ended).not.toHaveBeenCalled();
    });

    test('stopped while it is made leaves nothing and shares nothing', async () => {
        gate.hold = true;
        const stop = new AbortController();
        const cleaning = cleanForSharing(new QueryClient(), {
            node: photo('IMG.jpg'),
            mode: 'copy',
            signal: stop.signal,
        });
        await vi.waitFor(() => expect(workers).toHaveLength(1));
        stop.abort();
        await expect(cleaning).rejects.toBeInstanceOf(ToolCancelled);
        expect(workers[0]!.cancelled).toBe(true);
        expect(run.cancel).toHaveBeenCalled();
        expect(run.file).not.toHaveBeenCalled();
        expect(ended).not.toHaveBeenCalled();
    });

    test('stopped once saved, before it is handed over: the copy goes', async () => {
        server.children = [copyRow('IMG (cleaned).jpg')];
        const stop = new AbortController();
        run.file.mockImplementationOnce(async () => {
            stop.abort();
            return { id: 'copy-1' };
        });
        await expect(
            cleanForSharing(new QueryClient(), {
                node: photo('IMG.jpg'),
                mode: 'copy',
                signal: stop.signal,
            }),
        ).rejects.toBeInstanceOf(ToolCancelled);
        expect(run.cancel).toHaveBeenCalled();
        expect(ended).not.toHaveBeenCalled();
    });

    test('a HEIC is never replaced: its JPEG would be a version in another format', async () => {
        await expect(
            cleanForSharing(new QueryClient(), {
                node: photo('IMG.HEIC'),
                mode: 'replace',
                signal: new AbortController().signal,
            }),
        ).rejects.toThrow();
        expect(workers).toHaveLength(0);
        expect(run.version).not.toHaveBeenCalled();
    });
});

describe('replace and delete the original', () => {
    const replaced = (name = 'IMG.jpg') =>
        ({
            ...photo(name),
            currentVersion: { id: 'v-clean', objectStatus: 'ready' },
        }) as unknown as DriveNode;

    test('saves the cleaned version on the one it started from, then deletes every earlier one', async () => {
        const source = photo('IMG.jpg');
        server.children = [replaced()];
        server.versions = [{ id: 'v-clean' }, { id: 'v-original' }, { id: 'v-older' }];
        const cleaned = await cleanForSharing(new QueryClient(), {
            node: source,
            mode: 'replace',
            signal: new AbortController().signal,
        });
        expect(workers[0]!.input).toMatchObject({ format: 'jpeg', longest: null, strip: true });
        expect(run.file).not.toHaveBeenCalled();
        expect(run.version).toHaveBeenCalledTimes(1);
        expect(run.version.mock.calls[0]![0]).toMatchObject({
            file: source,
            startedFrom: 'v-original',
            mime: 'image/jpeg',
            sources: [{ node: source, source: 'drive' }],
        });
        expect(server.discarded.sort()).toEqual(['v-older', 'v-original']);
        expect(server.versions).toEqual([{ id: 'v-clean' }]);
        // What is shared is the same file, now its cleaned version.
        expect(cleaned.node.id).toBe(source.id);
        expect(cleaned.node.currentVersion?.id).toBe('v-clean');
    });

    test('an earlier version that won’t go stops it: nothing is shared', async () => {
        server.children = [replaced()];
        server.versions = [{ id: 'v-clean' }, { id: 'v-original' }];
        server.stuck.add('v-original');
        await expect(
            cleanForSharing(new QueryClient(), {
                node: photo('IMG.jpg'),
                mode: 'replace',
                signal: new AbortController().signal,
            }),
        ).rejects.toThrow(PURGE_INCOMPLETE('IMG.jpg'));
    });

    test('someone else’s version since: nothing replaced, nothing deleted', async () => {
        run.version.mockResolvedValueOnce({ status: 'stale', currentVersionId: 'v-theirs' });
        server.versions = [{ id: 'v-theirs' }, { id: 'v-original' }];
        await expect(
            cleanForSharing(new QueryClient(), {
                node: photo('IMG.jpg'),
                mode: 'replace',
                signal: new AbortController().signal,
            }),
        ).rejects.toThrow(CLEAN_STALE('IMG.jpg'));
        expect(server.discarded).toEqual([]);
    });

    test('a current version that isn’t the cleaned one is never kept while the rest go', async () => {
        // Someone saved between the cleaned version and the purge: theirs is current now.
        server.children = [
            { ...photo('IMG.jpg'), currentVersion: { id: 'v-theirs', objectStatus: 'ready' } },
        ];
        server.versions = [{ id: 'v-theirs' }, { id: 'v-clean' }, { id: 'v-original' }];
        await expect(
            cleanForSharing(new QueryClient(), {
                node: photo('IMG.jpg'),
                mode: 'replace',
                signal: new AbortController().signal,
            }),
        ).rejects.toThrow(PURGE_INCOMPLETE('IMG.jpg'));
        expect(server.discarded).toEqual([]);
    });
});
