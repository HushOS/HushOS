import { type QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook } from '@testing-library/react';
import { type ReactNode, useEffect } from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type * as GroupsClientModule from '@/lib/groups/client';
import { type GroupContext, groupWriteLock } from '@/lib/groups/context';
import type * as RemovalModule from '@/lib/groups/removal';
import type * as SyncModule from '@/lib/groups/sync';
import {
    AREA,
    GROUP,
    USER,
    harness,
    noAnswer,
    pinAt,
    refusal,
    withFolder,
} from '@/lib/groups/test-harness';
import { onThisDevice } from '@/lib/platform/no-answer';
import { appQueryClient } from '@/lib/platform/query-client';
import type * as SeeSharesModule from './see-shares';

/*
 * What a person sees of a family through whatever its checks come to: the family as it was accepted
 * last, with whatever is open in it, while they get no answer; nothing of it once one closes it, whichever
 * page, pass or tab that was, until the next that accepts it. The real check, folders, page state and
 * work in the background, over a server and a storage that answer as told.
 */
const world = vi.hoisted(() => ({
    ctx: {} as GroupContext,
    page: (ctx: unknown) => ctx,
    /* What the background work began: each step that asks the server or changes something. */
    works: (_step: string): unknown => undefined,
}));
vi.mock('@/lib/groups/client', async (original) => ({
    ...(await original<typeof GroupsClientModule>()),
    groupContext: () => world.ctx,
}));
vi.mock('@/lib/groups/sync', async (original) => {
    const real = await original<typeof SyncModule>();
    return {
        ...real,
        checkGroup: (ctx: GroupContext, ...asked: [string]) =>
            real.checkGroup(world.page(ctx) as GroupContext, ...asked),
    };
});
vi.mock('@/lib/groups/removal', async (original) => ({
    ...(await original<typeof RemovalModule>()),
    continueRemovals: async () => {
        await world.works('removals');
    },
    runDue: async () => {
        await world.works('due');
        return { needsCheck: [], done: [] };
    },
}));
vi.mock('./see-shares', async (original) => ({
    ...(await original<typeof SeeSharesModule>()),
    seeSharesWith: async () => {
        await world.works('shares');
    },
}));
const { authClient } = await import('@/lib/auth/auth-client');
const { closeSpaces, spaceEntries } = await import('@/lib/drive/drive');
const { FAMILY_NOT_ACCEPTED } = await import('@/lib/drive/space-registry');
const { syncGroup } = await import('@/lib/groups/sync');
const { familiesQueryOptions, familiesSyncQueryOptions, useFamilySync } =
    await import('./families');
const { familiesSyncAllKey, familyClosed, familyJudged, onFamilySynced, sessionNow, standing } =
    await import('./families-keys');
const { followFamily, openArea } = await import('./spaces');
await import('./family-work');
const { showDeviceFamily } = await import('./device-family-state');

type Answer = 'accepts' | 'removed' | 'forked' | 'refused' | 'silent' | 'odd';
/*
 * Who asks: the page in front, the app-wide pass, the pass about a family its list left out (whether it is
 * over, and nothing else), a change being sent, and another tab of the account.
 */
type Asker = 'page' | 'pass' | 'unlisted' | 'change' | 'elsewhere';
/* What a check came to: the last it was told, unless that it is over, which is final. */
type Told = { who: Asker; session: number; answer: Answer | null; version: number };

