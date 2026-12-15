import type { DriveNode } from '@hushos/drive/client';
import type { UploadItem } from '@hushos/drive/transfers';
import { act, renderHook } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { isPendingRow, markPendingShown, pendingRowsIn, usePendingRows } from './pending-rows';

/*
 * A file on its way into a folder is drawn there as soon as it is queued, as a pending row with
 * the name picked on this device, until its own row is listed. A new version of a file listed
 * already has its row, and an upload that ended without a file adds none.
 */
const docs = { id: 'docs', workspaceId: 'mine' };
const NOW = 1_000_000;
const upload = (over: Partial<UploadItem>) =>
    ({
        id: 'u1',
        name: 'notes.txt',
        size: 12,
        parentId: 'docs',
        status: 'queued',
        startedAt: null,
        finishedAt: null,
        nodeId: null,
        move: null,
        ...over,
    }) as UploadItem;
const file = (id: string, name: string) => ({ id, name, kind: 'file' }) as DriveNode;
const names = (listed: DriveNode[], uploads: UploadItem[], retired = new Set<string>()) =>
    pendingRowsIn(docs, listed, uploads, [], NOW, retired).map((row) => row.name);

test.each(['queued', 'preparing', 'uploading', 'paused', 'completing'] as const)(
    'an upload %s is drawn pending in its folder, and nowhere else',
    (status) => {
        const rows = pendingRowsIn(docs, [], [upload({ status })], [], NOW);
        expect(rows).toEqual([
            expect.objectContaining({ name: 'notes.txt', kind: 'file', integrity: 'pending' }),
        ]);
        expect(isPendingRow(rows[0]!.id)).toBe(true);
        expect(
            pendingRowsIn({ id: 'other', workspaceId: 'mine' }, [], [upload({ status })]),
        ).toEqual([]);
    },
);

test('a new version of a file listed has its row already, whatever the case of its name', () => {
    expect(names([file('n', 'Notes.TXT')], [upload({ status: 'uploading' })])).toEqual([]);
});

test('a finished upload stays drawn until its own row is listed, and then goes for good', () => {
    const done = upload({ status: 'done', nodeId: 'n', finishedAt: NOW - 100 });
    const retired = new Set<string>();
    expect(names([], [done], retired)).toEqual(['notes.txt']);
    expect(names([file('n', 'notes.txt')], [done], retired)).toEqual([]);
    // Moved or trashed right after, while the transfer is still in the panel: no copy comes back.
    expect(names([], [done], retired)).toEqual([]);
    // Never for long: a row that didn't come stops being drawn.
    expect(names([], [{ ...done, finishedAt: NOW - 60_000 }])).toEqual([]);
});

test.each(['failed', 'cancelled'] as const)('an upload %s leaves no row', (status) => {
    expect(names([], [upload({ status })])).toEqual([]);
});

afterEach(() => {
    vi.useRealTimers();
    performance.clearMarks();
});

test('a finished upload whose row never came stops being drawn when its time is up, by itself', () => {
    vi.useFakeTimers({ now: NOW });
    const done = upload({ id: 'u-late', status: 'done', nodeId: 'gone', finishedAt: NOW - 4_000 });
    const uploads = [done];
    const listed: DriveNode[] = [];
    const { result } = renderHook(() => usePendingRows(docs, listed, uploads));
    expect(result.current.map((row) => row.name)).toEqual(['notes.txt']);
    act(() => {
        vi.advanceTimersByTime(1_000);
    });
    expect(result.current).toEqual([]);
});

test('a pending row is marked as shown when it is drawn, not when it is merely listed', () => {
    const uploads = [upload({ id: 'u-drawn', status: 'uploading' })];
    const listed: DriveNode[] = [];
    // Listed for a view that filters it out, or doesn't draw it for scrolling: no mark.
    const { result } = renderHook(() => usePendingRows(docs, listed, uploads));
    expect(result.current).toHaveLength(1);
    expect(performance.getEntriesByName('upload:pending-shown')).toHaveLength(0);
    // Drawn: its row says so, once.
    const row = document.createElement('tr');
    row.dataset.pendingRow = result.current[0]!.id;
    markPendingShown(row);
    markPendingShown(row);
    expect(performance.getEntriesByName('upload:pending-shown')).toHaveLength(1);
});

test('a finished move into the folder sets no timer: the page isn’t drawn again and again', () => {
    vi.useFakeTimers({ now: NOW });
    // A copy between workspaces, done a while ago, still in the transfers panel.
    const moved = upload({
        id: 'u-moved',
        status: 'done',
        nodeId: 'm',
        finishedAt: NOW - 60_000,
        move: { sourceId: 's' } as unknown as UploadItem['move'],
    });
    const uploads = [moved];
    const listed: DriveNode[] = [];
    let renders = 0;
    renderHook(() => {
        renders++;
        return usePendingRows(docs, listed, uploads);
    });
    // Twenty moments pass: a timer due at once, set again at every render, would draw it each time.
    for (let moment = 0; moment < 20; moment++)
        act(() => {
            vi.advanceTimersByTime(5);
        });
    expect(renders).toBeLessThan(5);
});
