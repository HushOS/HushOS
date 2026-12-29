import { and, asc, eq, isNull, lte, sql } from 'drizzle-orm';
import { db } from './client';
import { lockWorkspace, type Tx } from './drive';
import {
    drivePlans,
    driveTime,
    EVERY_VERSION_DAYS,
    isEarlier,
    owesNotice,
    settingOf,
    timeOf,
    type DrivePlan,
} from './earlier-versions';
import { goRound } from './rounds';
import {
    driveVersionNotices,
    driveVersionSettings,
    groupMemberships,
    users,
    workspaces,
} from './schema';

/*
 * A plan that ended, and who is told before older versions go for it (docs/version-history-design.md 3): the owner
 * of a drive about their own files, and every manager of a family about its folders. What is owed is the setting's own
 * row: a plan gone, and nobody told (`told_at`). Until it is, everything stays as it was with the plan (letGoAt).
 *
 * A round over all drives that have or had a plan writes that down, also of one that ended by itself, says who is to be
 * told, and sees whether they have been. Then what is due is sent. A run may stop anywhere: the next one goes on from
 * the rows, and an email the provider may have had is sent again rather than taken for sent.
 */

const PAGE = 500;
/* No other run takes an email that one has begun with, for so long. */
const MINE_FOR = sql`interval '10 minutes'`;
/* After a failure: how long until the next try, by how many there were. */
const AGAIN = ['15 minutes', '1 hour', '4 hours', '1 day'] as const;
/* A run stops after so many: the provider is down, or takes nothing. */
const FAILURES_PER_RUN = 3;
/*
 * When an address counts as one that can't be told: a week after the first failure, with so many that count against
 * it. One does only if the provider has taken another of these emails since the one before. So however long the
 * provider is away, it says nothing of an address, and where few of these are sent nothing goes for a long time.
 */
const TRIED_FOR = sql`interval '7 days'`;
const REFUSALS = 3;

export type VersionNotice = {
    kind: 'own' | 'family';
    email: string;
    /* No version goes for this before then: 30 days from now, and `told_at` is later still. */
    deletedFrom: Date;
};

export async function tellOfEndedPlans(input: {
    /* Null where this worker can't send any. */
    send: ((notice: VersionNotice) => Promise<void>) | null;
    ms?: number;
}) {
    const outcome = { sent: 0, dropped: 0, failed: 0, unsent: 0, failure: undefined as unknown };
    const began = Date.now();
    const ms = input.ms ?? 4 * 60_000;
    // Half of the time each: many drives don't keep an email waiting that is due.
    await goRound('ended plans', () => Date.now() - began >= ms / 2, endedPlans);
    await cleanUp();
    if (input.send) await sendDue(input.send, () => Date.now() - began >= ms, outcome);
    outcome.unsent = await db.$count(driveVersionNotices, isNull(driveVersionNotices.sentAt));
    return outcome;
}

/* What nothing goes by any more. */
async function cleanUp() {
    // A family deleted for good by a server from before its purge did this.
    await db.execute(sql`
        delete from drive_version_settings s
        where s.group_id is not null and not exists (select 1 from groups g where g.id = s.group_id)`);
    // Somebody who deleted their account, an end that is over or settled. What was sent shows for a while that the
    // provider takes these.
    await db.execute(sql`
        delete from drive_version_notices n using drive_version_settings s
        where s.id = n.setting_id
          and (not exists (select 1 from users u where u.id = n.user_id)
               or ((n.sent_at is null or n.sent_at < now() - interval '90 days')
                   and (s.plan_gone_at is distinct from n.gone_at or s.told_at >= s.plan_gone_at)))`);
}

/* The next drives that have or had a plan. Nothing is written for one where nothing has changed. */
async function endedPlans(from: string, upTo: string) {
    const { rows } = await db.execute<{ id: string }>(sql`
        select w.id from workspaces w
        left join personal_workspaces p on p.workspace_id = w.id
        where w.id > ${from}::uuid and w.id <= ${upTo}::uuid and w.deleted_at is null
          and case when w.group_id is not null
              then exists (select 1 from group_storage g where g.group_id = w.group_id and g.expires_at is not null)
                or exists (select 1 from group_billing_subscriptions b where b.group_id = w.group_id)
              else exists (select 1 from storage_entitlements e where e.workspace_id = w.id and e.source <> 'referral')
                or exists (select 1 from workspace_storage u where u.workspace_id = w.id and u.family_until is not null)
                or exists (select 1 from group_memberships m
                           where m.user_id = p.user_id and m.group_kind = 'family' and m.state = 'active')
                or exists (select 1 from drive_version_settings s where s.workspace_id = w.id and s.plan_gone_at is not null)
              end
        order by w.id limit ${PAGE}`);
    const plans = await drivePlans(
        db,
        rows.map((row) => row.id),
    );
    return rows.map(({ id }) => ({
        id,
        turn: async () => {
            const plan = plans.get(id);
            if (plan && (timeOf(plan).goneAt !== plan.goneAt || owesNotice(plan))) await settle(id);
        },
    }));
}

