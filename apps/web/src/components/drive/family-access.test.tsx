import type { DriveNode } from '@hushos/drive/client';
import {
    QueryClient,
    QueryClientProvider,
    onlineManager,
    queryOptions,
} from '@tanstack/react-query';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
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
    /* What a folder's links that let people add files have to undo. */
    undo: [] as unknown[],
    /* Items whose shares the server fails to send, this many times more. */
    failShares: {} as Record<string, number>,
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
        addLinks: async () => ({ links: [], undo: grants.undo }),
        addLinkTitles: async () => [],
        undoAddLink: async (_workspace: string, linkId: string) => {
            grants.undo = grants.undo.filter(
                (undo) => (undo as { linkId: string }).linkId !== linkId,
            );
            return { trashed: 0, deleted: 2 };
        },
    };
    return {
        clientFor: () => client,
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
        queryFn: async () => ({ addLinks: true }),
    }),
}));
vi.mock('@/lib/billing/queries', () => ({
    storageQueryOptions: queryOptions({ queryKey: ['storage'], queryFn: async () => null }),
}));
vi.mock('@/lib/platform/sounds', () => ({ cue: vi.fn() }));
vi.mock('@/components/drive/drive-shell', () => ({ useDrive: () => ({ userId: 'sam' }) }));
vi.mock('@/components/drive/family-area', () => ({
    useFamilyArea: () => ({ manager: true, members: { ana: { name: 'Ana Ruiz' } } }),
}));

const { FamilyAccess } = await import('./family-access');

function show(at = file, onShare?: () => void) {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
        <QueryClientProvider client={client}>
            <FamilyAccess node={at} family="The Lees" {...(onShare ? { onShare } : {})} />
        </QueryClientProvider>,
    );
}
const lines = () => screen.getAllByRole('listitem').map((item) => item.textContent);

afterEach(cleanup);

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

    test('links that ended with the family’s sharing are still undone where there is no Share, each told apart', async () => {
        grants.shares = {};
        grants.links = {};
        // All of them end at the one moment the setting changes.
        const ended = (linkId: string, madeById: string, createdAt: string) => ({
            linkId,
            madeById,
            createdAt,
            endedAt: '2026-12-20T09:00:00Z',
            files: 0,
            changed: 0,
            waiting: 2,
            waitingUntil: '2026-12-19T09:00:00Z',
        });
        grants.undo = [
            ended('one', 'sam', '2026-12-03T10:22:00Z'),
            ended('two', 'sam', '2026-12-03T11:40:00Z'),
            ended('three', 'ana', '2026-12-03T12:00:00Z'),
        ];
        const user = userEvent.setup();
        show(taxes);
        await user.click(await screen.findByRole('button', { name: 'Manage links' }));
        const rows = await screen.findAllByRole('listitem');
        expect(rows.map((row) => row.textContent)).toEqual([
            expect.stringContaining('made 3 Dec, 10:22 by you'),
            expect.stringContaining('made 3 Dec, 11:40 by you'),
            expect.stringContaining('made by Ana Ruiz'),
        ]);
        await user.click(screen.getAllByRole('button', { name: 'Undo its changes' })[1]!);
        // The question says which one, too.
        expect(await screen.findByText(/made 3 Dec, 11:40 by you\. Undo deletes 2/)).toBeVisible();
        await user.click(await screen.findByRole('button', { name: 'Undo' }));
        // The other of theirs is the only one of its kind now, and needs no date.
        expect(await screen.findByText(/made by you/)).toBeVisible();
        expect(grants.undo).toMatchObject([{ linkId: 'one' }, { linkId: 'three' }]);
    });
});