/* A server and a browser for one account in one family, with one folder. */
function family() {
    const h = harness({ head: 5 });
    h.settings.doc = { version: 2, contacts: {}, groups: { [GROUP]: pinAt(4) } };
    const { accepted, rosters } = withFolder(h, { id: 'top', parentKeyEpoch: 1 });
    const server = {
        answer: 'accepts' as Answer,
        /* The member list's version; the folder is named after it, so a page says which one it shows. */
        version: 5,
        /* Whether the family is on the account's list. */
        listed: true,
        /* The next check's answer is worked out now and reaches this browser later. */
        holds: false,
        held: null as (() => void) | null,
        hears: (_told: Told) => {},
        /* A pass got no list of families. */
        unlists: () => {},
        /* The checks this page made. */
        checks: 0,
        /* Turns at the family's lock asked for so far, and those not through yet. */
        turns: 0,
        waiting: 0,
    };
    /*
     * `chain`: the record kept can't be read, before anything is asked. `outbox`: nor what waits to be
     * sent. `folders`: can't be deleted, after an end.
     */
    const storage = { broken: null as 'chain' | 'outbox' | 'folders' | null };
    const busy = async () => {
        throw new Error('Device storage is busy in another tab.');
    };
    let asking: Told = { who: 'pass', session: 0, answer: null, version: 0 };
    let now = { answer: 'accepts' as Answer, version: 5 };
    let passAs: Asker = 'pass';
    const says = (told: { answer: Answer; version: number }) => {
        if (asking.answer !== 'removed') Object.assign(asking, told);
    };
    h.results.groupAccept = (input) => {
        if (now.answer === 'forked')
            return { status: 'fork', fork: { status: 'fork', of: 'roster', version: 5 } };
        if (now.answer === 'refused')
            throw Object.assign(new Error('This member list is not signed.'), {
                refusedChain: true,
            });
        if (now.answer === 'odd') throw new Error('Not understood.');
        h.server.head = now.version;
        return accepted(input);
    };
    (h.results as Record<string, unknown>).driveOpenNodes = () => ({
        nodes: [{ id: 'top', metadata: { name: `v${now.version}` } }],
    });
    Object.assign(h.ctx.api, {
        rosters: async (...at: Parameters<typeof rosters>) => {
            now = { answer: server.answer, version: server.version };
            if (server.holds) {
                server.holds = false;
                await new Promise<void>((resolve) => (server.held = resolve));
                server.held = null;
            }
            says(now);
            if (now.answer === 'silent') throw noAnswer();
            if (now.answer === 'removed') throw refusal(404, 'not-member');
            return rosters(...at);
        },
        listGroups: async () => {
            if (server.answer === 'silent') {
                server.unlists();
                throw noAnswer();
            }
            const group = {
                id: GROUP,
                name: 'Berg',
                state: 'active',
                roles: ['members'],
                rosterVersion: server.version,
            };
            passAs = server.listed ? 'pass' : 'unlisted';
            return { groups: server.listed ? [group] : [] };
        },
    });
    const { store, rpc } = h.ctx;
    const as = (who: Asker): GroupContext['lock'] => {
        const session = sessionNow;
        return (groupId, work) => {
            const began = session();
            const by = who === 'pass' ? passAs : who;
            server.turns++;
            server.waiting++;
            return groupWriteLock(groupId, () => {
                asking = { who: by, session: began, answer: null, version: 0 };
                return work().finally(() => server.hears(asking));
            }).finally(() => server.waiting--);
        };
    };
    const open = {
        ...h.ctx,
        store: onThisDevice({
            ...store,
            chain: async (...at: Parameters<typeof store.chain>) => {
                const record = await store.chain(...at);
                if (storage.broken !== 'chain' || !record) return record;
                says({ answer: 'silent', version: 0 });
                return busy();
            },
            outbox: (...at: Parameters<typeof store.outbox>) =>
                storage.broken === 'outbox' ? busy() : store.outbox(...at),
        }),
        forgetFolders: async () => (storage.broken === 'folders' ? busy() : undefined),
    };
    // This tab's, whose worker is locked with it.
    Object.assign(world.ctx, open, {
        lock: as('pass'),
        session: sessionNow,
        rpc: (async (...asked: Parameters<typeof rpc>) => {
            if (authClient.store.getState().unlockedUserId !== USER)
                throw new Error('Unlock your account first.');
            return rpc(...asked);
        }) as typeof rpc,
    });
    world.page = (ctx) => {
        server.checks++;
        return { ...(ctx as GroupContext), lock: as('page') };
    };
    const change = () => syncGroup({ ...world.ctx, lock: as('change') }, GROUP).catch(() => {});
    const elsewhere = () =>
        syncGroup({ ...open, lock: as('elsewhere'), session: undefined }, GROUP).catch(() => {});
    return { server, storage, change, elsewhere };
}

let client: QueryClient;
let f: ReturnType<typeof family>;
const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
);
const summary = (rosterVersion = f.server.version) =>
    ({ id: GROUP, state: 'active', rosterVersion, roles: ['members'], name: 'Berg' }) as never;
