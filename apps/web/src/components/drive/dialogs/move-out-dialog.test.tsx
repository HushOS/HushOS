import type { DriveNode } from '@hushos/drive/client';
import { QueryClient, QueryClientProvider, queryOptions } from '@tanstack/react-query';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

/*
 * Sam moves things out of the family's folder to My files. What isn't his alone stays, and the dialog says so
 * before he can press; where all of it stays it offers a copy, and nothing of it is moved.
 */
const node = (id: string, parentId: string | null, workspaceId = 'family-ws', kind = 'file') =>
    ({ id, name: id, parentId, workspaceId, kind, keyEpoch: 1 }) as DriveNode;
const mine = node('my-root', null, 'mine', 'folder');
const top = node('family-root', null, 'family-ws', 'folder');
const his = node('his.txt', 'family-root');
const hers = node('hers.txt', 'family-root');
const also = node('also-hers.txt', 'family-root');
const world = vi.hoisted(() => ({
    manages: false,
    inside: {} as Record<string, DriveNode[]>,
    settled: {} as Record<string, DriveNode[]>,
}));
const { checkMoveOut, moveAcross, copyAcross, said } = vi.hoisted(() => ({
    checkMoveOut: vi.fn(),
    // As the real one: it lets the dialog see the tree before anything of it goes.
    moveAcross: vi.fn(
        async (
            _client: unknown,
            _nodes: unknown,
            _to: unknown,
            options: { ahead?: (childrenOf: () => Promise<DriveNode[]>) => Promise<void> },
        ) => {
            await options.ahead?.(async () => []);
            return 1;
        },
    ),
    copyAcross: vi.fn(async () => 1),
    said: vi.fn(),
}));
vi.mock('@/lib/auth/auth-client', () => ({ authClient: { store: { subscribe() {} } } }));
vi.mock('@/lib/drive/drive-api', () => ({ driveApi: { checkMoveOut } }));
vi.mock('@/lib/account/device-session', () => ({ sessionNow: () => () => true }));
vi.mock('@/lib/trust/contacts', () => ({}));
vi.mock('@/lib/drive/backup-here', async (original) => ({
    ...((await original()) as object),
    backupRecord: () => ({ said, moved: async () => true }),
    seersOf: async () => [
        {
            kind: 'person',
            contact: 'Ida Berg',
            email: 'ida@example.com',
            who: 'person:ida',
            shares: ['s1'],
        },
    ],
}));
vi.mock('@/lib/drive/move-across', () => ({ moveAcross, copyAcross }));
vi.mock('@/lib/drive/drive', () => ({
    inShare: () => false,
    displayName: (at: DriveNode) => at.name,
    driveError: (error: Error) => error.message,
    refuseWrite: () => null,
    refuseChange: () => null,
    invalidateFolders: async () => {},
    groupOfSpace: (workspaceId: string) => (workspaceId === 'mine' ? null : 'family'),
    clientHere: () => ({
        ancestorsOf: () => [],
        manages: () => world.manages,
        settledListing: (id: string) => world.settled[id] && { children: world.settled[id] },
    }),
    sortNodes: (nodes: DriveNode[]) => nodes,
    folderQueryOptions: (id: string) =>
        queryOptions({
            queryKey: ['drive', 'folder', id],
            queryFn: async () => ({
                folder: id === 'my-root' ? mine : top,
                ancestors: [],
                children: world.inside[id] ?? [],
            }),
        }),
    sharedQueryOptions: queryOptions({ queryKey: ['drive', 'shared'], queryFn: async () => [] }),
    mySharingQueryOptions: queryOptions({
        queryKey: ['drive', 'mine'],
        queryFn: async () => ({ shares: [], links: [] }),
    }),
}));
vi.mock('@/lib/drive/save-copy', () => ({ saveCopy: vi.fn() }));
vi.mock('@/components/drive/drive-shell', () => ({ useDrive: () => ({ userId: 'sam' }) }));
vi.mock('@/lib/families/families-shell', () => ({
    useGroupsEnabled: () => true,
    activeFamily: () => ({ id: 'family' }),
    familiesQueryOptions: () =>
        queryOptions({ queryKey: ['families'], queryFn: async () => [], staleTime: Infinity }),
}));
vi.mock('@/lib/billing/queries', () => ({
    storageQueryOptions: queryOptions({ queryKey: ['storage'], queryFn: async () => null }),
}));
vi.mock('@/lib/platform/sounds', () => ({ cue: () => {} }));

const { MoveDialog } = await import('./move-dialog');
const { toast } = await import('@/components/ui/toast');

beforeEach(() => {
    world.manages = false;
    world.inside = {};
    world.settled = {};
    moveAcross.mockClear();
    copyAcross.mockClear();
    said.mockReset().mockResolvedValue(null);
    checkMoveOut.mockReset().mockImplementation(async (_space: string, ids: string[]) => ({
        stays: ids.filter((id) => id !== his.id),
    }));
});
afterEach(cleanup);

