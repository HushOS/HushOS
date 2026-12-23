import 'fake-indexeddb/auto';
import type { DriveClient } from '@hushos/drive/client';
import type { NodeView } from '@hushos/drive/api';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, renderHook } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { driveKeys } from '@/lib/drive/drive';
import { useAreaFeed } from '@/lib/families/spaces';

/*
 * Where the poll of a family folder's changes begins and goes on from. The page stays as somebody goes from
 * one of the family's folders to another, and each has numbers of its own: asked from another's, a folder on
 * screen quietly stays as it was while others change it.
 */
const EVERY = 8_000;
const PAGE = 3;
type Change = { changeSeq: number; parentId: string };

let queries: QueryClient;
let asked: string[];
/* How often the family was checked again. */
let checks: number;
/* A family folder, and every change its server has, by its number: the folder in it that it touches. */
function familyFolder(name: string, made: number) {
    const changes: Change[] = [];
    const change = (parentId = 'old') =>
        void changes.push({ changeSeq: (changes.at(-1)?.changeSeq ?? 0) + 1, parentId });
    for (let n = 0; n < made; n++) change();
    /* Its answers, held back until it is let go of. */
    let held: Promise<void> | null = null;
    const client = {
        changesSince: async (workspaceId: string, since: number) => {
            asked.push(`${workspaceId} ${since}`);
            await held;
            const later = changes.filter((one) => one.changeSeq > since);
            const page = later.slice(0, PAGE);
            return {
                changes: page.map(({ changeSeq, parentId }) => ({
                    kind: 'node',
                    changeSeq,
                    node: { id: `file-${changeSeq}`, kind: 'file', parentId },
                })),
                nextCursor: page.at(-1)?.changeSeq ?? since,
                hasMore: later.length > PAGE,
                head: changes.at(-1)?.changeSeq ?? 0,
            };
        },
    } as unknown as DriveClient;
    return {
        name,
        change,
        changes,
        hold: () => {
            let go!: () => void;
            held = new Promise((done) => (go = done));
            return () => {
                held = null;
                go();
            };
        },
        opened: { client, root: { id: `${name}-root` } as NodeView, changeSeq: made },
    };
}
type Folder = ReturnType<typeof familyFolder>;

/* The folders of the test, listed and fresh. */
const LISTED = ['old', 'Trips', 'Taxes'];
const listed = () => {
    for (const id of LISTED) queries.setQueryData(driveKeys.folder(id), [] as never);
};
const stale = () =>
    LISTED.filter((id) => queries.getQueryState(driveKeys.folder(id))!.isInvalidated);
const ticks = (count: number) =>
    act(async () => {
        await vi.advanceTimersByTimeAsync(count * EVERY + 100);
    });
const page = (first: Folder) =>
    renderHook(
        ({ at }: { at: Folder }) =>
            useAreaFeed(at.opened, at.name, () => {
                checks++;
            }),
        {
            initialProps: { at: first },
            wrapper: ({ children }: { children: ReactNode }) => (
                <QueryClientProvider client={queries}>{children}</QueryClientProvider>
            ),
        },
    );
beforeEach(() => {
    vi.useFakeTimers();
    queries = new QueryClient({ defaultOptions: { queries: { gcTime: Infinity } } });
    asked = [];
    checks = 0;
    listed();
});
afterEach(() => {
    cleanup();
    vi.useRealTimers();
});

test('each of the family’s folders is followed by its own numbers, going from one to another and back', async () => {
    const [busy, quiet] = [familyFolder('busy', 50), familyFolder('quiet', 10)];
    const { rerender } = page(busy);
    await ticks(1);
    rerender({ at: quiet });
    quiet.change('Trips');
    await ticks(1);
    expect(asked).toEqual(['busy 50', 'quiet 10']);
    expect(stale()).toEqual(['Trips']);
    // Made while the other one was on screen: read on the way back.
    listed();
    busy.change('Taxes');
    rerender({ at: busy });
    await ticks(1);
    expect(asked.at(-1)).toBe('busy 50');
    expect(stale()).toEqual(['Taxes']);
});

test('a folder opened again goes on from where it was read to, whatever number it opens at now', async () => {
    const folder = familyFolder('family', 10);
    const { rerender, unmount } = page(folder);
    await ticks(1);
    folder.change('Trips');
    // The family checked again: its folder opens anew, at a number past a change nobody read yet.
    rerender({ at: { ...folder, opened: { ...folder.opened, changeSeq: 11 } } });
    await ticks(1);
    expect(asked).toEqual(['family 10', 'family 10']);
    expect(stale()).toEqual(['Trips']);
    // Nor is anything read twice, or skipped, once the page was left.
    unmount();
    listed();
    folder.change('Taxes');
    page({ ...folder, opened: { ...folder.opened, changeSeq: 12 } });
    await ticks(1);
    expect(asked.at(-1)).toBe('family 11');
    expect(stale()).toEqual(['Taxes']);
});

test('an answer that comes after the folder was left moves no other folder’s number', async () => {
    const [busy, quiet] = [familyFolder('busy', 50), familyFolder('quiet', 10)];
    const { rerender } = page(busy);
    const release = busy.hold();
    await ticks(1);
    rerender({ at: quiet });
    release();
    quiet.change('Trips');
    await ticks(1);
    expect(asked).toEqual(['busy 50', 'quiet 10']);
    expect(stale()).toEqual(['Trips']);
});

test('a server put back from a backup is followed from where it stands now, and no listing read before it stays', async () => {
    const folder = familyFolder('family', 40);
    page(folder);
    await ticks(1);
    folder.changes.length = 30;
    await ticks(1);
    expect(stale()).toEqual(LISTED);
    expect(checks).toBe(1);
    listed();
    folder.change('Trips');
    await ticks(1);
    expect(asked).toEqual(['family 40', 'family 40', 'family 30']);
    expect(stale()).toEqual(['Trips']);
});
