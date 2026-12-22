import { client } from '@hushos/crypto/server';
import { afterAll, beforeAll, beforeEach, expect, test } from 'vitest';
import { loadEdge, PASSWORD, type Edge } from '@/test/auth-edge.server';

/*
 * One browser has one enrollment cookie for all its tabs, so a password reset names the one its
 * page was opened for (docs/opaque-auth-design.md): a tab left on one address must not try its
 * recovery phrase, or its new password, on the account of an address verified in another tab.
 */
let edge: Edge;
const changed = { status: 409, body: { code: 'enrollment-changed' }, enrollment: undefined };
const NEW = 'a new password entirely';

beforeAll(async () => {
    edge = await loadEdge();
});
beforeEach(async () => {
    await edge.resetDatabase();
    edge.verifications.length = 0;
});
afterAll(() => edge.closeDatabase());

/* The emailed link opened: what the browser then holds, and what its page knows. */
async function verify(flow: 'register' | 'recover', email: string) {
    await edge.call('POST', `/${flow}/email`, { email });
    const token = /#verify=([A-Za-z0-9_-]{43})/.exec(edge.verifications.at(-1)!.text)![1]!;
    const opened = await edge.call('POST', '/register/verify', { token });
    return { cookie: opened.enrollment!, id: opened.body.enrollment.id as string };
}
const request = () => client.startRegistration({ password: NEW }).registrationRequest;

test.each(['recover', 'register'] as const)(
    'a reset is refused before it begins once another tab has verified an address (%s)',
    async (flow) => {
        const maya = await edge.account();
        const other = flow === 'recover' ? (await edge.account()).email : 'new@hush.example';
        const mine = await verify('recover', maya.email);
        const theirs = await verify(flow, other);
        const start = (enrollmentId: string, enrollment: string) =>
            edge.call(
                'POST',
                '/recover/start',
                { enrollmentId, registrationRequest: request() },
                { enrollment },
            );
        const refused = await start(mine.id, theirs.cookie);
        expect(refused).toMatchObject(changed);
        // Nothing of the other account's came with it, and no reset was begun on it.
        expect(refused.body).not.toHaveProperty('recovery');
        expect(await edge.db.select().from(edge.schema.accountRecoveryAttempts)).toEqual([]);
        // Under its own cookie the same page goes on.
        expect(await start(mine.id, mine.cookie)).toMatchObject({
            status: 200,
            body: { userId: maya.userId },
        });
    },
);

test('and before it ends: the password stays as it was', async () => {
    const maya = await edge.account();
    const joel = await edge.account();
    const theirs = await verify('recover', joel.email);
    const { reply } = await edge.reset(maya, maya.phrase, NEW, {
        named: true,
        finishUnder: theirs.cookie,
    });
    expect(reply).toMatchObject(changed);
    for (const who of [maya, joel])
        expect((await edge.signIn(who, { password: PASSWORD })).status).toBe(200);
});

test.each([
    ['the web, which names its enrollment', true],
    ['a phone app, which names none', false],
])('%s, resets as before', async (_who, named) => {
    const maya = await edge.account();
    const { reply } = await edge.reset(maya, maya.phrase, NEW, { named });
    expect(reply.status).toBe(200);
    expect((await edge.signIn(maya, { password: NEW })).status).toBe(200);
});
