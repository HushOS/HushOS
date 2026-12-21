import { client } from '@hushos/crypto/server';
import { afterAll, beforeAll, beforeEach, expect, test } from 'vitest';
import { loadEdge, type Edge } from '@/test/auth-edge.server';

/*
 * The sign-up code through the HTTP edge, as a browser, an older page and a phone app send it
 * (docs/opaque-auth-design.md, "The sign-up code"). The rules themselves are tested beside
 * them (packages/auth/src/signup-code.test.ts); here, that the routes and their schemas pass
 * on what the rules need and nothing else gets through.
 */
let edge: Edge;
const email = 'new@hush.example';

beforeAll(async () => {
    edge = await loadEdge();
});
beforeEach(async () => {
    await edge.resetDatabase();
    edge.verifications.length = 0;
});
afterAll(() => edge.closeDatabase());

const codeIn = (text: string) => /^(\d{6})$/m.exec(text)?.[1];
const linkIn = (text: string) => /#verify=([A-Za-z0-9_-]{43})/.exec(text)![1]!;

test('a code typed in the tab that asked sets the cookie the next step is asked under', async () => {
    const asked = await edge.call('POST', '/register/email', { email, code: true });
    expect(asked).toMatchObject({ status: 200, enrollment: undefined });
    const code = codeIn(edge.verifications[0]!.text)!;
    const typed = { email, handle: asked.body.handle, code };

    // The right code without the right handle, as someone it was read out to would send it.
    const stranger = await edge.call('POST', '/register/email', { email, code: true });
    expect(
        await edge.call('POST', '/register/code', { ...typed, handle: stranger.body.handle }),
    ).toMatchObject({ status: 400, body: { code: 'code-wrong' }, enrollment: undefined });

    const verified = await edge.call('POST', '/register/code', typed);
    expect(verified).toMatchObject({ status: 200, body: { enrollment: { email } } });
    const cookie = { enrollment: verified.enrollment! };
    expect((await edge.call('GET', '/register', undefined, cookie)).body).toMatchObject({
        enrollment: { email },
    });
    const { registrationRequest } = client.startRegistration({ password: 'long enough words' });
    expect(
        await edge.call('POST', '/register/start', { registrationRequest }, cookie),
    ).toMatchObject({ status: 200, body: { userId: verified.body.enrollment.id } });
    expect(await edge.call('POST', '/register/code', typed)).toMatchObject({
        status: 409,
        body: { code: 'code-over' },
    });
});

test.each([
    ['the phone apps', { app: true }],
    ['an older page', {}],
])('%s, asking as they do today, get a link that works and no code', async (_who, body) => {
    const asked = await edge.call('POST', '/register/email', { email, ...body });
    expect(asked.body).toEqual({ message: expect.any(String) });
    const { text } = edge.verifications[0]!;
    expect(codeIn(text)).toBeUndefined();
    const opened = await edge.call('POST', '/register/verify', { token: linkIn(text) });
    expect(opened).toMatchObject({
        status: 200,
        body: { enrollment: { email, purpose: 'register' } },
        enrollment: expect.any(String),
    });
});

/*
 * What lets a page and a server of different releases meet: a request for a code reaches a
 * server from before codes as an ordinary one with a field it does not know.
 */
test('a field this server does not know is ignored, not refused', async () => {
    const asked = await edge.call('POST', '/register/email', { email, later: true });
    expect(asked).toMatchObject({ status: 200, body: { message: expect.any(String) } });
    expect(edge.verifications).toHaveLength(1);
});

test('what is not six digits, or comes from another site, is refused before it is looked at', async () => {
    const asked = await edge.call('POST', '/register/email', { email, code: true });
    const code = codeIn(edge.verifications[0]!.text)!;
    const typed = { email, handle: asked.body.handle, code };
    for (const odd of [`${code}0`, code.slice(1), ` ${code}`, '', '１２３４５６'])
        expect((await edge.call('POST', '/register/code', { ...typed, code: odd })).status).toBe(
            400,
        );
    expect(
        (await edge.call('POST', '/register/code', typed, { origin: 'https://evil.example' }))
            .status,
    ).toBe(403);
    // None of them cost a try.
    expect((await edge.call('POST', '/register/code', typed)).status).toBe(200);
});
