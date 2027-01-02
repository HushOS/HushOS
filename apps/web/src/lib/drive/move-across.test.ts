import type { DriveNode } from '@hushos/drive/client';
import { RECORD_UNSURE, type NodeIntegrity } from '@hushos/drive/trust';
import type { QueryClient } from '@tanstack/react-query';
import { afterEach, describe, expect, test, vi } from 'vitest';

/*
 * A move between one's own files and a family folder makes everything again
 * under the destination's keys: folders made, files queued as uploads. What it
 * makes must carry each source's attributes (a folder's colour, and keys a
 * newer client added), or the move quietly drops them. The move is the app's
 * own; the drive clients, the reader and the queue around it are stood in for.
 */

const world = vi.hoisted(() => ({
    made: [] as { name: string; attributes: unknown }[],
    /* What each source verifies as when it is asked for certain; null: the check can't run. */
    checks: { metadata: 'verified', version: 'verified' } as NodeIntegrity | null,
    signed: [] as unknown[],
    /* A record in version 2 that couldn't be told: the client's look ahead says so. */
    untold: null as string | null,
    waits: [] as unknown[],
    /* What came into the folder after it was checked. */
    since: [] as unknown[],
    queued: [] as { name?: string; attributes?: unknown; move?: unknown }[],
    /* The write state either end has as each item goes: a family sync may change it mid-move. */
    refusal: null as string | null,
    /* What the uploads say, whether the folder's file is still in it, and what went to the Trash. */
    said: new Set<(event: { type: string; item: { id: string } }) => void>(),
    left: false,
    /* A file as it is by now, where that isn't as it was listed. */
    now: null as unknown,
    /* What happens as each upload is queued. */
    onQueued: null as ((id: string) => void) | null,
    trash: vi.fn(async () => {}),
    /* The cover of the folder made for an album. */
    cover: null as string | null,
    signOut: () => {},
}));

const [ALBUM, PHOTO] = ['a', 'b'].map((digit) => `00000000-0000-4000-8000-00000000000${digit}`);
const folderAttributes = { colour: 'blue', 'zz-unknown': 'from a newer client' };
const fileAttributes = { 'zz-unknown': 'kept' };
const file = {
    id: 'source-file',
    workspaceId: 'mine',
    name: 'payroll.xlsx',
    kind: 'file',
    changeSeq: 41,
    currentVersion: { id: 'v1', plaintextSize: '12' },
    content: { plaintextSize: 12, thumbnailBytes: 0 },
    metadata: { name: 'payroll.xlsx', mime: 'text/plain', attributes: fileAttributes },
} as unknown as DriveNode;
const folder = {
    id: 'source-folder',
    workspaceId: 'mine',
    name: 'Plans',
    kind: 'folder',
    metadata: { name: 'Plans', attributes: folderAttributes },
} as unknown as DriveNode;