const open = (of = summary()) =>
    renderHook(
        (listed: never) => {
            const page = useFamilySync(USER, GROUP, listed);
            const result = page.data?.result;
            // As the family's pages do.
            useEffect(() => {
                if (result) followFamily(USER, GROUP);
            }, [result]);
            return page;
        },
        { wrapper, initialProps: of },
    );
type Page = ReturnType<typeof open>;
const shows = (page: Page) => {
    const result = page.result.current.data?.result;
    return result?.status === 'accepted' ? result.areas[0]!.name : (result?.status ?? 'nothing');
};
/* What was begun is through, but for a check whose answer is held. */
const settled = () =>
    act(async () => {
        for (let turn = 0, before = -1; turn < 4; turn++) {
            await new Promise((resolve) => setTimeout(resolve, 0));
            const { held, turns, waiting } = f.server;
            if (before !== turns || (waiting > 0 && !held)) turn = 0;
            before = turns;
        }
    });
const unlocked = (is: boolean) =>
    act(async () => {
        authClient.store.setState({ unlockedUserId: is ? USER : null });
        if (!is) closeSpaces();
    });
/* The next check of the page's own, through to its end. */
const check = async (page: Page, answer: Answer = f.server.answer) => {
    f.server.answer = answer;
    act(() => void page.result.current.refetch());
    await settled();
};
const pass = () =>
    client.fetchQuery({ ...familiesSyncQueryOptions(USER), staleTime: 0 }).catch(() => {});
const answers = async () => {
    f.server.held!();
    await settled();
};
/* Whether search and Recent read the family's folder. */
const searched = () => spaceEntries().some((entry) => entry.searchable);
/* Whether something may be moved to it, or changed in it. */
const taken = () =>
    openArea(USER, GROUP, { workspaceId: AREA }).then(
        () => true,
        (error: Error) => error.message !== FAMILY_NOT_ACCEPTED,
    );
/* What the background work began, and whether anything of it was begun for a family that was closed. */
let begun: string[];
let late: string[];
let works: (() => void)[];
let slowly: boolean;

beforeEach(async () => {
    vi.stubGlobal('fetch', async () => {
        throw new TypeError('Failed to fetch');
    });
    begun = [];
    late = [];
    works = [];
    slowly = false;
    world.works = (step) => {
        begun.push(step);
        if (!standing(GROUP)) late.push(step);
        if (slowly) return new Promise<void>((resolve) => works.push(resolve));
        return undefined;
    };
    f = family();
    client = appQueryClient();
    await unlocked(true);
});
afterEach(async () => {
    vi.useRealTimers();
    for (const go of works) go();
    f.server.held?.();
    await settled();
    await unlocked(false);
    client.clear();
    vi.unstubAllGlobals();
});
async function checked() {
    const page = open();
    await settled();
    expect(shows(page)).toBe('v5');
    return page;
}
/* Only the member list's version and the folder's name with it change. */
const moves = () => ++f.server.version;

