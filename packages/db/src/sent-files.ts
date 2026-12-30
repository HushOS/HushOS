import { and, asc, eq, inArray, isNotNull, isNull, lte, ne, or, sql, type SQL } from 'drizzle-orm';
import { addLinkOpen } from './add-links';
import { dropSentFiles } from './add-links-end';
import type { AddTicket } from './add-ticket';
import { db } from './client';
import { adjustStorage, freeBytes, lockForRevocation, transact, type Tx } from './drive';
import { noteFull, noteReceived } from './link-notices';
import { insertObject } from './object-ids';
import { GIB, settlingPool } from './pool';
import { driveAddLinks, driveObjects, driveSentFiles, fileVersions } from './schema';

/*
 * Files sent through a link that lets people add files (docs/editable-links-design.md 3, 5 and 7),
 * from the first byte until they wait to be taken in: an upload that belongs to a visit and makes no
 * item. The bytes are reserved and counted in the drive the folder is in.
 *
 * The whole of a visitor's standing is asked in the transaction that acts, and again when an upload
 * ends: a link that stopped, changed its password or lost its folder in between takes nothing.
 */

/* The most files of one link that are here at once, on their way, waiting or taken in. */
export const MAX_SENT_FILES = 1000;
export const MAX_OPEN_SENDS_PER_LINK = 20;
export const MAX_OPEN_SENDS_PER_VISIT = 5;

/*
 * What a link leaves free for the drive's own people, whatever its limit: a tenth of the storage it
 * draws from, 10 GB at most. So nobody who sends can stop an upload or a backup of the owner's.
 */
export const reserveOf = (allowance: bigint) =>
    allowance / 10n < 10n * GIB ? allowance / 10n : 10n * GIB;

/* What a request shows: the token it names and the ticket it was given for that link. */
export type Visit = Pick<AddTicket, 'linkId' | 'generation' | 'visitId'> & { tokenHash: Buffer };

/*
 * The link a visit is on, if it still takes files, asked by the token and compared with the ticket:
 * a ticket for one link says nothing with the token of another. `changed`: under a new password.
 * `held`: it is there, and takes nothing for now (addLinkOpen).
 */
async function visited(tx: Tx, visit: Visit) {
    const found = await addLinkOpen(tx, eq(driveAddLinks.tokenHash, visit.tokenHash));
    if (found.status !== 'ok') return found;
    const { link } = found;
    if (link.id !== visit.linkId) return { status: 'gone' as const };
    if (link.generation !== visit.generation) return { status: 'changed' as const };
    return { status: 'ok' as const, link };
}
/*
 * The same for a request that writes: under the drive's lock, then the link's, the order in which
 * every act that ends one takes them. So two uploads never both take the last of the space.
 */
export async function visitedLocked(tx: Tx, visit: Visit) {
    const [on] = await tx
        .select({ workspaceId: driveAddLinks.workspaceId })
        .from(driveAddLinks)
        .where(eq(driveAddLinks.id, visit.linkId));
    if (!on || !(await lockLink(tx, on.workspaceId, visit.linkId)))
        return { status: 'gone' as const };
    return visited(tx, visit);
}
async function lockLink(tx: Tx, workspaceId: string, linkId: string) {
    if (!(await lockForRevocation(tx, workspaceId))) return false;
    await tx
        .select({ id: driveAddLinks.id })
        .from(driveAddLinks)
        .where(eq(driveAddLinks.id, linkId))
        .for('update');
    return true;
}

const columns = {
    workspaceId: driveSentFiles.workspaceId,
    linkId: driveSentFiles.linkId,
    generation: driveSentFiles.generation,
    status: driveSentFiles.status,
    multipartId: driveSentFiles.multipartId,
    expiresAt: driveSentFiles.expiresAt,
    shutAt: driveSentFiles.shutAt,
    objectId: driveSentFiles.objectId,
    objectKey: driveObjects.objectKey,
    chunkCount: driveObjects.chunkCount,
    ciphertextSize: driveObjects.ciphertextSize,
    contentNonce: driveObjects.contentNonce,
};
export type SentFileRow = Awaited<ReturnType<typeof read>>[number];
function read(tx: Tx | typeof db, which: SQL) {
    return tx
        .select(columns)
        .from(driveSentFiles)
        .innerJoin(driveObjects, eq(driveObjects.id, driveSentFiles.objectId))
        .where(which)
        .$dynamic();
}
/* A visit's own: another visitor neither finds it nor learns that it is there. */
const ofVisit = (visit: Visit, id: string) =>
    and(
        eq(driveSentFiles.id, id),
        eq(driveSentFiles.linkId, visit.linkId),
        eq(driveSentFiles.visitId, visit.visitId),
    )!;

