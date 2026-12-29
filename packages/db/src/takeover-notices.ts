import { identityV3 } from '@hushos/env/identity-v3';
import { notificationsEnv } from '@hushos/env/notifications';
import { and, asc, eq, gt, inArray, isNull, sql, type SQL } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { db } from './client';
import type { Tx } from './drive';
import { namedStandIn } from './family-shares';
import {
    memberHoldersOf,
    recordEvent,
    securityTargets,
    wantsKind,
    type RecordedEvent,
} from './notifications';
import {
    groupHolds,
    groupMemberships,
    groupTakeoverNotices,
    groupTakeovers,
    groups,
    NOTIFICATION_KINDS,
    notificationEvents,
    users,
    type NotificationKind,
    type TakeoverNoticeKind,
} from './schema';

/*
 * Who is told of a family's stand-in (docs/groups-design.md 3.7, "Who is told"). What happens writes what is
 * owed in its own transaction, under the family's lock (the functions called `owe…`), and records nothing
 * there: recording locks accounts, and somebody's suspension or another family could wait on those the other
 * way round. The worker does the rest: the reminders as their time comes (remindTakeovers), the pushes and the
 * mails, and what follows from them (passTakeovers).
 *
 * Everything is asked again just before it goes, so nobody hears of an asking that is over, and nobody who
 * left, or whom an operator suspended, hears anything. Each goes once, and a worker that stops in the middle
 * can send one twice, never skip one: a row is deleted only after it went.
 */

/* `reminded`, the steps of an asking's time (schema/groups.ts). */
const WEEK = 1;
const LAST_WRITTEN = 2;
const LAST_OUT = 3;
const TOLD_READY = 4;
/*
 * Nobody takes over sooner than this after the last reminder is out. It goes a day before the end, so one that is
 * less than an hour late changes nothing.
 */
const FINAL_NOTICE_HOURS = 23;
/*
 * From when the stand-in can take over: `ready_at`, once the last reminder is out. Until then never sooner than it
 * would leave the managers, if it were out now. So a time that was said is never later than the one that counts.
 * Not now(), the transaction's start: the family's lock may have been waited for since.
 */
const readyIfOutNow = sql`greatest(${groupTakeovers.readyAt}, statement_timestamp() + make_interval(hours => ${FINAL_NOTICE_HOURS}))`;
export const readyFrom = sql`case when ${groupTakeovers.reminded} >= ${LAST_OUT} then ${groupTakeovers.readyAt} else ${readyIfOutNow} end`;
export const takeoverReadyAt = sql<Date>`${readyFrom}`.mapWith(groupTakeovers.readyAt);

/* What isn't sent any more: past the time an event can be fetched too. Whoever it was for wasn't told. */
const OWED_DAYS = 30;
/* How long a worker has one, and so how long one that failed waits, behind every other one. */
const RETRY_AFTER_MINUTES = 15;
/* A run of mails stops after this many that failed: the provider is down. */
const FAILURES_PER_RUN = 3;
/* The reminders, in hours before the end. */
const REMINDER_HOURS = 7 * 24;
const LAST_REMINDER_HOURS = 24;
/* How many families are read at a time. */
const FAMILIES = 500;

/* ------------------------------------------------------------------------- */
/* What is owed, written where it happens                                     */
/* ------------------------------------------------------------------------- */

async function membersOf(tx: Tx, groupId: string) {
    return (
        await tx
            .select({ userId: groupMemberships.userId, roles: groupMemberships.roles })
            .from(groupMemberships)
            .where(and(eq(groupMemberships.groupId, groupId), eq(groupMemberships.state, 'active')))
            .orderBy(groupMemberships.userId)
    ).map(({ userId, roles }) => ({ userId, manages: roles.includes('members') }));
}

