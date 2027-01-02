import { CREATED_METADATA_VERSION } from '@hushos/crypto/made';
import { sql } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { closeDatabase, createTestFamily, resetDatabase } from '../test/helpers';
import { waited } from '../test/keep-versions';
import { driveOf, holdKey, rowOf, type Item } from '../test/kept-device';
import { add, GIB, MIB, person, type Place } from '../test/space';
import { db } from './client';
import * as drive from './drive';

/*
 * Emptying the Trash: what the question counted goes, and nothing that was put there since. An app from before it says
 * nothing of when, and goes on as it did.
 */
let ana: Place;
beforeEach(async () => {
    await resetDatabase();
    ana = await person(GIB);
});
afterAll(closeDatabase);

const at = (item: Item) => ({ workspaceId: ana.workspaceId, nodeId: item.id, writer: ana.userId });
const file = () => add(ana, MIB);
const trash = async (item: Item) => expect((await drive.trashNode(at(item))).status).toBe('ok');
async function binned() {
    const item = await file();
    await trash(item);
    return item;
}
const asked = () => drive.getStorageBreakdown(ana.workspaceId);
const empty = (upTo?: string, limit?: number) =>
    drive.emptyTrash(ana.workspaceId, { writer: ana.userId, upTo, limit });
const setTime = (item: Item, time: string) =>
    db.execute(
        sql`update drive_nodes set trashed_at = ${time}::timestamptz where id = ${item.id}::uuid`,
    );
/* Which of them are still there. */
const left = async (...items: Item[]) => {
    const rows = await Promise.all(items.map(({ id }) => rowOf(id)));
    return items.filter((_, which) => rows[which]!.purgedAt === null);
};

test('what comes into the Trash after the question stays, and isn’t counted as left', async () => {
    expect((await asked()).trashUpTo).toBeNull();
    const folder = await ana.folder(ana.base);
    const inside = await (await ana.upload({ into: folder, size: MIB })).finish();
    await trash(folder);
    const counted = [folder, await binned(), await binned()];
    const { trashUpTo, trashItems } = await asked();
    expect(trashItems).toBe(4);
    const since = await binned();
    // Put back with something new in it, and thrown away again: another one than was counted.
    const back = counted.shift()!;
    await drive.restoreNode(at(back));
    const added = await (await ana.upload({ into: back, size: MIB })).finish();
    await trash(back);

    // In batches: what remains is of what was asked about, or an app would never come to an end.
    expect(await empty(trashUpTo!, 1)).toEqual({ status: 'ok', purged: 1, remaining: 1 });
    expect(await empty(trashUpTo!, 1)).toEqual({ status: 'ok', purged: 1, remaining: 0 });
    expect(await empty(trashUpTo!)).toEqual({ status: 'ok', purged: 0, remaining: 0 });
    expect(await left(...counted, since, back, inside, added)).toEqual([
        since,
        back,
        inside,
        added,
    ]);
    expect(await empty()).toEqual({ status: 'ok', purged: 2, remaining: 0 });
    expect((await asked()).trashUpTo).toBeNull();
});

test('the last one counted goes too, and one a microsecond later stays', async () => {
    const [last, later] = [await binned(), await binned()];
    await setTime(last, '2026-03-01T10:00:00.123456Z');
    await setTime(later, '2026-03-01T10:00:00.123457Z');
    expect((await asked()).trashUpTo).toBe('2026-03-01T10:00:00.123457Z');
    expect(await empty('2026-03-01T10:00:00.123456Z')).toMatchObject({ purged: 1, remaining: 0 });
    expect(await left(last, later)).toEqual([later]);
});

test('one put back and thrown away again while it is being emptied stays', async () => {
    const [first, other] = [await binned(), await binned()];
    const { trashUpTo } = await asked();
    let emptying!: ReturnType<typeof empty>;
    await db.transaction(async (tx) => {
        await drive.lockWorkspace(tx, ana.workspaceId);
        // It has picked both by now, and waits for the drive.
        emptying = empty(trashUpTo!);
        await waited();
        await tx.execute(
            sql`update drive_nodes set trashed_at = clock_timestamp() where id = ${first.id}::uuid`,
        );
    });
    expect(await emptying).toEqual({ status: 'ok', purged: 1, remaining: 0 });
    expect(await left(first, other)).toEqual([first]);
});

/*
 * Whoever puts something in the Trash takes the drive's lock first and looks at the database's clock then. One that
 * looked before it waited, or at a server's own clock that is behind, would say a time before what was counted
 * meanwhile: it would go with that.
 */
describe('put in the Trash while the question was answered, by a server whose clock is behind', () => {
    type Put = { workspaceId: string; nodeId: string; writer: string };
    test.each<[string, (put: Put, by: string) => Promise<unknown>]>([
        ['one', (put) => drive.trashNode(put)],
        ['several', ({ nodeId, ...put }) => drive.trashNodes({ ...put, nodeIds: [nodeId] })],
        ['an operator’s removal', (put) => drive.removeNode(put)],
        [
            'a copy its maker may not delete',
            async (put, by) => {
                const row = await rowOf(put.nodeId);
                return drive.removeUnsharedCopy({
                    ...put,
                    versionId: row.currentVersionId!,
                    parentId: row.parentId!,
                    metadataVersion: CREATED_METADATA_VERSION,
                    writer: by,
                });
            },
        ],
    ])('it stays: %s', async (_, put) => {
        // In a family's folder, with somebody in it who may not delete her files.
        const [writer, ben] = [ana.userId, await person(0n)];
        const { areaIds } = await createTestFamily({
            organizerId: writer,
            members: [{ userId: ben.userId }],
        });
        const workspaceId = areaIds[0]!;
        for (const userId of [writer, ben.userId]) await holdKey(workspaceId, userId);
        const folder = driveOf(workspaceId, writer);
        const top = await folder.root();
        const [counted, item] = [await folder.file(top), await folder.file(top)];
        await drive.trashNode({ workspaceId, nodeId: counted.id, writer });
        vi.useFakeTimers({ toFake: ['Date'], now: Date.now() - 3_600_000 });
        try {
            let putting!: Promise<unknown>;
            await db.transaction(async (tx) => {
                await drive.lockWorkspace(tx, workspaceId);
                putting = put({ workspaceId, nodeId: item.id, writer }, ben.userId);
                await waited();
                // Somebody else's, which is in the figures.
                await tx.execute(
                    sql`update drive_nodes set trashed_at = date_trunc('milliseconds', clock_timestamp())
                        where id = ${counted.id}::uuid`,
                );
                await tx.execute(sql`select pg_sleep(0.005)`);
            });
            await putting;
        } finally {
            vi.useRealTimers();
        }
        const [was, is] = [await rowOf(counted.id), await rowOf(item.id)];
        expect(is.trashedAt).not.toBeNull();
        const upTo = was.trashedAt!.toISOString().replace('Z', '000Z');
        expect(await drive.emptyTrash(workspaceId, { writer, upTo })).toMatchObject({ purged: 1 });
        expect(await left(counted, item)).toEqual([item]);
    });
});