async function toMyFiles(nodes: DriveNode[], opened = 'family-ws') {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const place = { groupId: 'g', name: 'Lindqvist family' };
    client.setQueryData(
        ['drive', 'move-places', 'sam'],
        [
            { workspaceId: 'mine', rootId: 'my-root', name: 'My files', family: null },
            { workspaceId: opened, rootId: 'family-root', name: 'Family', family: place },
        ],
    );
    render(
        <QueryClientProvider client={client}>
            <MoveDialog nodes={nodes} rootId="family-root" open onOpenChange={() => {}} />
        </QueryClientProvider>,
    );
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Places' }));
    await user.click(await screen.findByRole('button', { name: 'My files' }));
    await screen.findByText('No folders in here.');
    return user;
}
const press = async (user: ReturnType<typeof userEvent.setup>, name: string) => {
    await waitFor(() => expect(screen.getByRole('button', { name })).toBeEnabled());
    await user.click(screen.getByRole('button', { name }));
};
/* What was sent: the items of the one call. */
const sent = (by: { mock: { calls: unknown } }) =>
    (by.mock.calls as unknown as [unknown, DriveNode[]][]).map(([, nodes]) =>
        nodes.map(({ id }) => id),
    );

test('what stays is said before Move can be pressed, and only the rest is moved', async () => {
    let answer!: (value: { stays: string[] }) => void;
    checkMoveOut.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    const user = await toMyFiles([hers, his, also]);
    expect(screen.getByRole('button', { name: 'Move here' })).toBeDisabled();
    await act(async () => answer({ stays: [hers.id, also.id] }));
    await screen.findByText('2 items stay. Only a family manager can move them out.');
    await press(user, 'Move here');
    await waitFor(() => expect(sent(moveAcross)).toEqual([[his.id]]));
    expect(copyAcross).not.toHaveBeenCalled();
});

test('where none of it may go a copy is offered, and nothing is moved or said to be deleted', async () => {
    const plans = node('Plans', 'family-root', 'family-ws', 'folder');
    world.inside = { Plans: [his, hers] };
    // The places were listed before this folder of the family could be opened here.
    const user = await toMyFiles([plans], 'another-ws');
    await screen.findByText('Only a family manager can move this out. Copy it instead.');
    expect(screen.queryByText(/removed for everyone/)).toBeNull();
    await press(user, 'Copy here');
    await waitFor(() => expect(sent(copyAcross)).toEqual([[plans.id]]));
    expect(moveAcross).not.toHaveBeenCalled();
});

test('without an answer the move goes on, and a manager is asked nothing', async () => {
    checkMoveOut.mockRejectedValue(new Error('Not found'));
    await press(await toMyFiles([hers, his]), 'Move here');
    await waitFor(() => expect(sent(moveAcross)).toEqual([[hers.id, his.id]]));
    cleanup();

    world.manages = true;
    checkMoveOut.mockClear();
    await press(await toMyFiles([hers]), 'Move here');
    await waitFor(() => expect(moveAcross).toHaveBeenCalledTimes(2));
    expect(checkMoveOut).not.toHaveBeenCalled();
});

test('what came to stay since is said at the press, before anything moves', async () => {
    checkMoveOut.mockResolvedValueOnce({ stays: [] });
    const user = await toMyFiles([hers, his]);
    await press(user, 'Move here');
    await screen.findByText('What can move has just changed. Check it and try again.');
    await screen.findByText('“hers.txt” stays. Only a family manager can move it out.');
    moveAcross.mockClear();
    await press(user, 'Move here');
    await waitFor(() => expect(sent(moveAcross)).toEqual([[his.id]]));
});

test('nobody is said to see the photos of a backup folder that stays', async () => {
    const camera = node('Camera', 'family-root', 'family-ws', 'folder');
    const photo = node('photo.jpg', 'Camera');
    const trips = node('Trips', 'family-root', 'family-ws', 'folder');
    world.settled = { Camera: [photo] };
    said.mockImplementation(async (nodes: DriveNode[]) =>
        nodes.includes(camera)
            ? {
                  folders: [
                      {
                          place: { space: 'family-ws', folder: 'Camera' },
                          name: 'Camera',
                          here: true,
                          devices: ['Sam’s iPhone'],
                      },
                  ],
                  asked: { record: 'r', undone: 0 },
              }
            : null,
    );
    const user = await toMyFiles([camera, trips]);
    await screen.findByText('“Camera” stays. Only a family manager can move it out.');
    await waitFor(() => expect(screen.getByRole('button', { name: 'Move here' })).toBeEnabled());
    expect(screen.queryByText(/photos, and new ones/)).toBeNull();
    await press(user, 'Move here');
    await waitFor(() => expect(sent(moveAcross)).toEqual([[trips.id]]));
});

test('what came to stay is still said when the dialog was closed meanwhile', async () => {
    const add = vi.spyOn(toast, 'add').mockReturnValue('1');
    let answer!: (value: { stays: string[] }) => void;
    checkMoveOut
        .mockResolvedValueOnce({ stays: [] })
        .mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    await press(await toMyFiles([hers]), 'Move here');
    await waitFor(() => expect(checkMoveOut).toHaveBeenCalledTimes(2));
    cleanup();
    await act(async () => answer({ stays: [hers.id] }));
    await waitFor(() =>
        expect(add).toHaveBeenCalledWith(expect.objectContaining({ title: 'Couldn’t move' })),
    );
});
