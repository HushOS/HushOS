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
    };
    return {
        clientFor: () => client,
        driveKeys: { all: ['drive'] },
        folderQueryOptions: (folderId: string) =>
            queryOptions({
                queryKey: ['drive', 'folder', folderId],
                queryFn: () => client.listFolder(folderId),
            }),
    };
});

const { FamilyAccess } = await import('./family-access');

function show() {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
        <QueryClientProvider client={client}>
            <FamilyAccess node={file} family="The Lees" />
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
});
