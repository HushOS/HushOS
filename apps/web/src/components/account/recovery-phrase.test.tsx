import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { beforeEach, describe, expect, test, vi } from 'vitest';

/*
 * The recovery page's fetch of the phrase, and the words a rotation left to be shown
 * (lib/account/new-phrase.ts). After a rotation whose reply was lost, in a browser that stayed
 * signed in, the held words may be the only copy of the phrase that now opens the account,
 * and the server may still serve the phrase from before. Fetching that one must not throw
 * the held words away; fetching the same words means they are on their own page, and done.
 */

const backup = vi.hoisted(() => ({ phrase: '', justMade: true }));
/* What the page listens to for a lock or a sign-out, here or in another tab. */
const store = vi.hoisted(() => {
    const listeners = new Set<(state: object, previous: object) => void>();
    return {
        subscribe(listener: (state: object, previous: object) => void) {
            listeners.add(listener);
            return () => void listeners.delete(listener);
        },
        lock: () =>
            listeners.forEach((told) =>
                told({ lockRevision: 1, locks: 1 }, { lockRevision: 1, locks: 0 }),
            ),
    };
});
vi.mock('@/lib/auth/auth-client', () => ({
    authClient: {
        restore: () => Promise.resolve(),
        store,
        phraseJustMade: () => backup.justMade,
        recoveryBackup: (_user: unknown, password?: string) =>
            password === 'correct horse' || (password === undefined && backup.justMade)
                ? Promise.resolve({ recoveryVersion: 2, phrase: backup.phrase })
                : Promise.reject(new Error('That password isn’t right.')),
    },
}));
vi.mock('@/lib/auth/auth-view', () => ({
    useAuthView: (select: (state: { lockRevision: number; unlockedUserId: string }) => unknown) =>
        select({ lockRevision: 1, unlockedUserId: 'user-1' }),
}));
// The page furniture, which needs the router, a canvas and the worker; the query does not.
vi.mock('@/components/marks/brand', () => ({ LogoBadge: () => null }));
vi.mock('@/components/account/show-phrase-dialog', () => ({ ShowPhraseDialog: () => null }));
vi.mock('@/components/site/cover', () => ({ Cover: () => null }));
vi.mock('@/components/auth/auth-layout', () => ({ AuthLayout: () => null, AuthNote: () => null }));
vi.mock('@/components/auth/unlock-device', () => ({ UnlockDevice: () => null }));
vi.mock('@/components/marks/qr-code', () => ({ QrCode: () => null }));
vi.mock('@/lib/platform/sounds', () => ({ cue: vi.fn() }));
const { useRecoveryBackup } = await import('./recovery-phrase');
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
            await expect(page.result.current.open('a guess')).rejects.toThrow('isn’t right');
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

    test.each([
        ['a lock or a sign-out, here or in another tab', () => store.lock()],
        [
            'leaving for another site, which Back can bring back',
            () => window.dispatchEvent(new Event('pagehide')),
        ],
    ])('%s takes the words away and doesn’t press for the password', async (_name, leave) => {
        const page = await open();
        expect(page.result.current.atOnce).toBe(true);
        act(() => leave());
        expect(page.result.current.backup).toBeNull();
        expect(page.result.current.atOnce).toBe(false);
    });
});

test('words just made go on a lock too, and are then asked for like any others', async () => {
    backup.phrase = phrase('new');
    const page = fetched();
    await waitFor(() => expect(page.result.current.backup?.phrase).toBe(phrase('new')));
    act(() => store.lock());
    await waitFor(() => expect(page.result.current.asks).toBe('password'));
    expect(page.result.current.backup).toBeNull();
});
