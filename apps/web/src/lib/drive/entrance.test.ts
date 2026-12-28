import type { DriveNode } from '@hushos/drive/client';
import type { UploadItem } from '@hushos/drive/transfers';
import { act, renderHook } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { useEntrance } from './entrance';
import { pendingRowsIn } from './pending-rows';

/*
 * Which rows enter (fade in from transparent): what arrives in a list already on screen, and
 * nothing else. A list that opens is there at once, and so is what comes while it still opens. The
 * server's row for one drawn pending takes its place without entering, and a row drawn without
 * entering never starts to while it is on screen: starting the entrance on a row already drawn
 * blanks it out.
 */
const docs = { id: 'docs', workspaceId: 'mine' };
const NOW = 1_000_000;
const node = (id: string, name = id) =>
    ({ id, name, kind: 'file', parentId: 'docs', workspaceId: 'mine' }) as DriveNode;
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
type Props = {
    rows: DriveNode[] | null;
    pending: DriveNode[];
    opening?: boolean;
    list?: string;
};

function opened(props: Props) {
    return renderHook(
        ({ rows, pending, opening = false, list }: Props) =>
            useEntrance(rows, pending, opening, list),
        { initialProps: props },
    );
}

test('a folder’s rows are there at once as it opens: listed already, or after a wait', () => {
    expect(opened({ rows: [a, file], pending: [] }).result.current('a')).toBe(false);
    const { result, rerender } = opened({ rows: null, pending: [], opening: true });
    rerender({ rows: [a, file], pending: [] });
    expect(result.current('a')).toBe(false);
    expect(result.current('f')).toBe(false);
});

test('what the server adds to a folder drawn from the device is part of its opening', () => {
    const { result, rerender } = opened({ rows: [a], pending: [], opening: true });
    // Some of it while it still opens, the rest with the very answer that ends the opening.
    rerender({ rows: [a, file], pending: [], opening: true });
    expect(result.current('f')).toBe(false);
    rerender({ rows: [a, file, node('g')], pending: [], opening: false });
    expect(result.current('f')).toBe(false);
    expect(result.current('g')).toBe(false);
    rerender({ rows: [a, file, node('g'), node('h')], pending: [], opening: false });
    expect(result.current('h')).toBe(true);
});

test('a file that arrives in an open folder enters, alone, and only once', () => {
    vi.useFakeTimers({ now: NOW });
    const { result, rerender } = opened({ rows: [a], pending: [] });
    rerender({ rows: [a, file], pending: [] });
    expect(result.current('f')).toBe(true);
    expect(result.current('a')).toBe(false);
    act(() => {
        vi.advanceTimersByTime(1_000);
    });
    expect(result.current('f')).toBe(false);
});

test('the first file in an empty folder enters', () => {
    const { result, rerender } = opened({ rows: [], pending: [] });
    rerender({ rows: [file], pending: [] });
    expect(result.current('f')).toBe(true);
});

test('Recent by another tag, or longer, is another list: its rows are there at once', () => {
    const { result, rerender } = opened({ rows: [a], pending: [], list: 'summer' });
    rerender({ rows: [a, file], pending: [], list: 'winter' });
    expect(result.current('f')).toBe(false);
});

test('an upload’s file takes its pending row’s place, and never enters after', () => {
    vi.useFakeTimers({ now: NOW });
    const done = upload({ status: 'done', nodeId: 'f', finishedAt: NOW });
    const pending = pendingRowsIn(docs, [], [done], [], NOW, new Set());
    const { result, rerender } = opened({ rows: [a], pending });
    rerender({ rows: [a, file], pending: [] });
    expect(result.current('f')).toBe(false);
    // Clear finished: the transfer, and with it any trace of the upload, goes (a new, empty list
    // of pending rows); then the clock moves on.
    act(() => {
        vi.advanceTimersByTime(600);
    });
    rerender({ rows: [a, file], pending: [] });
    expect(result.current('f')).toBe(false);
    act(() => {
        vi.advanceTimersByTime(5_000);
    });
    rerender({ rows: [a, file], pending: [] });
    expect(result.current('f')).toBe(false);
});

test('a file listed before its upload is answered takes the pending row’s place too', () => {
    const going = upload({ status: 'completing' });
    const { result, rerender } = opened({
        rows: [a],
        pending: pendingRowsIn(docs, [], [going], [], NOW),
    });
    rerender({ rows: [a, file], pending: [] });
    expect(result.current('f')).toBe(false);
});

test('Home: a file Recent shows before the top listing does takes its pending row’s place', () => {
    const done = upload({ status: 'done', nodeId: 'f', finishedAt: NOW });
    const pending = pendingRowsIn(docs, [], [done], [], NOW, new Set());
    const { result, rerender } = opened({ rows: [...pending, a], pending });
    // The catalogue has the file; the top listing, and so the pending rows, not yet.
    rerender({ rows: [...pending, file, a], pending });
    expect(result.current('f')).toBe(false);
    rerender({ rows: [file, a], pending: [] });
    expect(result.current('f')).toBe(false);
});

test('an upload renamed by Keep both hands over to the file of its new name', () => {
    const going = upload({ status: 'completing' });
    const { result, rerender } = opened({
        rows: [a],
        pending: pendingRowsIn(docs, [], [going], [], NOW),
    });
    const renamed = pendingRowsIn(docs, [], [{ ...going, name: 'report (1).pdf' }], [], NOW);
    rerender({ rows: [a], pending: renamed });
    rerender({ rows: [a, node('f', 'report (1).pdf')], pending: [] });
    expect(result.current('f')).toBe(false);
});

test('a render that changes no list walks none of its rows', () => {
    let reads = 0;
    const rows = Array.from(
        { length: 50 },
        (_, index) =>
            ({
                get id() {
                    reads++;
                    return `r${index}`;
                },
                name: `r${index}`,
                kind: 'file',
            }) as DriveNode,
    );
    const pending: DriveNode[] = [];
    const { rerender } = renderHook(() => useEntrance(rows, pending, false));
    const settled = reads;
    // The pointer moved, a marquee grew: the same lists, drawn again.
    for (let moment = 0; moment < 10; moment++) rerender();
    expect(reads).toBe(settled);
});
