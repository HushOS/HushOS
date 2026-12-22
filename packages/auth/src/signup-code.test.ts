import type * as Emails from '@hushos/emails/server';
import type { AuthErrorCode } from './tokens';
import { createHash, randomBytes } from 'node:crypto';
import { afterAll, afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

/*
 * The code a sign-up's email carries (docs/opaque-auth-design.md, "The sign-up code"),
 * with the real functions against the test database. A "server" here is the auth modules
 * loaded afresh with an environment of their own, as another process would load them, on the
 * same database. Emails are composed from the real templates and kept instead of sent.
 */
process.env.APP_ORIGIN = 'https://hush.example';
process.env.EMAIL_ADAPTER = 'log';
process.env.EMAIL_FROM = 'HushOS <hushos@hushos.test>';
const SETUP = 'A'.repeat(120);
process.env.OPAQUE_SERVER_SETUP = SETUP;

type Sent = { to: string; subject: string; html: string; text: string };
const outbox: Sent[] = [];

vi.mock('@hushos/emails/server', async (importOriginal) => {
    const emails = await importOriginal<typeof Emails>();
    return {
        ...emails,
        sendVerificationEmail: async (
            ...input: Parameters<typeof emails.composeVerificationEmail>
        ) => void outbox.push(emails.composeVerificationEmail(...input)),
        sendAccountNotice: async (...input: Parameters<typeof emails.composeAccountNotice>) =>
            void outbox.push(emails.composeAccountNotice(...input)),
    };
});

const { closeDatabase, createTestAccount, resetDatabase } = await import('../../db/test/helpers');
const { registration } = await import('../../db/test/accounts');
const { authRepository, db, keyedHash } = await import('@hushos/db');
const { accountEnrollments, authRateLimits } = await import('@hushos/db/schema');
const { log } = await import('@hushos/logging');
const auth = await import('./server');
const codes = await import('./signup-code');

const NEW = 'new@hush.example';
const MAYA = 'maya@hush.example';
const CLIENT = '203.0.113.7';
const MINUTE = 60_000;

/* Pools of the extra servers a test started, closed after it. */
const others: { end(): Promise<void> }[] = [];

beforeEach(async () => {
    await resetDatabase();
    outbox.length = 0;
});
afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    process.env.OPAQUE_SERVER_SETUP = SETUP;
    await Promise.all(others.splice(0).map((pool) => pool.end()));
});
afterAll(closeDatabase);

/* Another process on the same database: its own modules, its own pool, the environment given. */
async function startServer(setup: string | undefined) {
    vi.resetModules();
    if (setup === undefined) delete process.env.OPAQUE_SERVER_SETUP;
    else process.env.OPAQUE_SERVER_SETUP = setup;
    const server = await import('./server');
    const database = await import('@hushos/db');
    others.push(database.db.$client);
    return server;
}

type Server = Pick<typeof auth, 'requestRegistrationEmail' | 'verifySignupCode'>;

/* Asks for a code as the web's sign-up page does, or the phone apps' (`app`), and reads the email. */
async function ask(email = NEW, { client = CLIENT, server = auth as Server, app = false } = {}) {
    const { handle } = await server.requestRegistrationEmail(email, 'register', client, undefined, {
        ...(app ? { app } : {}),
        code: true,
    });
    const mail = outbox.at(-1)!;
    return {
        email,
        handle: handle!,
        mail,
        code: /^(\d{6})$/m.exec(mail.text)?.[1] ?? null,
        link: /#verify=([A-Za-z0-9_-]{43})/.exec(mail.text)?.[1] ?? null,
    };
}
type Asked = Awaited<ReturnType<typeof ask>>;

/* Asks until the code is none of `taken`: two random codes are now and then the same one. */
async function askUnlike(taken: Asked[], ...input: Parameters<typeof ask>) {
    let asked = await ask(...input);
    while (taken.some(({ code }) => code === asked.code)) asked = await ask(...input);
    return asked;
}

/* What typing `code` answers: "ok", or the refusal's code. */
async function type(
    asked: Pick<Asked, 'email' | 'handle'>,
    code: string,
    { client = CLIENT, server = auth as Server } = {},
): Promise<'ok' | AuthErrorCode | undefined> {
    try {
        await server.verifySignupCode({ email: asked.email, handle: asked.handle, code }, client);
        return 'ok';
    } catch (error) {
        // By name: another server's modules have an AuthError class of their own.
        if ((error as Error).name !== 'AuthError') throw error;
        return (error as InstanceType<typeof auth.AuthError>).code;
    }
}
/* A code that is not this one. */
const wrong = (asked: Asked, n = 1) =>
    String((Number(asked.code ?? 0) + n) % 1_000_000).padStart(6, '0');

