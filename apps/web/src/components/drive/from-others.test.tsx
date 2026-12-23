import type { DriveNode, ShareMount } from '@hushos/drive/client';
import type { NodeIntegrity } from '@hushos/drive/trust';
import { QueryClient, QueryClientProvider, queryOptions } from '@tanstack/react-query';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { useEffect, type ReactNode } from 'react';
import { beforeEach, expect, test, vi } from 'vitest';

/*
 * Home's From others says who shared or added a thing. The server says who each is from, so a name
 * may only be said where that person's signature checked: otherwise a server, or someone in the
 * family, could put another person's name on what they made.
 */
const ME = 'a0000000-0000-4000-8000-000000000001';
const JONAS = 'a0000000-0000-4000-8000-000000000002';
const AT = '2026-12-22T00:00:00.000Z';
const world = vi.hoisted(() => ({
    shares: [] as unknown[],
    added: [] as unknown[],
    /* Whether the family folders' rows are the server's (DriveClient.rowSettled). */
    settled: true,
    /* What an open dialog of the list is about (Info, Versions). */
    about: [] as unknown[],
    closed: vi.fn(),
}));

vi.mock('@/lib/drive/drive', () => ({
    // As the catalogues do it: what the page accepts as someone else's.
    addedByOthers: (madeBy: (node: unknown) => string | null) =>
        world.added
            .filter((node) => madeBy(node) !== null)
            .map((node) => ({ node, at: AT, settled: world.settled })),
    driveKeys: { all: ['drive'], shared: ['shared'] },
    groupOfSpace: () => null,
    familySpaceOf: () => ({ groupId: 'family', family: 'Lindqvist family', folder: 'Household' }),
    formatAgo: () => 'today',
    sharedQueryOptions: queryOptions({
        queryKey: ['shared'],
        queryFn: async () => world.shares,
    }),
    useCataloguesVersion: () => 0,
}));
vi.mock('@/lib/families/families-shell', () => ({
    familyQueryOptions: () =>
        queryOptions({
            queryKey: ['family'],
            queryFn: async () => ({ members: [{ userId: JONAS, name: 'Jonas Berg' }] }),
        }),
}));
vi.mock('@/components/drive/sharing/unverified-mark', () => ({
    UnverifiedMark: () => null,
    useSignerNames: () => ({ userId: ME, checked: { [JONAS]: 'Jonas Berg' } }),
}));
vi.mock('@/components/drive/drive-shell', () => ({
    useDrive: () => ({ userId: ME, rootId: 'root' }),
}));
vi.mock('@tanstack/react-router', () => ({
    Link: ({ children }: { children: ReactNode }) => <span>{children}</span>,
    useNavigate: () => () => {},
}));
vi.mock('@/components/drive/node-actions', () => ({
    NodeContextMenu: () => null,
    NodeMoreMenu: () => null,
}));
vi.mock('@/components/drive/file-mark', () => ({ FileMark: () => null }));
vi.mock('@/components/drive/viewers/preview', () => ({
    Preview: ({ current, onChange }: { current: unknown; onChange: (node: null) => void }) =>
        current ? <button onClick={() => onChange(null)}>Close the viewer</button> : null,
}));
vi.mock('@/components/account/notifications-ask', () => ({ NotificationsAsk: () => null }));
vi.mock('@/lib/drive/everywhere', () => ({ nodeTarget: () => null }));

const { FromOthers, useFromOthers } = await import('./from-others');
const { toast } = await import('@/components/ui/toast');

const layers = vi.fn();
const file = (name: string, more: object = {}) =>
    ({ id: name, workspaceId: 'w', kind: 'file', name, createdAt: AT, ...more }) as DriveNode;
const added = (integrity: Partial<NodeIntegrity> | 'pending' | null) =>
    file('Boat.jpg', {
        metadataSigner: { id: JONAS },
        integrity:
            integrity && integrity !== 'pending' ? { version: null, ...integrity } : integrity,
    });
const share = (more: Partial<ShareMount>) =>
    ({
        id: 'share',
        node: file('Minutes.txt'),
        role: 'viewer',
        createdAt: AT,
        granter: { id: JONAS, name: 'Jonas Berg', email: 'jonas@example.com' },
        family: null,
        fromFamily: null,
        error: null,
        ...more,
    }) as ShareMount;
/* Something shown on every page, so an empty From others is one that was drawn and judged. */
const KNOWN = share({
    id: 'known',
    node: file('Plans.md'),
    granter: { id: 'maya', name: 'Maya' } as never,
});

/* What Home does with the section: its rows are part of the page's selection. */
const selects = vi.fn();
let selectable: string[] = [];
const NOTHING = () => false;
function Page() {
    const others = useFromOthers(true, NOTHING);
    useEffect(() => {
        selectable = others.nodes.map((node) => node.name);
    }, [others.nodes]);
    return (
        <FromOthers
            others={others}
            list={{
                about: world.about as DriveNode[],
                close: world.closed,
                download: () => {},
                openInfo: () => {},
            }}
            now={Date.parse(AT)}
            onLayer={layers}
            selected={new Set()}
            focusShown={NOTHING}
            revealed={false}
            entriesFor={() => []}
            onSelect={selects}
            onToggle={() => {}}
            onOpen={others.setPreviewing}
        />
    );
}

