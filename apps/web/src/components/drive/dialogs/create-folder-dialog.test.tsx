import type { DriveNode } from '@hushos/drive/client';
import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useLayoutEffect } from 'react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

/*
 * New folder, pressed Create: the dialog closes at once and the folder is drawn pending in its
 * place while the server makes it; its answer goes into the folder's listing, which is not asked
 * for again. A failure takes the pending row away and says why in a toast.
 */
const folder = (id: string, name: string, parentId: string | null) =>
    ({ id, name, parentId, workspaceId: 'mine', kind: 'folder', keyEpoch: 1 }) as DriveNode;
const top = folder('top', 'Projects', 'root');
const world = vi.hoisted(() => ({
    make: undefined as unknown as (parent: DriveNode, names: string[]) => Promise<DriveNode[]>,
    prepared: [] as string[],
    toasts: [] as { type: string; title: string; description: string }[],
    /* The feed's news is in (DriveClient.awaitFeed). */
    caughtUp: Promise.resolve(),
    /* Moves on at a lock or a sign-out. */
    session: 0,
}));
vi.mock('@/lib/account/device-session', () => ({
    sessionNow: () => {
        const at = world.session;
        return () => world.session === at;
    },
}));
vi.mock('@/lib/drive/drive', async () => {
    const { putListed } = await import('@/lib/drive/listing-cache');
    return {
        clientFor: (ws: string) => ({
            prepareFolders: () => world.prepared.push(ws),
            awaitFeed: () => world.caughtUp,
        }),
        driveError: (error: Error) => error.message,
        inShare: () => false,
        putListed,
        refuseWrite: () => null,
        settleAfterWrite: () => {},
    };
});
vi.mock('@/lib/drive/transfers/uploads', () => ({
    makeFolders: (parent: DriveNode, names: string[]) => world.make(parent, names),
    untilWritable: async (_client: unknown, node: DriveNode) => node,
}));
vi.mock('@/components/ui/toast', () => ({
    toast: { add: (toast: (typeof world.toasts)[number]) => world.toasts.push(toast) },
}));
vi.mock('@/lib/platform/sounds', () => ({ cue: () => {} }));

const { CreateFolderDialog } = await import('./create-folder-dialog');
const { pendingRowsIn, usePendingRows } = await import('@/lib/drive/pending-rows');

type Listing = { folder: DriveNode; ancestors: DriveNode[]; children: DriveNode[] };
/*
 * The folder's page, watching its listing (a listing asked for again would be fetched) and
 * drawing it with its pending rows, as FolderView does: every render it commits is noted, by the
 * names it drew and whether each was pending.
 */
const drawn: string[][] = [];
function Page() {
    const listing = useQuery<Listing>({ queryKey: ['drive', 'folder', 'top'] });
    const pending = usePendingRows(listing.data?.folder, listing.data?.children, []);
    const names = [
        ...(listing.data?.children ?? []).map((node) => node.name),
        ...pending.map((node) => `${node.name} (pending)`),
    ];
    useLayoutEffect(() => {
        drawn.push(names);
    });
    return null;
}
const pendingIn = (at: DriveNode, listed: DriveNode[] = []) =>
    pendingRowsIn(at, listed, []).map((row) => row.name);

function show() {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    // The folder on screen, as its listing holds it; any fetch of it again is counted.
    const listings = { count: 0 };
    client.setQueryDefaults(['drive', 'folder', 'top'], {
        queryFn: async () => {
            listings.count++;
            return { folder: top, ancestors: [], children: [] };
        },
        staleTime: Infinity,
    });
    client.setQueryData(['drive', 'folder', 'top'], { folder: top, ancestors: [], children: [] });
    const closed = vi.fn();
    render(
        <QueryClientProvider client={client}>
            <Page />
            <CreateFolderDialog parent={top} open onOpenChange={closed} />
        </QueryClientProvider>,
    );
    return { client, closed, listings };
}
const children = (client: QueryClient) =>
    (client.getQueryData(['drive', 'folder', 'top']) as Listing).children;
const listed = (client: QueryClient) => children(client).map((child) => child.name);

beforeEach(() => {
    drawn.length = 0;
    world.prepared = [];
    world.toasts = [];
    world.caughtUp = Promise.resolve();
    world.session = 0;
});
afterEach(cleanup);

test('opening it loads the people this person trusts, for the new folder’s check', () => {
    show();
    expect(world.prepared).toEqual(['mine']);
});

