import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
    createMemoryHistory,
    createRootRoute,
    createRoute,
    createRouter,
    Outlet,
    RouterProvider,
} from '@tanstack/react-router';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { beforeEach, expect, test, vi } from 'vitest';

/*
 * What Photos shows and what it hands the viewer, with the server's answers coming one by one: a family's
 * page never shows one's own photos, a folder that closes takes an open editor with it, and nobody is told
 * what isn't known.
 */

type Space = 'own' | 'house';
const node = (id: string, workspaceId: Space) => ({ id, workspaceId, name: `${id}.jpg` });
type Node = ReturnType<typeof node>;
const world = vi.hoisted(() => ({
    /* What each space holds; one that isn't here is closed. */
    spaces: {} as Partial<Record<'own' | 'house', { id: string }[]>>,
    asked: [] as (string | null)[],
    share: true,
    preview: {} as Record<string, unknown>,
}));
function photosOf(groupId: string | null) {
    const mine = groupId === null ? ['own'] : groupId === 'lee' ? ['house'] : [];
    const those = mine.flatMap((space) => (world.spaces[space as Space] ?? []) as Node[]);
    return {
        count: those.length,
        read: 'whole',
        at: (photo: number) => those[photo],
        settled: (photo: number) => those[photo] ?? null,
        indexOf: (id: string) => those.findIndex((photo) => photo.id === id),
        holds: (space: Space) => mine.includes(space) && world.spaces[space] !== undefined,
    };
}
vi.mock('@/lib/photos/photos', () => ({
    usePhotos: (_user: string, _space: string, groupId: string | null) => {
        world.asked.push(groupId);
        return { photos: photosOf(groupId), backupFolders: 'read', retry: () => {} };
    },
}));
vi.mock('@/components/photos/photo-grid', () => ({
    PhotoGrid: ({ photos }: { photos: ReturnType<typeof photosOf> }) => (
        <ul>
            {Array.from({ length: photos.count }, (_, photo) => (
                <li key={photo}>{photos.at(photo)!.name}</li>
            ))}
        </ul>
    ),
    PhotoSkeleton: () => <output aria-label="Loading" />,
}));
vi.mock('@/components/drive/viewers/preview', () => ({
    Preview: (props: Record<string, unknown>) => {
        world.preview = props;
        const current = props.current as Node | null;
        return (
            <div data-testid="who">
                {current && (props.access as (of: Node) => ReactNode)(current)}
            </div>
        );
    },
}));
vi.mock('@/components/drive/list-actions', () => ({
    useListActions: () => ({
        dialogs: null,
        capsOf: () => ({ share: world.share, edit: true }),
        share: () => {},
        openInfo: () => {},
        download: () => {},
    }),
}));
vi.mock('@/components/drive/drive-shell', () => ({
    useDrive: () => ({ rootId: 'root', userId: 'me', workspaceId: 'own' }),
}));
vi.mock('@/components/drive/file-list', () => ({
    EmptyState: ({ title, children }: { title: string; children?: ReactNode }) => (
        <section aria-label={title}>{children}</section>
    ),
}));
vi.mock('@/components/drive/upload-controls', () => ({ UploadInputs: () => null }));
vi.mock('@/lib/drive/drive', () => ({
    driveClient: { ancestorsOf: () => [] },
    driveKeys: { all: ['drive'] },
    clientFor: () => {},
    familySpaceOf: () => null,
    folderQueryOptions: () => ({ queryKey: ['top'], enabled: false }),
    groupOfSpace: (space: Space) => (space === 'own' ? null : 'lee'),
    mySharingQueryOptions: { queryKey: ['sharing'], enabled: false },
    useCataloguesVersion: () => 0,
}));
vi.mock('@/lib/families/family-index', () => ({ useFamilyIndex: () => 'whole' }));
const server = vi.hoisted(() => ({
    capabilities: async (): Promise<object> => ({ photos: true, groups: true }),
    families: async (): Promise<object[]> => [],
}));
vi.mock('@/lib/families/families-shell', () => {
    const capabilitiesQueryOptions = {
        queryKey: ['capabilities'],
        queryFn: () => server.capabilities(),
        retry: false,
    };
    return {
        capabilitiesQueryOptions,
        familiesQueryOptions: () => ({
            queryKey: ['families'],
            queryFn: () => server.families(),
            retry: false,
        }),
        useGroupsEnabled: () => true,
        activeFamily: (families: object[]) => families[0],
    };
});

const { PhotosView } = await import('./photos-view');
const LEE = { id: 'lee', name: 'The Lees' };