describe('a check without an answer', () => {
    test('leaves the family as it was accepted last, for the page, the search and what is moved there', async () => {
        const page = await checked();
        await check(page, 'silent');
        expect(shows(page)).toBe('v5');
        expect(searched()).toBe(true);
        expect(await taken()).toBe(true);
        expect(page.result.current).toMatchObject({ isError: true, isPlaceholderData: false });
        moves();
        await check(page, 'accepts');
        expect(shows(page)).toBe('v6');
        expect(page.result.current.isError).toBe(false);
    });

    test('leaves it once the member list has moved on, and says the shown one is an earlier one', async () => {
        const page = await checked();
        f.server.answer = 'silent';
        moves();
        page.rerender(summary());
        await settled();
        expect(shows(page)).toBe('v5');
        // Nothing built from the earlier member list (a role change) is offered.
        expect(page.result.current).toMatchObject({ isError: true, isPlaceholderData: true });
        // The same while it is asked again, so nothing on the page comes and goes with each try.
        f.server.holds = true;
        await check(page, 'accepts');
        expect(page.result.current.fetchStatus).toBe('fetching');
        expect(shows(page)).toBe('v5');
        expect(page.result.current.isError).toBe(true);
        await answers();
        expect(shows(page)).toBe('v6');
        expect(page.result.current).toMatchObject({ isError: false, isPlaceholderData: false });
    });

    test('is made again by itself, and one that was answered isn’t, for or against', async () => {
        const page = await checked();
        for (const answer of ['accepts', 'forked', 'refused'] as const) {
            vi.useFakeTimers({ shouldAdvanceTime: true });
            await check(page, 'accepts');
            await check(page, 'silent');
            const before = f.server.checks;
            f.server.answer = answer;
            await act(() => vi.advanceTimersByTimeAsync(30_000));
            expect(f.server.checks).toBe(before + 1);
            await act(() => vi.advanceTimersByTimeAsync(5 * 60_000));
            expect(f.server.checks, answer).toBe(before + 1);
            vi.useRealTimers();
        }
    });

    test('isn’t made again once another check here has closed the family', async () => {
        for (const answer of ['removed', 'forked', 'refused'] as const) {
            const page = open();
            await check(page, 'accepts');
            vi.useFakeTimers({ shouldAdvanceTime: true });
            await check(page, 'silent');
            f.server.answer = answer;
            await act(() => f.change());
            await settled();
            expect(familyClosed(GROUP)).toBe(true);
            const { checks } = f.server;
            await act(() => vi.advanceTimersByTimeAsync(5 * 60_000));
            expect(f.server.checks, answer).toBe(checks);
            vi.useRealTimers();
            page.unmount();
        }
    });

    test('is also one that never came to be asked, for what waits to be sent couldn’t be read', async () => {
        const page = await checked();
        f.storage.broken = 'outbox';
        const { checks } = f.server;
        await check(page);
        expect(f.server.checks).toBe(checks);
        expect(shows(page)).toBe('v5');
        expect(page.result.current.isError).toBe(true);
        expect(searched()).toBe(true);
        expect(await taken()).toBe(true);
    });

    test('shows nothing of a family never accepted here, and doesn’t say it ended', async () => {
        f.server.answer = 'silent';
        const page = open();
        await settled();
        expect(shows(page)).toBe('nothing');
        expect(page.result.current.isError).toBe(true);
    });
});

