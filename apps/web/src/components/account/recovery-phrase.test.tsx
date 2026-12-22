import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, renderHook, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { beforeEach, describe, expect, test, vi } from 'vitest';

/*
 * The recovery page's fetch of the phrase, and the words a rotation left to be shown
 * (lib/account/new-phrase.ts). After a rotation whose reply was lost, in a browser that stayed
 * signed in, the held words may be the only copy of the phrase that now opens the account,
 * and the server may still serve the phrase from before. Fetching that one must not throw
 * the held words away; fetching the same words means they are on their own page, and done.
 */

const backup = vi.hoisted(() => ({ phrase: '', justMade: true, fails: '' }));
/* This browser: locked, as every lock of it is told, and unlocked by whichever form. */
const browser = vi.hoisted(() => {
    const hooks = new Set<() => void>();
    const views = new Set<() => void>();
    let unlockedUserId: string | null = 'user-1';
    let openedBy: object | undefined;
    const tell = () => views.forEach((view) => view());
    return {
        hooks,
        view: (changed: () => void) => {
            views.add(changed);
            return () => void views.delete(changed);
        },
        unlocked: () => unlockedUserId,
        openedHere: (owner: object) => openedBy === owner,
        beforeLock: (hook: () => void) => {
            hooks.add(hook);
            return () => void hooks.delete(hook);
        },
        lock() {
            hooks.forEach((hook) => hook());
            [unlockedUserId, openedBy] = [null, undefined];
            tell();
        },
        unlock(owner?: object) {
            [unlockedUserId, openedBy] = ['user-1', owner];
            tell();
        },
    };
});
vi.mock('@/lib/auth/auth-client', () => ({
    authClient: {
        restore: () => Promise.resolve(),
        beforeLock: browser.beforeLock,
        openedHere: browser.openedHere,
        justMadeBackup: () =>
            Promise.resolve(backup.justMade ? { recoveryVersion: 2, phrase: backup.phrase } : null),
        recoveryBackup: (_user: unknown, password: string) => {
            if (backup.fails) return Promise.reject(new Error(backup.fails));
            return password === 'correct horse'
                ? Promise.resolve({ recoveryVersion: 2, phrase: backup.phrase })
                : Promise.reject(
                      Object.assign(new Error('Unable to sign in.'), { wrongPassword: true }),
                  );
        },
    },
}));
vi.mock('@/lib/auth/auth-view', async () => {
    const { useSyncExternalStore } = await import('react');
    return {
        useAuthView: (
            select: (state: { lockRevision: number; unlockedUserId: string | null }) => unknown,
        ) =>
            select({
                lockRevision: 1,
                unlockedUserId: useSyncExternalStore(browser.view, browser.unlocked),
            }),
    };
});
// The page furniture, which needs the router, a canvas and the worker; the query does not.
vi.mock('@/components/marks/brand', () => ({ LogoBadge: () => null }));
vi.mock('@/components/site/cover', () => ({ Cover: () => null }));
vi.mock('@/components/auth/auth-layout', () => ({ AuthLayout: () => null, AuthNote: () => null }));
vi.mock('@/components/auth/unlock-device', () => ({ UnlockDevice: () => null }));
vi.mock('@/components/marks/qr-code', () => ({ QrCode: () => null }));
vi.mock('@/lib/platform/sounds', () => ({ cue: vi.fn() }));
const { AskForPhrase, useRecoveryBackup } = await import('./recovery-phrase');
const { forgetNewPhrase, keepNewPhrase, newPhrase } = await import('@/lib/account/new-phrase');

const phrase = (word: string) =>
    Array.from({ length: 24 }, (_, index) => `${word}${index + 1}`).join(' ');
const held = {
    phrase: phrase('new'),
    applied: 'unknown' as const,
    storage: null,
    from: 'rotation' as const,
};
const auth = { subscribe: () => () => {} };
const user = { id: 'user-1', email: 'ada@example.com', credentialVersion: 2 } as Parameters<
    typeof useRecoveryBackup
>[0];

function fetched(client = new QueryClient()) {
    return renderHook(() => useRecoveryBackup(user), {
        wrapper: ({ children }: { children: ReactNode }) => (
            <QueryClientProvider client={client}>{children}</QueryClientProvider>
        ),
    });
}

beforeEach(() => {
    forgetNewPhrase();
    backup.justMade = true;
    backup.fails = '';
    browser.unlock();
});

describe('the recovery page’s phrase and the words a rotation left to be shown', () => {
    test('the phrase from before, served after a rotation that may not have landed, leaves the new words held', async () => {
        keepNewPhrase(held, auth);
        backup.phrase = phrase('old');
        const page = fetched();
        await waitFor(() => expect(page.result.current.backup?.phrase).toBe(phrase('old')));
        expect(newPhrase.getState().made).toEqual(held);
    });

    test('the same words on their own page are done with', async () => {
        keepNewPhrase(held, auth);
        backup.phrase = held.phrase;
        const page = fetched();
        await waitFor(() => expect(page.result.current.backup?.phrase).toBe(held.phrase));
        expect(newPhrase.getState().made).toBeNull();
    });
});

/*
 * Words that were not just made. They are for whoever knows the password, once: not for the next
 * person at the same screen, whatever took the first one away from it.
 */