async function owe(
    tx: Tx,
    about: { groupId: string; standInUserId: string; kind: TakeoverNoticeKind },
    to: { push: string[]; mail?: string[] },
) {
    // Copied by the database, to the microsecond: it is compared with the row's own.
    const beganAt =
        about.kind === 'named'
            ? null
            : sql`(select ${groupTakeovers.beganAt} from ${groupTakeovers} where ${groupTakeovers.groupId} = ${about.groupId})`;
    const rows = [
        ...to.push.map((userId) => ({ ...about, userId, beganAt, channel: 'push' as const })),
        ...(to.mail ?? []).map((userId) => ({
            ...about,
            userId,
            beganAt,
            channel: 'mail' as const,
        })),
    ];
    if (rows.length) await tx.insert(groupTakeoverNotices).values(rows);
}

/* What was still owed about this family and says less than what comes now. */
async function drop(
    tx: Tx,
    groupId: string,
    kinds: TakeoverNoticeKind[],
    userIds?: string[],
    channel?: 'mail',
) {
    await tx
        .delete(groupTakeoverNotices)
        .where(
            and(
                eq(groupTakeoverNotices.groupId, groupId),
                inArray(groupTakeoverNotices.kind, kinds),
                userIds && inArray(groupTakeoverNotices.userId, userIds),
                channel && eq(groupTakeoverNotices.channel, channel),
            ),
        );
}
/* The mails of a last reminder that were taken: kept only to tell that it is out. */
const forgetTaken = (tx: Tx, groupId: string) =>
    tx
        .delete(groupTakeoverNotices)
        .where(
            and(
                eq(groupTakeoverNotices.groupId, groupId),
                eq(groupTakeoverNotices.outcome, 'sent'),
            ),
        );

/* The family's newest list names somebody the list before didn't. */
export async function oweNamed(tx: Tx, groupId: string, standInUserId: string) {
    await drop(tx, groupId, ['named'], [standInUserId]);
    await owe(tx, { groupId, standInUserId, kind: 'named' }, { push: [standInUserId] });
}

/* They asked: everybody in the family hears it, whoever manages it and they themselves by mail too. */
export async function oweAsked(tx: Tx, groupId: string, standInUserId: string) {
    const members = await membersOf(tx, groupId);
    await owe(
        tx,
        { groupId, standInUserId, kind: 'asked' },
        {
            push: members.map(({ userId }) => userId),
            mail: members
                .filter(({ userId, manages }) => manages || userId === standInUserId)
                .map(({ userId }) => userId),
        },
    );
}

/*
 * What they asked for ended. They hear it, and the manager whose doing it was (`by`): the others aren't told,
 * as it would say that one of them opened HushOS. When no manager did it, all of them hear it.
 */
export async function oweStopped(
    tx: Tx,
    groupId: string,
    standInUserId: string,
    by: string | null,
) {
    await forgetTaken(tx, groupId);
    const managers = by ? [by] : await memberHoldersOf(groupId, tx);
    await owe(
        tx,
        { groupId, standInUserId, kind: 'stopped' },
        { push: [...new Set([standInUserId, ...managers])].sort() },
    );
}

/* They took over, and manage the family by now: everybody hears it, its managers by mail too, themselves among them. */
export async function oweDone(tx: Tx, groupId: string, standInUserId: string) {
    const members = await membersOf(tx, groupId);
    await owe(
        tx,
        { groupId, standInUserId, kind: 'done' },
        {
            push: members.map(({ userId }) => userId),
            mail: members.filter(({ manages }) => manages).map(({ userId }) => userId),
        },
    );
}

/* ------------------------------------------------------------------------- */
/* The time that passes                                                       */
/* ------------------------------------------------------------------------- */

const hoursBefore = (hours: number) =>
    sql`${groupTakeovers.readyAt} - make_interval(hours => ${hours}) <= statement_timestamp()`;
/* The reminder whose time has come. */
const reached = sql<number>`case when ${hoursBefore(LAST_REMINDER_HOURS)} then ${LAST_WRITTEN}::int when ${hoursBefore(REMINDER_HOURS)} then ${WEEK} else 0 end`;
const reminderDue = sql`(${groupTakeovers.standInUserId} is not null and ${reached} > ${groupTakeovers.reminded})`;

/*
 * Does one thing in every family it is due in, under the family's lock. One that fails holds up none after it, nor
 * do those that stay due, however many wait for a provider: each run comes to every family, a page at a time.
 */
