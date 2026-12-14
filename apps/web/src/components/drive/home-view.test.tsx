import { QueryClient, QueryClientProvider, queryOptions, useQuery } from '@tanstack/react-query';
import { act, render, screen } from '@testing-library/react';
import { beforeEach, expect, test, vi } from 'vitest';

/*
 * Home for someone whose My files is empty. What they have may all be in the family's folders, which
 * open and are indexed after the family's check: until then, an empty account isn't said.
 */
const world = vi.hoisted(() => ({
    groups: true,
    families: [] as { id: string }[],
    rows: [] as object[],
    /* The app-wide pass: how often it ran, and what it does with the families it lists. */
    passes: 0,
    pass: async (): Promise<unknown> => ({}),
}));
vi.mock('@/lib/drive/drive-api', () => ({
    driveApi: { capabilities: async () => ({ groups: world.groups }) },
}));
vi.mock('@/lib/groups/api', () => ({
    groupsApi: { listGroups: async () => ({ groups: world.families }) },
}));
vi.mock('@/lib/drive/drive', () => ({
    clientFor: () => ({ ancestorsOf: () => [] }),
    driveClient: { ancestorsOf: () => [] },
    folderQueryOptions: () =>
        queryOptions({
            queryKey: ['top'],
            queryFn: async () => ({ folder: { id: 'root' }, ancestors: [], children: [] }),
        }),
    groupOfSpace: () => null,
    recentEverywhere: () => world.rows,
    useCatalogueState: () => ({ phase: 'ready' }),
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
    useListActions: () => ({ capsOf: () => ({}), dialogs: null }),
}));
vi.mock('@/components/drive/sharing/access', () => ({
    AccessCell: () => null,
    FamilyAccess: () => null,
    useAccessIndex: () => new Map(),
}));
vi.mock('@/components/drive/node-actions', () => ({
    NodeSelectionBar: () => null,
    useWideScreen: () => false,
}));
vi.mock('@/components/drive/sharing/unverified-mark', () => ({ UnverifiedMark: () => null }));
vi.mock('@/components/drive/add-menu', () => ({ AddMenu: () => null }));
vi.mock('@/components/drive/details-panel', () => ({ DetailsPanel: () => null }));
vi.mock('@/components/drive/viewers/preview', () => ({ Preview: () => null }));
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
    useSearch: () => ({}),
}));
window.matchMedia ??= () =>
    ({ matches: false, addEventListener() {}, removeEventListener() {} }) as never;

const { HomeView } = await import('./home-view');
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
const show = async () => {
    const client = new QueryClient();
    render(
        <QueryClientProvider client={client}>
            <Runtime />
            <HomeView />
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
    Object.assign(world, { groups: true, families: [FAMILY], rows: [], passes: 0, pass: accepts });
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
    expect(screen.getByText(EMPTY)).toBeInTheDocument();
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
    expect(screen.queryByText(EMPTY)).toBeNull();
    // Nor does it wait for ever.
    expect(screen.getByText('No recent files yet')).toBeInTheDocument();
});

test('someone in no family is welcomed at once', async () => {
    world.families = [];
    await show();
    expect(screen.getByText(EMPTY)).toBeInTheDocument();
});

test('a family found since the last pass has one of its own, and isn’t waited for without one', async () => {
    world.families = [];
    const client = await show();
    expect(screen.getByText(EMPTY)).toBeInTheDocument();
    // Made on another device; this tab hears of it as it is focused again.
    world.families = [FAMILY];
    await act(() => client.invalidateQueries({ queryKey: ['families', 'me', 'list'] }));
    await settled();
    expect(world.passes).toBe(2);
    expect(screen.queryByText(EMPTY)).toBeNull();
    act(() => familyIndexed('holm', turn, true));
    expect(screen.getByText(EMPTY)).toBeInTheDocument();
    // Once for it, not at every look at the list.
    await act(() => client.invalidateQueries({ queryKey: ['families', 'me', 'list'] }));
    await settled();
    expect(world.passes).toBe(2);
});
