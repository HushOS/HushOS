import { QueryClient, QueryClientProvider, queryOptions } from '@tanstack/react-query';
import {
    createMemoryHistory,
    createRootRoute,
    createRoute,
    createRouter,
    Outlet,
    RouterProvider,
} from '@tanstack/react-router';
import { render, screen, waitFor } from '@testing-library/react';
import { expect, test, vi } from 'vitest';

/*
 * Which place the sidebar marks, with the app's own router deciding what its links say. Folder
 * `mine` is this person's; `theirs` is in the folder of a family they left, shared with them since.
 */
vi.mock('@/lib/drive/drive', () => ({
    driveClient: { drawnWorkspace: { workspaceId: 'own' }, workspaceFor: () => 'own' },
    folderQueryOptions: (id: string) =>
        queryOptions({
            queryKey: ['folder', id],
            queryFn: async () => ({ folder: { workspaceId: id === 'mine' ? 'own' : 'left' } }),
        }),
    formatDay: String,
    useCatalogueState: () => ({ phase: 'ready' }),
}));
vi.mock('@/lib/billing/queries', () => ({
    billingQueryOptions: { queryKey: ['billing'], enabled: false },
    catalogueQueryOptions: { queryKey: ['catalogue'], enabled: false },
    storageQueryOptions: { queryKey: ['storage'], enabled: false },
    useBillingEnabled: () => true,
    formatQuota: String,
    formatSpace: String,
}));
const server = vi.hoisted(() => ({ affiliate: false }));
vi.mock('@/lib/billing/own-affiliate', () => ({ useIsAffiliate: () => server.affiliate }));
vi.mock('@/lib/families/families-shell', () => ({
    activeFamily: () => undefined,
    canManage: () => false,
    capabilitiesQueryOptions: { queryKey: ['capabilities'], enabled: false },
    familiesQueryOptions: () => ({ queryKey: ['families'], enabled: false }),
    familyItemActive: () => false,
    useGroupsEnabled: () => false,
    useWaitingOn: () => 0,
}));
vi.mock('@/components/app/user-menu', () => ({ UserMenu: () => null }));
vi.mock('@/components/app/search-button', () => ({ SearchButton: () => null }));
vi.mock('@/components/marks/brand', () => ({ Brand: () => null }));
window.matchMedia ??= () =>
    ({ matches: false, addEventListener() {}, removeEventListener() {} }) as never;

const { AppSidebar } = await import('./app-sidebar');
const { SidebarProvider } = await import('@/components/ui/sidebar');
const { folderQueryOptions } = await import('@/lib/drive/drive');

type Who = { photos?: boolean; affiliate?: boolean; role?: 'member' | 'admin' };
async function drawn(path: string, { photos, affiliate = false, role = 'member' }: Who) {
    server.affiliate = affiliate;
    const client = new QueryClient();
    client.setQueryData(['capabilities'], { photos });
    // The folder's page has listed it; the sidebar only reads that.
    for (const id of ['mine', 'theirs']) await client.fetchQuery(folderQueryOptions(id));
    const root = createRootRoute({
        component: () => (
            <SidebarProvider>
                <AppSidebar user={{ id: 'me', name: 'Sam', email: 's@example.com', role }} />
                <Outlet />
            </SidebarProvider>
        ),
    });
    const router = createRouter({
        routeTree: root.addChildren([createRoute({ getParentRoute: () => root, path: '$' })]),
        history: createMemoryHistory({ initialEntries: [path] }),
    });
    render(
        <QueryClientProvider client={client}>
            <RouterProvider router={router as never} />
        </QueryClientProvider>,
    );
    await waitFor(() => expect(screen.getByRole('link', { name: 'Trash' })).toBeInTheDocument());
    const links = screen.getAllByRole('link');
    return (marked: (link: HTMLElement) => boolean) =>
        links.filter(marked).map((link) => link.textContent);
}

test.each<[string, string, Who?]>([
    ['/app/photos', 'Photos', { photos: true }],
    ['/app', 'Home'],
    ['/app/drive', 'My files'],
    ['/app/drive/f/mine', 'My files'],
    ['/app/drive/f/theirs', 'Shared'],
    ['/app/shared', 'Shared'],
    ['/app/trash', 'Trash'],
    ['/app/affiliate', 'Affiliate', { affiliate: true }],
    ['/app/affiliate/ben', 'Affiliate', { affiliate: true }],
    // Not the operators' own list of them, which is one letter away.
    ['/app/affiliate', 'My affiliate page', { affiliate: true, role: 'admin' }],
    ['/app/admin/affiliates', 'Affiliates', { affiliate: true, role: 'admin' }],
])('%s marks %s, and only it, to the eye and to a screen reader', async (path, place, who = {}) => {
    const names = await drawn(path, who);
    // Only where the server offers it.
    expect(names((link) => link.textContent === 'Photos')).toHaveLength(who.photos ? 1 : 0);
    expect(names((link) => link.hasAttribute('data-active'))).toEqual([place]);
    expect(names((link) => link.getAttribute('aria-current') === 'page')).toEqual([place]);
});

test.each<[string, Who, string[]]>([
    ['nobody else', {}, []],
    ['an operator', { role: 'admin' }, ['Management', 'Reports', 'Affiliates']],
    ['an affiliate', { affiliate: true }, ['Affiliate']],
    [
        'an operator who is one, last',
        { role: 'admin', affiliate: true },
        ['Management', 'Reports', 'Affiliates', 'My affiliate page'],
    ],
])('under the line stands what is for %s', async (_, who, places) => {
    const names = await drawn('/app', who);
    const below = /^\/app\/(admin|affiliate)/;
    expect(names((link) => below.test(link.getAttribute('href')!))).toEqual(places);
});