async function inEach(due: SQL, page: number, step: (tx: Tx, groupId: string) => Promise<boolean>) {
    const outcome = { done: 0, failure: undefined as unknown };
    if (!identityV3.identity) return outcome;
    for (let after: string | undefined; ;) {
        const families = await db
            .select({ groupId: groupTakeovers.groupId })
            .from(groupTakeovers)
            .innerJoin(
                groups,
                and(eq(groups.id, groupTakeovers.groupId), isNull(groups.dissolvedAt)),
            )
            .where(and(due, after ? gt(groupTakeovers.groupId, after) : undefined))
            .orderBy(asc(groupTakeovers.groupId))
            .limit(page);
        for (const { groupId } of families)
            try {
                const done = await db.transaction(async (tx) => {
                    await tx
                        .select({ id: groups.id })
                        .from(groups)
                        .where(eq(groups.id, groupId))
                        .for('update');
                    return step(tx, groupId);
                });
                if (done) outcome.done++;
            } catch (error) {
                outcome.failure ??= error;
            }
        if (families.length < page) return outcome;
        after = families.at(-1)!.groupId;
    }
}
/* One step on, asked again under the lock: another worker may have been here, or somebody stopped it. */
async function stepOn(
    tx: Tx,
    groupId: string,
    due: SQL,
    set: { reminded: number | SQL; readyAt?: SQL },
) {
    const [row] = await tx
        .update(groupTakeovers)
        .set(set)
        .where(and(eq(groupTakeovers.groupId, groupId), due))
        .returning({
            standInUserId: groupTakeovers.standInUserId,
            reminded: groupTakeovers.reminded,
        });
    return row?.standInUserId ? { ...row, standInUserId: row.standInUserId } : null;
}

/*
 * Writes the reminders that are due. Called only by a worker that can send mail, and with the switch on: an absent
 * manager's one chance to hear of it is the mail. After a time in which no worker ran only the last one is written.
 *
 * The last one goes by mail to the stand-in too. When a family's only manager has a mailbox that is gone, that
 * theirs is taken shows that mail goes out at all.
 */
export function remindTakeovers(page = FAMILIES) {
    return inEach(reminderDue, page, async (tx, groupId) => {
        const row = await stepOn(tx, groupId, reminderDue, { reminded: reached });
        if (!row) return false;
        const { standInUserId } = row;
        const managers = (await memberHoldersOf(groupId, tx)).sort();
        const last = row.reminded === LAST_WRITTEN;
        // It says all that an earlier one still unsent would, with the date as it is now.
        await drop(tx, groupId, ['asked'], managers);
        // Whoever it was for: a try at the week's mail must never count as one at the last (lastOut).
        await drop(tx, groupId, ['soon']);
        if (last) await drop(tx, groupId, ['asked'], [standInUserId], 'mail');
        await owe(
            tx,
            { groupId, standInUserId, kind: 'soon' },
            { push: managers, mail: last ? [...managers, standInUserId] : managers },
        );
        return true;
    });
}

const written = sql`(${groupTakeovers.standInUserId} is not null and ${groupTakeovers.reminded} = ${LAST_WRITTEN})`;
const over = sql`(${groupTakeovers.standInUserId} is not null and ${groupTakeovers.reminded} = ${LAST_OUT} and ${groupTakeovers.readyAt} <= statement_timestamp())`;
/*
 * What needs no mail of its own, so a worker that can't send any does it too: that a last reminder is out, from
 * which the managers have nearly a day, and that somebody can take over now.
 */
export async function passTakeovers(page = FAMILIES) {
    const out = await inEach(written, page, lastOut);
    const ready = await inEach(over, page, async (tx, groupId) => {
        const row = await stepOn(tx, groupId, over, { reminded: TOLD_READY });
        if (!row) return false;
        const { standInUserId } = row;
        await drop(tx, groupId, ['asked', 'soon'], [standInUserId]);
        await owe(
            tx,
            { groupId, standInUserId, kind: 'ready' },
            { push: [standInUserId], mail: [standInUserId] },
        );
        return true;
    });
    return { out: out.done, ready: ready.done, failure: out.failure ?? ready.failure };
}

