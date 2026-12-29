import { eq, inArray, sql } from 'drizzle-orm';
import { Client } from 'pg';
import { afterAll, beforeEach, describe, expect, test, vi } from 'vitest';

vi.mock('@hushos/env/versions', () => ({ versionsEnv: { DRIVE_KEEP_VERSIONS_ENABLED: true } }));
vi.mock('@hushos/env/billing', async (importOriginal) => ({
    ...(await importOriginal<object>()),
    billingEnv: { BILLING_PROVIDER: 'polar' },
}));

import { closeDatabase, resetDatabase, setTestMember, statements } from '../test/helpers';
import {
    ago,
    currentOf,
    earlierOf,
    familyPays,
    restore,
    setVersion,
    versionRow,
    waited,
} from '../test/keep-versions';
import type { Item } from '../test/kept-device';
import {
    add,
    DAY,
    dueAgain,
    familyWith,
    fileOf,
    GIB,
    heldBy,
    MIB,
    owed,
    person,
    save,
    setStorage,
    storageOf,
    thereIs,
    told,
    type Place,
} from '../test/space';
import { db } from './client';
import * as drive from './drive';
import { makeRoom } from './make-room';
import { driveObjectDeletions, driveRoom, fileVersions } from './schema';

/*
 * Which earlier versions go to make room, and which never do (docs/version-history-design.md 1, 3). The drives are of
 * a few MiB or GiB, and what a version's times and marks say is written here; what is left is counted by hand.
 */
beforeEach(resetDatabase);
afterAll(closeDatabase);

const later = (time: string) => sql`now() + ${time}::interval`;
/* The drive has only so much space from now on, and so much is owed; `wanted`: an upload waits as well. */
async function owes(own: Place, space: bigint, wanted?: bigint) {
    await setStorage(own, { baseQuotaBytes: space });
    await db.delete(driveRoom).where(eq(driveRoom.workspaceId, own.workspaceId));
    await db.insert(driveRoom).values({
        workspaceId: own.workspaceId,
        keepTo: space,
        ...(wanted && { wanted, wantedAt: sql`now()` }),
    });
}
const run = async () => {
    const done = await makeRoom(60_000);
    expect(done).toMatchObject({ failed: 0, wrong: 0 });
    return done.purged;
};
/* So many MiB each, and how many days ago each earlier one was replaced. */
const files = (own: Place, sizes: number[], days: number[]) =>
    fileOf(
        own,
        sizes.map((size) => BigInt(size) * MIB),
        days,
    );

