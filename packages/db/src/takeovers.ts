import { parseSuccessionOrTakeover } from '@hushos/crypto/groups';
import { standInOf } from '@hushos/crypto/policies';
import { and, eq, isNotNull, ne, sql, type SQL } from 'drizzle-orm';
import { db } from './client';
import type { Tx } from './drive';
import { namedStandIn, rosterOf } from './family-shares';
import { groupTakeovers, users } from './schema';
import {
    FINAL_NOTICE_HOURS,
    LAST_REMINDER,
    oweAsked,
    oweNamed,
    oweStopped,
} from './takeover-notices';

/*
 * The row of a family's stand-in taking over (docs/groups-design.md 3.7). Everything here that writes runs
 * in the caller's transaction under the family's lock (groups.ts, lockGroup), and so do the reads that
 * decide something: asking, stopping, a new list, a departure, a suspension and taking over wait for each
 * other there, and one of them comes first.
 */

/* From asking to taking over, and from one asking to the next: 30 days in hours, the same in every time zone. */
const TAKEOVER_HOURS = 30 * 24;
/* How long a row that only says that an old app ended the last one is kept. */
const OLD_APP_ENDED_DAYS = 365;

/*
 * From when the stand-in can take over: `ready_at`, once the last reminder is written. Until then never sooner
 * than it would leave the managers, if it were written now: a worker that didn't run for days still owes it.
 * Not now(), the transaction's start: the family's lock may have been waited for since.
 */
const readyFrom = sql`case when ${groupTakeovers.reminded} >= ${LAST_REMINDER} then ${groupTakeovers.readyAt} else greatest(${groupTakeovers.readyAt}, statement_timestamp() + make_interval(hours => ${FINAL_NOTICE_HOURS})) end`;
export const takeoverReadyAt = sql<Date>`${readyFrom}`.mapWith(groupTakeovers.readyAt);

/* The take-over that runs in a family, and whether it can be finished now. Null when none does. */
export async function runningTakeover(tx: Tx | typeof db, groupId: string) {
    const [row] = await tx
        .select({
            userId: groupTakeovers.standInUserId,
            readyAt: takeoverReadyAt,
            due: sql<boolean>`${readyFrom} <= statement_timestamp()`,
        })
        .from(groupTakeovers)
        .where(eq(groupTakeovers.groupId, groupId));
    return row?.userId ? { ...row, userId: row.userId } : null;
}

/* 30 days after an asking began. Not `ready_at`, which a late reminder moves on. */
const nextAsking = sql`${groupTakeovers.beganAt} + make_interval(hours => ${TAKEOVER_HOURS})`;

/* When the family's stand-in may ask again after one that ended: null for now. */
export async function takeoverWait(tx: Tx, groupId: string) {
    const [row] = await tx
        .select({ readyAt: sql<Date>`${nextAsking}`.mapWith(groupTakeovers.beganAt) })
        .from(groupTakeovers)
        .where(
            and(eq(groupTakeovers.groupId, groupId), sql`${nextAsking} > statement_timestamp()`),
        );
    return row?.readyAt ?? null;
}

/* The 30 days start now. That an old app ended the one before stays on the row (`old_app_ended`). */
export async function beginTakeover(tx: Tx, groupId: string, userId: string) {
    const [row] = await tx
        .insert(groupTakeovers)
        .values({
            groupId,
            standInUserId: userId,
            beganAt: sql`statement_timestamp()`,
            readyAt: sql`statement_timestamp() + make_interval(hours => ${TAKEOVER_HOURS})`,
        })
        .onConflictDoUpdate({
            target: groupTakeovers.groupId,
            set: {
                standInUserId: userId,
                beganAt: sql`excluded.began_at`,
                readyAt: sql`excluded.ready_at`,
                reminded: 0,
            },
        })
        .returning({ readyAt: groupTakeovers.readyAt });
    await oweAsked(tx, groupId, userId);
    return row!.readyAt;
}

/* Why one ends: a manager's doing, that manager's name; nobody's of them, null; or it was finished. */
type EndedBy = { by: string | null } | 'finished';

