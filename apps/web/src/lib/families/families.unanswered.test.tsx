import 'fake-indexeddb/auto';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import type { GroupContext } from '@/lib/groups/context';
import { noAnswer } from '@/lib/groups/test-harness';
import { beforeEach, expect, test, vi } from 'vitest';

/*
 * A family check that fails keeps the family's last state on screen, so its Trash still lists rows
 * the last check called writable. Nothing may be deleted for everyone on that: each way a check can
 * fail has to reach the run that asks before it sends (lib/drive/trash-place.ts), through the app's
 * own registry and the family folders' own listener.
 */
const world = vi.hoisted(() => ({
    sync: (): unknown => ({}),
    /* What is told once a check is through, before whoever asked goes on. */
    meanwhile: (_groupId: string) => {},
    list: (): unknown => ({ groups: [] }),
    sent: [] as string[],
}));
vi.mock('@/lib/auth/auth-view', () => ({
    useAuthView: (select: (state: { unlockedUserId: string }) => unknown) =>
        select({ unlockedUserId: 'u1' }),
}));
vi.mock('@/lib/account/device-session', () => ({
    deviceSession: {
        open: () => true,
        generation: () => 0,
        unlocks: () => 0,
        onSignedOut: () => {},
    },
    sessionNow: () => () => true,
}));
vi.mock('@/lib/groups/client', () => ({
    groupContext: () => ({ api: { listGroups: async () => world.list() } }),
    provideRotations: () => {},
}));
vi.mock('@/lib/groups/outbox', () => ({
    dropHeldBack: async () => [],
    resumeOutbox: async () => ({ notices: [] }),
    stageChange: async () => ({}),
}));
async function judged(groupId: string) {
    const { familySynced } = await import('./families-keys');
    const { failedSync } = await import('@/lib/groups/refused');
    try {
        const result = await world.sync();
        familySynced(groupId, result as never);
        world.meanwhile(groupId);
        return { result };
    } catch (error) {
        familySynced(groupId, failedSync(error));
        return { result: failedSync(error), error };
    }
}
vi.mock('@/lib/groups/sync', () => ({
    listFamilies: async (ctx: GroupContext) => (await ctx.api.listGroups()).groups,
    // As the real ones: what each family came to is told, and in a pass one's failure is its own.
    checkGroup: async (_ctx: unknown, groupId: string) => {
        const { result, error } = await judged(groupId);
        if (error) throw error;
        return result;
    },
    hearOtherTabs: async () => {},
    syncAll: async (
        _ctx: unknown,
        groups: { id: string }[],
        after: (groupId: string, result: unknown) => void,
    ) => {
        const out = new Map<string, unknown>();
        for (const { id } of groups) {
            const { result } = await judged(id);
            out.set(id, result);
            after(id, result);
        }
        return out;
    },
}));
vi.mock('@/lib/families/family-work', () => ({ startFamilyWork: () => {} }));
const { beginTrash, driveClient, registerSpace } = await import('@/lib/drive/drive');
await import('./spaces');
const { syncFamilies, useFamilySync } = await import('./families');
const { familyIndexOf } = await import('./family-index-state');

const accepted = () => ({
    status: 'accepted',
    areas: [{ workspaceId: 'ws', name: 'Photos', view: { rotation: null } }],
    notices: [],
});
const offline = () => {
    throw noAnswer();
};
const item = { node: { id: 'a', workspaceId: 'ws', parentId: 'root' }, ancestors: [] } as never;
const remove = async () => (await beginTrash('g1').purge([item])).gone;

beforeEach(() => {
    world.sent = [];
    world.sync = accepted;
    world.meanwhile = () => {};
    world.list = () => ({ groups: [{ id: 'g1', state: 'left', roles: [] }] });
    registerSpace('ws', {
        groupId: 'g1',
        client: {
            close() {},
            knows: () => false,
            awaitFeed: async () => false,
            purgeMany: async (_at: string, ids: string[]) => {
                world.sent.push(...ids);
                return { results: ids.map((id) => ({ id, status: 'purged' })) };
            },
        } as never,
        refuseWrite: () => null,
    });
});

