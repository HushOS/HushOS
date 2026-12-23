import { recentAcross, type DriveNode } from '@hushos/drive/client';
import { QueryClient, QueryClientProvider, queryOptions, useQuery } from '@tanstack/react-query';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, test, vi } from 'vitest';

/*
 * Home for someone whose My files is empty. What they have may all be in the family's folders, which
 * open and are indexed after the family's check: until then, an empty account isn't said. And
 * what may be done to a recent item, on Home's tiles as in the list of all recent files.
 */
const world = vi.hoisted(() => ({
    groups: true,
    families: [] as { id: string }[],
    rows: [] as object[],
    /* The app-wide pass: how often it ran, and what it does with the families it lists. */
    passes: 0,
    pass: async (): Promise<unknown> => ({}),
    /* Where My files' catalogue is, and what the list's actions were asked to do. */
    phase: 'ready',
    /* Whether My files' pull is at the server's head and taken in (DriveClient.rowSettled). */
    settled: true,
    acted: [] as string[],
    /* The files the preview's arrows step through. */
    previewFiles: [] as string[],
    /* The file open in the viewer, and the one the address asks for. */
    previewing: null as string | null,
    asked: undefined as string | undefined,
    /* Tells Home that something of From others' is open over it. */
    layer: (_open: boolean) => {},
    /* What From others lists that may be selected. */
    others: [] as object[],
    /* What the transfers panel holds. */
    uploads: [] as object[],
}));
const NONE = vi.hoisted(() => [] as object[]);
vi.mock('@/lib/drive/transfers/transfers', () => ({
    useUploadsInto: () => world.uploads,
}));
vi.mock('@/lib/drive/drive-api', () => ({
    driveApi: { capabilities: async () => ({ groups: world.groups }) },
}));
vi.mock('@/lib/groups/api', () => ({
    groupsApi: { listGroups: async () => ({ groups: world.families }) },
}));
vi.mock('@/lib/drive/drive', () => ({
    clientFor: (workspaceId: string) => ({
        ancestorsOf: () => [],
        catalogueState: { phase: world.phase },
        // A family folder's catalogue whose pull failed never settles.
        rowSettled: () => (workspaceId === 'family' ? false : world.settled),
    }),
    driveClient: { ancestorsOf: () => [], parentOf: () => null },
    folderQueryOptions: () =>
        queryOptions({
            queryKey: ['top'],
            queryFn: async () => ({ folder: { id: 'root' }, ancestors: [], children: [] }),
        }),
    formatWhen: () => 'today',
    formatAgo: () => 'today',
    groupOfSpace: () => null,
    // What the top folder's listing and the pending rows add, ahead of the catalogues' rows.
    // By the rule the app collapses by, so a longer list is another list.
    recentEverywhere: (limit: number, _keep: unknown, fresher: DriveNode[] = []) =>
        recentAcross(
            [{ nodes: [...fresher, ...(world.rows as DriveNode[])], parentOf: () => null }],
            limit,
        ),
    useCatalogueState: () => ({ phase: world.phase }),
    useCataloguesVersion: () => 0,
    wantRecent: () => {},
}));
vi.mock('@/lib/drive/tags', () => ({
    tagsQueryOptions: { queryKey: ['tags'], queryFn: async () => ({ tags: [] }) },
}));
vi.mock('@/components/drive/drive-shell', () => ({
    useDrive: () => ({ rootId: 'root', userId: 'me' }),
}));
vi.mock('@/components/drive/list-actions', () => ({
    useListActions: () => ({
        capsOf: () => ({ trash: true, change: true }),
        dialogs: null,
        entriesFor: () => [],
        tagPlaceOf: () => null,
        barFor: () => ({}),
        location: () => null,
        // What an action was given: nothing selected is nothing done.
        trash: async (nodes: { id: string }[]) =>
            nodes.length && world.acted.push(`trash ${nodes.map((node) => node.id).join(',')}`),
        rename: () => world.acted.push('rename'),
        move: (nodes: { id: string }[]) =>
            nodes.length && world.acted.push(`move ${nodes.map((node) => node.id).join(',')}`),
    }),
}));
vi.mock('@/components/drive/sharing/access', () => ({
    AccessCell: () => null,
    FamilyAccess: () => null,
    useAccessIndex: () => new Map(),
}));
vi.mock('@/components/drive/node-actions', () => ({
    NodeContextMenu: () => null,
    NodeMoreMenu: () => null,
    SizeText: () => null,
    NodeSelectionBar: () => null,
    useWideScreen: () => false,
}));
vi.mock('@/components/drive/sharing/unverified-mark', () => ({ UnverifiedMark: () => null }));
vi.mock('@/components/drive/add-menu', () => ({
    AddMenu: () => null,
    AddFirst: () => null,
    DROP_HINT: '',
}));
vi.mock('@/components/drive/arrivals', () => ({ ArrivalsLine: () => null }));
vi.mock('@/components/drive/from-others', () => ({
    useFromOthers: (enabled: boolean) => ({
        nodes: enabled ? world.others : NONE,
        isShare: (node: { workspaceId: string }) => node.workspaceId === 'sam',
        isEditor: () => false,
        setPreviewing: () => {},
    }),
    FromOthers: ({
        others,
        onLayer,
        onSelect,
    }: {
        others: { nodes: { id: string }[] };
        onLayer: (open: boolean) => void;
        onSelect: (id: string, event?: object) => void;
    }) => {
        world.layer = onLayer;
        return others.nodes.map(({ id }) => (
            <button key={id} data-other={id} onClick={(event) => onSelect(id, event)}>
                {id}
            </button>
        ));
    },
}));
vi.mock('@/components/drive/restored-line', () => ({
    RestoredLine: () => null,
    LineWithTags: () => null,
    useRestoredLine: () => ({ restored: null, id: undefined }),
}));
vi.mock('@/components/drive/details-panel', () => ({ DetailsPanel: () => null }));
vi.mock('@/components/drive/viewers/preview', () => ({
    Preview: ({ files, current }: { files: { id: string }[]; current: { id: string } | null }) => {
        world.previewFiles = files.map((file) => file.id);
        world.previewing = current?.id ?? null;
        return null;
    },
}));
vi.mock('@/components/drive/dialogs/create-folder-dialog', () => ({
    CreateFolderDialog: () => null,
}));
vi.mock('@/components/drive/upload-controls', () => ({
    UploadInputs: () => null,
    useDropZone: () => false,
    usePasteUpload: () => {},
}));
vi.mock('@/components/drive/tags/tag-stamp', () => ({ TagStamps: () => null }));
vi.mock('@/components/drive/file-mark', () => ({ FileMark: () => null }));
vi.mock('@tanstack/react-router', () => ({
    Link: () => null,
    useNavigate: () => () => {},
    useRouter: () => ({}),
    useSearch: () => ({ preview: world.asked }),
}));
globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
} as unknown as typeof ResizeObserver;
window.matchMedia ??= () =>
    ({ matches: false, addEventListener() {}, removeEventListener() {} }) as never;

