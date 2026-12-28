import type { DriveClient, DriveNode } from '@hushos/drive/client';
import {
    DRIVE_CLOSED,
    ROW_UNSETTLED,
    STILL_CATCHING_UP,
    WriteRefused,
} from '@hushos/drive/write-gate';
import { afterEach, expect, test } from 'vitest';
import { forgetSpace, registerSpace, trashedNow, trashNodes } from '@/lib/drive/drive';

/*
 * Move to Trash in the first moments of a page, its feed still on its way: what is picked goes once that is
 * in, and what another device changed since it was listed stays, with what was picked inside it.
 */
let ran = 0;
const places: string[] = [];
function folder({
    inside = {} as Record<string, string[]>,
    /* What this device knows to be in the Trash, by its own row. */
    inTrash = [] as string[],
    /* A registry never takes back a folder it let go of as if nothing had been: each test has its own. */
    workspaceId = `ws-${++ran}`,
} = {}) {
    places.push(workspaceId);
    const held = (id: string) => ({ id, trashedAt: inTrash.includes(id) ? 'now' : null });
    const sent: string[][] = [];
    /* What is no longer as it was listed, by the time it's asked. */
    const changed = new Set<string>();
    let [arrive, fail] = [() => {}, (_why: string) => {}];
    const feed = new Promise<boolean>((resolve, reject) => {
        arrive = () => resolve(true);
        fail = (why) => reject(new WriteRefused(why));
    });
    registerSpace(workspaceId, {
        groupId: 'g1',
        refuseWrite: () => null,
        client: {
            close() {},
            knows: () => false,
            catalogued: held,
            ancestorsOf: (id: string) => (inside[id] ?? []).map(held),
            awaitFeed: () => feed,
            changedSince: () => new Set(changed),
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
    return { workspaceId, row, sent, changed, arrive, fail };
}
const settle = () => new Promise((resolve) => setTimeout(resolve));
afterEach(() => {
    for (const workspaceId of new Set(places.splice(0))) forgetSpace(workspaceId);
});

test('nothing goes until every folder’s feed is in; then all but what changed until then', async () => {
    const [mine, other] = [folder(), folder()];
    const moving = trashNodes([mine.row('a'), mine.row('b'), other.row('c')], () => true);
    mine.arrive();
    await settle();
    expect(mine.sent).toEqual([]);
    // Edited elsewhere while the other folder's feed was still on its way.
    mine.changed.add('b');
    other.arrive();
    const { gone, moved, error } = await moving;
    expect([mine.sent, other.sent]).toEqual([[['a']], [['c']]]);
    expect(gone).toEqual(['a', 'c']);
    // Undo puts back only what went.
    expect(moved.map(({ id }) => id)).toEqual(['a', 'c']);
    expect((error as Error).message).toBe(ROW_UNSETTLED);
});

test('a folder stays with what changed in it, and what was picked in a folder that stays does too', async () => {
    const inside = {
        trip: ['root'],
        photo: ['root', 'trip'],
        note: ['root', 'trip'],
        moved: ['root'],
        'in moved': ['root', 'moved'],
        a: ['root'],
    };
    const { row, sent, changed, arrive } = folder({ inside });
    const moving = trashNodes(Object.keys(inside).map(row), () => true);
    changed.add('photo').add('moved');
    arrive();
    expect((await moving).gone).toEqual(['a']);
    expect(sent).toEqual([['a']]);
});

test('a folder that doesn’t catch up in time stays whole, and the others go', async () => {
    const [late, other] = [folder(), folder()];
    const moving = trashNodes([late.row('a'), other.row('c')], () => true);
    late.fail(STILL_CATCHING_UP);
    other.arrive();
    const { gone, error } = await moving;
    expect([gone, late.sent]).toEqual([['c'], []]);
    expect((error as Error).message).toBe(STILL_CATCHING_UP);
});

test('a folder closed and opened again while another is waited for is another folder: nothing goes there', async () => {
    const [mine, other] = [folder(), folder()];
    const moving = trashNodes([mine.row('a'), other.row('c')], () => true);
    mine.arrive();
    await settle();
    forgetSpace(mine.workspaceId);
    const again = folder({ workspaceId: mine.workspaceId });
    other.arrive();
    expect((await moving).gone).toEqual(['c']);
    expect([mine.sent, again.sent]).toEqual([[], []]);
});

test('locked while it waits: nothing goes', async () => {
    const { row, sent, fail } = folder();
    let here = true;
    const moving = trashNodes([row('a')], () => here);
    here = false;
    fail(DRIVE_CLOSED);
    expect((await moving).gone).toEqual([]);
    expect(sent).toEqual([]);
});

/* Only the folder's own row says that it went. */
test('what is in a folder that went to the Trash counts as in it too', () => {
    const inside = { trip: ['root'], day: ['root', 'trip'], photo: ['root', 'trip', 'day'] };
    const { row } = folder({ inside: { ...inside, other: ['root'] }, inTrash: ['trip'] });
    const gone = ['root', 'trip', 'day', 'photo', 'other'].filter((id) => trashedNow(row(id)));
    expect(gone).toEqual(['trip', 'day', 'photo']);
});
