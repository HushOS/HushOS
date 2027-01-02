import { QueryObserver, type QueryClient } from '@tanstack/react-query';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

/*
 * "I'm here": when this app says that somebody who manages a family is there, against a server that ends
 * the take-over it is told of. Every case where nobody opened HushOS, or where it can't be known, must
 * leave the take-over running.
 */
const ME = 'a1a1a1a1-0000-4000-8000-000000000001';
const SAM = 'b2b2b2b2-0000-4000-8000-000000000002';
const FAMILY = 'c3c3c3c3-0000-4000-8000-000000000003';

const server = vi.hoisted(() => ({
    roles: ['members'],
    takeover: undefined as { userId: string; readyAt: string } | undefined,
    listFails: false,
    stopFails: false,
    lists: 0,
    /* Holds back the answer to a list, which is as things were when it was asked for. */
    slow: null as Promise<void> | null,
    /* Each stop that arrived, and whether it ended one. */
    stops: [] as ('ended' | 'nothing ran' | 'failed')[],
    holds: true as boolean | 'unread' | Promise<boolean>,
    looked: 0,
}));
vi.mock('@/lib/groups/api', async (original) => ({
    ...(await original<object>()),
    groupsApi: {
        listGroups: async () => {
            server.lists++;
            const { roles, takeover, listFails, slow } = server;
            if (slow) await slow;
            if (listFails) throw Object.assign(new Error('no answer'), { status: 0 });
            return {
                groups: [
                    {
                        id: FAMILY,
                        state: 'active',
                        kind: 'family',
                        rosterVersion: 3,
                        roles,
                        takeover,
                    },
                ],
            };
        },
        stopTakeover: async () => {
            if (server.stopFails) {
                server.stops.push('failed');
                throw Object.assign(new Error('no answer'), { status: 0 });
            }
            const stopped = server.takeover !== undefined;
            server.takeover = undefined;
            server.stops.push(stopped ? 'ended' : 'nothing ran');
            return { stopped };
        },
    },
}));
vi.mock('@/lib/families/own-entry', () => ({
    holdsEntry: async () => {
        server.looked++;
        if (server.holds === 'unread') throw new Error('no answer');
        return server.holds;
    },
}));
const ownReload = vi.hoisted(() => ({ was: false }));
vi.mock('@/lib/platform/own-reload', () => ({ openedByItself: () => ownReload.was }));

const { authClient } = await import('@/lib/auth/auth-client');
const { appQueryClient } = await import('@/lib/platform/query-client');
const { NOTICE_TAPPED, TAKEOVER_NEWS } = await import('@/lib/account/web-push');
const { familySynced } = await import('./families-keys');
const { familiesQueryOptions } = await import('./families-shell');
const { OPENING_HOLDS_MS, readTakeoverAgain, watchHere } = await import('./here');
const { listFamilies } = await import('@/lib/groups/sync');
const { groupsApi } = await import('@/lib/groups/api');
const { forgetList, newestList } = await import('@/lib/groups/families-list');

