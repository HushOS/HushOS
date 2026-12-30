import { and, eq, inArray, isNotNull, or, sql } from 'drizzle-orm';
import { db } from './client';
import { stopWaitingForCopy } from './drive';
import { heldObjectCondition } from './reports';
import { driveObjectDeletions, driveObjectHashes, driveObjects } from './schema';

/*
 * What the bytes of a stored file in content suite 4 are held to: the root its writer signed, and the list that is over
 * it. Null for one of an older suite. Of a file that was deleted and is still at the primary (markPrimaryDeleted) there
 * is no root any more.
 */
export async function signedObject(objectId: string) {
    const [live] = await db
        .select({
            size: driveObjects.ciphertextSize,
            contentNonce: driveObjects.contentNonce,
            root: driveObjects.contentRoot,
            hashes: driveObjectHashes.hashes,
        })
        .from(driveObjects)
        .leftJoin(driveObjectHashes, eq(driveObjectHashes.objectId, driveObjects.id))
        .where(eq(driveObjects.id, objectId));
    if (live) return live.root && live;
    const [retired] = await db
        .select({ size: driveObjectDeletions.ciphertextSize, hashes: driveObjectHashes.hashes })
        .from(driveObjectDeletions)
        .leftJoin(driveObjectHashes, eq(driveObjectHashes.objectId, driveObjectDeletions.objectId))
        .where(
            and(
                eq(driveObjectDeletions.objectId, objectId),
                eq(driveObjectDeletions.contentSuite, 4),
            ),
        );
    return retired ? { ...retired, contentNonce: null, root: null } : null;
}

/*
 * The primary copy isn't what its writer signed. No job copies it from here on, and its deletion waits for no copy
 * (liveCopyOwed, publishedWhenRetired). Only a repair writes over it (listToRepair). Deleted in the meantime, there is
 * no row to mark, and its deletion waits no more.
 */
export async function markDamaged(objectId: string) {
    const live = await db
        .update(driveObjects)
        .set({ damagedAt: sql`coalesce(${driveObjects.damagedAt}, now())` })
        .where(eq(driveObjects.id, objectId))
        .returning({ id: driveObjects.id });
    if (!live.length) await stopWaitingForCopy(objectId);
}

/* What was known of both copies as an object was listed: a repair counts only while that still stands. */
const known = sql<string>`jsonb_build_array(${driveObjects.damagedAt}, ${driveObjects.replicatedAt}, ${driveObjects.copyFits})::text`;
type Listed = { objectId: string; known: string };
const asListed = (row: Listed) =>
    and(eq(driveObjects.id, row.objectId), isNotNull(driveObjects.damagedAt), eq(known, row.known));

/*
 * Marked objects whose copy at the replica may be a good one, written down or not, but for those a report holds as they
 * are. In any order: a few that fail every time must not stand before the others.
 */
export async function listToRepair(limit: number) {
    return db
        .select({
            objectId: driveObjects.id,
            objectKey: driveObjects.objectKey,
            ciphertextSize: driveObjects.ciphertextSize,
            known,
        })
        .from(driveObjects)
        .where(
            and(
                isNotNull(driveObjects.damagedAt),
                inArray(driveObjects.status, ['ready', 'missing']),
                sql`${driveObjects.copyFits} is distinct from false`,
                or(isNotNull(driveObjects.replicatedAt), driveObjects.copyBegun),
                heldObjectCondition(driveObjects.objectKey),
            ),
        )
        .orderBy(sql`random()`)
        .limit(limit);
}

/* Asked right before the primary copy is replaced: a file still has it, nothing about it changed, and no report holds it. */
export async function mayBeReplaced(row: Listed) {
    const rows = await db
        .select({ id: driveObjects.id })
        .from(driveObjects)
        .where(and(asListed(row), heldObjectCondition(driveObjects.objectKey)));
    return rows.length > 0;
}

/* The primary has the signed bytes again, from the replica, which has them too. False where the row changed meanwhile. */
export async function markRepaired(row: Listed) {
    const rows = await db
        .update(driveObjects)
        .set({
            status: 'ready',
            damagedAt: null,
            replicatedAt: sql`coalesce(${driveObjects.replicatedAt}, now())`,
            copyFits: true,
            storageClass: 'standard',
            auditedAt: sql`now()`,
        })
        .where(asListed(row))
        .returning({ id: driveObjects.id });
    return rows.length > 0;
}

/* The replica has none, or (`copyFits` false) one that isn't what was signed, and isn't tried again. */
export async function markNoGoodCopy(row: Listed, copyFits: false | null) {
    await db.update(driveObjects).set({ replicatedAt: null, copyFits }).where(asListed(row));
}
