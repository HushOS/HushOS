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
    queued: [] as { name?: string; attributes?: unknown; move?: unknown }[],
    /* The write state either end has as each item goes: a family sync may change it mid-move. */
    refusal: null as string | null,
    /* What the uploads say, whether the folder's file is still in it, and what went to the Trash. */
    said: new Set<(event: { type: string; item: { id: string } }) => void>(),
    left: false,
    trash: vi.fn(async () => {}),
}));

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

vi.mock('@/lib/drive/drive', () => ({
    clientFor: (workspaceId: string) => ({
        checkToSign: async () => {
            if (!world.checks) throw new Error(RECORD_UNSURE);
            return world.checks;
        },
        photoOf: async ({ id }: DriveNode) => ({ of: id, from: workspaceId }),
        listFolder: async (id: string) => ({
            children: id === 'source-folder' && !world.left ? [file] : [],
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
    moveRefusal: () => world.refusal,
    nextName: (name: string) => name,
}));
vi.mock('@/lib/drive/save-copy', () => ({
    SAVE_COPY_MAX_BYTES: 256 * 1024 * 1024,
    copyStart: () => ({ generation: 1, account: 'maya' }),
    queueCopy: async (_start: unknown, _bytes: Uint8Array, input: { name?: string }) => {
        world.queued.push(input);
        return `upload-${world.queued.length}`;
    },
    memoryFileOf: async (_node: unknown, name: string, bytes: Uint8Array) => ({
        kind: 'memory',
        name,
        size: bytes.byteLength,
        parts: [bytes],
    }),
}));
vi.mock('@/lib/viewers/previews', () => ({
    openReader: () => ({ close: async () => {} }),
    readAll: async () => ({ bytes: new Uint8Array(12), truncated: false }),
}));
vi.mock('@/lib/viewers/thumbnails', () => ({ thumbnailBytes: async () => null }));
vi.mock('@/lib/drive/transfers/transfers', () => ({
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

const { moveAcross } = await import('./move-across');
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
