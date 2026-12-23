import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { beforeEach, expect, test, vi } from 'vitest';
import {
    useWaitingLoss,
    waitingInFamily,
    waitingInMyTrash,
    type WaitingCount,
} from '@/lib/drive/waiting-loss';

/*
 * What strangers sent and Maya hasn't added goes with the folder she deletes. She is told how much, each
 * time she is asked, or that it couldn't be told, and never that it is nothing when it isn't known.
 */
const server = vi.hoisted(() => ({
    waiting: [] as unknown[],
    down: false,
    addLinks: true as boolean | null,
    spaces: [] as unknown[],
}));
vi.mock('@/lib/drive/drive', () => ({
    driveKeys: { all: ['drive'] },
    driveOpenQueryOptions: () => ({
        queryKey: ['open'],
        queryFn: async () => ({ workspaceId: 'mine' }),
    }),
    driveClient: {
        waitingCounts: async () => {
            if (server.down) throw new Error('No connection.');
            return server.waiting;
        },
    },
}));
vi.mock('@/lib/auth/auth-client', () => ({
    authClient: { store: { getState: () => ({ unlockedUserId: 'maya' }) } },
}));
vi.mock('@/lib/families/families-shell', () => ({
    capabilitiesQueryOptions: {
        queryKey: ['capabilities'],
        queryFn: async () => {
            if (server.addLinks === null) throw new Error('No connection.');
            return { addLinks: server.addLinks };
        },
    },
}));
vi.mock('@/lib/groups/api', () => ({
    groupsApi: { spaces: async () => ({ spaces: server.spaces }) },
}));

const link = (workspaceId: string, trashed: string[], files: number) =>
    ({ linkId: `link-${files}`, workspaceId, trashed, files }) as unknown as WaitingCount;
let client: QueryClient;
beforeEach(() => {
    Object.assign(server, { waiting: [], down: false, addLinks: true, spaces: [] });
    client = new QueryClient({ defaultOptions: { queries: { retryDelay: 1 } } });
});
const ask = (goes?: (link: WaitingCount) => boolean) =>
    renderHook(({ open }: { open: boolean }) => useWaitingLoss(open, goes), {
        initialProps: { open: true },
        wrapper: ({ children }: { children: ReactNode }) => (
            <QueryClientProvider client={client}>{children}</QueryClientProvider>
        ),
    });

test('asked anew each time the question opens: what came since is in it', async () => {
    server.waiting = [link('mine', ['summer'], 2), link('mine', ['trips'], 5)];
    const { result, rerender } = ask(({ trashed }) => trashed.includes('summer'));
    expect(result.current).toEqual({ state: 'asking' });
    await waitFor(() => expect(result.current).toEqual({ state: 'known', files: 2 }));
    rerender({ open: false });
    // It closes with what it said.
    expect(result.current).toEqual({ state: 'known', files: 2 });
    server.waiting = [link('mine', ['summer'], 3)];
    rerender({ open: true });
    expect(result.current).toEqual({ state: 'asking' });
    await waitFor(() => expect(result.current).toEqual({ state: 'known', files: 3 }));
});

test('not to be told is said, and tried again, whichever answer is missing', async () => {
    server.waiting = [link('mine', [], 4)];
    for (const [missing, back] of [
        [{ down: true }, { down: false }],
        [{ addLinks: null }, { addLinks: true }],
    ]) {
        Object.assign(server, missing);
        client.clear();
        const { result, unmount } = ask();
        await waitFor(() => expect(result.current.state).toBe('failed'));
        Object.assign(server, back);
        if (result.current.state === 'failed') result.current.again();
        await waitFor(() => expect(result.current).toEqual({ state: 'known', files: 4 }));
        unmount();
    }
});

test('a server without such links has none that wait', async () => {
    server.addLinks = false;
    server.down = true;
    const { result } = ask();
    await waitFor(() => expect(result.current).toEqual({ state: 'known', files: 0 }));
});

test('emptying her own Trash counts all that is in it, and nothing of a family’s', async () => {
    const [mine, theirs] = [link('mine', ['summer'], 2), link('family', ['house'], 5)];
    server.waiting = [mine, theirs, link('mine', [], 7)];
    expect(await waitingInMyTrash(client)).toEqual([mine]);
});

test('leaving a family counts what is in its folders by its own list, open here or not', async () => {
    const [house, photos] = [link('house', [], 1), link('photos', [], 2)];
    server.waiting = [house, link('mine', [], 4), photos, link('club', [], 8)];
    const family = (groupId: string, ...areas: string[]) => ({
        space: { kind: 'group', groupId },
        areas: areas.map((workspaceId) => ({ workspaceId })),
    });
    server.spaces = [
        { space: { kind: 'personal' }, areas: [{ workspaceId: 'mine' }] },
        family('lees', 'house', 'photos'),
        family('others', 'club'),
    ];
    expect(await waitingInFamily('lees')).toEqual([house, photos]);
});
