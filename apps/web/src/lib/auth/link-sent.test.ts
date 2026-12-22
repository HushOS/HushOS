import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { forgetSent, LINK_SENT_KEY, readSent, rememberSent, replaceSent } from './link-sent';

/*
 * What a tab keeps of the email it asked for. The handle in it is the only thing that makes the
 * emailed code work, so it goes only when this sign-up is over.
 */
const waiting = { email: 'Maya@hush.example', purpose: 'register', handle: 'maya-1' } as const;

beforeEach(() => rememberSent(waiting));
afterEach(() => sessionStorage.clear());

/* A link used in another tab, as this one hears of it; resolves once it has been heard. */
async function usedElsewhere(used: unknown) {
    const witness = new BroadcastChannel('hushos-link-used');
    const heard = new Promise((resolve) => (witness.onmessage = resolve));
    const other = new BroadcastChannel('hushos-link-used');
    other.postMessage(used);
    await heard;
    // The module's own receiver was opened first, and hears in the same turn or the next.
    await new Promise((resolve) => setTimeout(resolve, 20));
    witness.close();
    other.close();
}

test.each([
    ['another address’s sign-up link', { email: 'joel@hush.example', purpose: 'register' }],
    ['a password reset for this address', { email: 'maya@hush.example', purpose: 'recover' }],
    ['a page from before links said whose they were', 'used'],
])('%s, used in another tab, leaves this sign-up alone', async (_which, used) => {
    await usedElsewhere(used);
    expect(readSent()).toBe(JSON.stringify(waiting));
});

test('this address’s own link, used in another tab, ends the wait here', async () => {
    await usedElsewhere({ email: 'maya@hush.example', purpose: 'register' });
    await vi.waitFor(() => expect(readSent()).toBeNull());
});

test('a link used in this tab ends the wait for its own address only', () => {
    forgetSent({ email: 'joel@hush.example', purpose: 'register' });
    expect(readSent()).toBe(JSON.stringify(waiting));
    forgetSent({ email: 'maya@hush.example', purpose: 'register' });
    expect(readSent()).toBeNull();
});

test('another email’s handle replaces only the one it was asked for', () => {
    expect(replaceSent(waiting, { ...waiting, handle: 'maya-2' })).toBe(true);
    const joel = { email: 'joel@hush.example', purpose: 'register', handle: 'joel-1' } as const;
    rememberSent(joel);
    expect(replaceSent({ ...waiting, handle: 'maya-2' }, { ...waiting, handle: 'maya-3' })).toBe(
        false,
    );
    expect(sessionStorage.getItem(LINK_SENT_KEY)).toBe(JSON.stringify(joel));
});
