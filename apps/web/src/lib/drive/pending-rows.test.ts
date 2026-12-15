import type { DriveNode } from '@hushos/drive/client';
import type { UploadItem } from '@hushos/drive/transfers';
import { expect, test } from 'vitest';
import { isPendingRow, pendingRowsIn } from './pending-rows';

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
const names = (listed: DriveNode[], uploads: UploadItem[]) =>
    pendingRowsIn(docs, listed, uploads, [], NOW).map((row) => row.name);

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

test('a finished upload stays drawn until its own row is listed, and then goes', () => {
    const done = upload({ status: 'done', nodeId: 'n', finishedAt: NOW - 100 });
    expect(names([], [done])).toEqual(['notes.txt']);
    expect(names([file('n', 'notes.txt')], [done])).toEqual([]);
    // Never for long: a row that didn't come stops being drawn.
    expect(names([], [{ ...done, finishedAt: NOW - 60_000 }])).toEqual([]);
});

test.each(['failed', 'cancelled'] as const)('an upload %s leaves no row', (status) => {
    expect(names([], [upload({ status })])).toEqual([]);
});
