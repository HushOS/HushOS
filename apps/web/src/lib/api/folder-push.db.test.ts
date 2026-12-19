import { randomBytes } from 'node:crypto';
import type * as folderPings from '@hushos/auth/folder-pings';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { loadEdge, type Edge } from '@/test/auth-edge.server';

/*
 * A Mac's HushOS folder, from its registration to the ping that tells it its drive changed: the
 * HTTP edge, real sessions and Postgres. Only the relay is stood in for. What reaches it is
 * checked whole, since all it may ever learn is that some handle's folder changed.
 */

const RELAY = 'https://relay.hush.example';
const NOTIFICATIONS = { api: '/api/notifications' };

let edge: Edge;
let pingChangedFolders: typeof folderPings.pingChangedFolders;
let bump: (userId: string) => Promise<unknown>;
const pings: Record<string, unknown>[] = [];
const relay = { down: false };

beforeAll(async () => {
    edge = await loadEdge({ NOTIFICATIONS_ENABLED: 'true', PUSH_RELAY_URL: RELAY });
    // After loadEdge: the settings are read as these are loaded.
    ({ pingChangedFolders } = await import('@hushos/auth/folder-pings'));
    // What every write to a drive does to its counter, whatever it changed there.
    bump = (userId) =>
        edge.db.execute(
            `do $$ begin
                perform set_config('hushos.numbers_by_hand', 'on', true);
                update workspaces set change_seq = change_seq + 1
                where id = (select workspace_id from personal_workspaces where user_id = '${userId}');
            end $$`,
        );
});
beforeEach(async () => {
    vi.useFakeTimers({ now: Date.now(), toFake: ['Date'] });
    await edge.resetDatabase();
    pings.length = 0;
    relay.down = false;
    vi.stubGlobal('fetch', async (url: string | URL, init?: RequestInit) => {
        if (String(url) !== `${RELAY}/v1/ping`) throw new Error(`Unexpected request to ${url}.`);
        if (relay.down) throw new Error('connect ECONNREFUSED');
        pings.push(JSON.parse(init?.body as string));
        return new Response(null, { status: 202 });
    });
});
afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
});
afterAll(() => edge.closeDatabase());

const handle = () => randomBytes(32).toString('base64url');
const later = (seconds: number) => vi.setSystemTime(Date.now() + seconds * 1000);

async function mac() {
    const who = await edge.account();
    const cookie = (await edge.signIn(who)).session!;
    const registration = { handle: handle() };
    expect(
        await edge.call('PUT', '/folder', registration, { cookie, ...NOTIFICATIONS }),
    ).toMatchObject({ status: 200, body: { registered: true } });
    return { who, cookie, handle: registration.handle };
}

describe('a Mac’s folder', () => {
    test('its drive changes, and the relay is handed the handle, a class and an id that names nothing', async () => {
        const mine = await mac();
        const theirs = await mac();
        await bump(mine.who.userId);
        expect(await pingChangedFolders()).toEqual({ sent: 1, failed: 0 });
        expect(pings).toEqual([
            { handle: mine.handle, class: 'files', id: expect.stringMatching(/^[0-9a-f-]{36}$/) },
        ]);
        // The id is nobody's: no event was made for it, and the device is listed none.
        expect(
            (
                await edge.call('GET', `/${pings[0]!.id as string}`, undefined, {
                    cookie: mine.cookie,
                    ...NOTIFICATIONS,
                })
            ).status,
        ).toBe(404);
        later(60);
        await bump(theirs.who.userId);
        await pingChangedFolders();
        expect(pings.map((ping) => ping.handle)).toEqual([mine.handle, theirs.handle]);
        expect(pings[1]!.id).not.toBe(pings[0]!.id);
    });

    test('a relay that is down is asked again for the same change', async () => {
        const mine = await mac();
        await bump(mine.who.userId);
        relay.down = true;
        expect(await pingChangedFolders()).toEqual({ sent: 0, failed: 1 });
        relay.down = false;
        expect(await pingChangedFolders()).toEqual({ sent: 0, failed: 0 });
        later(30);
        expect(await pingChangedFolders()).toEqual({ sent: 1, failed: 0 });
    });

    test('signed out, or turned off, it is told nothing more', async () => {
        const out = await mac();
        const off = await mac();
        expect((await edge.call('POST', '/logout', {}, { cookie: out.cookie })).status).toBe(200);
        expect(
            await edge.call('DELETE', '/folder', {}, { cookie: off.cookie, ...NOTIFICATIONS }),
        ).toMatchObject({ status: 200, body: { removed: true } });
        await bump(out.who.userId);
        await bump(off.who.userId);
        expect(await pingChangedFolders()).toEqual({ sent: 0, failed: 0 });
        expect(pings).toEqual([]);
    });

    test('it takes a session, and a handle that is one', async () => {
        const body = { handle: handle() };
        expect((await edge.call('PUT', '/folder', body, NOTIFICATIONS)).status).toBe(401);
        const { cookie } = await mac();
        expect(
            (
                await edge.call(
                    'PUT',
                    '/folder',
                    { handle: 'https://elsewhere.example' },
                    { cookie, ...NOTIFICATIONS },
                )
            ).status,
        ).toBeGreaterThanOrEqual(400);
    });
});
