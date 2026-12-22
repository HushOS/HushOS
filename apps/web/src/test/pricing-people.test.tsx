import type { Catalogue, FamilyPlan } from '@hushos/billing/api';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { beforeEach, expect, test, vi } from 'vitest';

/*
 * Pricing's planner quotes a family plan for the people on its slider, and its button carries that
 * number on: without it the checkout is for the places the plan includes, at another price than the
 * one quoted. Kept outside src/routes so TanStack does not take it for a route; the router is stood
 * in for, the page and its planner are the real ones.
 */
const visitor = vi.hoisted(() => ({ hasSession: false }));
const root = () => ({ hasSession: visitor.hasSession, billingEnabled: true, familiesSold: true });
const GB = 1024 ** 3;
const familyPlus: FamilyPlan = {
    id: 'family-plus-year',
    name: 'Family Plus (yearly)',
    description: null,
    interval: 'year',
    tier: 'plus',
    recommended: false,
    prices: { usd: { base: 9600, perMember: 1500 } },
    includedMembers: 4,
    maxMembers: 20,
    quotaBytes: String(800 * GB),
};
const catalogue: Catalogue = {
    enabled: true,
    freeQuotaBytes: String(5 * GB),
    plans: [],
    families: [familyPlus],
};
vi.mock('@tanstack/react-router', async (original) => ({
    ...(await original<object>()),
    createFileRoute: () => (options: Record<string, unknown>) => ({
        ...options,
        useSearch: () => ({}),
        useRouteContext: root,
        useLoaderData: () => ({
            catalogue,
            maxFileBytes: null,
            currency: 'usd',
            currencies: [],
            detected: 'usd',
        }),
    }),
    useNavigate: () => vi.fn(),
    useRouteContext: root,
    Link: ({
        to,
        search,
        children,
    }: {
        to: string;
        search?: Record<string, string | number | undefined>;
        children: ReactNode;
    }) => (
        <a
            href={`${to}?${new URLSearchParams(
                Object.entries(search ?? {}).flatMap(([key, value]) =>
                    value === undefined ? [] : [[key, String(value)]],
                ),
            )}`}
        >
            {children}
        </a>
    ),
}));
vi.mock('@/components/site/site-header', () => ({
    SiteHeader: () => null,
    SiteFooter: () => null,
}));
// Both read the server, which the build strips out of the browser's copy and a test does not.
const idle = vi.hoisted(() => (key: string) => ({ queryKey: [key], enabled: false }));
vi.mock('@/lib/site/social', () => ({
    pageSocialMeta: () => [],
    publicOrigin: () => 'http://localhost',
    salesContactQueryOptions: idle('sales'),
}));
vi.mock('@/lib/billing/queries', async () => ({
    ...(await import('@/lib/platform/format')),
    billingQueryOptions: idle('billing'),
    catalogueQueryOptions: idle('catalogue'),
    localeHintQueryOptions: idle('hint'),
    maxFileQueryOptions: idle('max-file'),
}));
vi.mock('@/lib/families/visitor-standing', () => ({
    useVisitorStanding: () => ({ kind: visitor.hasSession ? 'none' : 'signed-out' }),
}));
const { Route } = await import('@/routes/pricing/route');
const PricingPage = (Route as unknown as { component: () => ReactNode }).component;

beforeEach(() => {
    visitor.hasSession = false;
});

/* The planner, asked for this many people. */
function plannedFor(people: number) {
    const client = new QueryClient({ defaultOptions: { queries: { enabled: false } } });
    render(
        <QueryClientProvider client={client}>
            <PricingPage />
        </QueryClientProvider>,
    );
    const planner = within(screen.getByRole('region', { name: 'What will you keep?' }));
    fireEvent.change(planner.getByRole('slider', { name: 'People' }), {
        target: { value: String(people) },
    });
    return planner;
}

test.each([
    { people: 8, quoted: /\$156/ },
    { people: 4, quoted: /\$96/ },
])(
    'signed out: the plan quoted for $people is signed up for with $people',
    ({ people, quoted }) => {
        const planner = plannedFor(people);
        expect(planner.getAllByText(quoted).length).toBeGreaterThan(0);
        expect(planner.getByRole('link', { name: 'Start with Family Plus' })).toHaveAttribute(
            'href',
            `/register?plan=family-plus-year&currency=usd&people=${people}`,
        );
    },
);

test('signed in, in no family: Create a family opens for the people quoted', () => {
    visitor.hasSession = true;
    const planner = plannedFor(8);
    expect(planner.getAllByText(/\$156/).length).toBeGreaterThan(0);
    expect(planner.getByRole('link', { name: 'Choose Family Plus' })).toHaveAttribute(
        'href',
        '/app/family?create=family-plus-year&currency=usd&people=8',
    );
});