let client: QueryClient;
let front = true;
const ends: (() => void)[] = [];
/* What the app does with the list anyway: the sidebar shows it, asked again as the tab comes back. */
function sidebar() {
    client.mount();
    ends.push(
        new QueryObserver(client, familiesQueryOptions(ME)).subscribe(() => {}),
        () => client.unmount(),
    );
}
function open() {
    sidebar();
    ends.push(watchHere(client, ME));
    return settled();
}
const settled = () => vi.advanceTimersByTimeAsync(1_500);
const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const show = (visible: boolean) => {
    front = visible;
    document.dispatchEvent(new Event('visibilitychange', { bubbles: true }));
    return settled();
};
const click = () => {
    window.dispatchEvent(new Event('focus'));
    return settled();
};
/* The app-wide pass (families.ts syncFamilies) reads the list for itself, whatever is on screen. */
const passes = async () => {
    await listFamilies({ userId: ME, api: groupsApi } as never);
    await settled();
};
/* A phone's width, its sidebar closed, on a page that shows no family: the pass alone reads the list. */
const narrow = () => {
    ends.push(watchHere(client, ME));
    return settled();
};
/* The list read again with nobody there: a poll, or a network that came back. */
const poll = async () => {
    await client.refetchQueries({ queryKey: familiesQueryOptions(ME).queryKey });
    await settled();
};
const unlock = (how: 'saved' | 'typed') => {
    authClient.store.setState({ restoring: how === 'saved' });
    authClient.store.setState({ unlockedUserId: ME });
    authClient.store.setState({ restoring: false });
    return settled();
};
const lock = () => {
    authClient.store.setState({ unlockedUserId: null });
    return settled();
};
/* This tab checked the family; `wrongAt`: the lists whose entry names none of this account's keys. */
const checked = (wrongAt: number[] = []) => {
    familySynced(FAMILY, {
        status: 'accepted',
        view: {
            rosterVersion: 3,
            ownEntryWrongAt: wrongAt,
            members: [{ userId: ME }, { userId: SAM }],
        },
        areas: [],
        pinSaved: true,
        notices: [],
    } as never);
    return settled();
};
/* A notice of the take-over reached this tab. */
const news = () => window.dispatchEvent(new CustomEvent(TAKEOVER_NEWS, { detail: FAMILY }));
const asks = () => {
    server.takeover = { userId: SAM, readyAt: '2027-01-27T10:14:00.000Z' };
};

beforeEach(() => {
    vi.useFakeTimers({ now: new Date('2026-12-30T10:00:00Z') });
    vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() =>
        front ? 'visible' : 'hidden',
    );
    Object.assign(server, {
        roles: ['members'],
        takeover: undefined,
        listFails: false,
        stopFails: false,
        lists: 0,
        slow: null,
        stops: [],
        holds: true,
    });
    ownReload.was = false;
    front = true;
    authClient.store.setState({ unlockedUserId: ME, restoring: false });
    client = appQueryClient();
});
afterEach(async () => {
    for (const end of ends.splice(0)) end();
    client.clear();
    authClient.store.setState({ unlockedUserId: null });
    vi.useRealTimers();
    vi.restoreAllMocks();
});

test('opening HushOS says it once, when the family has been checked', async () => {
    asks();
    await open();
    expect(server.stops).toEqual([]);
    await checked();
    expect(server.stops).toEqual(['ended']);
    // The list was read again by itself, and tells what is so.
    expect(client.getQueryData<{ takeover?: object }[]>(familiesQueryOptions(ME).queryKey)).toEqual(
        [expect.objectContaining({ takeover: undefined })],
    );
    await checked();
    await poll();
    expect(server.stops).toEqual(['ended']);
});

test('a family without a take-over costs no request, whatever is opened, clicked or brought back', async () => {
    const day = async () => {
        await checked();
        for (let at = 0; at < 3; at++) {
            await click();
            await show(false);
            await pass(20_000);
            await show(true);
        }
        await poll();
        return server.lists;
    };
    sidebar();
    await settled();
    const without = await day();
    for (const end of ends.splice(0)) end();
    client.clear();
    server.lists = 0;
    await open();
    expect(await day()).toBe(without);
    expect(server.stops).toEqual([]);
});

test('a tab that was in front all along stops nothing that began since, until somebody comes back to it', async () => {
    await open();
    await checked();
    asks();
    for (let at = 0; at < 5; at++) {
        await pass(60_000);
        await poll();
        await checked();
    }
    expect(server.stops).toEqual([]);
    await click();
    expect(server.stops).toEqual(['ended']);
});

