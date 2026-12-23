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
    useBillingEnabled: () => false,
    formatQuota: String,
    formatSpace: String,
}));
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

test.each([
    ['/app/photos', 'Photos', true],
    ['/app', 'Home'],
    ['/app/drive', 'My files'],
    ['/app/drive/f/mine', 'My files'],
    ['/app/drive/f/theirs', 'Shared'],
    ['/app/shared', 'Shared'],
    ['/app/trash', 'Trash'],
])(
    '%s marks %s, and only it, to the eye and to a screen reader',
    async (path, place, offered = false) => {
        const client = new QueryClient();
        client.setQueryData(['capabilities'], { photos: offered || undefined });
        // The folder's page has listed it; the sidebar only reads that.
        for (const id of ['mine', 'theirs']) await client.fetchQuery(folderQueryOptions(id));
        const root = createRootRoute({
            component: () => (
                <SidebarProvider>
                    <AppSidebar user={{ id: 'me', name: 'Sam', email: 's@example.com' }} />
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
        await waitFor(() =>
            expect(screen.getByRole('link', { name: 'Trash' })).toBeInTheDocument(),
        );
        const links = screen.getAllByRole('link');
        const names = (marked: (link: HTMLElement) => boolean) =>
            links.filter(marked).map((link) => link.textContent);
        // Only where the server offers it.
        expect(names((link) => link.textContent === 'Photos')).toHaveLength(offered ? 1 : 0);
        expect(names((link) => link.hasAttribute('data-active'))).toEqual([place]);
        expect(names((link) => link.getAttribute('aria-current') === 'page')).toEqual([place]);
    },
);
