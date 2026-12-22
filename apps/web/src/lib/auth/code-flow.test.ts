import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { createCodeFlow } from './code-flow';
import { readSent, rememberSent, sentIn } from './link-sent';

/*
 * The code step's order of things: what may run at once, which handle a code goes with, and
 * whose answer still counts. The server is a queue of answers given by hand, so each test says
 * exactly when one comes.
 */
type Answer<T> = { resolve: (value: T) => void; reject: (cause: unknown) => void };
type Verified = { enrollment: { id: string; email: string; purpose: string } };

const maya = { email: 'maya@hush.example', purpose: 'register', handle: 'maya-1' } as const;
const joel = { email: 'joel@hush.example', purpose: 'register', handle: 'joel-1' } as const;
const ok = { enrollment: { id: 'e1', email: maya.email, purpose: 'register' } };
const refused = (code: string, message = code) => Object.assign(new Error(message), { code });
const settled = () => new Promise((resolve) => setTimeout(resolve, 0));

function open() {
    const checks: (Answer<Verified> & { sent: { handle: string; code: string } })[] = [];
    const emails: Answer<{ message: string; handle?: string }>[] = [];
    const onVerified = vi.fn(async (_id: string) => {});
    const onLinkOnly = vi.fn();
    const flow = createCodeFlow({
        sent: () => {
            const sent = sentIn(readSent(), 'register');
            return sent?.handle ? { ...sent, handle: sent.handle } : null;
        },
        verifySignupCode: (sent) =>
            new Promise((resolve, reject) => checks.push({ sent, resolve, reject })),
        sendAgain: () => new Promise((resolve, reject) => emails.push({ resolve, reject })),
        onVerified,
        onLinkOnly,
        cue: () => {},
    });
    /* The sixth digit sends the code by itself, as the field does. */
    const enter = (code: string) => {
        flow.type(code);
        if (code.length === 6) void flow.check();
    };
    return { flow, checks, emails, onVerified, onLinkOnly, enter, now: flow.state.getState };
}

beforeEach(() => rememberSent(maya));
afterEach(() => sessionStorage.clear());

describe('one thing at a time', () => {
    test('digits typed while a new code is on its way wait for its handle, then go by themselves', async () => {
        const page = open();
        page.enter('111111');
        page.checks[0]!.reject(refused('code-wrong'));
        await settled();
        page.flow.type('1111');
        void page.flow.sendAgain();
        expect(page.now().code).toBe('');
        // The email is there before the answer is: typed or filled in, and Enter pressed too.
        page.enter('222222');
        void page.flow.check();
        expect(page.checks).toHaveLength(1);
        page.emails[0]!.resolve({ message: '', handle: 'maya-2' });
        await settled();
        expect(page.checks).toHaveLength(2);
        expect(page.checks[1]!.sent).toMatchObject({ handle: 'maya-2', code: '222222' });
    });

    test('half a code typed meanwhile stays, and is not sent', async () => {
        const page = open();
        void page.flow.sendAgain();
        page.enter('222');
        page.emails[0]!.resolve({ message: '', handle: 'maya-2' });
        await settled();
        expect(page.now()).toMatchObject({ code: '222', wrong: '', resent: true, doing: null });
        expect(page.checks).toHaveLength(0);
    });

    test('no new email while a code is checked, and no second check or email beside the first', () => {
        const page = open();
        page.enter('111111');
        void page.flow.check();
        void page.flow.sendAgain();
        expect([page.checks.length, page.emails.length]).toEqual([1, 0]);
        const second = open();
        void second.flow.sendAgain();
        void second.flow.sendAgain();
        expect(second.emails).toHaveLength(1);
    });

    test('an email that could not be sent leaves the digits, for the code there still is', async () => {
        const page = open();
        void page.flow.sendAgain();
        page.enter('111111');
        page.emails[0]!.reject(new Error('Too many requests.'));
        await settled();
        expect(page.now()).toMatchObject({ code: '111111', failed: 'Too many requests.' });
        void page.flow.check();
        expect(page.checks[0]!.sent).toMatchObject({ handle: 'maya-1' });
    });
});

describe('after Use another email', () => {
    test('a right code’s answer does not move the page', async () => {
        const page = open();
        page.enter('111111');
        page.flow.leave();
        page.checks[0]!.resolve(ok);
        await settled();
        expect(page.onVerified).not.toHaveBeenCalled();
    });

    test.each(['code-limited', 'code-wrong', 'code-over'])(
        'nor does a refusal (%s) say anything',
        async (code) => {
            const page = open();
            page.enter('111111');
            page.flow.leave();
            page.checks[0]!.reject(refused(code));
            await settled();
            expect(page.onLinkOnly).not.toHaveBeenCalled();
            expect(page.now()).toMatchObject({ wrong: '', failed: '' });
        },
    );

    test('an email sent again for the first address leaves the second’s handle in place', async () => {
        const page = open();
        void page.flow.sendAgain();
        page.flow.leave();
        rememberSent(joel);
        page.emails[0]!.resolve({ message: '', handle: 'maya-2' });
        await settled();
        expect(readSent()).toBe(JSON.stringify(joel));
        expect(page.now().resent).toBe(false);
    });
});

