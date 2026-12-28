import type { DriveNode } from '@hushos/drive/client';
import { THUMBNAIL_MAX_BYTES } from '@hushos/crypto/drive';
import { plannedSize } from '@hushos/drive/transfers';
import { QueryClient } from '@tanstack/react-query';
import { beforeEach, describe, expect, test, vi } from 'vitest';

/*
 * What adding to an album takes of the family's space, and which way a photo goes in: the server's copy
 * opens with the original's own key, so never where somebody outside the family can open the album.
 */

const FAMILY = 'family';
const MB = 1024 * 1024;
type Made = { size?: number; stored?: number; preview?: number; object?: string };
const photo = (id: string, workspaceId: string, made: Made = {}) => {
    const { size = 5000, stored = 9000, preview = 700, object = `object-${id}` } = made;
    return {
        id,
        workspaceId,
        kind: 'file',
        parentId: `folder-of-${workspaceId}`,
        name: `${id}.jpg`,
        metadata: { name: `${id}.jpg`, mime: 'image/jpeg' },
        content: { plaintextSize: size, thumbnailBytes: preview },
        currentVersion: { id: `version-${id}`, objectId: object, ciphertextSize: String(stored) },
    } as unknown as DriveNode;
};
const album = { id: 'album', workspaceId: FAMILY, kind: 'folder' } as unknown as DriveNode;
const world = vi.hoisted(() => ({
    inside: [] as unknown[],
    copied: [] as string[],
    queued: [] as string[],
    /* The upload that fails, once. */
    fails: null as string | null,
}));

vi.mock('@/lib/drive/drive', () => ({
    clientFor: () => ({ openPhotos: async () => [], photoOf: async () => null }),
    copyInto: async (
        _client: unknown,
        nodes: DriveNode[],
        _into: DriveNode,
        said: (done: number) => void,
    ) => {
        for (const [at, { id }] of nodes.entries()) {
            world.copied.push(id);
            said(at + 1);
        }
    },
    fileNow: async (node: DriveNode) => node,
    folderQueryOptions: () => ({
        queryKey: ['album'],
        queryFn: () => ({ children: [...world.inside] }),
        // As the app's: a listing this recent is otherwise taken as it is.
        staleTime: 15_000,
    }),
    invalidateFolders: async () => {},
    refuseWrite: () => null,
}));
vi.mock('@/lib/drive/checked', () => ({ signedAs: async () => ({}) }));
vi.mock('@/lib/drive/save-copy', () => ({
    SAVE_COPY_MAX_BYTES: 256 * 1024 * 1024,
    copyStart: () => ({}),
    memoryFileOf: async (_node: DriveNode, name: string) => ({ name }),
    queueCopy: async (_start: unknown, _bytes: Uint8Array, { name }: { name: string }) => {
        if (world.fails === name) {
            world.fails = null;
            throw new Error('Storage refused.');
        }
        world.queued.push(name);
    },
}));
vi.mock('@/lib/viewers/previews', () => ({
    openReader: (node: DriveNode) => ({ node, close: async () => {} }),
    readAll: async ({ node }: { node: DriveNode }) => ({
        bytes: new Uint8Array(node.content!.plaintextSize!),
        truncated: false,
    }),
}));

const { aboutStored, addToAlbum, sameAdding, whatToAdd } = await import('./add-to-album');
const client = new QueryClient();
const alone = (photos: readonly DriveNode[]) => [...photos];
const into = (outside: boolean) => ({ workspaceId: FAMILY, outside, album });
beforeEach(() => Object.assign(world, { inside: [], copied: [], queued: [], fails: null }));