test('the app-wide pass: one family’s failure, or no list of families at all, refuses until one is accepted', async () => {
    await syncFamilies('u1');
    expect(await remove()).toEqual(['ws:a']);
    world.sync = offline;
    await syncFamilies('u1');
    expect(await remove()).toEqual([]);
    world.sync = accepted;
    await syncFamilies('u1');
    expect(await remove()).toEqual(['ws:a']);
    world.list = offline;
    await expect(syncFamilies('u1')).rejects.toThrow('no answer');
    expect(await remove()).toEqual([]);
    expect(world.sent).toEqual(['a', 'a']);
}, 20_000);

test('a family page’s own check that fails keeps its data on screen and refuses', async () => {
    const client = new QueryClient();
    const hook = renderHook(
        () =>
            useFamilySync('u1', 'g1', {
                id: 'g1',
                state: 'left',
                rosterVersion: 1,
                roles: [],
            } as never),
        {
            wrapper: ({ children }: { children: ReactNode }) => (
                <QueryClientProvider client={client}>{children}</QueryClientProvider>
            ),
        },
    );
    await waitFor(() => expect(hook.result.current.data?.result.status).toBe('accepted'));
    expect(await remove()).toEqual(['ws:a']);
    world.sync = offline;
    await client.refetchQueries();
    expect(client.getQueryCache().getAll()[0]!.state.status).toBe('error');
    expect(hook.result.current.data?.result.status).toBe('accepted');
    expect(await remove()).toEqual([]);
    hook.unmount();
    client.clear();
}, 20_000);

/*
 * Home reads what this comes to: an older indexing that ends after the family was refused must not
 * say every folder is in, which would call someone with only family files a new account.
 */
test('an indexing that outlives its check says nothing once a later check refused the family', async () => {
    const state = vi.spyOn(driveClient, 'catalogueState', 'get');
    const at = (phase: string) =>
        state.mockReturnValue({ phase, pulled: 0, opened: 0, error: null } as never);
    const watching: ((state: never) => void)[] = [];
    vi.spyOn(driveClient, 'subscribeCatalogue').mockImplementation((listener) => {
        watching.push(listener as never);
        return () => {};
    });
    at('opening');
    world.list = () => ({ groups: [{ id: 'g2', state: 'active', roles: [], name: 'Holm' }] });
    world.sync = () => ({ status: 'accepted', areas: [], notices: [] });
    // Accepted, and its folders wait for this person's own files to be indexed.
    await syncFamilies('u1');
    expect(familyIndexOf('g2')).toMatchObject({ known: null, running: true });
    await vi.waitFor(() => expect(watching).toHaveLength(1));
    world.sync = () => ({ status: 'fork', notices: [] });
    await syncFamilies('u1');
    at('ready');
    expect(watching).toHaveLength(1);
    for (const watcher of watching) watcher({} as never);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(familyIndexOf('g2')).toMatchObject({ known: 'partial', running: false });
    // Accepted again, the indexing that belongs to that check is the one that counts.
    world.sync = () => ({ status: 'accepted', areas: [], notices: [] });
    await syncFamilies('u1');
    await waitFor(() => expect(familyIndexOf('g2').known).toBe('whole'));
});

test.each(['the app-wide pass', 'a page'])(
    'nor is one begun by a check that was closed since, for %s',
    async (who) => {
        const { familySynced } = await import('./families-keys');
        world.sync = () => ({
            status: 'accepted',
            areas: [],
            notices: [],
            view: { rosterVersion: 1 },
        });
        world.meanwhile = (groupId) => familySynced(groupId, { status: 'wiped' });
        const summary = { id: 'g3', state: 'active', roles: [], name: 'Holm', rosterVersion: 1 };
        world.list = () => ({ groups: [summary] });
        const client = new QueryClient();
        if (who === 'a page') {
            const page = renderHook(() => useFamilySync('u1', 'g3', summary as never), {
                wrapper: ({ children }: { children: ReactNode }) => (
                    <QueryClientProvider client={client}>{children}</QueryClientProvider>
                ),
            });
            await waitFor(() => expect(page.result.current.data?.result.status).toBe('wiped'));
            page.unmount();
        } else await syncFamilies('u1');
        expect(familyIndexOf('g3')).toMatchObject({ known: 'partial', running: false });
        client.clear();
    },
);
