import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen, within } from '@testing-library/react';
import type { RosterFork } from '@hushos/crypto';
import type { ComponentType } from 'react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type * as FamiliesModule from '@/lib/families/families';
import type * as GroupsApiModule from '@/lib/groups/api';
import type { GroupContext } from '@/lib/groups/context';
import { createMemoryGroupStore, type GroupStore } from '@/lib/groups/store';
import { noDrafts } from '@/lib/groups/test-harness';

/*
 * The join page when the server shows this person another history of the
 * family than one their account or device already checked (they were in it
 * before, or a reload cut the join short). That the marks catch it is
 * join.test.ts's, against the real worker; here the worker's answer runs
 * through the real join.ts to the page: it has to stop there, warn with both
 * sides, keep nothing of the family, never read as joined, and never ask again
 * by itself, which would let a server retry until one answer passed. Kept
 * outside src/routes so TanStack does not take it for a route.
 */

const GROUP = 'a1a1a1a1-0000-4000-8000-000000000001';
const ME = 'b2b2b2b2-0000-4000-8000-000000000002';
const FORK: RosterFork = {
    status: 'fork',
    of: 'roster',
    version: 2,
    sides: [
        { digest: 'digest-checked-before', from: ['pin'], signerUserId: null },
        { digest: 'digest-served-now', from: ['served'], signerUserId: null },
    ],
};

const world = vi.hoisted(() => ({
    state: 'accepted' as 'accepted' | 'active',
    ctx: null as unknown,
    navigate: vi.fn(async (_to: unknown) => {}),
    toast: vi.fn((_toast: { title?: string }) => {}),
}));

vi.mock('@tanstack/react-router', () => ({
    createFileRoute: () => (options: object) => ({
        ...options,
        useParams: () => ({ groupId: GROUP }),
    }),
    Link: () => null,
    useNavigate: () => world.navigate,
}));
vi.mock('@/components/drive/drive-shell', () => ({ useDrive: () => ({ userId: ME }) }));
vi.mock('@/components/shared/page-header', () => ({
    PageHeader: ({ title }: { title: string }) => <h1>{title}</h1>,
}));
vi.mock('@/components/ui/toast', () => ({ toast: { add: world.toast } }));
vi.mock('@/lib/platform/sounds', () => ({ cue: vi.fn() }));
vi.mock('@/lib/groups/api', async (original) => ({
    ...(await original<typeof GroupsApiModule>()),
    groupsApi: {
        listGroups: async () => ({
            groups: [{ id: GROUP, name: 'Lindqvist', state: world.state }],
        }),
        group: async () => ({
            members: [{ name: 'Maya Lindqvist', state: 'active', roles: ['members'] }],
        }),
    },
}));
vi.mock('@/lib/families/families', async (original) => ({
    ...(await original<typeof FamiliesModule>()),
    familyContext: () => world.ctx,
}));

const { groupsApi } = await import('@/lib/groups/api');
const { Route } = await import('@/routes/_authenticated/app/_drive/families/$groupId/join');
const JoinFamily = (Route as unknown as { component: ComponentType }).component;

let store: GroupStore;
let rpc: ReturnType<typeof vi.fn<(operation: string) => Promise<unknown>>>;

beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    world.state = 'accepted';
    world.navigate.mockClear();
    world.toast.mockClear();
    store = createMemoryGroupStore();
    rpc = vi.fn(async (operation: string) => {
        if (operation === 'groupForget') return { guard: null };
        if (operation === 'groupJoinFirstUse' || operation === 'groupAccept')
            return { status: 'fork', fork: FORK };
        throw new Error(`Not expected here: ${operation}`);
    });
    world.ctx = {
        userId: ME,
        api: {
            listGroups: groupsApi.listGroups,
            rosters: async () => ({
                rosters: [],
                successions: [],
                firstKeys: {},
                signerKeys: {},
                head: {},
                next: null,
            }),
        },
        rpc,
        store,
        settings: { read: async () => ({ settings: {}, version: 1 }), write: async () => true },
        guard: { read: async () => null, keep: async (_groupId: string, pin: unknown) => pin },
        lock: (_groupId: string, work: () => Promise<unknown>) => work(),
        drafts: noDrafts,
        now: () => new Date('2026-12-22T00:00:00.000Z'),
    } as unknown as GroupContext;
});
afterEach(() => vi.useRealTimers());

function open() {
    render(
        <QueryClientProvider
            client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
        >
            <JoinFamily />
        </QueryClientProvider>,
    );
}
const asked = (operation: string) => rpc.mock.calls.filter(([at]) => at === operation).length;

async function expectStopped() {
    const warning = await screen.findByRole('alert');
    expect(within(warning).getByText('Lindqvist looks different on this device')).toBeVisible();
    // Both sides, each with where it came from, for whoever compares them.
    for (const [from, digest] of [
        ['From your account’s earlier check', 'digest-checked-before'],
        ['From what the server shows now', 'digest-served-now'],
    ])
        expect(within(warning).getByText(from!).nextElementSibling).toHaveTextContent(digest!);
    // Nothing says they are in, still waiting, or can press on.
    expect(screen.queryByText(/Waiting/)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
    // It stays so: the server isn't asked again for a history that would pass.
    const calls = rpc.mock.calls.length;
    await act(() => vi.advanceTimersByTimeAsync(30_000));
    expect(rpc.mock.calls.length).toBe(calls);
    expect(screen.getByRole('alert')).toBe(warning);
    expect(world.navigate).not.toHaveBeenCalled();
    expect(world.toast).not.toHaveBeenCalled();
    expect(await store.chain(ME, GROUP)).toBeNull();
}

test('let in while waiting, over another history than one checked before: the wait ends in the warning, not in the family', async () => {
    open();
    expect(await screen.findByRole('heading', { name: 'Waiting for Maya' })).toBeVisible();
    expect(asked('groupJoinFirstUse')).toBe(0);
    world.state = 'active';
    await act(() => vi.advanceTimersByTimeAsync(3_500));
    await expectStopped();
    expect(await store.join(ME, GROUP)).toBeNull();
});

test('a join cut short by a reload, then shown another history: warned, and never joined on first use over it', async () => {
    world.state = 'active';
    await store.putJoin({ userId: ME, groupId: GROUP, envelope: 'joins-record' });
    open();
    await expectStopped();
    expect(asked('groupAccept')).toBe(1);
    expect(asked('groupJoinFirstUse')).toBe(0);
    // What this device checked is still there to hold the next answer to.
    expect(await store.join(ME, GROUP)).toMatchObject({ envelope: 'joins-record' });
});
