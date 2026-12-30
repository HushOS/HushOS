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

/* Whether its deletion waits for a copy at the replica. Not one whose bytes aren't the file's any more. */
export const publishedWhenRetired = sql`status = 'ready' and damaged_at is null`;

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
    // The objects before the outbox here as well: a migration that locks both takes them in that order.
    await tx.execute(sql`
        with gone as (
            select o.id, o.workspace_id, o.object_key, o.status, o.damaged_at, o.replicated_at, o.copy_begun,
                o.ciphertext_size, o.content_suite
            from ${driveObjects} o
            where o.workspace_id = ${workspaceId}
            for update of o
        )
        insert into ${driveObjectDeletions}
            (object_id, workspace_id, object_key, published, replicated, copy_begun, ciphertext_size,
            content_suite)
        select id, workspace_id, object_key, ${publishedWhenRetired}, replicated_at is not null,
            ${copyWhenRetired(sql`status`, sql`copy_begun`)}, ciphertext_size, content_suite
        from gone
        on conflict do nothing
    `);
}
