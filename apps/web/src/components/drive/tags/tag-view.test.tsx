import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, expect, test, vi } from 'vitest';
import { createSpaceRegistry } from '@/lib/drive/space-registry';

/*
 * A family tag's page, in a family with two folders, over the query layer the app has. The folders'
 * clients are stand-ins that record what was opened, and hand out a tag list or fail to.
 */
const world = vi.hoisted(() => ({
    opened: [] as string[],
    caughtUp: [] as string[],
    tags: [] as object[],
    fails: false,
    /* Whether the folder's catalogue still holds rows not settled yet (DriveClient.settling). */
    settling: false,
    /* How its build went, and what asked for another. */
    state: { phase: 'ready', error: null } as { phase: string; error: string | null },
    built: [] as string[],
}));
let spaces: ReturnType<typeof createSpaceRegistry<never>>;
const client = (workspaceId: string) => ({
    catalogueState: world.state,
    buildCatalogue: async (at: string) => void world.built.push(at),
    byTags: () => [],
    settling: () => world.settling,
    catchUp: async () => void world.caughtUp.push(workspaceId),
});
vi.mock('@/lib/drive/drive', () => ({
    // As the app's own: a folder let go of has no client.
    clientFor: (at: string) => {
        if (!spaces.stands(at)) throw new Error('This family folder isn’t open here any more.');
        return client(at);
    },
    folderStands: (at: string) => spaces.stands(at),
    onSpacesChanged: (heard: () => void) => spaces.subscribe(heard),
    driveClient: {},
    driveError: (error: Error) => error.message,
    driveKeys: { all: ['drive'] },
    useCatalogueState: () => world.state,
}));
vi.mock('@/lib/drive/tags', () => {
    const tagKeys = { registry: (workspaceId: string) => ['drive', 'tags', workspaceId] };
    return {
        tagKeys,
        placeTagsQueryOptions: (workspaceId: string) => ({
            queryKey: tagKeys.registry(workspaceId),
            queryFn: async () => {
                if (world.fails) throw new Error('Couldn’t reach HushOS.');
                return { tags: world.tags, nodes: {} };
            },
            retry: false,
        }),
    };
});
vi.mock('@/lib/families/families', () => ({
    activeFamily: (families: object[]) => families?.[0],
    capabilitiesQueryOptions: {
        queryKey: ['capabilities'],
        queryFn: async () => ({ groups: true }),
    },
    familiesQueryOptions: () => ({
        queryKey: ['families'],
        queryFn: async () => [{ id: 'holm', name: 'Holm' }],
    }),
    useFamilySync: () => sync,
}));
const area = (workspaceId: string) => ({
    workspaceId,
    name: workspaceId,
    opened: {},
    view: { root: {} },
    write: 'writable',
});
const sync = {
    isPending: false,
    error: null,
    data: { result: { status: 'accepted', areas: [area('house'), area('photos')] } },
};
vi.mock('@/lib/families/spaces', () => ({
    areaClient: () => {},
    pruneAreas: () => {},
    openArea: async (_user: string, _group: string, state: { workspaceId: string }) => {
        world.opened.push(state.workspaceId);
        return { client: client(state.workspaceId) };
    },
}));
vi.mock('@/lib/groups/copy', () => ({ errorCopy: String }));
vi.mock('@/lib/drive/open-node', () => ({ useOpenNode: () => ({ folderLink: () => ({}) }) }));
vi.mock('@/lib/platform/sounds', () => ({ cue: () => {} }));
vi.mock('@/components/drive/drive-shell', () => ({ useDrive: () => ({ userId: 'me' }) }));
vi.mock('@/components/drive/file-mark', () => ({ FileMark: () => null }));
vi.mock('@/components/drive/sharing/unverified-mark', () => ({ UnverifiedMark: () => null }));
vi.mock('@/components/drive/tags/tag-dialog', () => ({ TagDialog: () => null }));
vi.mock('@/components/drive/tags/tag-stamp', () => ({
    TagStamp: () => null,
    TagStamps: () => null,
}));
vi.mock('@/components/drive/tags/tag-colour', () => ({
    Swatch: () => null,
    TagColourPicker: () => null,
}));
vi.mock('@tanstack/react-router', () => ({ Link: () => null, useNavigate: () => () => {} }));
window.matchMedia ??= () =>
    ({ matches: false, addEventListener() {}, removeEventListener() {} }) as never;

