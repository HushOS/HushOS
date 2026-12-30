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
    versionRow,
} from '../test/keep-versions';
import { type Item } from '../test/kept-device';
import { add, familyWith, fileOf, GIB, MIB, person, storageOf, type Place } from '../test/space';
import { clearEarlierVersions } from './clear-versions';
import { db } from './client';
import * as drive from './drive';
import { isPast, pastFrom, setVersionTime, type VersionTime } from './earlier-versions';
import { fileVersions, groupHolds } from './schema';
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
    test('is 30 days without a plan, and for one from before the file kept more', async () => {
        const [id] = await replaced([10]);
        const until = later(30, (await earlierOf(file))[0]!.supersededAt!);
        expect((await stays()).get(id!)).toEqual({ until, atLeast: false });
        await paid();
        await setVersion(id!, { retained: false });
        const said = await stays();
        // The next save counts it among the others, and then it may be the last of its month.
        expect(said.get(id!)).toEqual({ until, atLeast: true });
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
        // On the 31st, the one of the 1st is 30 days old: a save now makes it go 30 days from now.
        await setClock(new Date('2025-08-31T20:00:00Z'));
        const [august] = await replaced([30.5]);
        expect((await stays()).get(august!)).toMatchObject({ atLeast: true });
        expect((await stays()).get(august!)!.until > later(29, new Date())).toBe(true);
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

    test('is not promised of one replaced before one that waits, which may be the last of the month', async () => {
        await setClock(new Date('2025-07-05T12:00:00Z'));
        await paid();
        // The 10th and 20th of June, and of April.
        const [june, juneWaits, april, aprilWaits] = await replaced([25, 15, 86, 76]);
        for (const id of [juneWaits!, aprilWaits!]) await setVersion(id, { keyIdWaits: true });
        const inDays = async (days: number, id: string) =>
            later(days, (await versionRow(id)).supersededAt!);
        const said = await stays();
        // If that is settled before, it goes on the day the one of the 20th is 30 days old; in April, at once.
        expect(said).toEqual(
            new Map([[june!, { until: await inDays(30, juneWaits!), atLeast: true }]]),
        );
        await setVersion(aprilWaits!, { keyIdWaits: false });
        await clear();
        expect(await there()).toEqual(new Set([june, juneWaits, aprilWaits]));
        expect(await there()).not.toContain(april);
        const until = await inDays(365, aprilWaits!);
        expect((await stays()).get(aprilWaits!)).toEqual({ until, atLeast: false });
    });
});

test('a version is past its year at the first moment the worker’s rule says so, a 29th of February’s too', async () => {
    const keep = '1 year';
    const from = pastFrom(sql`replaced`, keep);
    // Every eight hours from before a 29th of February to after the next year's 1st of March.
    const { rows } = await db.execute<{ days: number; early: number; late: number }>(sql`
        select count(*)::int as days,
               count(*) filter (where exists (
                   select 1 from generate_series(past - interval '5 days', past, '1 hour') at
                   where at < past and ${isPast(sql`replaced`, keep, sql`at`)}))::int as early,
               count(*) filter (where not ${isPast(sql`replaced`, keep, sql`(past + interval '1 second')`)})::int as late
        from (select replaced, ${from} as past
              from generate_series('2024-01-01T05:00Z'::timestamptz, '2025-03-05T05:00Z', '8 hours') replaced
             ) each_one`);
    expect(rows).toEqual([{ days: 1288, early: 0, late: 0 }]);
});

/* The same numbers in every run. */
function dice(seed: number) {
    let state = seed;
    return (most: number) => {
        state = (state * 48271) % 2147483647;
        return state % most;
    };
}
/*
 * A file with versions of three years up to now, more of them at the ends of months and around the 29th of February:
 * some guarded, some that came through a link, and some that wait for a manager's device.
 */
async function threeYears(random: (most: number) => number) {
    const item = await add(ana, MIB);
    const now = Date.now();
    const edges: number[] = [];
    const month = new Date(now);
    for (let back = 0; back < 36; back++) {
        const first = Date.UTC(month.getUTCFullYear(), month.getUTCMonth() - back, 1);
        if (random(3) === 0) edges.push(first - 1 - random(3_600_000), first + random(3_600_000));
        // The 28th and the 29th of February, or the days before the end of any other month.
        if (new Date(first).getUTCMonth() === 2)
            edges.push(first - 12 * 3_600_000, first - 1.5 * DAY);
    }
    const some = Array.from({ length: 60 }, () => now - random(3 * 365 * 24 * 60) * MINUTE);
    const at = [...edges, ...some].filter((each) => each < now);
    const ids = await manyMore(await currentOf(item), at.length, (index) => {
        const supersededAt = new Date(at[index]!);
        const days = [0, 0, 7, 30, 45][random(5)]!;
        return {
            retained: true,
            readyAt: new Date(at[index]! - 1000),
            supersededAt,
            guardUntil: days ? later(days, supersededAt) : null,
            linkOwn: random(6) === 0,
            linkReplaced: random(6) === 0,
            keyIdWaits: random(6) === 0,
        };
    });
    return { item, ids };
}
const staysIn = (item: Item) => db.transaction((tx) => staysOf(tx, ana.workspaceId, item.id));