const sinceIn = (id: string) => (['source-folder', 'empty-folder'].includes(id) ? world.since : []);
vi.mock('@/lib/drive/drive', () => ({
    fileNow: async (node: DriveNode) =>
        node.kind === 'file' && world.now ? (world.now as DriveNode) : node,
    clientFor: (workspaceId: string) => ({
        checkToSign: async (_node: DriveNode, wait: unknown) => {
            world.waits.push(wait);
            if (!world.checks) throw new Error(RECORD_UNSURE);
            return world.checks;
        },
        checkAhead: async (nodes: DriveNode[], wait: unknown) => {
            world.waits.push(wait);
            const inside = (id: string) =>
                id === 'source-folder' && !world.left
                    ? [file]
                    : id === ALBUM
                      ? [{ ...file, id: PHOTO }]
                      : [];
            for (const { id } of nodes)
                if ([id, ...inside(id).map((child) => child.id)].includes(world.untold!))
                    throw new Error(RECORD_UNSURE);
            return { wait, children: async ({ id }: DriveNode) => inside(id) };
        },
        photoOf: async ({ id }: DriveNode) => ({ of: id, from: workspaceId }),
        chooseCover: async (_album: DriveNode, photo: string, how?: { unlessChosen?: boolean }) => {
            if (!how?.unlessChosen || world.cover === null) world.cover = photo;
        },
        listFolder: async (id: string) => ({
            children:
                id === ALBUM
                    ? [{ ...file, id: PHOTO }]
                    : [...(id === 'source-folder' && !world.left ? [file] : []), ...sinceIn(id)],
        }),
        createFolderPath: async (
            _parent: DriveNode,
            [name]: string[],
            options: { attributes?: unknown; signAs?: unknown },
        ) => {
            world.signed.push(options.signAs);
            world.made.push({ name: name!, attributes: options.attributes });
            return [{ id: `made-${name}`, name, workspaceId: 'family' } as DriveNode];
        },
    }),
    driveOpenQueryOptions: () => ({}),
    folderQueryOptions: () => ({}),
    inShare: ({ workspaceId }: DriveNode) => workspaceId === 'someone-elses',
    invalidateFolders: async () => {},
    trashedNow: () => false,
    moveRefusal: () => world.refusal,
    refuseWrite: () => world.refusal,
    nextName: (name: string) => name,
}));
vi.mock('@/lib/auth/auth-client', () => ({
    authClient: { store: { getState: () => ({ unlockedUserId: 'maya' }), subscribe: () => {} } },
}));
vi.mock('@/lib/account/device-session', () => ({
    deviceSession: {
        generation: () => 1,
        open: () => true,
        onSignedOut: (listener: () => void) => void (world.signOut = listener),
    },
}));
vi.mock('@/lib/drive/transfers/stash', () => ({ stashBytes: async () => null }));
vi.mock('@/lib/viewers/previews', () => ({
    openReader: () => ({ close: async () => {} }),
    readAll: async () => ({ bytes: new Uint8Array(12), truncated: false }),
}));
vi.mock('@/lib/viewers/thumbnails', () => ({ thumbnailBytes: async () => null }));
vi.mock('@/lib/drive/transfers/transfers', () => ({
    transfers: {
        enqueue: ([input]: { name?: string }[]) => {
            world.queued.push(input!);
            const id = `upload-${world.queued.length}`;
            world.onQueued?.(id);
            return [id];
        },
        roomForCopy: async () => ({ fit: async () => false, release: () => {} }),
    },
    onTransferEvent: (hear: (event: { type: string; item: { id: string } }) => void) => {
        world.said.add(hear);
        return () => world.said.delete(hear);
    },
}));
vi.mock('@/lib/drive/drive-api', () => ({ driveApi: { trash: world.trash } }));
vi.mock('@/lib/families/families', () => ({ familiesSyncQueryOptions: () => ({}) }));
vi.mock('@/lib/families/families-shell', () => ({
    activeFamily: () => null,
    familiesQueryOptions: () => ({}),
}));
vi.mock('@/lib/families/spaces', () => ({ openArea: async () => ({}) }));

const { copyAcross, moveAcross } = await import('./move-across');
const { SHARE_STAYS } = await import('./shared-folder');
const queryClient = { fetchQuery: async () => ({ children: [] }) } as unknown as QueryClient;
const destination = { id: 'family-root', name: 'Family', workspaceId: 'family' } as DriveNode;

