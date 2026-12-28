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
import { useEffect, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, test, vi } from 'vitest';

/*
 * What Photos shows and what it hands the viewer, with the server's answers coming one by one: a family's
 * page never shows one's own photos, a folder that closes takes an open editor with it, and nobody is told
 * what isn't known.
 */

type Space = 'own' | 'house';
const node = (id: string, workspaceId: Space, settled = true) => ({
    id,
    workspaceId,
    name: `${id}.jpg`,
    settled,
});
type Node = ReturnType<typeof node>;
const world = vi.hoisted(() => ({
    asked: [] as (string | null)[],
    /* What each space holds; one that isn't here is closed. */
    spaces: {} as Partial<Record<'own' | 'house', { id: string }[]>>,
    /* How reading each source went, and which were tried again. */
    drive: 'whole',
    backup: 'read',
    familyIndex: 'whole',
    again: [] as string[],
    share: true,
    preview: {} as Record<string, unknown>,
    albums: [] as { count: number }[],
    writable: true,
    /* What the server lists in an album; null while it can't be reached. */
    listing: [] as
        | { id: string; name: string; openError: string | null; currentVersion: object }[]
        | null,
    hold: null as Promise<void> | null,
    here: true,
    trash: vi.fn(),
}));
function photosOf(groupId: string | null) {
    const mine = groupId === null ? ['own'] : groupId === 'lee' ? ['house'] : [];
    const those = mine.flatMap((space) => (world.spaces[space as Space] ?? []) as Node[]);
    return {
        clients: [],
        folderOf: () => null,
        count: those.length,
        read: [{ family: false, read: world.drive }],
        idAt: (photo: number) => those[photo]!.id,
        at: (photo: number) => ({ ...those[photo]!, versionId: `version-${those[photo]!.id}` }),
        // The first one's video, which nothing shows.
        whole: (nodes: Node[]) =>
            nodes.flatMap(({ id }) =>
                [id, `${id}-video`].map((id) => ({ id, currentVersion: { id: `version-${id}` } })),
            ),
        settled: (photo: number) => (those[photo]?.settled ? those[photo] : null),
        indexOf: (id: string) => those.findIndex((photo) => photo.id === id),
        holds: (space: Space) => mine.includes(space) && world.spaces[space] !== undefined,
    };
}
vi.mock('@/lib/photos/photos', () => ({
    usePhotos: (_user: string, _space: string, groupId: string | null) => {
        world.asked.push(groupId);
        return {
            photos: photosOf(groupId),
            photosFor: photosOf,
            backup: world.backup,
            retry: (what: string) => void world.again.push(what),
        };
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
vi.mock('@/components/photos/add-to-album-dialog', () => ({ AddToAlbumDialog: () => null }));
vi.mock('@/lib/photos/albums', async (original) => ({
    ...(await original<object>()),
    albumsOf: () => world.albums,
}));
vi.mock('@/lib/account/device-session', async (original) => ({
    ...(await original<object>()),
    sessionNow: () => () => world.here,
}));
vi.mock('@/lib/photos/album-homes', () => ({ albumHomes: () => [] }));
vi.mock('@/components/drive/viewers/preview', () => ({
    Preview: (props: Record<string, unknown>) => {
        world.preview = props;
        const current = props.current as Node | null;
        const onOpen = props.onOpen as (open: boolean) => void;
        useEffect(() => onOpen(current !== null), [onOpen, current]);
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
        download: () => {},
        trash: world.trash,
        barFor: () => ({}),
    }),
}));
vi.mock('@/components/drive/node-actions', () => ({ NodeSelectionBar: () => null }));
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
    folderStands: () => true,
    onSpacesChanged: () => () => {},
    familyAccessOf: () => ({ writable: world.writable }),
    mayShareNow: async () => false,
    folderQueryOptions: (id: string) => ({
        queryKey: ['folder', id],
        queryFn: async () => {
            await world.hold;
            if (!world.listing) throw new Error('Offline.');
            return { folder: { id }, children: [...world.listing] };
        },
        retry: false,
        enabled: false,
    }),
    // As the registry has it: a folder that closed is in no family.
    groupOfSpace: (space: Space) => (space === 'house' && world.spaces.house ? 'lee' : null),
    mySharingQueryOptions: { queryKey: ['sharing'], enabled: false },
    useCataloguesVersion: () => 0,
}));
vi.mock('@/lib/families/family-index', () => ({ useFamilyIndex: () => world.familyIndex }));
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
    Object.assign(world, { drive: 'whole', backup: 'read', familyIndex: 'whole' });
    world.again = [];
    Object.assign(world, { albums: [], writable: true, listing: [], hold: null, here: true });
    world.trash.mockClear();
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

