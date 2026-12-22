import { and, isNull, lte, sql, type SQL } from 'drizzle-orm';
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
