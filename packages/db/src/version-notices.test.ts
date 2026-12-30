import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';

const billing = vi.hoisted(() => {
    process.env.PGOPTIONS = '-c search_path=clock,pg_catalog,public';
    return { provider: 'polar' };
});
vi.mock('@hushos/env/versions', () => ({ versionsEnv: { DRIVE_KEEP_VERSIONS_ENABLED: true } }));
vi.mock('@hushos/env/billing', async (importOriginal) => ({
    ...(await importOriginal<object>()),
    billingEnv: {
        get BILLING_PROVIDER() {
            return billing.provider;
        },
    },
}));

import { setClock, startClock, stopClock } from '../test/clock';
import { closeDatabase, createTestFamily, resetDatabase, setTestMember } from '../test/helpers';
import {
    billingHears,
    familyPays,
    personPays,
    restore,
    versionRow,
    waited,
} from '../test/keep-versions';
import { driveOf, holdKey } from '../test/kept-device';
import { familyWith, fileOf, GIB, MIB, person, save, thereIs, type Place } from '../test/space';
import { clearEarlierVersions } from './clear-versions';
import { db } from './client';
import { lockWorkspace } from './drive';
import { drivePlans, letGoAt, spaceKept, timeOf } from './earlier-versions';
import { driveVersionNotices, driveVersionSettings, users, workspaces } from './schema';
import { tellOfEndedPlans, type VersionNotice } from './version-notices';

/*
 * Who is told before older versions go because a plan ended, and that none goes before
 * (docs/version-history-design.md 3). Every date here is of 2025: the plan runs until 1 June.
 */
beforeAll(startClock);
beforeEach(async () => {
    billing.provider = 'polar';
    await resetDatabase();
    await setClock(at('2025-05-20'));
    out.splice(0);
    refuses.clear();
});
afterAll(async () => {
    await stopClock();
    await closeDatabase();
});

const at = (date: string) => new Date(date.length > 10 ? date : `${date}T12:00:00Z`);
const plan = (until: string) => ({ until: at(until), quotaBytes: 100n * GIB });

/* What went out, and whose address the provider refuses. */
const out: VersionNotice[] = [];
const refuses = new Set<string>();
async function send(notice: VersionNotice) {
    if (refuses.has(notice.email)) throw new Error('refused');
    out.push(notice);
}
/* Billing's delivery and the job, and to whom that sent something. */
async function tell(sending: typeof send | null = send) {
    await billingHears();
    out.splice(0);
    const done = await tellOfEndedPlans({ send: sending });
    return { ...done, to: out.map(({ email }) => email).sort() };
}
const emailOf = async (who: { userId: string }) =>
    (await db.select().from(users).where(eq(users.id, who.userId)))[0]!.email;
const settings = async ({ workspaceId }: { workspaceId: string }) => {
    const groupId = await groupOf({ workspaceId });
    const [row] = await db
        .select()
        .from(driveVersionSettings)
        .where(
            groupId
                ? eq(driveVersionSettings.groupId, groupId)
                : eq(driveVersionSettings.workspaceId, workspaceId),
        );
    return row;
};
const groupOf = async ({ workspaceId }: { workspaceId: string }) =>
    (await db.select().from(workspaces).where(eq(workspaces.id, workspaceId)))[0]!.groupId;
const notices = () => db.select().from(driveVersionNotices);
const clear = async () => {
    const done = await clearEarlierVersions(120_000);
    expect(done.failed).toBe(0);
};
/* On this day the worker comes: are the versions still there? */
async function leaves(day: string, file: Awaited<ReturnType<typeof fileOf>>) {
    await setClock(at(day));
    await clear();
    return (await thereIs(file.item)).length;
}
/* Older versions of a file: replaced 200 and 100 days ago, in months of their own, where they stay for ten years. */
async function history(to: Place) {
    const groupId = await groupOf(to);
    await db
        .insert(driveVersionSettings)
        .values({ ...(groupId ? { groupId } : { workspaceId: to.workspaceId }), keep: '10 years' })
        .onConflictDoNothing();
    return fileOf(to, [MIB, MIB, MIB], [200, 100]);
}

