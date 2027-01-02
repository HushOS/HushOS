import type { DriveNode } from '@hushos/drive/client';
import { QueryClient, QueryClientProvider, queryOptions } from '@tanstack/react-query';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ComponentType, ReactNode } from 'react';
import { expect, test, vi } from 'vitest';
import { createSpaceRegistry } from '@/lib/drive/space-registry';

/*
 * Links that let people add files under Shared, "By me" (docs/editable-links-design.md 10): which one
 * a question is about, and that it goes when the server stops offering them.
 */

const inbox = { id: 'inbox', name: 'Holiday', kind: 'folder', workspaceId: 'w1' } as DriveNode;
const link = (id: string, createdAt: string) => ({
    id,
    node: inbox,
    nodeId: 'inbox',
    madeById: 'me',
    title: 'Lake',
    hasPassword: false,
    spaceLimit: null,
    expiresAt: '2027-01-22T00:00:00.000Z',
    useCount: 0,
    lastUsedAt: null,
    createdAt,
    maker: { files: 0, bytes: '0', waiting: 0 },
});
const shared = {
    id: 's',
    node: { ...inbox, id: 'trips', name: 'Trips' },
    grantee: { id: 'ana', name: 'Ana Ruiz', email: 'ana@example.com' },
    role: 'viewer',
    createdAt: '2026-11-01T00:00:00.000Z',
};
const spaces = createSpaceRegistry<never>(() => null as never);
const server = vi.hoisted(() => ({ addLinks: true }));
/* The write gate: behind until somebody waited for the feed. */
const feed = vi.hoisted(() => ({ behind: true }));
const stopAddLink = vi.hoisted(() => vi.fn(async (..._args: unknown[]) => {}));

vi.mock('@tanstack/react-router', () => ({
    createFileRoute: () => (options: object) => ({
        options,
        useSearch: () => ({ view: 'by-me' }),
    }),
    Link: ({ children }: { children: ReactNode }) => <a href="/">{children}</a>,
    useNavigate: () => () => {},
}));
vi.mock('@/lib/drive/drive', () => ({
    clientFor: () => ({
        awaitFeed: async () => {
            await new Promise<void>((resolve) => setTimeout(resolve));
            feed.behind = false;
        },
        stopAddLink: async (...args: unknown[]) => {
            if (feed.behind) throw new Error('Still catching up.');
            return stopAddLink(...args);
        },
    }),
    groupOfSpace: () => null,
    folderStands: (at: string) => spaces.stands(at),
    onSpacesChanged: (heard: () => void) => spaces.subscribe(heard),
    refusedIn: () => null,
    driveKeys: { all: ['drive'], mine: ['drive', 'mine'], shared: ['drive', 'shared'] },
    driveError: (error: Error) => error.message,
    displayName: (at: DriveNode) => at.name,
    formatBytes: () => '',
    formatDay: () => '3 Dec',
    formatTime: (iso: string) => iso.slice(11, 16),
    formatWhen: () => 'today',
    sharedQueryOptions: queryOptions({ queryKey: ['drive', 'shared'], queryFn: async () => [] }),
    mySharingQueryOptions: queryOptions({
        queryKey: ['drive', 'mine'],
        // Something else of theirs, so that the page has a list without such links too.
        queryFn: async () => ({ shares: [shared], links: [] }),
    }),
    myAddLinksQueryOptions: queryOptions({
        queryKey: ['drive', 'mine', 'add'],
        queryFn: async () => [
            link('b', '2026-12-01T14:08:40.000Z'),
            link('a', '2026-12-01T14:08:20.000Z'),
        ],
    }),
}));
vi.mock('@/lib/families/families-shell', () => ({
    capabilitiesQueryOptions: queryOptions({
        queryKey: ['capabilities'],
        queryFn: async () => ({ ...server }),
    }),
}));
vi.mock('@/lib/billing/queries', () => ({ storageQueryOptions: {} }));
vi.mock('@/lib/trust/contacts', () => ({}));
vi.mock('@/lib/trust/integrity', () => ({}));
vi.mock('@/lib/drive/rotation', () => ({}));
vi.mock('@/lib/drive/share-ended', () => ({}));
vi.mock('@/lib/drive/transfers/downloads', () => ({}));
vi.mock('@/lib/drive/everywhere', () => ({ folderTarget: () => ({ to: '/' }) }));
vi.mock('@/lib/platform/sounds', () => ({ cue: vi.fn() }));
vi.mock('@/components/drive/drive-shell', () => ({
    useDrive: () => ({ userId: 'me', workspaceId: 'w1' }),
}));
vi.mock('@/components/drive/family-area', () => ({ useFamilyArea: () => null }));
vi.mock('@/components/drive/list-actions', () => ({}));
vi.mock('@/components/drive/node-actions', () => ({}));
vi.mock('@/components/drive/viewers/preview', () => ({ Preview: () => null }));
vi.mock('@/components/drive/sharing/share-dialog', () => ({
    ShareDialog: ({ node }: { node: DriveNode | null }) => node && <p>Who can open {node.name}</p>,
}));
vi.mock('@/components/drive/sharing/contact-flow', () => ({}));

const { Route } = await import('@/routes/_authenticated/app/_drive/shared');
const Shared = (Route as unknown as { options: { component: ComponentType } }).options.component;

test('a question names the link that was picked, and goes when the server stops offering them', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
        <QueryClientProvider client={client}>
            <Shared />
        </QueryClientProvider>,
    );
    const user = userEvent.setup();
    const ask = async () => {
        await user.click(await screen.findByRole('button', { name: /Holiday/ }));
        await user.click(
            await screen.findByRole('menuitem', {
                name: /^Turn off link “Lake”.*Link 2\s· can add files\s· made today, 14:08/,
            }),
        );
        expect(
            await screen.findByText(/with “Lake”, link 2, made today, 14:08, any more/),
        ).toBeVisible();
    };
    await ask();
    await user.click(screen.getByRole('button', { name: 'Turn off link' }));
    await waitFor(() =>
        expect(stopAddLink).toHaveBeenCalledWith('w1', expect.objectContaining({ id: 'b' })),
    );

    await ask();
    server.addLinks = false;
    await act(() => client.refetchQueries({ queryKey: ['capabilities'] }));
    await waitFor(() => expect(screen.queryByText('Turn off this link?')).toBeNull());
    expect(screen.getByText('Trips')).toBeVisible();
});

test('the sheet and a question of an item in a family’s folder go with the folder', async () => {
    server.addLinks = true;
    const folder = {
        groupId: 'holm',
        client: { close() {}, knows: () => false } as never,
        refuseWrite: () => null,
    };
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
        <QueryClientProvider client={client}>
            <Shared />
        </QueryClientProvider>,
    );
    const user = userEvent.setup();
    const opens = [
        ['Who can open', 'Who can open Trips'],
        ['Stop sharing with Ana', 'Stop sharing “Trips”?'],
    ] as const;
    for (const [action, words] of opens) {
        spaces.register('w1', folder);
        await user.click(await screen.findByRole('button', { name: 'More for Trips' }));
        await user.click(await screen.findByRole('menuitem', { name: action }));
        expect(await screen.findByText(words)).toBeVisible();
        act(() => spaces.forget('w1'));
        await waitFor(() => expect(screen.queryByText(words)).toBeNull());
    }
});