describe('what goes for space', () => {
    test('the longest ago replaced of the whole drive first, no more than it takes', async () => {
        const own = await person(100n * MIB);
        const a = await files(own, [1, 1, 1], [40, 9]);
        const b = await files(own, [2, 2, 1], [50, 20]);
        // 8 there: b's 2, a's 1, and b's other 2 are the oldest three.
        await owes(own, 4n * MIB);
        expect(await run()).toBe(3);
        expect(await heldBy(own)).toMatchObject({ used: 3, present: 2 });
        expect([await thereIs(a.item), await thereIs(b.item)]).toEqual([a.earlier.slice(1), []]);
        expect(await drive.auditUsage()).toEqual([]);
    });
    test('never a guarded one, one that waits for a manager’s device, or a file’s newest for a week', async () => {
        const own = await person(100n * MIB);
        const guarded = await files(own, [1, 1, 1], [20, 10]);
        await setVersion(guarded.earlier[0]!, { guardUntil: later('1 minute') });
        await setVersion(guarded.earlier[1]!, { guardUntil: later('1 minute') });
        const waits = await files(own, [1, 1, 1], [20, 10]);
        for (const id of waits.earlier) await setVersion(id, { keyIdWaits: true });
        const newest = await files(own, [1, 1, 1], [20, 6]);
        await owes(own, MIB);
        expect(await run()).toBe(1);
        expect(await thereIs(guarded.item)).toEqual(guarded.earlier);
        expect(await thereIs(waits.item)).toEqual(waits.earlier);
        expect(await thereIs(newest.item)).toEqual(newest.earlier.slice(1));
        // The week is over.
        await setVersion(newest.earlier[1]!, { supersededAt: ago('7 days 1 minute') });
        await dueAgain();
        expect(await run()).toBe(1);
    });
    test('nor one from before the file kept more: those have their 30 days', async () => {
        const own = await person(100n * MIB);
        const { item, earlier } = await files(own, [1, 1], [20]);
        await setVersion(earlier[0]!, { retained: false });
        await owes(own, MIB);
        expect(await run()).toBe(0);
        expect(await thereIs(item)).toEqual(earlier);
    });
    test('versions with the same bytes go together, or not at all, and never the present one’s', async () => {
        const own = await person(100n * MIB);
        const { item, earlier } = await files(own, [3, 1, 1], [40, 30]);
        // The first again, then something else: two versions have its 3 MiB, and one is the file later on.
        const again = await restore(own, item, earlier[0]!);
        const last = await save(own, item, MIB);
        const [, , third] = await thereIs(item);
        await setVersion(third!, { supersededAt: ago('20 days'), guardUntil: null });
        await setVersion(again, { supersededAt: ago('10 days'), guardUntil: later('1 day') });
        await owes(own, 2n * MIB);
        // 6 there: two of 1 may go, and the two versions of 3 hold each other.
        expect(await run()).toBe(2);
        expect(await thereIs(item)).toEqual([earlier[0], again]);
        expect(await currentOf(item)).toBe(last);
        await setVersion(again, { guardUntil: null });
        await dueAgain();
        expect(await run()).toBe(2);
        expect(await heldBy(own)).toMatchObject({ used: 1, present: 1 });
        // And where the file has those bytes itself, nothing is won by an earlier one of them.
        await setStorage(own, { baseQuotaBytes: 100n * MIB });
        const b = await files(own, [2, 1], [40]);
        await restore(own, b.item, b.earlier[0]!);
        for (const { id } of await earlierOf(b.item))
            await setVersion(id, { supersededAt: ago('20 days'), guardUntil: null });
        await owes(own, MIB);
        expect(await run()).toBe(1);
        expect(await thereIs(b.item)).toEqual(b.earlier);
    });
    test('its bytes stay at the replica for three days, those a person deleted for as long as ever', async () => {
        const own = await person(100n * MIB);
        const { item, earlier } = await files(own, [1, 1, 1], [40, 30]);
        const objects = await Promise.all(
            earlier.map(async (id) => (await versionRow(id)).objectId!),
        );
        await owes(own, 2n * MIB);
        expect(await run()).toBe(1);
        await drive.discardVersion(own.workspaceId, earlier[1]!, own.userId);
        const days = async (objectId: string) => {
            await drive.markPrimaryDeleted(objectId, new Date(Date.now() + 14 * 24 * 3600_000));
            const [row] = await db
                .select({
                    days: sql<number>`round(extract(epoch from delete_replica_after - now()) / 86400)::int`,
                })
                .from(driveObjectDeletions)
                .where(eq(driveObjectDeletions.objectId, objectId));
            return row!.days;
        };
        expect([await days(objects[0]!), await days(objects[1]!)]).toEqual([3, 14]);
        // One that was done with before there was a replica to clear counts its days from then.
        await db
            .update(driveObjectDeletions)
            .set({ doneAt: sql`now()`, primaryDeletedAt: ago('1 day'), deleteReplicaAfter: null });
        await drive.reopenDeletions(14);
        const rows = await db
            .select({
                id: driveObjectDeletions.objectId,
                days: sql<number>`round(extract(epoch from delete_replica_after - now()) / 86400)::int`,
            })
            .from(driveObjectDeletions);
        expect(new Map(rows.map(({ id, days: left }) => [id, left]))).toEqual(
            new Map([
                [objects[0], 2],
                [objects[1], 13],
            ]),
        );
        expect(await thereIs(item)).toEqual([]);
    });
});