describe('somebody’s own files', () => {
    let [ana, email, file] = [{} as Place, '', {} as Awaited<ReturnType<typeof fileOf>>];
    beforeEach(async () => {
        ana = await person(GIB);
        email = await emailOf(ana);
        await personPays(ana.userId, plan('2025-06-01'));
        file = await history(ana);
    });

    test('nothing goes before the mail, however long ago the plan ended by itself; then 30 days', async () => {
        expect((await tell()).to).toEqual([]);
        expect(await leaves('2025-06-02', file)).toBe(2);
        expect(await leaves('2025-10-02', file)).toBe(2);
        // The provider was away, too.
        refuses.add(email);
        expect((await tell()).failed).toBe(1);
        refuses.clear();
        await setClock(at('2025-10-05'));
        expect(await tell()).toMatchObject({ to: [email], sent: 1, unsent: 0 });
        expect(out[0]!.kind).toBe('own');
        // The date it names comes no later than the first deletion.
        expect(out[0]!.deletedFrom.toISOString().slice(0, 13)).toBe('2025-11-04T12');
        expect(await leaves('2025-11-04T11:59:00Z', file)).toBe(2);
        expect(await leaves('2025-11-04T12:10:00Z', file)).toBe(0);
    });

    test('one mail for one end, and another for the next', async () => {
        await setClock(at('2025-06-02'));
        expect((await tell()).to).toEqual([email]);
        await setClock(at('2025-06-03'));
        expect((await tell()).to).toEqual([]);

        // On a plan again, 29 days after the mail: nothing goes, and the days are of that one's end.
        await setClock(at('2025-07-01'));
        await personPays(ana.userId, plan('2025-09-01'));
        expect((await tell()).to).toEqual([]);
        // Not even an old telling is left, which a server's clock set back would make a later one.
        expect(await settings(ana)).toMatchObject({ planGoneAt: null, toldAt: null });
        expect(await leaves('2025-08-30', file)).toBe(2);
        await setClock(at('2025-09-02'));
        expect((await tell()).to).toEqual([email]);
        expect(await leaves('2025-10-01', file)).toBe(2);
        expect(await leaves('2025-10-03', file)).toBe(0);
    });

    test('a plan that came and went without the worker seeing it is an end of its own', async () => {
        await setClock(at('2025-06-02'));
        await tell();
        await setClock(at('2025-06-20'));
        await personPays(ana.userId, plan('2025-06-25'));
        expect(await leaves('2025-07-20', file)).toBe(2);
        expect((await tell()).to).toEqual([email]);
        expect(await leaves('2025-08-18', file)).toBe(2);
        expect(await leaves('2025-08-20', file)).toBe(0);
    });

    test('a plan that is back before the mail is out: none goes, nor any version', async () => {
        await setClock(at('2025-06-02'));
        refuses.add(email);
        await tell();
        refuses.clear();
        await setClock(at('2025-06-03'));
        await personPays(ana.userId, plan('2025-09-01'));
        // Billing has it, and the job hasn't been round since: asked again right before the sending.
        await db.update(driveVersionNotices).set({ nextAt: sql`now()` });
        const done = await tellOfEndedPlans({ send, ms: 1 });
        expect(done).toMatchObject({ sent: 0 });
        expect(await tell()).toMatchObject({ to: [], unsent: 0 });
        expect(await notices()).toEqual([]);
        expect(await leaves('2025-08-20', file)).toBe(2);
    });

    test('with nothing there that could go nobody is written to, and what is replaced later has its days', async () => {
        const ben = await person(GIB);
        await personPays(ben.userId, plan('2025-06-01'));
        const only = await fileOf(ben, [MIB]);
        await setClock(at('2025-06-02'));
        expect((await tell()).to).toEqual([email]);
        // For space or for age, not before 30 days after somebody saved over it.
        await setClock(at('2025-07-10'));
        await save(ben, only.item, MIB);
        expect(await leaves('2025-08-08', only)).toBe(1);
        expect(await leaves('2025-08-11', only)).toBe(0);
        expect((await tell()).to).toEqual([]);
    });

    test('a mail that is being sent isn’t sent by another run, and one cut off is sent again', async () => {
        await setClock(at('2025-06-02'));
        let cut!: (error: Error) => void;
        const sending = new Promise<void>((_, reject) => (cut = reject));
        let begun!: () => void;
        await billingHears();
        const under = new Promise<void>((done) => (begun = done));
        const first = tellOfEndedPlans({
            send: () => {
                begun();
                return sending;
            },
        });
        await under;
        expect((await tell()).to).toEqual([]);
        // That run is killed: nobody hears how it went.
        await setClock(at('2025-06-02T12:09:00Z'));
        expect((await tell()).to).toEqual([]);
        await setClock(at('2025-06-02T12:11:00Z'));
        expect((await tell()).to).toEqual([email]);
        cut(new Error('killed'));
        await first;
        expect((await settings(ana))!.toldAt).not.toBeNull();
    });

    test('a server that can’t send any says how many are owed, and nothing goes', async () => {
        await setClock(at('2025-06-02'));
        expect(await tell(null)).toMatchObject({ sent: 0, unsent: 1 });
        expect(await leaves('2025-12-01', file)).toBe(2);
        expect((await tell()).to).toEqual([email]);
    });

    test('nor does it go on saying so once the plan is back', async () => {
        await setClock(at('2025-06-02'));
        await tell(null);
        await personPays(ana.userId, plan('2025-09-01'));
        expect(await tell(null)).toMatchObject({ unsent: 0 });
    });

    test('a server without billing owes nobody any', async () => {
        await setClock(at('2025-06-02'));
        billing.provider = 'none';
        expect(await tell()).toMatchObject({ to: [], unsent: 0 });
        expect(await leaves('2025-08-01', file)).toBe(2);
    });

    test('told of an earlier end is not told of this one', async () => {
        // As a server of the release before leaves it: it writes the end and knows of no telling.
        await setClock(at('2025-06-02'));
        await tell();
        await db.update(driveVersionSettings).set({ planGoneAt: at('2025-06-10') });
        await setClock(at('2025-06-11'));
        expect((await tell()).to).toEqual([email]);
    });

    test('after leaving a family the mail is about their own files', async () => {
        const { ana: head, ben, groupId } = await familyWith(10n * GIB);
        const his = await history(ben);
        await familyPays(groupId, plan('2025-12-01'));
        await setTestMember({ groupId, userId: ben.userId, state: 'left' });
        await setClock(at('2025-05-25'));
        expect((await tell()).to).toEqual([await emailOf(ben)]);
        expect(out[0]!.kind).toBe('own');
        expect(await leaves('2025-06-23', his)).toBe(2);
        expect(await leaves('2025-06-25', his)).toBe(0);
        expect(await emailOf(head)).not.toBe(await emailOf(ben));
    });
});