/*
 * The family's running take-over ends; says whether there was one to end, and owes whom it concerns the word.
 * An old app ends one, and then not the next. Every other end clears that.
 */
export async function endTakeover(
    tx: Tx,
    groupId: string,
    ended: EndedBy,
    { oldApp = false, only }: { oldApp?: boolean; only?: SQL } = {},
) {
    const running = and(
        eq(groupTakeovers.groupId, groupId),
        isNotNull(groupTakeovers.standInUserId),
        oldApp ? eq(groupTakeovers.oldAppEnded, false) : undefined,
        only,
    );
    // Whose it was, which the update takes away: nobody else writes the row under the family's lock.
    const [row] = await tx
        .select({ standInUserId: groupTakeovers.standInUserId })
        .from(groupTakeovers)
        .where(running);
    if (!row) return false;
    await tx
        .update(groupTakeovers)
        .set({ standInUserId: null, oldAppEnded: oldApp })
        .where(eq(groupTakeovers.groupId, groupId));
    if (ended !== 'finished') await oweStopped(tx, groupId, row.standInUserId!, ended.by);
    return true;
}

/* Somebody leaves the family, or their account is suspended or deleted: what they asked for ends. */
export async function endTakeoverOf(tx: Tx, groupId: string, userId: string) {
    return endTakeover(
        tx,
        groupId,
        { by: null },
        { only: eq(groupTakeovers.standInUserId, userId) },
    );
}

/*
 * A list by `signer` was stored after the one at `before`: a take-over by somebody it doesn't name as the
 * stand-in ends, and somebody it names anew is owed the word.
 */
export async function followStandIn(
    tx: Tx,
    groupId: string,
    statement: Buffer,
    before: number,
    { signer, finished }: { signer: string; finished: boolean },
) {
    const roster = rosterOf(statement);
    const named = roster && standInOf(roster);
    await endTakeover(tx, groupId, finished ? 'finished' : { by: signer }, {
        only: named ? ne(groupTakeovers.standInUserId, named) : undefined,
    });
    if (named && (await namedStandIn(tx, groupId, before)) !== named)
        await oweNamed(tx, groupId, named);
}

/* Whether a statement that brings a new family key is a take-over's, stored only together with its list. */
export function isTakeover(statement: Buffer) {
    try {
        return parseSuccessionOrTakeover(new Uint8Array(statement)).takeover;
    } catch {
        return false;
    }
}

/*
 * Asked under the family's lock. With `wait`, a suspension under way is waited for, and one that comes after
 * waits until this transaction is over: for an asking, which it could not see otherwise (setUserSuspended).
 */
export async function isSuspended(tx: Tx, userId: string, { wait = false } = {}) {
    const account = tx
        .select({ suspendedAt: users.suspendedAt })
        .from(users)
        .where(eq(users.id, userId));
    const [row] = await (wait ? account.for('share') : account);
    return !row || row.suspendedAt !== null;
}

/* The families in which somebody takes over now, in the order their locks are taken in. */
export async function takesOverIn(tx: Tx, userId: string) {
    const rows = await tx
        .select({ groupId: groupTakeovers.groupId })
        .from(groupTakeovers)
        .where(eq(groupTakeovers.standInUserId, userId))
        .orderBy(groupTakeovers.groupId);
    return rows.map((row) => row.groupId);
}

/* Drops at most `batch` rows that say nothing any more. */
export async function dropEndedTakeovers(batch: number) {
    const over = sql`${groupTakeovers.standInUserId} is null and ${nextAsking} < now() and (not ${groupTakeovers.oldAppEnded} or ${groupTakeovers.beganAt} < now() - make_interval(days => ${OLD_APP_ENDED_DAYS}))`;
    // Asked again of each row as it goes: one whose family asked meanwhile stays.
    return db.execute(
        sql`delete from ${groupTakeovers} where ${over} and ${groupTakeovers.groupId} in (select ${groupTakeovers.groupId} from ${groupTakeovers} where ${over} limit ${batch})`,
    );
}
