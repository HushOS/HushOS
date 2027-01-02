import { onlineManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';

/* The words somebody reads out while another person compares them. */
const words = vi.fn<() => Promise<string>>();
const renew = vi.fn(async () => false);
vi.mock('@/lib/trust/contacts', () => ({
    renewIdentity: () => renew(),
    ownFingerprintQueryOptions: () => ({ queryKey: ['own'], queryFn: () => words(), retry: false }),
}));
vi.mock('@/lib/auth/auth-view', () => ({
    useAuthView: (pick: (state: object) => unknown) => pick({ unlockedUserId: 'maya' }),
}));
const { OwnWordsDialog } = await import('./own-words-dialog');

const OLD = '0123456789abcdef0123456789abcdef01234567';
const NEW = 'fedcba9876543210fedcba9876543210fedcba98';
afterEach(() => {
    vi.useRealTimers();
    onlineManager.setOnline(true);
});

test('keys replaced on another device while the words are open show the new words', async () => {
    vi.useFakeTimers();
    const client = new QueryClient();
    const dialog = (open: boolean) => (
        <QueryClientProvider client={client}>
            <OwnWordsDialog userId="maya" open={open} onOpenChange={() => {}} />
        </QueryClientProvider>
    );
    const passes = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
    const shown = () =>
        document.querySelector('[data-fingerprint-words]')?.getAttribute('data-fingerprint-words');
    words.mockResolvedValue(OLD);
    const { rerender } = render(dialog(true));
    await passes(10);
    const old = shown();
    expect(old?.split(' ')).toHaveLength(12);
    // No answer for a moment: they stay.
    renew.mockRejectedValueOnce(new Error('offline'));
    await passes(6_000);
    expect(shown()).toBe(old);

    words.mockResolvedValue(NEW);
    renew.mockImplementationOnce(async () => {
        void client.invalidateQueries({ queryKey: ['own'] });
        return true;
    });
    await passes(6_000);
    expect(shown()?.split(' ')).toHaveLength(12);
    expect(shown()).not.toBe(old);

    // Closed, nothing asks any more.
    rerender(dialog(false));
    renew.mockClear();
    await passes(20_000);
    expect(renew).not.toHaveBeenCalled();

    // Opened again without a connection: no words of before.
    onlineManager.setOnline(false);
    words.mockRejectedValue(new Error('No connection.'));
    rerender(dialog(true));
    await passes(10);
    expect(document.querySelector('[role=alert]')?.textContent).toBe('No connection.');
    expect(shown()).toBeUndefined();
    words.mockResolvedValue(NEW);
    onlineManager.setOnline(true);
    await passes(10);
    expect(shown()?.split(' ')).toHaveLength(12);

    // Words that are there stay through a short break, even with no answer after it.
    words.mockRejectedValue(new Error('No connection.'));
    onlineManager.setOnline(false);
    await passes(100);
    onlineManager.setOnline(true);
    await passes(100);
    expect(shown()?.split(' ')).toHaveLength(12);

    // Nor does a look from while it was open go out later.
    onlineManager.setOnline(false);
    await passes(6_000);
    rerender(dialog(false));
    renew.mockClear();
    onlineManager.setOnline(true);
    await passes(100);
    expect(renew).not.toHaveBeenCalled();
});