const { TagView } = await import('./tag-view');
const show = () =>
    render(
        <QueryClientProvider client={new QueryClient()}>
            <TagView tagId="trip" workspaceId="photos" />
        </QueryClientProvider>,
    );
beforeEach(() => {
    spaces = createSpaceRegistry<never>(() => null as never);
    Object.assign(world, {
        opened: [],
        caughtUp: [],
        tags: [{ id: 'trip', name: 'Trip', colour: '#123456' }],
        fails: false,
        settling: false,
        state: { phase: 'ready', error: null },
        built: [],
    });
});

test('opens and follows the tag’s own folder, and no other of the family’s', async () => {
    show();
    await screen.findByRole('heading', { name: 'Trip' });
    await vi.waitFor(() => expect(world.caughtUp).toEqual(['photos']));
    expect(world.opened).toEqual(['photos']);
});

test('a tag list that can’t be read is said, with a retry, never as a deleted tag', async () => {
    world.fails = true;
    show();
    const retry = await screen.findByRole('button', { name: 'Try again' });
    expect(screen.getByText('Couldn’t reach HushOS.')).toBeInTheDocument();
    expect(screen.queryByText('No such tag')).toBeNull();
    world.fails = false;
    await userEvent.setup().click(retry);
    await screen.findByRole('heading', { name: 'Trip' });
    // A list that was read and doesn't have it: gone.
    world.tags = [];
    document.body.replaceChildren();
    show();
    await screen.findByText('No such tag');
});

test('a tag whose items’ checks are still out says not yet, never that nothing has it', async () => {
    // Built, but rows wait for their checks (or for the drive to be confirmed to run them again).
    world.settling = true;
    show();
    await screen.findByRole('heading', { name: 'Trip' });
    // Read out when it changes, as the answer comes in.
    expect(await screen.findByRole('status')).toHaveTextContent('Nothing yet');
    expect(screen.queryByText('Nothing has this tag')).toBeNull();
    await userEvent.setup().click(screen.getByRole('button', { name: 'Remove tag' }));
    expect(await screen.findByRole('alertdialog')).toHaveTextContent(
        'comes off every item that has it (0 found so far)',
    );
});

test('a tag whose folder couldn’t be loaded says so, with a retry, never that nothing has it', async () => {
    world.settling = true;
    world.state = { phase: 'failed', error: 'Couldn’t reach HushOS.' };
    show();
    await screen.findByRole('heading', { name: 'Your files couldn’t be loaded' });
    expect(screen.getByText('Couldn’t reach HushOS.')).toBeInTheDocument();
    expect(screen.queryByText(/Nothing|0 items/)).toBeNull();
    await userEvent.setup().click(screen.getByRole('button', { name: 'Try again' }));
    expect(world.built).toEqual(['photos']);
});

/* The app hears that a folder went before this page's own list of folders says so. */
test('a folder let go of here takes its tag’s page along at once', async () => {
    spaces.register('photos', {
        groupId: 'holm',
        client: { close() {}, knows: () => false } as never,
        refuseWrite: () => null,
    });
    show();
    await screen.findByRole('heading', { name: 'Trip' });
    act(() => spaces.forget('photos'));
    expect(
        screen.getByRole('heading', { name: 'This family folder isn’t open here' }),
    ).toBeInTheDocument();
    expect(screen.queryByText('Trip')).toBeNull();
});
