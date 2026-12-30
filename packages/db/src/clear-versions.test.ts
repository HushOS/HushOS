import { randomUUID } from 'node:crypto';
import { and, eq, isNotNull, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';

const setting = vi.hoisted(() => {
    process.env.PGOPTIONS = '-c search_path=clock,pg_catalog,public';
    return { billing: 'polar' };
});
/* The worker is never told that files keep more versions: it goes by what a file says of itself. */
vi.mock('@hushos/env/versions', () => ({ versionsEnv: { DRIVE_KEEP_VERSIONS_ENABLED: false } }));
vi.mock('@hushos/env/billing', async (importOriginal) => ({
    ...(await importOriginal<object>()),
    billingEnv: {
        get BILLING_PROVIDER() {
            return setting.billing;
        },
    },
}));

import { setClock, startClock, stopClock } from '../test/clock';
import {
    closeDatabase,
    createTestFamily,
    holdOwnWorkspace,
    resetDatabase,
    setTestMember,
} from '../test/helpers';
import {
    ago,
    billingHears,
    currentOf,
    earlierOf,
    familyPays,
    manyMore,
    personPays,
    saveOver,
    setVersion,
    versionRow,
    waited,
} from '../test/keep-versions';
import { account, driveOf, holdKey, rowOf, type Account, type Item } from '../test/kept-device';
import { clearEarlierVersions, removeEmptied } from './clear-versions';
import { db } from './client';
import * as drive from './drive';
import { drivePlans, setVersionTime, type VersionTime } from './earlier-versions';
import { tellOfEndedPlans } from './version-notices';
import {
    driveObjectDeletions,
    driveOriginDrops,
    driveReplacedParts,
    driveReportItems,
    driveReports,
    driveRounds,
    driveUploads,
    driveVersionSettings,
    fileVersions,
    groupStorage,
    storageEntitlements,
    users,
    workspaceStorage,
} from './schema';

/*
 * What the worker clears of files' earlier versions (docs/version-history-design.md 1, 2), over months and years
 * that the test's clock goes through. Every test asks which versions are left, by a rule written out here again
 * where there is more than one answer.
 */
const DAY = 24 * 60 * 60 * 1000;
const SIZE = 1_048_576n;
const at = (day: string) => new Date(`${day}T12:00:00Z`);

let owner: Account;
let own: ReturnType<typeof driveOf>;
let root: Item;
let file: Item;

beforeAll(startClock);
beforeEach(async () => {
    setting.billing = 'polar';
    await resetDatabase();
    await setClock(at('2025-06-15'));
    owner = await account();
    await holdOwnWorkspace(owner);
    own = driveOf(owner.workspaceId, owner.userId);
    root = await own.root();
    file = await own.file(root);
});
afterAll(async () => {
    await stopClock();
    await closeDatabase();
});

/* Billing's delivery and the worker's two jobs: whoever is owed an email gets it (version-notices.test.ts), then what may go does. */
const clear = async () => {
    await billingHears();
    await tellOfEndedPlans({ send: async () => {} });
    const { purged, failed } = await clearEarlierVersions(60_000);
    expect(failed).toBe(0);
    return purged;
};
/* What of a person's own drive is on: a plan of `source` from then until then. */
const plan = (until: Date | null = null, source = 'polar', from = at('2020-01-01')) =>
    db.insert(storageEntitlements).values({
        workspaceId: own.workspaceId,
        source,
        sourceReference: randomUUID(),
        quotaBytes: 1n << 40n,
        startsAt: from,
        expiresAt: until,
    });
const chosen = (keep: VersionTime, workspaceId = own.workspaceId) =>
    db.transaction((tx) => setVersionTime(tx, workspaceId, keep));
/* Earlier versions of the file, each replaced at the moment given and kept, by whichever rule holds. */
async function replacedAt(moments: Date[], item = file, over: object = {}) {
    const ids = await manyMore(await currentOf(item), moments.length, (index) => ({
        retained: true,
        readyAt: new Date(moments[index]!.getTime() - 1000),
        supersededAt: moments[index],
        ...over,
    }));
    return new Map<string, Date>(ids.map((id, index) => [id, moments[index]!]));
}
const left = async (item = file) =>
    new Set<string>((await earlierOf(item)).map((version) => version.id));

/* Whether the design keeps the version `id` at `now`, of all that a file ever had and nobody deleted. */
function keeps(all: Map<string, Date>, id: string, now: Date, years: number) {
    const when = all.get(id)!;
    const old = (each: Date) => now.getTime() - each.getTime() > 30 * DAY;
    if (!old(when)) return true;
    const month = (each: Date) => each.toISOString().slice(0, 7);
    const later = [...all.values()].some(
        (each) => old(each) && month(each) === month(when) && each > when,
    );
    const end = new Date(when);
    end.setUTCFullYear(end.getUTCFullYear() + years);
    return !later && end > now;
}
const kept = (all: Map<string, Date>, now: Date, years = 1) =>
    new Set([...all.keys()].filter((id) => keeps(all, id, now, years)));

describe('the last one of each month', () => {
    /* From three days before the year begins. */
    const winter = (year: number) => {
        const START = Date.UTC(year - 1, 11, 28, 5);
        /* Two on most days for four months, some at the very ends of a month. */
        const moments = Array.from(
            { length: 230 },
            (_, index) => new Date(START + index * 13 * (DAY / 24) + index * 7919),
        ).concat([
            new Date(`${year}-01-31T23:59:59Z`),
            new Date(`${year}-02-01T00:00:01Z`),
            new Date(Date.UTC(year, 2, 1) - 30 * 60_000),
            new Date(`${year}-03-31T23:59:59Z`),
        ]);
        return { moments, day: (index: number) => new Date(START + index * DAY + 17 * 60_000) };
    };
    const { moments, day } = winter(2025);

    test.each<[string, number, (index: number) => boolean]>([
        ['each day', 2025, () => true],
        // 1 to 3 March, and the days on which what was replaced around 29 February turns 30 days old.
        ['around 29 February', 2024, (index) => [64, 65, 66, 93, 94, 95, 96].includes(index)],
        ['every eleven days, twice', 2025, (index) => index % 11 === 0],
        ['for the first time after 150 days', 2025, (index) => index === 150],
    ])(
        'whichever way the worker comes by: %s',
        async (_, year, runs) => {
            const { moments, day } = winter(year);
            await plan();
            const all = await replacedAt(moments);
            for (let index = 25; index <= 160; index++) {
                if (!runs(index)) continue;
                await setClock(day(index));
                await clear();
                expect(await left(), `day ${index}`).toEqual(kept(all, day(index)));
                // Coming again at once it finds nothing to do.
                if (index % 10 === 0) expect(await clear()).toBe(0);
            }
            expect(await drive.auditUsage()).toEqual([]);
        },
        180_000,
    );

    test('and with one deleted by hand in between, the next one down where there still is one', async () => {
        await plan();
        const all = await replacedAt(moments);
        let there = new Set<string>(all.keys());
        const byHand = async (index: number, which: (monthly: string[]) => string) => {
            await setClock(day(index));
            const monthly = (await earlierOf(file)).filter((version) => version.monthKept);
            const id = which(monthly.map((version) => version.id));
            await drive.discardVersion(own.workspaceId, id, owner.userId);
            all.delete(id);
            there.delete(id);
        };
        for (let index = 25; index <= 150; index++) {
            await setClock(day(index));
            await clear();
            const should = kept(all, day(index));
            // One that went as another was the last doesn't come back.
            there = new Set([...there].filter((id) => should.has(id)));
            expect(await left(), `day ${index}`).toEqual(there);
            // In the middle of a month, so that later ones of it have still to turn 30 days old; and a whole month's.
            if (index === 52) await byHand(index, (monthly) => monthly.at(-1)!);
            if (index === 95) await byHand(index, (monthly) => monthly[0]!);
        }
        // January's went by hand and nothing took its place; February's is there.
        const months = [...(await left())].map((id) => all.get(id)!.toISOString().slice(0, 7));
        expect(months).toContain('2025-02');
    }, 180_000);

    test('stays while a later one of its month waits for a manager’s device, and goes once that is settled', async () => {
        await plan();
        const all = await replacedAt([at('2025-04-01'), at('2025-04-10'), at('2025-04-20')]);
        const [first, , third] = [...all.keys()];
        await setVersion(third!, { keyIdWaits: true });
        await db.insert(driveReplacedParts).values({
            workspaceId: own.workspaceId,
            nodeId: file.id,
            kind: 'version',
            versionId: first!,
            keyEpoch: file.epoch,
            envelope: Buffer.alloc(84),
            replacedBy: [owner.userId],
        });
        expect(await clear()).toBe(0);
        await setVersion(third!, { keyIdWaits: false });
        expect(await clear()).toBe(1);
        expect(await left()).toEqual(new Set([first, third]));
        await db.delete(driveReplacedParts);
        await clear();
        expect(await left()).toEqual(new Set([third]));
    });
});

describe('a file from before', () => {
    test('keeps its one earlier version for 30 days and no longer, on a plan too', async () => {
        await plan();
        const [id] = [
            ...(
                await replacedAt([new Date(at('2025-05-16').getTime() + 60_000)], file, {
                    retained: false,
                })
            ).keys(),
        ];
        expect(await clear()).toBe(0);
        await setClock(new Date(at('2025-06-15').getTime() + 61_000));
        expect(await clear()).toBe(1);
        expect((await versionRow(id!)).status).toBe('purged');
    });
});

describe('how long the monthly ones stay', () => {
    /* One a month, from 11 years ago until now. */
    const months = Array.from({ length: 132 }, (_, i) => new Date(Date.UTC(2014, 6 + i, 10)));
    const count = async () => (await left()).size;

    test('a year unless it says otherwise, ten, or none at all; a shorter time counts after a day', async () => {
        await plan();
        await replacedAt(months);
        // 10 July 2024 to 10 June 2025.
        await chosen('10 years');
        await clear();
        expect(await count()).toBe(120);
        await chosen('1 year');
        await setClock(new Date(at('2025-06-15').getTime() + 23 * (DAY / 24)));
        await clear();
        expect(await count()).toBe(120);
        // Set back in that time, nothing is lost.
        await chosen('10 years');
        await setClock(at('2025-06-17'));
        await clear();
        expect(await count()).toBe(120);
        await chosen('1 year');
        await setClock(at('2025-06-19'));
        await clear();
        expect(await count()).toBe(12);
        await chosen('30 days');
        await setClock(at('2025-06-21'));
        await clear();
        expect(await count()).toBe(1);
    });

    test('without a word from anybody a year, on a server without billing as well', async () => {
        setting.billing = 'none';
        await replacedAt(months);
        await clear();
        expect(await count()).toBe(12);
    });

    test('none without a plan: what invitations brought is no plan, an operator’s grant is one', async () => {
        await plan(null, 'referral');
        await replacedAt([at('2025-05-20'), at('2025-04-20')]);
        await clear();
        expect(await count()).toBe(1);
        await replacedAt([at('2025-04-20')]);
        await plan(null, 'admin');
        await clear();
        expect(await count()).toBe(2);
    });

    test('30 days more once a plan ends, a year’s and ten years’ alike, and as before if it comes back', async () => {
        await plan(at('2025-06-20'));
        await chosen('10 years');
        await replacedAt(months);
        await clear();
        // The worker was away for a while: the days run from when it sees that the plan is gone.
        await setClock(at('2025-07-01'));
        await clear();
        const [row] = await db.select().from(driveVersionSettings);
        expect(row!.planGoneAt!.getTime()).toBeCloseTo(at('2025-07-01').getTime(), -4);
        await setClock(at('2025-07-30'));
        await clear();
        expect(await count()).toBeGreaterThan(110);
        await plan(at('2025-09-01'));
        await setClock(at('2025-08-10'));
        await clear();
        expect(await count()).toBeGreaterThan(110);
        expect((await db.select().from(driveVersionSettings))[0]!.planGoneAt).toBeNull();
        // And it ends again: another 30 days.
        await setClock(at('2025-09-02'));
        await clear();
        await setClock(at('2025-10-01'));
        await clear();
        expect(await count()).toBeGreaterThan(110);
        await setClock(at('2025-10-03'));
        await clear();
        expect(await count()).toBe(0);
    });
});

/* A plan that isn't renewed is over at its end, and one that is ended is as billing hears of it. */
const ENDS = ['by itself', 'as billing ends it'] as const;

test.each(ENDS)('a person’s plan that ends %s leaves the monthly ones 30 days', async (how) => {
    const until = at(how === 'by itself' ? '2025-06-20' : '2026-06-01');
    await personPays(owner.userId, { until, quotaBytes: 1n << 40n });
    await replacedAt([at('2025-02-20')]);
    await clear();
    await setClock(at('2025-06-20'));
    if (how !== 'by itself') await personPays(owner.userId, null);
    for (const [day, count] of [
        ['2025-06-21', 1],
        ['2025-07-20', 1],
        ['2025-07-22', 0],
    ] as const) {
        await setClock(at(day));
        await clear();
        expect((await left()).size, day).toBe(count);
    }
});

describe('a family', () => {
    let member: Account;
    let family: { groupId: string; areaIds: string[] };
    let area: ReturnType<typeof driveOf>;
    let shared: Item;
    beforeEach(async () => {
        member = await account();
        family = await createTestFamily({
            organizerId: member.userId,
            members: [{ userId: owner.userId, roles: ['guardian', 'members'] }],
            areas: 2,
            pooled: true,
        });
        for (const id of family.areaIds)
            for (const { userId } of [owner, member]) await holdKey(id, userId);
        await pays(at('2026-06-01'));
        area = driveOf(family.areaIds[1]!, member.userId);
        shared = await area.file(await area.root());
    });
    const pays = (expiresAt: Date | null, quotaBytes = 1n << 40n) =>
        db
            .update(groupStorage)
            .set({ expiresAt, quotaBytes })
            .where(eq(groupStorage.groupId, family.groupId));
    const old = [at('2022-05-20'), at('2024-05-20'), at('2025-02-20')];

    test('has one time for all its folders, and each member their own for their own files', async () => {
        await chosen('10 years', family.areaIds[0]!);
        await replacedAt(old, shared);
        await replacedAt(old);
        await clear();
        expect((await left(shared)).size).toBe(3);
        expect((await left()).size).toBe(1);
    });

    test('keeps its time whoever leaves or deletes their account', async () => {
        await chosen('10 years', family.areaIds[0]!);
        const before = await db.select().from(driveVersionSettings);
        await replacedAt(old, shared);
        await setTestMember({ groupId: family.groupId, userId: owner.userId, state: 'left' });
        await db.delete(users).where(eq(users.id, owner.userId));
        expect(await db.select().from(driveVersionSettings)).toEqual(before);
        await setClock(at('2025-08-15'));
        await clear();
        expect((await left(shared)).size).toBe(3);
    });

    test('that has no plan any more: 30 days, for its folders and what members keep of their own', async () => {
        await replacedAt([at('2025-02-20')], shared);
        await replacedAt([at('2025-02-20')]);
        await clear();
        await pays(at('2025-06-16'));
        await setClock(at('2025-06-17'));
        await clear();
        await setClock(at('2025-07-16'));
        await clear();
        expect([(await left()).size, (await left(shared)).size]).toEqual([1, 1]);
        await setClock(at('2025-07-18'));
        await clear();
        expect([(await left()).size, (await left(shared)).size]).toEqual([0, 0]);
    });

    describe.each(ENDS)('whose plan ends %s', (how) => {
        const ends = async (day: string) => {
            await setClock(at(day));
            if (how !== 'by itself') await familyPays(family.groupId, null);
        };
        const starts = (end: string) =>
            familyPays(family.groupId, {
                until: at(how === 'by itself' ? end : '2026-06-01'),
                quotaBytes: 1n << 40n,
            });
        const counts = async (day: string) => {
            await setClock(at(day));
            await clear();
            return [(await left(shared)).size, (await left()).size];
        };
        beforeEach(async () => {
            await pays(null);
            await starts('2025-06-20');
            await replacedAt(old.slice(2), shared);
            await replacedAt(old.slice(2));
            await clear();
            await ends('2025-06-20');
        });

        test('keeps the monthly ones for 30 days more, in its folders and in what is its members’ own', async () => {
            expect(await counts('2025-06-21')).toEqual([1, 1]);
            expect(await counts('2025-07-20')).toEqual([1, 1]);
            expect(await counts('2025-07-22')).toEqual([0, 0]);
        });

        test('and once more after another plan, though the worker never saw that one', async () => {
            expect(await counts('2025-06-21')).toEqual([1, 1]);
            await setClock(at('2025-07-10'));
            await starts('2025-07-15');
            await ends('2025-07-15');
            expect(await counts('2025-07-25')).toEqual([1, 1]);
            // Its email went out then, late.
            expect(await counts('2025-08-23')).toEqual([1, 1]);
            expect(await counts('2025-08-25')).toEqual([0, 0]);
        });
    });

    test('with a plan that billing can’t read isn’t judged, in its folders or its members’ own files', async () => {
        await pays(null);
        await familyPays(family.groupId, { until: at('2025-06-20'), quotaBytes: 1n << 40n });
        await familyPays(family.groupId, null);
        await familyPays(family.groupId, {
            until: at('2026-06-01'),
            quotaBytes: 1n << 40n,
            unread: true,
        });
        // Two of one month among them.
        for (const item of [shared, file]) await replacedAt([...old, at('2025-02-19')], item);
        // Saved over as well, so that the worker does look at each, for its size.
        await db.update(fileVersions).set({ weigh: true });
        for (const day of ['2025-06-20', '2025-09-01']) {
            await setClock(at(day));
            expect(await clear()).toBe(0);
        }
        await familyPays(family.groupId, null);
        await clear();
        await setClock(at('2025-10-05'));
        await clear();
        expect([(await left(shared)).size, (await left()).size]).toEqual([0, 0]);
    });

    test('with a plan that billing can’t read: what somebody was granted themselves is no limit either', async () => {
        await pays(null);
        await familyPays(family.groupId, { until: at('2026-06-01'), quotaBytes: 1n, unread: true });
        await plan(null, 'admin');
        await db.update(storageEntitlements).set({ quotaBytes: 30n * SIZE });
        await db.update(workspaceStorage).set({ baseQuotaBytes: 0n });
        await db.update(fileVersions).set({ retained: true });
        for (let i = 0; i < 5; i++) await saveOver(own, file);
        expect(await clear()).toBe(0);
        // No plan of the family’s any more, and saved over again: the grant is what they have.
        await familyPays(family.groupId, null);
        await saveOver(own, file);
        expect(await clear()).toBe(3);
    });

    test('has the space that uploads are checked against, on a plan and without billing, and none after it', async () => {
        await db.update(workspaceStorage).set({ baseQuotaBytes: 5n });
        await plan(null, 'referral');
        await plan(at('2025-06-17'), 'admin');
        const drives = [own.workspaceId, member.workspaceId, ...family.areaIds];
        const seen: string[] = [];
        const same = async () => {
            const plans = await drivePlans(db, drives);
            for (const id of drives) {
                const { live, space } = plans.get(id)!;
                const { allowance } = (await drive.getStorage(id))!;
                expect(space, `${id} of ${drives.join(', ')}`).toBe(live ? allowance : null);
            }
            seen.push(drives.map((id) => plans.get(id)!.space).join());
        };
        await familyPays(family.groupId, { until: at('2025-06-20'), quotaBytes: 7n });
        await same();
        await setClock(at('2025-06-16'));
        await familyPays(family.groupId, null);
        await same();
        await setClock(at('2025-06-18'));
        await same();
        setting.billing = 'none';
        await same();
        expect(new Set(seen).size).toBeGreaterThan(2);
    });

    test('that somebody left leaves them 30 days for their own', async () => {
        await replacedAt([at('2025-02-20')]);
        await clear();
        await setTestMember({ groupId: family.groupId, userId: owner.userId, state: 'left' });
        await setClock(at('2025-07-14'));
        await clear();
        expect((await left()).size).toBe(1);
        await setClock(at('2025-08-20'));
        await clear();
        expect((await left()).size).toBe(0);
    });

    test('that never had a plan isn’t judged, and holds up nobody else', async () => {
        await pays(null);
        await replacedAt([at('2025-02-19'), at('2025-02-20')], shared);
        await plan();
        await replacedAt([at('2025-02-19'), at('2025-02-20')]);
        // Not looked at one by one, though theirs are the oldest there are: somebody else has their drive.
        const purged = await db.transaction(async (tx) => {
            await drive.lockWorkspace(tx, area.workspaceId);
            return Promise.race([clear(), new Promise((done) => setTimeout(done, 5_000, 'waits'))]);
        });
        expect(purged).toBe(1);
        expect((await left(shared)).size).toBe(2);
    });

    test('counts a tenth of its pool for each file', async () => {
        await db.update(fileVersions).set({ retained: true });
        for (let i = 0; i < 5; i++) await saveOver(area, shared);
        await db.update(fileVersions).set({ guardUntil: null });
        await pays(at('2026-06-01'), 30n * SIZE);
        expect(await clear()).toBe(2);
        expect((await left(shared)).size).toBe(3);
    });
});

describe('what a file’s earlier versions take', () => {
    /* Five of a megabyte each, by the owner, on a drive a tenth of which holds three. */
    async function five() {
        await plan();
        await db.update(storageEntitlements).set({ quotaBytes: 30n * SIZE });
        await db.update(workspaceStorage).set({ baseQuotaBytes: 0n });
        await db.update(fileVersions).set({ retained: true });
        for (let i = 0; i < 5; i++) await saveOver(own, file);
        const rows = await earlierOf(file);
        for (const [index, { id }] of rows.entries())
            await setVersion(id, {
                supersededAt: ago(`${10 - index} days`),
                readyAt: ago(`${10 - index} days ${index + 1} minutes`),
            });
        return rows.map((row) => row.id);
    }

    test('past a tenth of the space the ones that were the file for the shortest time go, once', async () => {
        const ids = await five();
        expect(await clear()).toBe(2);
        expect(await left()).toEqual(new Set(ids.slice(2)));
        expect(await drive.auditUsage()).toEqual([]);
        // Less space alone, or a link's save, deletes nothing: only somebody's next save.
        await db.update(storageEntitlements).set({ quotaBytes: 10n * SIZE });
        expect(await clear()).toBe(0);
        // Not even where the worker looks at the file anyway, as others of it are too old.
        await replacedAt([at('2025-04-10'), at('2025-04-20')]);
        expect(await clear()).toBe(1);
        await saveOver(own, file);
        // April's has the bytes of the newest, so it takes none.
        expect(await clear()).toBe(3);
    });

    test('a guarded one stays, and the newest, however little there is', async () => {
        const ids = await five();
        await setVersion(ids[0]!, { guardUntil: ago('-1 day') });
        await setVersion(ids[1]!, { keyIdWaits: true });
        await db.update(storageEntitlements).set({ quotaBytes: 1n });
        expect(await clear()).toBe(2);
        expect(await left()).toEqual(new Set([ids[0], ids[1], ids[4]]));
    });

    test('a plan whose first payment isn’t in gives no space, and nothing goes for it', async () => {
        const ids = await five();
        await db.delete(storageEntitlements);
        const { groupId } = await createTestFamily({ organizerId: owner.userId, pooled: true });
        const until = at('2026-06-01');
        await familyPays(groupId, { until, quotaBytes: 30n * SIZE, unpaid: true });
        expect((await drive.getStorage(own.workspaceId))!.allowance).toBe(0n);
        expect(await clear()).toBe(0);
        expect(await left()).toEqual(new Set(ids));
        // Paid, and saved over again.
        await familyPays(groupId, { until, quotaBytes: 30n * SIZE });
        await db.update(fileVersions).set({ weigh: true });
        expect(await clear()).toBe(2);
    });

    test('a plan that is over by this server’s clock and not by the database’s: its space, not none', async () => {
        const ids = await five();
        await db.update(storageEntitlements).set({ expiresAt: at('2025-06-15') });
        await db.execute(sql`update clock.behind set by = by + interval '1 hour'`);
        expect((await drive.getStorage(own.workspaceId))!.allowance).toBe(0n);
        expect(await clear()).toBe(2);
        expect(await left()).toEqual(new Set(ids.slice(2)));
    });

    test('never more than 50 GB, and without a plan no limit but age', async () => {
        const ids = await five();
        await db.update(storageEntitlements).set({ quotaBytes: 1n << 60n });
        await db.update(workspaceStorage).set({ baseQuotaBytes: 30n * SIZE });
        const big = async (id: string) =>
            db.execute(sql`update drive_objects set ciphertext_size = ${String(20n << 30n)}::bigint
                           where id = ${(await versionRow(id)).objectId}`);
        for (const id of ids) await big(id);
        await db.execute(
            sql`update workspace_storage set used_bytes = used_bytes + ${String(100n << 30n)}::bigint`,
        );
        await db.update(storageEntitlements).set({ expiresAt: at('2025-01-01') });
        expect(await clear()).toBe(0);
        // The question was settled by that. The next save asks it again.
        await db.update(storageEntitlements).set({ expiresAt: null });
        await db.update(fileVersions).set({ weigh: true });
        expect(await clear()).toBe(3);
        expect(await left()).toEqual(new Set(ids.slice(3)));
    });
});

describe('beside somebody else at the same drive', () => {
    /* The worker waits behind `change`, which commits first: what it picked it has to ask again. */
    async function behind(change: (tx: drive.Tx) => Promise<unknown>) {
        let work: ReturnType<typeof clearEarlierVersions> | undefined;
        await db.transaction(async (tx) => {
            await drive.lockWorkspace(tx, own.workspaceId);
            work = clearEarlierVersions(60_000);
            await waited();
            await change(tx);
        });
        return work!;
    }
    const purged = (id: string) => sql`
        update file_versions set status = 'purged', content_key_envelope = null, signer = null, signature = null,
            purged_at = now() where id = ${id}`;

    test('a save that makes a file keep more: what was due by the old rule stays', async () => {
        await plan();
        const present = await currentOf(file);
        const [old] = [...(await replacedAt([at('2025-04-20')], file, { retained: false })).keys()];
        const [next] = await manyMore(present, 1, () => ({ retained: true }));
        const done = await behind(async (tx) => {
            await drive.supersede(tx, {
                workspaceId: own.workspaceId,
                nodeId: file.id,
                displacedId: present,
                versionId: next!,
                at: at('2025-06-15'),
                saver: { userId: owner.userId },
            });
            await tx.execute(
                sql`update drive_nodes set current_version_id = ${next!} where id = ${file.id}`,
            );
        });
        expect(done).toEqual({ purged: 0, failed: 0 });
        expect(await left()).toEqual(new Set([old, present]));
    });

    test('a restore of the one it was about to delete: the bytes stay for the version it made', async () => {
        await plan();
        await saveOver(own, file);
        const [due] = [...(await replacedAt([at('2025-04-10'), at('2025-04-20')])).keys()];
        const now = await currentOf(file);
        const { objectId } = await versionRow(due!);
        const [made] = await manyMore(due!, 1, () => ({
            supersededAt: null,
            restoredFrom: due!,
            restoredBy: owner.userId,
        }));
        await behind(async (tx) => {
            await drive.supersede(tx, {
                workspaceId: own.workspaceId,
                nodeId: file.id,
                displacedId: now,
                versionId: made!,
                at: at('2025-06-15'),
                saver: { userId: owner.userId },
                restoredFrom: due!,
            });
            await tx.execute(
                sql`update drive_nodes set current_version_id = ${made!} where id = ${file.id}`,
            );
        });
        expect(await left()).not.toContain(due);
        expect(await versionRow(made!)).toMatchObject({ status: 'ready', objectId });
        const outbox = await db
            .select()
            .from(driveObjectDeletions)
            .where(eq(driveObjectDeletions.objectId, objectId!));
        expect(outbox).toEqual([]);
        expect(await drive.auditUsage()).toEqual([]);
    });

    test('the month’s last deleted by hand: the one before it, which was to go, stays', async () => {
        await plan();
        const [first, last] = [...(await replacedAt([at('2025-04-10'), at('2025-04-20')])).keys()];
        const done = await behind(async (tx) => {
            await tx.execute(sql`select set_config('drive.version_reason', 'person', true)`);
            await tx.execute(purged(last!));
        });
        expect(done).toEqual({ purged: 0, failed: 0 });
        expect(await left()).toEqual(new Set([first]));
    });

    test('a plan that ends: nothing goes for the space it gave', async () => {
        await personPays(owner.userId, { until: at('2026-06-01'), quotaBytes: 30n * SIZE });
        await db.update(workspaceStorage).set({ baseQuotaBytes: 0n });
        await db.update(fileVersions).set({ retained: true });
        for (let i = 0; i < 5; i++) await saveOver(own, file);
        // On a connection of its own, as billing writes it: it asks for no lock of the drive’s.
        const done = await behind(() => personPays(owner.userId, null));
        expect(done).toEqual({ purged: 0, failed: 0 });
        expect((await left()).size).toBe(5);
    });

    test('more space granted: nothing goes for having had less', async () => {
        await plan();
        await db.update(storageEntitlements).set({ quotaBytes: 30n * SIZE });
        await db.update(workspaceStorage).set({ baseQuotaBytes: 0n });
        await db.update(fileVersions).set({ retained: true });
        for (let i = 0; i < 5; i++) await saveOver(own, file);
        // On a connection of its own as well, and it starts as it is made: later than the worker’s transaction.
        const more = { workspaceId: own.workspaceId, source: 'admin', sourceReference: 'more' };
        const grant = () =>
            db.insert(storageEntitlements).values({ ...more, quotaBytes: 100n * SIZE });
        expect(await behind(grant)).toEqual({ purged: 0, failed: 0 });
        expect((await left()).size).toBe(5);
        // Without it, and saved over again, three go of the six there are then.
        await db.delete(storageEntitlements).where(eq(storageEntitlements.source, 'admin'));
        await saveOver(own, file);
        expect(await clear()).toBe(3);
    });

    test('a longer time chosen: from the moment it is saved, nothing goes by the shorter one', async () => {
        await plan();
        await replacedAt([at('2022-04-20')]);
        let work: ReturnType<typeof clearEarlierVersions> | undefined;
        await db.transaction(async (tx) => {
            await setVersionTime(tx, own.workspaceId, '10 years');
            work = clearEarlierVersions(60_000);
            await waited();
        });
        expect(await work).toEqual({ purged: 0, failed: 0 });
    });
});

/* As many files of somebody else's as `count`, each with an earlier version that is due, before any other. */
async function theirs(count: number) {
    const other = await account();
    await holdOwnWorkspace(other);
    const others = driveOf(other.workspaceId, other.userId);
    const top = await others.root();
    const due: string[] = [];
    for (let i = 0; i < count; i++) {
        const item = await others.file(top);
        due.push(await currentOf(item));
        await saveOver(others, item);
        await setVersion(due[i]!, { supersededAt: ago('60 days') });
    }
    return { workspaceId: other.workspaceId, due };
}

test('files that can’t be judged are passed over, however many there are, and the others go', async () => {
    const { workspaceId, due } = await theirs(25);
    // More than the drive counts would be given back, which the database refuses.
    await db
        .update(workspaceStorage)
        .set({ usedBytes: 0n })
        .where(eq(workspaceStorage.workspaceId, workspaceId));
    await replacedAt([at('2025-05-01')], file, { retained: false });
    expect(await clearEarlierVersions(60_000)).toEqual({ purged: 1, failed: 25 });
    expect((await versionRow(due[0]!)).status).toBe('ready');
}, 60_000);

test('what turned 30 days old may take all of a run’s time: the monthly ones still have some', async () => {
    const { workspaceId } = await theirs(1);
    await plan();
    const [monthly] = (await replacedAt([at('2020-05-20')], file, { monthKept: true })).keys();
    let run: ReturnType<typeof clearEarlierVersions> | undefined;
    await db.transaction(async (tx) => {
        await drive.lockWorkspace(tx, workspaceId);
        run = clearEarlierVersions(1_500);
        await new Promise((done) => setTimeout(done, 1_700));
    });
    expect(await run).toEqual({ purged: 2, failed: 0 });
    expect((await versionRow(monthly!)).status).toBe('purged');
});

test('the monthly ones of the drive after the one a run stopped at go first, and then the others', async () => {
    const { workspaceId } = await theirs(1);
    const { workspaceId: another } = await theirs(1);
    const [low, high] = [workspaceId, another].sort() as [string, string];
    // Both have one that is past any time.
    await db
        .update(fileVersions)
        .set({ retained: true, monthKept: true, supersededAt: at('2010-01-01') })
        .where(isNotNull(fileVersions.supersededAt));
    await db.insert(driveRounds).values({ name: 'monthly versions', after: low });
    const purgedIn = async (id: string) =>
        (
            await db
                .select({ id: fileVersions.id })
                .from(fileVersions)
                .where(and(eq(fileVersions.workspaceId, id), eq(fileVersions.status, 'purged')))
        ).length;
    let run: ReturnType<typeof clearEarlierVersions> | undefined;
    await db.transaction(async (tx) => {
        // The first of them all is held up, and would hold up everybody after it.
        await drive.lockWorkspace(tx, low);
        run = clearEarlierVersions(60_000);
        await expect.poll(() => purgedIn(high), { timeout: 5_000 }).toBe(1);
        expect(await purgedIn(low)).toBe(0);
    });
    expect(await run).toEqual({ purged: 2, failed: 0 });
    expect(await purgedIn(low)).toBe(1);
});

describe('a reported file', () => {
    async function reported(objectId: string, versionId: string) {
        const id = randomUUID();
        await db.insert(driveReports).values({
            id,
            workspaceId: own.workspaceId,
            nodeId: file.id,
            nodeKind: 'file',
            keyEpoch: file.epoch,
            category: 'other',
            reason: 'Looks wrong.',
        } as typeof driveReports.$inferInsert);
        await db.insert(driveReportItems).values({
            reportId: id,
            nodeId: file.id,
            depth: 0,
            kind: 'file',
            keyEpoch: file.epoch,
            parentKeyEpoch: 1,
            metadataVersion: 1,
            versionId,
            objectId,
            objectKey: `ws/${own.workspaceId}/${objectId}`,
        });
        return id;
    }

    test('keeps the bytes of what was reported for as long as the report does, though its version is cleared', async () => {
        const reportedId = await currentOf(file);
        const { objectId } = await versionRow(reportedId);
        await reported(objectId!, reportedId);
        await saveOver(own, file);
        await setVersion(reportedId, { supersededAt: at('2025-04-01'), retained: true });
        expect(await clear()).toBe(1);
        const pending = async () =>
            (await drive.listPendingObjectDeletions()).map((row) => row.objectId);
        expect(await pending()).not.toContain(objectId);
        // Nor does its row go while a report names it.
        await db
            .update(fileVersions)
            .set({ retained: true, purgedAt: at('2025-01-01') })
            .where(eq(fileVersions.id, reportedId));
        expect(await removeEmptied(90, 60_000)).toBe(0);
        await db.update(driveReports).set({ status: 'dismissed' });
        expect(await pending()).toContain(objectId);
    });
});

describe('the emptied rows of deleted versions', () => {
    /* The file saved over and that version deleted, `days` ago. */
    async function emptied(days: number) {
        const id = await currentOf(file);
        await saveOver(own, file);
        await drive.discardSupersededVersions(own.workspaceId, owner.userId);
        await setVersion(id, { retained: true, purgedAt: ago(`${days} days`) });
        return id;
    }
    const there = async (id: string) => (await versionRow(id)) !== undefined;

    test('go after 90 days with their upload, of files that keep more alone; the file goes on', async () => {
        const [old, before, recent] = [await emptied(91), await emptied(91), await emptied(89)];
        await setVersion(before, { retained: false });
        const uploads = () => db.select().from(driveUploads);
        expect(await uploads()).toHaveLength(4);
        expect(await removeEmptied(90, 60_000, 1)).toBe(1);
        expect([await there(old), await there(before), await there(recent)]).toEqual([
            false,
            true,
            true,
        ]);
        expect(await uploads()).toHaveLength(3);
        expect((await rowOf(file.id)).currentVersionId).not.toBeNull();
        expect(await removeEmptied(90, 60_000)).toBe(0);
    });

    /* In a family its sender may ask of an upload that landed, for as long as of a file deleted for good. */
    test('go after that time too where the upload says who began it', async () => {
        const [old, recent] = [await emptied(91), await emptied(89)];
        await db.update(driveUploads).set({ begunBy: owner.userId });
        expect(await removeEmptied(90, 60_000)).toBe(1);
        expect([await there(old), await there(recent)]).toEqual([false, true]);
    });

    const stays: Record<string, (id: string) => Promise<unknown>> = {
        'an upload that isn’t over': (id) =>
            db.execute(sql`update drive_uploads set status = 'completing', completing_at = now(),
                               object_id = (select object_id from file_versions v where v.status = 'ready' limit 1)
                           where version_id = ${id}`),
        'a record that waits for a manager’s device': (id) =>
            db.insert(driveReplacedParts).values({
                workspaceId: own.workspaceId,
                nodeId: file.id,
                kind: 'version',
                versionId: id,
                keyEpoch: file.epoch,
                envelope: Buffer.alloc(84),
                replacedBy: [owner.userId],
            }),
        'a key’s name that waits for one': (id) => setVersion(id, { keyIdWaits: true }),
        'a record that a key change dropped': (id) =>
            db.insert(driveOriginDrops).values({
                workspaceId: own.workspaceId,
                nodeId: file.id,
                versionId: id,
                originSignerId: owner.userId,
                originEnvelope: Buffer.alloc(84),
                originSignature: Buffer.alloc(64),
                originKeyEnvelope: Buffer.alloc(72),
                previousRekeySignature: Buffer.alloc(64),
                droppedBy: owner.userId,
                targetEpoch: 2,
            } as unknown as typeof driveOriginDrops.$inferInsert),
        'the file’s own': (id) =>
            db.execute(
                sql`update drive_nodes set current_version_id = ${id} where id = ${file.id}`,
            ),
        'a file deleted for good, whose row goes with it': async () => {
            await drive.trashNode({ workspaceId: own.workspaceId, nodeId: file.id });
            await drive.purgeNode({ workspaceId: own.workspaceId, nodeId: file.id });
        },
    };
    test.each(Object.entries(stays))('stay for %s', async (_, name) => {
        const id = await emptied(91);
        const free = await emptied(91);
        await name(id);
        await removeEmptied(90, 60_000);
        expect(await there(id)).toBe(true);
        if (_ !== 'a file deleted for good, whose row goes with it')
            expect(await there(free)).toBe(false);
    });
});
