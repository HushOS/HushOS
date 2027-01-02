import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { deviceSession } from '@/lib/account/device-session';
import { beforeEach, expect, test, vi } from 'vitest';

type Told = { linkId: string; files: number };
/* An upload that was refused for lack of room, in a drive with earlier versions and a full Trash. */
const world = vi.hoisted(() => {
    const drive = {
        trashBytes: '900',
        trashItems: 3,
        trashUpTo: '41',
        supersededBytes: '500',
        supersededVersions: 2,
        removableBytes: '700',
        removableUpTo: '2026-12-30T09:00:00.000001Z',
    };
    const uploads = [
        { id: 'u', name: 'plan.pdf', total: 40, status: 'failed', errorCode: 'over-quota' },
    ];
    return {
        unlocked: (_userId: string | null) => {},
        refused: uploads,
        uploads,
        full: drive,
        drive,
        unread: false,
        held: null as Promise<void> | null,
        /* How many wait in what was in the Trash by a reading, and in all of it. */
        waits: {} as Record<string, number>,
        down: false,
        sent: [] as string[],
        said: [] as string[],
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
vi.mock('@/components/ui/toast', () => ({
    toast: { add: ({ title }: { title: string }) => world.said.push(title) },
}));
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
    capabilitiesQueryOptions: { queryKey: ['can'], queryFn: async () => ({ addLinks: true }) },
}));
vi.mock('@/lib/drive/drive-api', () => ({ driveApi: {} }));
vi.mock('@/lib/drive/drive', () => ({
    driveOpenQueryOptions: () => ({
        queryKey: ['open'],
        queryFn: async () => ({ workspaceId: 'mine' }),
    }),
    driveError: String,
    formatBytes: (bytes: unknown) => `${String(bytes)} B`,
    invalidateFolders: async () => {},
    stillWanted: () => () => {},
    driveKeys: { all: ['drive'], trash: ['drive', 'trash'] },
    driveClient: {
        storageBreakdown: async () => {
            await world.held;
            if (world.unread) throw new Error('No answer.');
            return world.drive;
        },
        waitingCounts: async ({ upTo = 'now' }: { upTo?: string }) => {
            if (world.down) throw new Error('No answer.');
            return there(upTo);
        },
        emptyTrash: async (
            _check: unknown,
            { upTo = 'now', waiting }: { upTo?: string; waiting: Told[] },
        ) => {
            const told = waiting[0]?.files ?? 0;
            world.sent.push(`trash up to ${upTo}${told ? `, told of ${told}` : ''}`);
            if ((world.waits[upTo] ?? 0) > told)
                throw Object.assign(new Error(), {
                    code: 'files-waiting',
                    data: { waiting: there(upTo) },
                });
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
    useTransfers: () => ({ uploads: world.uploads }),
}));
const there = (upTo: string): Told[] => {
    const files = world.waits[upTo];
    return files ? [{ linkId: 'link', files }] : [];
};
const { openStorageFull, StorageFullDialog } = await import('./storage-full-dialog');
const unlocked = (userId: string | null) => world.unlocked(userId);

beforeEach(() =>
    Object.assign(world, {
        drive: world.full,
        uploads: world.refused,
        unread: false,
        held: null,
        waits: {},
        down: false,
        sent: [],
        said: [],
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
        `trash up to ${world.full.trashUpTo}`,
        'Trash emptied, except for what changed meanwhile',
    ],
    [
        /^Remove earlier versions/,
        'Remove earlier versions',
        'This deletes 700 B, including from files in the Trash, and can’t be undone.',
        `versions up to ${world.full.removableUpTo}`,
        'Earlier versions removed',
    ],
])(
    '%s deletes nothing before the yes, and then what was shown',
    async (way, yes, says, sent, after) => {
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
            trashUpTo: '47',
            removableBytes: '7000',
            removableUpTo: '2026-12-30T10:00:00.000001Z',
        };
        await act(() => queryClient.invalidateQueries({ queryKey: ['drive'] }));
        await screen.findByText('Frees 9000 B');
        within(question).getByText(says);
        await user.click(within(question).getByRole('button', { name: yes }));
        await waitFor(() => expect(world.sent).toEqual([sent, 'upload u']));
        expect(world.said).toEqual([after]);
    },
);

test('the Trash’s count is only from a reading for the question, and it can’t be answered before all is known', async () => {
    const { user } = await opened();
    const ask = async (says: string, may: boolean) => {
        await user.click(screen.getByRole('button', { name: /^Empty trash/ }));
        const question = within(await screen.findByRole('alertdialog'));
        await question.findByText(says);
        const yes = question.getByRole<HTMLButtonElement>('button', { name: 'Empty Trash' });
        // What it says without a count stands there from the start, before anything was read.
        if (may) await waitFor(() => expect(yes).toBeEnabled());
        else {
            await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
            expect(yes).toBeDisabled();
        }
        await user.click(question.getByRole('button', { name: 'Cancel' }));
        await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    };
    // Another device put more in since the figures on screen.
    world.drive = { ...world.full, trashBytes: '9000', trashItems: 30 };
    await ask(
        'All 30 items (9000 B with earlier versions) are deleted. This can’t be undone.',
        true,
    );
    // A server that can't say up to when empties whatever is there by then: no count of it holds.
    const { trashUpTo: _, ...before } = world.full;
    world.drive = before as typeof world.full;
    const everything = 'Everything in the Trash is deleted for good. This can’t be undone.';
    await ask(everything, true);
    world.unread = true;
    world.down = true;
    await ask(everything, false);
});

test.each([
    ['nothing is left', () => (world.drive = { ...world.full, trashItems: 0, trashBytes: '0' })],
    ['what is left can’t be read', () => (world.unread = true)],
])('the Trash is just emptied when %s', async (_what, then) => {
    const { user } = await opened();
    await user.click(screen.getByRole('button', { name: /^Empty trash/ }));
    const question = within(await screen.findByRole('alertdialog'));
    const yes = question.getByRole('button', { name: 'Empty Trash' });
    await waitFor(() => expect(yes).toBeEnabled());
    then();
    await user.click(yes);
    await waitFor(() => expect(world.said).toEqual(['Trash emptied']));
});

test('refused because more came through links, it asks again, of the Trash as it is by then', async () => {
    const { user } = await opened();
    // Of another folder, which was put in right after the Trash was read for the question, nothing is said.
    world.waits = { 41: 2, now: 9 };
    await user.click(screen.getByRole('button', { name: /^Empty trash/ }));
    const question = within(await screen.findByRole('alertdialog'));
    await question.findByText(/^All 3 items/);
    await question.findByText(/^2 files sent through links/);
    // By the next reading that folder is in it, as what came since.
    world.waits = { 41: 4, 47: 11, now: 11 };
    world.drive = { ...world.full, trashItems: 4, trashUpTo: '47' };
    const yes = question.getByRole('button', { name: 'Empty Trash' });
    await user.click(yes);
    await question.findByText(/^All 4 items/);
    await question.findByText(/^11 files sent through links .*More files came in\.$/);
    const sent = ['trash up to 41, told of 2', 'trash up to 47, told of 11'];
    expect(world.sent).toEqual(sent.slice(0, 1));
    await user.click(yes);
    await waitFor(() => expect(world.sent).toEqual([...sent, 'upload u']));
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

test('opened by an editor whose save was refused, it counts no uploads', async () => {
    world.uploads = [];
    await opened();
    expect(screen.getByText('10 B is free. Trash and earlier versions count too.')).toBeVisible();
});
