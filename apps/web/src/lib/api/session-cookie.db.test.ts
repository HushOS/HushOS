import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { loadEdge, type Edge } from '@/test/auth-edge.server';

/*
 * What GET /auth/session does with the cookie it was sent, through the HTTP edge and Postgres.
 * Public pages draw the signed-in header from the cookie alone, so a cookie whose session has
 * ended must be let go here, or the header says "Go to Drive" for the rest of its Max-Age. A
 * live one is left alone, and a removed device's stays until it has cleared what it kept.
 */

let edge: Edge;
let SESSION_IDLE_SECONDS: number;

beforeAll(async () => {
    edge = await loadEdge();
    // Imported once the edge has set the environment the auth server reads at load.
    ({ SESSION_IDLE_SECONDS } = await import('@hushos/auth/server'));
});
beforeEach(async () => {
    vi.useFakeTimers({ now: Date.now(), toFake: ['Date'] });
    await edge.resetDatabase();
});
afterEach(() => {
    vi.useRealTimers();
});
afterAll(() => edge.closeDatabase());

async function signedIn(who: Awaited<ReturnType<Edge['account']>>) {
    const reply = await edge.signIn(who);
    expect(reply.status).toBe(200);
    return { cookie: reply.session!, deviceId: reply.body.device.id as string };
}

async function check(cookie: string) {
    const reply = await edge.call('GET', '/session', undefined, { cookie });
    expect(reply.status).toBe(200);
    return reply;
}

describe('GET /auth/session and the cookie', () => {
    test('a live session keeps its cookie', async () => {
        const who = await edge.account();
        const { cookie } = await signedIn(who);
        const reply = await check(cookie);
        expect(reply.body.user.id).toBe(who.userId);
        expect(reply.session).toBeUndefined();
    });

    test('a session that ended clears its cookie, and only once it has ended', async () => {
        const { cookie } = await signedIn(await edge.account());
        vi.setSystemTime(Date.now() + (SESSION_IDLE_SECONDS - 60) * 1000);
        expect((await check(cookie)).session).toBeUndefined();
        // Unused for the whole idle window after that check.
        vi.setSystemTime(Date.now() + (SESSION_IDLE_SECONDS + 60) * 1000);
        const reply = await check(cookie);
        expect(reply.body.user).toBeNull();
        expect(reply.session).toBeNull();
    });

    test('a removed device keeps its cookie until it has cleared what it kept', async () => {
        const who = await edge.account();
        const removed = await signedIn(who);
        const owner = await signedIn(who);
        const reply = await edge.call(
            'DELETE',
            '/devices/others',
            {
                ...(await edge.passwordProof('/devices/reauth', {}, { cookie: owner.cookie }))
                    .proof,
                keep: owner.deviceId,
            },
            { cookie: owner.cookie },
        );
        expect(reply.body).toEqual({ removed: 1 });
        const state = await check(removed.cookie);
        expect(state.body).toMatchObject({ user: null, removed: true });
        expect(state.session).toBeUndefined();
        // The acknowledgement is what lets it go.
        const forgot = await edge.call('POST', '/session/forget', {}, { cookie: removed.cookie });
        expect(forgot.session).toBeNull();
    });

    test('a request without a cookie gets none cleared', async () => {
        const reply = await edge.call('GET', '/session');
        expect(reply.body.user).toBeNull();
        expect(reply.session).toBeUndefined();
    });
});
