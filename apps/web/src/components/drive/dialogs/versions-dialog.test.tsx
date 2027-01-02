import type { DriveNode } from '@hushos/drive/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, expect, test, vi } from 'vitest';

/* A file with an earlier version, and a sign-out that starts in another tab while its dialog is open. */
const world = vi.hoisted(() => {
    const day = '2026-12-01T10:00:00.000Z';
    const version = (id: string, current: boolean) => ({
        id,
        current,
        createdAt: day,
        readyAt: day,
        supersededAt: current ? null : day,
        objectStatus: 'ready',
        content: null,
        integrity: null,
        mayDelete: true,
    });
    /* The file's versions, newest first: the current one, then the one it replaced. */
    const history = (current: string, earlier: string) => async () => [
        version(current, true),
        version(earlier, false),
    ];
    return {
        signedIn: true,
        sent: [] as string[],
        listed: 0,
        said: [] as string[],
        answer: () => {},
        downloaded: [] as unknown[],
        history,
        /* What the server answers a listing with. */
        list: history('v2', 'v1') as () => Promise<unknown[]>,
    };
});
vi.mock('@/lib/account/device-session', () => ({ sessionNow: () => () => world.signedIn }));
vi.mock('@/components/ui/toast', () => ({
    toast: { add: ({ title }: { title: string }) => world.said.push(title) },
}));
/* The viewer, for what it says above the version it shows. */
vi.mock('@/components/drive/viewers/preview', () => ({
    Preview: ({ current, version }: { current: unknown; version?: { banner: string } }) =>
        current ? <p>{version?.banner}</p> : null,
}));
vi.mock('@/components/drive/file-mark', () => ({ FileMark: () => null }));
/* A server that keeps one earlier version, which this dialog is for. */
vi.mock('@/lib/families/families-shell', () => ({
    capabilitiesQueryOptions: {
        queryKey: ['capabilities'],
        queryFn: async () => ({}),
        initialData: {},
    },
}));
vi.mock('@/components/drive/dialogs/version-history', () => ({ VersionHistory: () => null }));
vi.mock('@/lib/drive/transfers/downloads', () => ({
    downloadAsShown: (node: unknown) => world.downloaded.push(node),
}));
vi.mock('@/lib/platform/sounds', () => ({ cue: () => {} }));
vi.mock('@/lib/drive/drive', () => {
    const send = (what: string) => async (_node: unknown, id: string) => {
        world.sent.push(`${what} ${id}`);
        await new Promise<void>((resolve) => (world.answer = resolve));
    };
    const client = {
        versions: async () => {
            world.listed++;
            return world.list();
        },
        discardVersion: send('delete'),
        restoreVersion: send('restore'),
    };
    return {
        clientFor: () => client,
        writableClientFor: () => client,
        driveError: String,
        driveKeys: { versions: (id: string) => ['versions', id] },
        formatBytes: String,
        formatDay: String,
        formatTime: String,
        formatWhen: String,
        invalidateFolders: async () => {},
    };
});
const { VersionsDialog } = await import('./versions-dialog');

beforeEach(() =>
    Object.assign(world, {
        signedIn: true,
        sent: [],
        listed: 0,
        said: [],
        list: world.history('v2', 'v1'),
    }),
);

const payroll = { id: 'f', name: 'Payroll.xlsx', parentId: 'p', workspaceId: 'w' } as DriveNode;
/* The dialog opened, on a query client that outlives it as the app's does. */
function opened(queryClient: QueryClient) {
    return render(
        <QueryClientProvider client={queryClient}>
            <VersionsDialog node={payroll} open onOpenChange={() => {}} />
        </QueryClientProvider>,
    );
}

async function deleting() {
    const user = userEvent.setup();
    render(
        <QueryClientProvider client={new QueryClient()}>
            <VersionsDialog
                node={
                    { id: 'f', name: 'Payroll.xlsx', parentId: 'p', workspaceId: 'w' } as DriveNode
                }
                open
                onOpenChange={() => {}}
            />
        </QueryClientProvider>,
    );
    await user.click(await screen.findByRole('button', { name: 'Delete earlier version' }));
    return () => user.click(screen.getByRole('button', { name: 'Delete version' }));
}

