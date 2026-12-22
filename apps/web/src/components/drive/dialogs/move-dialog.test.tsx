import type { DriveNode } from '@hushos/drive/client';
import { QueryClient, QueryClientProvider, queryOptions } from '@tanstack/react-query';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, test, vi } from 'vitest';
import type { Grant } from '@/lib/drive/shared-folder';

/*
 * The folder picker over something Maya shares: "Trip", which this person may add to, with "Bills"
 * in it, shared with them on its own to view only. They are in a family, whose places another
 * Move has already loaded.
 */
const MAYAS = 'mayas';
const node = (id: string, name: string, parentId: string | null, workspaceId = MAYAS) =>
    ({ id, name, parentId, workspaceId, kind: 'folder', keyEpoch: 1 }) as DriveNode;
const trip = node('trip', 'Trip', 'above');
const bills = node('bills', 'Bills', 'trip');
const photos = node('photos', 'Photos', 'trip');
const grants: Grant[] = [
    { workspaceId: MAYAS, node: { id: 'trip' }, role: 'editor' },
    { workspaceId: MAYAS, node: { id: 'bills' }, role: 'viewer' },
];
vi.mock('@/lib/drive/drive', () => ({
    inShare: ({ workspaceId }: DriveNode) => workspaceId === MAYAS,
    displayName: (at: DriveNode) => at.name,
    driveError: String,
    sortNodes: (nodes: DriveNode[]) => nodes,
    folderQueryOptions: (id: string) =>
        queryOptions({
            queryKey: ['drive', 'folder', id],
            queryFn: async () =>
                id === 'trip'
                    ? { folder: trip, ancestors: [], children: [bills, photos] }
                    : {
                          folder: id === 'bills' ? bills : photos,
                          ancestors: [trip],
                          children: [],
                      },
        }),
    sharedQueryOptions: queryOptions({
        queryKey: ['drive', 'shared'],
        queryFn: async () => grants,
    }),
    mySharingQueryOptions: queryOptions({ queryKey: ['drive', 'mine'], queryFn: async () => null }),
}));
vi.mock('@/lib/drive/backup-here', () => ({}));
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

function show(mode: 'move' | 'copy') {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData(
        ['drive', 'move-places', 'sam'],
        [
            { workspaceId: 'mine', rootId: 'my-root', name: 'My files', family: null },
            { workspaceId: 'family-ws', rootId: 'f', name: 'Family', family: { groupId: 'g' } },
        ],
    );
    render(
        <QueryClientProvider client={client}>
            <MoveDialog
                nodes={[{ ...node('draft', 'Draft', 'photos'), kind: 'folder' } as DriveNode]}
                rootId="trip"
                mode={mode}
                open
                onOpenChange={() => {}}
            />
        </QueryClientProvider>,
    );
}
afterEach(cleanup);

test.each([
    ['move', 'Move here'],
    ['copy', 'Copy here'],
] as const)(
    '%s is offered by the role in the folder picked, not the one it starts in',
    async (mode, submit) => {
        const user = userEvent.setup();
        show(mode);
        const button = () => screen.getByRole<HTMLButtonElement>('button', { name: submit });
        await waitFor(() => expect(button().disabled).toBe(false));
        await user.click(await screen.findByRole('button', { name: 'Bills' }));
        await screen.findByText('No folders in here.');
        expect(button().disabled).toBe(true);
        await user.click(screen.getByRole('button', { name: 'Trip' }));
        await waitFor(() => expect(button().disabled).toBe(false));
    },
);

test('a move of something shared is never offered this person’s own places, cached or not', async () => {
    show('move');
    await screen.findByRole('button', { name: 'Bills' });
    expect(screen.queryByRole('button', { name: 'Places' })).toBeNull();
});
