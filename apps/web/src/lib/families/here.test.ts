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
    /* Each stop that arrived, and whether it ended one. */
    stops: [] as ('ended' | 'nothing ran' | 'failed')[],
    holds: true as boolean | 'unread' | Promise<boolean>,
}));
vi.mock('@/lib/groups/api', async (original) => ({
    ...(await original<object>()),
    groupsApi: {
        listGroups: async () => {
            server.lists++;
            if (server.listFails) throw Object.assign(new Error('no answer'), { status: 0 });
            const { roles, takeover } = server;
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
const { OPENING_HOLDS_MS, watchHere } = await import('./here');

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

test('a list read just before HushOS was opened counts: what is asked later isn’t about it', async () => {
    sidebar();
    await settled();
    ends.push(watchHere(client, ME));
    await checked();
    asks();
    await pass(60_000);
    await poll();
    expect(server.stops).toEqual([]);
});

test('coming back reads anew before it says anything: one that ended meanwhile gets no stop', async () => {
    await open();
    await checked();
    asks();
    await poll();
    server.takeover = undefined;
    await click();
    expect(server.stops).toEqual([]);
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
    server.holds = 'unread';
    await click();
    expect(server.stops).toEqual([]);
    server.holds = true;
    await poll();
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
    window.dispatchEvent(new CustomEvent(TAKEOVER_NEWS, { detail: FAMILY }));
    await settled();
    expect(server.stops).toEqual([]);
    window.dispatchEvent(new Event(NOTICE_TAPPED));
    await settled();
    expect(server.stops).toEqual(['ended']);

    asks();
    await pass(60_000);
    window.dispatchEvent(new CustomEvent(TAKEOVER_NEWS, { detail: FAMILY }));
    await settled();
    expect(server.stops).toEqual(['ended']);
    await click();
    expect(server.stops).toEqual(['ended', 'ended']);
});
