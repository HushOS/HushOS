import type {
    AffiliateInviteView,
    AffiliateOpenInvitation,
    AffiliatePlace,
    AffiliateView,
} from '@hushos/billing/api';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { beforeEach, expect, test, vi } from 'vitest';

/*
 * An affiliate's invitation: as it is sent, taken back, and answered on the page its link opens.
 * Kept outside src/routes so TanStack does not take it for a route.
 */
const navigate = vi.hoisted(() => vi.fn());
vi.mock('@tanstack/react-router', async (original) => ({
    ...(await original<object>()),
    createFileRoute: () => (options: Record<string, unknown>) => options,
    useNavigate: () => navigate,
    useRouter: () => ({ navigate }),
    Link: ({
        children,
        to,
        onClick,
    }: {
        children: ReactNode;
        to: string;
        onClick?: () => void;
    }) => (
        <a
            href={to}
            onClick={(event) => {
                event.preventDefault();
                onClick?.();
            }}
        >
            {children}
        </a>
    ),
}));
const server = vi.hoisted(() => ({
    invitePerson: vi.fn(),
    takeBackInvitation: vi.fn(),
    openInvite: vi.fn(),
    acceptInvite: vi.fn(),
    declineInvite: vi.fn(),
    isAffiliate: vi.fn(),
    listAffiliates: vi.fn(),
    takeBackAnyInvitation: vi.fn(),
}));
vi.mock('@/lib/billing/growth-api', () => ({ growthApi: server }));
const session = vi.hoisted(() => ({ user: null as null | { name: string; email: string } }));
vi.mock('@/lib/auth/session', () => ({
    sessionQueryOptions: { queryKey: ['session'], queryFn: async () => session.user },
    forgetSession: vi.fn(),
}));
vi.mock('@/lib/auth/sign-out', () => ({ signOut: vi.fn() }));
// Behind the server functions of the public pages, which the build strips out of the browser's copy.
vi.mock('@hushos/billing/growth', () => ({}));
const { useAffiliateActions } = await import('@/components/admin/affiliate-actions');
const { AffiliateTree } = await import('@/components/admin/affiliate-table');
const { AddSomeone } = await import('@/components/affiliates/add-someone');
const { AffiliatePeople } = await import('@/components/affiliates/affiliate-people');
const { usePersonActions } = await import('@/components/affiliates/person-actions');
const { Toaster } = await import('@/components/ui/toast');
const { linesOf } = await import('@/lib/billing/affiliate-people');
const { Route } = await import('@/routes/affiliate-invite/route');
const InvitePage = (Route as unknown as { component: () => ReactNode }).component;

const answered = (message: string) => Object.assign(new Error(message), { answered: true });
let client: QueryClient;
const show = (what: ReactNode) => {
    client = new QueryClient();
    render(
        <QueryClientProvider client={client}>
            {what}
            <Toaster />
        </QueryClientProvider>,
    );
    return userEvent.setup();
};
beforeEach(() => {
    navigate.mockReset();
    for (const call of Object.values(server)) call.mockReset();
    server.isAffiliate.mockResolvedValue({ affiliate: false });
    sessionStorage.clear();
    localStorage.clear();
    session.user = { name: 'Maya Chen', email: 'maya@hushos.test' };
    window.location.hash = '#invite=the-token';
});

const none = {
    week: { brought: 0, orders: 0, earned: {} },
    month: { brought: 0, orders: 0, earned: {} },
    all: { brought: 0, orders: 0, earned: {} },
};
const kris: AffiliateOpenInvitation = {
    id: 'kris-invite',
    email: 'kris@hushos.test',
    code: 'KRIS20',
    commissionBps: 1000,
    keepBps: 2000,
    mayBringIn: false,
    expiresAt: '2027-01-14T12:00:00.000Z',
};
const place = {
    id: 'me',
    code: 'ADA',
    url: 'https://hushos.test/go/ada',
    commissionBps: 3000,
    earns: true,
    state: 'working',
    canAdd: true,
    canLetAdd: true,
    own: none,
    total: none,
    elsewhere: null,
    people: [],
    invitations: [kris],
} as unknown as AffiliatePlace;