async function open(search: string) {
    const client = new QueryClient();
    const root = createRootRoute({ component: Outlet });
    const auth = createRoute({ getParentRoute: () => root, id: '_authenticated' });
    const app = createRoute({ getParentRoute: () => auth, path: 'app' });
    const drive = createRoute({ getParentRoute: () => app, id: '_drive' });
    const photos = createRoute({
        getParentRoute: () => drive,
        path: 'photos',
        component: PhotosView,
    });
    const router = createRouter({
        routeTree: root.addChildren([
            auth.addChildren([app.addChildren([drive.addChildren([photos])])]),
        ]),
        history: createMemoryHistory({ initialEntries: [`/app/photos${search}`] }),
    });
    const view = (
        <QueryClientProvider client={client}>
            <RouterProvider router={router as never} />
        </QueryClientProvider>
    );
    render(view);
    return { client, router };
}
const names = () => screen.queryAllByRole('listitem').map((item) => item.textContent);

beforeEach(() => {
    world.spaces = { own: [node('mine', 'own')], house: [node('theirs', 'house')] };
    world.asked = [];
    world.share = true;
    server.capabilities = async () => ({ photos: true, groups: true });
    server.families = async () => [LEE];
});

test('a family’s page is grey until the family is known, and then shows the family’s, never one’s own', async () => {
    let answer!: (families: object[]) => void;
    server.families = () => new Promise((resolve) => (answer = resolve));
    await open('?of=family');
    await screen.findByRole('button', { name: 'Whose photos: Your family' });
    expect(screen.getByLabelText('Loading')).toBeInTheDocument();
    expect(names()).toEqual([]);
    await act(async () => answer([LEE]));
    expect(await screen.findByText('theirs.jpg')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Whose photos: The Lees' })).toBeInTheDocument();
    expect(world.asked).not.toContain(null);
});

test('somebody no longer in the family is told so, and sees their own photos only when they ask', async () => {
    const { client } = await open('?of=family');
    expect(await screen.findByText('theirs.jpg')).toBeInTheDocument();
    act(() => void client.setQueryData(['families'], []));
    await screen.findByRole('region', { name: 'You’re not in a family' });
    expect(names()).toEqual([]);
    expect(world.asked).not.toContain(null);
    await userEvent.click(screen.getByRole('button', { name: 'Your photos' }));
    expect(await screen.findByText('mine.jpg')).toBeInTheDocument();
});

test('a family that couldn’t be asked about, and a server that couldn’t, are tried again', async () => {
    server.capabilities = async () => Promise.reject(new Error('Offline.'));
    await open('?of=family');
    const failed = () => screen.findByRole('region', { name: 'Photos couldn’t be loaded' });
    await failed();
    server.capabilities = async () => ({ photos: true, groups: true });
    server.families = async () => Promise.reject(new Error('Offline.'));
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await screen.findByRole('button', { name: 'Whose photos: Your family' });
    await failed();
    server.families = async () => [LEE];
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('theirs.jpg')).toBeInTheDocument();
    expect(world.asked).not.toContain(null);
});

test('the folder of the photo that is open closes: the viewer is told to let go of it, and the address does', async () => {
    const { router, client } = await open('?of=family&preview=theirs');
    await screen.findByText('theirs.jpg');
    expect(world.preview).toMatchObject({ current: { id: 'theirs' }, onEnded: undefined });
    // Only this photo goes: an editor over it stays, as anywhere else.
    world.spaces.house = [];
    act(() => void client.setQueryData(['families'], [{ ...LEE, drawn: 1 }]));
    await waitFor(() => expect(world.preview.current).toBeNull());
    expect(world.preview.onEnded).toBeUndefined();
    // The folder closes.
    delete world.spaces.house;
    act(() => void client.setQueryData(['families'], [{ ...LEE, drawn: 2 }]));
    await waitFor(() => expect(world.preview.onEnded).toBeTypeOf('function'));
    const { onEnded } = world.preview as { onEnded?: () => void };
    await act(async () => onEnded!());
    expect(router.state.location.search).toEqual({ of: 'family' });
    expect(world.preview).toMatchObject({ current: null, onEnded: undefined });
});

test('“Only you” is said once it is known, and Share is there where it does something', async () => {
    const { client } = await open('?preview=mine');
    await screen.findByText('mine.jpg');
    expect(screen.getByTestId('who')).toBeEmptyDOMElement();
    expect(world.preview.onShare).toBeTypeOf('function');
    world.share = false;
    act(() => void client.setQueryData(['sharing'], { shares: [], links: [] }));
    await waitFor(() => expect(screen.getByTestId('who')).toHaveTextContent('Only you'));
    expect(world.preview.onShare).toBeUndefined();
});
