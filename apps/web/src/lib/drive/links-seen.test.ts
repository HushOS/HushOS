import { beforeEach, expect, test } from 'vitest';
import { deviceSession } from '@/lib/account/device-session';
import { linksSeen } from './links-seen';

/* What this browser keeps of the lists of links it has read: a number that only goes up, and goes at sign-out. */

beforeEach(() => localStorage.clear());

test('a list is never taken for older than one read before, by this account in this folder', () => {
    let account: string | null = 'maya';
    const seen = linksSeen(() => account);
    seen.raise('family', 5);
    seen.raise('family', 3);
    // The next page of the same account.
    expect(linksSeen(() => 'maya').read('family')).toBe(5);
    expect(seen.read('another')).toBe(0);
    account = 'sam';
    expect(seen.read('family')).toBe(0);
});

test('a list that arrives after the sign-out leaves nothing of the account behind', () => {
    const seen = linksSeen(() => 'maya');
    seen.raise('family', 5);
    deviceSession.signedOut();
    localStorage.clear();
    seen.raise('family', 6);
    expect(localStorage.length).toBe(0);
});
