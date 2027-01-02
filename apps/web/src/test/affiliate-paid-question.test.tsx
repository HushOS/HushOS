import type { AffiliateList, AffiliateView } from '@hushos/billing/api';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { expect, test, vi } from 'vitest';

/*
 * An operator presses "Mark as paid", sends the money at their bank and comes back: the list has
 * been read again by then. The question still asks about what they sent, and marks exactly that.
 * Kept outside src/routes so TanStack does not take it for a route.
 */
vi.mock('@tanstack/react-router', async (original) => ({
    ...(await original<object>()),
    createFileRoute: () => (options: Record<string, unknown>) => ({
        ...options,
        useSearch: () => ({}),
    }),
    useNavigate: () => () => Promise.resolve(),
    Link: ({ children }: { children: ReactNode }) => <a href="#there">{children}</a>,
}));
const server = vi.hoisted(() => ({
    list: (): Promise<unknown> => Promise.reject(new Error('Not read yet')),
    paid: vi.fn(async () => ({ paid: {} })),
}));
vi.mock('@/lib/billing/growth-api', () => ({
    growthApi: { listAffiliates: () => server.list(), markAffiliatePaid: server.paid },
}));
// Behind the server functions of the public pages, which the build strips out of the browser's copy.
vi.mock('@hushos/billing/growth', () => ({}));
const { Route } = await import('@/routes/_authenticated/app/_unlocked/admin/affiliates/index');
const Page = (Route as unknown as { component: () => ReactNode }).component;

const id = '3e8b3a4f-9d7b-4f74-8d76-5e4c7abc2b43';
const listed = (asOf: string, ready: number, digest: string): AffiliateList => ({
    asOf,
    invitations: [],
    affiliates: [
        {
            id,
            name: 'Nia Cole',
            slug: 'nia',
            code: 'NIA25',
            url: 'https://hushos.com/go/nia',
            percentOff: 25,
            duration: 'once',
            durationMonths: null,
            commissionBps: 2000,
            providerDiscountId: 'disc_nia',
            parentId: null,
            level: 1,
            mayBringIn: false,
            origin: 'enrolled',
            active: true,
            live: true,
            endedAt: null,
            earningEndedAt: null,
            used: true,
            accountDeleted: false,
            readyDigest: digest,
            codeSettled: true,
            userId: null,
            accountEmail: 'nia@example.com',
            pendingEmail: null,
            notes: 'Bank transfer, first week',
            createdAt: '2026-10-01T12:00:00.000Z',
            stats: {
                signups: 1,
                orders: 1,
                earnings: {
                    usd: { waiting: 0, nextReadyAt: null, ready, paid: 0 },
                },
            },
        } as AffiliateView,
    ],
});
const button = (amount: string) =>
    screen.findByRole('button', { name: `Mark ${amount} as paid to Nia Cole` });
function opened() {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
        <QueryClientProvider client={client}>
            <Page />
        </QueryClientProvider>,
    );
    return client;
}

test('a payout is asked about and marked as it was shown, though more is ready by then', async () => {
    server.list = async () => listed('2026-12-30T12:00:00.000Z', 2000, 'a'.repeat(64));
    const client = opened();
    fireEvent.click(await button('$20'));
    const question = within(await screen.findByRole('alertdialog'));
    server.list = async () => listed('2026-12-30T12:10:00.000Z', 5000, 'b'.repeat(64));
    await client.invalidateQueries({ queryKey: ['growth', 'affiliates'] });
    await screen.findByText('$50');
    question.getByRole('heading', { name: 'Mark $20 as paid to Nia Cole?' });
    fireEvent.click(question.getByRole('button', { name: 'Mark as paid' }));
    await waitFor(() =>
        expect(server.paid.mock.calls).toEqual([
            [
                id,
                {
                    asOf: '2026-12-30T12:00:00.000Z',
                    ready: { usd: 2000 },
                    digest: 'a'.repeat(64),
                },
            ],
        ]),
    );
});

test('what was just paid can’t be asked about again until the list has been read again', async () => {
    server.list = async () => listed('2026-12-30T12:00:00.000Z', 2000, 'a'.repeat(64));
    opened();
    fireEvent.click(await button('$20'));
    const question = within(await screen.findByRole('alertdialog'));
    server.list = () => Promise.reject(new Error('Offline'));
    fireEvent.click(question.getByRole('button', { name: 'Mark as paid' }));
    await screen.findByText('This list couldn’t be updated. Amounts may be paid already.');
    // The old amount is still there, and sending it again is what the button would ask for.
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(await button('$20')).toBeDisabled();
    server.list = async () => listed('2026-12-30T12:10:00.000Z', 500, 'c'.repeat(64));
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await button('$5')).toBeEnabled();
});
