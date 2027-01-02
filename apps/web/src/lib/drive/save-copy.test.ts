import type { DriveNode } from '@hushos/drive/client';
import { COPY_ROOM_BYTES, createCopyRoom } from '@hushos/drive/copy-room';
import { SignedOutError } from '@hushos/drive/transfers';
import { RECORD_UNSURE } from '@hushos/drive/trust';
import type { QueryClient } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { StoreApi } from 'zustand/vanilla';

/*
 * Saving a copy reads one account's bytes, then waits (the thumbnail, the seal) before it
 * stashes and queues them. If that account signs out meanwhile and someone signs in, the
 * bytes must never be sealed for the new account, nor left on disk, nor queued. The copy, the
 * stash and the device session here are the app's own; only what lies around them (the
 * worker's sealing, the private file system, the queue) is stood in for.
 */
const MAYA = 'maya-user-id';
const SAM = 'sam-user-id';

const world = vi.hoisted(() => ({
    sealedFor: [] as string[],
    holdThumbnail: null as Promise<void> | null,
    holdSeal: null as Promise<void> | null,
    reachedThumbnail: false,
    reachedSeal: false,
    /* What a source checks as now, or null while that can't be told. */
    checks: { metadata: 'verified', version: 'verified' } as Record<string, string> | null,
    /* What the client's look ahead can't tell, and how many of those there were. */
    untold: null as string | null,
    ahead: 0,
    looked: [] as unknown[],
    waits: [] as unknown[],
    /* A read that no answer comes for: over only as its reader is closed, which waits for the server too. */
    silent: false,
    closed: 0,
    /* How many files were read, each this large; and the bytes of those in the queue. */
    reads: 0,
    size: null as number | null,
    /* The file as it is once its turn comes. */
    now: null as unknown,
    trashed: null as string | null,
    queued: 0,
}));
type Store = StoreApi<{ unlockedUserId: string | null }>;
const auth = vi.hoisted(() => ({ store: undefined as unknown as Store }));
vi.mock('@/lib/auth/auth-client', async () => {
    const zustand = await import('zustand/vanilla');
    auth.store = zustand.createStore(() => ({ unlockedUserId: null as string | null }));
    return {
        authClient: {
            store: auth.store,
            rpc: async (operation: string, input: { userId: string; bytes: Uint8Array }) => {
                if (operation !== 'driveStashSeal') throw new Error(`unexpected ${operation}`);
                world.reachedSeal = true;
                await world.holdSeal;
                world.sealedFor.push(input.userId);
                return { parts: [new Uint8Array([1, 2, 3, 4])] };
            },
        },
    };
});
type Input = { stash?: string; file: { size: number }; room: { release: () => void } };
const enqueue = vi.hoisted(() =>
    vi.fn((inputs: Input[], _from?: unknown) => {
        for (const input of inputs) input.room.release();
        return ['upload-1'];
    }),
);
/* The app's own room, beside what the test says is in the queue. */
const room = createCopyRoom({
    limit: COPY_ROOM_BYTES,
    held: () => ({ moving: world.queued, paused: 0, failed: 0 }),
    ended: () => new SignedOutError(),
});
vi.mock('@/lib/drive/transfers/transfers', () => ({
    transfers: {
        enqueue,
        roomForCopy: (...asked: Parameters<typeof room.roomForCopy>) => room.roomForCopy(...asked),
    },
}));
vi.mock('@/lib/drive/drive', () => ({
    // What the source's own value says of the file: its id, to tell whose was asked for.
    driveClient: {},
    clientFor: () => ({
        photoOf: async ({ id }: DriveNode) => ({ of: id }),
        checkToSign: async (_node: DriveNode, wait: unknown) => {
            world.waits.push(wait);
            if (!world.checks) throw new Error(RECORD_UNSURE);
            return world.checks;
        },
        checkAhead: async (nodes: DriveNode[], wait: unknown) => {
            world.ahead++;
            world.waits.push(wait);
            world.looked = nodes;
            if (nodes.some(({ id }) => id === world.untold)) throw new Error(RECORD_UNSURE);
            const { driveClient } = (await import('@/lib/drive/drive')) as never as {
                driveClient: { listFolder: (id: string) => Promise<{ children: DriveNode[] }> };
            };
            return {
                wait,
                children: async ({ id }: DriveNode) => (await driveClient.listFolder(id)).children,
            };
        },
    }),
    fileNow: async (node: DriveNode) => world.now ?? node,
    folderQueryOptions: () => ({}),
    invalidateFolders: async () => {},
    trashedNow: ({ id }: DriveNode) => id === world.trashed,
    nextName: (name: string) => name,
}));
vi.mock('@/lib/viewers/previews', () => ({
    openReader: () => ({
        close: () => {
            world.closed++;
            return world.silent ? new Promise(() => {}) : Promise.resolve();
        },
    }),
    readAll: async () => {
        world.reads++;
        if (world.silent) await new Promise(() => {});
        const bytes = world.size
            ? new Uint8Array(world.size)
            : new TextEncoder().encode('MAYA-PAYROLL');
        return { bytes, truncated: false };
    },
}));
vi.mock('@/lib/viewers/thumbnails', () => ({
    thumbnailBytes: async () => {
        world.reachedThumbnail = true;
        await world.holdThumbnail;
        return null;
    },
}));

