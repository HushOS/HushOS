import type { DriveNode } from '@hushos/drive/client';
import {
    QueryClient,
    QueryClientProvider,
    onlineManager,
    queryOptions,
} from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, test, vi } from 'vitest';

/*
 * Who can open an item in a family folder (docs/family-sharing-design.md 5):
 * a share or link on a folder above the item reaches it, so Info lists it; a
 * link past its end date opens nothing, so it isn't "Anyone with the link".
 * The server stands in through the folder's client; the listing query's shape
 * is the app's.
 */

const WS = 'f0f0f0f0-0000-4000-8000-000000000001';
const node = (id: string, name: string, parentId: string | null) =>
    ({ id, name, parentId, workspaceId: WS, kind: id === 'file' ? 'file' : 'folder' }) as DriveNode;
const top = node('top', 'Family files', null);
const taxes = node('taxes', 'Taxes', 'top');
const file = node('file', 'Return.pdf', 'taxes');
const DAY = 86_400_000;

const grants = vi.hoisted(() => ({
    shares: {} as Record<string, unknown[]>,
    links: {} as Record<string, unknown[]>,
    /* A folder's links that let people add files, and what they have to undo. */
    adding: [] as unknown[],
    undo: [] as unknown[],
    /* Whether the server has such links at all. */
    offered: true,
    /* Why the folder can't be changed on this device, and whether this person manages the family. */
    // `undefined` while the family hasn't been checked here yet.
    refused: null as string | null | undefined,
    manager: true,
    /* Items whose shares the server fails to send, this many times more. */
    failShares: {} as Record<string, number>,
    behind: true,
}));
vi.mock('@/lib/drive/drive', () => {
    const client = {
        listFolder: async (id: string) => {
            if (id !== 'taxes') throw new Error('not listed');
            return { folder: taxes, ancestors: [top], children: [file] };
        },
        nodeShares: async (at: DriveNode) => {
            if ((grants.failShares[at.id] ?? 0) > 0) {
                grants.failShares[at.id]!--;
                throw new Error('HushOS couldn’t do that just now.');
            }
            return grants.shares[at.id] ?? [];
        },
        nodeLinks: async (at: DriveNode) => grants.links[at.id] ?? [],
        addLinks: async () => ({ links: grants.adding, undo: grants.undo }),
        addLinkTitles: async () => [],
        // The write gate: behind until somebody waited for the feed.
        awaitFeed: async () => {
            await new Promise<void>((resolve) => setTimeout(resolve));
            grants.behind = false;
        },
        stopAddLink: async (_workspace: string, { id: linkId }: { id: string }) => {
            if (grants.behind) throw new Error('Still catching up.');
            grants.adding = grants.adding.filter((link) => (link as { id: string }).id !== linkId);
        },
        undoAddLink: async (_workspace: string, { linkId }: { linkId: string }) => {
            grants.undo = grants.undo.filter(
                (undo) => (undo as { linkId: string }).linkId !== linkId,
            );
            return { trashed: 0, deleted: 2 };
        },
    };
    return {
        clientFor: () => client,
        refusedIn: () =>
            grants.refused === undefined ? 'Still checking this family.' : grants.refused,
        onSpacesChanged: () => () => {},
        driveKeys: { all: ['drive'], mine: ['drive', 'mine'] },
        driveError: (error: Error) => error.message,
        displayName: (at: DriveNode) => at.name,
        groupOfSpace: () => 'the-lees',
        formatDay: () => '3 Dec',
        formatWhen: () => '3 Dec',
        formatTime: (iso: string) => iso.slice(11, 16),
        folderQueryOptions: (folderId: string) =>
            queryOptions({
                queryKey: ['drive', 'folder', folderId],
                queryFn: () => client.listFolder(folderId),
            }),
    };
});

vi.mock('@/lib/families/families-shell', () => ({
    capabilitiesQueryOptions: queryOptions({
        queryKey: ['capabilities'],
        queryFn: async () => ({ addLinks: grants.offered }),
    }),
    familyQueryOptions: () => queryOptions({ queryKey: ['family'], queryFn: async () => null }),
    canManage: () => false,
}));
vi.mock('@/lib/billing/queries', () => ({
    storageQueryOptions: queryOptions({ queryKey: ['storage'], queryFn: async () => null }),
}));
vi.mock('@/lib/platform/sounds', () => ({ cue: vi.fn() }));
vi.mock('@/components/drive/drive-shell', () => ({
    useDrive: () => ({ userId: 'sam', workspaceId: 'sams-own' }),
}));
vi.mock('@/components/drive/family-area', () => ({
    useFamilyArea: () => ({ manager: grants.manager, members: { ana: { name: 'Ana Ruiz' } } }),
}));