describe('a family', () => {
    let family: Awaited<ReturnType<typeof familyWith>>;
    let file: Awaited<ReturnType<typeof fileOf>>;
    beforeEach(async () => {
        family = await familyWith(10n * GIB);
        await familyPays(family.groupId, plan('2025-06-01'));
        file = await history(family.folder);
    });
    const manages = (who: Place, does: boolean) =>
        setTestMember({
            groupId: family.groupId,
            userId: who.userId,
            state: 'active',
            roles: does ? ['members'] : [],
        });

    test('every manager is told and no other member; the days run from the last mail', async () => {
        const { ana, ben, groupId } = family;
        const cleo = await person(0n);
        await setTestMember({ groupId, userId: cleo.userId, state: 'active' });
        await manages(ben, true);
        const [first, second] = [await emailOf(ana), await emailOf(ben)];
        refuses.add(second);
        await setClock(at('2025-06-02'));
        expect((await tell()).to).toEqual([first]);
        expect(out[0]).toMatchObject({ kind: 'family' });
        expect(await leaves('2025-07-20', file)).toBe(2);
        refuses.clear();
        expect((await tell()).to).toEqual([second]);
        expect(out[0]!.deletedFrom.toISOString().slice(0, 10)).toBe('2025-08-19');
        expect(await leaves('2025-08-18', file)).toBe(2);
        expect(await leaves('2025-08-20', file)).toBe(0);
    });

    test('who stops managing it isn’t waited for, and who begins to is told first', async () => {
        const { ana, ben } = family;
        const [first, second] = [await emailOf(ana), await emailOf(ben)];
        refuses.add(first);
        await setClock(at('2025-06-02'));
        expect((await tell()).to).toEqual([]);
        await manages(ben, true);
        await manages(ana, false);
        refuses.clear();
        await setClock(at('2025-06-04'));
        expect((await tell()).to).toEqual([second]);
        expect((await notices()).map((one) => one.userId)).toEqual([ben.userId]);
        expect((await settings(family.folder))!.toldAt).not.toBeNull();
    });

    test('whoever deletes their account leaves no trace of having been told', async () => {
        const { ana, ben } = family;
        await manages(ben, true);
        refuses.add(await emailOf(ana));
        await setClock(at('2025-06-02'));
        expect((await tell()).sent).toBe(1);
        await db.delete(users).where(eq(users.id, ben.userId));
        await tell();
        expect((await notices()).map((one) => one.userId)).toEqual([ana.userId]);
    });

    test('that nobody manages is told nothing, and keeps everything', async () => {
        await manages(family.ana, false);
        await setClock(at('2025-06-02'));
        expect((await tell()).to).toEqual([]);
        expect(await leaves('2026-06-01', file)).toBe(2);
    });

    test('its folders are one: the only version that could go is in another than the first', async () => {
        const ana = await person(0n);
        const made = await createTestFamily({ organizerId: ana.userId, areas: 3, pooled: true });
        await familyPays(made.groupId, plan('2025-06-01'));
        const last = [...made.areaIds].sort().at(-1)!;
        await holdKey(last, ana.userId);
        const drives = driveOf(last, ana.userId);
        await history({ ...drives, base: await drives.root(), userId: ana.userId });
        await setClock(at('2025-06-02'));
        expect((await tell()).to).toContain(await emailOf(ana));
        // Once for the family, and not for each folder.
        expect(out.filter(({ kind }) => kind === 'family')).toHaveLength(2);
    });

    describe.each(['is out', 'failed'])('between two mails, when the first %s,', (first) => {
        /* What happens meanwhile, and that nobody gets the second. */
        async function between(meanwhile: (other: Place) => Promise<unknown>) {
            const { ana, ben } = family;
            await manages(ben, true);
            await setClock(at('2025-06-02'));
            await billingHears();
            const done = await tellOfEndedPlans({
                send: async (notice) => {
                    await send(notice);
                    await meanwhile(notice.email === (await emailOf(ana)) ? ben : ana);
                    if (first === 'failed') throw new Error('refused');
                },
            });
            expect(out).toHaveLength(1);
            expect(done.dropped).toBe(1);
        }
        test('a plan that is back: nothing goes', async () => {
            await between(() => familyPays(family.groupId, plan('2025-12-01')));
            expect(await leaves('2025-08-01', file)).toBe(2);
            expect((await settings(family.folder))!.toldAt).toBeNull();
        });
        test('a day since 30 days was chosen: no version goes for the plan, so it is settled', async () => {
            await db.update(driveVersionSettings).set({
                keep: '30 days',
                before: '1 year',
                changedAt: at('2025-06-01T12:01:00Z'),
            });
            await between(() => setClock(at('2025-06-02T12:02:00Z')));
            expect((await settings(family.folder))!.toldAt).not.toBeNull();
            expect(await tell()).toMatchObject({ to: [], unsent: 0 });
        });
        test('somebody who manages it no more: nobody waits for them', async () => {
            await between((other) => manages(other, false));
            await setClock(at('2025-06-03'));
            await tell();
            expect((await settings(family.folder))!.toldAt).not.toBeNull();
        });
    });

    test('an old version is restored in a folder whose family has no plan any more', async () => {
        await setClock(at('2025-06-02'));
        await tell();
        for (const [day, who] of [
            ['2025-06-20', family.ana],
            ['2025-07-01', family.ben],
        ] as const) {
            await setClock(at(day));
            const drives = driveOf(family.folder.workspaceId, family.ana.userId);
            await restore(drives, file.item, file.earlier[0]!, who.userId);
        }
        // Past the day the mail names, the restored one is the file.
        await leaves('2025-07-10', file);
        expect((await versionRow(file.earlier[0]!)).status).toBe('purged');
    });

    test('one that is gone for good leaves nothing to go by', async () => {
        await setClock(at('2025-06-02'));
        refuses.add(await emailOf(family.ana));
        await tell();
        expect(await notices()).toHaveLength(1);
        await db.execute(sql`delete from group_billing_subscriptions`);
        await db.execute(sql`update workspaces set deleted_at = now() where group_id is not null`);
        await db
            .update(driveVersionSettings)
            .set({ groupId: family.ben.userId })
            .where(eq(driveVersionSettings.groupId, family.groupId));
        await tell();
        expect(await notices()).toEqual([]);
        expect(await db.$count(driveVersionSettings, sql`group_id is not null`)).toBe(0);
    });
});

