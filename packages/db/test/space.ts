import { historyKeyId } from '@hushos/crypto/history';
import { eq, sql } from 'drizzle-orm';
import { db } from '../src/client';
import { driveRoom, workspaceStorage } from '../src/schema';
import { createTestFamily, holdOwnWorkspace } from './helpers';
import { buffer } from './history-device';
import { ago, currentOf, earlierOf, familyPays, setVersion } from './keep-versions';
import { account, driveOf, holdKey, type Item } from './kept-device';

/* For the tests of whose space earlier versions use: drives of a few MiB, or a family's pool of a few GiB. */

export const MIB = 1n << 20n;
export const GIB = 1n << 30n;
export const DAY = 24 * 60 * 60 * 1000;

export type Drives = ReturnType<typeof driveOf>;
export type Place = Drives & { base: Item; userId: string };

/* Somebody with a drive of their own, of so much space without any plan. */
export async function person(space: bigint): Promise<Place> {
    const made = await account();
    await holdOwnWorkspace(made);
    const own = driveOf(made.workspaceId, made.userId);
    await db
        .update(workspaceStorage)
        .set({ baseQuotaBytes: space })
        .where(eq(workspaceStorage.workspaceId, made.workspaceId));
    return { ...own, base: await own.root(), userId: made.userId };
}
/* Two people in a family with a folder both hold, or so many `areas`, and a plan of so much space. */
export async function familyWith(space: bigint, areas = 1) {
    const [ana, ben] = [await person(0n), await person(0n)];
    const { groupId, areaIds } = await createTestFamily({
        organizerId: ana.userId,
        members: [{ userId: ben.userId }],
        pooled: true,
        areas,
    });
    const folders: Place[] = [];
    await familyPays(groupId, { until: new Date(Date.now() + 100 * DAY), quotaBytes: space });
    for (const id of areaIds) {
        for (const { userId } of [ana, ben]) await holdKey(id, userId);
        const drives = driveOf(id, ana.userId);
        folders.push({ ...drives, base: await drives.root(), userId: ana.userId });
    }
    return { ana, ben, folder: folders[0]!, folders, groupId };
}

/* What an upload is told: `done`, or why not. */
export const told = (work: Promise<unknown>) =>
    work.then(
        () => 'done',
        (error: unknown) => (error instanceof Error ? error.message : String(error)),
    );
/* A new file, or a file saved over, of so many bytes. */
export const add = async (to: Place, size: bigint, by = to.userId) =>
    (await to.upload({ into: to.base, size }, by)).finish();
export async function save(to: Place, item: Item, size: bigint, by = to.userId) {
    const keyId = buffer(await historyKeyId(item.key));
    await (await to.upload({ onto: item, keyId, size }, by)).finish();
    return currentOf(item);
}
/*
 * A file that has been saved over: its sizes, the first the longest ago. Each was the file for ten days, and was
 * replaced so many days ago as `replaced` says (or 60 days, and ten fewer for each after it), guarded no more.
 */
export async function fileOf(to: Place, sizes: readonly bigint[], replaced?: readonly number[]) {
    const item = await add(to, sizes[0]!);
    for (const size of sizes.slice(1)) await save(to, item, size);
    const earlier = await earlierOf(item);
    for (const [index, { id }] of earlier.entries()) {
        const days = replaced ? replaced[index]! : 60 - 10 * index;
        await setVersion(id, {
            readyAt: ago(`${days + 10} days`),
            supersededAt: ago(`${days} days`),
            guardUntil: null,
        });
    }
    return { item, earlier: earlier.map(({ id }) => id) };
}

export async function storageOf(workspaceId: string) {
    const [row] = await db
        .select()
        .from(workspaceStorage)
        .where(eq(workspaceStorage.workspaceId, workspaceId));
    return row!;
}
/* What a drive holds, in MiB: all of it, what its files are now, and what is being uploaded. */
export async function heldBy({ workspaceId }: { workspaceId: string }) {
    const { usedBytes, presentBytes, reservedBytes } = await storageOf(workspaceId);
    return {
        used: Number(usedBytes / MIB),
        present: presentBytes === null ? null : Number(presentBytes / MIB),
        reserved: Number(reservedBytes / MIB),
    };
}
export const setStorage = (
    { workspaceId }: { workspaceId: string },
    to: Partial<typeof workspaceStorage.$inferInsert>,
) => db.update(workspaceStorage).set(to).where(eq(workspaceStorage.workspaceId, workspaceId));

export const owed = () => db.select().from(driveRoom);
/* As if an hour had gone by, or whatever else a row of `drive_room` waits for. */
export const dueAgain = () => db.update(driveRoom).set({ lookAt: sql`now()` });
export const thereIs = async (item: Item) => (await earlierOf(item)).map(({ id }) => id);
