import { DriveApiError } from '@hushos/drive/api';
import type { DriveNode, ShareMount } from '@hushos/drive/client';
import { QueryClient, QueryClientProvider, queryOptions } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { beforeEach, expect, test, vi } from 'vitest';

/*
 * A folder somebody shares closes when the share ends, and only then: closed for a lost connection
 * it would throw someone out of their work, and left open it shows names that are no longer theirs.
 */
const world = vi.hoisted(() => ({ list: async (): Promise<unknown[]> => [] }));
vi.mock('@/lib/drive/drive', () => ({
    driveKeys: { all: ['drive'], shared: ['drive', 'shared'] },
    sharedQueryOptions: queryOptions({
        queryKey: ['drive', 'shared'],
        queryFn: () => world.list(),
        retry: false,
    }),
}));

const { forgetShared, useSharedFolder } = await import('./share-ended');

const folder = (id: string, workspaceId = 'sam') =>
    ({ id, workspaceId, kind: 'folder', name: id }) as DriveNode;
const share = (id: string, workspaceId = 'sam') =>
    ({ workspaceId, node: { id }, role: 'viewer' }) as unknown as ShareMount;
const PATH = [folder('Workshop'), folder('Bills')];

let client: QueryClient;
beforeEach(() => {
    client = new QueryClient();
});
const answers = (...shares: ShareMount[]) => (world.list = async () => shares);
/* Asked again, and the page drawn with what came of it (the query tells it a moment later). */
const again = () =>
    act(async () => {
        await client.refetchQueries({ queryKey: ['drive', 'shared'] });
        await new Promise((done) => setTimeout(done));
    });

/* The folder open, as the page has it. */
function open(path = PATH) {
    const page = renderHook(({ error }) => useSharedFolder(path, error), {
        initialProps: { error: null as unknown },
        wrapper: ({ children }: { children: ReactNode }) => (
            <QueryClientProvider client={client}>{children}</QueryClientProvider>
        ),
    });
    const now = () => ({ ended: page.result.current.ended, lost: page.result.current.lost });
    return { ...page, now };
}
const STAYS = { ended: false, lost: false };

test('a folder inside a share ends with it, once the server’s list no longer holds the share', async () => {
    answers(share('Workshop'));
    const page = open();
    await waitFor(() => expect(page.result.current.roles.folder).toBe('viewer'));
    expect(page.now()).toEqual(STAYS);
    // Another share of the same drive stands: it doesn't cover this folder.
    answers(share('Photos'));
    await again();
    expect(page.now()).toEqual({ ended: true, lost: true });
});

test.each([
    ['no connection', new TypeError('Failed to fetch')],
    ['a server error', new DriveApiError('Try again.', 'unavailable', 503)],
    ['a proxy’s own page', new DriveApiError('Not Found', 'unavailable', 404)],
])('%s ends nothing, on the list of shares or on the folder', async (_what, failure) => {
    answers(share('Workshop'));
    const page = open();
    await waitFor(() => expect(page.result.current.roles.folder).toBe('viewer'));
    world.list = async () => {
        throw failure;
    };
    await again();
    page.rerender({ error: failure });
    expect(client.getQueryState(['drive', 'shared'])?.status).toBe('error');
    expect(page.now()).toEqual(STAYS);
});

test('a list from before the folder was shared doesn’t close it', async () => {
    answers(share('Photos'));
    const page = open();
    await waitFor(() => expect(page.result.current.mounts).toHaveLength(1));
    expect(page.now()).toEqual(STAYS);
    answers(share('Photos'), share('Workshop'));
    await again();
    expect(page.now()).toEqual(STAYS);
});

test('a folder taken out of a share that goes on is no longer drawn, but isn’t called ended', async () => {
    answers(share('Workshop'));
    const page = open();
    await waitFor(() => expect(page.result.current.roles.folder).toBe('viewer'));
    page.rerender({ error: new DriveApiError('This item no longer exists.', 'not-found', 404) });
    expect(page.now()).toEqual({ ended: false, lost: true });
});

test('one’s own folder asks for no shares, and its missing folder isn’t a share’s', () => {
    world.list = vi.fn(async () => []);
    const page = open([]);
    page.rerender({ error: new DriveApiError('This item no longer exists.', 'not-found', 404) });
    expect(page.now()).toEqual(STAYS);
    expect(world.list).not.toHaveBeenCalled();
});

test('what was listed from an ended share is let go of, and nothing else', () => {
    const list = (id: string, ancestors: DriveNode[], workspaceId = 'sam') =>
        client.setQueryData(['drive', 'folder', id], {
            folder: folder(id, workspaceId),
            ancestors,
            children: [],
        });
    list('Workshop', []);
    list('Bills', [folder('Workshop')]);
    list('Lisbon', [folder('Photos')]);
    list('My files', [], 'me');
    client.setQueryData(['drive', 'shared'], [share('Photos')]);
    forgetShared(client, 'sam');
    const kept = client.getQueriesData({ queryKey: ['drive', 'folder'] }).map(([key]) => key[2]);
    expect(kept).toEqual(['Lisbon', 'My files']);
});
