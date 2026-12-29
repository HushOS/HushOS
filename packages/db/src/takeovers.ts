import { parseSuccessionOrTakeover } from '@hushos/crypto/groups';
import { standInOf } from '@hushos/crypto/policies';
import { and, eq, isNotNull, ne, sql, type SQL } from 'drizzle-orm';
import { db } from './client';
import type { Tx } from './drive';
import { rosterOf } from './family-shares';
import { groupRosters, groupTakeovers, users } from './schema';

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

/* The take-over that runs in a family, and whether its 30 days are over. Null when none does. */
export async function runningTakeover(tx: Tx | typeof db, groupId: string) {
    const [row] = await tx
        .select({
            userId: groupTakeovers.standInUserId,
            readyAt: groupTakeovers.readyAt,
            // Not now(), the transaction's start: the family's lock may have been waited for since.
            due: sql<boolean>`${groupTakeovers.readyAt} <= statement_timestamp()`,
        })
        .from(groupTakeovers)
        .where(eq(groupTakeovers.groupId, groupId));
    return row?.userId ? { ...row, userId: row.userId } : null;
}

/* When the family's stand-in may ask again after one that ended: null for now. */
export async function takeoverWait(tx: Tx, groupId: string) {
    const [row] = await tx
        .select({ readyAt: groupTakeovers.readyAt })
        .from(groupTakeovers)
        .where(
            and(
                eq(groupTakeovers.groupId, groupId),
                sql`${groupTakeovers.readyAt} > statement_timestamp()`,
            ),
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
            },
        })
        .returning({ readyAt: groupTakeovers.readyAt });
    return row!.readyAt;
}

/*
 * The family's running take-over ends; says whether there was one to end. An old app ends one, and then not
 * the next. Every other end clears that.
 */
export async function endTakeover(
    tx: Tx,
    groupId: string,
    { oldApp = false, only }: { oldApp?: boolean; only?: SQL } = {},
) {
    const ended = await tx
        .update(groupTakeovers)
        .set({ standInUserId: null, oldAppEnded: oldApp })
        .where(
            and(
                eq(groupTakeovers.groupId, groupId),
                isNotNull(groupTakeovers.standInUserId),
                oldApp ? eq(groupTakeovers.oldAppEnded, false) : undefined,
                only,
            ),
        )
        .returning({ groupId: groupTakeovers.groupId });
    return ended.length > 0;
}

/* Somebody leaves the family, or their account is suspended or deleted: what they asked for ends. */
export async function endTakeoverOf(tx: Tx, groupId: string, userId: string) {
    return endTakeover(tx, groupId, { only: eq(groupTakeovers.standInUserId, userId) });
}

/* A list was stored: a take-over by somebody it doesn't name as the stand-in ends. */
export async function endUnnamedTakeover(tx: Tx, groupId: string, statement: Buffer) {
    if (!(await runningTakeover(tx, groupId))) return;
    const roster = rosterOf(statement);
    const named = roster && standInOf(roster);
    await endTakeover(tx, groupId, {
        only: named ? ne(groupTakeovers.standInUserId, named) : undefined,
    });
}

/* Who the family's list at `version` names as the stand-in. */
export async function namedStandIn(tx: Tx | typeof db, groupId: string, version: number) {
    const [row] = await tx
        .select({ statement: groupRosters.statement })
        .from(groupRosters)
        .where(and(eq(groupRosters.groupId, groupId), eq(groupRosters.version, version)));
    const roster = row && rosterOf(row.statement);
    return roster ? standInOf(roster) : null;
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
    const over = sql`${groupTakeovers.standInUserId} is null and ${groupTakeovers.readyAt} < now() and (not ${groupTakeovers.oldAppEnded} or ${groupTakeovers.beganAt} < now() - make_interval(days => ${OLD_APP_ENDED_DAYS}))`;
    // Asked again of each row as it goes: one whose family asked meanwhile stays.
    return db.execute(
        sql`delete from ${groupTakeovers} where ${over} and ${groupTakeovers.groupId} in (select ${groupTakeovers.groupId} from ${groupTakeovers} where ${over} limit ${batch})`,
    );
}
