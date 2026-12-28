import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import type { GroupContext } from '@/lib/groups/context';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

/*
 * A reload in a family's folder: the app-wide pass is checking the family already, so the page
 * takes that answer rather than asking the same again after it (useFamilySync). Never one that
 * could show the family as it was before a change, or after the server refused this person.
 */
type Result = { status: string; view?: { rosterVersion: number }; [key: string]: unknown };
const world = vi.hoisted(() => ({
    /* The app-wide pass's answer, given when the test says so. */
    pass: null as unknown as { promise: Promise<Result>; resolve: (result: Result) => void },
    /* The answer to a check the page makes itself, and how many it made. */
    own: null as unknown as Result,
    asked: 0,
    /* The answers a key change's walk and what is due were started for. */
    started: [] as unknown[],
}));
vi.mock('@/lib/auth/auth-view', () => ({
    useAuthView: (select: (state: { unlockedUserId: string }) => unknown) =>
        select({ unlockedUserId: 'u1' }),
}));
vi.mock('@/lib/groups/client', () => ({
    groupContext: () => ({
        api: { listGroups: async () => ({ groups: [{ id: 'g1', state: 'active', roles: [] }] }) },
    }),
}));
vi.mock('@/lib/groups/outbox', () => ({
    dropHeldBack: async () => [],
    resumeOutbox: async () => ({ notices: [] }),
}));
vi.mock('@/lib/groups/sync', () => ({
    listFamilies: async (ctx: GroupContext) => (await ctx.api.listGroups()).groups,
    syncAll: async () => new Map([['g1', await world.pass.promise]]),
    syncGroup: async () => {
        world.asked++;
        return world.own;
    },
}));
vi.mock('@/lib/families/family-work', () => ({
    startFamilyWork: (_user: string, _group: string, result: unknown) =>
        void world.started.push(result),
}));
vi.mock('@/lib/families/spaces', () => ({ openForSearch: () => {} }));
const { familiesSyncQueryOptions, useFamilySync } = await import('./families');
const { familySynced, onFamilySynced } = await import('./families-keys');

const accepted = (rosterVersion: number, by: string): Result => ({
    status: 'accepted',
    view: { rosterVersion },
    areas: [{ workspaceId: 'w1', name: by, view: { rotation: null } }],
    notices: [{ kind: 'record-reset', groupId: 'g1' }],
});
const summary = { id: 'g1', state: 'active', rosterVersion: 3, roles: [] } as never;

let client: QueryClient;
const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
);
/* A page of the family opened while the pass runs. */
function opened() {
    void client.prefetchQuery(familiesSyncQueryOptions('u1'));
    return renderHook(() => useFamilySync('u1', 'g1', summary), { wrapper });
}

beforeEach(() => {
    let resolve!: (result: Result) => void;
    const promise = new Promise<Result>((done) => (resolve = done));
    world.pass = { promise, resolve };
    world.own = accepted(3, 'the page’s own');
    world.asked = 0;
    world.started = [];
    client = new QueryClient();
});
afterEach(() => client.clear());

test('a page opened during the pass shows the pass’s answer, without a check of its own', async () => {
    const heard: unknown[] = [];
    const stop = onFamilySynced((_groupId, checked) => void heard.push(checked));
    const page = opened();
    const answer = accepted(3, 'the pass');
    world.pass.resolve(answer);
    await waitFor(() => expect(page.result.current.data).toBeDefined());
    expect(page.result.current.data!.result).toMatchObject({ areas: [{ name: 'the pass' }] });
    expect(world.asked).toBe(0);
    // Said to the folders' clients, and what is due started, by the pass alone.
    await vi.waitFor(() => expect(world.started).toEqual([answer]));
    expect(heard).toEqual([answer]);
    stop();
    // The family page shows the pass's notices beside the page's own: not the same one twice.
    expect(page.result.current.data!.notices).toEqual([]);
});

test.each([
    ['the server refused this person', { status: 'wiped' }],
    ['the pass got no answer', { status: 'failed', error: 'offline' }],
    ['it saw an older member list than the page knows of', accepted(2, 'the pass')],
])('the page checks for itself when %s', async (_why, answer) => {
    const page = opened();
    world.pass.resolve(answer);
    await waitFor(() => expect(page.result.current.data).toBeDefined());
    expect(page.result.current.data!.result).toBe(world.own);
    expect(world.asked).toBe(1);
    await vi.waitFor(() => expect(world.started).toContain(world.own));
});

test.each([
    ['before the page opened', true],
    ['while the page waited', false],
])(
    'a check that found this person removed %s is never undone by a pass that asked before it',
    async (_when, early) => {
        void client.prefetchQuery(familiesSyncQueryOptions('u1'));
        // An upload's own check of the family, after the pass had its answer and before it is given.
        const removed = () => familySynced('g1', { status: 'wiped' });
        if (early) removed();
        const page = opened();
        await waitFor(() => expect(page.result.current.fetchStatus).toBe('fetching'));
        if (!early) removed();
        world.own = { status: 'wiped' };
        world.pass.resolve(accepted(3, 'the pass'));
        await waitFor(() => expect(page.result.current.data).toBeDefined());
        expect(page.result.current.data!.result).toEqual({ status: 'wiped' });
        expect(world.asked).toBe(1);
    },
);

test('a check asked for after a change never takes the answer of a pass already running', async () => {
    world.pass.resolve(accepted(3, 'the pass'));
    const page = opened();
    await waitFor(() => expect(page.result.current.data).toBeDefined());
    // The next pass looks before the change and is still running when the page asks again.
    world.pass = { promise: new Promise(() => {}), resolve: () => {} };
    void client.refetchQueries({ queryKey: familiesSyncQueryOptions('u1').queryKey });
    world.own = accepted(3, 'after the change');
    void page.result.current.refetch();
    await waitFor(() =>
        expect(page.result.current.data!.result).toMatchObject({
            areas: [{ name: 'after the change' }],
        }),
    );
});

/* A page of the family opened from Home, after the pass has answered. */
async function openedAfter(answer: Result) {
    world.pass.resolve(answer);
    await client.prefetchQuery(familiesSyncQueryOptions('u1'));
    return () => renderHook(() => useFamilySync('u1', 'g1', summary), { wrapper });
}

test('a page opened after the pass draws from its answer alone until its own check lands', async () => {
    const open = await openedAfter(accepted(3, 'the pass'));
    const page = open();
    // On the first render: nothing is waited for.
    expect(page.result.current.data).toMatchObject({
        result: { areas: [{ name: 'the pass' }] },
        notices: [],
    });
    // Said, so the pages offer nothing on it: not the family as this page checked it.
    expect(page.result.current.data!.fromPass).toBe(true);
    expect(page.result.current.isPlaceholderData).toBe(true);
    await waitFor(() => expect(page.result.current.data!.result).toEqual(world.own));
    expect(page.result.current.data!.fromPass).toBeUndefined();
    expect(page.result.current.isPlaceholderData).toBe(false);
    expect(world.asked).toBe(1);
});

test.each([
    ['another check has found this person removed since', accepted(3, 'the pass'), true],
    ['it saw an older member list than the page knows of', accepted(2, 'the pass'), false],
    ['it found this person removed', { status: 'wiped' }, false],
])('a page opened after the pass starts from nothing when %s', async (_why, answer, since) => {
    const open = await openedAfter(answer);
    if (since) familySynced('g1', { status: 'wiped' });
    const page = open();
    expect(page.result.current.data).toBeUndefined();
    await waitFor(() => expect(page.result.current.data?.result).toBe(world.own));
});