test.each(['own files', 'the last of a family’s folders'])(
    'a save that makes the first earlier version just as it is looked at: somebody is told, in %s',
    async (where) => {
        const ana = await person(GIB);
        let place = ana;
        if (where === 'own files') await personPays(ana.userId, plan('2025-06-01'));
        else {
            const made = await createTestFamily({
                organizerId: ana.userId,
                areas: 2,
                pooled: true,
            });
            await familyPays(made.groupId, plan('2025-06-01'));
            const last = [...made.areaIds].sort().at(-1)!;
            await holdKey(last, ana.userId);
            const drives = driveOf(last, ana.userId);
            place = { ...drives, base: await drives.root(), userId: ana.userId };
        }
        const [version] = (await fileOf(place, [MIB, MIB])).earlier;
        const set = (tx: Pick<typeof db, 'execute'>, there: boolean) =>
            tx.execute(sql`update file_versions set retained = ${there} where id = ${version}`);
        await set(db, false);
        await setClock(at('2025-06-02'));
        await billingHears();
        let telling!: ReturnType<typeof tell>;
        await db.transaction(async (tx) => {
            await lockWorkspace(tx, place.workspaceId);
            await set(tx, true);
            telling = tell();
            await waited();
        });
        await telling;
        expect(out.map(({ kind }) => kind)).toEqual([where === 'own files' ? 'own' : 'family']);
    },
);