describe('an answer that closes it', () => {
    test.each<[Answer, string]>([
        ['removed', 'wiped'],
        ['forked', 'fork'],
        ['refused', 'nothing'],
        ['odd', 'nothing'],
    ])('%s: closed everywhere, and no check without one opens it again', async (answer, shown) => {
        const page = await checked();
        await check(page, answer);
        const closed = async () => {
            expect(shows(page)).toBe(shown);
            expect(searched()).toBe(false);
            expect(await taken()).toBe(false);
        };
        await closed();
        if (shown === 'nothing') expect(page.result.current.error?.message).toMatch(/signed|under/);
        await check(page, 'silent');
        await closed();
        // Nor does a member list that moved on meanwhile, nor a page opened since.
        moves();
        page.rerender(summary());
        await settled();
        await closed();
        page.unmount();
        const again = open();
        await settled();
        expect(['nothing', shown]).toContain(shows(again));
        await check(again, 'accepts');
        expect(shows(again)).toBe('v6');
        expect(again.result.current.isError).toBe(false);
    });

    test('closes it whichever check here had it, though the page’s own was accepted last', async () => {
        const page = await checked();
        f.server.answer = 'forked';
        await act(() => f.change());
        await settled();
        expect(shows(page)).toBe('fork');
        expect(searched()).toBe(false);
    });

    test.each<[Answer, string]>([
        ['removed', 'wiped'],
        ['forked', 'nothing'],
    ])('is another tab’s too, once this one gets no answer: %s', async (answer, shown) => {
        const page = await checked();
        f.server.answer = answer;
        await f.elsewhere();
        await settled();
        expect(shows(page)).toBe('v5');
        await check(page, 'silent');
        expect(shows(page)).toBe(shown);
        expect(searched()).toBe(false);
    });

    /* As Search and Home, where no page of the family asks. */
    test.each<[string, () => void]>([
        ['its own check gets none', () => (f.storage.broken = 'chain')],
        ['not even the list comes', () => (f.server.answer = 'silent')],
    ])(
        'is another tab’s too with no page open, once the app-wide pass finds %s',
        async (_, none) => {
            await act(pass);
            expect(searched()).toBe(true);
            f.server.answer = 'refused';
            await f.elsewhere();
            await settled();
            expect(searched()).toBe(true);
            none();
            await act(pass);
            await settled();
            expect(searched()).toBe(false);
            expect(await taken()).toBe(false);
        },
    );

    test('is another tab’s too for a family drawn from this device before any check', async () => {
        await f.elsewhere();
        showDeviceFamily({ userId: USER, groupId: GROUP, folders: [] } as never);
        f.server.answer = 'silent';
        const page = open();
        await settled();
        // Nothing has been said of it: the copy stays drawn.
        expect(familyJudged(GROUP)).toBe(false);
        f.server.answer = 'removed';
        await f.elsewhere();
        await check(page, 'silent');
        showDeviceFamily(null);
        expect(familyClosed(GROUP)).toBe(true);
    });

    test('is heard from another tab when only the list of families gets no answer', async () => {
        const page = await checked();
        f.server.answer = 'removed';
        await f.elsewhere();
        const { checks } = f.server;
        const { queryKey } = familiesQueryOptions(USER);
        const queryFn = () => Promise.reject(noAnswer());
        await act(() => client.prefetchQuery({ queryKey, queryFn, retry: false }));
        await settled();
        expect(shows(page)).toBe('wiped');
        expect(f.server.checks).toBe(checks);
    });

    test('is an end also where this device couldn’t clear up after it', async () => {
        const page = await checked();
        f.storage.broken = 'folders';
        await check(page, 'removed');
        expect(['nothing', 'wiped']).toContain(shows(page));
        expect(searched()).toBe(false);
        f.storage.broken = null;
        await check(page, 'silent');
        expect(['nothing', 'wiped']).toContain(shows(page));
    });
});

describe('the order of answers', () => {
    test('what a pass accepted is no reason to start or open anything once the family is closed', async () => {
        const page = await checked();
        begun = [];
        slowly = true;
        await act(async () => void pass());
        await settled();
        expect(begun).toEqual(['removals']);
        await check(page, 'removed');
        slowly = false;
        for (const go of works.splice(0)) go();
        await settled();
        // Nothing of the family is asked or changed after its end, by work that began before it.
        expect(begun).toEqual(['removals']);
        expect(shows(page)).toBe('wiped');
    });

    test('an answer held back while the family moves on is told in its turn, and the later one stands', async () => {
        const page = await checked();
        f.server.holds = true;
        await act(async () => void pass());
        await settled();
        moves();
        await check(page, 'forked');
        expect(shows(page)).toBe('v5');
        const heard: string[] = [];
        const stop = onFamilySynced((_groupId, { status }) => void heard.push(status));
        await answers();
        stop();
        expect(heard[0]).toBe('accepted');
        expect(shows(page)).toBe('fork');
        expect(searched()).toBe(false);
    });

    test('a page opened while a pass asks takes the pass’s answer, and never one from before an end', async () => {
        f.server.holds = true;
        await act(async () => void pass());
        await settled();
        const page = open();
        await settled();
        const { checks } = f.server;
        await answers();
        expect(shows(page)).toBe('v5');
        expect(f.server.checks).toBe(checks);
        page.unmount();
        client.removeQueries({ queryKey: ['families', USER, 'family'] });
        // The family ends in the background once this pass has accepted it.
        f.server.holds = true;
        await act(async () => void pass());
        await settled();
        f.server.answer = 'removed';
        void f.change();
        const again = open();
        await answers();
        expect(shows(again)).toBe('wiped');
    });

    test('nor counts what was accepted before a pass that got no answer as this page’s check', async () => {
        await act(pass);
        // This pass has its list of families, and waits for its turn with this one.
        void groupWriteLock(
            GROUP,
            () =>
                new Promise<void>((done) => {
                    f.server.held = () => {
                        f.server.held = null;
                        done();
                    };
                }),
        );
        f.storage.broken = 'chain';
        await act(async () => void pass());
        await settled();
        const page = open();
        await settled();
        const { checks } = f.server;
        await answers();
        expect(f.server.checks).toBe(checks + 1);
        // Drawn, and nothing offered on it.
        expect(page.result.current.data?.fromPass).toBe(true);
    });

    test('a page opened after a refusal waits for its own answer, and says nothing old meanwhile', async () => {
        f.server.answer = 'refused';
        await act(pass);
        f.server.holds = true;
        f.server.answer = 'accepts';
        const page = open();
        await settled();
        expect(page.result.current).toMatchObject({ isPending: true, isError: false });
        await answers();
        expect(shows(page)).toBe('v5');
    });

    test('one who fails on hearing of it takes nothing from the others, nor from the check', async () => {
        const said = vi.spyOn(console, 'error').mockImplementation(() => {});
        const stop = onFamilySynced(() => {
            throw new Error('Not here.');
        });
        try {
            const page = await checked();
            await check(page, 'removed');
            expect(shows(page)).toBe('wiped');
            expect(page.result.current.isError).toBe(false);
        } finally {
            stop();
            said.mockRestore();
        }
    });
});

