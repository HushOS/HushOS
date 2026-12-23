import type { DriveClient, DriveNode } from '@hushos/drive/client';
import { DRIVE_CLOSED, ROW_UNSETTLED, WriteRefused } from '@hushos/drive/write-gate';
import { afterEach, expect, test } from 'vitest';
import { forgetSpace, registerSpace, trashNodes } from '@/lib/drive/drive';

/*
 * Move to Trash in the first moments of a page, its feed still on its way: what is picked goes once that is
 * in, and what another device changed since it was listed stays, with what was picked inside it.
 */
let ran = 0;
const places: string[] = [];
function folder({ changed = [] as string[], inside = {} as Record<string, string[]> } = {}) {
    // A registry never takes back a folder it let go of as if nothing had been.
    const workspaceId = `ws-${++ran}`;
    places.push(workspaceId);
    const sent: string[][] = [];
    let [arrive, lock] = [() => {}, () => {}];
    const feed = new Promise<void>((resolve, reject) => {
        arrive = resolve;
        lock = () => reject(new WriteRefused(DRIVE_CLOSED));
    });
    registerSpace(workspaceId, {
        groupId: 'g1',
        refuseWrite: () => null,
        client: {
            close() {},
            knows: () => false,
            ancestorsOf: (id: string) => (inside[id] ?? []).map((at) => ({ id: at })),
            changedSince: async () => {
                await feed;
                return new Set(changed);
            },
            trashMany: async (_at: string, ids: string[]) => {
                sent.push(ids);
                return {
                    results: ids.map((id) => ({
                        id,
                        status: 'trashed',
                        trashedAt: 'now',
                        changeSeq: 9,
                    })),
                };
            },
        } as unknown as DriveClient,
    });
    const row = (id: string) => ({ id, workspaceId, parentId: 'root', name: id }) as DriveNode;
    return { row, sent, arrive, lock };
}
const settle = () => new Promise((resolve) => setTimeout(resolve));
afterEach(() => {
    for (const workspaceId of places.splice(0)) forgetSpace(workspaceId);
});

test('nothing goes until every folder’s feed is in; then all but what changed elsewhere', async () => {
    const mine = folder({ changed: ['b', 'trip'], inside: { photo: ['trip'] } });
    const other = folder();
    const picked = [...['a', 'b', 'trip', 'photo'].map(mine.row), other.row('c')];
    const moving = trashNodes(picked, () => true);
    mine.arrive();
    await settle();
    expect(mine.sent).toEqual([]);
    other.arrive();
    const { gone, moved, error } = await moving;
    expect([mine.sent, other.sent]).toEqual([[['a']], [['c']]]);
    expect(gone).toEqual(['a', 'c']);
    // Undo puts back only what went.
    expect(moved.map(({ id }) => id)).toEqual(['a', 'c']);
    expect((error as Error).message).toBe(ROW_UNSETTLED);
});

test('locked while it waits: nothing goes', async () => {
    const { row, sent, lock } = folder();
    let here = true;
    const moving = trashNodes([row('a')], () => here);
    here = false;
    lock();
    expect((await moving).gone).toEqual([]);
    expect(sent).toEqual([]);
});
