import type { DriveNode } from '@hushos/drive/client';
import { QueryClient, QueryClientProvider, queryOptions } from '@tanstack/react-query';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { Seer } from '@/lib/drive/backup-here';

/*
 * Moving Summer, which Maya's iPhone backs up to, to where others can open it: into Trips, shared with
 * Sam, or into her family's folder, where it is sent again under another id. Who will see her photos
 * stands in the dialog before she can press, and the record is told of what was done, and of no more.
 */
const place = (folder: string, space = 'mine') => ({ space, folder });
const node = (id: string, name: string, parentId: string | null, workspaceId = 'mine') =>
    ({ id, name, parentId, workspaceId, kind: 'folder', keyEpoch: 1 }) as DriveNode;
const root = node('root', 'My files', null);
const trips = node('trips', 'Trips', 'root');
const summer = node('summer', 'Summer', 'root');
const winter = node('winter', 'Winter', 'root');
const familys = node('f', 'Family', null, 'family-ws');
const { said, moved, seersOf, move, moveAcross } = vi.hoisted(() => ({
    said: vi.fn(),
    moved: vi.fn(async () => true),
    seersOf: vi.fn(),
    move: vi.fn(),
    moveAcross: vi.fn(),
}));
vi.mock('@/lib/auth/auth-client', () => ({ authClient: { store: { subscribe() {} } } }));
vi.mock('@/lib/drive/drive-api', () => ({ driveApi: {} }));
vi.mock('@/lib/account/device-session', () => ({ sessionNow: () => () => true }));
vi.mock('@/lib/trust/contacts', () => ({}));
vi.mock('@/lib/drive/backup-here', async (original) => ({
    ...((await original()) as object),
    backupRecord: () => ({ said, moved }),
    seersOf,
}));
vi.mock('@/lib/drive/move-across', () => ({ moveAcross }));
vi.mock('@/lib/drive/drive', () => ({
    inShare: () => false,
    displayName: (at: DriveNode) => at.name,
    driveError: (error: Error) => error.message,
    refuseWrite: () => null,
    refuseChange: () => null,
    moveRefusal: () => null,
    invalidateFolders: async () => {},
    clientFor: () => ({ move, ancestorsOf: () => [] }),
    groupOfSpace: () => null,
    clientHere: () => ({ ancestorsOf: () => [] }),
    sortNodes: (nodes: DriveNode[]) => nodes,
    folderQueryOptions: (id: string) =>
        queryOptions({
            queryKey: ['drive', 'folder', id],
            queryFn: async () =>
                id === 'root'
                    ? { folder: root, ancestors: [], children: [trips, summer, winter] }
                    : id === 'f'
                      ? { folder: familys, ancestors: [], children: [] }
                      : { folder: trips, ancestors: [root], children: [] },
        }),
    sharedQueryOptions: queryOptions({ queryKey: ['drive', 'shared'], queryFn: async () => [] }),
    mySharingQueryOptions: queryOptions({
        queryKey: ['drive', 'mine'],
        queryFn: async () => ({ shares: [], links: [] }),
    }),
}));
vi.mock('@/lib/drive/save-copy', () => ({ saveCopy: vi.fn() }));
vi.mock('@/components/drive/drive-shell', () => ({ useDrive: () => ({ userId: 'maya' }) }));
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

const SAID = {
    folders: [{ place: place('summer'), name: 'Summer', here: true, devices: ['Maya’s iPhone'] }],
    asked: { record: 'r', undone: 0 },
};
const sam: Seer = {
    kind: 'person',
    contact: 'Sam Berg',
    email: 'sam@example.com',
    who: 'person:sam',
    shares: ['s1'],
};
const all: Seer = { kind: 'family', name: 'Lindqvist family', who: 'family:g', shares: [] };
beforeEach(() => {
    said.mockReset().mockResolvedValue(SAID);
    seersOf.mockReset().mockResolvedValue([sam]);
    move.mockReset().mockResolvedValue(undefined);
    moveAcross.mockReset();
    moved.mockClear();
});
afterEach(cleanup);