/*
 * What a link has brought that is still here: sent and whole or on its way, or taken in and stored,
 * as an earlier version and in the Trash too, each once also where it was restored since: that version has the
 * same bytes. What a person made of it is theirs (file_versions, `writer_link`). `whole` leaves out what is on
 * its way. One taken in whose row is kept yet is counted as the file it is, and one that never lands
 * (`shut_at`) not at all.
 */
async function held(tx: Tx, linkId: string, visitId: string | null) {
    const unfinished = sql`${driveSentFiles.status} <> 'waiting'`;
    const files = sql<number>`count(*)::int`;
    const bytes = sql<string>`coalesce(sum(${driveObjects.ciphertextSize}), 0)::text`;
    const [sent] = await tx
        .select({
            files,
            bytes,
            whole: sql<string>`coalesce(sum(${driveObjects.ciphertextSize}) filter (where not ${unfinished}), 0)::text`,
            open: sql<number>`(count(*) filter (where ${unfinished}))::int`,
            openInVisit: sql<number>`(count(*) filter (where ${unfinished} and ${driveSentFiles.visitId} = ${visitId}))::int`,
        })
        .from(driveSentFiles)
        .innerJoin(driveObjects, eq(driveObjects.id, driveSentFiles.objectId))
        .where(
            and(
                eq(driveSentFiles.linkId, linkId),
                ne(driveSentFiles.status, 'taken'),
                isNull(driveSentFiles.shutAt),
            ),
        );
    const [taken] = await tx
        .select({ files, bytes })
        .from(driveObjects)
        .where(
            inArray(
                driveObjects.id,
                tx
                    .select({ id: fileVersions.objectId })
                    .from(fileVersions)
                    .where(
                        and(eq(fileVersions.writerLink, linkId), ne(fileVersions.status, 'purged')),
                    ),
            ),
        );
    return {
        ...sent!,
        files: sent!.files + taken!.files,
        bytes: BigInt(sent!.bytes) + BigInt(taken!.bytes),
        whole: BigInt(sent!.whole) + BigInt(taken!.bytes),
    };
}

export type BeginSentFile = {
    visit: Visit;
    id: string;
    object: {
        id: string;
        objectKey: string;
        contentSuite: number;
        chunkSize: number;
        chunkCount: number;
        contentNonce: Buffer;
        ciphertextSize: bigint;
    };
    multipartId: string;
    expiresAt: Date;
};

/*
 * Begins one: its bytes reserved, its rows there. `full` is one answer for the link's own limit, its
 * number of files and the drive's room, since how full somebody's drive is isn't a sender's to know.
 * `begun`: the visit began it already, and is counted in all of that.
 */
export async function beginSentFile(input: BeginSentFile) {
    return settlingPool(() =>
        transact(async (tx) => {
            const { visit, object } = input;
            const found = await visitedLocked(tx, visit);
            if (found.status !== 'ok') return found;
            const { link } = found;
            const [own] = await read(tx, ofVisit(visit, input.id));
            if (own) return { status: 'begun' as const, row: own };
            const size = object.ciphertextSize;
            const has = await held(tx, link.id, visit.visitId);
            const full = async () => {
                await noteFull(tx, link.id);
                return { status: 'full' as const };
            };
            if (has.open >= MAX_OPEN_SENDS_PER_LINK || has.openInVisit >= MAX_OPEN_SENDS_PER_VISIT)
                return { status: 'busy' as const };
            if (has.files >= MAX_SENT_FILES) return full();
            if (link.spaceLimit !== null && has.bytes + size > link.spaceLimit) return full();
            const storage = await freeBytes(tx, link.workspaceId);
            if (!storage || storage.free - size < reserveOf(storage.allowance)) return full();
            const made = await insertObject(tx, {
                ...object,
                workspaceId: link.workspaceId,
                status: 'pending',
            });
            // Before the bytes are reserved: nothing here is to be undone when an id is taken.
            if (!made) return { status: 'conflict' as const };
            const [row] = await tx
                .insert(driveSentFiles)
                .values({
                    id: input.id,
                    workspaceId: link.workspaceId,
                    linkId: link.id,
                    generation: link.generation,
                    visitId: visit.visitId,
                    objectId: object.id,
                    multipartId: input.multipartId,
                    expiresAt: input.expiresAt,
                })
                .onConflictDoNothing()
                .returning({ id: driveSentFiles.id });
            if (!row) {
                await tx.delete(driveObjects).where(eq(driveObjects.id, object.id));
                return { status: 'conflict' as const };
            }
            await adjustStorage(tx, link.workspaceId, 0n, size);
            return { status: 'ok' as const };
        }),
    );
}

