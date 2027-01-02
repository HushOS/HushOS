import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { deviceSession } from '@/lib/account/device-session';
import { beforeEach, expect, test, vi } from 'vitest';

/* An upload that was refused for lack of room, in a drive with earlier versions and a full Trash. */
const world = vi.hoisted(() => {
    const drive = {
        trashBytes: '900',
        trashItems: 3,
        supersededBytes: '500',
        supersededVersions: 2,
        removableBytes: '700',
        removableUpTo: '2026-12-30T09:00:00.000001Z',
    };
    return {
        unlocked: (_userId: string | null) => {},
        full: drive,
        drive,
        unread: false,
        held: null as Promise<void> | null,
        lost: { state: 'known' } as { state: string; files?: number; told?: unknown[] },
        refusing: null as Error | null,
        sent: [] as string[],
    };
});
vi.mock('@tanstack/react-router', () => ({ useNavigate: () => () => {} }));
vi.mock('@/lib/auth/auth-client', async () => {
    const { createStore } = await import('zustand/vanilla');
    const store = createStore(() => ({ unlockedUserId: 'me' as string | null }));
    world.unlocked = (unlockedUserId) => store.setState({ unlockedUserId });
    return { authClient: { store } };
});
vi.mock('@/lib/platform/sounds', () => ({ cue: () => {} }));
vi.mock('@/components/ui/toast', () => ({ toast: { add: () => {} } }));
vi.mock('@/lib/billing/billing', () => ({
    billingQueryOptions: { queryKey: ['billing'], queryFn: async () => ({}) },
    catalogueQueryOptions: { queryKey: ['catalogue'], queryFn: async () => ({ plans: [] }) },
}));
vi.mock('@/lib/billing/queries', () => ({
    formatQuota: String,
    storageQueryOptions: {
        queryKey: ['storage'],
        queryFn: async () => ({ availableBytes: '10', pool: null }),
    },
    useBillingEnabled: () => false,
}));
vi.mock('@/lib/families/families-shell', () => ({
    activeFamily: () => undefined,
    familiesQueryOptions: () => ({ queryKey: ['families'], queryFn: async () => [] }),
    useGroupsEnabled: () => false,
}));
vi.mock('@/lib/drive/waiting-loss', () => ({
    useWaitingLoss: () => ({
        loss: world.lost,
        refused: async (error: unknown) => {
            if (error !== world.refusing) return false;
            world.lost = { state: 'known', files: 4, told: ['all four'] };
            return true;
        },
    }),
    waitingInMyTrash: () => [],
}));
vi.mock('@/lib/drive/drive-api', () => ({ driveApi: {} }));
vi.mock('@/lib/drive/drive', () => ({
    driveOpenQueryOptions: () => ({ queryKey: ['open'], queryFn: async () => true }),
    driveError: String,
    formatBytes: (bytes: unknown) => `${String(bytes)} B`,
    invalidateFolders: async () => {},
    stillWanted: () => () => {},
    driveClient: {
        storageBreakdown: async () => {
            await world.held;
            if (world.unread) throw new Error('No answer.');
            return world.drive;
        },
        emptyTrash: async (_check: unknown, told: unknown[]) => {
            world.sent.push(['trash', ...told].join(', told of '));
            if (world.refusing && !told.length) throw world.refusing;
            return { purged: 3, remaining: 0 };
        },
        discardSupersededVersions: async (_check: unknown, upTo?: string) => {
            world.sent.push(`versions up to ${upTo}`);
            return { purged: 2, remaining: 0, removable: 0 };
        },
    },
}));
vi.mock('@/lib/drive/transfers/transfers', () => ({
    onTransferEvent: () => () => {},
    transfers: { retry: async (id: string) => world.sent.push(`upload ${id}`) },
    useTransfers: () => ({
        uploads: [
            { id: 'u', name: 'plan.pdf', total: 40, status: 'failed', errorCode: 'over-quota' },
        ],
    }),
}));
const { openStorageFull, StorageFullDialog } = await import('./storage-full-dialog');
const unlocked = (userId: string | null) => world.unlocked(userId);

beforeEach(() =>
    Object.assign(world, {
        drive: world.full,
        unread: false,
        held: null,
        lost: { state: 'known', files: 0, told: [] },
        refusing: null,
        sent: [],
    }),
);

async function opened() {
    const queryClient = new QueryClient();
    render(
        <QueryClientProvider client={queryClient}>
            <StorageFullDialog userId="me" />
        </QueryClientProvider>,
    );
    act(openStorageFull);
    await screen.findByText('Frees 900 B');
    return { queryClient, user: userEvent.setup() };
}