const { HomeView, RecentFilesView } = await import('./home-view');
const { familyIndexed, familyIndexing, forgetFamilyIndex } =
    await import('@/lib/families/family-index-state');
const { familiesSyncAllKey, familySynced } = await import('@/lib/families/families-keys');

const FAMILY = { id: 'holm', kind: 'family', state: 'active' };
const EMPTY = 'Nothing here yet';
const settled = () => act(() => new Promise((resolve) => setTimeout(resolve, 30)));
/* The Drive runtime's part here: the app-wide pass, which it alone runs. */
function Runtime() {
    useQuery({
        queryKey: familiesSyncAllKey('me'),
        queryFn: () => {
            world.passes++;
            return world.pass();
        },
        staleTime: 60_000,
        retry: false,
    });
    return null;
}
const show = async (View = HomeView) => {
    const client = new QueryClient();
    render(
        <QueryClientProvider client={client}>
            <Runtime />
            <View />
        </QueryClientProvider>,
    );
    await settled();
    return client;
};
const results = (status: string) => ({ results: new Map([['holm', { status }]]) });
/* Every family listed as the pass begins is accepted, and its folders go on to be indexed. */
let turn = 0;
const accepts = async () => {
    const listed = world.families.map(({ id }) => id);
    for (const id of listed) {
        familySynced(id, { status: 'accepted' } as never);
        turn = familyIndexing(id);
    }
    return { results: new Map(listed.map((id) => [id, { status: 'accepted' }])) };
};
beforeEach(() => {
    Object.assign(world, {
        groups: true,
        families: [FAMILY],
        rows: [],
        passes: 0,
        pass: accepts,
        phase: 'ready',
        settled: true,
        acted: [],
        previewFiles: [],
        previewing: null,
        asked: undefined,
        uploads: [],
        others: [],
    });
    forgetFamilyIndex();
});