test('a page draws from the last pass, and keeps that through every try without an answer', async () => {
    await act(pass);
    f.server.answer = 'silent';
    const page = open();
    for (const _ of [1, 2]) {
        await settled();
        expect(shows(page)).toBe('v5');
        // Drawn only, all the while: nothing is offered on it.
        expect(page.result.current).toMatchObject({ isPlaceholderData: true, isError: true });
        expect(page.result.current.data?.fromPass).toBe(true);
        await check(page, 'silent');
    }
    // Nor does a member list that moved on empty the page.
    moves();
    page.rerender(summary());
    await settled();
    expect(shows(page)).toBe('v5');
    await check(page, 'odd');
    expect(shows(page)).toBe('nothing');
});

test('after a lock nothing stands until it is checked again, and a check from before it isn’t waited for', async () => {
    const page = await checked();
    f.server.holds = true;
    await check(page);
    await unlocked(false);
    expect(shows(page)).toBe('nothing');
    expect(await taken()).toBe(false);
    await unlocked(true);
    await settled();
    expect(shows(page)).toBe('nothing');
    moves();
    await answers();
    // The one asked since the unlock, whose turn came after that one's.
    expect(shows(page)).toBe('v6');
    expect(searched()).toBe(true);
    await unlocked(false);
    await unlocked(true);
    // The pass of the last session says nothing in this one, however short ago it was.
    await act(pass);
    expect(client.getQueryState(familiesSyncAllKey(USER))?.data).toBeDefined();
    expect(standing(GROUP)).not.toBeNull();
});

/*
 * Any of it, in any order, held against a few lines that say what must stand: the last answer to a check
 * that tells, but for a check without one, which changes nothing.
 */