test('Create closes at once and draws each folder pending, then the server’s row with no listing asked for', async () => {
    let answer!: (nodes: DriveNode[]) => void;
    world.make = () => new Promise((resolve) => (answer = resolve));
    const { client, closed, listings } = show();
    await userEvent.type(screen.getByLabelText('Name'), 'Reports/2026');
    await userEvent.click(screen.getByRole('button', { name: 'Create' }));
    // Closed, and the folders drawn, while the server has yet to answer.
    expect(closed).toHaveBeenCalledWith(false);
    expect(pendingIn(top)).toEqual(['Reports']);
    const [reports] = pendingRowsIn(top, [], []);
    expect(pendingIn(reports!)).toEqual(['2026']);
    expect(listed(client)).toEqual([]);

    const made = [folder('r', 'Reports', 'top'), folder('y', '2026', 'r')];
    answer(made);
    await vi.waitFor(() => expect(listed(client)).toEqual(['Reports']));
    // Drawn by the listing now, not twice: the server's row in the pending one's place.
    expect(pendingIn(top, children(client))).toEqual([]);
    expect(pendingIn(reports!)).toEqual([]);
    await vi.waitFor(() => expect(drawn.at(-1)).toEqual(['Reports']));
    expect(listings.count).toBe(0);
    expect(world.toasts).toEqual([]);
});

test('a folder made as another device’s change comes in waits for it, shown as pending', async () => {
    let caughtUp!: () => void;
    world.caughtUp = new Promise((resolve) => (caughtUp = resolve));
    const made: string[][] = [];
    world.make = async (_parent, names) => {
        made.push(names);
        return [folder('r', 'Reports', 'top')];
    };
    const { client } = show();
    await userEvent.type(screen.getByLabelText('Name'), 'Reports');
    await userEvent.click(screen.getByRole('button', { name: 'Create' }));
    expect(pendingIn(top)).toEqual(['Reports']);
    expect(made).toEqual([]);
    caughtUp();
    await vi.waitFor(() => expect(listed(client)).toEqual(['Reports']));
    expect(made).toEqual([['Reports']]);
});

test('a create that fails takes its pending rows away and says why', async () => {
    let refuse!: (error: Error) => void;
    world.make = () => new Promise((_resolve, reject) => (refuse = reject));
    const { client } = show();
    await userEvent.type(screen.getByLabelText('Name'), 'Reports');
    await userEvent.click(screen.getByRole('button', { name: 'Create' }));
    expect(pendingIn(top)).toEqual(['Reports']);
    refuse(new Error('Your storage is full.'));
    await vi.waitFor(() => expect(pendingIn(top)).toEqual([]));
    expect(world.toasts).toEqual([
        expect.objectContaining({
            type: 'error',
            title: 'Couldn’t make “Reports”',
            description: 'Your storage is full.',
        }),
    ]);
    expect(listed(client)).toEqual([]);
});

test('a name that can’t be used stays in the dialog, and nothing is drawn', async () => {
    world.make = vi.fn();
    const { closed } = show();
    await userEvent.type(screen.getByLabelText('Name'), '..');
    await userEvent.click(screen.getByRole('button', { name: 'Create' }));
    expect(closed).not.toHaveBeenCalled();
    expect(screen.getByRole('alert')).toHaveTextContent('Names cannot contain');
    expect(pendingIn(top)).toEqual([]);
    expect(world.make).not.toHaveBeenCalled();
});

/*
 * The dialog has closed by the time the server answers. If the device locked or signed out
 * meanwhile, the answer says nothing (no folder path in a toast over the lock screen) and changes
 * nothing on screen; the pending rows still go.
 */
test.each([
    [
        'refused',
        (_answer: (nodes: DriveNode[]) => void, refuse: (error: Error) => void) =>
            refuse(new Error('Your storage is full.')),
    ],
    ['made', (answer: (nodes: DriveNode[]) => void) => answer([folder('r', 'Reports', 'top')])],
])(
    'a create %s after its session ended says nothing and draws nothing',
    async (_outcome, settle) => {
        let answer!: (nodes: DriveNode[]) => void;
        let refuse!: (error: Error) => void;
        world.make = () =>
            new Promise((resolve, reject) => {
                answer = resolve;
                refuse = reject;
            });
        const { client } = show();
        await userEvent.type(screen.getByLabelText('Name'), 'Reports');
        await userEvent.click(screen.getByRole('button', { name: 'Create' }));
        expect(pendingIn(top)).toEqual(['Reports']);
        world.session++;
        settle(answer, refuse);
        await vi.waitFor(() => expect(pendingIn(top)).toEqual([]));
        expect(world.toasts).toEqual([]);
        expect(listed(client)).toEqual([]);
    },
);