test('its bytes stay for as long as ever where another version had them, that a person deleted', async () => {
    const own = await person(100n * MIB);
    const { item, earlier } = await files(own, [1, 1], [40]);
    const again = await restore(own, item, earlier[0]!);
    await save(own, item, MIB);
    await drive.discardVersion(own.workspaceId, again, own.userId);
    await setVersion((await thereIs(item)).at(-1)!, { guardUntil: null });
    const { objectId } = await versionRow(earlier[0]!);
    await owes(own, 2n * MIB);
    expect(await run()).toBe(1);
    const rows = await db
        .select({ objectId: driveObjectDeletions.objectId, days: driveObjectDeletions.replicaDays })
        .from(driveObjectDeletions);
    expect(rows).toEqual([{ objectId, days: null }]);
});

describe('what goes past twice the space, for an upload that waits', () => {
    test('a link’s first, then the shortest the file, today’s after those, protected ones last, and never what a link replaced', async () => {
        const own = await person(100n * MIB);
        const was = async (days: string, stood: string, more: object = {}) => {
            const { item, earlier } = await fileOf(own, [MIB, 1024n]);
            await setVersion(earlier[0]!, {
                readyAt: sql`now() - ${days}::interval - ${stood}::interval`,
                supersededAt: ago(days),
                ...more,
            });
            return item;
        };
        const guardUntil = later('7 days');
        // All of them the newest of their file for less than a week: none goes just to make room.
        const month = await was('5 days', '30 days');
        const hour = await was('4 days', '1 hour');
        const link = await was('3 days', '60 days', { linkOwn: true });
        const today = await was('3 hours', '1 minute');
        const long = await was('2 days', '90 days', { guardUntil });
        const short = await was('2 hours', '1 second', { guardUntil });
        const replaced = await was('2 hours', '1 second', { guardUntil, linkReplaced: true });
        const order = [link, hour, month, today, short, long];
        for (let gone = 0; gone <= order.length; gone++) {
            for (const [index, item] of order.entries())
                expect((await thereIs(item)).length, `${index} of ${gone} gone`).toBe(
                    index < gone ? 0 : 1,
                );
            // An upload the files leave room for is a quarter of a MiB too large for twice the space.
            const { usedBytes } = await storageOf(own.workspaceId);
            const space = BigInt(order.length - gone + 1) * MIB - MIB / 2n;
            await owes(own, space, 2n * space + MIB / 4n - usedBytes);
            expect(await run()).toBe(gone < order.length ? 1 : 0);
        }
        expect(await thereIs(replaced)).toHaveLength(1);
    });
});

describe('an attack that writes over every file', () => {
    /* So many files, the drive full but for one of them, each as it was for months. */
    async function drives(count: number) {
        const own = await person(BigInt(count + 1) * MIB);
        const good = new Map<Item, string>();
        for (let i = 0; i < count; i++) {
            const item = await add(own, MIB);
            const id = await currentOf(item);
            await setVersion(id, { readyAt: ago(`${60 + i} days`) });
            good.set(item, id);
        }
        return { own, good };
    }
    /* Whatever an upload is told to wait for, the worker does, and it asks again. */
    async function writes(own: Place, item: Item) {
        for (let tries = 0; ; tries++) {
            const said = await told(save(own, item, MIB));
            if (said !== 'making-room' || tries === 3) return said;
            await makeRoom(60_000);
        }
    }
    test.each([2, 10])(
        '%i times: the one from before is there of each file, as they all fit in the space once more',
        async (times) => {
            const { own, good } = await drives(12);
            for (let round = 0; round < times; round++)
                for (const item of good.keys()) expect(await writes(own, item)).toBe('done');
            await dueAgain();
            await makeRoom(60_000);
            for (const [item, id] of good) expect(await thereIs(item)).toContain(id);
            expect(await drive.auditUsage()).toEqual([]);
        },
        120_000,
    );
    test('where the protected ones alone are more than the space, those that were the file the shortest go', async () => {
        const { own, good } = await drives(6);
        // Somebody else’s saves are guarded as well: each file has one that stood a day, before the attack.
        const day = new Map<Item, string>();
        for (const [item] of good) {
            await setStorage(own, { baseQuotaBytes: 100n * MIB });
            await save(own, item, MIB);
            const id = await currentOf(item);
            await setVersion(id, { readyAt: ago('2 days') });
            day.set(item, id);
        }
        for (const id of good.values())
            await setVersion(id, { supersededAt: ago('2 days'), guardUntil: later('5 days') });
        await setStorage(own, { baseQuotaBytes: 7n * MIB });
        for (let round = 0; round < 3; round++)
            for (const item of good.keys()) expect(await writes(own, item)).toBe('done');
        for (const [item, id] of good) expect(await thereIs(item)).toContain(id);
        const left = await Promise.all(
            [...day].map(async ([item, id]) => (await thereIs(item)).includes(id)),
        );
        expect(left.filter(Boolean).length).toBeLessThan(6);
        expect(await drive.auditUsage()).toEqual([]);
    }, 120_000);
});