describe('an address that takes no mail', () => {
    let [ana, file] = [{} as Place, {} as Awaited<ReturnType<typeof fileOf>>];
    beforeEach(async () => {
        ana = await person(GIB);
        await personPays(ana.userId, plan('2025-06-01'));
        file = await history(ana);
        refuses.add(await emailOf(ana));
    });
    const hers = async () => (await settings(ana))!;
    const herNotice = async () => (await notices()).find((one) => one.userId === ana.userId);
    /* Somebody else whose plan ends then, and whose address takes mail. */
    async function another(ends: Date) {
        const one = await person(GIB);
        await personPays(one.userId, { until: ends, quotaBytes: 100n * GIB });
        await history(one);
        return emailOf(one);
    }
    /* The job every quarter of an hour, or as good as: whenever there is one to try. */
    async function days(from: string, count: number) {
        const tries: number[] = [];
        const begun = at(from).getTime();
        for (let quarter = 0; quarter < count * 96;) {
            const now = new Date(begun + quarter * 15 * 60_000 + 60_000 * tries.length);
            await setClock(now);
            if ((await tell()).failed) tries.push(quarter / 4);
            const next = await herNotice();
            if (!next) break;
            const wait = Math.ceil((next.nextAt.getTime() - now.getTime()) / (15 * 60_000));
            quarter += Math.max(1, wait);
        }
        return tries;
    }

    test('is tried again ever later, and never counts as told while nobody else gets one', async () => {
        const other = await another(at('2025-05-21'));
        await setClock(at('2025-05-22'));
        expect((await tell()).to).toEqual([other]);
        const tries = await days('2025-06-02', 20);
        const gaps = tries.slice(1, 6).map((hour, i) => hour - tries[i]!);
        // In hours, and up to two runs of the job more.
        for (const [i, least] of [0.25, 1, 4, 24, 24].entries()) {
            expect(gaps[i]).toBeGreaterThanOrEqual(least);
            expect(gaps[i]).toBeLessThanOrEqual(least + 0.5);
        }
        expect(tries.length).toBeGreaterThan(15);
        expect(tries.length).toBeLessThan(30);
        expect((await hers()).toldAt).toBeNull();
        expect(await leaves('2025-09-01', file)).toBe(2);
    });

    test('the provider is away for a week and back: one that works gets its mail, and its days begin then', async () => {
        expect((await days('2025-06-02', 9)).length).toBeGreaterThan(9);
        const last = (await herNotice())!.lastFailedAt!.getTime();
        const later = (hours: number) => new Date(last + hours * 60 * 60_000);
        // Back, and somebody else's is the first that it takes. Hers isn't due for hours yet.
        refuses.clear();
        const other = await another(later(1));
        await setClock(later(2));
        expect((await tell()).to).toEqual([other]);
        for (const hour of [3, 12, 23]) {
            await setClock(later(hour));
            expect(await tell()).toMatchObject({ to: [], unsent: 1 });
            expect((await hers()).toldAt).toBeNull();
        }
        await setClock(later(25));
        expect((await tell()).to).toEqual([await emailOf(ana)]);
        expect((await hers()).toldAt!.getTime()).toBeGreaterThanOrEqual(later(25).getTime());
        const day = (count: number) => later(25 + count * 24).toISOString();
        expect(await leaves(day(29), file)).toBe(2);
        expect(await leaves(day(31), file)).toBe(0);
    });

    /* On these days of June at noon the job comes; `taken`: just before hers another is tried, which goes out. */
    async function june(tries: [day: number, taken: boolean][]) {
        for (const [day, taken] of tries) {
            const noon = at(`2025-06-${String(day).padStart(2, '0')}T12:${10 + day}:00Z`);
            if (taken) await another(new Date(noon.getTime() - 60_000));
            await setClock(noon);
            expect(await tell()).toMatchObject({ sent: taken ? 1 : 0, failed: 1 });
        }
    }
    test('counts as told once a week has passed and three failures count, with one taken before each', async () => {
        // The first says nothing: whether the provider took any since the last failure, there being none.
        await june([
            [2, true],
            [3, true],
            [4, true],
            [5, true],
            [7, false],
        ]);
        await setClock(at('2025-06-08T18:00:00Z'));
        await tell();
        expect((await hers()).toldAt).toBeNull();
        await setClock(at('2025-06-09T12:30:00Z'));
        await tell();
        expect((await hers()).toldAt!.getTime()).toBeGreaterThanOrEqual(
            at('2025-06-09T12:30:00Z').getTime(),
        );
        // And it is tried no more.
        await setClock(at('2025-06-11'));
        expect(await tell()).toMatchObject({ failed: 0, unsent: 0 });
        expect(await herNotice()).toBeUndefined();
        expect(await leaves('2025-07-08', file)).toBe(2);
        expect(await leaves('2025-07-10', file)).toBe(0);
    });

    test('two that count are too few, however often it failed while none was taken', async () => {
        await june([
            [2, true],
            [3, true],
            [4, false],
            [5, false],
            [6, true],
            [7, false],
            [8, false],
            [12, false],
            [20, false],
        ]);
        await setClock(at('2025-06-20T18:00:00Z'));
        await tell();
        expect((await hers()).toldAt).toBeNull();
        expect(await leaves('2025-09-01', file)).toBe(2);
    });
});