/* The private file system, in memory. */
function privateFileSystem() {
    const directories = new Map<string, Map<string, Uint8Array>>();
    const files = new Map<string, Uint8Array>();
    const missing = () => new DOMException('Not found', 'NotFoundError');
    const handles = (store: Map<string, Uint8Array>) => ({
        async getFileHandle(name: string, options?: { create?: boolean }) {
            if (!store.has(name)) {
                if (!options?.create) throw missing();
                store.set(name, new Uint8Array(0));
            }
            return {
                async createWritable() {
                    const parts: Uint8Array[] = [];
                    return {
                        write: async (part: Uint8Array | string) =>
                            void parts.push(
                                typeof part === 'string' ? new TextEncoder().encode(part) : part,
                            ),
                        close: async () =>
                            void store.set(
                                name,
                                new Uint8Array(await new Blob(parts as BlobPart[]).arrayBuffer()),
                            ),
                        abort: async () => {},
                    };
                },
                async getFile() {
                    return new File([store.get(name)! as BlobPart], name);
                },
            };
        },
        async removeEntry(name: string) {
            if (!store.delete(name)) throw missing();
        },
        async *keys() {
            yield* store.keys();
        },
    });
    const root = {
        ...handles(files),
        async getDirectoryHandle(name: string, options?: { create?: boolean }) {
            if (!directories.has(name)) {
                if (!options?.create) throw missing();
                directories.set(name, new Map());
            }
            return handles(directories.get(name)!);
        },
        async removeEntry(name: string) {
            if (!directories.delete(name) && !files.delete(name)) throw missing();
        },
    };
    return {
        root,
        stashes: () => [...(directories.get('upload-stash-sealed')?.keys() ?? [])],
        revision: () => files.has('upload-stash-revision'),
    };
}

let disk: ReturnType<typeof privateFileSystem>;
beforeEach(() => {
    disk = privateFileSystem();
    vi.stubGlobal('navigator', { storage: { getDirectory: async () => disk.root } });
    vi.stubGlobal(
        'FileSystemFileHandle',
        class {
            createWritable() {}
        },
    );
    auth.store.setState({ unlockedUserId: MAYA });
    Object.assign(world, {
        sealedFor: [],
        holdThumbnail: null,
        holdSeal: null,
        reachedThumbnail: false,
        reachedSeal: false,
        silent: false,
        closed: 0,
        checks: { metadata: 'verified', version: 'verified' },
    });
    enqueue.mockReset();
    enqueue.mockImplementation(() => ['upload-1']);
});
afterEach(() => vi.unstubAllGlobals());

const { copyStart, queueFileCopy, saveCopy } = await import('./save-copy');
const { deviceSession } = await import('@/lib/account/device-session');

const queryClient = { fetchQuery: async () => ({ children: [] }) } as unknown as QueryClient;
const file = {
    id: 'f',
    name: 'payroll.xlsx',
    kind: 'file',
    currentVersion: { plaintextSize: 12 },
    metadata: { mime: 'text/plain' },
} as unknown as DriveNode;
const destination = { id: 'root', name: 'My files' } as DriveNode;
const held = () => {
    let release!: () => void;
    const promise = new Promise<void>((resolve) => {
        release = resolve;
    });
    return { promise, release };
};
/* Maya signs out of this browser and Sam signs in on it. */
function mayaLeavesSamArrives() {
    deviceSession.signedOut();
    auth.store.setState({ unlockedUserId: null });
    auth.store.setState({ unlockedUserId: SAM });
}

