import type { DriveNode } from '@hushos/drive/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ComponentProps } from 'react';
import { beforeEach, expect, test, vi } from 'vitest';
import type { Adding } from '@/lib/photos/add-to-album';

/*
 * What is said before photos go into an album, and what then goes: the plan the person said yes to, worked
 * out against the album as it is, and never nothing without a word.
 */

const node = (id: string, kind = 'file') =>
    ({ id, workspaceId: 'house', kind, name: id }) as unknown as DriveNode;
const planOf = (...ids: string[]): Adding => ({
    nodes: ids.map((id) => node(id)),
    photos: ids.map((id) => [id]),
    count: ids.length,
    bytes: ids.length * 1000,
    there: 0,
    twice: 0,
    large: 0,
    closed: 0,
    versions: new Map(ids.map((id) => [id, undefined])),
    changed: false,
});
const world = vi.hoisted(() => ({
    seers: [] as { who: string; kind: string }[],
    /* Which album each plan was worked out against: null for none. */
    against: [] as (string | null)[],
    plan: null as unknown,
    /* What the server's answers wait for. */
    hold: null as Promise<void> | null,
    added: [] as string[][],
    /* How the adding fails, having put in what the next plan leaves out. */
    fails: null as { error: Error; left: unknown } | null,
    said: [] as {
        title: string;
        description?: string;
        actionProps?: { onClick: () => void };
    }[],
    /* What happens once the first is in. */
    between: null as (() => void) | null,
    /* Whether the session it began in is still the one here. */
    here: true,
    went: 0,
    sent: 0,
}));
vi.mock('@/lib/account/device-session', async (original) => ({
    ...(await original<object>()),
    sessionNow: () => () => world.here,
}));
vi.mock('@/lib/photos/add-to-album', async (original) => ({
    ...(await original<object>()),
    // Asked each time: how often is `lately`'s own to say.
    lately: (ask: () => Promise<void>) => ask,
    makeAlbum: async (_client: unknown, _folder: unknown, name: string) => ({
        ...node('made', 'folder'),
        name,
    }),
    whatToAdd: async (
        _client: unknown,
        _nodes: unknown,
        _whole: unknown,
        { album }: { album: DriveNode | null },
    ) => {
        world.against.push(album?.id ?? null);
        await world.hold;
        return world.plan;
    },
    addToAlbum: async (
        _client: unknown,
        nodes: DriveNode[],
        _album: unknown,
        _gone: unknown,
        stands: () => Promise<void>,
    ) => {
        world.added.push(nodes.map(({ id }) => id));
        world.between?.();
        world.between = null;
        await stands();
        if (!world.fails) return false;
        const { error, left } = world.fails;
        Object.assign(world, { fails: null, plan: left, against: [] });
        throw error;
    },
}));
vi.mock('@/lib/drive/backup-here', () => ({
    seersOf: async () => {
        await world.hold;
        return world.seers;
    },
    seen: (seers: { who: string }[]) => `Seen by ${seers.map(({ who }) => who).join()}`,
}));
vi.mock('@/lib/drive/drive', () => ({
    driveError: (error: Error) => error.message,
    folderQueryOptions: (id: string) => ({
        queryKey: ['folder', id],
        queryFn: async () => ({ folder: node('root', 'folder'), children: [] }),
    }),
    formatBytes: (bytes: number) => `${bytes} B`,
    folderStands: () => true,
    onSpacesChanged: () => () => {},
}));
vi.mock('@/lib/drive/transfers/uploads', () => ({
    enqueueDropped: async (...[, , , , still]: [0, 0, 0, 0, () => Promise<void>]) => {
        world.between?.();
        await still();
        world.sent++;
    },
}));
vi.mock('@/lib/drive/transfers/dropped-files', () => ({
    filesFromInput: (files: File[]) => files,
}));
vi.mock('@/lib/drive/transfers/transfers', () => ({ transfers: { subscribe: () => {} } }));
vi.mock('@/components/drive/drive-shell', () => ({ useDrive: () => ({ userId: 'me' }) }));
vi.mock('@/components/drive/sharing/add-someone', () => ({ firstName: (name: string) => name }));
vi.mock('@/components/photos/albums', () => ({
    PhotoSquare: () => null,
    coverOn: () => null,
    useCovers: () => ({ current: null }),
}));
vi.mock('@/components/ui/toast', () => ({
    toast: { add: (said: (typeof world.said)[number]) => void world.said.push(said) },
}));
vi.mock('@/lib/platform/sounds', () => ({ cue: () => {} }));
vi.mock('@tanstack/react-router', () => ({ useNavigate: () => () => (world.went += 1) }));

