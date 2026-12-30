import { focusManager, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, test, vi } from 'vitest';
import type { AffiliatePage } from '@hushos/billing/api';
import type { SessionUser } from '@hushos/auth/protocol';
import { WhileUnlocked } from '@/components/auth/lock-gate';
import { OwnAffiliatePage } from '@/components/affiliates/own-page';
import { forgetAffiliates } from '@/lib/billing/own-affiliate';
import { appQueryClient } from '@/lib/platform/query-client';

/*
 * An affiliate's page behind the lock: what stands there and what the server is asked while saved
 * access is tried, once it is locked, and when it is locked with the page open.
 */
type Auth = { unlockedUserId: string | null; restoring: boolean; lockRevision: number };
const server = vi.hoisted(() => ({ page: vi.fn(), restore: vi.fn() }));
const auth = vi.hoisted(() => ({ setState: (() => {}) as (next: Partial<Auth>) => void }));
vi.mock('@/lib/billing/growth-api', () => ({ growthApi: { ownAffiliate: server.page } }));
vi.mock('@/lib/auth/auth-client', async () => {
    const { createStore } = await import('zustand/vanilla');
    const store = createStore<Auth>(() => ({
        unlockedUserId: null,
        restoring: false,
        lockRevision: 0,
    }));
    auth.setState = (next) => store.setState(next);
    return { authClient: { store, restore: server.restore, cancelStep: () => {} } };
});
const user = { id: 'nora', email: 'nora@example.com', credentialVersion: 1 } as SessionUser;

/* Saved access being tried, for the test to settle. */
let settle: { opens: () => void; fails: () => void };
beforeEach(() => {
    auth.setState({ unlockedUserId: null, restoring: false, lockRevision: 0 });
    server.page.mockReset().mockResolvedValue({ asOf: '', places: [] } as unknown as AffiliatePage);
    server.restore.mockReset().mockImplementation(
        () =>
            new Promise<void>((resolve, reject) => {
                settle = {
                    opens: () => {
                        auth.setState({ unlockedUserId: user.id });
                        resolve();
                    },
                    fails: () => reject(new Error('No saved access')),
                };
            }),
    );
});

function opened() {
    const client = appQueryClient();
    const view = render(
        <QueryClientProvider client={client}>
            <WhileUnlocked user={user}>
                <OwnAffiliatePage title="Affiliate">
                    {() => <p>What they earned</p>}
                </OwnAffiliatePage>
            </WhileUnlocked>
        </QueryClientProvider>,
    );
    return { client, spinner: () => view.container.querySelector('.animate-spin') };
}
/* Coming back to the tab, when pages ask again. */
const comeBack = () =>
    act(async () => {
        focusManager.setFocused(false);
        focusManager.setFocused(true);
        await new Promise((resolve) => setTimeout(resolve, 20));
    });
const locked = () => screen.queryByRole('heading', { name: 'HushOS is locked here' });

test('locked: the page asks the server for nothing, neither while saved access is tried nor after', async () => {
    const { spinner } = opened();
    await waitFor(() => expect(server.restore).toHaveBeenCalledOnce());
    await comeBack();
    expect(spinner()).not.toBeNull();
    expect(locked()).toBeNull();
    await act(async () => settle.fails());
    await waitFor(() => expect(locked()).not.toBeNull());
    const field = screen.getByLabelText('Password');
    // Tried once more, for a lock made in another tab: the form in use stays where it is.
    act(() => auth.setState({ lockRevision: 1 }));
    await waitFor(() => expect(server.restore).toHaveBeenCalledTimes(2));
    expect(screen.queryByLabelText('Password')).toBe(field);
    await comeBack();
    expect(server.page).not.toHaveBeenCalled();
});

test('locked with the page open: it is gone at once, and stays so until it is unlocked', async () => {
    const { client } = opened();
    await waitFor(() => expect(server.restore).toHaveBeenCalledOnce());
    await act(async () => settle.opens());
    await screen.findByText('What they earned');
    expect(server.page).toHaveBeenCalledOnce();

    // No moment between: saved access is tried again for this lock, and the page isn't back for it.
    act(() => auth.setState({ unlockedUserId: null, lockRevision: 1 }));
    expect(screen.queryByText('What they earned')).toBeNull();
    expect(locked()).not.toBeNull();
    // What the runtime does at a lock: nothing of the page is left to show or to read again.
    forgetAffiliates(client);
    expect(client.getQueriesData({ queryKey: ['growth'] })).toEqual([]);
    await comeBack();
    expect(server.page).toHaveBeenCalledOnce();

    act(() => auth.setState({ unlockedUserId: user.id }));
    await screen.findByText('What they earned');
    expect(server.page).toHaveBeenCalledTimes(2);
});
