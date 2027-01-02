import { act, renderHook } from '@testing-library/react';
import { beforeEach, expect, test, vi } from 'vitest';

/*
 * Which items say they were restored, until when. One that says it for ever, or says it to the next
 * person to sign in here, tells something nobody asked; one that never does leaves a broken folder put
 * right with nobody told who broke it.
 */
const session = vi.hoisted(() => ({
    user: 'maya' as string | null,
    open: true,
    out: [] as (() => void)[],
}));
vi.mock('@/lib/account/device-session', () => ({
    deviceSession: {
        onSignedOut: (told: () => void) => void session.out.push(told),
        open: () => session.open,
    },
}));
vi.mock('@/lib/auth/auth-client', () => ({
    authClient: {
        store: { getState: () => ({ unlockedUserId: session.user }), subscribe: () => () => {} },
    },
}));
const DAY = 24 * 60 * 60_000;
async function page() {
    vi.resetModules();
    const { forgetRestoredIn, noteRestored, restoredSeen, useRestored } =
        await import('./restored');
    const says = (id: string) => renderHook(() => useRestored(id)).result.current !== null;
    const note = (id: string, inside: string[] = [], workspaceId = 'w') =>
        act(() => noteRestored({ id, workspaceId, by: 'carol', inside }));
    const leave = (workspaceId: string) => act(() => forgetRestoredIn(workspaceId));
    return { note, leave, seen: (id: string) => act(() => restoredSeen(id)), says, useRestored };
}
beforeEach(() => {
    vi.useRealTimers();
    localStorage.clear();
    Object.assign(session, { user: 'maya', open: true });
});

test('an item says so across a reload, until it is seen', async () => {
    const first = await page();
    first.note('album');
    const { note, seen, says } = await page();
    expect([says('album'), says('other')]).toEqual([true, false]);
    note('photo');
    seen('album');
    expect([says('album'), says('photo')]).toEqual([false, true]);
    expect((await page()).says('album')).toBe(false);
});

test('a row on the page hears of it, and of it being seen', async () => {
    const { note, seen, useRestored } = await page();
    const { result } = renderHook(() => useRestored('album'));
    expect(result.current).toBeNull();
    note('album');
    expect(result.current).toMatchObject({ by: 'carol' });
    seen('album');
    expect(result.current).toBeNull();
});

test('only the outermost says so, whichever was put right first', async () => {
    const { note, says } = await page();
    note('album', ['top', 'trips']);
    note('photo', ['top', 'trips', 'album']);
    note('deep', ['top', 'trips', 'other', 'inner']);
    note('other', ['top', 'trips']);
    expect(['album', 'photo', 'deep', 'other'].filter(says)).toEqual(['album', 'other']);
});

test('unseen, it goes after thirty days; and only so many are held, the newest', async () => {
    vi.useFakeTimers({ now: 1e12, toFake: ['Date'] });
    const { note } = await page();
    note('album');
    vi.setSystemTime(1e12 + 29 * DAY);
    expect((await page()).says('album')).toBe(true);
    vi.setSystemTime(1e12 + 31 * DAY);
    const later = await page();
    expect(later.says('album')).toBe(false);
    // Two thousand, and one more.
    const full = Array.from({ length: 2_000 }, (_, at) => [
        `item ${at}`,
        { by: 'carol', at: 1e12 + 31 * DAY + at, in: 'w' },
    ]);
    localStorage.setItem('hushos.restored:maya', JSON.stringify(Object.fromEntries(full)));
    vi.setSystemTime(1e12 + 31 * DAY + 2_000);
    const last = await page();
    last.note('item 2000');
    expect([last.says('item 0'), last.says('item 1'), last.says('item 2000')]).toEqual([
        false,
        true,
        true,
    ]);
});

test('says nothing to another account, and nothing is written once a sign-out began', async () => {
    const { note, says } = await page();
    note('album');
    session.user = 'sam';
    expect(says('album')).toBe(false);
    session.user = 'maya';
    localStorage.clear();
    session.open = false;
    for (const told of session.out) told();
    note('photo');
    expect(localStorage.length).toBe(0);
});

test('a folder’s items stop saying so once this device no longer has the folder', async () => {
    const { note, leave, says } = await page();
    note('mine');
    note('theirs', [], 'family');
    leave('family');
    expect([says('mine'), says('theirs')]).toEqual([true, false]);
    expect((await page()).says('theirs')).toBe(false);
});
