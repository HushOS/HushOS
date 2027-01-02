import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, expect, test, vi } from 'vitest';
import { GroupApiError } from '@/lib/groups/api';

/*
 * The last one in a family leaves, their plan for it paused. A refusal may come once that plan has ended: the
 * question they are asked then says so, and nothing any more of a plan that is still to end.
 */
const server = vi.hoisted(() => ({
    lapsed: true,
    billing: true,
    asked: [] as unknown[],
    /* The folders they made links for adding files on. */
    links: [] as string[],
    leave: async (): Promise<{ wiped: boolean }> => ({ wiped: true }),
}));
vi.mock('@tanstack/react-router', () => ({ useNavigate: () => async () => {} }));
vi.mock('@/components/ui/toast', () => ({ toast: { add: () => {} } }));
vi.mock('@/lib/platform/sounds', () => ({ cue: () => {} }));
vi.mock('@/lib/auth/auth-client', () => ({ authClient: {} }));
vi.mock('@/lib/billing/billing-api', () => ({
    groupBillingApi: {
        summary: async () => {
            if (!server.billing) throw new Error('No answer.');
            return {
                enabled: true,
                view: 'member',
                lapsedPlan: server.lapsed
                    ? { productName: 'Family Pro', standing: 'paused', youPay: true, ids: ['sub'] }
                    : null,
            };
        },
    },
}));
vi.mock('@/lib/billing/queries', () => ({
    storageQueryOptions: { queryKey: ['auth', 'storage'], queryFn: async () => ({ pool: null }) },
}));
vi.mock('@/lib/drive/backup-here', () => ({
    backupRecord: () => ({ inside: async () => [] }),
}));
vi.mock('@/lib/drive/drive', () => ({
    driveKeys: { all: ['drive'], trash: ['drive', 'trash'] },
    driveClient: { waitingCounts: async () => [] },
    groupOfSpace: (workspaceId: string) => (workspaceId.startsWith('lees') ? 'lees' : null),
    myAddLinksQueryOptions: {
        queryKey: ['mine', 'add'],
        queryFn: async () => server.links.map((workspaceId) => ({ node: { workspaceId } })),
    },
}));
vi.mock('@/lib/families/families-shell', () => ({
    capabilitiesQueryOptions: { queryKey: ['can'], queryFn: async () => ({ addLinks: true }) },
    familyKeys: { family: () => ['family'] },
}));
vi.mock('@/lib/families/families', () => ({
    afterMembershipChange: async () => {},
    familyContext: () => ({}),
}));
vi.mock('@/lib/groups/api', async (original) => ({
    ...(await original<object>()),
    groupsApi: { spaces: async () => ({ spaces: [] }) },
}));
vi.mock('@/lib/groups/sync', () => ({
    leaveFamily: (_context: unknown, _groupId: string, body: unknown) => {
        server.asked.push(body);
        return server.leave();
    },
}));
const { LeaveDialog } = await import('./leave-dialog');

beforeEach(() => {
    Object.assign(server, { lapsed: true, billing: true, asked: [], links: [] });
    server.leave = async () => ({ wiped: true });
});

test.each([
    ['read again', true],
    ['not to be read again', false],
])(
    'files that came once their plan had ended, %s: the next press ends no plan',
    async (_, billing) => {
        const user = userEvent.setup();
        render(
            <QueryClientProvider client={new QueryClient()}>
                <LeaveDialog
                    userId="maya"
                    groupId="lees"
                    family="Lee family"
                    alone
                    open
                    onOpenChange={() => {}}
                />
            </QueryClientProvider>,
        );
        expect(await screen.findByText(/^The Family Pro plan for Lee family/)).toBeVisible();
        const said = 'Your plan was stopped, but you didn’t leave the family: more files came in.';
        const waiting = [{ linkId: 'link', files: 2, until: '2026-12-31T09:00:00.000001Z' }];
        server.leave = async () => {
            Object.assign(server, { lapsed: false, billing });
            const data = { waiting, planStopped: true };
            throw new GroupApiError(said, 409, 'files-waiting', data);
        };
        const leave = screen.getByRole('button', { name: 'Leave family' });
        await waitFor(() => expect(leave).toBeEnabled());
        await user.click(leave);
        expect(await screen.findByText(said)).toBeVisible();
        expect(screen.getByText(/^2 files sent through links/)).toBeVisible();
        expect(screen.queryByText(/^The Family Pro plan for Lee family/)).toBeNull();
        server.leave = async () => ({ wiped: true });
        await user.click(screen.getByRole('button', { name: 'Turn off links and leave' }));
        expect(server.asked).toEqual([
            { endsLapsed: ['sub'], waiting: [] },
            { endsLapsed: [], waiting, endLinks: true },
        ]);
    },
);

test.each([
    [['lees-1', 'lees-2', 'mine'], 'Your 2 links for adding files go on.'],
    [['lees-1'], 'Your link for adding files goes on.'],
])(
    'somebody who leaves others there is told that their links in this family go on',
    async (links, said) => {
        server.links = links;
        // One for all, as in the app: what was heard of the links stays known.
        const client = new QueryClient();
        const dialog = (alone: boolean, paused = false) => (
            <QueryClientProvider client={client}>
                <LeaveDialog
                    userId="maya"
                    groupId="lees"
                    family="Lee family"
                    alone={alone}
                    paused={paused}
                    open
                    onOpenChange={() => {}}
                />
            </QueryClientProvider>
        );
        const shown = render(dialog(false));
        expect(await screen.findByText(said)).toBeVisible();
        // The last one takes the folders with them, and every link there.
        shown.unmount();
        render(dialog(true));
        await screen.findByText(/^You’re the only one in Lee family/);
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect(screen.queryByText(said)).toBeNull();
        // Of somebody paused they stop, until a manager says.
        cleanup();
        render(dialog(false, true));
        await screen.findByText('You’ll lose the family folders.');
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect(screen.queryByText(said)).toBeNull();
    },
);