describe('saving a copy across a sign-out', () => {
    test('one read before Maya signed out is never sealed for Sam, kept on disk, or queued', async () => {
        const thumbnail = held();
        world.holdThumbnail = thumbnail.promise;
        const saving = saveCopy(queryClient, [file], destination, 'drive');
        await vi.waitFor(() => expect(world.reachedThumbnail).toBe(true));
        mayaLeavesSamArrives();
        expect(deviceSession.open()).toBe(true);
        thumbnail.release();
        await expect(saving).rejects.toBeInstanceOf(SignedOutError);
        expect(world.sealedFor).toEqual([]);
        expect(disk.stashes()).toEqual([]);
        expect(disk.revision()).toBe(false);
        expect(enqueue).not.toHaveBeenCalled();
    });

    test('one whose seal was under way when Maya signed out leaves nothing on disk', async () => {
        const seal = held();
        world.holdSeal = seal.promise;
        const saving = saveCopy(queryClient, [file], destination, 'drive');
        await vi.waitFor(() => expect(world.reachedSeal).toBe(true));
        mayaLeavesSamArrives();
        seal.release();
        await expect(saving).rejects.toBeInstanceOf(SignedOutError);
        expect(disk.stashes()).toEqual([]);
        expect(disk.revision()).toBe(false);
        expect(enqueue).not.toHaveBeenCalled();
    });

    test('one the queue refuses has its stash deleted', async () => {
        enqueue.mockImplementation(() => {
            throw new SignedOutError();
        });
        await expect(saveCopy(queryClient, [file], destination, 'drive')).rejects.toBeInstanceOf(
            SignedOutError,
        );
        expect(world.sealedFor).toEqual([MAYA]);
        expect(disk.stashes()).toEqual([]);
    });

    test('in one session it is sealed for that account, kept, and queued with its stash', async () => {
        await saveCopy(queryClient, [file], destination, 'drive');
        expect(world.sealedFor).toEqual([MAYA]);
        const [stash] = disk.stashes();
        expect(stash).toBeTruthy();
        expect(enqueue.mock.calls[0]![0][0]!.stash).toBe(stash);
    });
});

/* Every copy and move out of a space reads its files here: a selection of videos would fill the tab. */
test('a file is read only once the ones before it have made room', async () => {
    const size = 200 * 1024 * 1024;
    Object.assign(world, { reads: 0, size, queued: 0 });
    enqueue.mockImplementation(([input]) => {
        world.queued += input!.file.size;
        input!.room.release();
        return ['large'];
    });
    const large = { ...file, currentVersion: { plaintextSize: size } } as unknown as DriveNode;
    const saving = saveCopy(queryClient, [large, { ...large, id: 'g' }], destination, 'drive');
    await vi.waitFor(() => expect(world.queued).toBe(size));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(world.reads).toBe(1);
    world.queued = 0;
    room.look();
    await saving;
    expect(world.reads).toBe(2);
    Object.assign(world, { size: null, queued: 0 });
});

/* Its bytes can be read from the Trash too: a copy of it would be there after all. */
test('one that went to the Trash with its folder is not copied', async () => {
    world.reads = 0;
    world.trashed = file.id;
    const saving = saveCopy(queryClient, [file], destination, 'drive');
    await expect(saving).rejects.toThrow('“payroll.xlsx” is no longer there.');
    expect(world.reads).toBe(0);
    world.trashed = null;
});

test('what is refused once it is read is neither queued nor left on disk', async () => {
    const still = async () => {
        // Kept by now: this is the last thing asked.
        expect(disk.stashes()).toHaveLength(1);
        throw new Error('Somebody new.');
    };
    const copy = { node: file, parent: destination, name: 'payroll.xlsx', still };
    const copying = queueFileCopy(copyStart(), file, async () => copy);
    await expect(copying).rejects.toThrow('Somebody new.');
    expect(enqueue).not.toHaveBeenCalled();
    expect(disk.stashes()).toEqual([]);
});

test('one stopped while it is read is neither queued nor left on disk, nor is the next one read', async () => {
    Object.assign(world, { reads: 0 });
    enqueue.mockClear();
    const thumbnail = held();
    world.holdThumbnail = thumbnail.promise;
    const stop = new AbortController();
    const two = [file, { ...file, id: 'g' } as DriveNode];
    const copying = saveCopy(queryClient, two, destination, 'drive', undefined, stop.signal);
    await vi.waitFor(() => expect(world.reachedThumbnail).toBe(true));
    stop.abort(new Error('Stopped.'));
    thumbnail.release();
    await expect(copying).rejects.toThrow('Stopped.');
    expect(world.reads).toBe(1);
    expect(enqueue).not.toHaveBeenCalled();
    expect(disk.stashes()).toEqual([]);
});

