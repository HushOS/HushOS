import type { DriveNode } from '@hushos/drive/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render } from '@testing-library/react';
import { useEffect } from 'react';
import { beforeEach, expect, test, vi } from 'vitest';

/*
 * Home lists a folder and a file someone added to it side by side, so both can be selected. What
 * moves, copies or downloads a folder takes the file along with it: done to the file as well, the
 * move pulls it out of the folder again, and a copy or a ZIP holds it twice.
 */
const world = vi.hoisted(() => ({
    /* The folders above each item, the nearest last. */
    above: {} as Record<string, { id: string }[]>,
    dialogs: {} as Record<string, string[]>,
    downloaded: [] as string[],
}));
const idsOf = (nodes: readonly { id: string }[] | null) => (nodes ?? []).map((node) => node.id);
vi.mock('@/lib/drive/drive', async () => {
    const { outermostOf } = await import('@/lib/drive/trash-batch');
    const above = (node: { id: string }) => world.above[node.id] ?? [];
    return {
        clientFor: () => ({ ancestorsOf: (id: string) => above({ id }), localListing: () => null }),
        familyAccessOf: () => null,
        familySpaceOf: () => null,
        outermost: (nodes: DriveNode[]) => outermostOf(nodes, above),
        placeOf: () => [],
    };
});
vi.mock('@/components/drive/drive-shell', () => ({
    useDrive: () => ({ rootId: 'root', workspaceId: 'mine' }),
}));
vi.mock('@/lib/drive/transfers/downloads', () => ({
    downloadNodes: (nodes: DriveNode[]) => (world.downloaded = idsOf(nodes)),
}));
vi.mock('@/lib/drive/runs/tool-run-rows', () => ({ toolRunRows: { epoch: () => 0 } }));
vi.mock('@/lib/drive/trash-selection', () => ({ trashSelection: async () => {} }));
vi.mock('@/lib/drive/save-copy', () => ({ saveCopy: async () => 0 }));
vi.mock('@/components/drive/dialogs/move-dialog', () => ({
    MoveDialog: ({ nodes, mode = 'move' }: { nodes: DriveNode[] | null; mode?: string }) => {
        world.dialogs[mode] = idsOf(nodes);
        return null;
    },
}));
vi.mock('@/components/drive/tags/tag-dialog', () => ({
    TagDialog: ({ nodes }: { nodes: DriveNode[] | null }) => {
        world.dialogs.tags = idsOf(nodes);
        return null;
    },
}));
vi.mock('@/components/drive/dialogs/folder-colour-dialog', () => ({
    FolderColourDialog: () => null,
}));
vi.mock('@/components/drive/dialogs/info-dialog', () => ({ InfoDialog: () => null }));
vi.mock('@/components/drive/dialogs/rename-dialog', () => ({ RenameDialog: () => null }));
vi.mock('@/components/drive/dialogs/report-dialog', () => ({ ReportDialog: () => null }));
vi.mock('@/components/drive/dialogs/versions-dialog', () => ({ VersionsDialog: () => null }));
vi.mock('@/components/drive/sharing/share-dialog', () => ({ ShareDialog: () => null }));

const { useListActions } = await import('@/components/drive/list-actions');

const node = (id: string, kind: 'file' | 'folder') =>
    ({ id, kind, name: id, workspaceId: 'mine', parentId: null }) as unknown as DriveNode;

const letters = node('letters', 'folder');
const deep = node('deep', 'file');
const apart = node('apart', 'file');
const picked = [letters, deep, apart];

let list: ReturnType<typeof useListActions>;
function List() {
    const actions = useListActions({ onOpen: () => {} });
    useEffect(() => {
        list = actions;
    });
    return actions.dialogs;
}

beforeEach(() => {
    world.above = { deep: [{ id: 'letters' }, { id: 'old' }], apart: [{ id: 'other' }] };
    world.dialogs = {};
    world.downloaded = [];
    render(
        <QueryClientProvider client={new QueryClient()}>
            <List />
        </QueryClientProvider>,
    );
});

test('a file inside a selected folder goes with it when moved, copied or downloaded, from the bar, a menu or a key', async () => {
    const both = ['letters', 'apart'];
    await act(async () => list.barFor(picked).onMove!());
    expect(world.dialogs.move).toEqual(both);
    await act(async () => list.barFor(picked).onCopy!());
    expect(world.dialogs.copy).toEqual(both);
    list.barFor(picked).onDownload();
    expect(world.downloaded).toEqual(both);

    await act(async () => list.close());
    expect(world.dialogs.move).toEqual([]);
    const chosen = (label: string) =>
        list
            .entriesFor(letters, picked)
            .flat()
            .find((entry) => entry.label === label)!
            .onSelect();
    await act(async () => chosen('Move'));
    expect(world.dialogs.move).toEqual(both);
    await act(async () => chosen('Copy'));
    expect(world.dialogs.copy).toEqual(both);

    await act(async () => list.close());
    await act(async () => void list.move(picked));
    expect(world.dialogs.move).toEqual(both);
    await act(async () => void list.copy(picked));
    expect(world.dialogs.copy).toEqual(both);
});

test('tags go on everything selected, a file inside a selected folder too', async () => {
    await act(async () => void list.tag(picked));
    expect(world.dialogs.tags).toEqual(['letters', 'deep', 'apart']);
});
