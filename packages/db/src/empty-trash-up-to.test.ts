import { historyKeyId } from '@hushos/crypto/history';
import { sql } from 'drizzle-orm';
import { afterAll, beforeEach, expect, test } from 'vitest';
import { closeDatabase, resetDatabase } from '../test/helpers';
import { buffer } from '../test/history-device';
import { waited } from '../test/keep-versions';
import { rowOf, type Item } from '../test/kept-device';
import { add, GIB, MIB, person, save, type Place } from '../test/space';
import { db } from './client';
import * as drive from './drive';

/*
 * Emptying the Trash: what the question counted goes, and nothing that came in or changed since. An app from before it
 * says nothing of when, and goes on as it did.
 */
let ana: Place;
beforeEach(async () => {
    await resetDatabase();
    ana = await person(GIB);
});
afterAll(closeDatabase);

const at = (item: Item) => ({ workspaceId: ana.workspaceId, nodeId: item.id, writer: ana.userId });
const trash = async (item: Item) => expect((await drive.trashNode(at(item))).status).toBe('ok');
const restore = async (item: Item) => expect((await drive.restoreNode(at(item))).status).toBe('ok');
const fileIn = async (into: Item) => (await ana.upload({ into, size: MIB })).finish();
async function binned() {
    const item = await add(ana, MIB);
    await trash(item);
    return item;
}
const asked = () => drive.getStorageBreakdown(ana.workspaceId);
const empty = (upTo?: number | null, limit?: number) =>
    drive.emptyTrash(ana.workspaceId, { writer: ana.userId, upTo: upTo ?? undefined, limit });
/* Which of them are still there. */
const left = async (...items: Item[]) => {
    const rows = await Promise.all(items.map(({ id }) => rowOf(id)));
    return items.filter((_, which) => rows[which]!.purgedAt === null);
};
/* A save of a file that is sent, but not finished yet. */
const saving = async (onto: Item) =>
    ana.upload({ onto, keyId: buffer(await historyKeyId(onto.key)), size: MIB });

test('what comes into the Trash after the question stays, and isn’t counted as left', async () => {
    expect((await asked()).trashUpTo).toBeNull();
    const folder = await ana.folder(ana.base);
    const inside = await fileIn(folder);
    await trash(folder);
    const counted = [await binned(), await binned()];
    const { trashUpTo, trashItems } = await asked();
    expect(trashItems).toBe(4);
    const since = await binned();
    // Put back with something new in it, and thrown away again: another one than was counted.
    await restore(folder);
    const added = await fileIn(folder);
    await trash(folder);
    // A change outside the Trash is none of it.
    await save(ana, await add(ana, MIB), MIB);

    // In batches: what remains is of what was asked about, or an app would never come to an end.
    expect(await empty(trashUpTo, 1)).toEqual({ status: 'ok', purged: 1, remaining: 1 });
    expect(await empty(trashUpTo, 1)).toEqual({ status: 'ok', purged: 1, remaining: 0 });
    expect(await empty(trashUpTo)).toEqual({ status: 'ok', purged: 0, remaining: 0 });
    const stays = [since, folder, inside, added];
    expect(await left(...counted, ...stays)).toEqual(stays);
    expect(await empty()).toEqual({ status: 'ok', purged: 2, remaining: 0 });
    expect((await asked()).trashUpTo).toBeNull();
});

test('a file saved over since stays, and so does the folder it is in', async () => {
    const [top, below] = [await ana.folder(ana.base), await ana.folder(ana.base)];
    const deep = await ana.folder(below);
    const [alone, inside] = [await add(ana, MIB), await fileIn(deep)];
    // Each save was on its way when its file went to the Trash, and ends after the question.
    const saves = [await saving(alone), await saving(inside)];
    for (const item of [alone, top, below]) await trash(item);
    const { trashUpTo } = await asked();
    for (const upload of saves) await upload.finish();
    expect(await empty(trashUpTo)).toEqual({ status: 'ok', purged: 1, remaining: 0 });
    expect(await left(top, below, alone, inside)).toEqual([below, alone, inside]);
    // Asked about again it is in the count, and goes.
    expect(await empty((await asked()).trashUpTo)).toMatchObject({ purged: 2, remaining: 0 });
    expect(await left(below, alone)).toEqual([]);
});

test('a folder goes after something of it that was in the Trash by itself', async () => {
    const folder = await ana.folder(ana.base);
    for (const item of [await fileIn(folder), folder]) await trash(item);
    const { trashUpTo } = await asked();
    expect(await empty(trashUpTo, 1)).toEqual({ status: 'ok', purged: 1, remaining: 1 });
    expect(await empty(trashUpTo, 1)).toEqual({ status: 'ok', purged: 1, remaining: 0 });
    expect(await left(folder)).toEqual([]);
});

/* It has picked what goes by then, and waits for the drive. */
async function meanwhile(change: (tx: drive.Tx) => Promise<unknown>) {
    const { trashUpTo } = await asked();
    let emptying!: ReturnType<typeof empty>;
    await db.transaction(async (tx) => {
        await drive.lockWorkspace(tx, ana.workspaceId);
        emptying = empty(trashUpTo);
        await waited();
        await change(tx);
    });
    return emptying;
}
test.each(['it', 'something in it'])(
    'what goes is looked at again once its turn comes: %s changed',
    async (which) => {
        const folder = await ana.folder(ana.base);
        const inside = await fileIn(await ana.folder(folder));
        await trash(folder);
        const other = await binned();
        const changed = which === 'it' ? folder : inside;
        const done = await meanwhile(async (tx) => {
            const seq = await drive.nextChangeSeq(tx, ana.workspaceId);
            await tx.execute(
                sql`update drive_nodes set change_seq = ${seq} where id = ${changed.id}::uuid`,
            );
        });
        expect(done).toEqual({ status: 'ok', purged: 1, remaining: 0 });
        expect(await left(folder, other)).toEqual([folder]);
    },
);