test('one stopped while it waits for room is over at once, and the room is there for the next', async () => {
    const size = 200 * 1024 * 1024;
    Object.assign(world, { reads: 0, queued: size });
    enqueue.mockClear();
    const large = { ...file, currentVersion: { plaintextSize: size } } as unknown as DriveNode;
    const stop = new AbortController();
    const copying = saveCopy(queryClient, [large], destination, 'drive', undefined, stop.signal);
    let over = false;
    const ended = copying.catch((error: Error) => ((over = true), error.message));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(over).toBe(false);
    stop.abort(new Error('Stopped.'));
    expect(await ended).toBe('Stopped.');
    expect([world.reads, enqueue.mock.calls.length]).toEqual([0, 0]);
    world.queued = 0;
    await saveCopy(queryClient, [file], destination, 'drive');
    expect(enqueue).toHaveBeenCalledTimes(1);
});

test('one stopped while it is read, with no answer from the server, is over at once and frees its room', async () => {
    const size = COPY_ROOM_BYTES;
    Object.assign(world, { reads: 0, queued: 0, silent: true });
    enqueue.mockClear();
    const large = { ...file, currentVersion: { plaintextSize: size } } as unknown as DriveNode;
    const stop = new AbortController();
    const copying = saveCopy(queryClient, [large], destination, 'drive', undefined, stop.signal);
    await vi.waitFor(() => expect(world.reads).toBe(1));
    const next = room.roomForCopy(size, () => true);
    stop.abort(new Error('Stopped.'));
    await expect(copying).rejects.toThrow('Stopped.');
    (await next).release();
    // Closed, which is what ends the reading.
    expect(world.closed).toBe(1);
    expect([enqueue.mock.calls.length, disk.stashes()]).toEqual([0, []]);
});

test('no folder is made for a copy stopped while it is sealed', async () => {
    const { driveClient } = (await import('@/lib/drive/drive')) as unknown as {
        driveClient: Record<string, unknown>;
    };
    const stop = new AbortController();
    const made: string[] = [];
    driveClient.createFolderPath = async (
        _into: DriveNode,
        [name]: string[],
        { stillWanted }: { stillWanted: () => void },
    ) => {
        // Stopped while this one is sealed: it is asked last before it is sent.
        if (name === 'Inner') stop.abort(new Error('Stopped.'));
        stillWanted();
        made.push(name!);
        return [{ id: 'made', name } as DriveNode];
    };
    const children = [{ id: 'inner', name: 'Inner', kind: 'folder' } as DriveNode];
    driveClient.listFolder = async (id: string) => ({ children: id === 'plans' ? children : [] });
    const plans = { id: 'plans', name: 'Plans', kind: 'folder' } as DriveNode;
    const copying = saveCopy(queryClient, [plans], destination, 'drive', undefined, stop.signal);
    await expect(copying).rejects.toThrow('Stopped.');
    expect(made).toEqual(['Plans']);
});

/* A photo saved again while it waited, or one whose size isn't known: listed small, it would go beside others. */
test.each([
    ['larger by then', 200 * 1024 * 1024],
    ['of a size nobody knows', undefined],
])('one that is %s is read only once that much fits', async (_, plaintextSize) => {
    Object.assign(world, { reads: 0, size: 100 * 1024 * 1024, queued: 0 });
    enqueue.mockImplementation(([input]) => {
        world.queued += input!.file.size;
        input!.room.release();
        return ['first'];
    });
    const first = { ...file, currentVersion: { plaintextSize: world.size } };
    await saveCopy(queryClient, [first as unknown as DriveNode], destination, 'drive');
    expect(world.reads).toBe(1);
    world.now = { ...file, currentVersion: { plaintextSize } };
    world.size = plaintextSize ?? 12;
    const saving = saveCopy(queryClient, [file], destination, 'drive');
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(world.reads).toBe(1);
    world.queued = 0;
    room.look();
    await saving;
    expect(world.reads).toBe(2);
    Object.assign(world, { size: null, queued: 0, now: null });
    room.look();
});