test('waits for the family’s folders, and only then says there is nothing', async () => {
    let land!: () => void;
    const check = new Promise<void>((resolve) => (land = resolve));
    world.pass = async () => {
        await check;
        return accepts();
    };
    await show();
    expect(screen.queryByText(EMPTY)).toBeNull();
    land();
    await settled();
    expect(screen.queryByText(EMPTY)).toBeNull();
    act(() => familyIndexed('holm', turn, true));
    expect(await screen.findByText(EMPTY)).toBeInTheDocument();
});

test.each([
    [
        'a folder that didn’t open',
        async () => {
            const done = await accepts();
            familyIndexed('holm', turn, false);
            return done;
        },
    ],
    [
        'a pass that failed',
        async () => {
            throw new Error('offline');
        },
    ],
    [
        'a family not accepted',
        async () => {
            familySynced('holm', { status: 'fork' } as never);
            return results('fork');
        },
    ],
])('%s: what the family has is unknown, so it isn’t called a new account', async (_why, pass) => {
    world.pass = pass;
    await show();
    // It doesn't wait for ever: once the pass is over, Recent says it is empty, and no more.
    expect(await screen.findByText('No recent files yet')).toBeInTheDocument();
    expect(screen.queryByText(EMPTY)).toBeNull();
});

test('someone in no family is welcomed at once', async () => {
    world.families = [];
    await show();
    expect(await screen.findByText(EMPTY)).toBeInTheDocument();
});

test('a family found since the last pass has one of its own, and isn’t waited for without one', async () => {
    world.families = [];
    const client = await show();
    expect(await screen.findByText(EMPTY)).toBeInTheDocument();
    // Made on another device; this tab hears of it as it is focused again.
    world.families = [FAMILY];
    await act(() => client.invalidateQueries({ queryKey: ['families', 'me', 'list'] }));
    await vi.waitFor(() => expect(world.passes).toBe(2));
    await vi.waitFor(() => expect(screen.queryByText(EMPTY)).toBeNull());
    act(() => familyIndexed('holm', turn, true));
    expect(await screen.findByText(EMPTY)).toBeInTheDocument();
    // Once for it, not at every look at the list.
    await act(() => client.invalidateQueries({ queryKey: ['families', 'me', 'list'] }));
    await settled();
    expect(world.passes).toBe(2);
});

/*
 * Recent drawn from the device's copy while a catalogue is still catching up with the server
 * (docs/fast-open-design.md): each row is for showing only until it is settled (its pull at the
 * head and taken in), on its own. The tree may still be opening; another catalogue's state never
 * holds up the rest.
 */
const recentRow = (id: string, workspaceId: string) => ({
    id,
    name: `${id}.md`,
    kind: 'file',
    parentId: 'deep',
    workspaceId,
    updatedAt: '2026-12-01T00:00:00.000Z',
    recentAt: '2026-12-01T00:00:00.000Z',
});
const press = async (key: string, options: KeyboardEventInit = {}) => {
    await act(async () => {
        document.body.dispatchEvent(
            new KeyboardEvent('keydown', { key, bubbles: true, ...options }),
        );
    });
};
/* A list's row says it itself; a tile's button does. */
const isPicked = (id: string) => {
    const row = rowOf(id);
    const says = row.matches('tr') ? row : row.querySelector('[data-row-name]')!;
    return (says.getAttribute('aria-selected') ?? says.getAttribute('aria-pressed')) === 'true';
};
const rowOf = (id: string) =>
    [...document.querySelectorAll(`[data-node-id="${id}"], [data-pending-row="${id}"]`)].at(-1)!;
/* Every row picked (each name clicked, the rest added with the platform's key), then every key. */
const tryEverything = async (ids: string[]) => {
    for (const [index, id] of ids.entries()) {
        const name = rowOf(id).querySelector<HTMLElement>('[data-row-name]')!;
        await act(async () => {
            name.dispatchEvent(
                new MouseEvent('click', {
                    bubbles: true,
                    metaKey: index > 0,
                    ctrlKey: index > 0,
                }),
            );
        });
    }
    for (const key of ['Delete', 'Backspace', 'F2', 'm']) await press(key);
};

