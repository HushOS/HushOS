import { and, eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';

const setting = vi.hoisted(() => {
    process.env.PGOPTIONS = '-c search_path=clock,pg_catalog,public';
    return { on: true };
});
vi.mock('@hushos/env/versions', () => ({
    versionsEnv: {
        get DRIVE_KEEP_VERSIONS_ENABLED() {
            return setting.on;
        },
    },
}));
vi.mock('@hushos/env/billing', async (importOriginal) => ({
    ...(await importOriginal<object>()),
    billingEnv: { BILLING_PROVIDER: 'polar' },
}));

import { setClock, startClock, stopClock } from '../test/clock';
import { closeDatabase, resetDatabase } from '../test/helpers';
import {
    billingHears,
    currentOf,
    earlierOf,
    familyPays,
    manyMore,
    personPays,
    restore,
    saveOver,
    setVersion,
} from '../test/keep-versions';
import { type Item } from '../test/kept-device';
import { add, familyWith, fileOf, GIB, MIB, person, storageOf, type Place } from '../test/space';
import { clearEarlierVersions } from './clear-versions';
import { db } from './client';
import * as drive from './drive';
import { setVersionTime, type VersionTime } from './earlier-versions';
import { fileVersions } from './schema';
import { tellOfEndedPlans } from './version-notices';
import { goneByShorter, staysOf } from './version-stays';

/*
 * Until when earlier versions stay, held to what the worker then clears: the clock is set to right before and right
 * after each moment that was said.
 */
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const START = new Date('2025-06-15T12:00:00Z');
const later = (days: number, from = START) => new Date(from.getTime() + days * DAY);

let ana: Place;
let file: Item;
beforeAll(startClock);
beforeEach(async () => {
    setting.on = true;
    await resetDatabase();
    await setClock(START);
    ana = await person(GIB);
    file = await add(ana, MIB);
});
afterAll(async () => {
    await stopClock();
    await closeDatabase();
});

const paid = (until = later(500)) => personPays(ana.userId, { until, quotaBytes: 100n * GIB });
const choose = (keep: VersionTime, workspaceId = ana.workspaceId) =>
    db.transaction((tx) => setVersionTime(tx, workspaceId, keep));
/* Earlier versions of the file, replaced so many days ago, each guarded for so long after that. */
async function replaced(ago: number[], guards: number[] = [], item = file) {
    return manyMore(await currentOf(item), ago.length, (index) => {
        const supersededAt = later(-ago[index]!, new Date());
        return {
            retained: true,
            readyAt: new Date(supersededAt.getTime() - 1000),
            supersededAt,
            guardUntil: guards[index] ? later(guards[index]!, supersededAt) : null,
        };
    });
}
const stays = () => db.transaction((tx) => staysOf(tx, ana.workspaceId, file.id));
async function clear() {
    const { failed } = await clearEarlierVersions(60_000);
    expect(failed).toBe(0);
}
const there = async (item = file) => new Set<string>((await earlierOf(item)).map(({ id }) => id));
/*
 * Goes to right before and right after each moment said, and looks at what the worker leaves: a version is there until
 * its moment, and gone after it unless it may stay longer. How many moments that were.
 */
async function hold(said: Awaited<ReturnType<typeof stays>>) {
    const moments = [...new Set([...said.values()].map(({ until }) => until.getTime()))].sort(
        (a, b) => a - b,
    );
    for (const moment of moments)
        for (const at of [moment - MINUTE, moment + MINUTE]) {
            if (at <= Date.now()) continue;
            await setClock(new Date(at));
            await clear();
            const left = await there();
            for (const [id, { until, atLeast }] of said) {
                const [when, over] = [new Date(at).toISOString(), until.getTime() <= at];
                if (!over) expect(left, `${id} still there at ${when}`).toContain(id);
                else if (!atLeast) expect(left, `${id} gone at ${when}`).not.toContain(id);
            }
        }
    return moments.length;
}

describe('until when a version stays', () => {
    test('is when the worker takes it, of files saved over at any times, whatever was guarded', async () => {
        // The same numbers in every run.
        let seed = 7;
        const random = (most: number) => {
            seed = (seed * 48271) % 2147483647;
            return seed % most;
        };
        for (let round = 0; round < 6; round++) {
            await resetDatabase();
            await setClock(later(random(28)));
            ana = await person(GIB);
            file = await add(ana, MIB);
            await paid();
            const ago = Array.from({ length: 14 }, (_, index) => random(index < 7 ? 45 : 390));
            await replaced(
                ago,
                ago.map(() => [0, 7, 30, 45][random(4)]!),
            );
            await clear();
            const said = await stays();
            expect(new Set(said.keys())).toEqual(await there());
            expect(await hold(said)).toBeGreaterThan(3);
        }
    }, 120_000);

    test('is 30 days without a plan, and for one from before the file kept more', async () => {
        const [id] = await replaced([10]);
        expect((await stays()).get(id!)).toEqual({
            until: later(
                20,
                new Date((await earlierOf(file))[0]!.supersededAt!.getTime() + 10 * DAY),
            ),
            atLeast: false,
        });
        await paid();
        await setVersion(id!, { retained: false });
        const said = await stays();
        expect(said.get(id!)!.atLeast).toBe(false);
        await hold(said);
        expect(await there()).toEqual(new Set());
    });

    test('is a date a later save can’t bring forward: in a month that isn’t over, at least 30 days', async () => {
        await paid();
        const [id] = await replaced([10]);
        const said = (await stays()).get(id!)!;
        expect(said.atLeast).toBe(true);
        // Saved over on the 30th: that one is June's last, so this one goes, but not before it was said.
        await setClock(new Date('2025-06-30T12:00:00Z'));
        await saveOver(ana, file);
        await setClock(new Date(said.until.getTime() - MINUTE));
        await clear();
        expect(await there()).toContain(id);
        // With nothing saved over since, it is the month's last, once that is over.
        const [july] = await replaced([1]);
        expect((await stays()).get(july!)!.atLeast).toBe(true);
        await setClock(new Date('2025-08-02T12:00:00Z'));
        const settled = (await stays()).get(july!)!;
        expect(settled.atLeast).toBe(false);
        expect(settled.until > later(300)).toBe(true);
    });

    test('knows of a shorter time that was chosen today, and of a longer one', async () => {
        await paid();
        await replaced([10, 50, 100, 200]);
        await choose('30 days');
        const said = await stays();
        const tomorrow = Date.now() + DAY;
        const old = [...said.values()].filter(({ until }) => until.getTime() <= tomorrow + MINUTE);
        expect(old).toHaveLength(3);
        await hold(said);
        expect(await there()).toEqual(new Set());

        await choose('10 years');
        const [id] = await replaced([50]);
        expect((await stays()).get(id!)!.until > later(3000)).toBe(true);
    });

    test('is 30 days off at least once a plan has ended, and settled when everybody was told', async () => {
        await paid(later(5));
        await replaced([100, 200]);
        await setClock(later(6));
        await billingHears();
        const before = await stays();
        expect(before.size).toBe(2);
        for (const { until, atLeast } of before.values()) {
            expect(atLeast).toBe(true);
            expect(Math.abs(until.getTime() - Date.now() - 30 * DAY)).toBeLessThan(MINUTE);
        }
        await clear();
        await tellOfEndedPlans({ send: async () => {} });
        const said = await stays();
        for (const { until, atLeast } of said.values()) {
            expect(atLeast).toBe(false);
            expect(Math.abs(until.getTime() - Date.now() - 30 * DAY)).toBeLessThan(MINUTE);
        }
        await hold(said);
        expect(await there()).toEqual(new Set());
    });

    test('is not known in a family whose plan can’t be read', async () => {
        const { folder, groupId } = await familyWith(10n * GIB);
        const { item, earlier } = await fileOf(folder, [MIB, MIB], [100]);
        const said = () => db.transaction((tx) => staysOf(tx, folder.workspaceId, item.id));
        expect([...(await said()).keys()]).toEqual(earlier);
        await familyPays(groupId, { until: later(500), quotaBytes: 10n * GIB, unread: true });
        expect((await said()).size).toBe(0);
    });

    test('is not said of one whose key a manager’s device has to compare first', async () => {
        const [waiting, other] = await replaced([10, 9]);
        await setVersion(waiting!, { keyIdWaits: true });
        expect([...(await stays()).keys()]).toEqual([other]);
    });
});

describe('the list of a file’s versions', () => {
    const list = (userId = ana.userId, of = ana, item = file) =>
        drive.listHistory({
            workspaceId: of.workspaceId,
            nodeId: item.id,
            userId,
            after: null,
            pastKeys: true,
        });

    test('says how many there are, how long each stays and what one was restored from', async () => {
        await paid();
        const first = await currentOf(file);
        const wasThere = (await earlierOf(file)).length;
        expect(wasThere).toBe(0);
        await saveOver(ana, file);
        const restored = await restore(ana, file, first);
        const page = (await list())!;
        expect(page.earlier).toEqual({ versions: 2, mayDelete: true });
        const of = (id: string) => page.versions.find((version) => version.id === id)!.kept!;
        expect(of(restored)).toEqual({ restoredFromAt: expect.any(Date), stays: null });
        expect(of(first)).toEqual({ restoredFromAt: null, stays: (await stays()).get(first) });
        expect(of(first).stays!.until > new Date()).toBe(true);

        setting.on = false;
        const off = (await list())!;
        expect(off.earlier).toBeNull();
        expect(off.versions.map(({ kept }) => kept)).toEqual([null, null, null]);
    });

    test('counts those of every page, and whose they are: one of somebody else’s and it can’t be all', async () => {
        const { ana: manager, ben, folder } = await familyWith(10n * GIB);
        const item = await add(folder, MIB, ben.userId);
        const by = (userId: string) => list(userId, folder, item);
        await saveOver(folder, item, ben.userId);
        await manyMore(await currentOf(item), 60, () => ({ supersededAt: START }));
        expect((await by(ben.userId))!.earlier).toEqual({ versions: 61, mayDelete: true });
        // The present one is hers now, and nobody is asked about that.
        await saveOver(folder, item, manager.userId);
        expect((await by(ben.userId))!.earlier).toEqual({ versions: 62, mayDelete: true });
        await saveOver(folder, item, ben.userId);
        expect((await by(ben.userId))!.earlier).toEqual({ versions: 63, mayDelete: false });
        expect((await by(manager.userId))!.earlier).toEqual({ versions: 63, mayDelete: true });
    });

    test('deleting them all takes as many as somebody was asked about, or none', async () => {
        await replaced([10, 50, 51]);
        const page = (await list())!;
        const discard = (versions: number) =>
            drive.discardHistory({
                workspaceId: ana.workspaceId,
                nodeId: file.id,
                writer: ana.userId,
                whileCurrent: page.currentVersionId!,
                versionChanges: page.versionChanges!,
                versions,
            });
        expect(page.earlier!.versions).toBe(3);
        // The worker comes by while the question is on the screen.
        await clear();
        const left = await there();
        expect(left.size).toBeLessThan(3);
        expect(await discard(3)).toMatchObject({ status: 'moved' });
        expect(await there()).toEqual(left);
        expect(await discard(left.size)).toEqual({ status: 'ok', discarded: left.size });
    });
});

describe('what a shorter time deletes', () => {
    /* What really goes in the first run after it begins to count, and the bytes that come back. */
    async function chosen(keep: VersionTime, places: Place[]) {
        const held = async () => {
            let [versions, bytes] = [0, 0n];
            for (const { workspaceId } of places) {
                bytes += (await storageOf(workspaceId)).usedBytes;
                versions += await db.$count(
                    fileVersions,
                    and(
                        eq(fileVersions.workspaceId, workspaceId),
                        eq(fileVersions.status, 'ready'),
                    ),
                );
            }
            return { versions, bytes };
        };
        const before = await held();
        await choose(keep, places[0]!.workspaceId);
        await setClock(new Date(Date.now() + DAY + MINUTE));
        await clear();
        const after = await held();
        return { versions: before.versions - after.versions, bytes: before.bytes - after.bytes };
    }

    test('is what goes a day later, bytes that something else still has not among them', async () => {
        await paid();
        const { item, earlier } = await fileOf(
            ana,
            [2n * MIB, 3n * MIB, 5n * MIB, 7n * MIB, MIB],
            [200, 100, 50, 10],
        );
        // The file is again what it was 100 days ago: that version's bytes are the present one's too.
        await restore(ana, item, earlier[1]!);
        const said = await goneByShorter(ana.workspaceId, '30 days');
        expect(said).toEqual({ versions: 3, bytes: 7n * MIB });
        expect(await goneByShorter(ana.workspaceId, '1 year')).toEqual({ versions: 0, bytes: 0n });
        expect(await goneByShorter(ana.workspaceId, '10 years')).toEqual({
            versions: 0,
            bytes: 0n,
        });
        expect(await chosen('30 days', [ana])).toEqual(said);
    });

    test('leaves out what goes by then anyway', async () => {
        await paid();
        // The first two of May, of which the later stays for a year; and one that turns 365 days tomorrow.
        const { item } = await fileOf(ana, [MIB, 2n * MIB, 3n * MIB, MIB], [364.5, 42, 40]);
        const said = await goneByShorter(ana.workspaceId, '30 days');
        expect(said).toEqual({ versions: 1, bytes: 3n * MIB });
        expect((await chosen('30 days', [ana])).versions).toBe(3);
        expect(await there(item)).toEqual(new Set());
    });

    test('is of all of a family’s folders, and of nobody’s own files', async () => {
        const { ana: manager, folder, folders, groupId } = await familyWith(10n * GIB, 2);
        await familyPays(groupId, { until: later(500), quotaBytes: 10n * GIB });
        await fileOf(folder, [2n * MIB, MIB], [100]);
        await fileOf(folders[1]!, [8n * MIB, MIB], [100]);
        await fileOf(manager, [4n * MIB, MIB], [100]);
        expect(await goneByShorter(folder.workspaceId, '30 days')).toEqual({
            versions: 2,
            bytes: 10n * MIB,
        });
        expect(await goneByShorter(manager.workspaceId, '30 days')).toEqual({
            versions: 1,
            bytes: 4n * MIB,
        });
    });

    test('is not known without a plan, and not where it takes too long: nobody waits for a lock', async () => {
        await fileOf(ana, [2n * MIB, MIB], [100]);
        expect(await goneByShorter(ana.workspaceId, '30 days')).toBeNull();
        await paid();
        expect(await goneByShorter(ana.workspaceId, '30 days')).not.toBeNull();
        await db.transaction(async (tx) => {
            await tx.execute(sql`lock table file_versions in access exclusive mode`);
            const asked = Date.now();
            expect(await goneByShorter(ana.workspaceId, '30 days')).toBeNull();
            expect(Date.now() - asked).toBeLessThan(10_000);
        });
        // The drive's own lock, which every save holds, is none of its business.
        await db.transaction(async (tx) => {
            await tx.execute(
                sql`select 1 from workspaces where id = ${ana.workspaceId} for update`,
            );
            expect(await goneByShorter(ana.workspaceId, '30 days')).not.toBeNull();
        });
    }, 30_000);
});
