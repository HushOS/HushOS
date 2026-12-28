import { and, eq, gt, sql } from 'drizzle-orm';
import { db } from './client';
import { keyedHash } from './hash-key';
import { authRateLimits } from './schema';
import type { Executor } from './sessions';

/* Rate limits: a count per bucket and window (`auth_rate_limits`). */

/*
 * Counts one use of a bucket and says whether it is within the limit. Callers
 * name the bucket by a digest of its key (`auth:address:<ip>` and the like);
 * the row keeps that digest keyed again under the server hash key, so a dump of
 * the table cannot be matched to an address, an email or an account.
 *
 * `on` a transaction, the use counts only if that commits, and the bucket is held until then. So it
 * is taken after the account's row, for a bucket of that account's: two such transactions never
 * wait on each other's buckets, and the sweep passes a held one by (`cleanupExpired`).
 * `now` is when the use began, for a caller that keeps that moment: a window it opens begins then.
 */
export async function consumeRateLimit(
    bucket: Buffer,
    limit: number,
    windowMs: number,
    on: Executor = db,
    now = new Date(),
) {
    const keyHash = keyedHash(bucket);
    const expiresAt = new Date(now.getTime() + windowMs);
    const [row] = await on
        .insert(authRateLimits)
        .values({ keyHash, count: 1, expiresAt })
        .onConflictDoUpdate({
            target: authRateLimits.keyHash,
            set: {
                count: sql`case when ${authRateLimits.expiresAt} <= ${now} then 1 else least(${authRateLimits.count} + 1, ${limit + 1}) end`,
                expiresAt: sql`case when ${authRateLimits.expiresAt} <= ${now} then ${expiresAt} else ${authRateLimits.expiresAt} end`,
            },
        })
        .returning({ count: authRateLimits.count });
    return row !== undefined && row.count <= limit;
}

/*
 * Takes one use of a bucket if it has room, and otherwise leaves it exactly as it is: for a use
 * that may be given back (`releaseRateLimit`). `consumeRateLimit` counts a refused call too, so
 * giving back the one before it would leave the bucket full of nothing. One statement: uses
 * taken at the same moment never go past the limit between them. Returns when the window it was
 * taken in ends, to give it back in that one, or null when there was no room.
 */
export async function reserveRateLimit(bucket: Buffer, limit: number, windowMs: number) {
    const now = new Date();
    const expiresAt = new Date(now.getTime() + windowMs);
    const over = sql`${authRateLimits.expiresAt} <= ${now}`;
    const [taken] = await db
        .insert(authRateLimits)
        .values({ keyHash: keyedHash(bucket), count: 1, expiresAt })
        .onConflictDoUpdate({
            target: authRateLimits.keyHash,
            set: {
                count: sql`case when ${over} then 1 else ${authRateLimits.count} + 1 end`,
                expiresAt: sql`case when ${over} then ${expiresAt} else ${authRateLimits.expiresAt} end`,
            },
            setWhere: sql`${over} or ${authRateLimits.count} < ${limit}`,
        })
        .returning({ window: authRateLimits.expiresAt });
    return taken?.window ?? null;
}

/*
 * Whether a bucket still has room for one more use, without taking it: for a
 * budget charged only when the thing it bounds actually happens (a group's
 * stored rosters), so refused or replayed calls cost nothing.
 */
export async function rateLimitHasRoom(bucket: Buffer, limit: number) {
    const [row] = await db
        .select({ count: authRateLimits.count })
        .from(authRateLimits)
        .where(
            and(
                eq(authRateLimits.keyHash, keyedHash(bucket)),
                gt(authRateLimits.expiresAt, new Date()),
            ),
        );
    return !row || row.count < limit;
}

/* When a bucket's current window ends: what tells one window of it from the next. */
export async function rateLimitEndsAt(bucket: Buffer) {
    const [row] = await db
        .select({ expiresAt: authRateLimits.expiresAt })
        .from(authRateLimits)
        .where(eq(authRateLimits.keyHash, keyedHash(bucket)));
    return row?.expiresAt ?? null;
}

/*
 * Takes one use back off a bucket, for a count of things that should have finished and
 * did (a password proof started, then completed). The row goes at zero. It is locked first:
 * two uses given back at the same moment are both taken off. Only in the `window` it was
 * taken in (what `reserveRateLimit` returned): a later one counts other uses.
 */
export async function releaseRateLimit(bucket: Buffer, window: Date) {
    const bucketRow = eq(authRateLimits.keyHash, keyedHash(bucket));
    await db.transaction(async (tx) => {
        const [row] = await tx
            .select({ count: authRateLimits.count, expiresAt: authRateLimits.expiresAt })
            .from(authRateLimits)
            .where(bucketRow)
            .for('update');
        if (row?.expiresAt.getTime() !== window.getTime()) return;
        if (row.count <= 1) await tx.delete(authRateLimits).where(bucketRow);
        else
            await tx
                .update(authRateLimits)
                .set({ count: row.count - 1 })
                .where(bucketRow);
    });
}
