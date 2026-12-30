import { and, eq, gt, inArray, isNull, lte, or, sql, type SQL } from 'drizzle-orm';
import { db } from './client';
import type { Tx } from './drive';
import { copyWhenRetired, publishedWhenRetired } from './retire-objects';
import {
    driveAddLinks,
    driveObjectDeletions,
    driveObjects,
    driveSentFiles,
    workspaceStorage,
} from './schema';

/*
 * Ends every "add files" link `which` names that hasn't ended, in the caller's transaction, and
 * says how many. The table's trigger clears what the row held in the same statement
 * (schema/drive.ts), so this only has to say when.
 *
 * Every act that takes a link's folder or its maker away calls this beside the shares and links it
 * ends: a folder deleted for good or removed by an operator, a family folder or a family that ends, a
 * sharing setting that no longer allows the maker, a removal that says so. No key change is due for
 * any of them: such a link never opened the folder.
 *
 * What was sent and still waits is taken in after that too, so it stays, and with it the maker's record,
 * which in My files is the one thing that opens it. Where there is no folder left, the caller lets the
 * files go besides (dropSentFiles).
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

/*
 * These links are shut until a manager has chosen, so what is on its way through them never lands, whatever
 * is chosen and whenever. In the transaction that shuts them, under the drive's lock, as every write of an
 * upload. The rows stay for the worker, which has their parts to close at the store (listUnfinishedSentFiles).
 */
export async function shutSentFiles(tx: Tx, linkIds: string[]) {
    if (!linkIds.length) return;
    await tx
        .update(driveSentFiles)
        .set({ shutAt: new Date() })
        .where(
            and(
                inArray(driveSentFiles.linkId, linkIds),
                inArray(driveSentFiles.status, ['open', 'completing']),
                isNull(driveSentFiles.shutAt),
            ),
        );
}

/* Whether a folder has a live one, or one that ended and is kept for files that wait. */
export async function holdsAddLinks(tx: Tx, nodeId: string) {
    const [row] = await tx
        .select({ id: driveAddLinks.id })
        .from(driveAddLinks)
        .where(
            and(
                eq(driveAddLinks.nodeId, nodeId),
                or(isNull(driveAddLinks.revokedAt), gt(driveAddLinks.waiting, 0)),
            ),
        )
        .limit(1);
    return !!row;
}

/*
 * Lets go of files sent through "add files" links, whole or still being uploaded: their bytes given
 * back to the drive, their objects queued for deletion at the store. `which` says which, by the
 * file's own columns or its link's. One statement however many there are. In the caller's
 * transaction, under the drive's lock, as every write that counts bytes.
 *
 * One that was taken in and not closed yet loses its row alone: its object and its bytes are the file's.
 *
 * Answers with how many it let go of. An upload still open at the store is closed there by whoever has its row;
 * one nobody closes the store drops by itself after three days.
 */
export async function dropSentFiles(tx: Tx, which: SQL) {
    const { rows } = await tx.execute<{ id: string }>(sql`
        with gone as (
            delete from ${driveSentFiles} using ${driveAddLinks}
            where ${driveSentFiles.linkId} = ${driveAddLinks.id} and ${which}
            returning ${driveSentFiles.objectId}, ${driveSentFiles.status} as sent
        ),
        objects as (
            delete from ${driveObjects} using gone where ${driveObjects.id} = gone.object_id and gone.sent <> 'taken'
            returning ${driveObjects.id}, ${driveObjects.workspaceId}, ${driveObjects.objectKey},
                ${driveObjects.ciphertextSize}, ${driveObjects.status}, ${driveObjects.damagedAt}, ${driveObjects.replicatedAt},
                ${driveObjects.copyBegun}, ${driveObjects.contentSuite}, gone.sent
        ),
        queued as (
            insert into ${driveObjectDeletions}
                (object_id, workspace_id, object_key, published, replicated, copy_begun, ciphertext_size, content_suite)
            select id, workspace_id, object_key, ${publishedWhenRetired}, replicated_at is not null,
                ${copyWhenRetired(sql`status`, sql`copy_begun`)}, ciphertext_size, content_suite
            from objects
            on conflict do nothing
        ),
        counted as (
            update ${workspaceStorage} set
                used_bytes = used_bytes - freed.used,
                reserved_bytes = reserved_bytes - freed.reserved,
                updated_at = now()
            from (
                select workspace_id,
                       coalesce(sum(ciphertext_size) filter (where sent = 'waiting'), 0) as used,
                       coalesce(sum(ciphertext_size) filter (where sent <> 'waiting'), 0) as reserved
                from objects group by workspace_id
            ) freed
            where ${workspaceStorage.workspaceId} = freed.workspace_id
        )
        select id from objects
    `);
    return rows.length;
}