describe('a subscription at billing', () => {
    /* Of Ana's own files and of a family's folders: with this plan, or none any more. */
    async function whose(kind: 'own' | 'family') {
        const { ana, folder, groupId } = await familyWith(10n * GIB);
        const one = kind === 'own' ? await person(GIB) : ana;
        const place = kind === 'own' ? one : folder;
        const file = await history(place);
        const pays = (to: Parameters<typeof personPays>[1]) =>
            kind === 'own' ? personPays(one.userId, to) : familyPays(groupId, to);
        return { place, file, pays, email: await emailOf(one) };
    }
    const job = async () => {
        out.splice(0);
        await tellOfEndedPlans({ send });
        return out.map(({ email }) => email);
    };

    test.each(['own', 'family'] as const)(
        'its time runs out before billing hears of the end: one mail, and once it has, in %s',
        async (kind) => {
            const { place, file, pays, email } = await whose(kind);
            await pays(plan('2025-06-01'));
            await setClock(at('2025-06-02'));
            expect(await job()).toEqual([]);
            expect(await leaves('2025-08-01', file)).toBe(2);
            expect(await job()).toEqual([]);
            expect((await settings(place))!.toldAt).toBeNull();
            // Billing asks the provider: no subscription is there any more. It ends as of today.
            await setClock(at('2025-08-05'));
            await pays(null);
            expect(await job()).toEqual([email]);
            for (const day of ['2025-08-06', '2025-09-03']) {
                await setClock(at(day));
                expect(await job()).toEqual([]);
                expect(await leaves(day, file)).toBe(2);
            }
            expect(await leaves('2025-09-05', file)).toBe(0);
        },
    );

    test.each(['own', 'family'] as const)(
        'a card is being charged again: nobody is told, and none is where that works, in %s',
        async (kind) => {
            const { file, pays, email } = await whose(kind);
            const id = `sub_${kind}`;
            await pays({ ...plan('2025-06-01'), id });
            await setClock(at('2025-05-31'));
            await pays({ ...plan('2025-06-01'), id, status: 'past_due' });
            await setClock(at('2025-06-02'));
            expect(await job()).toEqual([]);
            expect(await leaves('2025-08-01', file)).toBe(2);
            await pays({ ...plan('2025-08-20'), id });
            expect(await job()).toEqual([]);
            await setClock(at('2025-08-19'));
            await pays({ ...plan('2025-08-20'), id, status: 'past_due' });
            await setClock(at('2025-08-21'));
            expect(await job()).toEqual([]);
            await pays(null);
            expect(await job()).toEqual([email]);
        },
    );

    describe.each(
        (['own', 'family'] as const).flatMap((kind) =>
            // Not paid and not tried again, resumed on a date or never, and never paid at all.
            ['unpaid', 'paused', 'incomplete'].map((status) => [status, kind] as const),
        ),
    )('one that is %s gives nothing: that is the end of the plan, in %s', (status, kind) => {
        let one: Awaited<ReturnType<typeof whose>>;
        /* What it is as of that day, in the middle of what was paid for. */
        const is = async (day: string, now: string, until = '2025-12-01') => {
            await setClock(at(day));
            await one.pays({ ...plan(until), id: `sub_${kind}`, status: now });
        };
        beforeEach(async () => {
            one = await whose(kind);
            await is('2025-05-20', 'active');
            await is('2025-05-25', status);
            expect(await job()).toEqual([one.email]);
        });

        test('30 days from the mail, and one mail, though it is closed later', async () => {
            await setClock(at('2025-06-10'));
            await one.pays(null);
            expect(await job()).toEqual([]);
            expect(await leaves('2025-06-23', one.file)).toBe(2);
            expect(await job()).toEqual([]);
            expect(await leaves('2025-06-25', one.file)).toBe(0);
        });

        test('paid again on the 29th day: nothing goes, and its next end is told anew', async () => {
            await is('2025-06-23', 'active');
            expect(await job()).toEqual([]);
            expect(await leaves('2025-08-01', one.file)).toBe(2);
            await is('2025-08-02', status);
            expect(await job()).toEqual([one.email]);
            expect(await leaves('2025-08-31', one.file)).toBe(2);
        });

        test.each([
            ['paid', 'active'],
            // Which gives storage, though billing counts nothing as paid for by it.
            ['charged again', 'past_due'],
        ])('%s for two days while the worker was away: told anew', async (_, again) => {
            await is('2025-06-10', again);
            await is('2025-06-12', status);
            expect(await leaves('2025-06-26', one.file)).toBe(2);
            expect(await job()).toEqual([one.email]);
            expect(await leaves('2025-07-25', one.file)).toBe(2);
            expect(await leaves('2025-07-27', one.file)).toBe(0);
        });
    });

    test.each(['own', 'family'] as const)(
        'a checkout that somebody opens later and doesn’t pay changes nothing, in %s',
        async (kind) => {
            const { place, pays } = await whose(kind);
            await pays(plan('2025-06-01'));
            await setClock(at('2025-06-02'));
            await pays(null);
            expect(await job()).toHaveLength(1);
            const says = async () => {
                const drive = (await drivePlans(db, [place.workspaceId])).get(place.workspaceId)!;
                return [timeOf(drive), spaceKept(drive, GIB), letGoAt(drive)];
            };
            // While the 30 days run, and long after: nothing is as on the old plan again, and nothing ends with it.
            for (const [day, kept] of [
                ['2025-06-20', '10 years'],
                ['2025-08-01', '30 days'],
            ] as const) {
                await setClock(at(day));
                const before = await says();
                expect(before[0]).toMatchObject({ keep: kept });
                const id = `checkout ${day}`;
                const later = { until: at('2025-12-01'), quotaBytes: 100n * GIB, unpaid: true, id };
                for (const status of ['incomplete', 'incomplete_expired']) {
                    await pays({ ...later, status });
                    expect(await says()).toEqual(before);
                    expect(await job()).toEqual([]);
                }
            }
        },
    );

    test('a member’s own files: a family’s plan that is closed later is no second end', async () => {
        const { ben, groupId } = await familyWith(10n * GIB);
        await history(ben);
        await familyPays(groupId, { ...plan('2025-12-01'), id: 'sub_theirs' });
        await setClock(at('2025-05-25'));
        await familyPays(groupId, { ...plan('2025-12-01'), id: 'sub_theirs', status: 'unpaid' });
        expect(await job()).toEqual([await emailOf(ben)]);
        await setClock(at('2025-06-10'));
        await familyPays(groupId, null);
        expect(await job()).toEqual([]);
    });

    test.each(['stays', 'leaves'])(
        'a member’s own files: a family’s plan that gave some again while the worker was away, and Ben %s',
        async (then) => {
            const { ben, groupId } = await familyWith(10n * GIB);
            const file = await history(ben);
            for (const [day, status] of [
                ['2025-05-20', 'active'],
                ['2025-05-25', 'unpaid'],
                ['2025-06-10', 'past_due'],
                ['2025-06-12', 'unpaid'],
            ] as const) {
                await setClock(at(day));
                await familyPays(groupId, { ...plan('2025-12-01'), id: 'sub_theirs', status });
                if (day === '2025-05-25') expect(await job()).toEqual([await emailOf(ben)]);
            }
            await setClock(at('2025-06-13'));
            if (then === 'leaves')
                await setTestMember({ groupId, userId: ben.userId, state: 'left' });
            expect(await leaves('2025-06-26', file)).toBe(2);
            expect(await job()).toEqual([await emailOf(ben)]);
        },
    );

    test('a card charged again, first heard of when its days are over: it gave nothing, so no second mail', async () => {
        const { file, pays, email } = await whose('family');
        for (const [day, until, status] of [
            ['2025-05-20', '2025-12-01', 'active'],
            ['2025-05-25', '2025-12-01', 'unpaid'],
            ['2025-06-10', '2025-06-08', 'past_due'],
            ['2025-06-12', '2025-06-08', 'unpaid'],
        ] as const) {
            await setClock(at(day));
            await pays({ ...plan(until), id: 'sub_family', status });
            if (day === '2025-05-25') expect(await job()).toEqual([email]);
        }
        expect(await job()).toEqual([]);
        expect(await leaves('2025-06-26', file)).toBe(0);
    });

    test('a family’s plan whose time ran out ended then, whenever billing hears', async () => {
        const { folder, groupId } = await familyWith(10n * GIB);
        const theirs = { ...plan('2025-06-01'), id: 'sub_theirs' };
        await familyPays(groupId, theirs);
        const ended = async (day: string, status: string) => {
            await setClock(at(day));
            await familyPays(groupId, { ...theirs, status });
            const { workspaceId } = folder;
            return (await drivePlans(db, [workspaceId])).get(workspaceId)!.endedAt;
        };
        for (const [day, status] of [
            ['2025-06-03', 'past_due'],
            ['2025-06-08', 'unpaid'],
        ] as const)
            expect(await ended(day, status)).toBe(at('2025-06-01').getTime());
    });

    test('a member’s own files wait for the family’s, and those of somebody who left don’t', async () => {
        const { ben, groupId } = await familyWith(10n * GIB);
        const cleo = await person(GIB);
        await setTestMember({ groupId, userId: cleo.userId, state: 'active' });
        await history(ben);
        await history(cleo);
        await familyPays(groupId, plan('2025-06-01'));
        await setClock(at('2025-05-25'));
        await setTestMember({ groupId, userId: cleo.userId, state: 'left' });
        await setClock(at('2025-06-02'));
        expect(await job()).toEqual([await emailOf(cleo)]);
        await familyPays(groupId, null);
        expect(await job()).toEqual([await emailOf(ben)]);
    });
});

