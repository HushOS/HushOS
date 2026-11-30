import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { loadEdge, type Edge } from '@/test/auth-edge.server';

/*
 * How long a session lasts, through the HTTP edge and Postgres: thirty days from its last use,
 * ninety at most from sign-in. The day counts are written out, not read from the constants, so
 * a change to the policy has to change this test too.
 */

let edge: Edge;
let start: number;
const MINUTE = 60 * 1000;
const DAY = 24 * 60 * MINUTE;

beforeAll(async () => {
    edge = await loadEdge();
});
beforeEach(async () => {
    start = Date.now();
    vi.useFakeTimers({ now: start, toFake: ['Date'] });
    await edge.resetDatabase();
});
afterEach(() => {
    vi.useRealTimers();
});
afterAll(() => edge.closeDatabase());

async function signedIn() {
    const who = await edge.account();
    const reply = await edge.signIn(who);
    expect(reply.status).toBe(200);
    return { who, cookie: reply.session! };
}

/* The user the cookie opens now, or null. */
async function opens(cookie: string) {
    const reply = await edge.call('GET', '/session', undefined, { cookie });
    expect(reply.status).toBe(200);
    return reply.body.user as { id: string } | null;
}

describe('session lifetimes', () => {
    test('a session used now and then lasts past a month, and ends at ninety days however often it is used', async () => {
        const { who, cookie } = await signedIn();
        // Used every twenty days: a week's idle window, or a thirty-day cap, would have ended it.
        for (let day = 20; day <= 80; day += 20) {
            vi.setSystemTime(start + day * DAY);
            expect((await opens(cookie))?.id, `day ${day}`).toBe(who.userId);
        }
        vi.setSystemTime(start + 90 * DAY - MINUTE);
        expect((await opens(cookie))?.id).toBe(who.userId);
        vi.setSystemTime(start + 90 * DAY + MINUTE);
        expect(await opens(cookie)).toBeNull();
    });

    test('a session unused for thirty days ends, and one unused for a little less does not', async () => {
        const kept = await signedIn();
        const left = await signedIn();
        vi.setSystemTime(start + 10 * DAY);
        expect((await opens(kept.cookie))?.id).toBe(kept.who.userId);
        expect((await opens(left.cookie))?.id).toBe(left.who.userId);
        // Kept: used again twenty-nine days later. Left: thirty days and a minute later.
        vi.setSystemTime(start + 39 * DAY);
        expect((await opens(kept.cookie))?.id).toBe(kept.who.userId);
        vi.setSystemTime(start + 40 * DAY + MINUTE);
        expect(await opens(left.cookie)).toBeNull();
    });
});