describe('whose room it is', () => {
    test('a family’s: any of its drives’ versions go, the longest ago replaced first, and none once its plan is over', async () => {
        const { ana, folder, groupId } = await familyWith(9n * GIB);
        const own = await fileOf(ana, [2n * GIB, GIB], [50]);
        const shared = await fileOf(folder, [2n * GIB, 2n * GIB, GIB], [60, 40]);
        expect(await told(add(folder, 4n * GIB))).toBe('done');
        await familyPays(groupId, null);
        expect(await run()).toBe(0);
        await familyPays(groupId, { until: new Date(Date.now() + 9e9), quotaBytes: 9n * GIB });
        await dueAgain();
        // 12 of 9: the folder's oldest, then Ana's.
        expect(await run()).toBe(2);
        expect([await thereIs(own.item), await thereIs(shared.item)]).toEqual([
            [],
            shared.earlier.slice(1),
        ]);
    });
    test('nobody’s, once the drive of somebody who joined a family is in its pool', async () => {
        const { ana, folder } = await familyWith(3n * GIB);
        const { item, earlier } = await fileOf(ana, [GIB, GIB, GIB], [50, 40]);
        await add(folder, MIB);
        // The pool has too much. That is for the pool to say.
        await db.delete(driveRoom);
        await db.insert(driveRoom).values({ workspaceId: ana.workspaceId, keepTo: GIB });
        expect(await run()).toBe(0);
        expect(await owed()).toEqual([]);
        expect(await thereIs(item)).toEqual(earlier);
    });
});

describe('a run’s time', () => {
    /* As if every look at the clock came a second after the last: a run of so many of them. */
    async function runOf(looks: number) {
        const [now, clock] = [Date.now(), vi.spyOn(Date, 'now')];
        let at = 0;
        clock.mockImplementation(() => now + 1_000 * at++);
        try {
            return await makeRoom(looks * 1_000);
        } finally {
            clock.mockRestore();
        }
    }
    /* A drive whose earlier versions all have to go: one of each of so many files. */
    async function full(count: number) {
        const own = await person(100n * MIB);
        for (let i = 0; i < count; i++) await files(own, [1, 1], [40]);
        await owes(own, BigInt(count) * MIB);
        return async () => count - Number((await heldBy(own)).used - count);
    }
    test('is one drive’s alone where no other waits', async () => {
        const gone = await full(12);
        expect(await runOf(40)).toMatchObject({ purged: 12 });
        expect(await gone()).toBe(12);
    });
    test('and goes round where others do', async () => {
        const both = [await full(12), await full(12)];
        await runOf(28);
        const gone = [await both[0]!(), await both[1]!()];
        expect(Math.min(...gone)).toBeGreaterThan(0);
        expect(Math.max(...gone)).toBeLessThan(12);
    });
});

