import { createCryptoSession } from '@hushos/crypto';
import { client } from '@hushos/crypto/server';
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';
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

test.each([
    ['tab', { code: true }],
    ['app', { app: true, code: true }],
])(
    'a code typed in the %s that asked sets the cookie the next step is asked under',
    async (_who, asks) => {
        const asked = await edge.call('POST', '/register/email', { email, ...asks });
        expect(asked).toMatchObject({ status: 200, enrollment: undefined });
        const code = codeIn(edge.verifications[0]!.text)!;
        const typed = { email, handle: asked.body.handle, code };

        // The right code without the right handle, as someone it was read out to would send it.
        // Asked again while its code happens to be the same one, which would be right for it.
        // An address gets three emails, so two are left.
        let stranger;
        for (const mail of [1, 2]) {
            stranger = await edge.call('POST', '/register/email', { email, code: true });
            expect(stranger.status).toBe(200);
            const other = codeIn(edge.verifications[mail]!.text);
            expect(other).toMatch(/^\d{6}$/);
            if (other !== code) break;
            stranger = undefined;
        }
        expect(
            await edge.call('POST', '/register/code', { ...typed, handle: stranger!.body.handle }),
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
    },
);

test.each([
    ['the phone apps up to 1.15.1', { app: true }],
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

/*
 * One browser has one enrollment cookie for all its tabs. `tab` is a page that verified an
 * address its own way; what it then sends goes under whatever cookie the browser holds by then.
 */
describe('two tabs of one browser verify two addresses', () => {
    const other = 'other@hush.example';

    async function byCode(address: string) {
        const asked = await edge.call('POST', '/register/email', { email: address, code: true });
        const code = codeIn(edge.verifications.at(-1)!.text)!;
        return edge.call('POST', '/register/code', {
            email: address,
            handle: asked.body.handle,
            code,
        });
    }
    async function byLink(address: string) {
        await edge.call('POST', '/register/email', { email: address });
        const token = linkIn(edge.verifications.at(-1)!.text);
        return edge.call('POST', '/register/verify', { token });
    }
    /* What a client sends for an account: the same maths and keys the web's worker makes. */
    async function details(enrollment: string, named: { enrollmentId?: string }) {
        const session = createCryptoSession();
        let id = 0;
        const own = (operation: string, input: unknown) =>
            session.handle({ id: ++id, operation, input } as Parameters<typeof session.handle>[0]);
        const start = await own('registerStart', { password: 'long enough words' });
        const started = await edge.call(
            'POST',
            '/register/start',
            { ...named, ...(start as object) },
            { enrollment },
        );
        const finish = async () => ({
            name: 'Maya',
            ...((await own('registerFinish', started.body)) as object),
        });
        return { started, finish };
    }

    test.each([
        ['codes', byCode, byCode],
        ['links', byLink, byLink],
        ['a code, then a link', byCode, byLink],
    ])('%s: the first tab makes no account for the second one’s address', async (_how, a, b) => {
        const first = await a(email);
        const mine = { enrollmentId: first.body.enrollment.id as string };
        // Its password step was under way, or not begun, when the other tab verified.
        const begun = await details(first.enrollment!, mine);
        const second = await b(other);
        // And the refusal leaves the cookie, the second tab's, where it is.
        const refused = {
            status: 409,
            body: { code: 'enrollment-changed' },
            enrollment: undefined,
        };
        const late = await details(second.enrollment!, mine);
        expect(late.started).toMatchObject(refused);
        expect(late.started.body).not.toHaveProperty('registrationResponse');
        expect(
            await edge.call(
                'POST',
                '/register/finish',
                { ...mine, ...(await begun.finish()) },
                { enrollment: second.enrollment! },
            ),
        ).toMatchObject(refused);

        // The tab that verified last goes on, for its own address.
        const named = { enrollmentId: second.body.enrollment.id as string };
        const last = await details(second.enrollment!, named);
        expect(
            await edge.call(
                'POST',
                '/register/finish',
                { ...named, ...(await last.finish()) },
                { enrollment: second.enrollment! },
            ),
        ).toMatchObject({ status: 200, body: { user: { email: other } } });
    });

    test('a phone app, which names no enrollment, makes its account as before', async () => {
        const opened = await byLink(email);
        await byLink(other);
        // It sends the token its own link gave it, whatever was verified since.
        const phone = await details(opened.enrollment!, {});
        expect(phone.started.status).toBe(200);
        expect(
            await edge.call('POST', '/register/finish', await phone.finish(), {
                enrollment: opened.enrollment!,
            }),
        ).toMatchObject({ status: 200, body: { user: { email } } });
    });
});

test('a duplicated tab goes on with what this browser verified; an older sign-up is not taken for it', async () => {
    const ask = async () => {
        const asked = await edge.call('POST', '/register/email', { email, code: true });
        return {
            email,
            handle: asked.body.handle as string,
            code: codeIn(edge.verifications.at(-1)!.text)!,
        };
    };
    const typed = await ask();
    const verified = await edge.call('POST', '/register/code', typed);
    const holding = { enrollment: verified.enrollment! };
    expect(await edge.call('POST', '/register/code', typed, holding)).toMatchObject({
        status: 200,
        body: { enrollment: { id: verified.body.enrollment.id } },
        // The cookie is not set again: late, it would replace what another tab has verified since.
        enrollment: undefined,
    });
    const later = await ask();
    const wrong = { ...later, code: String((Number(later.code) + 1) % 1e6).padStart(6, '0') };
    for (let n = 0; n < 4; n++) await edge.call('POST', '/register/code', wrong, holding);
    expect(await edge.call('POST', '/register/code', wrong, holding)).toMatchObject({
        status: 409,
        body: { code: 'code-over' },
        enrollment: undefined,
    });
});