async function show(client = new QueryClient()) {
    render(
        <QueryClientProvider client={client}>
            <Page />
        </QueryClientProvider>,
    );
    await act(async () => {});
    // Maya's own row, whose signature checked, is there with her name.
    expect(await screen.findByTitle('Maya shared this with you')).toBeInTheDocument();
}
/* No name, no initials, no words of his anywhere on the page. */
const saysJonas = () => /jonas|\bJB\b/i.test(document.body.innerHTML);

beforeEach(() => Object.assign(world, { shares: [KNOWN], added: [], about: [], settled: true }));

test.each([
    ['unsigned', { metadata: 'unsigned' }],
    ['signed by someone unknown', { metadata: 'unknown-signer' }],
    ['a signature that fails', { metadata: 'invalid' }],
    ['keys since replaced', { metadata: 'retired-key' }],
    ['sealed again by someone else', { metadata: 'resealed' }],
    ['not checked yet', 'pending'],
    ['never checked', null],
    [
        'locked again, and not bound to what its writer signed',
        {
            metadata: 'verified',
            rekeyed: {
                metadata: { writer: { id: JONAS }, by: null, integrity: 'verified', bound: null },
                version: null,
            },
        },
    ],
] as [string, Partial<NodeIntegrity> | 'pending' | null][])(
    'a family file that is %s names nobody',
    async (_what, integrity) => {
        world.added = [added(integrity)];
        await show();
        expect(saysJonas()).toBe(false);
    },
);

test.each([
    ['couldn’t be opened', { error: 'This share could not be opened.' }],
    [
        'is a family’s whose maker’s record doesn’t hold',
        {
            family: {
                name: 'Lindqvist family',
                sharedBy: { id: JONAS, name: 'Jonas Berg' },
            } as never,
            fromFamily: { family: 'Lindqvist family', sharer: 'Jonas Berg', verified: false },
        },
    ],
] as [string, Partial<ShareMount>][])('a share that %s names nobody', async (_what, more) => {
    world.shares = [KNOWN, share(more)];
    await show();
    // It is still listed: only who it is from is left out.
    expect(screen.getByTitle('Shared with you')).toBeInTheDocument();
    expect(saysJonas()).toBe(false);
});

test('whose signature checked is named, for a share and for a family file', async () => {
    world.shares = [KNOWN, share({})];
    world.added = [added({ metadata: 'verified' })];
    await show();
    expect(screen.getByTitle('Jonas shared this with you')).toBeInTheDocument();
    expect(screen.getByTitle('Jonas added it to Household')).toBeInTheDocument();
});

/* Home rests its own shortcuts meanwhile: Delete in the viewer would trash the tile picked behind it. */
test('the page is told while a shared file is open over it, and once it is closed', async () => {
    layers.mockClear();
    await show();
    fireEvent.click(screen.getByRole('button', { name: 'Plans.md' }));
    expect(layers).toHaveBeenLastCalledWith(true);
    fireEvent.click(screen.getByRole('button', { name: 'Close the viewer' }));
    expect(layers).toHaveBeenLastCalledWith(false);
});

/* The last share takes the whole section with it: the viewer once went without a word. */
test.each([
    ['the only one', []],
    ['one of several', [share({})]],
])('a file open from a share that ends, %s, closes and says so once', async (_what, left) => {
    const client = new QueryClient();
    const said = vi.spyOn(toast, 'add');
    world.shares = [KNOWN, ...left];
    await show(client);
    fireEvent.click(screen.getByRole('button', { name: 'Plans.md' }));
    world.shares = left;
    await act(async () => {
        await client.refetchQueries({ queryKey: ['shared'] });
        await new Promise((done) => setTimeout(done));
    });
    expect(screen.queryByRole('button', { name: 'Close the viewer' })).toBeNull();
    expect(said.mock.calls).toEqual([[{ title: '“Plans.md” is no longer shared with you.' }]]);
    said.mockRestore();
});

test('a dialog over a file whose share ends closes too, and says so', async () => {
    const client = new QueryClient();
    const said = vi.spyOn(toast, 'add');
    world.about = [KNOWN.node];
    await show(client);
    world.closed.mockClear();
    world.shares = [];
    await act(async () => {
        await client.refetchQueries({ queryKey: ['shared'] });
        await new Promise((done) => setTimeout(done));
    });
    expect(world.closed).toHaveBeenCalled();
    expect(said).toHaveBeenCalledWith({ title: '“Plans.md” is no longer shared with you.' });
    said.mockRestore();
});

test('a share that didn’t open and a row the server has yet to settle can’t be selected', async () => {
    world.shares = [KNOWN, share({ error: 'This share could not be opened.' })];
    world.added = [added({ metadata: 'verified' })];
    world.settled = false;
    await show();
    expect(selectable).toEqual(['Plans.md']);
    // Nothing to tick, and nothing the page's box or a press finds it by.
    expect(screen.queryByRole('checkbox', { name: 'Select Minutes.txt' })).toBeNull();
    expect(document.querySelector('[data-from-others="Minutes.txt"]')).not.toHaveAttribute(
        'data-node-id',
    );
    expect(document.querySelector('[data-from-others="Boat.jpg"]')).toHaveAttribute('inert');
});

test('a shared file’s name opens it, and with a modifier selects it', async () => {
    await show();
    fireEvent.click(screen.getByRole('button', { name: 'Plans.md' }), { metaKey: true });
    expect(selects).toHaveBeenCalledWith('Plans.md', expect.objectContaining({ metaKey: true }));
    expect(screen.queryByRole('button', { name: 'Close the viewer' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Plans.md' }));
    expect(screen.getByRole('button', { name: 'Close the viewer' })).toBeInTheDocument();
});