const sha = (value: string) => createHash('sha256').update(value).digest();
/* How many uses a budget has counted. */
async function spent(bucket: string) {
    const key = keyedHash(sha(`auth:signup-code:${bucket}`));
    const counted = await db.select().from(authRateLimits);
    return counted.find((row) => row.keyHash.equals(key))?.count ?? 0;
}
/* Leaves a budget with `count` uses counted, as that many wrong codes would. */
async function setSpent(bucket: string, count: number) {
    const keyHash = keyedHash(sha(`auth:signup-code:${bucket}`));
    const expiresAt = new Date(Date.now() + 24 * 60 * MINUTE);
    await db
        .insert(authRateLimits)
        .values({ keyHash, count, expiresAt })
        .onConflictDoUpdate({ target: authRateLimits.keyHash, set: { count } });
}
const rows = () => db.select().from(accountEnrollments);

describe('the code', () => {
    test('verifies the tab that asked, and spends the email’s link with it', async () => {
        const asked = await ask();
        const { enrollment, enrollmentToken } = await auth.verifySignupCode({
            email: ' New@Hush.example ',
            handle: asked.handle,
            code: asked.code!,
        });
        expect(enrollment).toMatchObject({ email: NEW, purpose: 'register' });
        expect(await auth.getEnrollment(enrollmentToken)).toMatchObject({ email: NEW });
        // How the web and the installed phones (1.15.1) tell a link that is over from any other
        // failure: without a match they say "This link didn’t work" instead.
        await expect(auth.verifyEmail(asked.link!)).rejects.toThrow(
            /expired|invalid|used|not valid|no longer/i,
        );
    });

    test('is not in the subject, and the email says to tell it to nobody before the link’s button', async () => {
        const { mail, code } = await ask();
        expect(mail.subject).not.toContain(code);
        // The first text of the body is what a locked phone shows.
        const preview = mail.html.slice(0, mail.html.indexOf('Confirm your email to get started.'));
        expect(preview).not.toContain(code);
        const warning = mail.text.indexOf('Don’t tell it to anyone, and we will never ask you');
        expect(warning).toBeGreaterThan(0);
        expect(warning).toBeLessThan(mail.text.indexOf('#verify='));
        expect(mail.text).not.toMatch(/\{\{/);
    });

    test('is worthless in a copy of the database: kept only under a key that is not there', async () => {
        const asked = await ask();
        const [row] = await rows();
        const stored = JSON.stringify(row, (_key, value: unknown) =>
            value && typeof value === 'object' && 'data' in value
                ? Buffer.from((value as { data: number[] }).data).toString('base64url')
                : value,
        );
        expect(stored).not.toContain(asked.code);
        expect(stored).not.toContain(asked.handle);
        // The thief knows everything but the key: the handle too, and every code to try. With
        // another key, the right code does not come out as the hash that is stored.
        await startServer('B'.repeat(120));
        const elsewhere = await import('./signup-code');
        const handleHash = sha(asked.handle);
        expect(codes.hashCode(handleHash, NEW, asked.code!).equals(row!.codeHash!)).toBe(true);
        expect(elsewhere.hashCode(handleHash, NEW, asked.code!).equals(row!.codeHash!)).toBe(false);
        // Bound to its handle and its address: a hash moved to another row fits nothing there.
        for (const moved of [
            codes.hashCode(sha('another handle'), NEW, asked.code!),
            codes.hashCode(handleHash, MAYA, asked.code!),
        ])
            expect(moved.equals(row!.codeHash!)).toBe(false);
    });

    test('fits only the handle it was made with, and a handle only its address', async () => {
        const first = await ask();
        const second = await askUnlike([first]);
        const other = await askUnlike([second], MAYA);
        expect(await type(first, second.code!)).toBe('code-wrong');
        expect(await type(second, other.code!)).toBe('code-wrong');
        expect(await type({ email: MAYA, handle: first.handle }, first.code!)).toBe(
            'code-unavailable',
        );
        expect(await type(first, first.code!)).toBe('ok');
    });

    test('after Send a new code, the old code is wrong and the old link still works', async () => {
        const old = await ask();
        const fresh = await askUnlike([old]);
        // The page keeps the newest handle only.
        expect(await type(fresh, old.code!)).toBe('code-wrong');
        expect(await type(fresh, fresh.code!)).toBe('ok');
        const { enrollment } = await auth.verifyEmail(old.link!);
        expect(enrollment).toMatchObject({ email: NEW, purpose: 'register' });
    });

    test('works for 30 minutes, also when the opened link has given the enrollment more', async () => {
        vi.useFakeTimers({ now: Date.now(), toFake: ['Date'] });
        const kept = await ask();
        const late = await ask(MAYA);
        vi.setSystemTime(Date.now() + 29 * MINUTE);
        expect(await type(kept, kept.code!)).toBe('ok');
        await auth.verifyEmail(late.link!);
        vi.setSystemTime(Date.now() + 1 * MINUTE);
        expect(await type(late, late.code!)).toBe('code-over');
    });
});

describe('only who can take a code gets one', () => {
    test.each([
        ['the phone apps up to 1.15.1', { app: true }, '?app=1'],
        ['a page from before codes', {}, ''],
    ])('%s: the link alone, and it works', async (_who, options, query) => {
        const reply = await auth.requestRegistrationEmail(
            NEW,
            'register',
            CLIENT,
            undefined,
            options,
        );
        expect(reply).toEqual({ message: expect.any(String) });
        const mail = outbox[0]!;
        expect(mail.text).toContain(`https://hush.example/register/complete${query}#verify=`);
        expect(mail.text).not.toMatch(/\b\d{6}\b/);
        expect(mail.text).not.toMatch(/\bcode\b/i);
        expect(await rows()).toEqual([
            expect.objectContaining({ codeHash: null, codeHandleHash: null }),
        ]);
        const link = /#verify=([A-Za-z0-9_-]{43})/.exec(mail.text)![1]!;
        expect((await auth.verifyEmail(link)).enrollment).toMatchObject({ email: NEW });
    });

    test('recovery has no code, and the database refuses one on a recovery', async () => {
        await createTestAccount({ email: MAYA });
        const reply = await auth.requestRegistrationEmail(MAYA, 'recover', CLIENT, undefined, {
            code: true,
        });
        expect(reply.handle).toBeUndefined();
        expect(outbox[0]!.text).not.toMatch(/\b\d{6}\b/);
        await expect(
            db.update(accountEnrollments).set({
                codeHandleHash: randomBytes(32),
                codeHash: randomBytes(32),
            }),
        ).rejects.toThrow();
    });
});

/* An app that sends `code` beside `app` is given what a page is, and nothing beyond it. */
describe('a phone app that can take a code', () => {
    test('gets one with its handle, beside a link the app opens; using the code spends the link', async () => {
        const asked = await ask(NEW, { app: true });
        expect(asked.handle).toMatch(codes.SIGNUP_HANDLE_PATTERN);
        expect(asked.mail.text).toContain('https://hush.example/register/complete?app=1#verify=');
        expect(await type(asked, wrong(asked))).toBe('code-wrong');
        expect(await type(asked, asked.code!)).toBe('ok');
        await expect(auth.verifyEmail(asked.link!)).rejects.toThrow(/expired/i);
        expect(await type(asked, asked.code!)).toBe('code-over');
    });

    test('its link, opened first, verifies the phone and leaves the code to work, as on the web', async () => {
        const asked = await ask(NEW, { app: true });
        const { enrollment, enrollmentToken } = await auth.verifyEmail(asked.link!);
        expect(enrollment).toMatchObject({ email: NEW, purpose: 'register' });
        expect(await type(asked, asked.code!)).toBe('ok');
        // One of them holds the enrollment, not both.
        expect(await auth.getEnrollment(enrollmentToken)).toBeNull();
    });

    test('shares the ten wrong codes of a day with the web: asking as the other gives no more', async () => {
        vi.useFakeTimers({ now: Date.now(), toFake: ['Date'] });
        const web = await ask();
        const phone = await ask(NEW, { app: true });
        const third = await ask(NEW, { app: true });
        for (let n = 1; n <= 5; n++) {
            await type(web, wrong(web, n));
            await type(phone, wrong(phone, n));
        }
        for (const bucket of [`email:${NEW}`, `client:${CLIENT}`, 'server'])
            expect(await spent(bucket), bucket).toBe(10);
        expect(await type(third, third.code!)).toBe('code-limited');
        // From here both are sent the link alone, and the app's still opens the app.
        vi.setSystemTime(Date.now() + 16 * MINUTE);
        for (const app of [false, true]) {
            const next = await ask(NEW, { client: '192.0.2.1', app });
            expect(next).toMatchObject({ handle: undefined, code: null });
            expect(next.mail.text).toContain(`/register/complete${app ? '?app=1' : ''}#verify=`);
            expect((await auth.verifyEmail(next.link!)).enrollment).toMatchObject({ email: NEW });
        }
    });

    test('its handle opens no other address’s code, nor another email’s for this one', async () => {
        const phone = await ask(NEW, { app: true });
        const web = await askUnlike([phone]);
        const maya = await askUnlike([phone], MAYA, { app: true });
        expect(await type({ email: MAYA, handle: phone.handle }, maya.code!)).toBe(
            'code-unavailable',
        );
        expect(await type(phone, maya.code!)).toBe('code-wrong');
        expect(await type(phone, web.code!)).toBe('code-wrong');
        expect(await type(maya, maya.code!)).toBe('ok');
    });
});

describe('guessing', () => {
    test('five wrong codes end the code, the right one included, and never the link', async () => {
        const asked = await ask();
        const answers = [];
        for (let n = 1; n <= 5; n++) answers.push(await type(asked, wrong(asked, n)));
        expect(answers).toEqual([
            'code-wrong',
            'code-wrong',
            'code-wrong',
            'code-wrong',
            'code-over',
        ]);
        expect(await type(asked, asked.code!)).toBe('code-over');
        expect((await auth.verifyEmail(asked.link!)).enrollment).toMatchObject({ email: NEW });
    });

    test('guesses sent at the same moment get five tries between them', async () => {
        const asked = await ask();
        const answers = await Promise.all(
            Array.from({ length: 24 }, (_, n) => type(asked, wrong(asked, n + 1))),
        );
        expect(answers).not.toContain('ok');
        // What was looked at, as the address's budget counted it.
        expect(await spent(`email:${NEW}`)).toBe(5);
        expect(await type(asked, asked.code!)).toBe('code-over');
    });

    test('ten wrong codes in a day for an address, from any clients and however many emails', async () => {
        const asks: Asked[] = [];
        vi.useFakeTimers({ now: Date.now(), toFake: ['Date'] });
        for (let n = 0; n < 3; n++) asks.push(await ask(NEW, { client: `198.51.100.${n}` }));
        const answers = await Promise.all(
            asks.flatMap((asked, a) =>
                Array.from({ length: 5 }, (_, n) =>
                    type(asked, wrong(asked, n + 1), { client: `198.51.100.${a * 10 + n}` }),
                ),
            ),
        );
        expect(answers.filter((answer) => answer === 'code-limited')).toHaveLength(5);
        // Emails go on, without a code to type.
        vi.setSystemTime(Date.now() + 16 * MINUTE);
        const next = await ask(NEW, { client: '192.0.2.1' });
        expect(next).toMatchObject({ handle: undefined, code: null });
        expect((await auth.verifyEmail(next.link!)).enrollment).toMatchObject({ email: NEW });
        // Somebody else is not affected, and a day later neither is this address.
        expect((await ask(MAYA, { client: '192.0.2.1' })).code).toMatch(/^\d{6}$/);
        vi.setSystemTime(Date.now() + 24 * 60 * MINUTE);
        const tomorrow = await ask(NEW, { client: '192.0.2.1' });
        expect(await type(tomorrow, tomorrow.code!)).toBe('ok');
    });

    test('one client gets twenty wrong codes in a day, and past them spends nothing of the server’s', async () => {
        await setSpent(`client:${CLIENT}`, 19);
        const asked = await ask();
        expect(await type(asked, wrong(asked))).toBe('code-wrong');
        expect(await spent('server')).toBe(1);
        expect(await type(asked, asked.code!)).toBe('code-limited');
        expect(await spent('server')).toBe(1);
        expect(await spent(`email:${NEW}`)).toBe(1);
        // The same emailed code, from another client, is still good.
        expect(await type(asked, asked.code!, { client: '192.0.2.1' })).toBe('ok');
        expect((await ask(MAYA)).code).toBeNull();
    });

    test('right codes at the same moment never use up the last wrong one the server allows', async () => {
        const asks: Asked[] = [];
        for (let n = 0; n < 8; n++)
            asks.push(await ask(`person-${n}@hush.example`, { client: `198.51.100.${n}` }));
        await setSpent('server', codes.SIGNUP_CODE_WRONG_PER_SERVER - 1);
        const answers = await Promise.all(
            asks.map((asked, n) => type(asked, asked.code!, { client: `198.51.100.${n}` })),
        );
        expect(answers).toContain('ok');
        expect(answers.filter((answer) => answer !== 'ok' && answer !== 'code-limited')).toEqual(
            [],
        );
        // None of the eight was wrong, so codes are as open as they were.
        expect(await spent('server')).toBe(codes.SIGNUP_CODE_WRONG_PER_SERVER - 1);
        expect((await ask(MAYA, { client: '192.0.2.1' })).code).toMatch(/^\d{6}$/);
        // One refused meanwhile was not looked at: it is still good.
        for (const [n, asked] of asks.entries())
            if (answers[n] !== 'ok')
                expect(await type(asked, asked.code!, { client: `198.51.100.${n}` })).toBe('ok');
    });

    test('a try that is refused costs none of the budgets, whichever one is spent', async () => {
        const asked = await ask();
        const budgets = [`client:${CLIENT}`, `email:${NEW}`, 'server'];
        const limits = [
            codes.SIGNUP_CODE_WRONG_PER_CLIENT,
            codes.SIGNUP_CODE_WRONG_PER_EMAIL,
            codes.SIGNUP_CODE_WRONG_PER_SERVER,
        ];
        vi.spyOn(log, 'warn').mockImplementation(() => {});
        for (const [full, bucket] of budgets.entries()) {
            const before = limits.map((limit, n) => (n === full ? limit : 3));
            for (const [n, budget] of budgets.entries()) await setSpent(budget, before[n]!);
            expect(await type(asked, wrong(asked)), bucket).toBe('code-limited');
            expect(await Promise.all(budgets.map(spent)), bucket).toEqual(before);
        }
    });

    test('a right code taken as the day ends gives nothing back to the next day', async () => {
        vi.useFakeTimers({ now: Date.now(), toFake: ['Date'] });
        const taken = await codes.takeTry(randomBytes(32), NEW, CLIENT);
        if (typeof taken === 'string') throw new Error(taken);
        vi.setSystemTime(Date.now() + 24 * 60 * MINUTE);
        // Somebody's wrong code starts the next day before that one is given back.
        const asked = await ask();
        expect(await type(asked, wrong(asked))).toBe('code-wrong');
        await codes.giveBack(taken);
        for (const bucket of ['server', `client:${CLIENT}`, `email:${NEW}`])
            expect(await spent(bucket), bucket).toBe(1);
    });

    test('one IPv6 network is one client: addresses in a /64 share the twenty', async () => {
        const asked = await ask(NEW, { client: '2001:db8:1:2::1' });
        for (let n = 1; n <= 4; n++)
            await type(asked, wrong(asked, n), { client: `2001:db8:1:2::${n}` });
        expect(await spent('client:2001:db8:1:2::/64')).toBe(4);
        const second = await ask(MAYA, { client: '2001:db8:1:2:ffff::1' });
        // A fifth address of that network has no tries left; the network beside it has its own.
        await setSpent('client:2001:db8:1:2::/64', 20);
        expect(await type(second, second.code!, { client: '2001:db8:1:2:bbbb::7' })).toBe(
            'code-limited',
        );
        expect(await type(second, second.code!, { client: '2001:db8:1:3::1' })).toBe('ok');
    });

    test('and one client for the twenty emails an hour', async () => {
        const answers = [];
        for (let n = 0; n < 21; n++)
            answers.push(
                await auth
                    .requestRegistrationEmail(
                        `person-${n}@hush.example`,
                        'register',
                        `2001:db8:1:2::${n.toString(16)}`,
                    )
                    .then(
                        () => 200,
                        (error: InstanceType<typeof auth.AuthError>) => error.status,
                    ),
            );
        expect(answers).toEqual([...Array<number>(20).fill(200), 429]);
    });

    test('three hundred wrong codes on the server pause codes, not links, and the log says so once', async () => {
        const warn = vi.spyOn(log, 'warn').mockImplementation(() => {});
        await setSpent('server', codes.SIGNUP_CODE_WRONG_PER_SERVER - 1);
        const asked = await ask();
        const second = await ask(MAYA, { client: '192.0.2.1' });
        expect(await type(asked, wrong(asked))).toBe('code-wrong');
        expect(warn).not.toHaveBeenCalled();
        expect(await type(second, second.code!, { client: '192.0.2.1' })).toBe('code-limited');
        const next = await ask('someone@hush.example', { client: '192.0.2.9' });
        expect(next).toMatchObject({ handle: undefined, code: null });
        expect((await auth.verifyEmail(second.link!)).enrollment).toMatchObject({ email: MAYA });
        expect(warn).toHaveBeenCalledTimes(1);
        const said = JSON.stringify(warn.mock.calls);
        expect(said).toContain('raise SIGNUP_CODE_WRONG_PER_SERVER');
        for (const secret of [MAYA, NEW, '192.0.2', CLIENT, second.code!, second.handle])
            expect(said).not.toContain(secret);
    });

    test('the next day’s pause is logged too, though less than a day after the first', async () => {
        const warn = vi.spyOn(log, 'warn').mockImplementation(() => {});
        vi.useFakeTimers({ now: Date.now(), toFake: ['Date'] });
        await setSpent('server', codes.SIGNUP_CODE_WRONG_PER_SERVER);
        // Noticed 23 hours into the day it counts, twice.
        vi.setSystemTime(Date.now() + 23 * 60 * MINUTE);
        await ask();
        await ask(MAYA);
        expect(warn).toHaveBeenCalledTimes(1);
        // The next day's budget begins with a wrong code, and is spent within the hour.
        vi.setSystemTime(Date.now() + 2 * 60 * MINUTE);
        const asked = await ask('later@hush.example');
        expect(await type(asked, wrong(asked))).toBe('code-wrong');
        await setSpent('server', codes.SIGNUP_CODE_WRONG_PER_SERVER);
        await ask('last@hush.example', { client: '192.0.2.44' });
        expect(warn).toHaveBeenCalledTimes(2);
    });

    test('a right code stands when the count of wrong ones can’t be put right', async () => {
        const warn = vi.spyOn(log, 'warn').mockImplementation(() => {});
        const asked = await ask();
        await db.$client.query(`
            create function refuse_release() returns trigger language plpgsql
                as $$ begin raise exception 'no release'; end $$;
            create trigger refuse_release before delete on auth_rate_limits
                for each row execute function refuse_release();`);
        try {
            const { enrollmentToken } = await auth.verifySignupCode(
                { email: NEW, handle: asked.handle, code: asked.code! },
                CLIENT,
            );
            expect(await auth.getEnrollment(enrollmentToken)).toMatchObject({ email: NEW });
        } finally {
            await db.$client.query('drop function refuse_release cascade');
        }
        expect(warn).toHaveBeenCalledTimes(3);
        expect(JSON.stringify(warn.mock.calls)).not.toContain(NEW);
    });

    test('right codes spend nothing, however many sign up', async () => {
        for (let n = 0; n < 12; n++) {
            const asked = await ask(`person-${n}@hush.example`);
            expect(await type(asked, asked.code!)).toBe('ok');
        }
        expect(await spent('server')).toBe(0);
        expect(await spent(`client:${CLIENT}`)).toBe(0);
        expect(await spent('email:person-3@hush.example')).toBe(0);
    });

    test('a handle nobody was given spends nothing, and one respelled has no tries of its own', async () => {
        const made = randomBytes(56).toString('base64url');
        expect(await type({ email: NEW, handle: made }, '123456')).toBe('code-unavailable');
        const asked = await ask();
        for (let n = 1; n <= 5; n++) await type(asked, wrong(asked, n));
        const before = await spent(`email:${NEW}`);
        // The last character carries two spare bits: these decode to the same bytes.
        const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
        const last = alphabet.indexOf(asked.handle.at(-1)!);
        for (const bits of [1, 2, 3]) {
            const respelled = asked.handle.slice(0, -1) + alphabet[last ^ bits];
            expect(Buffer.from(respelled, 'base64url')).toEqual(
                Buffer.from(asked.handle, 'base64url'),
            );
            expect(await type({ email: NEW, handle: respelled }, asked.code!)).toBe(
                'code-unavailable',
            );
        }
        expect(await spent(`email:${NEW}`)).toBe(before);
    });
});

describe('two holders of one handle: a duplicated tab, or a page back from the browser’s cache', () => {
    test('the right code sent by both at once verifies one; the other hears it is used', async () => {
        const asked = await ask();
        const answers = await Promise.all([type(asked, asked.code!), type(asked, asked.code!)]);
        expect(new Set(answers)).toEqual(new Set(['code-over', 'ok']));
        expect(await spent('server')).toBe(0);
        // Later too: a page brought back with Back still holds the handle and the digits.
        expect(await type(asked, asked.code!)).toBe('code-over');
    });

    test('the browser that used the code goes on with it, out of tries or not', async () => {
        const asked = await ask();
        for (let n = 1; n <= 4; n++) await type(asked, wrong(asked, n));
        const typed = { email: NEW, handle: asked.handle, code: asked.code! };
        const first = await auth.verifySignupCode(typed, CLIENT);
        // The fifth try was the right one, so the twin has none left.
        const twin = await auth.verifySignupCode(typed, CLIENT, first.enrollmentToken);
        expect(twin.enrollment).toEqual(first.enrollment);
        // Not a new token, nor the old one again: the browser has it, or a later one by now.
        expect(twin.enrollmentToken).toBeNull();
        // Another browser that holds the handle, but not what was verified, gets nothing.
        await expect(auth.verifySignupCode(typed, CLIENT, null)).rejects.toMatchObject({
            code: 'code-over',
        });
    });

    test('the email’s link opened here is not its code used: a code that is over stays over', async () => {
        const asked = await ask();
        const { enrollmentToken: held } = await auth.verifyEmail(asked.link!);
        for (let n = 1; n <= 5; n++) await type(asked, wrong(asked, n));
        await expect(
            auth.verifySignupCode(
                { email: NEW, handle: asked.handle, code: asked.code! },
                CLIENT,
                held,
            ),
        ).rejects.toMatchObject({ code: 'code-over' });
        // And what the link gave is as good as it was.
        expect(await auth.getEnrollment(held)).toMatchObject({ email: NEW });
    });

    test('a code that is over never brings back an older sign-up for the same address', async () => {
        const older = await ask();
        const { enrollmentToken: held } = await auth.verifySignupCode(
            { email: NEW, handle: older.handle, code: older.code! },
            CLIENT,
        );
        // Started again, with another plan say, and then the tries of the new code run out.
        const asked = await ask();
        for (let n = 1; n <= 5; n++) await type(asked, wrong(asked, n));
        const again = () =>
            auth.verifySignupCode(
                { email: NEW, handle: asked.handle, code: asked.code! },
                CLIENT,
                held,
            );
        await expect(again()).rejects.toMatchObject({ code: 'code-over' });
        expect(await auth.getEnrollment(held)).toMatchObject({ email: NEW });
    });

    test('they share the five tries', async () => {
        const asked = await ask();
        const duplicate = { ...asked };
        for (let n = 1; n <= 3; n++) await type(asked, wrong(asked, n));
        expect(await type(duplicate, wrong(asked, 4))).toBe('code-wrong');
        expect(await type(duplicate, wrong(asked, 5))).toBe('code-over');
        expect(await type(asked, asked.code!)).toBe('code-over');
    });
});

describe('the link opened somewhere else', () => {
    test('gives the asking tab nothing, and leaves its code to work: a scanner may have opened it', async () => {
        const asked = await ask();
        const { enrollmentToken: scanner } = await auth.verifyEmail(asked.link!);
        // The asking tab may be a stranger's who typed this address: only the code moves it on.
        expect(await type(asked, wrong(asked))).toBe('code-wrong');
        expect(await auth.getEnrollment(scanner)).toMatchObject({ email: NEW });
        const { enrollmentToken } = await auth.verifySignupCode({
            email: NEW,
            handle: asked.handle,
            code: asked.code!,
        });
        expect(await auth.getEnrollment(enrollmentToken)).toMatchObject({ email: NEW });
        // One browser holds the enrollment, not two.
        expect(await auth.getEnrollment(scanner)).toBeNull();
    });

    test('and the account made there: the code opens nothing, and does not say an account was made', async () => {
        const asked = await ask();
        const { enrollmentToken } = await auth.verifyEmail(asked.link!);
        const made = await authRepository.registerAccount({
            enrollmentTokenHash: sha(enrollmentToken),
            ...registration(),
        });
        expect(made.status).toBe('created');
        expect(await type(asked, asked.code!)).toBe('code-wrong');
        expect(await rows()).toEqual([]);
    });
});

describe('an address that has an account', () => {
    test.each([
        ['a page', { code: true }],
        ['a phone app', { app: true, code: true }],
    ])(
        'gives %s the same answers as one that has none, to the last try and past the last minute',
        async (_who, options) => {
            await createTestAccount({ email: MAYA });
            vi.useFakeTimers({ now: Date.now(), toFake: ['Date'] });
            const seen: unknown[][] = [];
            for (const email of [MAYA, NEW]) {
                const reply = await auth.requestRegistrationEmail(
                    email,
                    'register',
                    CLIENT,
                    undefined,
                    options,
                );
                const untouched = await auth.requestRegistrationEmail(
                    email,
                    'register',
                    CLIENT,
                    undefined,
                    options,
                );
                const answers: unknown[] = [
                    Object.keys(reply),
                    reply.message,
                    reply.handle!.length,
                ];
                const code = /^(\d{6})$/m.exec(outbox.at(-2)!.text)?.[1];
                const typed = { email, handle: reply.handle! };
                for (let n = 1; n <= 6; n++)
                    answers.push(await type(typed, wrong({ code: code ?? null } as Asked, n)));
                answers.push(await spent(`email:${email}`));
                vi.setSystemTime(Date.now() + 30 * MINUTE);
                answers.push(await type({ email, handle: untouched.handle! }, '000000'));
                seen.push(answers);
            }
            expect(seen[0]).toEqual(seen[1]);
            expect(seen[0]).toContain('code-wrong');
            // And nothing was made for it: no row, and no code in what it was sent.
            expect((await rows()).filter((row) => row.normalizedEmail === MAYA)).toEqual([]);
            const notice = outbox.find((mail) => mail.to === MAYA)!;
            expect(notice.subject).toBe('You already have an account · HushOS');
            expect(notice.text).not.toMatch(/\b\d{6}\b/);
        },
    );
});

describe('two servers', () => {
    test('sharing OPAQUE_SERVER_SETUP: one’s code works on the other, once, with the same five tries', async () => {
        const other = await startServer(SETUP);
        const asked = await ask();
        const answers = await Promise.all([
            type(asked, asked.code!),
            type(asked, asked.code!, { server: other }),
        ]);
        expect(new Set(answers)).toEqual(new Set(['code-over', 'ok']));

        const guessed = await ask(MAYA, { server: other });
        const guesses = await Promise.all(
            Array.from({ length: 16 }, (_, n) =>
                type(guessed, wrong(guessed, n + 1), { server: n % 2 ? other : auth }),
            ),
        );
        expect(guesses).not.toContain('ok');
        expect(await spent(`email:${MAYA}`)).toBe(5);
        expect(await type(guessed, guessed.code!, { server: other })).toBe('code-over');
    });

    test('with clocks apart: five tries, also when the one that counts them is behind', async () => {
        vi.useFakeTimers({ now: Date.now(), toFake: ['Date'] });
        const now = Date.now();
        // Made by a server five minutes ahead, so good for five minutes more by this one's clock.
        vi.setSystemTime(now + 5 * MINUTE);
        const asked = await ask();
        vi.setSystemTime(now);
        for (let n = 1; n <= 5; n++) await type(asked, wrong(asked, n));
        vi.setSystemTime(now + 31 * MINUTE);
        expect(await type(asked, asked.code!)).toBe('code-over');
    });

    test('with none set, one can’t read the other’s: it says so, counts nothing, and the link works on both', async () => {
        const first = await startServer(undefined);
        const second = await startServer(undefined);
        const asked = await ask(NEW, { server: first });
        const counted = await db.select().from(authRateLimits);
        for (let n = 0; n < 6; n++)
            expect(await type(asked, asked.code!, { server: second })).toBe('code-unavailable');
        expect(await db.select().from(authRateLimits)).toEqual(counted);
        expect((await second.verifyEmail(asked.link!)).enrollment).toMatchObject({ email: NEW });
        // No try was lost where the code was made.
        expect(await type(asked, asked.code!, { server: first })).toBe('ok');
    });
});
