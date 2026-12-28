import { eq } from 'drizzle-orm';
import type { Tx } from './drive';
import { driveObjectDeletions, driveObjects } from './schema';

/*
 * A new object's row, or false where its id is taken. An id is used once, for good: one whose object
 * was let go of is in the deletion outbox, and what is deleted at the stores by that id, today or when
 * the replica's undo window ends, would be the new file's bytes.
 *
 * The outbox is looked at after the insert: an insert that met the old row waited for whoever was
 * letting go of it, and only this later statement sees the outbox row they left. Refused, nothing of it
 * stays, so a caller may commit.
 */
export async function insertObject(
    tx: Tx,
    object: typeof driveObjects.$inferInsert & { id: string },
) {
    const [made] = await tx
        .insert(driveObjects)
        .values(object)
        .onConflictDoNothing()
        .returning({ id: driveObjects.id });
    if (!made) return false;
    const [used] = await tx
        .select({ id: driveObjectDeletions.objectId })
        .from(driveObjectDeletions)
        .where(eq(driveObjectDeletions.objectId, object.id));
    if (!used) return true;
    await tx.delete(driveObjects).where(eq(driveObjects.id, object.id));
    return false;
}