const { AddToAlbumDialog } = await import('./add-to-album-dialog');
type ToAdd = NonNullable<ComponentProps<typeof AddToAlbumDialog>['picked']>;
const FAMILY = { who: 'family:lee', kind: 'family' };
beforeEach(() => {
    Object.assign(world, {
        seers: [FAMILY],
        against: [],
        plan: planOf('one', 'two'),
        hold: null,
        added: [],
        fails: null,
        said: [],
        between: null,
        here: true,
        went: 0,
        sent: 0,
    });
});

function show(picked: ToAdd = { nodes: [node('one'), node('two')] }) {
    const client = new QueryClient();
    const dialog = (open: boolean) => (
        <QueryClientProvider client={client}>
            <AddToAlbumDialog
                open={open}
                picked={picked}
                whole={(nodes) => [...nodes]}
                family={{ id: 'lee', name: 'The Lees' }}
                homes={[{ workspaceId: 'house', rootId: 'root', name: 'Family' }]}
                photos={{} as never}
                albums={[{ folder: node('lake', 'folder'), settled: true, count: 3, cover: null }]}
                onOpenChange={() => {}}
            />
        </QueryClientProvider>
    );
    const { rerender } = render(dialog(true));
    return { user: userEvent.setup(), close: () => rerender(dialog(false)) };
}
const add = (count: string) => screen.findByRole('button', { name: `Add ${count}` });
const pressAdd = async (user: ReturnType<typeof userEvent.setup>, count: string) => {
    const button = await add(count);
    await waitFor(() => expect(button).toBeEnabled());
    await user.click(button);
};

/* Somebody else may have put one of the rest in: a copy that is charged for, of a photo that is there. */
test('once a new album is made, a second try is worked out against what is in it', async () => {
    const { user } = show();
    await user.click(screen.getByRole('button', { name: 'New album' }));
    await user.type(await screen.findByLabelText('Name'), 'Lisbon');
    await add('2 photos');
    expect(world.against[0]).toBeNull();
    world.fails = { error: new Error('Offline.'), left: planOf('two') };
    await pressAdd(user, '2 photos');
    expect(await screen.findByText('Offline.')).toBeInTheDocument();
    // What is said now is of the album itself, and so is the second look.
    await waitFor(() => expect(world.against).toContain('made'));
    await add('1 photo');
    world.against = [];
    await pressAdd(user, '1 photo');
    await waitFor(() => expect(world.added).toEqual([['one', 'two'], ['two']]));
    expect(world.against).toEqual(['made']);
});

test('what goes in is what was said, or it is said again first', async () => {
    const { user } = show();
    await user.click(await screen.findByRole('button', { name: /lake/ }));
    await add('2 photos');
    world.plan = { ...planOf('one', 'two'), bytes: 5000 };
    await pressAdd(user, '2 photos');
    expect(await screen.findByText('What goes in has changed.')).toBeInTheDocument();
    expect(screen.getByText('5000 B of family space')).toBeInTheDocument();
    expect(world.added).toEqual([]);
    await pressAdd(user, '2 photos');
    await waitFor(() => expect(world.added).toEqual([['one', 'two']]));
});

