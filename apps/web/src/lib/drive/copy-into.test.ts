import type { DriveNode } from '@hushos/drive/client';
import { newWait } from '@hushos/drive/act-wait';
import { RECORD_UNSURE } from '@hushos/drive/trust';
import { QueryClient } from '@tanstack/react-query';
import { afterEach, expect, test, vi } from 'vitest';
import { copyInto, driveClient, folderQueryOptions } from './drive';

/* Several items copied at once: they are checked together before the first is made. */
const MINE = 'mine';
const node = (id: string, kind = 'file') =>
    ({ id, kind, name: id, workspaceId: MINE, parentId: 'root' }) as unknown as DriveNode;
const into = node('album', 'folder');
afterEach(() => vi.restoreAllMocks());

test('nothing of a selection is copied while the last of it can’t be told; else it waits once', async () => {
    const queryClient = new QueryClient();
    vi.spyOn(queryClient, 'fetchQuery').mockImplementation(async ({ queryKey }) => {
        expect(queryKey).toEqual(folderQueryOptions(into.id, MINE).queryKey);
        return { children: [] } as never;
    });
    const checked = { wait: newWait(), items: 4096, children: async () => [] };
    const ahead = vi.spyOn(driveClient, 'checkAhead').mockRejectedValue(new Error(RECORD_UNSURE));
    const made = vi.spyOn(driveClient, 'copyTree').mockResolvedValue(1);
    const picked = [node('a'), node('b')];
    /* As a save made here a moment ago left them. */
    const now = (row: DriveNode) => ({ ...row, name: `${row.id} now` });
    const copying = (by?: typeof checked) =>
        copyInto(queryClient, picked, into, undefined, async (row) => now(row), by);
    await expect(copying()).rejects.toThrow(RECORD_UNSURE);
    expect(ahead).toHaveBeenCalledWith(picked.map(now), undefined, expect.any(Function));
    expect(made).not.toHaveBeenCalled();
    ahead.mockClear().mockResolvedValue(checked);
    await copying();
    expect(ahead).toHaveBeenCalledTimes(1);
    expect(made.mock.calls.map(([source, , , , by]) => [source.id, by])).toEqual([
        ['a', checked],
        ['b', checked],
    ]);
    // The server fell silent in the second: what was made is said, and only where something was.
    made.mockImplementation(async (source, _into, _name, onProgress) => {
        if (source.id === 'b') throw new Error(RECORD_UNSURE);
        onProgress?.(1200);
        return 1200;
    });
    await expect(copying()).rejects.toThrow(
        'Stopped after 1,200 of 4,096 items. HushOS couldn’t check the rest.',
    );
    made.mockRejectedValueOnce(new Error(RECORD_UNSURE));
    await expect(copying()).rejects.toThrow(RECORD_UNSURE);
    made.mockResolvedValue(1);
    // They were checked with others of the same act: not again, and by its wait.
    ahead.mockClear();
    made.mockClear();
    await copying(checked);
    expect(ahead).not.toHaveBeenCalled();
    expect(made.mock.calls.map(([, , , , by]) => by)).toEqual([checked, checked]);
    // Stopped while they were checked: nothing is made.
    made.mockClear();
    const stop = () => {
        throw new Error('Stopped.');
    };
    await expect(copyInto(queryClient, picked, into, stop, async (row) => row)).rejects.toThrow(
        'Stopped.',
    );
    expect(made).not.toHaveBeenCalled();
});
