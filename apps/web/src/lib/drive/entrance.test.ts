import type { DriveNode } from '@hushos/drive/client';
import type { UploadItem } from '@hushos/drive/transfers';
import { act, renderHook } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { useEntrance, useHandedOver } from './entrance';
import { pendingRowsIn } from './pending-rows';

/*
 * Which rows enter (fade in from transparent). The server's row for one drawn pending takes its
 * place without entering, and a row drawn without entering never starts to while it is on screen:
 * not when its transfer is cleared from the panel, nor as time passes, nor when the pending rows
 * change around it. Starting the entrance on a row already drawn blanks it out.
 */
const docs = { id: 'docs', workspaceId: 'mine' };
const NOW = 1_000_000;
const node = (id: string, name = id) => ({ id, name, kind: 'file' }) as DriveNode;
const upload = (over: Partial<UploadItem>) =>
    ({
        id: 'u1',
        name: 'report.pdf',
        size: 12,
        parentId: 'docs',
        status: 'uploading',
        startedAt: NOW,
        finishedAt: null,
        nodeId: null,
        move: null,
        ...over,
    }) as UploadItem;

afterEach(() => {
    vi.useRealTimers();
});

const a = node('a');
const file = node('f', 'report.pdf');
type Props = { rows: DriveNode[] | null; pending: DriveNode[]; view: string };

function opened(pending: DriveNode[]) {
    return renderHook(({ rows, pending, view }: Props) => useEntrance(rows, pending, view), {
        initialProps: { rows: [a], pending, view: 'list' } as Props,
    });
}

test('an upload’s file takes its pending row’s place during the opening’s entrance, and never enters after', () => {
    vi.useFakeTimers({ now: NOW });
    const done = upload({ status: 'done', nodeId: 'f', finishedAt: NOW });
    const pending = pendingRowsIn(docs, [], [done], [], NOW, new Set());
    const { result, rerender } = opened(pending);
    expect(result.current('a')).toBe(true);
    rerender({ rows: [a, file], pending: [], view: 'list' });
    expect(result.current('a')).toBe(true);
    expect(result.current('f')).toBe(false);
    // Clear finished: the transfer, and with it any trace of the upload, goes (a new, empty list
    // of pending rows); then the clock moves on past the opening's second and five more.
    act(() => {
        vi.advanceTimersByTime(600);
    });
    rerender({ rows: [a, file], pending: [], view: 'list' });
    expect(result.current('a')).toBe(true);
    expect(result.current('f')).toBe(false);
    act(() => {
        vi.advanceTimersByTime(5_000);
    });
    rerender({ rows: [a, file], pending: [], view: 'list' });
    expect(result.current('f')).toBe(false);
    expect(result.current('a')).toBe(false);
});

test('a file listed before its upload is answered takes the pending row’s place too', () => {
    vi.useFakeTimers({ now: NOW });
    const going = upload({ status: 'completing' });
    const { result, rerender } = opened(pendingRowsIn(docs, [], [going], [], NOW));
    act(() => {
        vi.advanceTimersByTime(1_000);
    });
    rerender({ rows: [a, file], pending: [], view: 'list' });
    expect(result.current('f')).toBe(false);
});

test('a new row no pending row stood for arrives, and enters; with the view, every row enters', () => {
    vi.useFakeTimers({ now: NOW });
    const { result, rerender } = opened([]);
    act(() => {
        vi.advanceTimersByTime(1_000);
    });
    rerender({ rows: [a, file], pending: [], view: 'list' });
    expect(result.current('f')).toBe(true);
    expect(result.current('a')).toBe(false);
    act(() => {
        vi.advanceTimersByTime(1_000);
    });
    expect(result.current('f')).toBe(false);
    rerender({ rows: [a, file], pending: [], view: 'grid' });
    expect(result.current('a')).toBe(true);
    expect(result.current('f')).toBe(true);
});

test('Home draws the server’s row of a pending one without entering, for as long as it is listed', () => {
    const done = upload({ status: 'done', nodeId: 'f', finishedAt: NOW });
    const pending = pendingRowsIn(docs, [], [done], [], NOW, new Set());
    const { result, rerender } = renderHook(
        ({ rows, pending }: { rows: DriveNode[]; pending: DriveNode[] }) =>
            useHandedOver(rows, pending),
        { initialProps: { rows: [...pending, a], pending } },
    );
    rerender({ rows: [file, a], pending: [] });
    expect([...result.current]).toEqual(['f']);
    rerender({ rows: [file, a, node('g')], pending: [] });
    expect([...result.current]).toEqual(['f']);
    // Gone from the list, it is no longer held: drawn again later, it enters as any row does.
    rerender({ rows: [a], pending: [] });
    expect([...result.current]).toEqual([]);
});