describe.each([
    ['Home', HomeView],
    ['all recent files', RecentFilesView],
])('on %s', (_page, View) => {
    test('rows from the device’s copy act once the pull is in, not before, and not only once the tree is open', async () => {
        world.families = [];
        world.rows = [recentRow('notes', 'mine')];
        // The tree is still opening throughout: the catalogue is not ready.
        world.phase = 'opening';
        world.settled = false;
        await show(View);
        expect(rowOf('notes')).toHaveAttribute('inert');
        await tryEverything(['notes']);
        expect(world.acted).toEqual([]);

        // The pull is at the head and taken in; the rest of the tree still opens.
        world.settled = true;
        await show(View);
        expect(rowOf('notes')).not.toHaveAttribute('inert');
        await tryEverything(['notes']);
        expect(world.acted).toContain('trash notes');
    });

    test('a family folder whose catalogue failed holds up only its own rows', async () => {
        world.families = [];
        world.rows = [recentRow('mine', 'mine'), recentRow('theirs', 'family')];
        world.phase = 'ready';
        world.settled = true;
        await show(View);
        expect(rowOf('mine')).not.toHaveAttribute('inert');
        expect(rowOf('theirs')).toHaveAttribute('inert');
        await tryEverything(['mine', 'theirs']);
        // Both picked: only the settled row is in the selection, and so in the trash.
        expect(world.acted).toContain('trash mine');
        expect(world.acted.join(' ')).not.toContain('theirs');
    });

    test('a box drawn across the list picks only the settled rows', async () => {
        world.families = [];
        world.rows = [recentRow('mine', 'mine'), recentRow('theirs', 'family')];
        await show(View);
        const list = rowOf('mine').parentElement!;
        await act(async () => {
            list.dispatchEvent(
                new MouseEvent('pointerdown', {
                    bubbles: true,
                    button: 0,
                    clientX: -10,
                    clientY: -10,
                }),
            );
            window.dispatchEvent(new MouseEvent('pointermove', { clientX: 50, clientY: 50 }));
            window.dispatchEvent(new MouseEvent('pointerup', { clientX: 50, clientY: 50 }));
        });
        expect(isPicked('mine')).toBe(true);
        expect(isPicked('theirs')).toBe(false);
    });

    test('a row that settles while a box is being drawn is picked when the box reaches it', async () => {
        world.families = [];
        world.rows = [recentRow('notes', 'mine')];
        world.settled = false;
        const client = new QueryClient();
        const tree = () => (
            <QueryClientProvider client={client}>
                <View />
            </QueryClientProvider>
        );
        const { rerender } = render(tree());
        await vi.waitFor(() => expect(rowOf('notes')).toHaveAttribute('inert'));
        const list = rowOf('notes').parentElement!;
        await act(async () => {
            list.dispatchEvent(
                new MouseEvent('pointerdown', {
                    bubbles: true,
                    button: 0,
                    clientX: -10,
                    clientY: -10,
                }),
            );
        });
        // The pull is in while the pointer is still down.
        world.settled = true;
        rerender(tree());
        await vi.waitFor(() => expect(rowOf('notes')).not.toHaveAttribute('inert'));
        await act(async () => {
            window.dispatchEvent(new MouseEvent('pointermove', { clientX: 50, clientY: 50 }));
            window.dispatchEvent(new MouseEvent('pointerup', { clientX: 50, clientY: 50 }));
        });
        expect(isPicked('notes')).toBe(true);
    });

    test('the preview’s arrows step only through settled files', async () => {
        world.families = [];
        world.rows = [recentRow('mine', 'mine'), recentRow('theirs', 'family')];
        await show(View);
        expect(world.previewFiles).toEqual(['mine']);
    });

    /*
     * A folder being made, or a file on its way, is drawn at once and takes no action until the
     * server's own row replaces it (lib/drive/pending-rows.ts), whatever state the catalogue is in.
     */
    test('a pending row refuses every action, and the server’s row that replaces it takes them', async () => {
        const { addPendingFolders, dropPendingRows } = await import('@/lib/drive/pending-rows');
        world.families = [];
        const ids = addPendingFolders({ id: 'root', workspaceId: 'mine' }, ['Reports']);
        const client = await show(View);
        const pending = rowOf(ids[0]!);
        expect(pending).toHaveAttribute('inert');
        expect(pending).toHaveAttribute('aria-busy', 'true');
        await tryEverything([ids[0]!]);
        expect(world.acted).toEqual([]);

        // The server answered: its row goes into the listing, and the pending one goes with it.
        act(() => {
            client.setQueryData(['top'], {
                folder: { id: 'root' },
                ancestors: [],
                children: [{ ...recentRow('reports', 'mine'), kind: 'folder', parentId: 'root' }],
            });
            dropPendingRows(ids);
        });
        await vi.waitFor(() =>
            expect(document.querySelector(`[data-pending-row="${ids[0]}"]`)).toBeNull(),
        );
        expect(rowOf('reports')).not.toHaveAttribute('inert');
        await tryEverything(['reports']);
        expect(world.acted).toContain('trash reports');
    });

    test('a file on its way is drawn pending, and acts on nothing', async () => {
        world.families = [];
        world.uploads = [
            {
                id: 'u1',
                name: 'notes.txt',
                size: 12,
                parentId: 'root',
                status: 'uploading',
                startedAt: null,
                finishedAt: null,
                nodeId: null,
                move: null,
            },
        ];
        await show(View);
        const pending = rowOf('pending:upload:u1');
        expect(pending).toHaveAttribute('inert');
        await tryEverything(['pending:upload:u1']);
        expect(world.acted).toEqual([]);
    });
});