describe('left, and come back to', () => {
    test('the newest email’s handle is the one kept, though the older answer comes first', async () => {
        const before = open();
        void before.flow.sendAgain();
        before.flow.leave();
        const page = open();
        void page.flow.sendAgain();
        before.emails[0]!.resolve({ message: '', handle: 'maya-2' });
        await settled();
        page.enter('333333');
        page.emails[0]!.resolve({ message: '', handle: 'maya-3' });
        await settled();
        expect(page.now().resent).toBe(true);
        expect(page.checks[0]!.sent).toMatchObject({ handle: 'maya-3', code: '333333' });
    });

    test('a further email that is refused does not cost the one that was sent', async () => {
        // The third is on its way when the person leaves; back again, the fourth is one too many.
        const before = open();
        void before.flow.sendAgain();
        before.flow.leave();
        const page = open();
        void page.flow.sendAgain();
        page.emails[0]!.reject(Object.assign(new Error('Too many emails.'), { status: 429 }));
        await settled();
        expect(page.now().failed).toBe('Too many emails.');
        before.emails[0]!.resolve({ message: '', handle: 'maya-3' });
        await settled();
        page.enter('333333');
        expect(page.checks[0]!.sent).toMatchObject({ handle: 'maya-3' });
    });

    test('an answer older than the one kept is dropped', async () => {
        const before = open();
        void before.flow.sendAgain();
        before.flow.leave();
        const page = open();
        void page.flow.sendAgain();
        page.emails[0]!.resolve({ message: '', handle: 'maya-3' });
        await settled();
        before.emails[0]!.resolve({ message: '', handle: 'maya-2' });
        await settled();
        page.enter('333333');
        expect(page.checks[0]!.sent).toMatchObject({ handle: 'maya-3' });
    });

    test('nor does an old answer reach a new sign-up for the same address', async () => {
        const before = open();
        void before.flow.sendAgain();
        before.flow.leave();
        rememberSent(joel);
        const again = { ...maya, intent: { plan: 'plan-2' }, handle: 'maya-9' };
        rememberSent(again);
        before.emails[0]!.resolve({ message: '', handle: 'maya-2' });
        await settled();
        expect(readSent()).toBe(JSON.stringify(again));
    });

    test('a late answer brings nothing back once the address is gone, signed out or its link used', async () => {
        const page = open();
        void page.flow.sendAgain();
        sessionStorage.clear();
        page.emails[0]!.resolve({ message: '', handle: 'maya-2' });
        await settled();
        expect(readSent()).toBeNull();
        expect(page.now().resent).toBe(false);
    });

    test('an email asked for before leaving is the newest until another is asked for', async () => {
        const before = open();
        void before.flow.sendAgain();
        before.flow.leave();
        const page = open();
        before.emails[0]!.resolve({ message: '', handle: 'maya-2' });
        await settled();
        page.enter('222222');
        expect(page.checks[0]!.sent).toMatchObject({ handle: 'maya-2' });
    });
});

describe('what an answer asks of the page', () => {
    test('a right code goes on with the enrollment it verified, busy until the next page is there', async () => {
        const page = open();
        let loaded!: () => void;
        page.onVerified.mockImplementation(() => new Promise<void>((done) => (loaded = done)));
        page.enter('111111');
        page.checks[0]!.resolve(ok);
        await settled();
        expect(page.onVerified).toHaveBeenCalledExactlyOnceWith('e1');
        // Going on is leaving too, and must not free the field meanwhile.
        page.flow.leave();
        expect(page.now().doing).toBe('checking');
        loaded();
        await settled();
        expect(page.now().doing).toBeNull();
    });

    test('a code that is over is said, and never taken for a sign-up this browser already had', async () => {
        const page = open();
        page.enter('111111');
        page.checks[0]!.reject(refused('code-over', 'This code no longer works.'));
        await settled();
        expect(page.now()).toMatchObject({ code: '', wrong: 'This code no longer works.' });
        expect(page.onVerified).not.toHaveBeenCalled();
    });

    test.each([
        ['codes are paused', refused('code-limited', 'Too many wrong codes.'), /Too many/],
        ['the server knows no codes', Object.assign(new Error('x'), { status: 404 }), /the link/],
    ])('%s: only the link is left', async (_why, cause, said) => {
        const page = open();
        page.enter('111111');
        page.checks[0]!.reject(cause);
        await settled();
        expect(page.onLinkOnly).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining(maya),
            expect.stringMatching(said),
        );
    });

    test('a request that did not get through keeps the digits', async () => {
        const page = open();
        page.enter('111111');
        page.checks[0]!.reject(new TypeError('Failed to fetch'));
        await settled();
        expect(page.now()).toMatchObject({ code: '111111', wrong: '', doing: null });
        expect(page.now().failed).toMatch(/connection/);
    });
});
