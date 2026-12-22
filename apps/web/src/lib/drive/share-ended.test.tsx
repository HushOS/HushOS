import { DriveApiError } from '@hushos/drive/api';
import type { DriveNode, ShareMount } from '@hushos/drive/client';
import { QueryClient, QueryClientProvider, queryOptions, useQuery } from '@tanstack/react-query';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

/*
 * A folder somebody shares closes when the share ends, and only then: closed for a lost connection
 * it would throw someone out of their work, and left open it shows names that are no longer theirs.
 */
const world = vi.hoisted(() => ({
    list: async (): Promise<unknown[]> => [],
    listing: async (): Promise<unknown> => null,
    versions: async (): Promise<unknown> => [],
}));
vi.mock('@/lib/drive/drive', () => ({
    clientFor: () => ({ versionsNow: () => world.versions(), listFolder: () => world.listing() }),
    driveClient: {},
    driveKeys: { all: ['drive'], shared: ['drive', 'shared'] },
    groupOfSpace: (workspaceId: string) => (workspaceId === 'family' ? 'lindqvist' : null),
    sharedQueryOptions: queryOptions({
        queryKey: ['drive', 'shared'],
        queryFn: () => world.list(),
        retry: false,
    }),
}));

const { useClosesWithShare, useSharedFolder } = await import('./share-ended');
const { useChangeFeed } = await import('./feed');
const { toast } = await import('@/components/ui/toast');

const node = (id: string, workspaceId = 'sam', kind = 'folder') =>
    ({ id, workspaceId, kind, name: id }) as DriveNode;
const share = (id: string, workspaceId = 'sam') =>
    ({ workspaceId, node: { id, workspaceId }, role: 'viewer' }) as unknown as ShareMount;
/* A folder as the server serves it: its path cut at the nearest share. */
const listing = (id: string, above: string[] = [], workspaceId = 'sam') => ({
    folder: node(id, workspaceId),
    ancestors: above.map((each) => node(each, workspaceId)),
    children: [],
});
const NO = new DriveApiError('This item no longer exists.', 'not-found', 404);
const DOWN = new DriveApiError('Try again.', 'unavailable', 503);
const fails = (error: Error) => async () => {
    throw error;
};

let client: QueryClient;
beforeEach(() => {
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
});
afterEach(cleanup);
const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
);
const answers = (...shares: ShareMount[]) => (world.list = async () => shares);
const serves = (...args: Parameters<typeof listing>) =>
    (world.listing = async () => listing(...args));
/* Drawn with what came of it (the query tells its page a moment later). */
const settle = () =>
    act(async () => {
        await new Promise((done) => setTimeout(done, 20));
    });
const again = async (...key: string[]) => {
    await act(async () => {
        await client.refetchQueries({ queryKey: ['drive', ...key] });
    });
    await settle();
};

/* The folder Bills open, as its page has it. */
async function open() {
    // Once told that it ended the page is left, whatever it learns a moment later.
    let left = false;
    const page = renderHook(
        () => {
            const query = useQuery({
                queryKey: ['drive', 'folder', 'Bills'],
                queryFn: () => world.listing() as Promise<ReturnType<typeof listing>>,
                staleTime: Infinity,
            });
            const { data } = query;
            const standing = useSharedFolder(
                data?.folder.workspaceId === 'sam' ? [...data.ancestors, data.folder] : NONE,
                query as never,
            );
            left ||= standing.ended;
            return { known: data !== undefined, ...standing };
        },
        { wrapper },
    );
    await waitFor(() => expect(page.result.current.known).toBe(true));
    await settle();
    const now = () => ({ ended: left, lost: page.result.current.lost });
    return Object.assign(now, { role: () => page.result.current.roles.folder });
}
const NONE: DriveNode[] = [];
const STAYS = { ended: false, lost: false };
const ENDED = { ended: true, lost: true };

test('a folder inside a share ends with it, once the server’s list no longer holds the share', async () => {
    answers(share('Workshop'));
    serves('Bills', ['Workshop']);
    const now = await open();
    expect(now()).toEqual(STAYS);
    answers();
    world.listing = fails(DOWN);
    await again('shared');
    expect(now()).toEqual(ENDED);
});

