import type { DriveNode } from '@hushos/drive/client';
import type { UploadItem } from '@hushos/drive/transfers';
import { act, renderHook } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import type { QueryClient } from '@tanstack/react-query';
import { createFolderRows } from './create-folder';
import {
    isPendingRow,
    markPendingShown,
    pendingRowsIn,
    addPendingFolders,
    handedOver,
    landPendingRow,
    usePendingRows,
} from './pending-rows';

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
    // Rows a test left pending go as their time runs out, so the next test starts with none.
    if (vi.isFakeTimers()) vi.runOnlyPendingTimers();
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

/*
 * A folder made here: the server's answer goes into the listing, whose page hears of it a moment
 * later (a task on, or as a read on its way lands). Until the listing has the server's row the
 * pending one stays drawn, so the folder is never drawn nowhere; once it has, the listing's row
 * is drawn and the pending one is not, so it is never drawn twice.
 */
const made = (id: string, name: string, parentId: string) =>
    ({ id, name, parentId, workspaceId: 'mine', kind: 'folder', keyEpoch: 1 }) as DriveNode;
const projects = made('projects', 'Projects', 'root');
async function create(names: string[]) {
    const nodes = names.map((name, index) =>
        made(`n-${name}`, name, index ? `n-${names[index - 1]}` : 'projects'),
    );
    await createFolderRows({} as QueryClient, projects, names, {
        make: async () => nodes,
        // The answer goes in, and the page has yet to draw it.
        put: async (_client, _parentId, _nodes, { swap }) => swap(),
        stands: () => true,
        settle: () => {},
        done: () => {},
        failed: () => {},
    });
    return nodes;
}
const pendingNames = (listed: DriveNode[] = [], now = Date.now()) =>
    pendingRowsIn(projects, listed, [], undefined, now).map((row) => row.name);

test('a folder made stays drawn pending until its listing has the server’s row, and not after', async () => {
    vi.useFakeTimers({ now: NOW });
    const [reports] = await create(['Reports']);
    expect(pendingNames()).toEqual(['Reports']);
    expect(pendingNames([reports!])).toEqual([]);
});

test('a folder made whose row never reaches the listing stops being drawn when its time is up', async () => {
    vi.useFakeTimers({ now: NOW });
    await create(['Stray']);
    expect(pendingNames()).toEqual(['Stray']);
    vi.advanceTimersByTime(4_999);
    expect(pendingNames()).toEqual(['Stray']);
    vi.advanceTimersByTime(1);
    expect(pendingNames()).toEqual([]);
});

test('a chain made draws only its first folder, until listed: the rest are inside it', async () => {
    vi.useFakeTimers({ now: NOW });
    await create(['A', 'B']);
    expect(pendingNames()).toEqual(['A']);
    // B, inside A's pending row, is gone with the answer: A's own listing will hold it.
    const [a] = pendingRowsIn(projects, [], []);
    expect(pendingRowsIn(a!, [], [])).toEqual([]);
});

/*
 * The server's row for one drawn pending takes its place as it is: an arrival enters from
 * transparent (styles.css [data-reveal]), which would blank the item out between the two. Which
 * row that is goes by the node the pending row was for, once known, and never then by name.
 */
const listedFile = (id: string, name: string, parentId = 'docs') =>
    ({ id, name, kind: 'file', parentId, workspaceId: 'mine' }) as DriveNode;
const ids = (set: Set<string>) => [...set];

test('a folder made here: its server row takes the pending row’s place, and a namesake doesn’t', async () => {
    vi.useFakeTimers({ now: NOW });
    const [plans] = await create(['Plans']);
    const before = pendingRowsIn(projects, [], []);
    const after = pendingRowsIn(projects, [plans!], []);
    expect(after).toEqual([]);
    // Someone else's "Plans", listed in the same change, is an arrival: the node id says which.
    const namesake = made('theirs', 'Plans', 'projects');
    expect(ids(handedOver(before, [namesake, plans!]))).toEqual([plans!.id]);
    expect(ids(handedOver(before, [namesake]))).toEqual([]);
});

test('an upload done: its file takes the pending row’s place by the node it published', () => {
    const done = upload({ status: 'done', nodeId: 'f', finishedAt: NOW - 100 });
    const before = pendingRowsIn(docs, [], [done], [], NOW, new Set());
    expect(
        ids(handedOver(before, [listedFile('other', 'notes.txt'), listedFile('f', 'notes.txt')])),
    ).toEqual(['f']);
});

/*
 * A listing asked for as the feed told of the new file can land before the completion is
 * answered: the upload has no node yet, its pending row is hidden by the name the listing now has,
 * and that row is the file taking its place.
 */
test('a file listed before its completion is answered takes the upload’s pending row’s place', () => {
    const uploading = upload({ status: 'completing' });
    const before = pendingRowsIn(docs, [], [uploading], [], NOW);
    const file = listedFile('f', 'Notes.TXT');
    expect(pendingRowsIn(docs, [file], [uploading], [], NOW)).toEqual([]);
    expect(ids(handedOver(before, [file]))).toEqual(['f']);
    // Two new files of one name: the pending row stands for one of them only.
    expect(handedOver(before, [file, listedFile('g', 'notes.txt')]).size).toBe(1);
    // A folder of that name is no upload's file.
    expect(ids(handedOver(before, [{ ...file, kind: 'folder' } as DriveNode]))).toEqual([]);
});

/*
 * The listing takes the answer and the pending row is let go in one turn, and the page may draw
 * both at once: the row drawn before still says which node it was for, so a namesake made
 * elsewhere at the same moment is not taken for it.
 */
test('a folder answered and listed in one change hands over to its own node, not a namesake', () => {
    vi.useFakeTimers({ now: NOW });
    const ids = addPendingFolders(projects, ['Reports']);
    const before = pendingRowsIn(projects, [], []);
    landPendingRow(ids, 'ours');
    const theirs = made('theirs', 'Reports', 'projects');
    const ours = made('ours', 'Reports', 'projects');
    expect([...handedOver(before, [theirs, ours])]).toEqual(['ours']);
});

test('an upload’s pending row stands by name only for a file in its own folder and workspace', () => {
    const before = pendingRowsIn(docs, [], [upload({ status: 'completing' })], [], NOW);
    const elsewhere = listedFile('x', 'notes.txt', 'elsewhere');
    const family = { ...listedFile('y', 'notes.txt'), workspaceId: 'family' } as DriveNode;
    const own = listedFile('f', 'notes.txt');
    expect([...handedOver(before, [elsewhere, family, own])]).toEqual(['f']);
    expect([...handedOver(before, [elsewhere, family])]).toEqual([]);
});

test('two uploads of one name: the one whose node is known takes it, the other its namesake', () => {
    const going = upload({ id: 'u1', status: 'completing' });
    const done = upload({ id: 'u2', status: 'done', nodeId: 'f', finishedAt: NOW - 100 });
    const before = pendingRowsIn(docs, [], [going, done], [], NOW, new Set());
    expect(before).toHaveLength(2);
    const took = handedOver(before, [listedFile('f', 'notes.txt'), listedFile('g', 'notes.txt')]);
    expect([...took].sort()).toEqual(['f', 'g']);
});