describe('asked again once it has the drive', () => {
    /* The worker is at the drive's lock, where it knows already what would go, as `between` happens. */
    async function meanwhile(own: Place, between: () => Promise<unknown>) {
        let work!: ReturnType<typeof makeRoom>;
        await db.transaction(async (tx) => {
            await drive.lockWorkspace(tx, own.workspaceId);
            work = makeRoom(60_000);
            await waited();
            await between();
        });
        expect(await work).toMatchObject({ purged: 0, failed: 0 });
    }
    test('nothing goes where there is room by now', async () => {
        const own = await person(100n * MIB);
        const { item, earlier } = await files(own, [2, 2, 1], [40, 30]);
        await owes(own, 3n * MIB);
        await meanwhile(own, () => setStorage(own, { baseQuotaBytes: 5n * MIB }));
        expect(await thereIs(item)).toEqual(earlier);
    });
    test('nor where another worker was done with it', async () => {
        const own = await person(100n * MIB);
        const { item, earlier } = await files(own, [2, 2, 1], [40, 30]);
        await owes(own, 3n * MIB);
        await meanwhile(own, () => db.delete(driveRoom));
        expect(await thereIs(item)).toEqual(earlier);
    });
    test('nor where a family has more by now', async () => {
        const { ben, folder, groupId } = await familyWith(3n * GIB);
        const { item, earlier } = await fileOf(ben, [GIB, GIB, GIB], [50, 40]);
        await add(folder, MIB);
        const until = new Date(Date.now() + 100 * DAY);
        await meanwhile(ben, () => familyPays(groupId, { until, quotaBytes: 4n * GIB }));
        expect(await thereIs(item)).toEqual(earlier);
    });
    test('nor for a family that somebody has left with their files', async () => {
        const { ana, ben, folder, groupId } = await familyWith(3n * GIB);
        const { item, earlier } = await fileOf(ben, [GIB, GIB, GIB], [50, 40]);
        await add(folder, MIB);
        expect(await owed()).toHaveLength(1);
        await meanwhile(ben, async () => {
            await setTestMember({ groupId, userId: ben.userId, state: 'left' });
            // The family still has too much, but none of it is his.
            await setStorage(ana, { usedBytes: 4n * GIB });
        });
        expect(await thereIs(item)).toEqual(earlier);
    });
});