test('an earlier version is downloaded with what was found of it, not of the version there is now', async () => {
    const [now, before] = await world.history('v2', 'v1')();
    world.list = async () => [now, { ...before, integrity: 'unsigned', rekeyed: null }];
    const integrity = { metadata: 'verified', version: 'verified' };
    render(
        <QueryClientProvider client={new QueryClient()}>
            <VersionsDialog
                node={{ ...payroll, integrity } as DriveNode}
                open
                onOpenChange={() => {}}
            />
        </QueryClientProvider>,
    );
    await userEvent.click(await screen.findByRole('button', { name: 'Download earlier version' }));
    expect(world.downloaded).toMatchObject([
        { currentVersion: { id: 'v1' }, integrity: { version: 'unsigned' } },
    ]);
});

test('confirmed once a sign-out has started: nothing is deleted', async () => {
    const confirm = await deleting();
    world.signedIn = false;
    await confirm();
    expect(world.sent).toEqual([]);
});

test('an answer that comes after a sign-out starts names no file and asks for nothing more', async () => {
    const confirm = await deleting();
    await confirm();
    expect(world.sent).toEqual(['delete v1']);
    world.signedIn = false;
    world.answer();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(world.said).toEqual([]);
    expect(world.listed).toBe(1);
});

test('opened again when the file has changed and its list fails: nothing is offered on the old one', async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const first = opened(queryClient);
    await screen.findByRole('button', { name: 'Delete earlier version' });
    first.unmount();
    world.list = async () => {
        throw new Error('The server could not be reached.');
    };
    opened(queryClient);
    await screen.findByText(/could not be reached/);
    expect(screen.queryByRole('button', { name: 'Delete earlier version' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Download earlier version' })).toBeNull();
});

test('a list asked for by an earlier opening and answered after this one opened is not acted on', async () => {
    const user = userEvent.setup();
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    // The first opening's request is still on its way when the dialog closes.
    let answerOld!: () => void;
    world.list = () =>
        new Promise(
            (resolve) => (answerOld = () => void world.history('v2', 'v1')().then(resolve)),
        );
    opened(queryClient).unmount();
    // Meanwhile a save made v3 current, and v2 the earlier version.
    world.list = world.history('v3', 'v2');
    opened(queryClient);
    answerOld();
    await user.click(await screen.findByRole('button', { name: 'Delete earlier version' }));
    await user.click(screen.getByRole('button', { name: 'Delete version' }));
    expect(world.sent).toEqual(['delete v2']);
});

test('a version this person may not delete is there to restore, and offers no Delete', async () => {
    const own = world.list;
    world.list = async () =>
        (await own()).map((version) => ({ ...(version as object), mayDelete: false }));
    opened(new QueryClient());
    expect(await screen.findByRole('button', { name: 'Restore earlier version' })).toBeEnabled();
    expect(screen.queryByRole('button', { name: 'Delete earlier version' })).toBeNull();
});

test('after a restore, when the other was replaced and its days left are its own, not the restored one’s', async () => {
    const user = userEvent.setup();
    const ago = (days: number) => new Date(Date.now() - days * 86_400_000 - 60_000).toISOString();
    const listed = await world.list();
    const replaced = ago(2);
    world.list = async () => [
        // Restored: it landed 25 days ago, and took the other's place 2 days ago.
        { ...(listed[0] as object), createdAt: ago(25), readyAt: ago(25) },
        { ...(listed[1] as object), createdAt: ago(10), readyAt: ago(10), supersededAt: replaced },
    ];
    opened(new QueryClient());
    expect(await screen.findByText(/deleted in 28 days/)).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'Preview earlier version' }));
    expect(screen.getByText(`Replaced on ${replaced}; it stays 28 more days.`)).toBeVisible();
});