/* Fails if the viewer counts the photos it can open instead of saying which of all each one is. */
test('the viewer is told the place of each photo it has, also past one that can’t be opened yet', async () => {
    world.spaces.own = [node('first', 'own'), node('coming', 'own', false), node('third', 'own')];
    await open('?preview=first');
    await screen.findByText('first.jpg');
    expect(world.preview).toMatchObject({
        files: [{ id: 'first' }, { id: 'third' }],
        place: { at: 0, of: 3, all: [0, 2] },
    });
});

/* What was read of the album stays on the device: it says nothing of whether more may go in. */
test.each([
    ['in its header', 'house'],
    ['in the middle of an empty one', 'nowhere'],
])('photos are offered to an album (%s) only while it may be changed', async (_, space) => {
    const lake = { id: 'lake', name: 'Lake', workspaceId: 'house' };
    if (space === 'nowhere') world.spaces.house = [];
    world.albums = [{ folder: lake, settled: true, count: 1, cover: null } as never];
    const { client } = await open('?of=family&album=lake');
    expect(await screen.findByRole('button', { name: 'Add photos' })).toBeInTheDocument();
    world.writable = false;
    act(() => void client.setQueryData(['families'], [{ ...LEE, drawn: 1 }]));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Add photos' })).toBeNull());
    expect(screen.getByRole('heading', { name: 'Lake' })).toBeInTheDocument();
});

