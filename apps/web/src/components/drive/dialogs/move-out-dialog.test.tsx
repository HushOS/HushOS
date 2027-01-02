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
const world = vi.hoisted(() => ({ manages: false }));
const { checkMoveOut, moveAcross, copyAcross } = vi.hoisted(() => ({
    checkMoveOut: vi.fn(),
    moveAcross: vi.fn(async () => 1),
    copyAcross: vi.fn(async () => 1),
}));
vi.mock('@/lib/auth/auth-client', () => ({ authClient: { store: { subscribe() {} } } }));
vi.mock('@/lib/drive/drive-api', () => ({ driveApi: { checkMoveOut } }));
vi.mock('@/lib/account/device-session', () => ({ sessionNow: () => () => true }));
vi.mock('@/lib/trust/contacts', () => ({}));
vi.mock('@/lib/drive/backup-here', () => ({ backupRecord: () => ({}) }));
vi.mock('@/lib/drive/move-across', () => ({ moveAcross, copyAcross }));
vi.mock('@/lib/drive/drive', () => ({
    inShare: () => false,
    displayName: (at: DriveNode) => at.name,
    driveError: (error: Error) => error.message,
    refuseWrite: () => null,
    refuseChange: () => null,
    invalidateFolders: async () => {},
    clientHere: () => ({ ancestorsOf: () => [], manages: () => world.manages }),
    sortNodes: (nodes: DriveNode[]) => nodes,
    folderQueryOptions: (id: string) =>
        queryOptions({
            queryKey: ['drive', 'folder', id],
            queryFn: async () => ({
                folder: id === 'my-root' ? mine : top,
                ancestors: [],
                children: [],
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

beforeEach(() => {
    world.manages = false;
    moveAcross.mockClear();
    copyAcross.mockClear();
    checkMoveOut.mockReset().mockImplementation(async (_space: string, ids: string[]) => ({
        stays: ids.filter((id) => id !== his.id),
    }));
});
afterEach(cleanup);

async function toMyFiles(nodes: DriveNode[]) {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const place = { groupId: 'g', name: 'Lindqvist family' };
    client.setQueryData(
        ['drive', 'move-places', 'sam'],
        [
            { workspaceId: 'mine', rootId: 'my-root', name: 'My files', family: null },
            { workspaceId: 'family-ws', rootId: 'family-root', name: 'Family', family: place },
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
const sent = (by: typeof moveAcross) =>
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
    const user = await toMyFiles([hers]);
    await screen.findByText('Only a family manager can move this out. Copy it instead.');
    expect(screen.queryByText(/removed for everyone/)).toBeNull();
    await press(user, 'Copy here');
    await waitFor(() => expect(sent(copyAcross)).toEqual([[hers.id]]));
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
