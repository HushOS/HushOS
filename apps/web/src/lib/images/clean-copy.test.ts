import type { DriveNode } from '@hushos/drive/client';
import { QueryClient, queryOptions } from '@tanstack/react-query';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import {
    CLEAN_GONE,
    cleanedName,
    cleanPlan,
    COPY_CHANGED,
    COPY_LEFT,
    NOT_YOURS_TO_REPLACE,
} from './clean-plan';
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
    // Hears the version it minted, as the real save path does, unless a test says it couldn't tell.
    file: vi.fn(async (result: Record<string, unknown>) => {
        (result.onVersion as ((id: string | null, name: string) => void) | undefined)?.(
            minted.copy,
            minted.name ?? (result.name as string),
        );
        return { id: 'copy-1' } as unknown;
    }),
    version: vi.fn(
        async (_result: Record<string, unknown>) =>
            ({ status: 'saved', node: null, versionId: 'v-clean' }) as unknown,
    ),
    cancel: vi.fn(async () => ({ message: 'Cancelled.', cleanup: 'deleted' })),
}));
const ended = vi.hoisted(() => vi.fn(async () => true));
const minted = vi.hoisted(() => ({
    copy: 'v-copy' as string | null,
    // The name the copy took, where the one asked for was taken.
    name: null as string | null,
}));
vi.mock('@/lib/drive/queued-writes', () => ({ placeTakesWrites: async () => {} }));
vi.mock('@/lib/drive/runs/save-runs', () => ({ startSaveRun: async () => run }));
vi.mock('@hushos/drive/save-runs', () => ({ endRun: ended }));
const session = vi.hoisted(() => ({ signedIn: true }));
vi.mock('@/lib/account/device-session', () => ({ sessionNow: () => () => session.signedIn }));
vi.mock('./vips-module', () => ({ vipsModule: async () => ({}) }));
vi.mock('./convert', () => ({ imagesWorker: () => null, convertRefusals: () => ({}) }));
vi.mock('@/lib/tools/sources', () => ({ driveSource: (node: { id: string }) => node.id }));

const NOW = vi.hoisted(() => ({ metadata: 'verified', version: 'retired-key' }));
/* The server's view: the folder's children, and each file's versions. */
const server = vi.hoisted(() => ({
    children: [] as unknown[],
    versions: [] as { id: string; current: boolean; mayDelete: boolean }[],
    // Versions that refuse to go (the server answered an error for them).
    stuck: new Set<string>(),
    /* How often another version became the file's. */
    changes: 0,
    /* This account isn't told of every version any more. */
    untold: false,
    discarded: [] as string[],
    // A server from before held deletes: its 501 `unsupported` for a Drive route it doesn't
    // define, or an older one's bare 404 (not the route's own "no such version").
    fromBefore: null as { status: 404 | 501; code: string } | null,
    onDiscard: null as (() => void) | null,
    // The guarded delete of a copy: what was asked, and what it came to.
    removed: [] as unknown[][],
    removal: 'gone' as 'gone' | 'changed' | 'left',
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
        // Checked as they are saved, which is what the copy is signed by.
        checkNow: async (nodes: { id: string }[]) => new Map(nodes.map(({ id }) => [id, NOW])),
        versionsNow: async () => (server.untold ? null : server.versions),
        historyNow: async () =>
            server.untold
                ? null
                : {
                      currentVersionId: server.versions.find((v) => v.current)?.id ?? null,
                      versionChanges: server.changes,
                      alone: server.versions.length === 1,
                  },
        removeUnsharedCopy: async (...asked: unknown[]) => {
            server.removed.push(asked);
            return server.removal;
        },
        discardHistory: async (
            _node: unknown,
            currentId: string,
            seen: { versionChanges: number },
        ) => {
            server.discarded.push(currentId);
            if (server.fromBefore)
                throw Object.assign(new Error('Please try again.'), server.fromBefore);
            server.onDiscard?.();
            // As the server does: refused stale once `currentId` isn't current, all of them or none.
            if (
                server.versions.find((v) => v.current)?.id !== currentId ||
                server.changes !== seen.versionChanges
            )
                throw Object.assign(new Error('stale'), { code: 'stale' });
            if (server.versions.some((v) => server.stuck.has(v.id))) throw new Error('refused');
            server.versions = server.versions.filter((version) => version.current);
        },
    }),
}));