/*
 * Writes down a plan that is gone, or back, for all the setting stands for, and who is to be told of it. Told is when
 * each of them has been, or can't be; or at once where no earlier version would go for it: none is there, or 30 days
 * is all that was chosen, in which every one that is there goes by that. It is asked with all of a family's folders
 * locked, so no save makes one in between, and one made later has 30 days of its own.
 */
async function settle(workspaceId: string) {
    await db.transaction(async (tx) => {
        const setting = await settingOf(tx, workspaceId);
        if (!setting) return;
        const { groupId } = setting.owner;
        // As a change to the family takes them, and its own row isn't waited for: that would come before them.
        const drives = groupId
            ? await tx
                  .select({ id: workspaces.id })
                  .from(workspaces)
                  .where(and(eq(workspaces.groupId, groupId), isNull(workspaces.deletedAt)))
                  .orderBy(workspaces.id)
                  .for('no key update')
            : [{ id: workspaceId }];
        if (!groupId) await lockWorkspace(tx, workspaceId);
        await driveTime(tx, workspaceId);
        const plan = (await drivePlans(tx, [workspaceId])).get(workspaceId);
        const [row] = await tx.select().from(driveVersionSettings).where(setting.its);
        if (!plan || !row?.planGoneAt || !owesNotice(plan)) return;
        const its = and(
            eq(driveVersionNotices.settingId, row.id),
            eq(driveVersionNotices.goneAt, row.planGoneAt),
        );
        const { rows } = await tx.execute<{ marked: boolean }>(sql`
            select exists (select 1 from file_versions v
                where v.workspace_id in (${sql.join(
                    drives.map(({ id }) => sql`${id}::uuid`),
                    sql`, `,
                )}) and v.retained and v.purged_at is null and ${isEarlier(sql`v`)}) as marked`);
        const told = () =>
            tx
                .update(driveVersionSettings)
                .set({ toldAt: sql`clock_timestamp()` })
                .where(
                    and(
                        eq(driveVersionSettings.id, row.id),
                        eq(driveVersionSettings.planGoneAt, row.planGoneAt!),
                    ),
                );
        if (!rows[0]!.marked || goesAnyway(plan)) {
            await told();
            return;
        }
        const people = await whoIsTold(tx, workspaceId, groupId);
        // Nobody manages the family: nobody is told, and nothing goes.
        if (!people.length) return;
        await tx
            .insert(driveVersionNotices)
            .values(
                people.map((userId) => ({
                    settingId: row.id,
                    userId,
                    goneAt: row.planGoneAt!,
                    nextAt: sql`clock_timestamp()`,
                })),
            )
            .onConflictDoNothing();
        const open = await tx.$count(
            driveVersionNotices,
            and(
                its,
                sql`${driveVersionNotices.userId} in (${sql.join(
                    people.map((id) => sql`${id}::uuid`),
                    sql`, `,
                )})`,
                sql`not (${done})`,
            ),
        );
        if (!open) await told();
    });
}
/* 30 days is all that counts here by what was chosen: no version goes because the plan ended. */
const goesAnyway = (plan: DrivePlan) => timeOf(plan).keep === '30 days';
/* Whether an email is out, or can't be. */
const done = sql`(${driveVersionNotices.sentAt} is not null
    or (${driveVersionNotices.refused} >= ${REFUSALS}
        and ${driveVersionNotices.failedAt} <= clock_timestamp() - ${TRIED_FOR}))`;

/* The owner of a drive, or whoever manages the family now. */
async function whoIsTold(
    tx: Tx | typeof db,
    workspaceId: string,
    groupId: string | null | undefined,
) {
    const { rows } = await tx.execute<{ user_id: string }>(
        groupId
            ? sql`select m.user_id from ${groupMemberships} m
                  where m.group_id = ${groupId} and m.state = 'active' and 'members' = any(m.roles)`
            : sql`select p.user_id from personal_workspaces p where p.workspace_id = ${workspaceId}`,
    );
    return rows.map((row) => row.user_id);
}