describe('an upload that waited and gets in while the worker is at it', () => {
    const plan = (space: bigint) => ({ until: new Date(Date.now() + 9e9), quotaBytes: space });
    /*
     * A pool of 6 that holds 12, all but 3 of it protected versions, and an upload of 2 that waits: Ana's first goes,
     * then one of the folder's. Her other would be the last. \`between\`: the worker is done with Ana's and waits for the
     * folder, which the test has.
     */
    async function meanwhile(
        between: (at: { ana: Place; ben: Place; hers: string }) => Promise<unknown>,
        { after = async () => {}, purged = 1 } = {},
    ) {
        const { ana, ben, folder, groupId } = await familyWith(100n * GIB);
        const first = await fileOf(ana, [GIB, GIB]);
        const second = await fileOf(
            folder,
            Array.from({ length: 8 }, () => GIB),
        );
        const last = await fileOf(ana, [GIB, GIB]);
        for (const [{ earlier }, stood] of [
            [first, '1 minute'],
            [second, '1 day'],
            [last, '90 days'],
        ] as const)
            for (const id of earlier)
                await setVersion(id, {
                    readyAt: sql`now() - interval '2 days' - ${stood}::interval`,
                    supersededAt: ago('2 days'),
                    guardUntil: later('7 days'),
                });
        await familyPays(groupId, plan(6n * GIB));
        expect(await told(add(ben, 2n * GIB))).toBe('making-room');
        let work!: ReturnType<typeof makeRoom>;
        await db.transaction(async (tx) => {
            await drive.lockWorkspace(tx, folder.workspaceId);
            work = makeRoom(60_000);
            await waited();
            expect(await thereIs(first.item)).toEqual([]);
            await between({ ana, ben, hers: last.earlier[0]! });
        });
        await after();
        expect(await work).toMatchObject({ purged, failed: 0 });
        expect(await thereIs(second.item)).toHaveLength(second.earlier.length + 1 - purged);
        return ben;
    }
    test('costs no other version, once it is in', async () => {
        await meanwhile(async ({ ana, ben, hers }) => {
            await drive.discardVersion(ana.workspaceId, hers, ana.userId);
            expect(await told(add(ben, 2n * GIB))).toBe('done');
        });
        expect(await drive.auditUsage()).toEqual([]);
    });
    test('nor one after a larger one that room was made for instead, and that never came', async () => {
        const large = (5n * GIB) / 2n;
        const ben = await meanwhile(
            async ({ ben }) => expect(await told(add(ben, large))).toBe('making-room'),
            // 11 and two and a half are past 12: two of the folder's go for it.
            { purged: 3 },
        );
        expect(await owed()).toMatchObject([{ wanted: null }]);
        // With this one there are 10 of 12: the other would be too much again.
        expect(await told(add(ben, GIB))).toBe('done');
        await dueAgain();
        expect(await run()).toBe(0);
    });
    test('nor where that is between what is read of the drives and of who waits', async () => {
        const tables = new Client({ connectionString: process.env.DATABASE_URL });
        await tables.connect();
        try {
            await meanwhile(
                async ({ ana, ben }) => {
                    // The same, by hand: nobody reads what a drive holds until it is written.
                    await tables.query('begin');
                    await tables.query('lock table workspace_storage in access exclusive mode');
                    const adds =
                        'update workspace_storage set used_bytes = used_bytes + $2 where workspace_id = $1';
                    await tables.query(adds, [ana.workspaceId, String(-GIB)]);
                    await tables.query(adds, [ben.workspaceId, String(2n * GIB)]);
                    await tables.query('update drive_room set wanted = null, wanted_at = null');
                },
                {
                    after: async () => {
                        await waited();
                        await tables.query('commit');
                    },
                },
            );
        } finally {
            await tables.end();
        }
    });
    test('is still waited for where it came as the worker was done with another', async () => {
        const own = await person(100n * MIB);
        await owes(own, 100n * MIB, MIB);
        let work!: ReturnType<typeof makeRoom>;
        await db.transaction(async (tx) => {
            // Told to wait, though not yet to be seen by who looks.
            await tx.update(driveRoom).set({
                wanted: 2n * MIB,
                wantedAt: sql`clock_timestamp()`,
                askedAt: sql`clock_timestamp()`,
                // This run doesn't come to it again.
                lookAt: later('1 minute'),
            });
            work = makeRoom(60_000);
            await waited();
        });
        expect(await work).toMatchObject({ looked: 1, failed: 0 });
        expect(await owed()).toMatchObject([{ wanted: 2n * MIB }]);
    });
});

describe('the database', () => {
    const purge = (own: Place, item: Item, ids: string[], why: 'room' | 'crowded') =>
        told(
            db.transaction(async (tx) => {
                await drive.lockWorkspace(tx, own.workspaceId);
                await drive.purgeVersions(
                    tx,
                    own.workspaceId,
                    item.id,
                    inArray(fileVersions.id, ids),
                    why,
                );
            }),
        );
    test('refuses by itself what must not go for either', async () => {
        const own = await person(100n * MIB);
        const { item, earlier } = await files(own, [1, 1, 1, 1], [20, 10, 6]);
        const [first, second, newest] = earlier as [string, string, string];
        await setVersion(second, { guardUntil: later('1 hour') });
        for (const [ids, why, goes] of [
            [[newest], 'room', false],
            [[second], 'room', false],
            [[second], 'crowded', true],
        ] as const) {
            const said = await purge(own, item, [...ids], why);
            expect([ids, why, said === 'done']).toEqual([ids, why, goes]);
        }
        await setVersion(first, { guardUntil: later('1 hour'), linkReplaced: true });
        expect(await purge(own, item, [first], 'crowded')).not.toBe('done');
        await setVersion(first, { guardUntil: null });
        await setVersion(newest, { keyIdWaits: true });
        expect(await purge(own, item, [newest], 'crowded')).not.toBe('done');
        expect(await purge(own, item, [first], 'crowded')).toBe('done');
        expect(await thereIs(item)).toEqual([newest]);
    });
});

test('it asks three short things and nothing of any file where nobody owes room', async () => {
    const own = await person(100n * MIB);
    await files(own, [1, 1], [20]);
    expect(await statements(() => makeRoom(60_000))).toBe(3);
});