/*
 * The last reminder is out once the provider took one of its mails and every other was tried. So one mailbox that
 * is gone blocks nothing, and a provider that takes no mail does, like settings that are missing.
 *
 * Judged by who manages the family now: whoever began to since it was written, or whose mail was dropped as too
 * old, is owed theirs first.
 */
async function lastOut(tx: Tx, groupId: string) {
    const [row] = await tx
        .select({ standInUserId: groupTakeovers.standInUserId, beganAt: groupTakeovers.beganAt })
        .from(groupTakeovers)
        .where(and(eq(groupTakeovers.groupId, groupId), written));
    if (!row?.standInUserId) return false;
    const { standInUserId } = row;
    const managers = await tx
        .select({ userId: groupMemberships.userId })
        .from(groupMemberships)
        .innerJoin(users, and(eq(users.id, groupMemberships.userId), isNull(users.suspendedAt)))
        .where(
            and(
                eq(groupMemberships.groupId, groupId),
                eq(groupMemberships.state, 'active'),
                sql`'members' = any(${groupMemberships.roles})`,
            ),
        )
        .orderBy(groupMemberships.userId);
    const mails = new Map(
        (
            await tx
                .select({
                    userId: groupTakeoverNotices.userId,
                    outcome: groupTakeoverNotices.outcome,
                })
                .from(groupTakeoverNotices)
                .innerJoin(
                    groupTakeovers,
                    and(
                        eq(groupTakeovers.groupId, groupTakeoverNotices.groupId),
                        eq(groupTakeovers.beganAt, groupTakeoverNotices.beganAt),
                    ),
                )
                .where(
                    and(
                        eq(groupTakeoverNotices.groupId, groupId),
                        eq(groupTakeoverNotices.kind, 'soon'),
                        eq(groupTakeoverNotices.channel, 'mail'),
                    ),
                )
        ).map(({ userId, outcome }) => [userId, outcome]),
    );
    const missing = managers.map(({ userId }) => userId).filter((userId) => !mails.has(userId));
    const everyone = [...managers.map(({ userId }) => userId), standInUserId];
    if (everyone.some((userId) => !mails.has(userId))) {
        await owe(
            tx,
            { groupId, standInUserId, kind: 'soon' },
            { push: missing, mail: everyone.filter((userId) => !mails.has(userId)) },
        );
        return false;
    }
    if (everyone.some((userId) => !mails.get(userId)) || ![...mails.values()].includes('sent'))
        return false;
    await stepOn(tx, groupId, written, { reminded: LAST_OUT, readyAt: readyIfOutNow });
    await forgetTaken(tx, groupId);
    return true;
}

/* ------------------------------------------------------------------------- */
/* Sending                                                                    */
/* ------------------------------------------------------------------------- */

/* With the switch off nobody can finish, so nothing says that they can. It waits, and goes once it is on. */
const sendable = () =>
    identityV3.identity
        ? undefined
        : sql`${groupTakeoverNotices.kind} not in ('asked', 'soon', 'ready')`;
const free = sql`(${groupTakeoverNotices.outcome} is distinct from 'sent' and (${groupTakeoverNotices.retryAfter} is null or ${groupTakeoverNotices.retryAfter} <= statement_timestamp()))`;
const taken = sql`statement_timestamp() + make_interval(mins => ${RETRY_AFTER_MINUTES})`;

/* Never tried first, oldest first, then those that failed, by when. */
const owed = (channel: 'push' | 'mail', limit: number) =>
    db
        .select({
            id: groupTakeoverNotices.id,
            groupId: groupTakeoverNotices.groupId,
            userId: groupTakeoverNotices.userId,
        })
        .from(groupTakeoverNotices)
        .where(and(eq(groupTakeoverNotices.channel, channel), free, sendable()))
        .orderBy(
            sql`${groupTakeoverNotices.retryAfter} nulls first`,
            asc(groupTakeoverNotices.createdAt),
            asc(groupTakeoverNotices.id),
        )
        .limit(limit);