const { FamilyAccess } = await import('./family-access');

function show(at = file, onShare?: () => void) {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
        <QueryClientProvider client={client}>
            <FamilyAccess node={at} family="The Lees" {...(onShare ? { onShare } : {})} />
        </QueryClientProvider>,
    );
    return client;
}
/* A live link as the server lists it for Sam: with the maker's part only where it is Sam's own. */
const live = (id: string, madeById: string) => ({
    id,
    nodeId: 'taxes',
    madeById,
    hasPassword: false,
    spaceLimit: null,
    expiresAt: '2027-01-22T00:00:00.000Z',
    useCount: 0,
    lastUsedAt: null,
    createdAt: '2026-12-01T00:00:00.000Z',
    maker: madeById === 'sam' ? { files: 0, bytes: '0', waiting: 0 } : null,
});
const lines = () => screen.getAllByRole('listitem').map((item) => item.textContent);

afterEach(() => {
    cleanup();
    Object.assign(grants, {
        shares: {},
        links: {},
        adding: [],
        undo: [],
        offered: true,
        refused: null,
        manager: true,
    });
});

describe('who can open a family folder’s item', () => {
    test('counts a share on a folder above it, and leaves out a link that has ended', async () => {
        grants.shares = {
            taxes: [{ id: 's1', grantee: { id: 'ana', name: 'Ana Ruiz' }, role: 'viewer' }],
        };
        grants.links = {
            top: [{ id: 'l1', expiresAt: new Date(Date.now() - DAY).toISOString() }],
        };
        show();
        await waitFor(() =>
            expect(lines()).toEqual(['Everyone in The Lees', 'Ana Ruiz, through “Taxes”']),
        );
    });

    test('a link above it that hasn’t ended is anyone with the link', async () => {
        grants.shares = {};
        grants.links = {
            top: [{ id: 'l1', expiresAt: new Date(Date.now() + DAY).toISOString() }],
        };
        show();
        await waitFor(() =>
            expect(lines()).toEqual(['Everyone in The Lees', 'Anyone with the link']),
        );
    });

    test('a folder above it whose shares didn’t load says so, and Try again fills them in', async () => {
        grants.shares = {
            taxes: [{ id: 's1', grantee: { id: 'ana', name: 'Ana Ruiz' }, role: 'viewer' }],
        };
        grants.links = {};
        grants.failShares = { taxes: 1 };
        show();
        expect(await screen.findByRole('alert')).toHaveTextContent(
            'Couldn’t load everyone who can open this.',
        );
        await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
        await waitFor(() =>
            expect(lines()).toEqual(['Everyone in The Lees', 'Ana Ruiz, through “Taxes”']),
        );
        expect(screen.queryByRole('alert')).toBeNull();
    });

    test('offline, it says who can open isn’t all there rather than the family alone', async () => {
        grants.shares = {
            taxes: [{ id: 's1', grantee: { id: 'ana', name: 'Ana Ruiz' }, role: 'viewer' }],
        };
        grants.links = {};
        onlineManager.setOnline(false);
        try {
            show();
            expect(await screen.findByRole('alert')).toHaveTextContent(
                'Couldn’t load everyone who can open this.',
            );
        } finally {
            onlineManager.setOnline(true);
        }
        await waitFor(() =>
            expect(lines()).toEqual(['Everyone in The Lees', 'Ana Ruiz, through “Taxes”']),
        );
    });

    // What the server says of links a family's setting ended: all at one moment, and nothing of when
    // they were made (add-links.db.test.ts).
    const ended = (linkId: string, madeById: string) => ({
        linkId,
        madeById,
        endedAt: '2026-12-20T09:00:00.000Z',
        since: null,
        files: 0,
        changed: 0,
        waiting: 2,
        waitingUntil: '2026-12-19T09:00:00.000Z',
    });

    test('links that ended with the family’s sharing are still undone where there is no Share, each told apart', async () => {
        grants.undo = [ended('one', 'sam'), ended('two', 'sam'), ended('three', 'ana')];
        const user = userEvent.setup();
        show(taxes);
        await user.click(await screen.findByRole('button', { name: 'Manage links' }));
        const rows = await screen.findAllByRole('listitem');
        expect(rows.map((row) => row.textContent)).toEqual([
            expect.stringMatching(/^Link 1 ended.*made by you/),
            expect.stringMatching(/^Link 2 ended.*made by you/),
            expect.stringMatching(/^Link ended.*made by Ana Ruiz/),
        ]);
        await user.click(screen.getAllByRole('button', { name: 'Undo its changes' })[1]!);
        // The question says which one, too.
        expect(await screen.findByText('Undo what link 2 did?')).toBeVisible();
        expect(await screen.findByText(/made by you\. Undo deletes 2/)).toBeVisible();
        await user.click(await screen.findByRole('button', { name: 'Undo' }));
        // The other of theirs is the only one of its kind now, and needs no number.
        await waitFor(() => expect(screen.queryByText('Link 1 ended')).toBeNull());
        expect(await screen.findAllByText('Link ended')).toHaveLength(2);
        expect(grants.undo).toMatchObject([{ linkId: 'one' }, { linkId: 'three' }]);
    });

    test('nothing is undone in a folder this device may not change, and a link is still turned off', async () => {
        grants.undo = [{ ...ended('one', 'sam'), endedAt: null }];
        grants.adding = [live('one', 'sam')];
        grants.refused = 'This folder is read only here.';
        const user = userEvent.setup();
        show(taxes);
        await user.click(await screen.findByRole('button', { name: 'Manage links' }));
        await user.click(await screen.findByRole('button', { name: 'Turn off' }));
        expect(await screen.findByText(/This folder is read only here\./)).toBeVisible();
        const both = screen.getByRole('button', { name: 'Turn off and undo' });
        expect(both).toBeDisabled();
        fireEvent.click(both);
        await user.click(screen.getByRole('button', { name: 'Turn off link' }));
        await waitFor(() => expect(grants.adding).toEqual([]));
        expect(grants.undo).toHaveLength(1);
    });

    test.each([
        ['it may not be changed any more', 'Use Check again on the folder, then try again.'],
        ['its family isn’t known here any more', undefined],
    ])('%s between the question and the press: nothing is sent', async (_why, refused) => {
        grants.undo = [ended('one', 'sam')];
        const user = userEvent.setup();
        show(taxes);
        await user.click(await screen.findByRole('button', { name: 'Manage links' }));
        await user.click(await screen.findByRole('button', { name: 'Undo its changes' }));
        await screen.findByText(/Undo deletes 2/);
        grants.refused = refused;
        await user.click(screen.getByRole('button', { name: 'Undo' }));
        await screen.findByRole('button', { name: 'Undo its changes' });
        expect(grants.undo).toHaveLength(1);
    });

    test('switched off meanwhile, an open question goes', async () => {
        grants.adding = [live('one', 'sam')];
        const user = userEvent.setup();
        const client = show(taxes);
        await user.click(await screen.findByRole('button', { name: 'Manage links' }));
        await user.click(await screen.findByRole('button', { name: 'Turn off' }));
        expect(await screen.findByText('Turn off this link?')).toBeVisible();
        grants.offered = false;
        await client.refetchQueries({ queryKey: ['capabilities'] });
        await waitFor(() => expect(screen.queryByText('Turn off this link?')).toBeNull());
        expect(screen.queryByRole('button', { name: 'Manage links' })).toBeNull();
    });

    test('every member sees a manager’s link, and only its maker or a manager acts on it', async () => {
        grants.manager = false;
        grants.adding = [live('theirs', 'ana')];
        const user = userEvent.setup();
        show(taxes);
        await user.click(await screen.findByRole('button', { name: 'See links' }));
        expect(await screen.findByText(/made by Ana Ruiz/i)).toBeVisible();
        expect(screen.queryByRole('button', { name: 'Turn off' })).toBeNull();
        cleanup();
        grants.manager = true;
        show(taxes);
        await user.click(await screen.findByRole('button', { name: 'Manage links' }));
        expect(await screen.findByRole('button', { name: 'Turn off' })).toBeEnabled();
    });
});