test.each([
    ['no connection', new TypeError('Failed to fetch')],
    ['a server error', DOWN],
    ['a proxy’s own page', new DriveApiError('Not Found', 'unavailable', 404)],
])('%s ends nothing, on the list of shares or on the folder', async (_what, failure) => {
    answers(share('Workshop'));
    serves('Bills', ['Workshop']);
    const now = await open();
    world.list = fails(failure);
    world.listing = fails(failure);
    await again('shared');
    await again('folder');
    expect(now()).toEqual(STAYS);
});

test('a list from before the folder was shared doesn’t close it', async () => {
    answers();
    serves('Bills', ['Workshop']);
    const now = await open();
    expect(now()).toEqual(STAYS);
    answers(share('Workshop'));
    await again('shared');
    expect(now()).toEqual(STAYS);
});

/* The server cuts the path at the nearest share, so the page can't see that Workshop still covers it. */
test('a folder whose own share ends stays open through the folder above it', async () => {
    answers(share('Bills'), share('Workshop'));
    serves('Bills');
    const now = await open();
    answers(share('Workshop'));
    serves('Bills', ['Workshop']);
    await again('shared');
    expect(now()).toEqual(STAYS);
    expect(now.role()).toBe('viewer');
    // And ends with that one.
    answers();
    await again('shared');
    expect(now()).toEqual(ENDED);
});

test('with something else of the drive still shared, only the server’s no ends a folder', async () => {
    answers(share('Bills'), share('Photos'));
    serves('Bills');
    const now = await open();
    answers(share('Photos'));
    world.listing = fails(DOWN);
    await again('shared');
    expect(now()).toEqual(STAYS);
    world.listing = fails(NO);
    await again('folder');
    expect(now()).toEqual(ENDED);
});

test('a folder moved out of a share that goes on stays closed until the server serves it again', async () => {
    answers(share('Workshop'));
    serves('Bills', ['Workshop']);
    const now = await open();
    world.listing = fails(NO);
    await again('folder');
    expect(now()).toEqual({ ended: false, lost: true });
    // Try again, and nothing answers.
    world.listing = fails(DOWN);
    await again('folder');
    expect(now()).toEqual({ ended: false, lost: true });
    serves('Bills', ['Workshop']);
    await again('folder');
    expect(now()).toEqual(STAYS);
});

test('one’s own folder asks for no shares, and its missing folder isn’t a share’s', async () => {
    world.list = vi.fn(async () => []);
    serves('Bills', [], 'me');
    const now = await open();
    world.listing = fails(NO);
    await again('folder');
    expect(now()).toEqual(STAYS);
    expect(world.list).not.toHaveBeenCalled();
});

/* Visited, then left for another page: its names would be drawn again on the way back. */
test('a share ending while its folders aren’t on screen lets go of what they listed, and of nothing else', async () => {
    const kept = () =>
        client.getQueriesData({ queryKey: ['drive', 'folder'] }).map(([key]) => key[2]);
    for (const each of [
        listing('Workshop'),
        listing('Bills', ['Workshop']),
        listing('Lisbon', ['Photos']),
        listing('My files', [], 'me'),
        listing('Household', [], 'family'),
    ])
        client.setQueryData(['drive', 'folder', each.folder.id], each);
    answers(share('Workshop'), share('Photos'));
    renderHook(() => useChangeFeed('me', 0), { wrapper });
    await settle();
    expect(kept()).toHaveLength(5);
    world.list = fails(DOWN);
    await again('shared');
    expect(kept()).toHaveLength(5);
    answers(share('Photos'));
    await again('shared');
    expect(kept()).toEqual(['Lisbon', 'My files', 'Household']);
});

/* A file open over the list of shares, in the viewer or a dialog. */
test.each([
    ['nothing else of the drive is shared', [], DOWN, true],
    ['the server says no', [share('Photos')], NO, true],
    ['a shared folder still holds it', [share('Workshop')], null, false],
    ['the server can’t say', [share('Photos')], DOWN, false],
])('a file whose own share ends, and %s', async (_what, left, answer, closes) => {
    const close = vi.fn();
    const said = vi.spyOn(toast, 'add').mockReturnValue('');
    const files = [node('Letter.txt', 'sam', 'file')];
    answers(share('Letter.txt'), ...left);
    renderHook(() => useClosesWithShare(files, close), { wrapper });
    await settle();
    expect(close).not.toHaveBeenCalled();
    answers(...left);
    world.versions = answer ? fails(answer) : async () => [];
    await again('shared');
    await settle();
    expect(close.mock.calls.length > 0).toBe(closes);
    expect(said.mock.calls.length > 0).toBe(closes);
    said.mockRestore();
});