/* The link a visit is on, before anything is opened at the store for it. */
export const visitedLink = (visit: Visit) => db.transaction((tx) => visited(tx, visit));

/* A visit's upload as it stands, for more of its addresses at the store. */
export async function getSentFile(visit: Visit, id: string) {
    return db.transaction(async (tx) => {
        const found = await visited(tx, visit);
        if (found.status !== 'ok') return found;
        const [row] = await read(tx, ofVisit(visit, id));
        return row ? { status: 'ok' as const, row } : { status: 'not-found' as const };
    });
}

/* What the sender's device sealed for whoever holds the drive (@hushos/crypto, add-files.ts). */
export type SentFileBox = { keyEnvelope: Buffer; body: Buffer };

/*
 * Step one of ending an upload: `completing`, while the store puts the parts together, and its box
 * stored in the same step. Asked again it answers as the first time, also for a file that waits already:
 * that answer may have been lost. `another`: with another box than the one that is here, which stays, or
 * for another object than the upload's, which its box would never open.
 */
export async function startReceiving(visit: Visit, id: string, objectId: string, box: SentFileBox) {
    return db.transaction(async (tx) => {
        const found = await visitedLocked(tx, visit);
        if (found.status !== 'ok') return found;
        const [row] = await read(tx, ofVisit(visit, id)).for('update', { of: driveSentFiles });
        if (!row || row.shutAt) return { status: 'not-found' as const };
        if (row.objectId !== objectId) return { status: 'another' as const };
        const at = eq(driveSentFiles.objectId, row.objectId);
        if (row.status === 'open') {
            if (row.expiresAt!.getTime() <= Date.now()) return { status: 'expired' as const };
            await tx
                .update(driveSentFiles)
                .set({ status: 'completing', completingAt: new Date(), ...box })
                .where(at);
            return { status: 'ok' as const, row };
        }
        const [same] = await tx
            .select({ id: driveSentFiles.id })
            .from(driveSentFiles)
            .where(
                and(
                    at,
                    eq(driveSentFiles.keyEnvelope, box.keyEnvelope),
                    eq(driveSentFiles.body, box.body),
                ),
            );
        return same ? { status: 'ok' as const, row } : { status: 'another' as const };
    });
}

/*
 * Whether what was sent as this object through the visit's link is a file of the drive by now. Its row
 * went as it was taken in, and the visit with it, so it is known by an id that whoever sent it made up.
 */
export async function wasTakenIn(visit: Visit, objectId: string) {
    const [version] = await db
        .select({ id: fileVersions.id })
        .from(fileVersions)
        .where(and(eq(fileVersions.writerLink, visit.linkId), eq(fileVersions.objectId, objectId)))
        .limit(1);
    return !!version;
}

/*
 * The last step, by the request or by the clean-up when that was cut off: whole at the store at the
 * size it was begun with, the file waits to be taken in. The link is asked all over again, by its id:
 * stopped, shut, under another password or with less space since, it takes nothing and the bytes go. `shut`:
 * so it was in between, and takes files again by now, but not this one.
 */