describe('day by day', () => {
    /*
     * The worker comes once a day, and every third hour around the end of February. Meanwhile files are saved over,
     * and what waits is settled. Whatever was said of a version on any day before: it doesn't go earlier, and where
     * that was the day, not later either.
     */
    test('a version goes on the day it was said to', async () => {
        const random = dice(11);
        const moments: number[] = [];
        for (let day = Date.parse('2025-01-25'); day < Date.parse('2025-03-06'); day += DAY) {
            const often = ['02-28', '03-01'].includes(new Date(day).toISOString().slice(5, 10));
            for (let hour = often ? 0 : random(24); hour < 24; hour += often ? 3 : 24)
                moments.push(day + hour * 60 * MINUTE + random(60) * MINUTE);
        }
        await setClock(new Date('2025-01-25'));
        ana = await person(GIB);
        await paid(new Date('2027-06-01'));
        const files = [await threeYears(random), await threeYears(random)];
        const notBefore = new Map<string, number>();
        const notAfter = new Map<string, number>();
        const seen = files.map(() => new Set<string>());
        let [went, exact] = [0, 0];
        for (const moment of moments) {
            await setClock(new Date(moment));
            for (const { item, ids } of files) {
                if (random(12) === 0) await saveOver(ana, item);
                const waiting = ids[random(ids.length)]!;
                if (random(8) === 0) await setVersion(waiting, { keyIdWaits: false });
            }
            await clear();
            const when = new Date(moment).toISOString();
            for (const [index, { item }] of files.entries()) {
                const left = await there(item);
                for (const id of seen[index]!) {
                    const [least, most] = [notBefore.get(id), notAfter.get(id)];
                    if (left.has(id)) {
                        if (most! < moment) expect.fail(`${id} is still there at ${when}`);
                        continue;
                    }
                    went++;
                    if (most !== undefined) exact++;
                    // A minute, for what the worker takes itself.
                    if (least! > moment + MINUTE)
                        expect.fail(
                            `${id} went at ${when}, said ${new Date(least!).toISOString()}`,
                        );
                }
                seen[index] = left;
                for (const [id, { until, atLeast }] of await staysIn(item)) {
                    const said = until.getTime();
                    notBefore.set(id, Math.max(said, notBefore.get(id) ?? 0));
                    if (!atLeast) notAfter.set(id, Math.min(said, notAfter.get(id) ?? Infinity));
                }
            }
        }
        expect(went).toBeGreaterThan(5);
        expect(exact).toBeGreaterThan(3);
    }, 60_000);

    test('as many go for a shorter time as were said, beside those whose day it was', async () => {
        let gone = 0;
        const days = ['02-28', '05-30'];
        for (const [round, day] of days.entries()) {
            await resetDatabase();
            await setClock(new Date(`2025-${day}T15:00:00Z`));
            ana = await person(GIB);
            await paid(new Date('2027-06-01'));
            const { item } = await threeYears(dice(23 + round));
            await clear();
            const before = await there(item);
            const said = await staysIn(item);
            const count = (await goneByShorter(ana.workspaceId, '30 days'))!.versions;
            await choose('30 days');
            const tomorrow = Date.now() + DAY + MINUTE;
            await setClock(new Date(tomorrow));
            await clear();
            const left = await there(item);
            const anyway = (id: string) => {
                const its = said.get(id);
                return its !== undefined && !its.atLeast && its.until.getTime() <= tomorrow;
            };
            const went = [...before].filter((id) => !left.has(id) && !anyway(id));
            expect(went, `on ${day}`).toHaveLength(count);
            gone += count;
        }
        expect(gone).toBeGreaterThan(5);
    }, 60_000);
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

    test('offers nobody to delete whom a manager has paused, a manager neither', async () => {
        const { ana: manager, ben, folder, groupId } = await familyWith(10n * GIB);
        const item = await add(folder, MIB, ben.userId);
        await saveOver(folder, item, ben.userId);
        const offered = async (userId: string) => {
            const page = (await list(userId, folder, item))!;
            return [page.earlier!.mayDelete, ...page.versions.map(({ mayDelete }) => mayDelete)];
        };
        for (const [{ userId }, by] of [
            [ben, manager],
            [manager, ben],
        ] as const) {
            expect(await offered(userId)).toEqual([true, true, true]);
            await db.insert(groupHolds).values({
                groupId,
                userId,
                heldBy: by.userId,
                // A pause goes by the real time, whatever the test's clock says.
                expiresAt: sql`pg_catalog.now() + interval '1 day'`,
            });
            expect(await offered(userId)).toEqual([false, false, false]);
            setting.on = false;
            const off = (await list(userId, folder, item))!.versions.map((it) => it.mayDelete);
            setting.on = true;
            expect(off).toEqual([false, false]);
            const page = (await list(userId, folder, item))!;
            const { currentVersionId, versionChanges } = page;
            await expect(
                drive.discardHistory({
                    workspaceId: folder.workspaceId,
                    nodeId: item.id,
                    writer: userId,
                    whileCurrent: currentVersionId!,
                    versionChanges: versionChanges!,
                }),
            ).rejects.toThrow();
            await db.update(groupHolds).set({ expiresAt: START });
            expect(await offered(userId)).toEqual([true, true, true]);
        }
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
});
