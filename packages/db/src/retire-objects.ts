import { eq, sql, type SQLWrapper } from 'drizzle-orm';
import type { Tx } from './drive';
import { driveObjectDeletions, driveObjects, workspaces } from './schema';

/*
 * What an outbox row says of a copy at the replica when its object is retired: none can be there of
 * an upload that never became a file, one may be once a copy was begun, and of the rest it isn't
 * known (null), as a worker of a version before the mark may have made one.
 */
export const copyWhenRetired = (status: SQLWrapper, copyBegun: SQLWrapper) =>
    sql`case when ${status} = 'pending' then false when ${copyBegun} then true end`;

/*
 * An id can be used again after its first object was deleted, though no app does. The outbox row is
 * then the new object's: left as it was, it would say that everything is done.
 */
export const retiredAgain = sql.raw(`(object_id) do update set
    workspace_id = excluded.workspace_id, object_key = excluded.object_key,
    published = excluded.published, replicated = excluded.replicated,
    copy_begun = excluded.copy_begun, ciphertext_size = excluded.ciphertext_size,
    primary_deleted_at = null, delete_replica_after = null, done_at = null, created_at = now()`);

/*
 * Every object of a drive that is about to be deleted, queued for deletion at the stores in the same
 * transaction: once the drive's rows are gone, nothing else knows of them. The rows are locked, so a
 * copy that begins or ends meanwhile is on one side of this or the other (beginCopy).
 */
export async function retireWorkspaceObjects(tx: Tx, workspaceId: string) {
    // The drive first, as every write that takes both.
    await tx
        .select({ id: workspaces.id })
        .from(workspaces)
        .where(eq(workspaces.id, workspaceId))
        .for('update');
    await tx.execute(sql`
        insert into ${driveObjectDeletions}
            (object_id, workspace_id, object_key, published, replicated, copy_begun, ciphertext_size)
        select o.id, o.workspace_id, o.object_key, o.status = 'ready', o.replicated_at is not null,
            ${copyWhenRetired(sql`o.status`, sql`o.copy_begun`)}, o.ciphertext_size
        from ${driveObjects} o
        where o.workspace_id = ${workspaceId}
        for update of o
        on conflict ${retiredAgain}
    `);
}
