import { afterAll, beforeAll, beforeEach, expect, test, vi } from 'vitest';
import { loadEdge, type Edge } from '@/test/auth-edge.server';

/*
 * POST /auth/recovery-key: the recovery key for showing its phrase, against the password proved
 * again. Through the HTTP edge, real OPAQUE and Postgres.
 */

let edge: Edge;
beforeAll(async () => {
    edge = await loadEdge();
});
beforeEach(async () => {
    await edge.resetDatabase();
    edge.outbox.length = 0;
});
afterAll(() => edge.closeDatabase());

const prove = (cookie: string, password?: string) =>
    edge
        .passwordProof('/devices/reauth', {}, { cookie, ...(password ? { password } : {}) })
        .then(({ proof }) => proof);

test('the password opens it once: not a wrong one, not twice, and not from another session', async () => {
    const who = await edge.account();
    const cookie = (await edge.signIn(who)).session!;
    const other = (await edge.signIn(who)).session!;
    const stored = await edge.call('GET', '/recovery-key', undefined, { cookie });

    const wrong = await prove(cookie, 'not the password');
    expect((await edge.call('POST', '/recovery-key', wrong, { cookie })).status).toBe(403);

    const proof = await prove(cookie);
    const elsewhere = await edge.call('POST', '/recovery-key', proof, { cookie: other });
    expect(elsewhere.status).toBe(403);

    const again = await prove(cookie);
    const opened = await edge.call('POST', '/recovery-key', again, { cookie });
    expect(opened.status).toBe(200);
    expect(opened.body).toEqual(stored.body);
    expect((await edge.call('POST', '/recovery-key', again, { cookie })).status).toBe(403);
});

/*
 * Past five starts in an hour that never finish, the account's email hears that someone is trying
 * passwords. Looking at one's own words is no try; guessing at them is.
 */
test('an owner who looks often is not warned about themselves, and guesses still warn', async () => {
    const who = await edge.account();
    const cookie = (await edge.signIn(who)).session!;
    for (let look = 0; look < 7; look++) {
        const opened = await edge.call('POST', '/recovery-key', await prove(cookie), { cookie });
        expect(opened.status).toBe(200);
    }
    await edge.quiet();
    expect(edge.outbox.filter((notice) => notice.kind === 'password-attempts')).toEqual([]);

    const guessing = (await edge.signIn(who)).session!;
    for (let guess = 0; guess < 5; guess++) await prove(guessing, 'a guess');
    // None of the owner's looks is left on the count, the one that opened the hour included.
    await edge.quiet();
    expect(edge.outbox.filter((notice) => notice.kind === 'password-attempts')).toEqual([]);
    await prove(guessing, 'a sixth guess');
    expect(await edge.notices('password-attempts')).toHaveLength(1);
});

test.each([
    { turns: 'before the proof is finished', whileStarting: false },
    { turns: 'between its count and the attempt', whileStarting: true },
])(
    'a proof begun in the hour before takes no guess off this one’s count: the hour turns $turns',
    async ({ whileStarting }) => {
        const MINUTE = 60_000;
        vi.useFakeTimers({ now: Date.now(), toFake: ['Date'] });
        try {
            const who = await edge.account();
            const cookie = (await edge.signIn(who)).session!;
            const guessing = (await edge.signIn(who)).session!;
            await prove(cookie, 'a slip');
            vi.setSystemTime(Date.now() + 58 * MINUTE);
            // The hour the slip began is over, and the guesses open another.
            let guesses = 0;
            const turn = async () => {
                vi.setSystemTime(Date.now() + 3 * MINUTE);
                for (; guesses < 5; guesses++) await prove(guessing, 'a guess');
            };
            const { findCredential } = edge.authRepository;
            // What a start reads once it is counted, and before its attempt is made.
            const read = vi.spyOn(edge.authRepository, 'findCredential');
            if (whileStarting)
                read.mockImplementationOnce(async (email) => {
                    await turn();
                    return findCredential(email);
                });
            const proof = await prove(cookie);
            read.mockRestore();
            if (!whileStarting) await turn();
            expect(guesses).toBe(5);
            expect((await edge.call('POST', '/recovery-key', proof, { cookie })).status).toBe(200);
            await edge.quiet();
            expect(edge.outbox.filter(({ kind }) => kind === 'password-attempts')).toEqual([]);
            await prove(guessing, 'a sixth guess');
            expect(await edge.notices('password-attempts')).toHaveLength(1);
        } finally {
            vi.useRealTimers();
        }
    },
    60_000,
);