function show(nodes = [summer], mode: 'move' | 'copy' = 'move') {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData(
        ['drive', 'move-places', 'maya'],
        [
            { workspaceId: 'mine', rootId: 'root', name: 'My files', family: null },
            {
                workspaceId: 'family-ws',
                rootId: 'f',
                name: 'Family',
                family: { groupId: 'g', name: 'Lindqvist family' },
            },
        ],
    );
    render(
        <QueryClientProvider client={client}>
            <MoveDialog nodes={nodes} rootId="root" mode={mode} open onOpenChange={() => {}} />
        </QueryClientProvider>,
    );
    return userEvent.setup();
}
type User = ReturnType<typeof userEvent.setup>;
const button = () => screen.getByRole('button', { name: 'Move here' });
async function toTrips(user: User) {
    await user.click(await screen.findByRole('button', { name: 'Trips' }));
    await screen.findByText('No folders in here.');
}
async function toFamily(user: User) {
    await user.click(await screen.findByRole('button', { name: 'Places' }));
    await user.click(await screen.findByRole('button', { name: 'Family' }));
    await screen.findByText('No folders in here.');
}

test('who will see its photos stands there before Move can be pressed, and is then agreed', async () => {
    let answer!: (seers: Seer[]) => void;
    seersOf.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    const user = show();
    await toTrips(user);
    await waitFor(() => expect(seersOf).toHaveBeenCalledTimes(1));
    expect(button()).toBeDisabled();
    await act(async () => answer([sam]));
    expect(
        await screen.findByText(
            'Maya’s iPhone backs up here. Sam will see its photos, and new ones.',
        ),
    ).toBeVisible();
    await user.click(button());
    await waitFor(() => expect(moved).toHaveBeenCalledTimes(1));
    expect(move).toHaveBeenCalledTimes(1);
    expect(moved).toHaveBeenCalledWith([], SAID, [sam]);
});

test('Move waits for the record as well, before it asks who sees the folder', async () => {
    let answer!: (value: null) => void;
    said.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    const user = show();
    await toTrips(user);
    expect(button()).toBeDisabled();
    await act(async () => answer(null));
    await waitFor(() => expect(button()).toBeEnabled());
    expect(seersOf).not.toHaveBeenCalled();
});

test('who can’t be told holds nothing up, and nothing is agreed', async () => {
    seersOf.mockRejectedValue(new Error('Can’t be told.'));
    const user = show();
    await toTrips(user);
    await waitFor(() => expect(button()).toBeEnabled());
    expect(screen.queryByText(/will see/)).toBeNull();
    await user.click(button());
    await waitFor(() => expect(move).toHaveBeenCalledTimes(1));
    expect(moved).not.toHaveBeenCalled();
});

const anna: Seer = {
    kind: 'person',
    contact: null,
    email: 'anna@example.com',
    who: 'person:anna',
    shares: ['s2'],
};
const link: Seer = { kind: 'link', who: 'link:l1', shares: [] };

test.each([
    ['a person', [sam], [sam, anna], /Sam and anna@example.com will see/],
    ['anybody, where nobody could', [], [link], /Anyone with the link will see/],
])('%s let in since: named, and nothing moves until Move is pressed again', async (...at) => {
    const [, before, now, named] = at;
    seersOf.mockReset().mockResolvedValueOnce(before).mockResolvedValue(now);
    const user = show();
    await toTrips(user);
    await waitFor(() => expect(button()).toBeEnabled());
    expect(screen.queryByText(named)).toBeNull();
    await user.click(button());
    expect(await screen.findByRole('alert')).toHaveTextContent(
        'Who can see this folder has just changed. Check it and try again.',
    );
    expect(screen.getByText(named)).toBeVisible();
    expect(move).not.toHaveBeenCalled();
    expect(moved).not.toHaveBeenCalled();
    await user.click(button());
    await waitFor(() => expect(moved).toHaveBeenCalledWith([], SAID, now));
    expect(move).toHaveBeenCalledTimes(1);
});

test('another link made since stops it too, though the names stay as they are', async () => {
    const both: Seer[] = [link, { ...link, who: 'link:l2' }];
    seersOf.mockReset().mockResolvedValueOnce([link]).mockResolvedValue(both);
    const user = show();
    await toTrips(user);
    await screen.findByText(/Anyone with the link will see/);
    await user.click(button());
    expect(await screen.findByRole('alert')).toHaveTextContent(
        'There’s a new link to this folder. Try again to move it anyway.',
    );
    expect(move).not.toHaveBeenCalled();
    expect(moved).not.toHaveBeenCalled();
    await user.click(button());
    await waitFor(() => expect(moved).toHaveBeenCalledWith([], SAID, both));
    expect(move).toHaveBeenCalledTimes(1);
});