describe('what a copy keeps of its source', () => {
    test('its mark, as it checks now: nothing is copied while that can’t be told', async () => {
        const { driveClient } = (await import('@/lib/drive/drive')) as unknown as {
            driveClient: Record<string, unknown>;
        };
        const made: unknown[] = [];
        driveClient.createFolderPath = async (
            _into: DriveNode,
            [name]: string[],
            options: { signAs?: unknown },
        ) => {
            made.push(options.signAs);
            return [{ id: `made-${name}`, name } as DriveNode];
        };
        driveClient.listFolder = async () => ({ children: [] });
        // As they were listed, which may be from before the settings were out of reach.
        const listed = { integrity: { metadata: 'verified', version: 'verified' } };
        const [plans, payroll] = [
            { id: 'plans', name: 'Plans', kind: 'folder', ...listed } as unknown as DriveNode,
            { ...file, ...listed } as DriveNode,
        ];
        world.checks = null;
        for (const node of [plans, payroll])
            await expect(saveCopy(queryClient, [node], destination, 'drive')).rejects.toThrow(
                RECORD_UNSURE,
            );
        expect(made).toEqual([]);
        expect(enqueue).not.toHaveBeenCalled();
        // Nor while the check itself says so of a version 2 record, its name's or its content's.
        const two = { metadataSignature: 'A'.repeat(94), currentVersion: { signature: null } };
        world.checks = { metadata: 'unchecked', version: 'verified' };
        for (const node of [plans, payroll])
            await expect(
                saveCopy(queryClient, [{ ...node, ...two } as never], destination, 'drive'),
            ).rejects.toThrow(RECORD_UNSURE);
        world.checks = { metadata: 'verified', version: 'newer-app' };
        const content = { ...payroll, currentVersion: { signature: 'A'.repeat(94) } } as never;
        await expect(saveCopy(queryClient, [content], destination, 'drive')).rejects.toThrow(
            RECORD_UNSURE,
        );
        expect(made).toEqual([]);
        expect(enqueue).not.toHaveBeenCalled();
        // Nor while the last of several can't be told, before the first is made.
        world.checks = { metadata: 'verified', version: 'verified' };
        world.untold = payroll.id;
        await expect(saveCopy(queryClient, [plans, payroll], destination, 'drive')).rejects.toThrow(
            RECORD_UNSURE,
        );
        expect(made).toEqual([]);
        expect(enqueue).not.toHaveBeenCalled();
        world.untold = null;
        // What is saved from a link says so, and asks nobody.
        world.ahead = 0;
        await saveCopy(queryClient, [payroll], destination, 'link');
        expect(world.ahead).toBe(0);
        world.waits.length = 0;
        world.checks = { metadata: 'verified', version: 'retired-key' };
        await saveCopy(queryClient, [plans, payroll], destination, 'drive');
        expect(made).toEqual(['ordinary']);
        expect(enqueue.mock.calls.map(([[input]]) => input)).toMatchObject([
            { signAs: { metadata: 'saved', version: 'saved' } },
            { signAs: { metadata: 'ordinary', version: 'resealed' } },
        ]);
        expect(world.waits).toHaveLength(3);
        expect(new Set(world.waits).size).toBe(1);
        // As the file is now, where a save made here changed it since it was listed.
        world.now = { ...payroll, name: 'payroll 2' };
        await saveCopy(queryClient, [payroll], destination, 'drive');
        expect(world.looked).toEqual([world.now]);
        world.now = null;
    });

    test('every folder made and every file queued carries its own source’s attributes', async () => {
        const { driveClient } = (await import('@/lib/drive/drive')) as unknown as {
            driveClient: Record<string, unknown>;
        };
        const folderAttributes = { colour: 'blue', 'zz-unknown': 'from a newer client' };
        const fileAttributes = { 'zz-unknown': 'kept' };
        const folder = {
            id: 'source-folder',
            name: 'Plans',
            kind: 'folder',
            metadata: { name: 'Plans', attributes: folderAttributes },
        } as unknown as DriveNode;
        const inner = {
            ...file,
            metadata: { mime: 'text/plain', attributes: fileAttributes },
        } as unknown as DriveNode;
        const made: { name: string; attributes: unknown }[] = [];
        driveClient.createFolderPath = async (
            _into: DriveNode,
            [name]: string[],
            options: { attributes?: unknown },
        ) => {
            made.push({ name: name!, attributes: options.attributes });
            return [{ id: `made-${name}`, name } as DriveNode];
        };
        driveClient.listFolder = async () => ({ children: [inner] });
        await saveCopy(queryClient, [folder], destination, 'drive');
        expect(made).toEqual([{ name: 'Plans', attributes: folderAttributes }]);
        expect(enqueue).toHaveBeenCalledTimes(1);
        expect(enqueue.mock.calls[0]![0][0]).toMatchObject({
            name: 'payroll.xlsx',
            attributes: fileAttributes,
            photo: { of: inner.id },
        });
    });
});