export async function finishReceiving(at: SentFileRow, storedSize: bigint | null) {
    return db.transaction(async (tx) => {
        if (!(await lockLink(tx, at.workspaceId, at.linkId))) return { status: 'gone' as const };
        const [row] = await read(tx, eq(driveSentFiles.objectId, at.objectId)).for('update', {
            of: driveSentFiles,
        });
        if (!row) return { status: 'gone' as const };
        if (row.status === 'waiting' || row.status === 'taken')
            return { status: 'received' as const };
        if (row.status !== 'completing') return { status: 'not-completing' as const };
        const refuse = async <S extends string>(status: S) => {
            await dropSentFiles(tx, eq(driveSentFiles.objectId, row.objectId));
            return { status };
        };
        if (storedSize !== row.ciphertextSize) return refuse('size-mismatch');
        const found = await addLinkOpen(tx, eq(driveAddLinks.id, row.linkId));
        if (found.status !== 'ok') return refuse(found.status);
        if (row.shutAt) return refuse('shut');
        const { link } = found;
        if (link.generation !== row.generation) return refuse('changed');
        if (link.spaceLimit !== null && (await held(tx, link.id, null)).bytes > link.spaceLimit) {
            await noteFull(tx, link.id);
            return refuse('full');
        }
        const now = new Date();
        /*
         * Its moment is the link's last use, and later than the use before, whatever a clock says: an
         * undo deletes what came by the moment its person was told of (undo-link.ts). The link keeps
         * it when the files are gone from here. To the millisecond, as that moment is sent. And later
         * than all that wait in the drive, whichever link brought them: whoever deletes a folder is told
         * of all of them by one moment (waiting.ts).
         */
        const [use] = await tx
            .update(driveAddLinks)
            .set({
                lastUsedAt: sql`greatest(date_trunc('milliseconds', clock_timestamp()),
                    ${driveAddLinks.lastUsedAt} + interval '1 millisecond',
                    (select max(f.received_at) from drive_sent_files f
                     where f.workspace_id = ${row.workspaceId}) + interval '1 millisecond')`,
            })
            .where(eq(driveAddLinks.id, link.id))
            .returning({ at: driveAddLinks.lastUsedAt });
        await tx
            .update(driveObjects)
            .set({ status: 'ready', readyAt: now })
            .where(eq(driveObjects.id, row.objectId));
        await adjustStorage(tx, row.workspaceId, row.ciphertextSize, -row.ciphertextSize);
        await tx
            .update(driveSentFiles)
            .set({
                status: 'waiting',
                receivedAt: use!.at,
                multipartId: null,
                expiresAt: null,
                completingAt: null,
            })
            .where(eq(driveSentFiles.objectId, row.objectId));
        await noteReceived(tx, link, (await held(tx, link.id, null)).whole);
        return { status: 'received' as const };
    });
}

/* Called off by the visit that began it, while its parts are still coming. */
export async function cancelSentFile(visit: Visit, id: string) {
    return db.transaction(async (tx) => {
        const found = await visitedLocked(tx, visit);
        if (found.status !== 'ok') return found;
        const [row] = await read(tx, ofVisit(visit, id));
        if (!row) return { status: 'not-found' as const };
        if (row.status !== 'open') return { status: 'too-late' as const };
        await dropSentFiles(tx, eq(driveSentFiles.objectId, row.objectId));
        return { status: 'ok' as const, row };
    });
}

/*
 * What the clean-up looks at: uploads past their time, those of a link that ended or was shut while they were
 * on their way (nothing of theirs can land), and any the store has been putting together for an
 * hour, whose request was cut off.
 */
export async function listUnfinishedSentFiles(limit = 200) {
    const now = new Date();
    return db
        .select(columns)
        .from(driveSentFiles)
        .innerJoin(driveObjects, eq(driveObjects.id, driveSentFiles.objectId))
        .innerJoin(driveAddLinks, eq(driveAddLinks.id, driveSentFiles.linkId))
        .where(
            or(
                and(
                    eq(driveSentFiles.status, 'open'),
                    or(
                        lte(driveSentFiles.expiresAt, now),
                        sql`${driveAddLinks.revokedAt} is not null`,
                        isNotNull(driveSentFiles.shutAt),
                    ),
                ),
                and(
                    eq(driveSentFiles.status, 'completing'),
                    lte(driveSentFiles.completingAt, new Date(now.getTime() - 3_600_000)),
                ),
            ),
        )
        .orderBy(asc(driveSentFiles.expiresAt))
        .limit(limit);
}

/* Lets go of one the clean-up found, unless it became whole meanwhile. */
export async function releaseSentFile(at: SentFileRow) {
    return db.transaction(async (tx) => {
        if (!(await lockLink(tx, at.workspaceId, at.linkId))) return false;
        const dropped = await dropSentFiles(
            tx,
            and(
                eq(driveSentFiles.objectId, at.objectId),
                inArray(driveSentFiles.status, ['open', 'completing']),
            )!,
        );
        return dropped > 0;
    });
}