/* The worker: records what it was asked, holds its result until `release` when asked to. */
const workers = vi.hoisted(
    () =>
        [] as {
            input: { names: string[]; format: string; longest: number | null; strip: boolean };
            sources: string[];
            refusals: Record<string, string>;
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
            refusals: Record<string, string>;
            onOutput: (output: unknown) => void;
        }) => {
            const worker = {
                input: options.input,
                sources: options.sources,
                refusals: options.refusals,
                cancelled: false,
            };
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

const {
    cleanForSharing,
    CLEAN_STALE,
    PURGE_INCOMPLETE,
    PURGE_UNSUPPORTED,
    VERSION_UNKNOWN,
    ANIMATED,
    MOTION,
} = await import('./clean-copy');
const { ToolCancelled } = await import('@/lib/tools/run');

const photo = (name: string, mime: string | null = null, version = 'v-original') =>
    ({
        id: 'photo-1',
        kind: 'file',
        name,
        parentId: 'f1',
        workspaceId: 'w1',
        metadata: mime ? { mime } : null,
        currentVersion: { id: version, objectStatus: 'ready' },
    }) as unknown as DriveNode;
const copyRow = (name: string) =>
    ({
        id: 'copy-1',
        kind: 'file',
        name,
        parentId: 'f1',
        workspaceId: 'w1',
        currentVersion: { id: 'v-copy', objectStatus: 'ready' },
    }) as unknown as DriveNode;
const allowed = vi.fn(async () => {});
const job = (node: DriveNode, mode: 'copy' | 'replace', signal = new AbortController().signal) => ({
    node,
    mode,
    startedFrom: 'v-original',
    counted: 0,
    signal,
    allowed,
});
const versions = (...ids: string[]) =>
    ids.map((id, i) => ({ id, current: i === 0, mayDelete: true }));

beforeEach(() => {
    session.signedIn = true;
    run.file.mockClear();
    run.version.mockReset();
    // Publishing the cleaned version makes it the file's current one, in the listing and the list.
    run.version.mockImplementation(async () => {
        server.children = [photo('IMG.jpg', null, 'v-clean')];
        server.changes += 1;
        server.versions = [
            { id: 'v-clean', current: true, mayDelete: true },
            ...server.versions.map((v) => ({ ...v, current: false })),
        ];
        return { status: 'saved', node: null, versionId: 'v-clean' };
    });
    run.cancel.mockClear();
    ended.mockClear();
    minted.copy = 'v-copy';
    minted.name = null;
    workers.length = 0;
    gate.hold = false;
    server.children = [photo('IMG.jpg')];
    server.versions = versions('v-original');
    server.changes = 0;
    server.stuck = new Set();
    server.discarded = [];
    server.onDiscard = null;
    server.untold = false;
    server.fromBefore = null;
    server.removed = [];
    server.removal = 'gone';
    allowed.mockReset().mockResolvedValue(undefined);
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
        // Typed as moving: only a first frame would be kept.
        ['burst', 'image/heic-sequence'],
        ['burst.heics', 'image/heif-sequence'],
        ['spinner.png', 'image/apng'],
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
        const source = photo('IMG_0002.HEIC');
        server.children = [source, copyRow('IMG_0002 (cleaned).jpg')];
        const cleaned = await cleanForSharing(new QueryClient(), job(source, 'copy'));
        // Every detail but the colour profile removed, at its own size, as JPEG, all of it or nothing.
        expect(workers).toHaveLength(1);
        expect(workers[0]!.input).toMatchObject({
            format: 'jpeg',
            longest: null,
            strip: true,
            stillOnly: true,
        });
        expect(workers[0]!.sources).toEqual(['photo-1']);
        expect(run.file).toHaveBeenCalledTimes(1);
        const saved = run.file.mock.calls[0]![0];
        expect(saved).toMatchObject({
            name: 'IMG_0002 (cleaned).jpg',
            mime: 'image/jpeg',
            into: { id: 'f1' },
        });
        expect(saved.sources).toEqual([{ node: { ...source, integrity: NOW }, source: 'drive' }]);
        expect(run.version).not.toHaveBeenCalled();
        expect(server.discarded).toEqual([]);
        // The copy, and the version the grant is held to: the one this save minted.
        expect(cleaned.node.id).toBe('copy-1');
        expect(cleaned.versionId).toBe('v-copy');
        // Its run is over as it is handed over: no cancel, sign-out or recovery deletes it by its id.
        expect(ended).toHaveBeenCalledTimes(1);
        expect(run.cancel).not.toHaveBeenCalled();
        expect(server.removed).toEqual([]);
    });

    test('whose version can’t be told is deleted: a grant can’t be held to it', async () => {
        minted.copy = null;
        server.children = [photo('IMG.jpg'), copyRow('IMG (cleaned).jpg')];
        await expect(
            cleanForSharing(new QueryClient(), job(photo('IMG.jpg'), 'copy')),
        ).rejects.toThrow();
        expect(run.cancel).toHaveBeenCalled();
        expect(ended).not.toHaveBeenCalled();
    });

    test('that isn’t shared after all goes by the guarded delete alone, naming the version it saved', async () => {
        server.children = [photo('IMG.jpg'), copyRow('IMG (cleaned).jpg')];
        server.removal = 'changed';
        const cleaned = await cleanForSharing(new QueryClient(), job(photo('IMG.jpg'), 'copy'));
        // Someone saved over it meanwhile: the server refuses, and it stays.
        expect(await cleaned.remove()).toBe('changed');
        // The folder it was saved into: moved out of it, it stays.
        expect(server.removed).toEqual([[{ id: 'copy-1', workspaceId: 'w1' }, 'v-copy', 'f1']]);
        // Never by the run, which would delete whatever is under its id now.
        expect(run.cancel).not.toHaveBeenCalled();
    });

    test('whose save isn’t over on this device is never shared, and goes by the guarded delete', async () => {
        server.children = [photo('IMG.jpg'), copyRow('IMG (cleaned).jpg')];
        // Its record couldn't be let go of: the next open takes it for an interrupted save, and would
        // delete the copy by its id from whoever it was shared with.
        ended.mockResolvedValueOnce(false);
        server.removal = 'changed';
        await expect(
            cleanForSharing(new QueryClient(), job(photo('IMG.jpg'), 'copy')),
        ).rejects.toThrow(COPY_CHANGED('IMG (cleaned).jpg'));
        expect(server.removed).toEqual([[{ id: 'copy-1', workspaceId: 'w1' }, 'v-copy', 'f1']]);
        expect(run.cancel).not.toHaveBeenCalled();
    });

    test('closing the sheet once it is handed over deletes nothing: the share may be on its way', async () => {
        server.children = [photo('IMG.jpg'), copyRow('IMG (cleaned).jpg')];
        const stop = new AbortController();
        await cleanForSharing(new QueryClient(), job(photo('IMG.jpg'), 'copy', stop.signal));
        stop.abort();
        await Promise.resolve();
        expect(run.cancel).not.toHaveBeenCalled();
        expect(server.removed).toEqual([]);
    });

    test('that can’t be found after it was saved isn’t shared, and one still there is said', async () => {
        server.children = [photo('IMG.jpg')];
        server.removal = 'left';
        await expect(
            cleanForSharing(new QueryClient(), job(photo('IMG.jpg'), 'copy')),
        ).rejects.toThrow(COPY_LEFT('IMG (cleaned).jpg'));
        expect(server.removed).toHaveLength(1);
    });

    test('that a closed sheet stops as it lands, and can’t be taken back, is said without a reason', async () => {
        for (const removal of ['left', 'gone'] as const) {
            server.children = [photo('IMG.jpg'), copyRow('IMG (cleaned).jpg')];
            server.removal = removal;
            const stop = new AbortController();
            ended.mockImplementationOnce(async () => {
                stop.abort();
                return true;
            });
            const stopped = await cleanForSharing(
                new QueryClient(),
                job(photo('IMG.jpg'), 'copy', stop.signal),
            ).catch((error: Error) => error);
            if (removal === 'gone') expect(stopped).toBeInstanceOf(ToolCancelled);
            else expect(stopped).toMatchObject({ message: COPY_LEFT('IMG (cleaned).jpg') });
        }
    });

    test('left behind beside a file that had its name already is said by the name it took', async () => {
        server.children = [photo('IMG.jpg'), { ...copyRow('IMG (cleaned).jpg'), id: 'older' }];
        server.removal = 'left';
        minted.name = 'IMG (cleaned) (2).jpg';
        await expect(
            cleanForSharing(new QueryClient(), job(photo('IMG.jpg'), 'copy')),
        ).rejects.toThrow(COPY_LEFT('IMG (cleaned) (2).jpg'));
    });

    test('stopped by a closed sheet as it lands, with a clean-up that couldn’t finish, is said', async () => {
        const left = 'Cancelled. Some of it may still be there. HushOS will ask again.';
        for (const cleanup of ['left', 'deleted']) {
            const stop = new AbortController();
            run.file.mockImplementationOnce(async () => {
                stop.abort();
                throw new Error('Cancelled.');
            });
            run.cancel.mockResolvedValue({ message: left, cleanup });
            const stopped = await cleanForSharing(
                new QueryClient(),
                job(photo('IMG.jpg'), 'copy', stop.signal),
            ).catch((error: Error) => error);
            if (cleanup === 'left') expect(stopped).toMatchObject({ message: left });
            else expect(stopped).toBeInstanceOf(ToolCancelled);
        }
    });

    test('a photo nothing says is one any more is refused, never shared as it is', async () => {
        await expect(cleanForSharing(new QueryClient(), job(photo('IMG'), 'copy'))).rejects.toThrow(
            CLEAN_GONE('IMG'),
        );
        expect(workers).toHaveLength(0);
    });

    test.each(['copy', 'replace'] as const)(
        'one renamed on another device until nothing says it is a photo is refused before a %s',
        async (mode) => {
            // The same version: only its folder's listing knows of the rename.
            server.children = [photo('IMG')];
            await expect(
                cleanForSharing(new QueryClient(), job(photo('IMG.jpg'), mode)),
            ).rejects.toThrow(CLEAN_GONE('IMG'));
            expect(workers).toHaveLength(0);
            expect(run.version).not.toHaveBeenCalled();
            expect(server.discarded).toEqual([]);
        },
    );

    test('stopped while it is made leaves nothing and shares nothing', async () => {
        gate.hold = true;
        const stop = new AbortController();
        const cleaning = cleanForSharing(
            new QueryClient(),
            job(photo('IMG.jpg'), 'copy', stop.signal),
        );
        await vi.waitFor(() => expect(workers).toHaveLength(1));
        stop.abort();
        await expect(cleaning).rejects.toBeInstanceOf(ToolCancelled);
        expect(workers[0]!.cancelled).toBe(true);
        expect(run.cancel).toHaveBeenCalled();
        expect(run.file).not.toHaveBeenCalled();
        expect(ended).not.toHaveBeenCalled();
    });

    test('stopped once saved, before it is handed over: the copy goes', async () => {
        server.children = [photo('IMG.jpg'), copyRow('IMG (cleaned).jpg')];
        const stop = new AbortController();
        // The sheet closes as its run ends, the copy saved and in everyone's sight.
        ended.mockImplementationOnce(async () => {
            stop.abort();
            return true;
        });
        await expect(
            cleanForSharing(new QueryClient(), job(photo('IMG.jpg'), 'copy', stop.signal)),
        ).rejects.toBeInstanceOf(ToolCancelled);
        expect(server.removed).toEqual([[{ id: 'copy-1', workspaceId: 'w1' }, 'v-copy', 'f1']]);
        expect(run.cancel).not.toHaveBeenCalled();
    });

    test('a moving image is refused in words, never kept as its first frame', async () => {
        await cleanForSharing(new QueryClient(), job(photo('IMG.jpg'), 'copy')).catch(() => {});
        expect(workers[0]!.input).toMatchObject({ stillOnly: true });
        expect(workers[0]!.refusals['animated:0']).toBe(ANIMATED('IMG.jpg'));
    });

    test('a motion photo is refused in words, never kept as its picture alone', async () => {
        await cleanForSharing(new QueryClient(), job(photo('IMG.jpg'), 'replace')).catch(() => {});
        expect(workers[0]!.input).toMatchObject({ stillOnly: true });
        expect(workers[0]!.refusals['motion:0']).toBe(MOTION('IMG.jpg'));
    });

    test('a HEIC is never replaced: its JPEG would be a version in another format', async () => {
        server.children = [photo('IMG.HEIC')];
        await expect(
            cleanForSharing(new QueryClient(), job(photo('IMG.HEIC'), 'replace')),
        ).rejects.toThrow();
        expect(workers).toHaveLength(0);
        expect(run.version).not.toHaveBeenCalled();
    });
});