type Outcome = { sent: number; dropped: number; failed: number; failure: unknown };
/*
 * What is due, those never tried first, so that addresses that keep failing hold up nobody. Each is taken by one run
 * alone, then the plan and the person are looked at once more. One whose run is killed is due again after a while.
 */
async function sendDue(
    send: (notice: VersionNotice) => Promise<void>,
    over: () => boolean,
    outcome: Outcome,
) {
    const due = await db
        .select({ id: driveVersionNotices.id })
        .from(driveVersionNotices)
        .where(isDue)
        .orderBy(
            sql`${driveVersionNotices.failedAt} is not null`,
            asc(driveVersionNotices.nextAt),
            asc(driveVersionNotices.id),
        )
        .limit(PAGE);
    for (const { id } of due) {
        if (over() || outcome.failed >= FAILURES_PER_RUN) return;
        const its = eq(driveVersionNotices.id, id);
        const [mine] = await db
            .update(driveVersionNotices)
            .set({ nextAt: sql`clock_timestamp() + ${MINE_FOR}` })
            .where(and(its, isDue))
            .returning();
        if (!mine) continue;
        const now = await stillOwed(mine);
        // Not known just now whether there is a plan: later, then.
        if (now === 'unknown') continue;
        if (now === null) {
            await db.delete(driveVersionNotices).where(its);
            outcome.dropped++;
            continue;
        }
        try {
            await send(now.notice);
        } catch (error) {
            const wait = AGAIN[Math.min(mine.failures, AGAIN.length - 1)]!;
            await db
                .update(driveVersionNotices)
                .set({
                    failures: mine.failures + 1,
                    refused: sql`drive_version_notices.refused + exists (
                        select 1 from drive_version_notices taken
                        where taken.sent_at > drive_version_notices.last_failed_at)::int`,
                    failedAt: sql`coalesce(${driveVersionNotices.failedAt}, clock_timestamp())`,
                    lastFailedAt: sql`clock_timestamp()`,
                    nextAt: sql`clock_timestamp() + ${wait}::interval`,
                })
                .where(its);
            outcome.failed++;
            outcome.failure ??= error;
            continue;
        }
        await db
            .update(driveVersionNotices)
            .set({ sentAt: sql`clock_timestamp()` })
            .where(its);
        outcome.sent++;
        // The last one, perhaps: told is from here.
        await settle(now.workspaceId);
    }
}
const isDue = and(
    isNull(driveVersionNotices.sentAt),
    lte(driveVersionNotices.nextAt, sql`clock_timestamp()`),
);

/* The email as it is to go out now, or null where nobody owes it any more: a plan is back, or they manage no longer. */
async function stillOwed(row: typeof driveVersionNotices.$inferSelect) {
    const [of] = await db
        .select({
            workspaceId: sql<string>`coalesce(${driveVersionSettings.workspaceId}, (
                select w.id from workspaces w where w.group_id = ${driveVersionSettings.groupId}
                    and w.deleted_at is null order by w.id limit 1))`,
            groupId: driveVersionSettings.groupId,
            goneAt: driveVersionSettings.planGoneAt,
            email: users.email,
        })
        .from(driveVersionSettings)
        .innerJoin(users, eq(users.id, row.userId))
        .where(eq(driveVersionSettings.id, row.settingId));
    if (!of?.workspaceId || of.goneAt?.getTime() !== row.goneAt.getTime()) return null;
    const plan = (await drivePlans(db, [of.workspaceId])).get(of.workspaceId);
    if (!plan) return null;
    if (!plan.known) return 'unknown' as const;
    if (!owesNotice(plan) || timeOf(plan).goneAt !== plan.goneAt) return null;
    // Chosen a day ago by now, though not when the round passed here.
    if (goesAnyway(plan)) {
        await settle(of.workspaceId);
        return null;
    }
    const people = await whoIsTold(db, of.workspaceId, of.groupId);
    if (!people.includes(row.userId)) return null;
    const notice: VersionNotice = {
        kind: of.groupId ? 'family' : 'own',
        email: of.email,
        deletedFrom: new Date(plan.now + EVERY_VERSION_DAYS * 24 * 60 * 60 * 1000),
    };
    return { workspaceId: of.workspaceId, notice };
}
