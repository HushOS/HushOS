import { SIGNED_CONTENT_SUITE } from '@hushos/crypto/content-v4';
import { and, asc, eq, sql } from 'drizzle-orm';
import { db } from './client';
import { nextAttempt, uploadColumns, type UploadRow } from './drive';
import { driveObjects, driveUploads, fileVersions } from './schema';

/*
 * What the worker finishes with nobody there (finishUploads in packages/drive), as it alone may ask the store first:
 * uploads whose end a device began and never saw, and those whose writer signed all of the bytes and never came back.
 */

/*
 * An upload past its time that is signed, and so may be whole at the store. Its time ends nothing by itself: it is
 * finished, or let go of once the store says that something is missing. Not a move, whose original goes with it, nor
 * one with an audience, which its uploader's device has to have asked about: those wait for the device, and end with
 * their time (expireUploads) as any other does.
 */
export const signedAndOver = sql`(${driveUploads.status} = 'open' and ${driveUploads.expiresAt} <= now()
    and ${driveUploads.moveNodeId} is null and ${driveUploads.audience} is null
    and exists (select 1 from ${driveObjects} where ${driveObjects.id} = ${driveUploads.objectId}
        and ${driveObjects.contentSuite} = ${SIGNED_CONTENT_SUITE})
    and exists (select 1 from ${fileVersions} where ${fileVersions.id} = ${driveUploads.versionId}
        and ${fileVersions.signature} is not null))`;

/*
 * A move in suite 4 whose parts the store took without a look at them (part_check, as the upload was begun). Only their
 * lengths are known, and finishing it deletes the original. So it is its device's until its time is over, and then let
 * go of as it is.
 */
const uncheckedMove = sql<boolean>`(${driveUploads.moveNodeId} is not null
    and coalesce(${driveUploads.partCheck}, 'off') = 'off'
    and exists (select 1 from ${driveObjects} where ${driveObjects.id} = ${driveUploads.objectId}
        and ${driveObjects.contentSuite} = ${SIGNED_CONTENT_SUITE}))`;

/* Of any suite, a move or not: its device had said that everything was sent. */
const leftFinishing = sql`(${driveUploads.status} = 'completing'
    and ${driveUploads.completingAt} <= now() - interval '1 hour'
    and (${driveUploads.expiresAt} <= now() or not ${uncheckedMove}))`;
const unfinished = sql`(${signedAndOver} or ${leftFinishing})`;

export type UnfinishedUpload = UploadRow & {
    /* How long it has been the worker's to finish. */
    waitedMs: number;
    uncheckedMove: boolean;
};

/* The next to finish, those begun first before the others: the store drops an upload eight days after it began. */
export async function listUnfinished(limit: number) {
    const rows = await db
        .select({
            ...uploadColumns,
            waitedMs: sql<number>`(1000 * extract(epoch from now() - case when ${driveUploads.status} = 'open'
                then ${driveUploads.expiresAt}
                when ${uncheckedMove}
                then greatest(${driveUploads.expiresAt}, ${driveUploads.completingAt} + interval '1 hour')
                else ${driveUploads.completingAt} + interval '1 hour' end))::float8`,
            uncheckedMove,
        })
        .from(driveUploads)
        .leftJoin(driveObjects, eq(driveObjects.id, driveUploads.objectId))
        .where(unfinished)
        .orderBy(asc(driveUploads.createdAt), asc(driveUploads.id))
        .limit(limit);
    return rows as UnfinishedUpload[];
}

/*
 * Takes one of them, if it still is one: finished, cancelled, gone on with or taken by another worker since it was
 * listed, it isn't, and this is null. The time answered names the attempt (finishCompleting): what the store says from
 * here on counts for this one alone. By the lock of the upload's row, and held for no longer than this.
 *
 * It isn't listed again for an hour, so one that can't be finished now stands before no other.
 */
export async function takeUnfinished(uploadId: string) {
    const [taken] = await db
        .update(driveUploads)
        .set({
            status: 'completing',
            completingAt: nextAttempt,
        })
        .where(and(eq(driveUploads.id, uploadId), unfinished))
        .returning({ attempt: driveUploads.completingAt });
    return taken?.attempt ?? null;
}
