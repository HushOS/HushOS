import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, renderHook } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

/*
 * Where the poll of a drive's changes begins and goes on from. From too early it reads the whole history again
 * on every visit; from too late a folder on screen quietly stays as it was.
 */
const world = vi.hoisted(() => ({
    /* Every change each drive's server has, by its number: the folder it is in. */
    drives: {} as Record<string, { changeSeq: number; parentId: string }[]>,
    asked: [] as string[],
}));
const PAGE = 3;
vi.mock('@/lib/drive/drive', () => ({
    driveClient: {
        changesSince: async (workspaceId: string, since: number) => {
            world.asked.push(`${workspaceId} ${since}`);
            const later = world.drives[workspaceId]!.filter((change) => change.changeSeq > since);
            const changes = later.slice(0, PAGE);
            return {
                changes: changes.map(({ changeSeq, parentId }) => ({
                    kind: 'node',
                    changeSeq,
                    node: { id: `file-${changeSeq}`, kind: 'file', parentId, trashedAt: null },
                })),
                nextCursor: changes.at(-1)?.changeSeq ?? since,
                hasMore: later.length > PAGE,
                head: world.drives[workspaceId]!.at(-1)?.changeSeq ?? 0,
            };
        },
    },
    driveKeys: {
        all: ['drive'],
        shared: ['drive', 'shared'],
        mine: ['drive', 'mine'],
        trash: ['drive', 'trash'],
        folder: (id: string) => ['drive', 'folder', id],
    },
    sharedQueryOptions: { queryKey: ['drive', 'shared'], queryFn: async () => [] },
}));
vi.mock('@/lib/drive/owed-photos', () => ({ payOwedPhotos: async () => {} }));
vi.mock('@/lib/drive/restored', () => ({ restoredSeen: () => {} }));
vi.mock('@/lib/drive/share-ended', () => ({ forgetUnshared: () => {} }));
vi.mock('@/lib/auth/auth-view', () => ({ isLeaving: () => false }));
const { FEED_INTERVAL_MS, useChangeFeed } = await import('./feed');

let client: QueryClient;
let visible: DocumentVisibilityState;
const change = (drive: string, parentId: string) =>
    (world.drives[drive] ??= []).push({
        changeSeq: (world.drives[drive].at(-1)?.changeSeq ?? 0) + 1,
        parentId,
    });
/* The folders whose listings were marked to be read again. */
const FOLDERS = ['Taxes', 'Trips'];
const stale = () =>
    FOLDERS.filter((id) => client.getQueryState(['drive', 'folder', id])!.isInvalidated);
const listed = () => {
    for (const id of FOLDERS) client.setQueryData(['drive', 'folder', id], []);
};
const ticks = (count: number) =>
    act(async () => {
        await vi.advanceTimersByTimeAsync(count * FEED_INTERVAL_MS + 100);
    });

type Opened = { drive: string | null; at: number };
const shell = () =>
    renderHook(({ drive, at }: Opened) => useChangeFeed(drive, at), {
        // As the shell first draws: the drive is still opening.
        initialProps: { drive: null, at: 0 } as Opened,
        wrapper: ({ children }: { children: ReactNode }) => (
            <QueryClientProvider client={client}>{children}</QueryClientProvider>
        ),
    });
beforeEach(() => {
    vi.useFakeTimers();
    client = new QueryClient({ defaultOptions: { queries: { gcTime: Infinity } } });
    visible = 'visible';
    vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visible);
    world.asked = [];
    world.drives = {};
    for (let n = 0; n < 40; n++) change('mine', 'Taxes');
    listed();
});
afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
});

test('nothing is polled until the drive is open, and then from the change it was opened at', async () => {
    const { rerender } = shell();
    await ticks(3);
    expect(world.asked).toEqual([]);
    rerender({ drive: 'mine', at: 40 });
    // Made after the drive was opened, and before the first poll.
    change('mine', 'Trips');
    await ticks(2);
    expect(world.asked).toEqual(['mine 40', 'mine 41']);
    expect(stale()).toEqual(['Trips']);
});

test('a drive drawn from an older copy has every change since that copy', async () => {
    const { rerender } = shell();
    rerender({ drive: 'mine', at: 35 });
    await ticks(1);
    expect(world.asked).toEqual(['mine 35', 'mine 38']);
    expect(stale()).toEqual(['Taxes']);
});

test('the same drive opened again goes on from where it was read to, so nothing made meanwhile is missed', async () => {
    const { rerender } = shell();
    rerender({ drive: 'mine', at: 40 });
    await ticks(1);
    // Refused, and served again: what was listed before is still on screen.
    rerender({ drive: null, at: 0 });
    change('mine', 'Trips');
    await ticks(3);
    expect(world.asked).toEqual(['mine 40']);
    rerender({ drive: 'mine', at: 41 });
    await ticks(1);
    expect(world.asked).toEqual(['mine 40', 'mine 40']);
    expect(stale()).toEqual(['Trips']);
    // Its number alone moving on asks for nothing twice, and skips nothing.
    change('mine', 'Taxes');
    rerender({ drive: 'mine', at: 42 });
    await ticks(1);
    expect(world.asked.at(-1)).toBe('mine 41');
    expect(stale()).toEqual(FOLDERS);
});

test('another drive begins at its own number', async () => {
    const { rerender } = shell();
    rerender({ drive: 'mine', at: 40 });
    await ticks(1);
    for (let n = 0; n < 5; n++) change('hers', 'Taxes');
    rerender({ drive: 'hers', at: 5 });
    change('hers', 'Trips');
    await ticks(1);
    expect(world.asked).toEqual(['mine 40', 'hers 5']);
    expect(stale()).toEqual(['Trips']);
});

test('a tab hidden for hours asks for nothing, and as it is shown for everything since', async () => {
    const { rerender } = shell();
    rerender({ drive: 'mine', at: 40 });
    await ticks(1);
    visible = 'hidden';
    for (let n = 0; n < 4; n++) change('mine', 'Taxes');
    change('mine', 'Trips');
    await ticks(1_000);
    expect(world.asked).toEqual(['mine 40']);
    visible = 'visible';
    await act(async () => {
        document.dispatchEvent(new Event('visibilitychange'));
        await vi.advanceTimersByTimeAsync(100);
    });
    expect(world.asked).toEqual(['mine 40', 'mine 40', 'mine 43']);
    expect(stale()).toEqual(FOLDERS);
});

test('a server put back from a backup is followed from where it stands now, and no listing read before it stays', async () => {
    const { rerender } = shell();
    rerender({ drive: 'mine', at: 40 });
    client.setQueryData(['drive', 'trash'], []);
    await ticks(1);
    // The night's backup: ten changes gone, and what is made next takes their numbers.
    world.drives.mine!.length = 30;
    await ticks(1);
    expect(stale()).toEqual(FOLDERS);
    expect(client.getQueryState(['drive', 'trash'])!.isInvalidated).toBe(true);
    listed();
    change('mine', 'Trips');
    await ticks(1);
    expect(world.asked).toEqual(['mine 40', 'mine 40', 'mine 30']);
    expect(stale()).toEqual(['Trips']);
    // Once, not at every poll after.
    listed();
    await ticks(2);
    expect(stale()).toEqual([]);
});
