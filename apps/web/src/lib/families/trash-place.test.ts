import type { TrashItem } from '@hushos/drive/client';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { FOLDER_GONE } from '@/lib/drive/space-registry';

/*
 * How the family folders' Trash is read, against folders whose clients are stand-ins: a folder that
 * didn't open is said and never read as an empty one, and a family left while the read is on its way
 * leaves nothing of itself behind.
 */
const world = vi.hoisted(() => ({
    trash: {} as Record<string, unknown[]>,
    opened: [] as string[],
    gone: false,
    onList: (_workspaceId: string) => {},
}));
vi.mock('@/lib/drive/drive', () => ({
    driveKeys: { trash: ['drive', 'trash'] },
    refuseChange: () => (world.gone ? 'GONE' : null),
    beginTrash: () => ({}),
}));
vi.mock('@/lib/drive/space-registry', () => ({ FOLDER_GONE: 'GONE' }));
vi.mock('@/lib/families/spaces', () => ({
    openArea: async (_user: string, _group: string, state: { workspaceId: string }) => {
        world.opened.push(state.workspaceId);
        return {
            client: {
                listTrash: async () => {
                    world.onList(state.workspaceId);
                    return world.trash[state.workspaceId] ?? [];
                },
            },
        };
    },
    useFamilySpace: () => null,
}));
const { familyTrash } = await import('./trash-place');

const area = (workspaceId: string, over: Record<string, unknown> = {}) => ({
    workspaceId,
    opened: {},
    name: `Folder ${workspaceId}`,
    write: 'writable',
    view: { root: { id: `root-${workspaceId}` } },
    ...over,
});
const trash = (...areas: ReturnType<typeof area>[]) =>
    familyTrash({ userId: 'me', groupId: 'group', areas } as never);
const item = (id: string, workspaceId: string, trashedAt: unknown) =>
    ({ node: { id, workspaceId, trashedAt } }) as TrashItem;
const ids = (items: TrashItem[]) => items.map((at) => at.node.id);

beforeEach(() => {
    world.trash = {};
    world.opened = [];
    world.gone = false;
    world.onList = () => {};
});

describe('reading the family folders’ Trash', () => {
    test('every folder’s rows together, newest first, whichever way the time is handed over', async () => {
        world.trash = {
            a: [item('old', 'a', '2026-11-01T00:00:00Z')],
            b: [
                item('new', 'b', new Date('2026-12-01T00:00:00Z')),
                item('oldest', 'b', '2026-10-01T00:00:00Z'),
            ],
        };
        const read = await trash(area('a'), area('b')).query.queryFn();
        expect(ids(read.items)).toEqual(['new', 'old', 'oldest']);
        expect(read.unopened).toBe(false);
    });

    test('a folder that didn’t open here is said, and the others are still listed', async () => {
        world.trash = { b: [item('b1', 'b', '2026-12-01T00:00:00Z')] };
        const read = await trash(area('a', { opened: null }), area('b')).query.queryFn();
        expect(ids(read.items)).toEqual(['b1']);
        expect(read.unopened).toBe(true);
        expect(world.opened).toEqual(['b']);
        // Once it opens, what was read without it is not shown as its listing.
        expect(trash(area('a', { opened: null }), area('b')).query.queryKey).not.toEqual(
            trash(area('a'), area('b')).query.queryKey,
        );
    });

    test('a family left while it is read: no rows, and no folder opened after it', async () => {
        world.trash = { a: [item('a1', 'a', '2026-12-01T00:00:00Z')] };
        world.onList = () => (world.gone = true);
        await expect(trash(area('a'), area('b')).query.queryFn()).rejects.toThrow(FOLDER_GONE);
        expect(world.opened).toEqual(['a']);
        // The last folder's answer arriving late is dropped too.
        world.gone = false;
        await expect(trash(area('a')).query.queryFn()).rejects.toThrow(FOLDER_GONE);
    });
});

test('a row may be restored or deleted only where this device may write its folder', () => {
    const place = trash(
        area('a'),
        area('b', { write: 'read-only' }),
        area('c', { write: 'keys-changed' }),
    );
    const refused = (workspaceId: string) => place.refused(item('x', workspaceId, null));
    expect(refused('a')).toBeNull();
    expect(refused('b')).toBe('read-only');
    expect(refused('c')).toBe('keys-changed');
    // A folder the latest sync no longer lists.
    expect(refused('gone')).toBe('read-only');
    expect(place.top(item('x', 'a', null))).toEqual({ id: 'root-a', name: 'Folder a' });
});