test('coming back to the tab says it; the tab in the background, or locked, never does', async () => {
    front = false;
    asks();
    await open();
    await checked();
    await poll();
    expect(server.stops).toEqual([]);
    await lock();
    await show(true);
    // A check already on its way lands after the lock.
    await checked();
    await poll();
    expect(server.stops).toEqual([]);
    await show(false);
    await unlock('saved');
    await checked();
    await poll();
    expect(server.stops).toEqual([]);
    await show(true);
    expect(server.stops).toEqual(['ended']);
});

test('a tab that goes to the back before the answers came says nothing', async () => {
    asks();
    await open();
    await show(false);
    await checked();
    expect(server.stops).toEqual([]);
});

test('what is locked or goes to the back while its keys are looked at says nothing', async () => {
    for (const goes of [lock, () => show(false)]) {
        asks();
        const looked = Promise.withResolvers<boolean>();
        server.holds = looked.promise;
        front = true;
        authClient.store.setState({ unlockedUserId: ME });
        await open();
        await checked([3]);
        await goes();
        looked.resolve(true);
        await settled();
        expect(server.stops).toEqual([]);
        for (const end of ends.splice(0)) end();
        client.clear();
    }
});

test('a list read just before HushOS was opened doesn’t settle it: one asked for in between is ended', async () => {
    sidebar();
    await settled();
    asks();
    ends.push(watchHere(client, ME));
    await checked();
    expect(server.stops).toEqual([]);
    await poll();
    expect(server.stops).toEqual(['ended']);
});

test('a list read since does: what is asked for later isn’t about it', async () => {
    sidebar();
    await settled();
    ends.push(watchHere(client, ME));
    await checked();
    await poll();
    asks();
    await pass(60_000);
    await poll();
    expect(server.stops).toEqual([]);
});

test('a list older than five minutes is read anew before anything is said: one that ended meanwhile gets no stop', async () => {
    await open();
    await checked();
    asks();
    await poll();
    server.takeover = undefined;
    await pass(6 * 60_000);
    await click();
    expect(server.stops).toEqual([]);
});

test('with no page or sidebar that asks for the list, what the app-wide pass read is enough', async () => {
    asks();
    await narrow();
    await passes();
    await checked();
    expect(server.stops).toEqual(['ended']);
    expect(server.lists).toBeLessThanOrEqual(2);
});

test('a window that stayed in sight: whoever clicks into it is there, for what began meanwhile too', async () => {
    await narrow();
    await passes();
    await checked();
    asks();
    await pass(6 * 60_000);
    expect(server.stops).toEqual([]);
    await click();
    expect(server.stops).toEqual(['ended']);

    // Within five minutes nothing is asked for it, and the next list there is still finds somebody here.
    asks();
    await pass(60_000);
    const lists = server.lists;
    await click();
    expect(server.lists).toBe(lists);
    expect(server.stops).toEqual(['ended']);
    await pass(60_000);
    await passes();
    expect(server.stops).toEqual(['ended', 'ended']);
});

test('many clicks into the window read the list once in five minutes, and never for who manages no family', async () => {
    const clicks = async (roles: string[]) => {
        server.roles = roles;
        await passes();
        await checked();
        server.lists = 0;
        const read: number[] = [];
        for (const minutes of [1, 5, 1, 1]) {
            await pass(minutes * 60_000);
            for (let at = 0; at < 10; at++) await click();
            read.push(server.lists);
        }
        return read;
    };
    await narrow();
    expect(await clicks(['members'])).toEqual([0, 1, 1, 1]);
    expect(await clicks([])).toEqual([0, 0, 0, 0]);
    // One that got no answer isn't asked again with every click either.
    await clicks(['members']);
    server.listFails = true;
    await pass(6 * 60_000);
    server.lists = 0;
    for (let at = 0; at < 10; at++) await click();
    await pass(10_000);
    // With the one retry any list gets.
    expect(server.lists).toBeLessThanOrEqual(2);
});