test.each([
    ['somebody', [sam, anna], [{ ...sam, shares: ['s9'] }], /Sam and anna@example.com will see/],
    ['a link', [link], [], /Anyone with the link will see/],
])('%s gone since stops nothing, and the yes is for what there is now', async (...at) => {
    const [, before, now, named] = at;
    seersOf.mockReset().mockResolvedValueOnce(before).mockResolvedValue(now);
    const user = show();
    await toTrips(user);
    await screen.findByText(named);
    await user.click(button());
    await waitFor(() => expect(move).toHaveBeenCalledTimes(1));
    if (now.length) await waitFor(() => expect(moved).toHaveBeenCalledWith([], SAID, now));
    else expect(moved).not.toHaveBeenCalled();
});

test('names that can’t be confirmed at the press move nothing', async () => {
    seersOf.mockReset().mockResolvedValueOnce([sam]).mockRejectedValue(new Error('Can’t be told.'));
    const user = show();
    await toTrips(user);
    await screen.findByText(/Sam will see/);
    await user.click(button());
    expect(await screen.findByRole('alert')).toHaveTextContent(
        'Couldn’t check who can open Trips. Try again in a moment.',
    );
    expect(move).not.toHaveBeenCalled();
});

test('a record that gave no answer at first is asked for again at the press', async () => {
    said.mockReset().mockRejectedValueOnce(new Error('Open Drive first.')).mockResolvedValue(SAID);
    const user = show();
    await toTrips(user);
    await waitFor(() => expect(button()).toBeEnabled());
    expect(seersOf).not.toHaveBeenCalled();
    await user.click(button());
    expect(await screen.findByRole('alert')).toHaveTextContent(
        'Check who can see this folder and try again.',
    );
    expect(
        screen.getByText('Maya’s iPhone backs up here. Sam will see its photos, and new ones.'),
    ).toBeVisible();
    expect(move).not.toHaveBeenCalled();
    await user.click(button());
    await waitFor(() => expect(moved).toHaveBeenCalledWith([], SAID, [sam]));
});

test('a move that stopped partway is no yes for the folders that stayed', async () => {
    move.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('Offline.'));
    const user = show([winter, summer]);
    await toTrips(user);
    await waitFor(() => expect(button()).toBeEnabled());
    await user.click(button());
    expect(await screen.findByRole('alert')).toHaveTextContent('Offline.');
    expect(moved).not.toHaveBeenCalled();
});

test('to a family: it is named whole, and the phone is told of a folder only once it is through', async () => {
    seersOf.mockResolvedValue([all]);
    const made = node('new-summer', 'Summer', 'f', 'family-ws');
    let through!: () => void;
    moveAcross.mockImplementation(async (_client, _nodes, _to, { onMoved }) => {
        through = () => onMoved([{ from: summer, to: made }]);
    });
    const user = show([summer, winter]);
    await toFamily(user);
    expect(
        await screen.findByText(
            'Maya’s iPhone backs up here. Everyone in Lindqvist family will see its photos, and new ones.',
        ),
    ).toBeVisible();
    expect(seersOf).toHaveBeenLastCalledWith(expect.anything(), 'maya', familys, {
        groupId: 'g',
        name: 'Lindqvist family',
    });
    await user.click(button());
    await waitFor(() => expect(moveAcross).toHaveBeenCalledTimes(1));
    // The dialog is done, the files are on their way.
    cleanup();
    expect(moved).not.toHaveBeenCalled();
    through();
    expect(moved).toHaveBeenCalledWith(
        [{ from: place('summer'), to: place('new-summer', 'family-ws') }],
        SAID,
        [all],
    );
});

test('a copy backs nothing up, and asks nothing', async () => {
    const user = show([summer], 'copy');
    await toTrips(user);
    expect(screen.getByRole('button', { name: 'Copy here' })).toBeEnabled();
    expect(said).not.toHaveBeenCalled();
});
