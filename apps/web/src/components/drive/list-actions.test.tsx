import type { DriveNode } from '@hushos/drive/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render } from '@testing-library/react';
import { useEffect } from 'react';
import { beforeEach, expect, test, vi } from 'vitest';
import { createSpaceRegistry } from '@/lib/drive/space-registry';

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
    /* What was picked for the trash, and what goes there. */
    trashed: [] as string[][],
}));
/* The app's own registry of family folders, which each test starts afresh. */
let spaces: ReturnType<typeof createSpaceRegistry<never>>;
const folder = (accepted = () => true) => ({
    groupId: 'holm',
    client: { close() {}, knows: () => false } as never,
    refuseWrite: () => null,
    searchable: accepted,
});
const newSpaces = () => createSpaceRegistry<never>(() => null as never);
const idsOf = (nodes: readonly { id: string }[] | null) => (nodes ?? []).map((node) => node.id);
vi.mock('@/lib/drive/drive', async () => {
    const { outermostOf } = await import('@/lib/drive/trash-batch');
    const above = (node: { id: string }) => world.above[node.id] ?? [];
    return {
        clientFor: () => ({ ancestorsOf: (id: string) => above({ id }), localListing: () => null }),
        familyAccessOf: (at: { workspaceId: string }) =>
            at.workspaceId === 'mine' ? null : { writable: true, waiting: false, mayShare: true },
        folderStands: (at: string) => spaces.stands(at),
        onSpacesChanged: (heard: () => void) => spaces.subscribe(heard),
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
vi.mock('@/lib/drive/trash-selection', () => ({
    trashSelection: async (
        _queries: unknown,
        nodes: DriveNode[],
        view: { along: (nodes: DriveNode[]) => DriveNode[] },
    ) => {
        world.trashed = [idsOf(nodes), idsOf(view.along(nodes))];
    },
}));
vi.mock('@/lib/drive/save-copy', () => ({ saveCopy: async () => 0 }));
vi.mock('@/components/drive/dialogs/move-dialog', () => ({
    MoveDialog: ({
        nodes,
        picked,
        mode = 'move',
    }: {
        nodes: DriveNode[] | null;
        picked?: DriveNode[];
        mode?: string;
    }) => {
        world.dialogs[mode] = idsOf(nodes);
        world.dialogs[`${mode} says`] = idsOf(picked ?? null);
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
vi.mock('@/components/drive/dialogs/info-dialog', () => ({
    InfoDialog: ({ node }: { node: DriveNode | null }) => {
        world.dialogs.info = node ? [node.id] : [];
        return null;
    },
}));
vi.mock('@/components/drive/dialogs/rename-dialog', () => ({ RenameDialog: () => null }));
vi.mock('@/components/drive/dialogs/report-dialog', () => ({ ReportDialog: () => null }));
vi.mock('@/components/drive/dialogs/versions-dialog', () => ({ VersionsDialog: () => null }));
vi.mock('@/components/drive/sharing/share-dialog', () => ({
    ShareDialog: ({ node }: { node: DriveNode | null }) => {
        world.dialogs.share = node ? [node.id] : [];
        return null;
    },
}));

const { useListActions } = await import('@/components/drive/list-actions');

const node = (id: string, kind: 'file' | 'folder', workspaceId = 'mine') =>
    ({ id, kind, name: id, workspaceId, parentId: null }) as unknown as DriveNode;

const letters = node('letters', 'folder');
const deep = node('deep', 'file');
const apart = node('apart', 'file');
const behind = node('behind', 'file');
const picked = [letters, deep, apart];

let list: ReturnType<typeof useListActions>;
function List() {
    const actions = useListActions({
        onOpen: () => {},
        // The file `apart` has another behind it, as a Live Photo has its video.
        along: (nodes) => nodes.flatMap((at) => (at.id === 'apart' ? [at, behind] : [at])),
    });
    useEffect(() => {
        list = actions;
    });
    return actions.dialogs;
}

beforeEach(() => {
    world.above = { deep: [{ id: 'letters' }, { id: 'old' }], apart: [{ id: 'other' }] };
    world.dialogs = {};
    world.downloaded = [];
    spaces = newSpaces();
    render(
        <QueryClientProvider client={new QueryClient()}>
            <List />
        </QueryClientProvider>,
    );
});

test('a file inside a selected folder goes with it when moved, copied or downloaded, from the bar, a menu or a key', async () => {
    const both = ['letters', 'apart', 'behind'];
    await act(async () => list.barFor(picked).onMove!());
    expect(world.dialogs.move).toEqual(both);
    await act(async () => list.barFor(picked).onCopy!());
    expect(world.dialogs.copy).toEqual(both);
    // What goes along isn't one the person picked.
    expect(world.dialogs['move says']).toEqual(['letters', 'apart']);
    expect(world.dialogs['copy says']).toEqual(['letters', 'apart']);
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

test('what is behind a file goes to the trash with it, and is no item picked', async () => {
    await act(async () => list.barFor([apart]).onTrash!());
    expect(world.trashed).toEqual([['apart'], ['apart', 'behind']]);
});

test('tags go on everything selected, a file inside a selected folder too', async () => {
    await act(async () => void list.tag(picked));
    expect(world.dialogs.tags).toEqual(['letters', 'deep', 'apart']);
});

/* Home, Search and Photos list what is in the family's folders beside this person's own. */
const beach = node('beach', 'file', 'photos');
test('what is open over a family folder’s item closes as the folder goes, and nothing over anything else', async () => {
    spaces.register('photos', folder());
    spaces.register('house', folder());
    const opens: [string, () => void][] = [
        ['info', () => list.openInfo(beach)],
        ['share', () => void list.share(beach)],
        ['tags', () => void list.tag([beach])],
        ['move', () => void list.move([beach])],
    ];
    for (const [dialog, open] of opens) {
        spaces.register('photos', folder());
        await act(async () => open());
        expect(world.dialogs[dialog], dialog).toEqual(['beach']);
        await act(async () => spaces.forget('photos'));
        expect(world.dialogs[dialog]).toEqual([]);
    }
    // Another folder's going, and one that only opens now, are not about it.
    spaces.register('photos', folder());
    await act(async () => list.openInfo(beach));
    await act(async () => spaces.forget('house'));
    await act(async () => spaces.register('new', folder()));
    expect(world.dialogs.info).toEqual(['beach']);
    await act(async () => list.openInfo(apart));
    await act(async () => spaces.forget('photos'));
    expect(world.dialogs.info).toEqual(['apart']);
});

test('a family that is no longer accepted here shows nothing more of its files, in a dialog either', async () => {
    let accepted = true;
    spaces.register(
        'photos',
        folder(() => accepted),
    );
    await act(async () => list.openInfo(beach));
    accepted = false;
    await act(async () => spaces.changed());
    expect(world.dialogs.info).toEqual([]);
});

test('a dialog that waited for something opens over nothing once its folder has gone', async () => {
    spaces.register('photos', folder());
    spaces.forget('photos');
    await act(async () => list.openInfo(beach));
    expect(world.dialogs.info).toEqual([]);
});