describe('30 days is what was chosen', () => {
    let [ana, file] = [{} as Place, {} as Awaited<ReturnType<typeof fileOf>>];
    /* The setting as it is there, changed so many hours before the plan ends. */
    const chose = (before: '1 year' | null, hours = 0) =>
        db.insert(driveVersionSettings).values({
            workspaceId: ana.workspaceId,
            keep: '30 days',
            before,
            changedAt: before && new Date(at('2025-06-01').getTime() - hours * 60 * 60_000),
        });
    beforeEach(async () => {
        ana = await person(GIB);
        await personPays(ana.userId, plan('2025-06-01'));
        // Replaced on 30 April and 19 May.
        file = await fileOf(ana, [MIB, MIB, MIB], [20, 1]);
    });

    test('nobody is written to, and none goes for space either that hadn’t gone by that', async () => {
        await chose(null);
        await setClock(at('2025-06-01T12:01:00Z'));
        expect(await tell()).toMatchObject({ to: [], unsent: 0 });
        const toldAt = (await settings(ana))!.toldAt!;
        const space = async (day: string) => {
            await setClock(at(day));
            const drive = (await drivePlans(db, [ana.workspaceId])).get(ana.workspaceId)!;
            return spaceKept(drive, GIB);
        };
        expect(toldAt.getTime()).toBeGreaterThanOrEqual(at('2025-06-01T12:01:00Z').getTime());
        expect(await leaves('2025-06-10', file)).toBe(1);
        // As much as the plan gave, for as long as one from before its end is there.
        expect(await space('2025-07-01T12:00:00Z')).toBe(101n * GIB);
        expect(await leaves('2025-07-01T12:00:00Z', file)).toBe(0);
        expect(await space('2025-07-01T12:02:00Z')).toBe(GIB);
    });

    test('since less than a day, the longer time counts still: the mail goes out', async () => {
        await chose('1 year', 23);
        await setClock(at('2025-06-01T12:01:00Z'));
        expect((await tell()).to).toEqual([await emailOf(ana)]);
    });

    test('since a day, it doesn’t', async () => {
        await chose('1 year', 25);
        await setClock(at('2025-06-01T12:01:00Z'));
        expect((await tell()).to).toEqual([]);
        expect((await settings(ana))!.toldAt).not.toBeNull();
    });
});