/* Anything may be put in an album from Files, and Photos shows none of it. */
describe('Delete album', () => {
    const item = (id: string, openError: string | null = null, version = `version-${id}`) => {
        return { id, name: `${id}.pdf`, openError, currentVersion: { id: version } };
    };
    const photos = [item('theirs'), item('theirs-video')];
    async function press() {
        const lake = { id: 'lake', name: 'Lake', workspaceId: 'house' };
        world.albums = [{ folder: lake, settled: true, count: 1, cover: null } as never];
        const { router } = await open('?of=family&album=lake');
        const user = userEvent.setup();
        await user.click(await screen.findByRole('button', { name: 'More for Lake' }));
        await user.click(await screen.findByRole('menuitem', { name: 'Delete album' }));
        return { user, router };
    }
    const deleted = expect.arrayContaining([expect.objectContaining({ id: 'lake' })]);

    test('with nothing but its photos, one goes at once', async () => {
        world.listing = photos;
        const { router } = await press();
        await waitFor(() => expect(world.trash).toHaveBeenCalledWith(deleted));
        expect(screen.queryByRole('alertdialog')).toBeNull();
        expect(router.state.location.search).toEqual({ of: 'family', show: 'albums' });
    });

    test('somebody who went on meanwhile stays where they are', async () => {
        let read!: () => void;
        Object.assign(world, { listing: photos, hold: new Promise<void>((done) => (read = done)) });
        const { router } = await press();
        await act(() => router.navigate({ to: '/app/photos', search: { of: 'family' } } as never));
        await act(async () => read());
        await waitFor(() => expect(world.trash).toHaveBeenCalledWith(deleted));
        expect(router.state.location.search).toEqual({ of: 'family' });
    });

    /* A lock or a sign-out while the album is read. */
    test.each([null, photos])(
        'nothing goes, and nothing is asked, in another session',
        async (found) => {
            let read!: () => void;
            Object.assign(world, {
                listing: found,
                hold: new Promise<void>((done) => (read = done)),
            });
            await press();
            world.here = false;
            await act(async () => read());
            await act(() => new Promise((done) => setTimeout(done)));
            expect(world.trash).not.toHaveBeenCalled();
            expect(screen.queryByRole('alertdialog')).toBeNull();
        },
    );

    /* Somebody replaced it, or its video, with a file Photos has yet to show, or never will. */
    test.each([
        ['the photo', [item('theirs', null, 'another'), photos[1]!], '“theirs.pdf” in it goes'],
        ['its video', [photos[0]!, item('theirs-video', null, 'another')], '“theirs-video.pdf”'],
        ['a photo that no longer opens', [item('theirs', 'damaged'), photos[1]!], 'Everything'],
    ])('%s with other contents than are shown is asked about', async (_, listing, words) => {
        world.listing = listing;
        await press();
        const question = await screen.findByRole('alertdialog', { name: 'Delete “Lake”?' });
        expect(question).toHaveTextContent(words);
        expect(world.trash).not.toHaveBeenCalled();
    });

    test.each([
        ['one other', [item('Tickets')], '“Tickets.pdf” in it goes to the Trash too.'],
        [
            'several',
            [item('Tickets'), item('Plans'), item('Hotel')],
            '“Tickets.pdf” and 2 other items in it go to the Trash too.',
        ],
        [
            'one that doesn’t open',
            [item('Tickets', 'damaged')],
            'Everything in it goes to the Trash, also what Photos doesn’t show.',
        ],
        [
            'nobody knows what',
            null,
            'Everything in it goes to the Trash, also what Photos doesn’t show.',
        ],
    ])('with %s in it, that is said first', async (_, others, words) => {
        world.listing = others && [...photos, ...others];
        const { user } = await press();
        const question = await screen.findByRole('alertdialog', { name: 'Delete “Lake”?' });
        expect(question).toHaveTextContent(words);
        expect(world.trash).not.toHaveBeenCalled();
        await user.click(screen.getByRole('button', { name: 'Delete album' }));
        expect(world.trash).toHaveBeenCalledWith(deleted);
    });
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

test('a family’s photo is never said to be only this person’s, also once its folder is gone', async () => {
    const { client } = await open('?of=family&preview=theirs');
    await screen.findByText('theirs.jpg');
    act(() => void client.setQueryData(['sharing'], { shares: [], links: [] }));
    // Outside the page: drawn into it, each look would set off the next.
    const access = (of: Node) =>
        renderToStaticMarkup((world.preview.access as (of: Node) => ReactNode)(of)).replace(
            /<[^>]+>/g,
            '',
        );
    // Who has one's own is known.
    await waitFor(() => expect(access(node('mine', 'own'))).toBe('Only you'));
    expect(access(node('theirs', 'house'))).toBe('Your family');
    // An editor with changes stays open over it.
    delete world.spaces.house;
    act(() => void client.setQueryData(['families'], [{ ...LEE, drawn: 1 }]));
    expect(access(node('theirs', 'house'))).toBe('');
});

test('what couldn’t be read is said beside the photos there are, and only that is tried again', async () => {
    Object.assign(world, { drive: 'failed', backup: 'failed' });
    await open('');
    expect(await screen.findByText('mine.jpg')).toBeInTheDocument();
    expect(screen.getByText('Not all loaded')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(world.again).toEqual(['spaces', 'backup']);
});

test('your own page without photos asks for the family again, when that is what failed', async () => {
    world.spaces = { own: [] };
    server.families = async () => Promise.reject(new Error('Offline.'));
    await open('');
    await screen.findByRole('region', { name: 'Photos couldn’t be loaded' });
    server.families = async () => [LEE];
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await screen.findByRole('region', { name: 'No photos yet' });
    expect(world.again).toEqual([]);
});

test('the keys are the page’s where the address names a photo that isn’t here, and the viewer’s while one is open', async () => {
    const user = userEvent.setup();
    const { router } = await open('?preview=gone');
    await screen.findByText('mine.jpg');
    await user.keyboard('{Control>}a{/Control}');
    expect(await screen.findByText('1 selected')).toBeInTheDocument();
    await act(() => router.navigate({ to: '/app/photos', search: { preview: 'mine' } } as never));
    await user.keyboard('{Escape}');
    expect(screen.getByText('1 selected')).toBeInTheDocument();
    await act(() => router.navigate({ to: '/app/photos', search: {} } as never));
    await user.keyboard('{Escape}');
    expect(screen.queryByText('1 selected')).toBeNull();
});
