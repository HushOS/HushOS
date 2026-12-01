import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, test, vi } from 'vitest';

/*
 * Invite someone (6.8): the invitation goes with this account's signed
 * statement of it, for exactly the roles it is sent with, so Let them manage
 * the family applies when they are let in (docs/groups-design.md 3.2).
 */

const invite = vi.fn(async (..._args: unknown[]) => ({
    id: 'invitation-1',
    expiresAt: '2026-11-11T00:00:00.000Z',
}));
const signed = { id: 'b1b1b1b1-0000-4000-8000-000000000001', statement: 'st', signature: 'sig' };
const signedInvitation = vi.fn(async (..._args: unknown[]) => signed);
vi.mock('@/lib/groups/api', () => ({
    GroupApiError: class extends Error {},
    groupsApi: { invite: (...args: unknown[]) => invite(...args) },
}));
vi.mock('@/lib/families/family-trust', () => ({
    signedInvitation: (...args: unknown[]) => signedInvitation(...args),
}));
vi.mock('@/lib/families/families', () => ({
    familyContext: (userId: string) => ({ userId }),
    familyKeys: { invitations: (userId: string, groupId: string) => ['inv', userId, groupId] },
}));
vi.mock('@/components/ui/toast', () => ({ toast: { add: vi.fn() } }));
vi.mock('@/lib/platform/sounds', () => ({ cue: vi.fn() }));
const { InviteDialog } = await import('./invite-dialog');

async function send(manage: boolean) {
    const user = userEvent.setup();
    render(
        <QueryClientProvider client={new QueryClient()}>
            <InviteDialog
                userId="alice"
                groupId="g"
                family="Holm family"
                open
                onOpenChange={() => {}}
            />
        </QueryClientProvider>,
    );
    await user.type(screen.getByLabelText('Email'), ' Sam@Example.com ');
    if (manage)
        await user.click(screen.getByRole('checkbox', { name: 'Let them manage the family' }));
    await user.click(screen.getByRole('button', { name: 'Send invitation' }));
    await waitFor(() => expect(invite).toHaveBeenCalled());
}

describe('Invite someone', () => {
    beforeEach(() => {
        invite.mockClear();
        signedInvitation.mockClear();
    });

    test('ticked: the statement signed names managing the family, and goes with the invitation that does', async () => {
        await send(true);
        expect(signedInvitation).toHaveBeenCalledWith({ userId: 'alice' }, 'g', 'Sam@Example.com', [
            'members',
        ]);
        expect(invite).toHaveBeenCalledWith('g', 'Sam@Example.com', ['members'], signed);
    });

    test('unticked: signed and sent with no role', async () => {
        await send(false);
        expect(signedInvitation).toHaveBeenCalledWith(
            { userId: 'alice' },
            'g',
            'Sam@Example.com',
            [],
        );
        expect(invite).toHaveBeenCalledWith('g', 'Sam@Example.com', [], signed);
    });
});