test('coming back to the tab is one opening: the focus with it asks for nothing beside what the app reads then', async () => {
    await narrow();
    await passes();
    await checked();
    await show(false);
    await pass(10 * 60_000);
    asks();
    server.lists = 0;
    front = true;
    document.dispatchEvent(new Event('visibilitychange', { bubbles: true }));
    window.dispatchEvent(new Event('focus'));
    await settled();
    // The pass reads the list as the tab comes back, and that is the one looked at.
    expect(server.lists).toBe(0);
    await passes();
    expect(server.stops).toEqual(['ended']);
});

test('a click goes by a list from minutes ago that names one, without asking again first', async () => {
    await narrow();
    await passes();
    await checked();
    asks();
    await passes();
    await pass(2 * 60_000);
    expect(server.stops).toEqual([]);
    const { lists } = server;
    await click();
    expect(server.stops).toEqual(['ended']);
    // Read once more after the stop, to show what is so.
    expect(server.lists).toBe(lists + 1);
});

test('news of a take-over takes nobody else’s read away, and asks anew once that one has ended', async () => {
    await narrow();
    // Nobody asked by then: this opening is settled, and stops nothing below.
    await passes();
    await checked();
    for (const fails of [false, true]) {
        const answer = Promise.withResolvers<void>();
        Object.assign(server, { slow: answer.promise, listFails: fails, lists: 0 });
        server.takeover = undefined;
        // Somebody moves a file, say (drive/move-across.ts).
        const waits = client
            .fetchQuery({ ...familiesQueryOptions(ME), staleTime: 0, retry: false })
            .then(
                (groups) => groups.length,
                (error: Error) => error.message,
            );
        await settled();
        asks();
        news();
        await settled();
        expect(server.lists).toBe(1);
        Object.assign(server, { slow: null, listFails: false });
        answer.resolve();
        await settled();
        expect(await waits).toBe(fails ? 'no answer' : 1);
        expect(server.lists).toBe(2);
        expect(newestList(ME)?.groups[0]?.takeover?.userId).toBe(SAM);
    }
    expect(server.stops).toEqual([]);
});

test('a list asked for before the news of a take-over settles nothing, whenever its answer comes', async () => {
    for (const first of ['the older', 'the newer']) {
        for (const end of ends.splice(0)) end();
        client.clear();
        forgetList();
        server.stops = [];
        server.takeover = undefined;
        const older = Promise.withResolvers<void>();
        const newer = Promise.withResolvers<void>();
        server.slow = older.promise;
        sidebar();
        await narrow();
        await checked();
        // Asked for as HushOS was opened, before Sam asked; the news of that is here first.
        asks();
        server.slow = newer.promise;
        news();
        const pass = passes();
        await settled();
        const [one, other] = first === 'the older' ? [older, newer] : [newer, older];
        one.resolve();
        await settled();
        expect(server.stops, first).toEqual(first === 'the older' ? [] : ['ended']);
        other.resolve();
        server.slow = null;
        await pass;
        await settled();
        expect(server.stops, first).toEqual(['ended']);
    }
});

test('news whose list never came: the next click asks for it, however new the last one is', async () => {
    await narrow();
    await passes();
    await checked();
    asks();
    server.listFails = true;
    news();
    await pass(10_000);
    server.listFails = false;
    expect(server.stops).toEqual([]);
    await click();
    expect(server.stops).toEqual(['ended']);
});

test('another account here before the list was asked anew: nothing is asked for the one before', async () => {
    await narrow();
    await passes();
    const older = Promise.withResolvers<void>();
    server.slow = older.promise;
    const waits = client
        .fetchQuery({ ...familiesQueryOptions(ME), staleTime: 0 })
        .catch(() => undefined);
    await settled();
    news();
    server.lists = 0;
    // As the app does it (routes/_authenticated/app/route.tsx).
    authClient.store.setState({ unlockedUserId: SAM });
    client.clear();
    server.slow = null;
    older.resolve();
    await waits;
    await settled();
    expect(server.lists).toBe(0);
    expect(newestList(ME)).toBeNull();
    // Nor by a stop that is answered only now.
    readTakeoverAgain(client, ME, FAMILY);
    await settled();
    expect(server.lists).toBe(0);
});