describe('replace and delete the original', () => {
    test('asks whether this person may still share right before it deletes for good', async () => {
        server.versions = versions('v-original', 'v-older');
        allowed.mockRejectedValueOnce(new Error('Not allowed now.'));
        await expect(
            cleanForSharing(new QueryClient(), job(photo('IMG.jpg'), 'replace')),
        ).rejects.toThrow('Not allowed now.');
        expect(server.discarded).toEqual([]);
        expect(server.versions).toHaveLength(3);
    });

    test('an original this person can’t delete is never replaced: nothing is read or saved', async () => {
        // Theirs now, over a version somebody else wrote, which would keep the location.
        server.versions = versions('v-original', 'v-older');
        server.versions[1]!.mayDelete = false;
        await expect(
            cleanForSharing(new QueryClient(), job(photo('IMG.jpg'), 'replace')),
        ).rejects.toThrow(NOT_YOURS_TO_REPLACE('IMG.jpg'));
        expect(workers).toHaveLength(0);
        expect(run.version).not.toHaveBeenCalled();
    });

    test('saves the cleaned version on the one the sheet opened, then deletes every earlier one', async () => {
        const source = photo('IMG.jpg');
        server.versions = versions('v-original', 'v-older');
        const cleaned = await cleanForSharing(new QueryClient(), job(source, 'replace'));
        expect(workers[0]!.input).toMatchObject({ format: 'jpeg', longest: null, strip: true });
        expect(run.file).not.toHaveBeenCalled();
        expect(run.version).toHaveBeenCalledTimes(1);
        expect(run.version.mock.calls[0]![0]).toMatchObject({
            file: source,
            startedFrom: 'v-original',
            mime: 'image/jpeg',
            sources: [{ node: { ...source, integrity: NOW }, source: 'drive' }],
        });
        expect(server.discarded).toEqual(['v-clean']);
        expect(server.versions).toMatchObject([{ id: 'v-clean', current: true }]);
        expect(cleaned.node.id).toBe(source.id);
        expect(cleaned.versionId).toBe('v-clean');
    });

    test('a file that moved on since the sheet opened is stale before anything is read', async () => {
        // Another device's save, seen by a refresh: never taken for the version to save on.
        server.children = [photo('IMG.jpg', null, 'v-theirs')];
        server.versions = versions('v-theirs', 'v-original');
        await expect(
            cleanForSharing(new QueryClient(), job(photo('IMG.jpg', null, 'v-theirs'), 'replace')),
        ).rejects.toThrow(CLEAN_STALE('IMG.jpg'));
        expect(workers).toHaveLength(0);
        expect(run.version).not.toHaveBeenCalled();
        expect(server.discarded).toEqual([]);
    });

    test('a save whose version can’t be told deletes nothing', async () => {
        run.version.mockImplementationOnce(async () => {
            server.children = [photo('IMG.jpg', null, 'v-theirs')];
            server.versions = versions('v-theirs', 'v-clean', 'v-original');
            return { status: 'saved', node: null, versionId: null };
        });
        await expect(
            cleanForSharing(new QueryClient(), job(photo('IMG.jpg'), 'replace')),
        ).rejects.toThrow(VERSION_UNKNOWN('IMG.jpg'));
        expect(server.discarded).toEqual([]);
    });

    test('the list deleted from must name the cleaned version current, or nothing goes', async () => {
        // The listing still shows the cleaned version, but the list read for deleting has someone
        // else's on top, and theirs before it: deleting from it would lose their save.
        run.version.mockImplementationOnce(async () => {
            server.children = [photo('IMG.jpg', null, 'v-clean')];
            server.versions = versions('v-theirs-2', 'v-theirs-1', 'v-clean', 'v-original');
            return { status: 'saved', node: null, versionId: 'v-clean' };
        });
        await expect(
            cleanForSharing(new QueryClient(), job(photo('IMG.jpg'), 'replace')),
        ).rejects.toThrow(PURGE_INCOMPLETE('IMG.jpg'));
        expect(server.discarded).toEqual([]);
    });

    test('a version saved and put back over while the question was up keeps them all, and nothing is shared', async () => {
        server.versions = versions('v-original', 'v-theirs');
        server.changes = 2;
        await expect(
            cleanForSharing(new QueryClient(), job(photo('IMG.jpg'), 'replace')),
        ).rejects.toThrow(PURGE_INCOMPLETE('IMG.jpg'));
        expect(server.discarded).toEqual([]);
        expect(server.versions).toHaveLength(3);
    });

    test('an earlier version that won’t go stops it: nothing is shared', async () => {
        server.versions = versions('v-original');
        server.stuck.add('v-original');
        await expect(
            cleanForSharing(new QueryClient(), job(photo('IMG.jpg'), 'replace')),
        ).rejects.toThrow(PURGE_INCOMPLETE('IMG.jpg'));
    });

    test('nor is it once what is left can’t be told', async () => {
        server.versions = versions('v-original');
        server.onDiscard = () => (server.untold = true);
        await expect(
            cleanForSharing(new QueryClient(), job(photo('IMG.jpg'), 'replace')),
        ).rejects.toThrow(PURGE_INCOMPLETE('IMG.jpg'));
        expect(server.discarded).toEqual(['v-clean']);
    });

    test('someone else’s version since: nothing replaced, nothing deleted', async () => {
        run.version.mockResolvedValueOnce({ status: 'stale', currentVersionId: 'v-theirs' });
        server.versions = versions('v-theirs', 'v-original');
        await expect(
            cleanForSharing(new QueryClient(), job(photo('IMG.jpg'), 'replace')),
        ).rejects.toThrow(CLEAN_STALE('IMG.jpg'));
        expect(server.discarded).toEqual([]);
    });

    test('someone saved as it was asked: refused as stale, nothing deleted or shared', async () => {
        server.versions = versions('v-a', 'v-b', 'v-c');
        server.onDiscard = () => {
            server.versions = [
                { id: 'v-theirs', current: true, mayDelete: true },
                ...server.versions.map((version) => ({ ...version, current: false })),
            ];
        };
        await expect(
            cleanForSharing(new QueryClient(), job(photo('IMG.jpg'), 'replace')),
        ).rejects.toThrow(PURGE_INCOMPLETE('IMG.jpg'));
        // It named the cleaned version, once.
        expect(server.discarded).toEqual(['v-clean']);
        expect(server.versions).toHaveLength(5);
    });

    test.each([
        { status: 501, code: 'unsupported' },
        { status: 404, code: 'unavailable' },
    ] as const)(
        'a server from before that delete ($status): nothing deleted or shared, and it says why',
        async (answer) => {
            server.versions = versions('v-a', 'v-b');
            server.fromBefore = answer;
            await expect(
                cleanForSharing(new QueryClient(), job(photo('IMG.jpg'), 'replace')),
            ).rejects.toThrow(PURGE_UNSUPPORTED('IMG.jpg'));
            expect(server.discarded).toHaveLength(1);
            expect(server.versions).toHaveLength(3);
        },
    );

    test('a sign-out while it deletes: nothing is asked after it', async () => {
        server.versions = versions('v-original', 'v-older');
        server.onDiscard = () => (session.signedIn = false);
        const asked = vi.spyOn(QueryClient.prototype, 'fetchQuery');
        await expect(
            cleanForSharing(new QueryClient(), job(photo('IMG.jpg'), 'replace')),
        ).rejects.toBeInstanceOf(ToolCancelled);
        expect(server.discarded).toHaveLength(1);
        // Only the folder it began from: not listed again for whoever is here next.
        expect(asked).toHaveBeenCalledTimes(1);
    });

    test('a sheet closed while it deletes: nothing is shared', async () => {
        const stop = new AbortController();
        server.versions = versions('v-original', 'v-older');
        server.onDiscard = () => stop.abort();
        await expect(
            cleanForSharing(new QueryClient(), job(photo('IMG.jpg'), 'replace', stop.signal)),
        ).rejects.toBeInstanceOf(ToolCancelled);
        expect(server.discarded).toHaveLength(1);
    });
});
