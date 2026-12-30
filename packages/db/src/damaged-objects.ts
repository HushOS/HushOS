import { and, eq, sql } from 'drizzle-orm';
import { db } from './client';
import { stopWaitingForCopy } from './drive';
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
 * The primary copy isn't what its writer signed. No job copies it or writes over it from here on, and its deletion waits
 * for no copy (liveCopyOwed, publishedWhenRetired): it is left to an operator. Deleted in the meantime, there is no row
 * to mark, and its deletion waits no more.
 */
export async function markDamaged(objectId: string) {
    const live = await db
        .update(driveObjects)
        .set({ damagedAt: sql`coalesce(${driveObjects.damagedAt}, now())` })
        .where(eq(driveObjects.id, objectId))
        .returning({ id: driveObjects.id });
    if (!live.length) await stopWaitingForCopy(objectId);
}