test('news before the app is left for a public page still counts on the way back', async () => {
    const leave = watchHere(client, ME);
    await passes();
    await checked();
    asks();
    const newer = Promise.withResolvers<void>();
    server.slow = newer.promise;
    news();
    await settled();
    leave();
    await narrow();
    // The list from before the news is seconds old, and settles nothing here either.
    expect(server.stops).toEqual([]);
    newer.resolve();
    await settled();
    expect(server.stops).toEqual(['ended']);
});

test('stopped from the menu: a list asked for before that brings no second stop', async () => {
    await narrow();
    await checked();
    asks();
    const older = Promise.withResolvers<void>();
    server.slow = older.promise;
    void client.fetchQuery({ ...familiesQueryOptions(ME), staleTime: 0 });
    await settled();
    // As the family's page does it (components/families/members.tsx).
    await groupsApi.stopTakeover(FAMILY);
    readTakeoverAgain(client, ME, FAMILY);
    server.slow = null;
    older.resolve();
    await settled();
    expect(server.stops).toEqual(['ended']);
    expect(newestList(ME)?.groups[0]?.takeover).toBeUndefined();
});

test('back in the tab after news whose list never came: asked for then, once in five minutes', async () => {
    await narrow();
    await passes();
    await checked();
    asks();
    server.listFails = true;
    news();
    await pass(10_000);
    const back = async () => {
        server.lists = 0;
        await show(false);
        await show(true);
        await pass(10_000);
        return server.lists;
    };
    // The one ask, with the one retry any list gets.
    expect(await back()).toBe(2);
    expect(await back()).toBe(0);
    await pass(5 * 60_000);
    server.listFails = false;
    expect(await back()).toBe(2);
    expect(server.stops).toEqual(['ended']);
});

test('back in the tab while the app already reads the list after such news: no second read', async () => {
    await narrow();
    await passes();
    await checked();
    asks();
    server.listFails = true;
    news();
    await pass(10_000);
    const answer = Promise.withResolvers<void>();
    Object.assign(server, { listFails: false, slow: answer.promise, lists: 0 });
    const pass1 = passes();
    await show(false);
    await show(true);
    expect(server.lists).toBe(1);
    server.slow = null;
    answer.resolve();
    await pass1;
    expect(server.stops).toEqual(['ended']);
});

test('a list still asked for by the account before keeps this one from nothing', async () => {
    await narrow();
    await passes();
    await checked();
    asks();
    server.listFails = true;
    news();
    await pass(10_000);
    // Work begun for the account before (families.ts syncFamilies), which gets no answer for a while.
    const theirs = Promise.withResolvers<void>();
    Object.assign(server, { listFails: false, slow: theirs.promise });
    const old = listFamilies({ userId: SAM, api: groupsApi } as never);
    server.slow = null;
    await show(false);
    await show(true);
    expect(server.stops).toEqual(['ended']);
    theirs.resolve();
    await old;
});

test('leaving the app and coming back is no new five minutes; the next session has its own', async () => {
    const leave = watchHere(client, ME);
    const unanswered = async () => {
        server.listFails = true;
        news();
        await pass(10_000);
        server.lists = 0;
    };
    await passes();
    await checked();
    await unanswered();
    await click();
    await pass(10_000);
    // The one ask, with the one retry any list gets.
    expect(server.lists).toBe(2);
    leave();
    await narrow();
    await pass(10_000);
    expect(server.lists).toBe(2);

    await lock();
    server.listFails = false;
    await unlock('saved');
    await passes();
    await unanswered();
    await click();
    await pass(10_000);
    expect(server.lists).toBe(2);
});

test('one that was stopped gets no second stop from the list before it', async () => {
    asks();
    await open();
    server.listFails = true;
    await checked();
    expect(server.stops).toEqual(['ended']);
    await click();
    await click();
    expect(server.stops).toEqual(['ended']);
});

