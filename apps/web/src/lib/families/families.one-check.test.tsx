import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import type { GroupContext } from '@/lib/groups/context';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

/*
 * A reload in a family's folder: the app-wide pass is checking the family already, so the page
 * takes that answer rather than asking the same again after it (useFamilySync). Never one that
 * could show the family as it was before a change, or after the server refused this person.
 */
type After = (groupId: string, result: unknown) => void;
type Result = { status: string; view?: { rosterVersion: number }; [key: string]: unknown };
const world = vi.hoisted(() => ({
    /* The app-wide pass's answer, given when the test says so. */
    pass: null as unknown as { promise: Promise<Result>; resolve: (result: Result) => void },
    /* What the pass still asks once it is through with this family. */
    rest: Promise.resolve() as Promise<unknown>,
    /* The answer to a check the page makes itself, and how many it made. */
    own: null as unknown as Result,
    asked: 0,
    /* How often a key change's walk and what is due were started. */
    started: 0,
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
    // As the real ones: each family's result told as it is judged.
    syncAll: async (_ctx: unknown, _groups: unknown, after: After) => {
        const { familySynced } = await import('./families-keys');
        const result = await world.pass.promise;
        familySynced('g1', result as never);
        after('g1', result);
        await world.rest;
        return new Map([['g1', result]]);
    },
    checkGroup: async () => {
        const { familySynced } = await import('./families-keys');
        world.asked++;
        familySynced('g1', world.own as never);
        return world.own;
    },
}));
vi.mock('@/lib/families/family-work', () => ({
    startFamilyWork: () => {
        world.started++;
    },
}));
vi.mock('@/lib/families/spaces', () => ({ openForSearch: () => {} }));
const { familiesSyncQueryOptions, useFamilySync } = await import('./families');
const { familySynced, forgetWords, onFamilySynced, standing } = await import('./families-keys');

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
    world.rest = Promise.resolve();
    world.own = accepted(3, 'the page’s own');
    world.asked = 0;
    world.started = 0;
    forgetWords();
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
    await vi.waitFor(() => expect(world.started).toBe(1));
    expect(heard).toEqual([answer]);
    stop();
    // The family page shows the pass's notices beside the page's own: not the same one twice.
    expect(page.result.current.data!.notices).toEqual([]);
});

test.each([
    ['the server refused this person', { status: 'wiped' }],
    ['the pass got no answer', { status: 'failed', error: 'offline', unanswered: true }],
    ['it saw an older member list than the page knows of', accepted(2, 'the pass')],
])('the page checks for itself when %s', async (_why, answer) => {
    const page = opened();
    world.pass.resolve(answer);
    await waitFor(() => expect(page.result.current.data).toBeDefined());
    expect(page.result.current.data!.result).toBe(world.own);
    expect(world.asked).toBe(1);
    await vi.waitFor(() => expect(world.started).toBeGreaterThan(0));
});

test.each([
    ['before the page opened', true],
    ['while the page waited', false],
])(
    'a check that found this person removed %s is never undone by what a pass accepted before it',
    async (_when, early) => {
        // The pass is through with this family, and goes on with the next one.
        let done = () => {};
        world.rest = new Promise<void>((resolve) => (done = resolve));
        void client.prefetchQuery(familiesSyncQueryOptions('u1'));
        world.pass.resolve(accepted(3, 'the pass'));
        await vi.waitFor(() => expect(standing('g1')).not.toBeNull());
        // An upload's own check of the family meanwhile.
        const removed = () => act(async () => familySynced('g1', { status: 'wiped' }));
        if (early) await removed();
        const page = opened();
        await waitFor(() => expect(page.result.current.fetchStatus).toBe('fetching'));
        if (!early) await removed();
        world.own = { status: 'wiped' };
        expect(world.asked).toBe(0);
        done();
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