test.each([
    [
        /^Empty trash/,
        'Empty Trash',
        'All 3 items (900 B with earlier versions) are deleted. This can’t be undone.',
        'trash',
    ],
    [
        /^Remove earlier versions/,
        'Remove earlier versions',
        'This deletes 700 B, including from files in the Trash, and can’t be undone.',
        `versions up to ${world.full.removableUpTo}`,
    ],
])('%s deletes nothing before the yes, and then what was shown', async (way, yes, says, sent) => {
    const { queryClient, user } = await opened();
    await user.click(screen.getByRole('button', { name: way }));
    await user.click(
        within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Cancel' }),
    );
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(world.sent).toEqual([]);

    await user.click(screen.getByRole('button', { name: way }));
    const question = await screen.findByRole('alertdialog');
    await within(question).findByText(says);
    // Another device replaces a file and fills the Trash while the question is open.
    world.drive = {
        ...world.full,
        trashBytes: '9000',
        trashItems: 30,
        removableBytes: '7000',
        removableUpTo: '2026-12-30T10:00:00.000001Z',
    };
    await act(() => queryClient.invalidateQueries({ queryKey: ['drive'] }));
    await screen.findByText('Frees 9000 B');
    within(question).getByText(says);
    await user.click(within(question).getByRole('button', { name: yes }));
    await waitFor(() => expect(world.sent).toEqual([sent, 'upload u']));
});

test('the Trash’s count is only from a reading for the question, and it can’t be answered before all is known', async () => {
    const { user } = await opened();
    const ask = async (says: string) => {
        await user.click(screen.getByRole('button', { name: /^Empty trash/ }));
        const question = within(await screen.findByRole('alertdialog'));
        await question.findByText(says);
        const yes = question.getByRole<HTMLButtonElement>('button', { name: 'Empty Trash' });
        const may = !yes.disabled;
        await user.click(question.getByRole('button', { name: 'Cancel' }));
        await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
        return may;
    };
    // Another device put more in since the figures on screen.
    world.drive = { ...world.full, trashBytes: '9000', trashItems: 30 };
    expect(
        await ask('All 30 items (9000 B with earlier versions) are deleted. This can’t be undone.'),
    ).toBe(true);
    world.unread = true;
    world.lost = { state: 'failed' };
    const everything = 'Everything in the Trash is deleted for good. This can’t be undone.';
    expect(await ask(everything)).toBe(false);
});

test('refused because more came through links, it asks again, of the Trash as it is by then', async () => {
    const { user } = await opened();
    world.refusing = new Error('More files came in.');
    await user.click(screen.getByRole('button', { name: /^Empty trash/ }));
    const question = within(await screen.findByRole('alertdialog'));
    await question.findByText(/^All 3 items/);
    world.drive = { ...world.full, trashItems: 1 };
    const yes = question.getByRole('button', { name: 'Empty Trash' });
    await user.click(yes);
    await question.findByText(/^1 item /);
    await question.findByText(/^4 files sent through links/);
    expect(world.sent).toEqual(['trash']);
    await user.click(yes);
    await waitFor(() =>
        expect(world.sent).toEqual(['trash', 'trash, told of all four', 'upload u']),
    );
});

test('earlier versions that would free nothing aren’t offered', async () => {
    world.drive = { ...world.full, supersededBytes: '0', removableBytes: '0' };
    await opened();
    expect(screen.queryByRole('button', { name: /^Remove earlier versions/ })).toBeNull();
});

const ways = [
    [/^Empty trash/, 'Empty Trash'],
    [/^Remove earlier versions/, 'Remove earlier versions'],
] as const;
const ends = [
    ['a lock', () => unlocked(null)],
    ['a sign-out', () => deviceSession.signedOut()],
    ['another account', () => unlocked('else')],
] as const;
test.each(ways.flatMap(([way, yes]) => ends.map(([what, end]) => [way, what, yes, end] as const)))(
    '%s, asked before %s, deletes nothing in the session after it',
    async (way, _what, yes, end) => {
        const { user } = await opened();
        const asked = async () => {
            await user.click(screen.getByRole('button', { name: way }));
            const question = within(await screen.findByRole('alertdialog'));
            const button = question.getByRole('button', { name: yes });
            await waitFor(() => expect(button).toBeEnabled());
            return button;
        };
        const again = () => {
            unlocked(null);
            unlocked('me');
        };
        await asked();
        act(end);
        await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
        expect(screen.queryByRole('alertdialog')).toBeNull();
        act(again);
        // Pressed in the same moment, before the screen could follow.
        act(openStorageFull);
        await screen.findByText('Frees 900 B');
        const button = await asked();
        await act(async () => {
            end();
            again();
            button.click();
        });
        await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
        expect(world.sent).toEqual([]);
    },
);

test('a reading of the Trash that comes after Cancel changes no figures', async () => {
    const { user } = await opened();
    let arrive = () => {};
    world.held = new Promise((resolve) => (arrive = resolve));
    world.drive = { ...world.full, trashBytes: '1' };
    await user.click(screen.getByRole('button', { name: /^Empty trash/ }));
    const question = within(await screen.findByRole('alertdialog'));
    await user.click(question.getByRole('button', { name: 'Cancel' }));
    await act(async () => arrive());
    await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
    expect(screen.getByText('Frees 900 B')).toBeVisible();
});