test('an invitation goes out as it was typed; one the server refuses stays there, with why', async () => {
    server.invitePerson.mockRejectedValueOnce(answered('That code is taken.'));
    server.invitePerson.mockResolvedValueOnce({ id: 'new', expiresAt: kris.expiresAt });
    const user = show(<AddSomeone place={place} />);
    await user.click(screen.getByRole('button', { name: 'Add someone' }));
    const dialog = within(await screen.findByRole('dialog', { name: 'Add someone' }));
    const send = dialog.getByRole('button', { name: 'Send invite' });
    await user.type(dialog.getByRole('textbox', { name: 'Email' }), 'maya@hushos.test');
    await user.type(dialog.getByRole('textbox', { name: 'Code' }), 'spring');
    await user.type(dialog.getByRole('textbox', { name: 'Commission (%)' }), '31');
    await user.click(send);
    expect(dialog.getByRole('alert')).toHaveTextContent('You get 30%, so they can’t get more.');
    expect(server.invitePerson).not.toHaveBeenCalled();
    await user.clear(dialog.getByRole('textbox', { name: 'Commission (%)' }));
    await user.type(dialog.getByRole('textbox', { name: 'Commission (%)' }), '12');
    await user.click(dialog.getByRole('switch', { name: 'Can add people too' }));
    dialog.getByText('They earn 12%, you keep 18%.');
    await user.click(send);
    expect(await dialog.findByRole('alert')).toHaveTextContent('That code is taken.');
    await user.clear(dialog.getByRole('textbox', { name: 'Code' }));
    await user.type(dialog.getByRole('textbox', { name: 'Code' }), 'maya20{Enter}');
    await screen.findByText('Invite sent');
    const sent = { email: 'maya@hushos.test', commissionBps: 1200, mayBringIn: true };
    expect(server.invitePerson.mock.calls).toEqual([
        ['me', { ...sent, code: 'SPRING' }],
        ['me', { ...sent, code: 'MAYA20' }],
    ]);
});