/* The photos were replaced before anything was said of them, so nothing said has changed. */
test('one that was replaced since it was picked is said at once, and goes in at the press after', async () => {
    const { user } = show();
    world.plan = { ...planOf('one', 'two'), changed: true };
    await user.click(await screen.findByRole('button', { name: /lake/ }));
    expect(await screen.findByText('What goes in has changed.')).toBeInTheDocument();
    expect(world.added).toEqual([]);
    world.plan = planOf('one', 'two');
    await pressAdd(user, '2 photos');
    await waitFor(() => expect(world.added).toEqual([['one', 'two']]));
    expect(screen.queryByText('What goes in has changed.')).toBeNull();
});

/* Photos encrypted again here wait for room: minutes may pass between the first and the last. */
test('shared while they still go in, it stops, says who sees them now, and goes on when asked', async () => {
    const { user } = show();
    await user.click(await screen.findByRole('button', { name: /lake/ }));
    world.between = () => {
        world.seers = [FAMILY, { who: 'link:1', kind: 'link' }];
        world.plan = planOf('two');
    };
    await pressAdd(user, '2 photos');
    expect(await screen.findByText('Who can see them has changed.')).toBeInTheDocument();
    expect(screen.getByText('Seen by family:lee,link:1')).toBeInTheDocument();
    await pressAdd(user, '1 photo');
    await waitFor(() => expect(world.added).toEqual([['one', 'two'], ['two']]));
    expect(screen.queryByText('Who can see them has changed.')).toBeNull();
});

test('files from this device are asked about once more right before they are queued', async () => {
    const files = [new File(['x'], 'lake.jpg', { type: 'image/jpeg' })];
    const { user } = show({ files, album: node('lake', 'folder') });
    world.between = () => void (world.seers = [FAMILY, { who: 'link:1', kind: 'link' }]);
    await pressAdd(user, '1 photo');
    expect(await screen.findByText('Who can see them has changed.')).toBeInTheDocument();
    expect(world.sent).toBe(0);
    world.between = null;
    await pressAdd(user, '1 photo');
    await waitFor(() => expect(world.sent).toBe(1));
});

/* A lock or a sign-out: somebody else may be here by then, and the toast names the album. */
test.each(['done', 'failed', 'told'])(
    'after the session it began in, nothing is said or opened (%s)',
    async (how) => {
        const { user, close } = show();
        await user.click(await screen.findByRole('button', { name: /lake/ }));
        world.between = () => {
            close();
            if (how !== 'told') world.here = false;
        };
        if (how === 'failed') world.fails = { error: new Error('lake'), left: planOf('two') };
        await pressAdd(user, '2 photos');
        await waitFor(() => expect(world.added).toHaveLength(1));
        await act(async () => {});
        expect(world.said).toHaveLength(how === 'told' ? 1 : 0);
        // One that was told before stays on the screen for a moment.
        world.here = false;
        world.said[0]?.actionProps!.onClick();
        expect(world.went).toBe(0);
    },
);

test.each([
    ['who can see them', () => void world.seers.push({ who: 'link:1', kind: 'link' })],
    ['what goes in', () => void (world.plan = planOf('two'))],
])(
    'closed while it still checks, a change in %s is told, and nothing goes in',
    async (_, change) => {
        const { user, close } = show();
        await user.click(await screen.findByRole('button', { name: /lake/ }));
        await add('2 photos');
        const answers = Promise.withResolvers<void>();
        world.hold = answers.promise;
        world.seers = [...world.seers];
        change();
        // The answers come after it has closed.
        await pressAdd(user, '2 photos');
        close();
        await act(async () => answers.resolve());
        await waitFor(() =>
            expect(world.said).toMatchObject([
                {
                    title: 'Couldn’t add the photos',
                    description: expect.stringContaining('changed'),
                },
            ]),
        );
        expect(world.added).toEqual([]);
    },
);
