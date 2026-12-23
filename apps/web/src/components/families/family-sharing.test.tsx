import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, test, vi } from 'vitest';

/*
 * The family's sharing setting (docs/family-sharing-design.md 1): only a
 * manager may change it, as a member list change staged like a role change;
 * narrowing it asks first, since it ends what it no longer allows; and the
 * managers' list ends a share through the folder's client.
 */

const GROUP = 'a1a1a1a1-0000-4000-8000-000000000001';
const USER = 'b2b2b2b2-0000-4000-8000-000000000002';
const WS = 'c3c3c3c3-0000-4000-8000-000000000003';

const stageChange = vi.fn(async (..._args: unknown[]) => ({
    status: 'sent',
    outcome: { status: 'landed', sync: null },
}));
/* The write gate: behind until somebody waited for the feed. */
let behind = true;
const awaitFeed = async () => {
    await new Promise<void>((resolve) => setTimeout(resolve));
    behind = false;
};
const endFamilyGrant = vi.fn(async (..._args: unknown[]) => ({ rekey: 'rekeyed', listed: true }));
const endAtHead = async (...args: unknown[]) => {
    if (behind) throw new Error('Still catching up.');
    return endFamilyGrant(...args);
};
const familyShares = vi.fn(async () => ({
    shares: [
        {
            id: 's1',
            workspaceId: WS,
            nodeId: 'n1',
            role: 'viewer',
            createdAt: '',
            sharedBy: { id: USER, name: 'Sam Lee', email: '' },
            grantee: { id: 'g1', name: 'Ana Ruiz', email: '' },
            recordDigest: 'digest-1',
        },
    ],
    links: [],
}));

vi.mock('@/lib/groups/outbox', () => ({ stageChange }));
vi.mock('@/lib/groups/api', () => ({ groupsApi: { familyShares } }));
vi.mock('@/lib/drive/drive', () => ({
    clientFor: () => ({
        awaitFeed,
        endFamilyGrant: endAtHead,
        catalogued: () => ({ name: 'Taxes.pdf' }),
    }),
    driveError: (error: Error) => error.message,
}));
vi.mock('@/lib/families/families', () => ({
    afterFamilyChange: async () => undefined,
    familyContext: () => ({}),
}));
vi.mock('@/components/families/members', () => ({ stageFailure: () => null }));
vi.mock('@/components/ui/toast', () => ({ toast: { add: vi.fn() } }));
vi.mock('@/lib/platform/sounds', () => ({ cue: vi.fn() }));

const { FamilySharing, narrows } = await import('./family-sharing');

function show(props: {
    manager: boolean;
    sharing?: 'off' | 'managers' | 'everyone';
    unknown?: boolean;
}) {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    return render(
        <QueryClientProvider client={client}>
            <FamilySharing
                userId={USER}
                groupId={GROUP}
                family="The Lees"
                manager={props.manager}
                sharing={props.sharing ?? 'everyone'}
                unknownPolicies={props.unknown ?? false}
            />
        </QueryClientProvider>,
    );
}

beforeEach(() => {
    cleanup();
    stageChange.mockClear();
    endFamilyGrant.mockClear();
    familyShares.mockClear();
});

describe('who can share', () => {
    test('a member sees the setting and cannot change it, nor list the family’s shares', () => {
        show({ manager: false, sharing: 'off' });
        expect(screen.getByText('Who can share outside the family')).toBeTruthy();
        expect(screen.getByText('No one')).toBeTruthy();
        expect(
            screen.queryByRole('combobox', { name: 'Who can share outside the family' }),
        ).toBeNull();
        expect(screen.queryByText('Shared outside the family')).toBeNull();
        expect(familyShares).not.toHaveBeenCalled();
    });

    test('a manager’s change is staged as the family’s policy; narrowing asks first', async () => {
        show({ manager: true, sharing: 'managers' });
        const user = userEvent.setup();
        await user.click(
            screen.getByRole('combobox', { name: 'Who can share outside the family' }),
        );
        await user.click(await screen.findByRole('option', { name: 'No one' }));
        // Nothing is staged until they confirm.
        expect(stageChange).not.toHaveBeenCalled();
        expect(screen.getByText('Change who can share?')).toBeTruthy();
        await user.click(screen.getByRole('button', { name: 'Change' }));
        await waitFor(() => expect(stageChange).toHaveBeenCalledTimes(1));
        expect(stageChange.mock.calls[0]![2]).toEqual({
            kind: 'policies',
            policies: { sharing: 'off' },
        });
    });

    test('a setting this version doesn’t know leaves the control off', () => {
        show({ manager: true, unknown: true });
        expect(screen.getByText('Update HushOS to change these settings.')).toBeTruthy();
    });

    test('narrowing is any move down from Everyone to Managers to No one', () => {
        expect(narrows('everyone', 'managers')).toBe(true);
        expect(narrows('managers', 'off')).toBe(true);
        expect(narrows('off', 'everyone')).toBe(false);
        expect(narrows('managers', 'everyone')).toBe(false);
    });
});

describe('shared outside the family', () => {
    test('a manager ends a share, through its folder’s client, after confirming', async () => {
        show({ manager: true });
        const user = userEvent.setup();
        expect(await screen.findByText('Taxes.pdf')).toBeTruthy();
        expect(screen.getByText('Shared by Sam Lee · With Ana Ruiz')).toBeTruthy();
        await user.click(screen.getByRole('button', { name: 'End' }));
        expect(screen.getByText('End this share?')).toBeTruthy();
        const confirm = screen.getAllByRole('button', { name: 'End' }).at(-1)!;
        await user.click(confirm);
        await waitFor(() => expect(endFamilyGrant).toHaveBeenCalledTimes(1));
        expect(endFamilyGrant.mock.calls[0]).toEqual([
            WS,
            expect.objectContaining({ kind: 'share', id: 's1', recordDigest: 'digest-1' }),
        ]);
    });
});
