import { beforeEach, expect, test } from 'vitest';
import { authClient } from '@/lib/auth/auth-client';
import '@/lib/families/families-keys';
import type { GroupSummary } from './api';
import { forgetList, listed, newestList } from './families-list';

/* The newest list of families is one, whoever read it, and it isn't kept past the session it was read in. */
const ME = 'a1a1a1a1-0000-4000-8000-000000000001';
const names = (userId = ME) => newestList(userId)?.groups.map((group) => group.id);
const list = (id: string) => [{ id }] as GroupSummary[];
beforeEach(forgetList);

test('a list asked for earlier that answers last doesn’t take the place of the newer one', async () => {
    const slow = Promise.withResolvers<GroupSummary[]>();
    const older = listed(ME, () => slow.promise);
    await new Promise((later) => setTimeout(later, 5));
    await listed(ME, async () => list('new'));
    slow.resolve(list('old'));
    expect(await older).toEqual(list('old'));
    expect(names()).toEqual(['new']);
});

test('one that got no answer leaves the last; another account has none; a lock or a sign-out forgets it', async () => {
    authClient.store.setState({ unlockedUserId: ME });
    await listed(ME, async () => list('mine'));
    await listed(ME, () => Promise.reject(new Error('no answer'))).catch(() => {});
    expect(names()).toEqual(['mine']);
    expect(names('b2b2b2b2-0000-4000-8000-000000000002')).toBeUndefined();
    authClient.store.setState({ unlockedUserId: null });
    expect(names()).toBeUndefined();
});