test('an invitation is taken back only after the question', async () => {
    server.takeBackInvitation.mockResolvedValue({ success: true });
    function People() {
        const actions = usePersonActions(place);
        return (
            <AffiliatePeople
                title="Your people"
                people={linesOf(place)}
                root="me"
                actions={actions}
            />
        );
    }
    const user = show(<People />);
    await user.click(screen.getByRole('button', { name: 'More for kris@hushos.test' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Take back' }));
    const question = within(await screen.findByRole('alertdialog'));
    expect(server.takeBackInvitation).not.toHaveBeenCalled();
    await user.click(question.getByRole('button', { name: 'Take back' }));
    await screen.findByText('Invitation taken back');
    expect(server.takeBackInvitation.mock.calls).toEqual([['kris-invite']]);
});

test('an operator sees every open invitation below its sender, and can take it back', async () => {
    const one = (id: string, name: string, parentId: string | null, commissionBps: number) =>
        ({
            id,
            name,
            slug: id,
            code: name.toUpperCase(),
            url: `https://hushos.test/go/${id}`,
            parentId,
            level: parentId ? 2 : 1,
            commissionBps,
            active: true,
            live: true,
            codeSettled: true,
            providerDiscountId: 'disc',
            stats: { signups: 0, orders: 0, earnings: {} },
        }) as unknown as AffiliateView;
    const all = [one('ada', 'Ada', null, 3000), one('ben', 'Ben', 'ada', 2000)];
    const invited = { ...kris, affiliateId: 'ben' };
    server.listAffiliates.mockResolvedValue({ asOf: '', affiliates: all, invitations: [invited] });
    server.takeBackAnyInvitation.mockResolvedValue({ success: true });
    function Tree() {
        const actions = useAffiliateActions();
        return (
            <AffiliateTree
                people={all}
                invitations={[invited]}
                total="Total"
                all={all}
                actions={actions}
            />
        );
    }
    const user = show(<Tree />);
    const rows = screen.getAllByRole('row').map((row) => row.textContent);
    expect(rows[3]).toContain('kris@hushos.testbelow BenInvited');
    expect(rows[3]).toContain('10%Ben keeps 10%');
    await user.click(screen.getByRole('button', { name: 'More for kris@hushos.test' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Take back' }));
    const question = within(await screen.findByRole('alertdialog'));
    await user.click(question.getByRole('button', { name: 'Take back' }));
    await screen.findByText('Invitation taken back');
    expect(server.takeBackAnyInvitation.mock.calls).toEqual([['kris-invite']]);
});

const terms = {
    code: 'MAYA20',
    commissionBps: 1200,
    mayBringIn: true,
    percentOff: 20,
    duration: 'forever',
    durationMonths: null,
    hasDiscount: true,
} as const;
const offer: AffiliateInviteView = {
    state: 'open',
    from: 'Ada Lindgren',
    terms,
    url: 'https://hushos.test/go/maya20',
    expiresAt: '2027-01-14T12:00:00.000Z',
};

test('a yes sends back exactly what was shown, under the name that was typed', async () => {
    server.openInvite.mockResolvedValue(offer);
    const yes = Promise.withResolvers<{ id: string }>();
    server.acceptInvite.mockReturnValue(yes.promise);
    // Asked before the yes, and answered after it.
    const before = Promise.withResolvers<{ affiliate: boolean }>();
    server.isAffiliate.mockReturnValue(before.promise);
    const user = show(<InvitePage />);
    const name = await screen.findByRole('textbox', { name: 'Name on your page' });
    expect(name).toHaveValue('Maya Chen');
    // The link's token stays in this tab alone, out of the address.
    expect(window.location.hash).toBe('');
    await user.clear(name);
    await user.type(name, 'Maya');
    await user.click(screen.getByRole('button', { name: 'Accept' }));
    // While it is on its way there is no saying no.
    expect(screen.getByRole('button', { name: 'No thanks' })).toBeDisabled();
    yes.resolve({ id: 'maya-place' });
    await waitFor(() => expect(navigate).toHaveBeenCalled());
    before.resolve({ affiliate: false });
    await new Promise((resolve) => setTimeout(resolve));
    expect(server.acceptInvite.mock.calls).toEqual([
        [{ token: 'the-token', name: 'Maya', shown: terms }],
    ]);
    expect(navigate.mock.calls).toEqual([
        [{ to: '/app/affiliate', search: { place: 'maya-place' }, replace: true }],
    ]);
    // The sidebar has the page from now on, and the used link is gone from the tab.
    expect(client.getQueryData(['growth', 'is-affiliate'])).toEqual({ affiliate: true });
    expect(sessionStorage).toHaveLength(0);
});

test('terms that changed meanwhile are shown anew, and only those are accepted next', async () => {
    const now = { ...terms, commissionBps: 800 };
    server.openInvite.mockResolvedValueOnce(offer).mockResolvedValue({ ...offer, terms: now });
    server.acceptInvite.mockRejectedValueOnce(
        answered('Something changed. Look again before you accept.'),
    );
    server.acceptInvite.mockResolvedValueOnce({ id: 'maya-place' });
    const user = show(<InvitePage />);
    await user.click(await screen.findByRole('button', { name: 'Accept' }));
    await screen.findByText('8% of what they pay, before tax');
    expect(screen.getByRole('alert')).toHaveTextContent('Something changed.');
    await user.click(screen.getByRole('button', { name: 'Accept' }));
    await waitFor(() => expect(navigate).toHaveBeenCalled());
    expect(server.acceptInvite.mock.lastCall![0].shown).toEqual(now);
});

test('a yes whose answer was lost leads on to the page it made', async () => {
    server.openInvite.mockResolvedValueOnce(offer).mockResolvedValue({ state: 'gone' });
    server.acceptInvite.mockRejectedValue(new Error('Failed to fetch'));
    // Asked before the yes, and never answered.
    server.isAffiliate.mockReturnValueOnce(new Promise(() => {}));
    const user = show(<InvitePage />);
    const accept = await screen.findByRole('button', { name: 'Accept' });
    server.isAffiliate.mockResolvedValue({ affiliate: true });
    await user.click(accept);
    expect(await screen.findByRole('link', { name: 'Open your Affiliate page' })).toHaveAttribute(
        'href',
        '/app/affiliate',
    );
});

test('an invitation that can’t be accepted for now is asked about again, never given up', async () => {
    server.openInvite.mockResolvedValueOnce({ state: 'waiting' }).mockResolvedValue(offer);
    const user = show(<InvitePage />);
    await screen.findByRole('heading', { name: 'This invitation can’t be accepted right now' });
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    await screen.findByRole('button', { name: 'Accept' });
});

test('another account is told nothing of who invited whom', async () => {
    server.openInvite.mockResolvedValue({ state: 'other-address' });
    show(<InvitePage />);
    await screen.findByRole('heading', { name: 'This invitation is for another address' });
    expect(screen.queryByRole('button', { name: /Accept|No thanks/ })).toBeNull();
});

test('signed out, nothing is read, the way back is kept, and a no needs only the link', async () => {
    session.user = null;
    server.declineInvite.mockRejectedValueOnce(new Error('Failed to fetch'));
    server.declineInvite.mockResolvedValueOnce({ success: true });
    const user = show(<InvitePage />);
    await user.click(await screen.findByRole('link', { name: 'Create an account' }));
    expect(localStorage.getItem('hushos.return')).toContain('/affiliate-invite#invite=the-token');
    await user.click(screen.getByRole('button', { name: 'No thanks' }));
    const question = within(await screen.findByRole('alertdialog'));
    expect(server.declineInvite).not.toHaveBeenCalled();
    await user.click(question.getByRole('button', { name: 'Decline' }));
    // No answer: nobody is told that it was declined.
    expect(await question.findByRole('alert')).toHaveTextContent('Try again.');
    await user.click(question.getByRole('button', { name: 'Decline' }));
    await screen.findByRole('heading', { name: 'You declined this invitation' });
    expect(server.declineInvite.mock.calls).toEqual([['the-token'], ['the-token']]);
    expect(server.openInvite).not.toHaveBeenCalled();
    expect(sessionStorage).toHaveLength(0);
});