const settled = (id: string, on: Tx | typeof db = db) =>
    on.delete(groupTakeoverNotices).where(eq(groupTakeoverNotices.id, id));

const mark = async (
    id: string,
    set: Partial<typeof groupTakeoverNotices.$inferInsert>,
    only?: SQL,
) =>
    (
        await db
            .update(groupTakeoverNotices)
            .set(set)
            .where(and(eq(groupTakeoverNotices.id, id), only))
            .returning({ id: groupTakeoverNotices.id })
    ).length > 0;
const ofLastReminder = sql`${groupTakeoverNotices.kind} = 'soon' and exists (select 1 from ${groupTakeovers} where ${groupTakeovers.groupId} = ${groupTakeoverNotices.groupId} and ${groupTakeovers.beganAt} = ${groupTakeoverNotices.beganAt} and ${written})`;

/* Drops what nobody could be told in 30 days; says how many. */
export async function dropOldTakeoverNotices() {
    const gone = await db
        .delete(groupTakeoverNotices)
        .where(sql`${groupTakeoverNotices.createdAt} < now() - make_interval(days => ${OWED_DAYS})`)
        .returning({ id: groupTakeoverNotices.id });
    return gone.length;
}

export type TakeoverNotice = {
    kind: TakeoverNoticeKind;
    /* Told as somebody who manages the family, as the stand-in themself, or as anybody else in it. */
    as: 'manager' | 'stand-in' | 'member';
    groupId: string;
    /* As its organiser typed it. */
    groupName: string;
    email: string;
    standIn: { userId: string; name: string; email: string };
    /* From when they can take over, as it is now. */
    readyAt: Date | null;
};

const standInMember = alias(groupMemberships, 'stand_in_member');
const standInAccount = alias(users, 'stand_in_account');

/*
 * A notice as it is true now, for the person as they are now; null when there is nothing to tell them, and until
 * when it waits if it isn't so for the moment: a manager paused the stand-in (route 27), who then can't take over.
 */
async function currently(
    on: Tx | typeof db,
    id: string,
): Promise<TakeoverNotice | { until: Date } | null> {
    const n = groupTakeoverNotices;
    const same = sql`(${groupTakeovers.standInUserId} is not null and ${groupTakeovers.beganAt} = ${n.beganAt})`;
    const [row] = await on
        .select({
            kind: n.kind,
            userId: n.userId,
            groupId: groups.id,
            groupName: groups.name,
            rosterVersion: groups.rosterVersion,
            email: users.email,
            manages: sql<boolean>`'members' = any(${groupMemberships.roles})`,
            standIn: {
                userId: standInAccount.id,
                name: standInAccount.name,
                email: standInAccount.email,
            },
            standInManages: sql<boolean>`coalesce(${standInMember.state} = 'active' and 'members' = any(${standInMember.roles}), false)`,
            readyAt: takeoverReadyAt,
            heldUntil: groupHolds.expiresAt,
            // The asking it is about runs now, or another one does.
            runs: sql<boolean>`coalesce(${same}, false)`,
            another: sql<boolean>`coalesce(${groupTakeovers.standInUserId} is not null and not ${same}, false)`,
        })
        .from(n)
        .innerJoin(groups, and(eq(groups.id, n.groupId), isNull(groups.dissolvedAt)))
        .innerJoin(users, and(eq(users.id, n.userId), isNull(users.suspendedAt)))
        .innerJoin(
            groupMemberships,
            and(
                eq(groupMemberships.groupId, n.groupId),
                eq(groupMemberships.userId, n.userId),
                eq(groupMemberships.state, 'active'),
            ),
        )
        .innerJoin(standInAccount, eq(standInAccount.id, n.standInUserId))
        .leftJoin(
            standInMember,
            and(eq(standInMember.groupId, n.groupId), eq(standInMember.userId, n.standInUserId)),
        )
        .leftJoin(groupTakeovers, eq(groupTakeovers.groupId, n.groupId))
        .leftJoin(
            groupHolds,
            and(
                eq(groupHolds.groupId, n.groupId),
                eq(groupHolds.userId, n.standInUserId),
                sql`${groupHolds.expiresAt} > statement_timestamp()`,
            ),
        )
        .where(eq(n.id, id));
    if (!row) return null;
    const self = row.userId === row.standIn.userId;
    const holds = {
        named: async () =>
            (await namedStandIn(on, row.groupId, row.rosterVersion)) === row.standIn.userId,
        asked: async () => row.runs,
        soon: async () => row.runs && (row.manages || self),
        stopped: async () => !row.another,
        ready: async () => row.runs,
        done: async () => row.standInManages,
    }[row.kind];
    if (!(await holds())) return null;
    if (row.kind === 'ready' && row.heldUntil) return { until: row.heldUntil };
    return {
        kind: row.kind,
        as: self ? 'stand-in' : row.manages ? 'manager' : 'member',
        groupId: row.groupId,
        groupName: row.groupName,
        email: row.email,
        standIn: row.standIn,
        readyAt: row.readyAt,
    };
}