describe('a phrase the password was asked for', () => {
    beforeEach(() => {
        backup.justMade = false;
        backup.phrase = phrase('mine');
    });
    const open = async (client?: QueryClient) => {
        const page = fetched(client);
        await waitFor(() => expect(page.result.current.asks).toBe('password'));
        expect(page.result.current.backup).toBeNull();
        await act(() => page.result.current.open('correct horse'));
        expect(page.result.current.backup?.phrase).toBe(phrase('mine'));
        return page;
    };

    test('a wrong one shows nothing', async () => {
        const page = fetched();
        await waitFor(() => expect(page.result.current.asks).toBe('password'));
        await act(async () => {
            await expect(page.result.current.open('a guess')).rejects.toThrow('Unable to sign in');
        });
        expect(page.result.current.backup).toBeNull();
    });

    test('opening the page again asks again: nothing of the words outlives the page', async () => {
        const client = new QueryClient();
        const page = await open(client);
        expect(
            JSON.stringify(
                client
                    .getQueryCache()
                    .getAll()
                    .map((query) => query.state),
            ),
        ).not.toContain('mine1');
        page.unmount();
        const next = fetched(client);
        await waitFor(() => expect(next.result.current.asks).toBe('password'));
        expect(next.result.current.backup).toBeNull();
    });

    test('any lock of this browser takes the words away and doesn’t press for the password', async () => {
        const page = await open();
        expect(page.result.current.atOnce).toBe(true);
        // Whatever locked it: another tab, a sign-out, leaving for another site, a change that failed.
        act(() => browser.lock());
        expect(page.result.current.backup).toBeNull();
        expect(page.result.current.asks).toBe('unlock');
        // Opened again by the browser itself, as after a change that failed: still not theirs to see.
        act(() => browser.unlock());
        expect(page.result.current.backup).toBeNull();
        expect(page.result.current.asks).toBe('password');
        expect(page.result.current.atOnce).toBe(false);
    });
});

test('words just made go on a lock too, and are then asked for like any others', async () => {
    backup.phrase = phrase('new');
    const page = fetched();
    await waitFor(() => expect(page.result.current.backup?.phrase).toBe(phrase('new')));
    act(() => browser.lock());
    act(() => browser.unlock());
    await waitFor(() => expect(page.result.current.asks).toBe('password'));
    expect(page.result.current.backup).toBeNull();
});

describe('a page found locked', () => {
    beforeEach(() => {
        backup.justMade = false;
        backup.phrase = phrase('mine');
        browser.lock();
    });
    const locked = async () => {
        const page = fetched();
        await waitFor(() => expect(page.result.current.asks).toBe('unlock'));
        return page;
    };
    const unlockHere = async (page: Awaited<ReturnType<typeof locked>>, password: string) => {
        act(() => browser.unlock(page.result.current.unlocker));
        // Its own form stays until that password has brought the words, or hasn't.
        expect(page.result.current.asks).toBe('unlock');
        await act(() => page.result.current.openUnlocked(password));
    };

    test('shows the words with the password that unlocked it, asked for once', async () => {
        const page = await locked();
        await unlockHere(page, 'correct horse');
        expect(page.result.current.backup?.phrase).toBe(phrase('mine'));
    });

    test('says why the words didn’t come, but not that a password just taken is wrong', async () => {
        backup.fails = 'Too many attempts. Try again in 15 minutes.';
        const page = await locked();
        await unlockHere(page, 'correct horse');
        expect(page.result.current.asks).toBe('password');
        expect(page.result.current.problem).toBe('Too many attempts. Try again in 15 minutes.');

        // Locked since, and unlocked from elsewhere: that failure is over.
        backup.fails = '';
        act(() => browser.lock());
        act(() => browser.unlock({}));
        expect(page.result.current.problem).toBe('');
        act(() => browser.lock());
        await unlockHere(page, 'changed meanwhile');
        expect(page.result.current.asks).toBe('password');
        expect(page.result.current.problem).toBe('');
    });

    test('unlocked from the account menu, asks for the password alone', async () => {
        const page = await locked();
        act(() => browser.unlock({}));
        expect(page.result.current.asks).toBe('password');
    });
});

describe('the password dialog', () => {
    const typed = async (leave: () => Promise<void> | void) => {
        render(<AskForPhrase atOnce problem="" open={() => Promise.resolve()} />);
        await userEvent.type(await screen.findByLabelText('Password'), 'correct horse');
        await leave();
        if (!screen.queryByRole('dialog'))
            await userEvent.click(screen.getByRole('button', { name: 'Show recovery phrase' }));
        return await screen.findByLabelText<HTMLInputElement>('Password');
    };
    test.each([
        ['Cancel', () => userEvent.click(screen.getByRole('button', { name: 'Cancel' }))],
        ['Escape', () => userEvent.keyboard('{Escape}')],
        ['a lock', () => act(() => browser.lock())],
    ])('keeps nothing typed for whoever opens it after %s', async (_name, leave) => {
        expect((await typed(leave)).value).toBe('');
    });

    test('opens by itself to say why an unlock didn’t bring the words', async () => {
        render(<AskForPhrase atOnce={false} problem="Try again in 15 minutes." open={vi.fn()} />);
        expect(await screen.findByRole('dialog')).toHaveTextContent('Try again in 15 minutes.');
    });
});
