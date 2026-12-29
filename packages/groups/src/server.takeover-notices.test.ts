import { and, eq, notInArray, sql } from 'drizzle-orm';
import { Client } from 'pg';
import { afterAll, afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import {
    authRepository,
    groupsRepository,
    notificationsRepository,
    takeoverNoticesRepository as notices,
} from '@hushos/db';
import { db } from '../../db/src/client';
import {
    groupHolds,
    groupTakeoverNotices,
    groupTakeovers,
    groups as families,
    notificationEvents,
    users,
} from '../../db/src/schema';
import { closeDatabase, resetDatabase } from '../../db/test/helpers';
import { admitted, head, lockWaiters, member, type Family, type Member } from '../test/kit';
import {
    ask,
    atOnce,
    deletable,
    endsIn,
    finish,
    naming,
    refusal,
    row,
    stop,
    takingOver,
    walker,
    withRita,
} from '../test/takeovers';
import * as groups from './server';

/*
 * Who is told of a family's stand-in (docs/groups-design.md 3.7, "Who is told"), on a real database with the
 * worker's own functions, and a mail provider and devices that are only written down. What must hold: whoever
 * manages the family hears of it in time or nobody takes over, each thing goes once, and nobody is told what
 * isn't so any more.
 */
const open = vi.hoisted(() => ({ identity: true }));
vi.mock('@hushos/env/identity-v3', () => ({ identityV3: open }));
const notifications = vi.hoisted(() => ({ NOTIFICATIONS_ENABLED: true, PUSH_RELAY_URL: null }));
vi.mock('@hushos/env/notifications', () => ({ notificationsEnv: notifications }));
beforeEach(resetDatabase);
afterEach(() => {
    open.identity = true;
    notifications.NOTIFICATIONS_ENABLED = true;
});
afterAll(closeDatabase);

const HOUR = 3600;
const DAY = 24 * HOUR;

/* Maya and Rita manage Walker, Pat is in it, and the newest list names Sam. */
async function wholeFamily() {
    const { fam, maya, rita, sam } = await withRita();
    const pat = await member();
    await admitted(fam, pat);
    await clear(fam);
    return { fam, maya, rita, sam, pat };
}
/* What is owed so far isn't what the test is about. */
const clear = (fam: Family) =>
    db.delete(groupTakeoverNotices).where(eq(groupTakeoverNotices.groupId, fam.groupId));

/*
 * One run of the worker, in the order of its job (packages/jobs/src/jobs/takeover-notices.ts, whose test holds it to
 * that), and whom it told what: `<who>: <kind>`, for a mail `<who>: mail <kind>`. `dead`: whose mailbox takes nothing.
 */
async function told(people: Record<string, Member>, { mail = true, dead = [] as Member[] } = {}) {
    const name = (find: (who: Member) => boolean) =>
        Object.entries(people).find(([, who]) => find(who))?.[0] ?? 'somebody else';
    const said: string[] = [];
    if (mail) await notices.remindTakeovers();
    await notices.passTakeovers();
    const pushes = await notices.sendTakeoverPushes(async (event) => {
        const [stored] = await db
            .select()
            .from(notificationEvents)
            .where(eq(notificationEvents.id, event.id));
        said.push(`${name((who) => who.userId === stored!.userId)}: ${stored!.kind}`);
    });
    const mails = mail
        ? await notices.sendTakeoverMails(async (notice) => {
              if (dead.some((who) => who.email === notice.email)) throw new Error('no mailbox');
              said.push(
                  `${name((who) => who.email === notice.email)}: mail ${notice.kind} as ${notice.as}`,
              );
          })
        : { failure: undefined };
    expect(pushes.failure).toBeUndefined();
    if (!dead.length) expect(mails.failure).toBeUndefined();
    expect((await notices.passTakeovers()).failure).toBeUndefined();
    return said.sort();
}
const owed = () => db.select().from(groupTakeoverNotices);
/* The time for which a row a worker had is left alone is over. */
const later = () =>
    db.update(groupTakeoverNotices).set({ retryAfter: sql`now() - interval '1 second'` });
/* The 30 days end `seconds` from now, and the reminders have come as far as `reminded`: not at all. */
const unreminded = async (fam: Family, seconds: number, reminded = 0) => {
    await endsIn(fam, seconds);
    await db
        .update(groupTakeovers)
        .set({ reminded })
        .where(eq(groupTakeovers.groupId, fam.groupId));
    // It is the same asking still, begun earlier.
    await db
        .update(groupTakeoverNotices)
        .set({
            beganAt: sql`(select t.began_at from group_takeovers t where t.group_id = ${fam.groupId})`,
        })
        .where(
            and(
                eq(groupTakeoverNotices.groupId, fam.groupId),
                sql`${groupTakeoverNotices.beganAt} is not null`,
            ),
        );
};

describe('who is told', () => {
    test('whoever a list names, when the list before didn’t', async () => {
        const { fam, maya, sam } = await walker();
        const pat = await member();
        const people = { maya, sam, pat };
        expect(await told(people)).toEqual(['sam: stand-in-named']);
        await admitted(fam, pat);
        await naming(fam, sam.userId);
        expect(await told(people)).toEqual([]);
        // Pat, Sam, Pat and Sam again before the worker came: only the one who still is, and once.
        for (const who of [pat, sam, pat, sam]) await naming(fam, who.userId);
        expect(await told(people)).toEqual(['sam: stand-in-named']);
        await naming(fam, pat.userId);
        await naming(fam, 'none');
        expect(await told(people)).toEqual([]);
    });

    test('of an asking the whole family, by mail whoever manages it and whoever asked', async () => {
        const { fam, ...people } = await wholeFamily();
        const { readyAt } = await ask(fam, people.sam);
        expect(await told(people)).toEqual([
            'maya: mail asked as manager',
            'maya: takeover-asked',
            'pat: takeover-asked-family',
            'rita: mail asked as manager',
            'rita: takeover-asked',
            'sam: mail asked as stand-in',
            'sam: takeover-asked',
        ]);
        expect(await owed()).toEqual([]);
        // The device writes the names: the event has the ids and the time.
        const events = await db.select().from(notificationEvents);
        expect(new Set(events.map(({ data }) => JSON.stringify(data)))).toEqual(
            new Set([
                JSON.stringify({ groupId: fam.groupId, readyAt, standInUserId: people.sam.userId }),
            ]),
        );
        // Asked again from another device: the same asking, told already.
        await ask(fam, people.sam);
        expect(await told(people)).toEqual([]);
    });

    test('whoever manages the family a week and a day before, and then that it can be taken over', async () => {
        const { fam, ...people } = await wholeFamily();
        await ask(fam, people.sam);
        await clear(fam);
        const reminder = [
            'maya: mail soon as manager',
            'maya: takeover-soon',
            'rita: mail soon as manager',
            'rita: takeover-soon',
        ];
        for (const [seconds, says] of [
            [7 * DAY + 60, []],
            [7 * DAY - 60, reminder],
            [DAY + 60, []],
            [DAY - 60, [...reminder, 'sam: mail soon as stand-in']],
            [60, []],
            [-60, ['sam: mail ready as stand-in', 'sam: takeover-ready']],
            [-DAY, []],
        ] as const) {
            // Only the time passes: how far the reminders have come stays.
            const { reminded } = (await row(fam))!;
            await unreminded(fam, seconds, reminded);
            expect([seconds, await told(people)]).toEqual([seconds, says]);
            expect([seconds, await told(people)]).toEqual([seconds, []]);
        }
        expect((await row(fam))!.reminded).toBe(4);
    });

    test('that a manager stopped it: the stand-in and that manager, and no other', async () => {
        const { fam, ...people } = await wholeFamily();
        const { maya, rita, sam } = people;
        const ends = [
            () => stop(fam, rita),
            () => groups.endTakeoversByOldApp(rita.userId),
            () => naming(fam, 'none', rita),
        ];
        for (const end of ends) {
            await db.delete(groupTakeovers);
            await ask(fam, sam);
            await told(people);
            await end();
            expect(await told(people)).toEqual(['rita: takeover-stopped', 'sam: takeover-stopped']);
        }
        const events = await db
            .select({ data: notificationEvents.data })
            .from(notificationEvents)
            .where(eq(notificationEvents.kind, 'takeover-stopped'));
        // Not by whom: it would say who opened HushOS.
        for (const { data } of events) {
            expect(data).toEqual({ groupId: fam.groupId, standInUserId: sam.userId });
            expect(JSON.stringify(data)).not.toContain(maya.userId);
        }
    });

    test('that it ended without a manager: whoever asked, if they are still there, and all who manage it', async () => {
        const managers = ['maya: takeover-stopped', 'rita: takeover-stopped'];
        const ends: [(fam: Family, sam: Member) => Promise<unknown>, string[]][] = [
            [(fam, sam) => stop(fam, sam), [...managers, 'sam: takeover-stopped']],
            [(fam, sam) => groupsRepository.leaveGroup(fam.groupId, sam.userId), managers],
            [(_, sam) => authRepository.setUserSuspended(sam.userId, true), managers],
        ];
        for (const [end, says] of ends) {
            const { fam, ...people } = await wholeFamily();
            await ask(fam, people.sam);
            await told(people);
            await end(fam, people.sam);
            expect(await told(people)).toEqual(says);
        }
    });

    test('that somebody took over: everybody, by mail whoever manages it, the new one too, and not that it was stopped', async () => {
        const { fam, ...people } = await wholeFamily();
        await ask(fam, people.sam);
        await clear(fam);
        const call = await takingOver(fam, people.sam, {
            holders: [people.maya, people.rita, people.sam],
        });
        await endsIn(fam, -1);
        await finish(fam, people.sam, call);
        expect(await told(people)).toEqual([
            'maya: mail done as manager',
            'maya: takeover-done',
            'pat: takeover-done-family',
            'rita: mail done as manager',
            'rita: takeover-done',
            'sam: mail done as stand-in',
            'sam: takeover-done',
        ]);
    });

    test('with the Family notices off, only what can’t be turned off', async () => {
        const { fam, ...people } = await wholeFamily();
        const { maya, rita, sam, pat } = people;
        for (const who of [maya, rita, sam, pat])
            await notificationsRepository.putSettings(who.userId, { family: false });
        const pushes = async () => (await told(people)).filter((said) => !said.includes('mail'));
        await naming(fam, 'none');
        await naming(fam, sam.userId);
        expect(await pushes()).toEqual([]);
        await ask(fam, sam);
        const asked = ['maya: takeover-asked', 'rita: takeover-asked', 'sam: takeover-asked'];
        expect(await pushes()).toEqual(asked);
        const reminder = ['maya: takeover-soon', 'rita: takeover-soon'];
        await unreminded(fam, 7 * DAY - 60);
        expect(await pushes()).toEqual(reminder);
        await unreminded(fam, DAY - 60, 1);
        expect(await pushes()).toEqual(reminder);
        await endsIn(fam, -1);
        expect(await pushes()).toEqual([]);
        await stop(fam, sam);
        expect(await pushes()).toEqual([]);
        await db.delete(groupTakeovers);
        await ask(fam, sam);
        await clear(fam);
        const call = await takingOver(fam, sam, { holders: [maya, rita, sam] });
        await endsIn(fam, -1);
        await finish(fam, sam, call);
        expect(await pushes()).toEqual([
            'maya: takeover-done',
            'rita: takeover-done',
            'sam: takeover-done',
        ]);
    });

    test('an asking that is refused or rolled back owes nothing', async () => {
        const { fam, ...people } = await wholeFamily();
        await expect(
            db.transaction(async (tx) => {
                await tx.insert(groupTakeovers).values({
                    groupId: fam.groupId,
                    standInUserId: people.sam.userId,
                    beganAt: sql`now() - interval '1 minute'`,
                    readyAt: sql`now()`,
                });
                await notices.oweAsked(tx, fam.groupId, people.sam.userId);
                throw new Error('rolled back');
            }),
        ).rejects.toThrow('rolled back');
        await ask(fam, people.sam);
        await told(people);
        await stop(fam, people.sam);
        await told(people);
        expect(await refusal(ask(fam, people.sam))).toMatchObject({ code: 'takeover-wait' });
        expect(await owed()).toEqual([]);
    });
});

describe('what isn’t so any more isn’t told', () => {
    test('an asking stopped before the worker came: only that it was stopped', async () => {
        const { fam, ...people } = await wholeFamily();
        await ask(fam, people.sam);
        await stop(fam, people.maya);
        expect(await told(people)).toEqual(['maya: takeover-stopped', 'sam: takeover-stopped']);
        // Nor does its time go on.
        await unreminded(fam, DAY - 60);
        expect(await told(people)).toEqual([]);
        expect(await owed()).toEqual([]);
    });

    test('an old asking, once a new one runs', async () => {
        const { fam, ...people } = await wholeFamily();
        await ask(fam, people.sam);
        await stop(fam, people.maya);
        await db
            .update(groupTakeovers)
            .set({ beganAt: sql`began_at - interval '30 days'`, readyAt: sql`began_at` });
        const before = await owed();
        await ask(fam, people.sam);
        // Left of the first: its asking and its end, and both would be wrong now.
        await db.delete(groupTakeoverNotices).where(
            notInArray(
                groupTakeoverNotices.id,
                before.map(({ id }) => id),
            ),
        );
        expect(await owed()).toHaveLength(9);
        expect(await told(people)).toEqual([]);
    });

    test('nobody who left, is suspended or was let go hears anything, and a manager who isn’t one now no reminder', async () => {
        const { fam, ...people } = await wholeFamily();
        const { rita, sam, pat } = people;
        await ask(fam, sam);
        await groupsRepository.leaveGroup(fam.groupId, pat.userId);
        await authRepository.setUserSuspended(rita.userId, true);
        expect(await told(people)).toEqual([
            'maya: mail asked as manager',
            'maya: takeover-asked',
            'sam: mail asked as stand-in',
            'sam: takeover-asked',
        ]);
        await authRepository.setUserSuspended(rita.userId, false);
        await unreminded(fam, 7 * DAY - 60);
        await notices.remindTakeovers();
        await db.execute(
            sql`update group_memberships set roles = '{}' where user_id = ${rita.userId}`,
        );
        expect(await told(people)).toEqual(['maya: mail soon as manager', 'maya: takeover-soon']);
    });

    test('a family that is no more, whoever was in it', async () => {
        const { fam, ...people } = await wholeFamily();
        await ask(fam, people.sam);
        await db.update(families).set({ dissolvedAt: new Date() });
        await unreminded(fam, DAY - 60);
        expect(await told(people)).toEqual([]);
        expect((await row(fam))!.reminded).toBe(0);
        expect(await notices.takeoversWithoutMail()).toBe(0);
    });

    test('that somebody now manages the family, when they don’t any more', async () => {
        const { fam, ...people } = await wholeFamily();
        const { maya, rita, sam } = people;
        await ask(fam, sam);
        const call = await takingOver(fam, sam, { holders: [maya, rita, sam] });
        await endsIn(fam, -1);
        await clear(fam);
        await finish(fam, sam, call);
        await db.execute(
            sql`update group_memberships set roles = '{}' where user_id = ${sam.userId}`,
        );
        expect(await told(people)).toEqual([]);
    });
});

describe('nobody takes over before the last reminder', () => {
    test('with none written the time is up and it is refused, with the time it would be now', async () => {
        const { fam, ...people } = await wholeFamily();
        const { maya, rita, sam } = people;
        await ask(fam, sam);
        await clear(fam);
        const call = await takingOver(fam, sam, { holders: [maya, rita, sam] });
        for (const reminded of [0, 1]) {
            await unreminded(fam, -5 * DAY, reminded);
            const refused = await refusal(finish(fam, sam, call));
            expect(refused.code).toBe('takeover-not-due');
            const hours = (Date.parse(refused.readyAt!) - Date.now()) / 1000 / HOUR;
            expect(hours).toBeGreaterThan(22.9);
            expect(hours).toBeLessThan(23.1);
            // What every app reads says the same.
            for (const { takeover } of [
                await groups.getGroup(sam.userId, fam.groupId),
                (await groups.listGroups(maya.userId)).groups[0]!,
            ])
                expect(Date.parse(takeover!.readyAt) / 1000 / HOUR).toBeCloseTo(
                    Date.parse(refused.readyAt!) / 1000 / HOUR,
                    2,
                );
        }
        expect((await head(fam.groupId)).groupKeyVersion).toBe(1);
        // A worker that comes only now sends the last one alone, and they have nearly a day from it.
        expect(await told(people)).toEqual([
            'maya: mail soon as manager',
            'maya: takeover-soon',
            'rita: mail soon as manager',
            'rita: takeover-soon',
            'sam: mail soon as stand-in',
        ]);
        expect((await refusal(finish(fam, sam, call))).code).toBe('takeover-not-due');
        const { readyAt, reminded } = (await row(fam))!;
        expect(reminded).toBe(3);
        expect((readyAt.getTime() - Date.now()) / 1000 / HOUR).toBeCloseTo(23, 1);
        await db.update(groupTakeovers).set({ readyAt: sql`now() - interval '1 second'` });
        expect(await finish(fam, sam, call)).toMatchObject({ groupKeyVersion: 2 });
    });

    test('a reminder in time moves nothing, and a late one not when they may ask again', async () => {
        const { fam, ...people } = await wholeFamily();
        await ask(fam, people.sam);
        await unreminded(fam, DAY - 60, 1);
        const { readyAt } = (await row(fam))!;
        await told(people);
        expect((await row(fam))!.readyAt).toEqual(readyAt);
        // Late by days: it ends tomorrow, and yet the 30 days from its beginning are over.
        await unreminded(fam, -5 * DAY);
        await told(people);
        expect((await row(fam))!.readyAt.getTime()).toBeGreaterThan(Date.now() + 22 * HOUR * 1000);
        await stop(fam, people.maya);
        await authRepository.cleanupExpired();
        expect(await row(fam)).toBeUndefined();
        await expect(ask(fam, people.sam)).resolves.toMatchObject({ userId: people.sam.userId });
    });

    test('a late reminder doesn’t keep the next asking waiting', async () => {
        const { fam, ...people } = await wholeFamily();
        await ask(fam, people.sam);
        await unreminded(fam, -5 * DAY);
        await told(people);
        await stop(fam, people.maya);
        // The row is still there, with an end that lies ahead.
        await expect(ask(fam, people.sam)).resolves.toMatchObject({ userId: people.sam.userId });
        expect((await row(fam))!.reminded).toBe(0);
    });

    test('the last reminder being out and the finishing at once: it isn’t finished without a day', async () => {
        for (const outFirst of [true, false]) {
            const { fam, ...people } = await wholeFamily();
            const { maya, rita, sam } = people;
            await ask(fam, sam);
            const call = await takingOver(fam, sam, { holders: [maya, rita, sam] });
            await unreminded(fam, -1, 1);
            await notices.remindTakeovers();
            await notices.sendTakeoverMails(async () => {});
            const out = () => notices.passTakeovers();
            const finishing = () => finish(fam, sam, call);
            const [one, two] = await (outFirst
                ? atOnce(fam, out, finishing)
                : atOnce(fam, finishing, out));
            expect(outFirst ? two : one).toBe('takeover-not-due');
            expect(outFirst ? one : two).toMatchObject({ out: 1, failure: undefined });
            expect((await row(fam))!.readyAt.getTime()).toBeGreaterThan(
                Date.now() + 22 * HOUR * 1000,
            );
            await db.delete(groupTakeovers);
        }
    });

    /* The last reminder is written, and none of its mails was tried. */
    const lastWritten = async (fam: Family, sam: Member) => {
        await ask(fam, sam);
        await clear(fam);
        await unreminded(fam, DAY - 60, 1);
        await notices.remindTakeovers();
        expect((await row(fam))!.reminded).toBe(2);
    };

    test('a provider that takes nothing all the while: refused, and allowed 23 hours after the first mail got through', async () => {
        const { fam, ...people } = await wholeFamily();
        const { maya, rita, sam } = people;
        await lastWritten(fam, sam);
        const call = await takingOver(fam, sam, { holders: [maya, rita, sam] });
        const all = [maya, rita, sam];
        for (const seconds of [HOUR, -DAY, -5 * DAY]) {
            await unreminded(fam, seconds, 2);
            await later();
            await told(people, { dead: all });
            expect((await row(fam))!.reminded).toBe(2);
            expect((await refusal(finish(fam, sam, call))).code).toBe('takeover-not-due');
        }
        // Told once a day to whoever runs the server.
        expect(await notices.takeoversWithoutMail()).toBe(1);
        await later();
        expect(await told(people, { dead: [maya, sam] })).toEqual(['rita: mail soon as manager']);
        const { readyAt, reminded } = (await row(fam))!;
        expect(reminded).toBe(3);
        expect((readyAt.getTime() - Date.now()) / 1000 / HOUR).toBeCloseTo(23, 1);
        expect((await refusal(finish(fam, sam, call))).code).toBe('takeover-not-due');
        // Those that failed are still tried, and the time stays.
        await later();
        expect(await told(people)).toEqual([
            'maya: mail soon as manager',
            'sam: mail soon as stand-in',
        ]);
        expect((await row(fam))!.readyAt).toEqual(readyAt);
        expect(await owed()).toEqual([]);
        await db.update(groupTakeovers).set({ readyAt: sql`now() - interval '1 second'` });
        expect(await finish(fam, sam, call)).toMatchObject({ groupKeyVersion: 2 });
    });

    test('an only manager whose mailbox is gone keeps nobody out, once the stand-in’s own mail is taken', async () => {
        const { fam, maya, sam } = await walker();
        await lastWritten(fam, sam);
        const call = await takingOver(fam, sam);
        // Both refused: nothing shows that mail goes out at all.
        await told({ maya, sam }, { dead: [maya, sam] });
        expect((await row(fam))!.reminded).toBe(2);
        await later();
        expect(await told({ maya, sam }, { dead: [maya] })).toEqual(['sam: mail soon as stand-in']);
        expect((await row(fam))!.reminded).toBe(3);
        await endsIn(fam, -1);
        expect(await finish(fam, sam, call)).toMatchObject({ groupKeyVersion: 2 });
    });

    test('one mail taken isn’t enough while another wasn’t tried, and it goes once', async () => {
        const { fam, sam } = await wholeFamily();
        await lastWritten(fam, sam);
        const mailed: string[] = [];
        for (const [most, reminded] of [
            [1, 2],
            [1, 2],
            [10, 3],
        ] as const) {
            await notices.sendTakeoverMails(async ({ email }) => {
                mailed.push(email);
            }, most);
            await notices.passTakeovers();
            expect((await row(fam))!.reminded).toBe(reminded);
            await later();
        }
        // Nor is one that was taken sent again meanwhile.
        expect(mailed).toHaveLength(3);
        expect(new Set(mailed).size).toBe(3);
    });

    test('a worker that stops before it wrote that a mail went: sent again, and nobody finishes meanwhile', async () => {
        const { fam, ...people } = await wholeFamily();
        await lastWritten(fam, people.sam);
        await db.delete(groupTakeoverNotices).where(eq(groupTakeoverNotices.channel, 'push'));
        // The provider has the mail and the worker is gone.
        let reached: () => void;
        const sending = new Promise<void>((done) => (reached = done));
        void notices.sendTakeoverMails(() => {
            reached();
            return new Promise(() => {});
        });
        await sending;
        expect(await told(people)).toHaveLength(2);
        expect((await row(fam))!.reminded).toBe(2);
        await later();
        expect(await told(people)).toHaveLength(1);
        expect((await row(fam))!.reminded).toBe(3);
    });

    test('a worker that stops after it: the next one goes on without another mail', async () => {
        const { fam, ...people } = await wholeFamily();
        await lastWritten(fam, people.sam);
        await notices.sendTakeoverMails(async () => {});
        await later();
        const said = await told(people);
        expect(said.filter((one) => one.includes('mail'))).toEqual([]);
        expect((await row(fam))!.reminded).toBe(3);
        expect(await owed()).toEqual([]);
    });

    test('whoever manages the family by then is owed it first, and whoever doesn’t any more isn’t waited for', async () => {
        const { fam, ...people } = await wholeFamily();
        const { rita, sam, pat } = people;
        await lastWritten(fam, sam);
        await authRepository.setUserSuspended(rita.userId, true);
        // It was taken for Maya and the stand-in, and just then Pat begins to manage the family.
        expect(await notices.sendTakeoverMails(async () => {})).toMatchObject({
            mailed: 2,
            dropped: 1,
        });
        await notices.sendTakeoverPushes(async () => {});
        await db.execute(
            sql`update group_memberships set roles = '{members}' where user_id = ${pat.userId}`,
        );
        expect(await notices.passTakeovers()).toMatchObject({ out: 0, failure: undefined });
        expect((await row(fam))!.reminded).toBe(2);
        expect(await told(people)).toEqual(['pat: mail soon as manager', 'pat: takeover-soon']);
        expect((await row(fam))!.reminded).toBe(3);
    });

    test('mails of it dropped as too old are owed again, so it isn’t shut out for good', async () => {
        const { fam, ...people } = await wholeFamily();
        await lastWritten(fam, people.sam);
        await db.update(groupTakeoverNotices).set({ createdAt: sql`now() - interval '31 days'` });
        await notices.dropOldTakeoverNotices();
        expect(await owed()).toEqual([]);
        expect(await told(people)).toHaveLength(5);
        expect((await row(fam))!.reminded).toBe(3);
    });

    test('families that wait for a provider keep none after them from being looked at', async () => {
        const all = [await wholeFamily(), await wholeFamily(), await wholeFamily()].sort((a, b) =>
            a.fam.groupId < b.fam.groupId ? -1 : 1,
        );
        for (const { fam, sam } of all) await lastWritten(fam, sam);
        // Only the last one's mails were taken, and the page has room for one family.
        const { fam, sam } = all[2]!;
        await db
            .update(groupTakeoverNotices)
            .set({ outcome: 'failed' })
            .where(eq(groupTakeoverNotices.channel, 'mail'));
        await db
            .update(groupTakeoverNotices)
            .set({ outcome: 'sent' })
            .where(
                and(
                    eq(groupTakeoverNotices.groupId, fam.groupId),
                    eq(groupTakeoverNotices.channel, 'mail'),
                ),
            );
        expect(await notices.passTakeovers(1)).toEqual({ out: 1, ready: 0, failure: undefined });
        expect((await row(fam))!.reminded).toBe(3);
        await endsIn(fam, -1);
        expect(await notices.passTakeovers(1)).toEqual({ out: 0, ready: 1, failure: undefined });
        expect((await owed()).filter(({ kind }) => kind === 'ready')).toEqual([
            expect.objectContaining({ userId: sam.userId, channel: 'push' }),
            expect.objectContaining({ userId: sam.userId, channel: 'mail' }),
        ]);
    });

    test('a week’s mail that failed isn’t a try at the last one, for somebody who manages again', async () => {
        const { fam, ...people } = await wholeFamily();
        const { rita, sam } = people;
        await ask(fam, sam);
        await clear(fam);
        const ritas = (roles: string) =>
            db.execute(
                sql`update group_memberships set roles = ${roles}::text[] where user_id = ${rita.userId}`,
            );
        await unreminded(fam, 7 * DAY - 60);
        await told(people, { dead: [rita] });
        // The last one is written while she doesn't manage the family.
        await ritas('{}');
        await unreminded(fam, DAY - 60, 1);
        await notices.remindTakeovers();
        await ritas('{members}');
        expect(await told(people)).toEqual([
            'maya: mail soon as manager',
            'maya: takeover-soon',
            'rita: mail soon as manager',
            'rita: takeover-soon',
            'sam: mail soon as stand-in',
        ]);
        expect((await row(fam))!.reminded).toBe(3);
    });

    test('a stand-in whose last reminder failed hears that they can, and not the date that is past', async () => {
        const { fam, ...people } = await wholeFamily();
        await lastWritten(fam, people.sam);
        await told(people, { dead: [people.sam] });
        expect((await row(fam))!.reminded).toBe(3);
        await unreminded(fam, -60, 3);
        await later();
        expect(await told(people)).toEqual(['sam: mail ready as stand-in', 'sam: takeover-ready']);
        expect(await told(people)).toEqual([]);
    });

    test('a stop leaves nothing of a mail that went', async () => {
        const { fam, ...people } = await wholeFamily();
        await lastWritten(fam, people.sam);
        await notices.sendTakeoverMails(async () => {}, 1);
        await stop(fam, people.maya);
        await told(people);
        expect(await owed()).toEqual([]);
    });

    test('the reminder and a stop at once: a stopped one gets none', async () => {
        const { fam, ...people } = await wholeFamily();
        await ask(fam, people.sam);
        await clear(fam);
        await unreminded(fam, DAY - 60);
        const [, reminded] = await atOnce(
            fam,
            () => stop(fam, people.maya),
            () => notices.remindTakeovers(),
        );
        expect(reminded).toMatchObject({ done: 0, failure: undefined });
        expect((await owed()).map(({ kind }) => kind)).toEqual(['stopped', 'stopped']);
    });

    test('two workers at once write one reminder', async () => {
        const { fam, ...people } = await wholeFamily();
        await ask(fam, people.sam);
        await clear(fam);
        await unreminded(fam, DAY - 60);
        const remind = () => notices.remindTakeovers();
        expect(await atOnce(fam, remind, remind)).toEqual([
            { done: 1, failure: undefined },
            { done: 0, failure: undefined },
        ]);
        expect(await owed()).toHaveLength(5);
    });

    test('a worker that can’t send mail writes none, tells the devices, and the operator can count it', async () => {
        const { fam, ...people } = await wholeFamily();
        await ask(fam, people.sam);
        expect(await told(people, { mail: false })).toEqual([
            'maya: takeover-asked',
            'pat: takeover-asked-family',
            'rita: takeover-asked',
            'sam: takeover-asked',
        ]);
        expect(await notices.takeoversWithoutMail()).toBe(0);
        await db.update(groupTakeoverNotices).set({ createdAt: sql`now() - interval '25 hours'` });
        expect(await notices.takeoversWithoutMail()).toBe(1);
        await clear(fam);
        expect(await notices.takeoversWithoutMail()).toBe(0);
        // The last reminder is overdue, written or not.
        for (const reminded of [1, 2]) {
            await unreminded(fam, -60, reminded);
            expect(await notices.takeoversWithoutMail()).toBe(1);
        }
        await unreminded(fam, -60, 3);
        expect(await notices.takeoversWithoutMail()).toBe(0);
        await stop(fam, people.maya);
        expect(await notices.takeoversWithoutMail()).toBe(0);
    });

    test('once the last reminder is out, that they can take over goes to the devices without mail settings too', async () => {
        const { fam, ...people } = await wholeFamily();
        await ask(fam, people.sam);
        await clear(fam);
        await endsIn(fam, -1);
        expect(await told(people, { mail: false })).toEqual(['sam: takeover-ready']);
        // The mail waits for settings that work.
        expect(await told(people)).toEqual(['sam: mail ready as stand-in']);
    });

    test('a notice that was late says the time that counts now', async () => {
        const { fam, ...people } = await wholeFamily();
        await ask(fam, people.sam);
        await unreminded(fam, HOUR);
        const before = Date.now();
        await told(people, { mail: false });
        const events = await db.select().from(notificationEvents);
        expect(events).toHaveLength(4);
        for (const { data } of events)
            expect(Date.parse((data as { readyAt: string }).readyAt)).toBeGreaterThanOrEqual(
                before + 23 * HOUR * 1000 - 1000,
            );
    });

    test('one family’s failure holds up no other', async () => {
        const [one, two] = [await wholeFamily(), await wholeFamily()];
        for (const { fam, sam } of [one, two]) {
            await ask(fam, sam);
            await clear(fam);
        }
        await db.update(groupTakeovers).set({ readyAt: sql`now() + interval '23 hours'` });
        await db.execute(
            sql.raw(`create function broken() returns trigger language plpgsql as $$ begin
                if new.group_id = '${one.fam.groupId}' then raise exception 'broken'; end if; return new; end $$`),
        );
        await db.execute(
            sql`create trigger broken before insert on group_takeover_notices for each row execute function broken()`,
        );
        try {
            const outcome = await notices.remindTakeovers();
            expect(outcome.done).toBe(1);
            expect(outcome.failure).toBeDefined();
        } finally {
            await db.execute(sql`drop function broken cascade`);
        }
        // Undone with what it couldn't write, so the next run owes it still.
        expect((await row(one.fam))!.reminded).toBe(0);
        expect((await row(two.fam))!.reminded).toBe(2);
    });
});

describe('with the switch off', () => {
    test('nothing says that somebody can take over, and it goes once it is on; an end is told', async () => {
        const { fam, ...people } = await wholeFamily();
        await ask(fam, people.sam);
        await unreminded(fam, -60);
        open.identity = false;
        expect(await told(people)).toEqual([]);
        expect((await row(fam))!.reminded).toBe(0);
        expect(await notices.takeoversWithoutMail()).toBe(0);
        await stop(fam, people.maya);
        expect(await told(people)).toEqual(['maya: takeover-stopped', 'sam: takeover-stopped']);
        open.identity = true;
        const { fam: next, ...others } = await wholeFamily();
        await ask(next, others.sam);
        open.identity = false;
        expect(await told(others)).toEqual([]);
        open.identity = true;
        expect(await told(others)).toHaveLength(7);
    });
});

describe('each goes once, and none is skipped', () => {
    test('a worker that stops between the event and the ping: the next one pings the same event', async () => {
        const { fam, maya, sam } = await walker();
        await clear(fam);
        await ask(fam, sam);
        const pinged: string[] = [];
        const stopping = await notices.sendTakeoverPushes(async ({ id }) => {
            pinged.push(id);
            throw new Error('gone');
        });
        expect(stopping).toMatchObject({ pushed: 0, failed: 2 });
        // Nobody else takes it meanwhile.
        expect(await told({ maya, sam }, { mail: false })).toEqual([]);
        await later();
        const again: string[] = [];
        await notices.sendTakeoverPushes(async ({ id }) => again.push(id));
        expect(again.sort()).toEqual(pinged.sort());
        expect(await db.select().from(notificationEvents)).toHaveLength(2);
        await later();
        expect(await told({ maya, sam }, { mail: false })).toEqual([]);
    });

    test('turned off before a push is tried again: only what can’t be turned off is', async () => {
        const { fam, ...people } = await wholeFamily();
        await ask(fam, people.sam);
        const stopping = await notices.sendTakeoverPushes(async () => {
            throw new Error('gone');
        });
        expect(stopping.failed).toBe(4);
        for (const who of Object.values(people))
            await notificationsRepository.putSettings(who.userId, { family: false });
        await later();
        expect(await told(people, { mail: false })).toEqual([
            'maya: takeover-asked',
            'rita: takeover-asked',
            'sam: takeover-asked',
        ]);
    });

    test('a push tried again is the event that was recorded, whatever its person is in the family by then', async () => {
        const { fam, ...people } = await wholeFamily();
        const { maya, rita, sam, pat } = people;
        await ask(fam, sam);
        await notices.sendTakeoverPushes(async () => {
            throw new Error('gone');
        });
        for (const who of [maya, rita, sam, pat])
            await notificationsRepository.putSettings(who.userId, { family: false });
        // Rita was told as a manager, Pat as anybody else.
        await db.execute(
            sql`update group_memberships set roles = case when user_id = ${pat.userId} then '{members}'::text[] else '{}'::text[] end where user_id in (${rita.userId}, ${pat.userId})`,
        );
        await later();
        const pinged: string[] = [];
        const outcome = await notices.sendTakeoverPushes(async (event) => {
            const [stored] = await db
                .select({ userId: notificationEvents.userId })
                .from(notificationEvents)
                .where(eq(notificationEvents.id, event.id));
            pinged.push(`${stored!.userId} ${event.kind} ${event.class}`);
        });
        expect(outcome).toMatchObject({ pushed: 3, dropped: 1, failed: 0 });
        expect(pinged.sort()).toEqual(
            [maya, rita, sam].map((who) => `${who.userId} takeover-asked security`).sort(),
        );
    });

    test('however many wait for a pause to end, they hold up no other family', async () => {
        const paused = [await wholeFamily(), await wholeFamily()];
        const until = new Date(Date.now() + 15 * 60_000);
        for (const { fam, maya, sam } of paused) {
            await ask(fam, sam);
            await clear(fam);
            await endsIn(fam, -1);
            await db.insert(groupHolds).values({
                groupId: fam.groupId,
                userId: sam.userId,
                heldBy: maya.userId,
                expiresAt: until,
            });
        }
        await notices.passTakeovers();
        const { fam, ...people } = await wholeFamily();
        await ask(fam, people.sam);
        // Each run has room for the two that wait.
        for (let run = 0; run < 2; run++) {
            await notices.sendTakeoverPushes(async () => {}, 2);
            await notices.sendTakeoverMails(async () => {}, 2);
        }
        const left = await owed();
        expect(left.filter(({ groupId }) => groupId === fam.groupId)).toHaveLength(3);
        // Those that wait come up as soon as the pause is over, and none before.
        const waiting = left.filter(({ kind }) => kind === 'ready');
        expect(waiting).toHaveLength(4);
        for (const { retryAfter } of waiting) expect(retryAfter).toEqual(until);
    });

    test('that they can take over waits while a manager has paused the stand-in', async () => {
        const { fam, ...people } = await wholeFamily();
        await ask(fam, people.sam);
        await clear(fam);
        await endsIn(fam, -1);
        await db.insert(groupHolds).values({
            groupId: fam.groupId,
            userId: people.sam.userId,
            heldBy: people.maya.userId,
            expiresAt: sql`now() + interval '15 minutes'`,
        });
        for (let run = 0; run < 2; run++) expect(await told(people)).toEqual([]);
        await db.update(groupHolds).set({ expiresAt: sql`now() - interval '1 second'` });
        await later();
        expect(await told(people)).toEqual(['sam: mail ready as stand-in', 'sam: takeover-ready']);
        expect(await told(people)).toEqual([]);
    });

    test('two workers at once record one event and send one mail', async () => {
        const { fam, sam } = await walker();
        await clear(fam);
        await ask(fam, sam);
        const mails: string[] = [];
        const run = async () => {
            const { pushed } = await notices.sendTakeoverPushes(
                () => new Promise((done) => setTimeout(done, 50)),
            );
            const { mailed } = await notices.sendTakeoverMails(async ({ email }) => {
                mails.push(email);
                await new Promise((done) => setTimeout(done, 50));
            });
            return [pushed, mailed];
        };
        const counts = await Promise.all([run(), run(), run()]);
        expect(counts.map(([pushed]) => pushed!).reduce((a, b) => a + b)).toBe(2);
        expect(new Set(mails).size).toBe(2);
        expect(mails).toHaveLength(2);
        expect(await db.select().from(notificationEvents)).toHaveLength(2);
        expect(await owed()).toEqual([]);
    });

    test('a mail that fails is tried again later, behind the others, and three failures end a run', async () => {
        const { fam, ...people } = await wholeFamily();
        await ask(fam, people.sam);
        const tried: string[] = [];
        const send = (broken: Member[]) => async (notice: { email: string }) => {
            tried.push(notice.email);
            if (broken.some((who) => who.email === notice.email)) throw new Error('refused');
        };
        // The oldest fails: the two after it go.
        const [first] = await db
            .select({ userId: groupTakeoverNotices.userId })
            .from(groupTakeoverNotices)
            .where(eq(groupTakeoverNotices.channel, 'mail'))
            .orderBy(groupTakeoverNotices.createdAt, groupTakeoverNotices.id);
        const refused = Object.values(people).find((who) => who.userId === first!.userId)!;
        expect(await notices.sendTakeoverMails(send([refused]))).toMatchObject({
            mailed: 2,
            failed: 1,
        });
        expect(tried).toHaveLength(3);
        expect(await notices.sendTakeoverMails(send([]))).toMatchObject({ mailed: 0 });
        // Owed since: it goes first.
        const next = await wholeFamily();
        await ask(next.fam, next.sam);
        await later();
        await db
            .update(groupTakeoverNotices)
            .set({ retryAfter: null })
            .where(eq(groupTakeoverNotices.groupId, next.fam.groupId));
        tried.length = 0;
        expect(await notices.sendTakeoverMails(send([refused]))).toMatchObject({ mailed: 3 });
        expect(tried.at(-1)).toBe(refused.email);
        await later();
        expect(await notices.sendTakeoverMails(send([]))).toMatchObject({ mailed: 1 });
        // The provider is down.
        const down = [await wholeFamily(), await wholeFamily()];
        for (const { fam: one, sam } of down) await ask(one, sam);
        const always = async () => {
            throw new Error('down');
        };
        expect(await notices.sendTakeoverMails(always)).toMatchObject({ mailed: 0, failed: 3 });
    });

    test('what couldn’t be sent for 30 days is dropped', async () => {
        const { fam, sam } = await walker();
        await clear(fam);
        await ask(fam, sam);
        await db
            .update(groupTakeoverNotices)
            .set({ createdAt: sql`now() - interval '29 days'` })
            .where(eq(groupTakeoverNotices.userId, sam.userId));
        expect(await notices.dropOldTakeoverNotices()).toBe(0);
        await db
            .update(groupTakeoverNotices)
            .set({ createdAt: sql`now() - interval '31 days'` })
            .where(eq(groupTakeoverNotices.userId, sam.userId));
        expect(await notices.dropOldTakeoverNotices()).toBe(2);
        expect(await owed()).toHaveLength(2);
    });

    test('with notifications off on the server the mails go and no event is kept', async () => {
        const { fam, ...people } = await wholeFamily();
        await ask(fam, people.sam);
        notifications.NOTIFICATIONS_ENABLED = false;
        expect(await told(people)).toEqual([
            'maya: mail asked as manager',
            'rita: mail asked as manager',
            'sam: mail asked as stand-in',
        ]);
        expect(await db.select().from(notificationEvents)).toEqual([]);
        expect(await owed()).toEqual([]);
    });

    test('a reminder takes the place of what a manager wasn’t told yet, and what is said is the time as it is now', async () => {
        const { fam, ...people } = await wholeFamily();
        await ask(fam, people.sam);
        await unreminded(fam, -5 * DAY);
        await notices.remindTakeovers();
        const mails: { as: string; kind: string; readyAt: Date | null }[] = [];
        await notices.sendTakeoverMails(async (notice) => {
            mails.push(notice);
        });
        expect(mails.map(({ as, kind }) => `${kind} as ${as}`).sort()).toEqual([
            'soon as manager',
            'soon as manager',
            'soon as stand-in',
        ]);
        await notices.passTakeovers();
        // Never sooner than a mail said.
        const { readyAt } = (await row(fam))!;
        for (const mail of mails) {
            expect(mail.readyAt!.getTime()).toBeLessThanOrEqual(readyAt.getTime());
            expect(mail.readyAt!.getTime()).toBeGreaterThan(Date.now() + 22 * HOUR * 1000);
        }
    });
});

describe('at the same moment neither is ended for the other', () => {
    test('an asking and the suspension of somebody who manages the family', async () => {
        const { fam, maya, rita, sam, pat } = await wholeFamily();
        const [asked, suspended] = await atOnce(
            fam,
            () => ask(fam, sam),
            () => authRepository.setUserSuspended(sam.userId, true),
            sam,
        );
        expect(asked).toMatchObject({ userId: sam.userId });
        expect(suspended).toMatchObject({ id: sam.userId });
        // The suspension ended it: both managers are told of that, and nobody of the asking.
        expect(await told({ maya, rita, sam, pat })).toEqual([
            'maya: takeover-stopped',
            'rita: takeover-stopped',
        ]);
    });

    test('a push and somebody leaving: whoever is gone by then isn’t told', async () => {
        const { fam, ...people } = await wholeFamily();
        await ask(fam, people.sam);
        await db
            .delete(groupTakeoverNotices)
            .where(sql`${groupTakeoverNotices.userId} <> ${people.pat.userId}`);
        const [left, pushes] = await atOnce(
            fam,
            () => groupsRepository.leaveGroup(fam.groupId, people.pat.userId),
            () => notices.sendTakeoverPushes(async () => {}),
        );
        expect(left).toMatchObject({ status: 'left' });
        expect(pushes).toMatchObject({ pushed: 0, dropped: 1, failed: 0 });
    });

    test('a push and its account’s deletion', async () => {
        const account = await deletable();
        const { fam, maya, sam } = await walker(account.member);
        await clear(fam);
        await ask(fam, sam);
        const blocker = new Client({ connectionString: process.env.DATABASE_URL });
        await blocker.connect();
        try {
            await blocker.query('begin');
            await blocker.query('select 1 from users where id = $1 for update', [sam.userId]);
            const pushing = notices.sendTakeoverPushes(async () => {});
            expect(await lockWaiters(blocker, 1)).toBe(1);
            const removing = account.remove();
            expect(await lockWaiters(blocker, 2)).toBe(2);
            await blocker.query('rollback');
            expect(await pushing).toMatchObject({ failed: 0 });
            expect(await removing).toBe(true);
        } finally {
            await blocker.end();
        }
        expect(await db.select().from(users).where(eq(users.id, sam.userId))).toEqual([]);
        // Whatever named them went with them.
        expect(
            await db
                .select()
                .from(groupTakeoverNotices)
                .where(
                    and(
                        eq(groupTakeoverNotices.groupId, fam.groupId),
                        eq(groupTakeoverNotices.standInUserId, sam.userId),
                    ),
                ),
        ).toEqual([]);
        expect(await told({ maya })).toEqual([]);
    });
});