describe('whatever comes, in any order', () => {
    const random = (seed: number) => () => {
        seed = (seed + 0x6d2b79f5) | 0;
        let mixed = Math.imul(seed ^ (seed >>> 15), 1 | seed);
        mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
        return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
    };
    const SEEDS = Number(process.env.FAMILY_SEEDS ?? 25);
    const FIRST = Number(process.env.FAMILY_SEED ?? 1);

    test.each(Array.from({ length: SEEDS }, (_, at) => FIRST + at))('seed %i', async (seed) => {
        const next = random(seed);
        const one = <T,>(of: readonly T[]) => of[Math.floor(next() * of.length)]!;
        /* The member list that stands in this tab, and how this device keeps the family. */
        const must = { stand: null as number | null, closedHere: true };
        const page = { at: null as Page | null, shown: false };
        /* A check here had no answer, so a look at what other tabs heard is due. */
        let looks = false;
        let listedAs = f.server.version;
        const isUnlocked = () => authClient.store.getState().unlockedUserId !== null;
        const stand = (version: number | null) => {
            if (version === null) page.shown = false;
            must.stand = version;
        };
        f.server.hears = ({ who, session, answer, version }) => {
            const own = who !== 'elsewhere';
            const asks = own && who !== 'change';
            if (asks && answer === 'silent' && session === sessionNow() && must.stand !== null)
                looks = true;
            if (who === 'unlisted' && answer !== 'removed') return;
            // This tab's worker judges nothing while it is locked.
            const judged = !own || isUnlocked();
            const hears = own && session === sessionNow() && isUnlocked();
            const refused = answer === 'forked' || answer === 'refused';
            const ends = answer === 'removed' || (judged && refused);
            if (ends) must.closedHere = true;
            if (answer === 'accepts' && judged) must.closedHere = false;
            if (!hears) return;
            if (ends) stand(null);
            else if (asks && answer === 'accepts') stand(version);
            else if (asks && answer === 'odd') stand(null);
        };
        f.server.unlists = () => (looks ||= isUnlocked() && must.stand !== null);
        const steps: Record<string, () => unknown> = {
            'the server changes its mind': () => {
                f.server.answer = one([
                    'accepts',
                    'accepts',
                    'accepts',
                    'silent',
                    'silent',
                    'removed',
                    'forked',
                    'refused',
                    'odd',
                ]);
                f.server.listed = f.server.answer !== 'removed' || next() < 0.5;
            },
            'the member list moves on': moves,
            'the storage changes its mind': () => {
                f.storage.broken = one([null, null, 'chain', 'folders']);
            },
            'the next answer is slow': () => {
                f.server.holds = f.server.held === null;
            },
            'the slow answer arrives': () => f.server.held?.(),
            'the page checks': () => void page.at?.result.current.refetch(),
            'the page reads the list': () => {
                listedAs = f.server.version;
                page.at?.rerender(summary(listedAs));
            },
            'the app-wide pass': () => void pass(),
            'a change is sent': () => void f.change(),
            'another tab checks': () => void f.elsewhere(),
            'another tab hears the end, and nobody here an answer': async () => {
                if (f.server.held || f.server.holds) return;
                f.server.answer = one(['removed', 'forked', 'refused']);
                await f.elsewhere();
                f.server.answer = 'silent';
            },
            'a page is opened, or left': () => {
                if (page.at) page.at.unmount();
                page.shown = false;
                page.at = page.at ? null : open(summary(listedAs));
            },
            'the work goes on': () => {
                slowly = next() < 0.5;
                for (const go of works.splice(0)) go();
            },
            'locked, or unlocked': () => {
                page.shown = false;
                looks = false;
                must.stand = null;
                const is = !isUnlocked();
                authClient.store.setState({ unlockedUserId: is ? USER : null });
                if (!is) closeSpaces();
            },
        };
        const names = Object.keys(steps);
        const story: string[] = [];
        for (let step = 0; step < 60; step++) {
            // A locked tab is soon unlocked again: there is little to see in it.
            const name =
                !isUnlocked() && next() < 0.4
                    ? 'locked, or unlocked'
                    : one([
                          ...names.slice(0, -1),
                          'the page checks',
                          'the app-wide pass',
                          one(names),
                      ]);
            await act(async () => void steps[name]!());
            await settled();
            // Once the lock is free, whoever had no answer has looked at what other tabs heard.
            if (looks && f.server.held === null) {
                looks = false;
                if (must.closedHere) stand(null);
            }
            const said = `${name} (${f.server.answer}${f.server.held ? ', one held' : ''})`;
            story.push(`${said}: ${must.stand === null ? 'closed' : `v${must.stand}`}`);
            const told = `seed ${seed}, step ${step}\n${story.join('\n')}`;

            const stands = must.stand === null ? null : `v${must.stand}`;
            const shown = page.at?.result.current.data?.result;
            const drawn = shown?.status === 'accepted' ? shown.areas[0]!.name : null;
            expect([null, stands], told).toContain(drawn);
            // A page opened at a later member list than the one that stands waits for its own check;
            // what it has shown stays.
            if (page.at && stands && (page.shown || must.stand! >= listedAs))
                expect(drawn, told).toBe(stands);
            page.shown ||= drawn !== null;
            if (drawn) expect(searched(), told).toBe(true);
            if (!stands) expect(searched(), told).toBe(false);
            expect(await taken(), told).toBe(stands !== null);
            expect(late, told).toEqual([]);
        }
        if (process.env.FAMILY_STORY) console.log(story.join('\n'));
        page.at?.unmount();
    });
});