/* The event a notice is on a device. The server writes no words and no names: the device does. */
function eventOf({ kind, as, groupId, standIn, readyAt }: TakeoverNotice): {
    kind: NotificationKind;
    data: Record<string, string>;
} {
    const theirs = { groupId, standInUserId: standIn.userId };
    const when = { ...theirs, readyAt: readyAt?.toISOString() ?? '' };
    switch (kind) {
        case 'named':
            return { kind: 'stand-in-named', data: { groupId } };
        case 'asked':
            return {
                kind: as === 'member' ? 'takeover-asked-family' : 'takeover-asked',
                data: when,
            };
        case 'soon':
            return { kind: 'takeover-soon', data: when };
        case 'stopped':
            return { kind: 'takeover-stopped', data: theirs };
        case 'ready':
            return { kind: 'takeover-ready', data: { groupId } };
        case 'done':
            return {
                kind: as === 'member' ? 'takeover-done-family' : 'takeover-done',
                data: theirs,
            };
    }
}

export type TakeoverPush = RecordedEvent & { kind: NotificationKind };

/*
 * Records the events that are owed and has `ping` push them, one at a time. The event is stored with the note
 * that it is, so it is never stored twice; the row goes once the devices were pinged, so a worker that stops
 * in between has the next one ping them again. A ping no device took is not tried again: like any other
 * notice's, the event is in the account's list and comes with the next that wakes the device.
 */
export async function sendTakeoverPushes(
    ping: (event: TakeoverPush) => Promise<unknown>,
    limit = 200,
) {
    const outcome = { pushed: 0, dropped: 0, failed: 0, failure: undefined as unknown };
    for (const notice of await owed('push', limit))
        try {
            const event = await db.transaction((tx) => recordPush(tx, notice));
            if (event === 'not now') continue;
            if (event === null) {
                outcome.dropped++;
                continue;
            }
            await ping(event);
            await settled(notice.id);
            outcome.pushed++;
        } catch (error) {
            outcome.failed++;
            outcome.failure ??= error;
            // Behind every other one, with its event if that was stored.
            await db
                .update(groupTakeoverNotices)
                .set({ retryAfter: taken })
                .where(eq(groupTakeoverNotices.id, notice.id));
        }
    return outcome;
}