describe('what goes in, and what it takes', () => {
    test('a copy takes what is stored; one encrypted again what its upload will, preview and all', async () => {
        const those = [photo('near', FAMILY), photo('far', 'own')];
        const again = plannedSize(5000, 700);
        expect((await whatToAdd(client, those, alone, into(false))).bytes).toBe(9000 + again);
        expect((await whatToAdd(client, those, alone, into(true))).bytes).toBe(2 * again);
        // Its padding and preview count: the file's own size would say too little.
        expect(again).toBeGreaterThan(5700);
    });

    test('one too large to encrypt again stays out, but the server copies it within the family', async () => {
        const most = photo('most', FAMILY, { size: 256 * MB });
        const over = photo('over', FAMILY, { size: 256 * MB + 1 });
        const shared = await whatToAdd(client, [most, over], alone, into(true));
        expect(shared).toMatchObject({ nodes: [most], count: 1, large: 1 });
        const kept = await whatToAdd(client, [most, over], alone, into(false));
        expect(kept).toMatchObject({ nodes: [most, over], large: 0 });
    });

    test('a Live Photo whose video is missing there gets its video alone', async () => {
        const [still, video] = [photo('still', FAMILY), photo('video', FAMILY)];
        const whole = () => [still, video];
        world.inside = [photo('copy', FAMILY, { object: 'object-still' })];
        expect(await whatToAdd(client, [still], whole, into(false))).toMatchObject({
            nodes: [video],
            count: 1,
            bytes: 9000,
            there: 0,
        });
        world.inside.push(photo('copied', FAMILY, { object: 'object-video' }));
        expect(await whatToAdd(client, [still], whole, into(false))).toMatchObject({
            nodes: [],
            count: 0,
            there: 1,
        });
    });
});

test('files from this device are never said to take less than they do, whatever their preview', () => {
    for (const size of [1, 700, 5000, 65_000, 3 * MB, 300 * MB])
        for (const preview of [0, 700, THUMBNAIL_MAX_BYTES])
            expect(aboutStored([{ size }, { size }])).toBeGreaterThanOrEqual(
                2 * plannedSize(size, preview),
            );
});

describe('looked at again before they go', () => {
    const [one, two] = [photo('one', FAMILY), photo('two', FAMILY)];

    test('one somebody else added meanwhile stays out, and what goes in is no longer what was said', async () => {
        const said = await whatToAdd(client, [one, two], alone, into(false));
        expect(sameAdding(said, await whatToAdd(client, [one, two], alone, into(false)))).toBe(
            true,
        );
        world.inside = [photo('theirs', FAMILY, { object: 'object-one' })];
        const now = await whatToAdd(client, [one, two], alone, into(false));
        expect(now).toMatchObject({ nodes: [two], count: 1, bytes: 9000, there: 1 });
        expect(sameAdding(said, now)).toBe(false);
    });

    test('nor is it where a photo was edited to another size since', async () => {
        const said = await whatToAdd(client, [one], alone, into(false));
        const edited = photo('one', FAMILY, { stored: 12_000 });
        expect(sameAdding(said, await whatToAdd(client, [edited], alone, into(false)))).toBe(false);
    });

    test('what went in before an error is not said again, or counted', async () => {
        const left = await whatToAdd(client, [one, two], alone, into(false), new Set(['one']));
        expect(left).toMatchObject({ nodes: [two], count: 1, bytes: 9000, there: 0 });
    });
});

describe('putting them in', () => {
    const [near, far] = [photo('near', FAMILY), photo('far', 'own')];

    test('the server never copies into an album somebody outside the family can open', async () => {
        await addToAlbum(client, [near, far], album, true, new Set(), () => {});
        expect(world).toMatchObject({ copied: [], queued: ['near.jpg', 'far.jpg'] });
    });

    test('a second try after an error puts nothing in twice', async () => {
        const gone = new Set<string>();
        const nodes = [near, far, photo('last', 'own')];
        world.fails = 'last.jpg';
        await expect(addToAlbum(client, nodes, album, false, gone, () => {})).rejects.toThrow();
        await addToAlbum(client, nodes, album, false, gone, () => {});
        expect(world).toMatchObject({ copied: ['near'], queued: ['far.jpg', 'last.jpg'] });
    });
});