test('a provider that takes nothing is asked three times a run, and those not asked come first', async () => {
    const people: string[] = [];
    const ends = async (until: string) => {
        const one = await person(GIB);
        await personPays(one.userId, plan(until));
        await history(one);
        people.push(await emailOf(one));
    };
    for (let i = 0; i < 3; i++) await ends('2025-06-01');
    await ends('2025-06-02T12:30:00Z');
    const never = async (notice: VersionNotice) => {
        out.push(notice);
        throw new Error('down');
    };
    await setClock(at('2025-06-02'));
    expect(await tell(never)).toMatchObject({ failed: 3, unsent: 3 });
    // All three are due again when the fourth comes.
    await setClock(at('2025-06-02T12:31:00Z'));
    expect(await tell(never)).toMatchObject({ failed: 3, unsent: 4 });
    expect(out[0]!.email).toBe(people[3]);
    await setClock(at('2025-06-04'));
    expect((await tell()).to).toEqual(people.sort());
    // What went out is kept for a while, to know that the provider takes these.
    await setClock(at('2025-08-20'));
    await tell();
    expect(await notices()).toHaveLength(4);
    await setClock(at('2025-09-10'));
    await tell();
    expect(await notices()).toEqual([]);
});

test('a round over drives with nothing to say writes to none of them', async () => {
    const paid = await person(GIB);
    await personPays(paid.userId, plan('2025-12-01'));
    await history(paid);
    const told = await person(GIB);
    await personPays(told.userId, plan('2025-06-01'));
    await history(told);
    await person(GIB);
    const { folder } = await familyWith(10n * GIB);
    await history(folder);
    await familyPays((await groupOf(folder))!, plan('2025-12-01'));
    await setClock(at('2025-06-02'));
    await tell();
    /* Who wrote or locked each row last. */
    const rows = async () => {
        const { rows: all } = await db.execute<Record<string, string>>(sql`
            select 'w' as of, id::text, xmin::text, xmax::text from workspaces
            union all select 's', id::text, xmin::text, xmax::text from drive_version_settings
            union all select 'n', id::text, xmin::text, xmax::text from drive_version_notices
            order by 1, 2`);
        return all;
    };
    const before = await rows();
    expect(before.length).toBeGreaterThan(5);
    await tell();
    await setClock(at('2025-06-03'));
    await tell();
    expect(await rows()).toEqual(before);
});
