import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { beforeEach, expect, test, vi } from 'vitest';

/*
 * A family check that fails keeps the family's last state on screen, so its Trash still lists rows
 * the last check called writable. Nothing may be deleted for everyone on that: each way a check can
 * fail has to reach the run that asks before it sends (lib/drive/trash-place.ts), through the app's
 * own registry and the family folders' own listener.
 */
const world = vi.hoisted(() => ({
    sync: (): unknown => ({}),
    list: (): unknown => ({ groups: [] }),
    sent: [] as string[],
}));
vi.mock('@/lib/auth/auth-view', () => ({
    useAuthView: (select: (state: { unlockedUserId: string }) => unknown) =>
        select({ unlockedUserId: 'u1' }),
}));
vi.mock('@/lib/account/device-session', () => ({
    deviceSession: { open: () => true, generation: () => 0, unlocks: () => 0 },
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
vi.mock('@/lib/groups/sync', () => ({
    syncGroup: async () => world.sync(),
    syncLocked: async () => world.sync(),
    // As the real one: one family's failure is its own result.
    syncAll: async (_ctx: unknown, groups: { id: string }[]) =>
        new Map(
            await Promise.all(
                groups.map(async ({ id }) => {
                    try {
                        return [id, await world.sync()] as const;
                    } catch (error) {
                        return [id, { status: 'failed', error: String(error) }] as const;
                    }
                }),
            ),
        ),
}));
vi.mock('@/lib/families/family-work', () => ({ startFamilyWork: () => {} }));
const { beginTrash, registerSpace } = await import('@/lib/drive/drive');
await import('./spaces');
const { syncFamilies, useFamilySync } = await import('./families');

const accepted = () => ({
    status: 'accepted',
    areas: [{ workspaceId: 'ws', name: 'Photos', view: { rotation: null } }],
    notices: [],
});
const offline = () => {
    throw new Error('offline');
};
const item = { node: { id: 'a', workspaceId: 'ws', parentId: 'root' }, ancestors: [] } as never;
const remove = async () => (await beginTrash('g1').purge([item])).gone;

beforeEach(() => {
    world.sent = [];
    world.sync = accepted;
    world.list = () => ({ groups: [{ id: 'g1', state: 'left', roles: [] }] });
    registerSpace('ws', {
        groupId: 'g1',
        client: {
            close() {},
            knows: () => false,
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
    expect(await remove()).toEqual(['a']);
    world.sync = offline;
    await syncFamilies('u1');
    expect(await remove()).toEqual([]);
    world.sync = accepted;
    await syncFamilies('u1');
    expect(await remove()).toEqual(['a']);
    world.list = offline;
    await expect(syncFamilies('u1')).rejects.toThrow('offline');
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
    expect(await remove()).toEqual(['a']);
    world.sync = offline;
    await client.refetchQueries();
    expect(client.getQueryCache().getAll()[0]!.state.status).toBe('error');
    expect(hook.result.current.data?.result.status).toBe('accepted');
    expect(await remove()).toEqual([]);
    hook.unmount();
    client.clear();
}, 20_000);