/*
 * Home asks for six rows and the viewer for fifty. A folder that comes into the longer list stands
 * in for its files, the one just opened among them.
 */
test('a tile opens its file even where the longer list folds that file into its folder', async () => {
    world.families = [];
    const at = (id: string, minutes: number, more: object = {}) => ({
        ...recentRow(id, 'mine'),
        updatedAt: new Date(Date.UTC(2026, 11, 1, 12, 60 - minutes)).toISOString(),
        ...more,
    });
    world.rows = [
        at('report', 0, { parentId: 'work' }),
        ...['a', 'b', 'c', 'd', 'e'].map((id, index) => at(id, index + 1)),
        at('work', 10, { kind: 'folder' }),
        at('older', 20),
    ];
    world.asked = 'report';
    await show();
    expect(world.previewing).toBe('report');
    // Its arrows go on past what Home shows.
    expect(world.previewFiles).toEqual(['report', 'a', 'b', 'c', 'd', 'e', 'older']);
});

test('nothing on Home acts on the picked tile while something of From others is open', async () => {
    world.families = [];
    world.rows = [recentRow('mine', 'mine')];
    await show();
    act(() => world.layer(true));
    await tryEverything(['mine']);
    expect(isPicked('mine')).toBe(true);
    expect(world.acted).toEqual([]);
    act(() => world.layer(false));
    await press('Delete');
    expect(world.acted).toEqual(['trash mine']);
});

/* A family folder's new file is in Recent and in From others: one item, trashed once. */
test('Home’s two lists are one selection: an item in both counts once, an unsettled one never', async () => {
    world.families = [];
    world.rows = [recentRow('mine', 'mine'), recentRow('unsettled', 'family')];
    world.others = [
        recentRow('mine', 'mine'),
        recentRow('unsettled', 'family'),
        recentRow('minutes', 'sam'),
    ];
    await show();
    await press('a', { ctrlKey: true, metaKey: false });
    await press('a', { metaKey: true });
    await press('Delete');
    expect(world.acted).toEqual(['trash mine,minutes']);
});

test('all recent files selects nothing of From others, which isn’t there', async () => {
    world.families = [];
    world.rows = [recentRow('mine', 'mine')];
    world.others = [recentRow('minutes', 'sam')];
    await show(RecentFilesView);
    await press('a', { ctrlKey: true, metaKey: false });
    await press('a', { metaKey: true });
    await press('Delete');
    expect(world.acted).toEqual(['trash mine']);
});

/* The rows between are Recent's, which nobody clicked: they would go to the Trash with the two. */
test('a range between two rows of From others takes those two, though the first is in Recent as well', async () => {
    world.families = [];
    world.rows = [recentRow('rules', 'mine'), recentRow('mine', 'mine'), recentRow('todo', 'mine')];
    world.others = [recentRow('rules', 'mine'), recentRow('minutes', 'sam')];
    await show();
    const other = (id: string) => document.querySelector(`[data-other="${id}"]`)!;
    fireEvent.click(other('rules'));
    fireEvent.click(other('minutes'), { shiftKey: true });
    await press('Delete');
    expect(world.acted).toEqual(['trash rules,minutes']);

    // The same by the keys: down from the lower row, not from Recent's.
    world.acted = [];
    fireEvent.click(other('rules'));
    await press('ArrowDown', { shiftKey: true });
    await press('Delete');
    expect(world.acted).toEqual(['trash rules,minutes']);
});
