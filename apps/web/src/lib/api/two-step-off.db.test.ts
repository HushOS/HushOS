import { afterAll, afterEach, beforeAll, beforeEach, expect, test, vi } from 'vitest';
import { loadEdge, type Edge } from '@/test/auth-edge.server';

/*
 * An account with the step off, through the HTTP edge, real OPAQUE and Postgres
 * (docs/two-step-design.md 6, 8). It meets exactly the sign-in, password change and deletion it
 * always has: the same replies, the same cookies, nothing new stored. Accounts that have the step
 * are in two-step.db.test.ts.
 */

let edge: Edge;

beforeAll(async () => {
    edge = await loadEdge();
});
beforeEach(async () => {
    vi.useFakeTimers({ now: Date.now(), toFake: ['Date'] });
    await edge.resetDatabase();
    edge.outbox.length = 0;
});
afterEach(() => {
    vi.useRealTimers();
});
afterAll(() => edge.closeDatabase());

/* Every table two-step sign-in writes, counted: nothing of it may appear for an account without the step. */
async function twoStepRows() {
    const { schema, db } = edge;
    const counts: Record<string, number> = {};
    for (const [name, table] of Object.entries({
        factors: schema.twoStepFactors,
        codes: schema.twoStepBackupCodes,
        attempts: schema.twoStepAttempts,
        state: schema.twoStepState,
        log: schema.accountSecurityEvents,
    }))
        counts[name] = (await db.select().from(table)).length;
    return counts;
}
const NOTHING = { factors: 0, codes: 0, attempts: 0, state: 0, log: 0 };

test('an account without the step signs in, changes its password and is deleted exactly as before', async () => {
    const who = await edge.account();
    // Sign-in: the reply and the cookie, whether or not the client says it could answer a step.
    const first = await edge.signIn(who);
    expect(first.status).toBe(200);
    // No step to be challenged for: 409, which a client takes as going ahead without one.
    expect(
        (
            await edge.call(
                'POST',
                '/two-step/challenge',
                { purpose: 'password' },
                { cookie: first.session! },
            )
        ).status,
    ).toBe(409);
    expect(Object.keys(first.body).sort()).toEqual(['device', 'envelope', 'user']);
    expect(first.body.device).toEqual({
        id: expect.any(String),
        attached: false,
        registered: false,
    });
    expect(first.session).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const capable = await edge.signIn(who, { twoStep: true });
    expect(capable.status).toBe(200);
    expect(Object.keys(capable.body).sort()).toEqual(['device', 'envelope', 'user']);
    expect(capable.session).toBeTruthy();
    // The first sign-in after sign-up is the account's own device; the second is a new one,
    // and its notice reads as it always has.
    expect(await edge.notices('new-device')).toMatchObject([
        { to: who.email, kind: 'new-device', count: undefined, method: undefined },
    ]);
    // The web's unlock: the same device, a new cookie.
    const unlocked = await edge.signIn(who, { cookie: first.session });
    expect(unlocked.body.device).toMatchObject({ id: first.body.device.id, attached: true });
    const stored = await edge.db.select().from(edge.schema.sessions);
    expect(stored).toHaveLength(2);
    expect(stored.every((row) => row.twoStepAt === null)).toBe(true);

    // A password change: no step asked, every session ended, the new password signs in.
    const cookie = unlocked.session!;
    const changed = await edge.changePassword(cookie, 'a new password entirely');
    expect(changed).toEqual({
        status: 200,
        body: { success: true },
        session: null,
        enrollment: null,
    });
    expect(await edge.db.select().from(edge.schema.sessions)).toHaveLength(0);
    expect((await edge.signIn(who)).status).toBe(401);
    const again = await edge.signIn(who, { password: 'a new password entirely' });
    expect(again.status).toBe(200);

    // Deletion: the password again, and the account is gone.
    const { proof } = await edge.passwordProof(
        '/delete/start',
        {},
        { cookie: again.session, password: 'a new password entirely' },
    );
    expect(await edge.call('POST', '/delete/finish', proof, { cookie: again.session })).toEqual({
        status: 200,
        body: { success: true },
        session: null,
        enrollment: null,
    });
    expect(await edge.db.select().from(edge.schema.users)).toHaveLength(0);
    // None of it wrote a row of two-step sign-in, or a line of its log.
    expect(await twoStepRows()).toEqual(NOTHING);
}, 120_000);
