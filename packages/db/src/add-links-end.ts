import { and, inArray, isNull, lte, sql, type SQL } from 'drizzle-orm';
import { db } from './client';
import type { Tx } from './drive';
import { driveAddLinks } from './schema';

/*
 * Ends every "add files" link `which` names that hasn't ended, in the caller's transaction, and
 * says how many. The table's trigger clears what the row held in the same statement
 * (schema/drive.ts), so this only has to say when.
 *
 * Every act that takes a link's folder or its maker away calls this beside the shares and links it
 * ends: a folder deleted for good or removed by an operator, a family folder or a family that ends,
 * a member who leaves, a sharing setting that no longer allows the maker. No key change is due for
 * any of them: such a link never opened the folder.
 */
export async function endAddLinks(tx: Tx | typeof db, which: SQL) {
    const ended = await tx
        .update(driveAddLinks)
        .set({ revokedAt: new Date() })
        .where(and(isNull(driveAddLinks.revokedAt), which))
        .returning({ id: driveAddLinks.id });
    return ended.length;
}

/*
 * Ends those on a folder and on everything inside it, for an operator's removal, which marks only
 * the folder. What is inside could come back without it: a folder that was in the Trash by itself
 * before can still be restored to the top.
 *
 * It walks up from the drive's live links, not down through the folder, which can hold any number of
 * items. Under the drive's lock, so none is made or moved meanwhile.
 */
export async function endAddLinksInside(tx: Tx, workspaceId: string, nodeId: string) {
    const { rows } = await tx.execute<{ held: string }>(sql`
        with recursive up as (
            select distinct node_id as held, node_id as id from drive_add_links
            where workspace_id = ${workspaceId} and revoked_at is null
            union
            select u.held, n.parent_id from up u join drive_nodes n on n.id = u.id
            where u.id <> ${nodeId} and n.parent_id is not null
        )
        select held from up where id = ${nodeId}
    `);
    if (rows.length === 0) return 0;
    return endAddLinks(
        tx,
        inArray(
            driveAddLinks.nodeId,
            rows.map(({ held }) => held),
        ),
    );
}

/*
 * Ends the links whose end date has passed, as of that date. Nobody waits for this: one past its
 * date is refused by its date from that moment (add-links.ts, `live`). It is here so that what the
 * link held goes too, a minute later at most while the worker runs.
 */
export async function endExpiredAddLinks() {
    const ended = await db
        .update(driveAddLinks)
        .set({ revokedAt: sql`${driveAddLinks.expiresAt}` })
        .where(and(isNull(driveAddLinks.revokedAt), lte(driveAddLinks.expiresAt, new Date())))
        .returning({ id: driveAddLinks.id });
    return ended.length;
}