async function recordPush(
    tx: Tx,
    { id, groupId, userId }: { id: string; groupId: string; userId: string },
): Promise<TakeoverPush | 'not now' | null> {
    // The family, then the account, then the row, as link-notices.ts takes them: while the family's row is
    // held nobody leaves it, and an account that is being deleted takes its rows here with it.
    await tx.select({ id: groups.id }).from(groups).where(eq(groups.id, groupId)).for('key share');
    await tx.select({ id: users.id }).from(users).where(eq(users.id, userId)).for('no key update');
    const [row] = await tx
        .select({ eventId: groupTakeoverNotices.eventId, kind: groupTakeoverNotices.kind })
        .from(groupTakeoverNotices)
        .where(and(eq(groupTakeoverNotices.id, id), free))
        .for('update');
    if (!row) return 'not now';
    const notice = notificationsEnv.NOTIFICATIONS_ENABLED ? await currently(tx, id) : null;
    if (notice && 'until' in notice) {
        // Not due till then, so that however many wait they hold up no other.
        await tx
            .update(groupTakeoverNotices)
            .set({ retryAfter: notice.until })
            .where(eq(groupTakeoverNotices.id, id));
        return 'not now';
    }
    if (!notice) {
        await settled(id, tx);
        return null;
    }
    // Recorded by a worker that stopped before its pings had gone. It is what it was then, whatever they are in the
    // family now, and they may have turned that off since.
    const [recorded] = row.eventId
        ? await tx
              .select({ id: notificationEvents.id, kind: notificationEvents.kind })
              .from(notificationEvents)
              .where(eq(notificationEvents.id, row.eventId))
        : [];
    const now = eventOf(notice);
    const kind = recorded?.kind ?? now.kind;
    const event = recorded
        ? (await wantsKind(userId, kind, tx)) && {
              id: recorded.id,
              class: NOTIFICATION_KINDS[kind],
              ...(await securityTargets(userId, tx)),
          }
        : await recordEvent({ userId, ...now }, tx);
    if (!event) {
        // They turned it off.
        await settled(id, tx);
        return null;
    }
    await tx
        .update(groupTakeoverNotices)
        .set({ eventId: event.id, retryAfter: taken })
        .where(eq(groupTakeoverNotices.id, id));
    return { ...event, kind };
}

/*
 * Sends the mails that are owed through `send`, one at a time. Each is taken first, by an update only one
 * worker can win, for RETRY_AFTER_MINUTES, then read, then sent, then deleted. So one that fails, or whose
 * worker stops, comes up again after that time, behind those never tried, and one address that always fails holds
 * up nobody else.
 */
export async function sendTakeoverMails(
    send: (notice: TakeoverNotice) => Promise<void>,
    limit = 100,
) {
    const outcome = { mailed: 0, dropped: 0, failed: 0, failure: undefined as unknown };
    for (const { id } of await owed('mail', limit)) {
        const [mine] = await db
            .update(groupTakeoverNotices)
            .set({ retryAfter: taken })
            .where(and(eq(groupTakeoverNotices.id, id), free))
            .returning({ id: groupTakeoverNotices.id });
        if (!mine) continue;
        const notice = await currently(db, id);
        if (notice && 'until' in notice) {
            await mark(id, { retryAfter: notice.until });
            continue;
        }
        // Nor is a mail for somebody who neither manages the family nor asked.
        if (!notice || notice.as === 'member') {
            await settled(id);
            outcome.dropped++;
            continue;
        }
        try {
            await send(notice);
        } catch (error) {
            outcome.failed++;
            outcome.failure ??= error;
            await mark(id, { outcome: 'failed' });
            if (outcome.failed >= FAILURES_PER_RUN) break;
            continue;
        }
        // One of a last reminder stays until that is out; any other is done with.
        if (!(await mark(id, { outcome: 'sent' }, ofLastReminder))) await settled(id);
        outcome.mailed++;
    }
    return outcome;
}

/*
 * The families in which somebody is taking over and mail isn't getting through: one is owed for more than a
 * day, or the last reminder isn't out in time, without which nobody takes over. For the operator, who has to act.
 */
export async function takeoversWithoutMail() {
    if (!identityV3.identity) return 0;
    const late = sql`exists (select 1 from ${groupTakeoverNotices} where ${groupTakeoverNotices.groupId} = ${groupTakeovers.groupId} and ${groupTakeoverNotices.channel} = 'mail' and ${groupTakeoverNotices.outcome} is distinct from 'sent' and ${groupTakeoverNotices.createdAt} < now() - interval '1 day')`;
    const [row] = await db
        .select({ families: sql<number>`count(*)::int` })
        .from(groupTakeovers)
        .innerJoin(groups, and(eq(groups.id, groupTakeovers.groupId), isNull(groups.dissolvedAt)))
        .where(
            sql`${groupTakeovers.standInUserId} is not null and (${late} or (${groupTakeovers.reminded} < ${LAST_OUT} and ${groupTakeovers.readyAt} < now()))`,
        );
    return row!.families;
}