describe('a move across spaces', () => {
    test('every folder made and every file queued carries its own source’s attributes', async () => {
        await moveAcross(queryClient, [folder], destination);
        expect(world.made).toEqual([{ name: 'Plans', attributes: folderAttributes }]);
        expect(world.queued).toHaveLength(1);
        expect(world.queued[0]).toMatchObject({
            name: 'payroll.xlsx',
            attributes: fileAttributes,
            // Opened where the file still is, under its keys there.
            photo: { of: 'source-file', from: 'mine' },
        });
    });

    test('a file moves as it was listed: renamed or moved since, the server leaves it where it is', async () => {
        world.queued.length = 0;
        await moveAcross(queryClient, [file], destination);
        expect(world.queued.map((input) => input.move)).toEqual([
            {
                of: {
                    workspaceId: 'mine',
                    nodeId: 'source-file',
                    versionId: 'v1',
                    changeSeq: 41,
                },
            },
        ]);
    });

    test('nothing moves while who wrote it can’t be checked, and once it can, it is signed by that', async () => {
        world.made.length = world.queued.length = world.signed.length = 0;
        world.checks = null;
        // What their rows last said doesn't count: it may be from before the settings were out of reach.
        const listed = { integrity: { metadata: 'verified', version: 'verified' } };
        for (const node of [file, folder])
            await expect(
                moveAcross(queryClient, [{ ...node, ...listed } as DriveNode], destination),
            ).rejects.toThrow(RECORD_UNSURE);
        expect([world.made, world.queued]).toEqual([[], []]);
        world.checks = { metadata: 'verified', version: 'retired-key' };
        await moveAcross(queryClient, [folder], destination);
        expect(world.signed).toEqual(['ordinary']);
        expect(world.queued).toMatchObject([
            { signAs: { metadata: 'ordinary', version: 'resealed' } },
        ]);
        world.checks = { metadata: 'verified', version: 'verified' };
    });

    test('nothing is made while the last of them can’t be told; else they all wait by one wait', async () => {
        world.made.length = world.queued.length = 0;
        world.untold = file.id;
        const empty = { ...folder, id: 'empty-folder', name: 'Empty' } as DriveNode;
        await expect(moveAcross(queryClient, [empty, folder], destination)).rejects.toThrow(
            RECORD_UNSURE,
        );
        expect([world.made, world.queued]).toEqual([[], []]);
        world.untold = null;
        world.waits.length = 0;
        world.since = [{ ...file, id: 'unchecked' }];
        await moveAcross(queryClient, [empty, folder], destination);
        world.since = [];
        // What was checked, and nothing else.
        expect(world.queued).toMatchObject([{ move: { of: { nodeId: file.id } } }]);
        expect(world.waits.length).toBeGreaterThan(3);
        expect(new Set(world.waits).size).toBe(1);
        expect(world.waits[0]).toMatchObject({ left: 10_000 });
    });

    test('never takes anything out of someone else’s drive, nor into it, whatever was picked', async () => {
        world.made.length = 0;
        world.queued.length = 0;
        // An empty folder has no file whose move the server would refuse: made here, and the original
        // would go to its owner's Trash.
        const theirs = { ...folder, id: 'empty', workspaceId: 'someone-elses' } as DriveNode;
        await expect(moveAcross(queryClient, [theirs], destination)).rejects.toThrow(SHARE_STAYS);
        await expect(moveAcross(queryClient, [folder], theirs)).rejects.toThrow(SHARE_STAYS);
        expect(world.made).toEqual([]);
        expect(world.queued).toEqual([]);
    });

    describe('says which folder was made for which', () => {
        const onMoved = vi.fn();
        const say = (type: string, id = 'upload-1') => {
            for (const hear of world.said) hear({ type, item: { id } });
        };
        async function started() {
            world.queued.length = 0;
            world.said.clear();
            world.left = false;
            world.trash.mockReset().mockResolvedValue(undefined);
            onMoved.mockReset();
            await moveAcross(queryClient, [folder, file], destination, { onMoved });
            expect(onMoved).not.toHaveBeenCalled();
        }
        afterEach(() => void (world.left = false));
        const settled = () => new Promise((resolve) => setTimeout(resolve, 5));

        test('once its files are there and the old one is in the Trash, not when they are queued', async () => {
            await started();
            say('progress');
            await settled();
            expect(onMoved).not.toHaveBeenCalled();
            world.left = true;
            say('done');
            await vi.waitFor(() => expect(onMoved).toHaveBeenCalledTimes(1));
            expect(world.trash).toHaveBeenCalledWith('mine', 'source-folder');
            expect(onMoved.mock.calls[0]![0]).toMatchObject([
                { from: { id: 'source-folder' }, to: { id: 'made-Plans' } },
            ]);
        });

        /* Only so many files are held at once, so a large folder's first are through before its last is read. */
        test('an album’s cover once its photo is up, unless somebody chose one there meanwhile', async () => {
            const attributes = { album: '1', cover: PHOTO };
            const album = { ...folder, id: ALBUM, metadata: { name: 'Lake', attributes } };
            for (const [theirs, then] of [
                [null, 'new-photo'],
                ['their-choice', 'their-choice'],
            ] as const) {
                world.queued.length = 0;
                world.said.clear();
                await moveAcross(queryClient, [album as unknown as DriveNode], destination);
                expect(world.queued).toHaveLength(1);
                world.cover = theirs;
                const landed = { type: 'done', item: { id: 'upload-1', nodeId: 'new-photo' } };
                for (const hear of world.said) hear(landed);
                await settled();
                expect(world.cover).toBe(then);
            }
        });

        test('and those that landed while the rest were still being read count too', async () => {
            world.queued.length = 0;
            world.said.clear();
            world.trash.mockReset().mockResolvedValue(undefined);
            onMoved.mockReset();
            world.onQueued = (id) => {
                world.left = true;
                say('done', id);
            };
            await moveAcross(queryClient, [folder], destination, { onMoved });
            world.onQueued = null;
            await vi.waitFor(() => expect(onMoved).toHaveBeenCalledTimes(1));
            expect(world.trash).toHaveBeenCalledWith('mine', 'source-folder');
            expect(world.said.size).toBe(0);
        });

        /* Its uploads end without a word then, so it would hear every upload of whoever comes next. */
        test('and a sign-out ends the watch, the cover’s with it', async () => {
            world.said.clear();
            const attributes = { album: '1', cover: PHOTO };
            const album = { ...folder, id: ALBUM, metadata: { name: 'Lake', attributes } };
            await moveAcross(queryClient, [folder, album as unknown as DriveNode], destination);
            expect(world.said.size).toBe(3);
            world.signOut();
            expect(world.said.size).toBe(0);
        });

        test.each(['failed', 'cancelled', 'lost'])(
            'never when a file’s upload is %s, which leaves the old one',
            async (type) => {
                await started();
                world.left = true;
                say(type);
                say('done');
                await settled();
                expect(world.trash).not.toHaveBeenCalled();
                expect(onMoved).not.toHaveBeenCalled();
            },
        );

        test('never when a folder came into the old one since, though all that was in it has moved', async () => {
            // Added by another device between the look at what is there and the move of it.
            world.since = [{ ...folder, id: 'came-since', name: 'New' }];
            for (const what of [folder, { ...folder, id: 'empty-folder', name: 'Empty' }]) {
                world.trash.mockReset().mockResolvedValue(undefined);
                await moveAcross(queryClient, [what as DriveNode], destination, { onMoved });
                world.left = true;
                say('done', `upload-${world.queued.length}`);
                await settled();
                expect(world.made.map(({ name }) => name)).not.toContain('New');
                expect(world.trash).not.toHaveBeenCalled();
                expect(onMoved).not.toHaveBeenCalled();
                world.left = false;
            }
            world.since = [];
            // Without it the empty one goes at once.
            const empty = { ...folder, id: 'empty-folder', name: 'Empty' } as DriveNode;
            await moveAcross(queryClient, [empty], destination, { onMoved });
            await vi.waitFor(() => expect(onMoved).toHaveBeenCalledTimes(1));
            expect(world.trash.mock.calls).toEqual([['mine', 'empty-folder']]);
        });

        test('never when a photo arrived in the old one meanwhile, or it can’t go to the Trash', async () => {
            await started();
            say('done');
            await settled();
            expect(onMoved).not.toHaveBeenCalled();

            await started();
            world.left = true;
            world.trash.mockRejectedValue(new Error('Offline.'));
            say('done');
            await vi.waitFor(() => expect(world.trash).toHaveBeenCalled());
            await settled();
            expect(onMoved).not.toHaveBeenCalled();
        });
    });

    test('a copy across names no source and leaves the folder, once all of it has landed too', async () => {
        world.made.length = 0;
        world.queued.length = 0;
        world.left = false;
        world.trash.mockClear();
        await copyAcross(queryClient, [folder], destination);
        expect(world.made.map(({ name }) => name)).toEqual(['Plans']);
        expect(world.queued).toHaveLength(1);
        expect(world.queued[0]).toMatchObject({ name: 'payroll.xlsx', attributes: fileAttributes });
        expect(world.queued[0]!.move).toBeUndefined();
        world.left = true;
        for (const hear of world.said) hear({ type: 'done', item: { id: 'upload-1' } });
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(world.trash).not.toHaveBeenCalled();
        world.left = false;
    });

    test('copies of a Live Photo keep one name between them, beside what is there', async () => {
        world.queued.length = 0;
        const children = [{ name: 'IMG.HEIC' }];
        const there = { fetchQuery: async () => ({ children }) } as unknown as QueryClient;
        const halves = ['IMG.HEIC', 'IMG.MOV'].map((name) => ({ ...file, id: name, name }));
        await copyAcross(there, halves as DriveNode[], destination);
        const names = world.queued.map(({ name }) => name!.replace(/\.\w+$/, ''));
        expect(names).toHaveLength(2);
        expect(names[0]).not.toBe('IMG');
        expect(names[1]).toBe(names[0]);
    });

    test('nothing is copied where a file grew too large since it was listed', async () => {
        world.made.length = 0;
        world.queued.length = 0;
        world.now = { ...file, content: { plaintextSize: 1e12, thumbnailBytes: 0 } };
        await expect(copyAcross(queryClient, [folder], destination)).rejects.toThrow('too large');
        expect(world.made).toEqual([]);
        expect(world.queued).toEqual([]);
        world.now = null;
    });

    test('is told of the tree that goes before any of it is made, and stops there when refused', async () => {
        world.made.length = 0;
        world.queued.length = 0;
        const ahead = async (childrenOf: (folder: DriveNode) => Promise<DriveNode[]>) => {
            const names = (await childrenOf(folder)).map(({ name }) => name);
            throw new Error(`Not ${names.join()}`);
        };
        // Said before its size is: what stays may be too large, and the rest goes without it.
        const large = { ...file, id: 'large', content: { plaintextSize: 1e12, thumbnailBytes: 0 } };
        const nodes = [folder, large as unknown as DriveNode];
        const going = moveAcross(queryClient, nodes, destination, { ahead });
        await expect(going).rejects.toThrow('Not payroll.xlsx');
        expect(world.made).toEqual([]);
        expect(world.queued).toEqual([]);
    });

    test('a folder made read-only after the move began sends nothing more into it', async () => {
        world.made.length = 0;
        world.queued.length = 0;
        // The folder is made, then a family sync refuses the destination before its file goes.
        const made = world.made;
        const push = made.push.bind(made);
        made.push = (...entries) => {
            world.refusal = 'This folder’s keys changed.';
            return push(...entries);
        };
        await expect(moveAcross(queryClient, [folder], destination)).rejects.toThrow(
            'This folder’s keys changed.',
        );
        expect(world.queued).toHaveLength(0);
        world.refusal = null;
    });
});
