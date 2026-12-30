import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { authClient } from '@/lib/auth/auth-client';
import '@/lib/families/families-keys';
import type { GroupSummary } from './api';
import { forgetList, listed, newestList } from './families-list';

/* The newest list of families is one, whoever read it, and it isn't kept past the session it was read in. */
const ME = 'a1a1a1a1-0000-4000-8000-000000000001';
const names = (userId = ME) => newestList(userId)?.groups.map((group) => group.id);
const list = (id: string) => [{ id }] as GroupSummary[];
const SAM = 'b2b2b2b2-0000-4000-8000-000000000002';
beforeEach(() => {
    // The clock stands still: two reads in one tick, or a clock set back, must not change the order.
    vi.useFakeTimers({ now: new Date('2026-12-30T10:00:00Z') });
    authClient.store.setState({ unlockedUserId: ME });
    forgetList();
});
afterEach(() => vi.useRealTimers());

test('a list asked for earlier that answers last doesn’t take the place of the newer one', async () => {
    const slow = Promise.withResolvers<GroupSummary[]>();
    const older = listed(ME, () => slow.promise);
    await listed(ME, async () => list('new'));
    slow.resolve(list('old'));
    expect(await older).toEqual(list('old'));
    expect(names()).toEqual(['new']);
});

test('one that got no answer leaves the last; another account has none; a lock or a sign-out forgets it', async () => {
    await listed(ME, async () => list('mine'));
    await listed(ME, () => Promise.reject(new Error('no answer'))).catch(() => {});
    expect(names()).toEqual(['mine']);
    expect(names(SAM)).toBeUndefined();
    authClient.store.setState({ unlockedUserId: null });
    expect(names()).toBeUndefined();
});

test('an answer from before a lock or a change of account goes to whoever asked, and no further', async () => {
    for (const next of [null, SAM]) {
        authClient.store.setState({ unlockedUserId: ME });
        const slow = Promise.withResolvers<GroupSummary[]>();
        const mine = listed(ME, () => slow.promise);
        authClient.store.setState({ unlockedUserId: next });
        // The same account is back before it comes: it is still from before.
        authClient.store.setState({ unlockedUserId: ME });
        slow.resolve(list('mine'));
        expect(await mine).toEqual(list('mine'));
        expect(names()).toBeUndefined();
    }
});

test('one read while HushOS was locked is known once it is unlocked', async () => {
    authClient.store.setState({ unlockedUserId: null });
    const slow = Promise.withResolvers<GroupSummary[]>();
    const mine = listed(ME, () => slow.promise);
    authClient.store.setState({ unlockedUserId: ME });
    slow.resolve(list('mine'));
    await mine;
    expect(names()).toEqual(['mine']);
});

test('one asked for the account before, once another is unlocked, is not kept and displaces nothing', async () => {
    authClient.store.setState({ unlockedUserId: SAM });
    await listed(SAM, async () => list('theirs'));
    // Work that goes on after a wait (families.ts syncFamilies), with the next account's session by now.
    await listed(ME, async () => list('theirs'));
    expect(names()).toBeUndefined();
    expect(names(SAM)).toEqual(['theirs']);
});
