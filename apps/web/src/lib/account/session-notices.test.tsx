import { act, render, screen } from '@testing-library/react';
import { expect, test, vi } from 'vitest';
import { Toaster, toast } from '@/components/ui/toast';
import { authClient } from '@/lib/auth/auth-client';
import { closeNoticesWithSession } from './session-notices';

vi.mock('@/lib/auth/auth-client', async () => {
    const { createStore } = await import('zustand/vanilla');
    return {
        authClient: { store: createStore(() => ({ unlockedUserId: null as string | null })) },
    };
});

/* The app's own notices, drawn: each names something of the account that was open. */
test('a notice naming a file goes as the account locks, and one shown while nobody is in stays', async () => {
    closeNoticesWithSession();
    closeNoticesWithSession();
    render(<Toaster />);
    act(() => void toast.add({ title: 'This browser was removed', timeout: 0 }));
    expect(await screen.findByText('This browser was removed')).toBeTruthy();
    void act(() => authClient.store.setState({ unlockedUserId: 'me' }));
    expect(screen.queryByText('This browser was removed')).toBeTruthy();

    act(() => void toast.add({ title: '“Taxes 2026.pdf” moved to Trash', timeout: 0 }));
    expect(await screen.findByText('“Taxes 2026.pdf” moved to Trash')).toBeTruthy();
    void act(() => authClient.store.setState({ unlockedUserId: null }));
    await vi.waitFor(() => expect(screen.queryByText(/Taxes/)).toBeNull());
});
