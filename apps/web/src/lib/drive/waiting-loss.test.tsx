import { MAX_WAITING_LINKS } from '@hushos/drive/protocol';
import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { beforeEach, expect, test, vi } from 'vitest';
import {
    useWaitingLoss,
    waitingInFamily,
    waitingInMyTrash,
    waitingWithAccount,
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
    members: {} as Record<string, { state: string }[]>,
}));
vi.mock('@/lib/drive/drive', () => ({
    driveKeys: { all: ['drive'], trash: ['drive', 'trash'] },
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
    GroupApiError: class extends Error {},
    groupsApi: {
        spaces: async () => ({ spaces: server.spaces }),
        group: async (groupId: string) => ({ members: server.members[groupId] }),
    },
}));

/* The latest of them came in the second there are files. */
const until = (files: number) => `2026-12-30T09:00:0${files}.123456Z`;
const link = (workspaceId: string, trashed: string[], files: number) =>
    ({
        linkId: `${workspaceId}-${files}`,
        workspaceId,
        trashed,
        files,
        until: until(files),
    }) as unknown as WaitingCount;
const known = (...told: [string, number][]) => ({
    state: 'known',
    files: told.reduce((sum, [, files]) => sum + files, 0),
    told: told.map(([at, files]) => ({
        linkId: `${at}-${files}`,
        files,
        until: until(files),
    })),
});
let client: QueryClient;
beforeEach(() => {
    Object.assign(server, { waiting: [], down: false, addLinks: true, spaces: [] });
    client = new QueryClient({ defaultOptions: { queries: { retryDelay: 1 } } });
});
const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
);
const ask = (goes?: (link: WaitingCount) => boolean) =>
    renderHook(({ open }: { open: boolean }) => useWaitingLoss(open, goes).loss, {
        initialProps: { open: true },
        wrapper,
    });

test('asked anew each time the question opens: what came since is in it', async () => {
    server.waiting = [link('mine', ['summer'], 2), link('mine', ['trips'], 5)];
    const { result, rerender } = ask(({ trashed }) => trashed.includes('summer'));
    expect(result.current).toEqual({ state: 'asking' });
    await waitFor(() => expect(result.current).toEqual(known(['mine', 2])));
    rerender({ open: false });
    // It closes with what it said.
    expect(result.current).toEqual(known(['mine', 2]));
    server.waiting = [link('mine', ['summer'], 3)];
    rerender({ open: true });
    expect(result.current).toEqual({ state: 'asking' });
    await waitFor(() => expect(result.current).toEqual(known(['mine', 3])));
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
        await waitFor(() => expect(result.current).toEqual(known(['mine', 4])));
        unmount();
    }
});

test('refused, it reads the lists again, and only then asks with the new number and what went before', async () => {
    let done = () => {};
    const listed = vi.fn(async () => {});
    const { result } = renderHook(
        () => {
            useQuery({ queryKey: ['drive', 'trash'], queryFn: async () => (await listed(), 0) });
            return useWaitingLoss(true);
        },
        { wrapper },
    );
    await waitFor(() => expect(result.current.loss).toEqual(known()));
    listed.mockImplementation(() => new Promise<void>((resolve) => (done = resolve)));
    const now = known(['mine', 3]);
    const error = Object.assign(new Error(), {
        code: 'files-waiting',
        data: { waiting: now.told },
    });
    let answer: Promise<boolean>;
    act(() => void (answer = result.current.refused(error, 120)));
    await waitFor(() => expect(listed).toHaveBeenCalledTimes(2));
    expect(result.current.loss).toEqual(known());
    await act(async () => {
        done();
        expect(await answer).toBe(true);
    });
    expect(result.current.loss).toEqual({ ...now, again: { since: false, gone: 120 } });
    expect(await result.current.refused(new Error('Offline.'))).toBe(false);
});

test('from more links than one delete can name, nothing can be answered', async () => {
    server.waiting = Array.from({ length: MAX_WAITING_LINKS + 1 }, (_, n) => ({
        ...link('mine', [], 1),
        linkId: `${n}`,
    }));
    const { result } = ask();
    await waitFor(() => expect(result.current).toEqual({ state: 'many' }));
});

test('a server without such links has none that wait', async () => {
    server.addLinks = false;
    server.down = true;
    const { result } = ask();
    await waitFor(() => expect(result.current).toEqual(known()));
});

test('emptying her own Trash counts all that is in it, and nothing of a family’s', async () => {
    const [mine, theirs] = [link('mine', ['summer'], 2), link('family', ['house'], 5)];
    server.waiting = [mine, theirs, link('mine', [], 7)];
    expect(await waitingInMyTrash(client)).toEqual([mine]);
});

test('an account takes a family’s folders along only where nobody else is in it', async () => {
    const [mine, house] = [link('mine', [], 4), link('house', [], 1)];
    server.waiting = [mine, house];
    server.spaces = [
        { space: { kind: 'personal' }, areas: [{ workspaceId: 'mine' }] },
        { space: { kind: 'group', groupId: 'lees' }, areas: [{ workspaceId: 'house' }] },
    ];
    server.members.lees = [{ state: 'active' }, { state: 'left' }];
    expect(await waitingWithAccount()).toEqual([mine, house]);
    server.members.lees.push({ state: 'active' });
    expect(await waitingWithAccount()).toEqual([mine]);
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