test('a reload the app made itself is nobody', async () => {
    asks();
    ownReload.was = true;
    await open();
    await checked();
    await poll();
    expect(server.stops).toEqual([]);
    await click();
    expect(server.stops).toEqual(['ended']);
});

test('an opening waits for its connection ten minutes and no longer', async () => {
    asks();
    server.listFails = true;
    await open();
    await checked();
    await pass(3 * 60_000);
    server.listFails = false;
    await poll();
    expect(server.stops).toEqual(['ended']);

    asks();
    server.listFails = true;
    await show(false);
    await show(true);
    await pass(OPENING_HOLDS_MS);
    server.listFails = false;
    await poll();
    expect(server.stops).toEqual(['ended']);
});

test('the saved unlock opens nothing late, the password typed is somebody', async () => {
    asks();
    authClient.store.setState({ unlockedUserId: null });
    await open();
    await pass(OPENING_HOLDS_MS);
    await unlock('saved');
    await checked();
    await poll();
    expect(server.stops).toEqual([]);
    await lock();
    await unlock('typed');
    await checked();
    await poll();
    expect(server.stops).toEqual(['ended']);
});

test('one that failed goes again with the next answer, and at the next opening', async () => {
    asks();
    server.stopFails = true;
    await open();
    await checked();
    expect(server.stops).toEqual(['failed']);
    await poll();
    expect(server.stops).toEqual(['failed', 'failed']);
    await pass(OPENING_HOLDS_MS);
    await poll();
    expect(server.stops).toEqual(['failed', 'failed']);
    server.stopFails = false;
    await show(false);
    await show(true);
    expect(server.stops).toEqual(['failed', 'failed', 'ended']);
});

test('a stand-in who manages by now, and a member who doesn’t, stop nothing', async () => {
    server.takeover = { userId: ME, readyAt: '2027-01-27T10:14:00.000Z' };
    await open();
    await checked();
    await show(false);
    await show(true);
    expect(server.stops).toEqual([]);
    asks();
    server.roles = ['billing'];
    await pass(20_000);
    await show(false);
    await show(true);
    expect(server.stops).toEqual([]);
});

test('whoever holds none of the keys the list names says nothing; earlier keys, or an entry wrong once, do', async () => {
    asks();
    server.holds = false;
    await open();
    await checked([3]);
    await poll();
    expect(server.stops).toEqual([]);
    // Their keys are looked up once for each check of the family, not with every click.
    const { looked } = server;
    for (let at = 0; at < 5; at++) await click();
    expect(server.looked).toBe(looked);
    server.holds = 'unread';
    await checked([3]);
    await click();
    expect(server.stops).toEqual([]);
    server.holds = true;
    await checked([3]);
    expect(server.stops).toEqual(['ended']);

    asks();
    server.holds = false;
    await checked([2]);
    await show(false);
    await pass(20_000);
    await show(true);
    expect(server.stops).toEqual(['ended', 'ended']);
});

test('a family not checked here says nothing; one this device refuses does', async () => {
    asks();
    await open();
    familySynced(FAMILY, { status: 'unchecked', notices: [] });
    await settled();
    expect(server.stops).toEqual([]);
    familySynced(FAMILY, { status: 'fork', fork: {} as never });
    await settled();
    expect(server.stops).toEqual(['ended']);
});

test('a tapped notice is somebody, one that only arrives isn’t, and the next click knows of it', async () => {
    await open();
    await checked();
    asks();
    await pass(60_000);
    news();
    await settled();
    expect(server.stops).toEqual([]);
    window.dispatchEvent(new Event(NOTICE_TAPPED));
    await settled();
    expect(server.stops).toEqual(['ended']);

    asks();
    await pass(60_000);
    news();
    await settled();
    expect(server.stops).toEqual(['ended']);
    await click();
    expect(server.stops).toEqual(['ended', 'ended']);
});
