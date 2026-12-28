import { and, asc, eq, gt, isNull, sql } from 'drizzle-orm';
import { dropSentFiles } from './add-links-end';
import { db } from './client';
import {
    audienceAt,
    audienceDigest,
    envelopeLengthFor,
    lockWorkspace,
    nextChangeSeq,
    pathOf,
    placeForFile,
    publishNewFile,
    selectNodes,
    signedNewFile,
    transactionKeeping,
    walkAll,
    type NewFile,
    type Tx,
} from './drive';
import { driveAddLinks, driveObjects, driveSentFiles, fileVersions, workspaces } from './schema';

/*
 * What came through a link that lets people add files, on its way into the drive
 * (docs/editable-links-design.md 3). Only the link's maker is shown it and only they take it in or
 * delete it, whether the link is live or ended since: they alone can open it.
 */

/* The most files answered or taken in at a time. */
export const WAITING_PAGE = 50;

/*
 * Every whole file that waits for `userId`, in any drive, up to WAITING_PAGE after `after`, an
 * object's id. By object and not by date: one that can't be taken in stays, and must not be in the
 * way of those after it.
 */
export async function listWaitingFiles(userId: string, after: string | null = null) {
    const rows = await db
        .select({
            id: driveSentFiles.id,
            linkId: driveSentFiles.linkId,
            objectId: driveSentFiles.objectId,
            keyEnvelope: driveSentFiles.keyEnvelope,
            body: driveSentFiles.body,
            receivedAt: sql<Date>`${driveSentFiles.receivedAt}`.mapWith(driveSentFiles.receivedAt),
            objectKey: driveObjects.objectKey,
            contentSuite: driveObjects.contentSuite,
            chunkSize: driveObjects.chunkSize,
            chunkCount: driveObjects.chunkCount,
            contentNonce: driveObjects.contentNonce,
            ciphertextSize: driveObjects.ciphertextSize,
            workspaceId: driveAddLinks.workspaceId,
            nodeId: driveAddLinks.nodeId,
            generation: driveAddLinks.generation,
            // Kept for as long as anything waits (the table's trigger).
            makerRecord: sql<Buffer>`${driveAddLinks.makerRecord}`,
            endedAt: driveAddLinks.revokedAt,
        })
        .from(driveSentFiles)
        .innerJoin(driveAddLinks, eq(driveAddLinks.id, driveSentFiles.linkId))
        .innerJoin(driveObjects, eq(driveObjects.id, driveSentFiles.objectId))
        .innerJoin(workspaces, eq(workspaces.id, driveSentFiles.workspaceId))
        .where(
            and(
                eq(driveAddLinks.makerUserId, userId),
                gt(driveAddLinks.waiting, 0),
                eq(driveSentFiles.status, 'waiting'),
                isNull(workspaces.deletedAt),
                after === null ? undefined : gt(driveSentFiles.objectId, after),
            ),
        )
        .orderBy(asc(driveSentFiles.objectId))
        .limit(WAITING_PAGE + 1);
    if (!rows.length) return { rows: [], more: false };
    const page = rows.slice(0, WAITING_PAGE);
    // The way up to each folder, itself included, and what of that is in the Trash.
    const paths = await db.transaction((tx) =>
        walkAll(tx, [...new Set(page.map(({ nodeId }) => nodeId))]),
    );
    return {
        rows: page.map((row) => {
            const path = paths.get(row.nodeId);
            const own = path?.node.trashed_at ? [row.nodeId] : [];
            return {
                ...row,
                path: path ? pathOf(path) : [row.nodeId],
                trashed: [...(path?.trashedAncestors ?? []), ...own],
            };
        }),
        more: rows.length > WAITING_PAGE,
    };
}

export type SentFileAt = { workspaceId: string; linkId: string; id: string };

/* One that waits, if `userId` made its link. Under the workspace's lock, which all of its acts take. */
async function waitingFor(tx: Tx, userId: string, at: SentFileAt) {
    const [row] = await tx
        .select({
            objectId: driveSentFiles.objectId,
            contentSuite: driveObjects.contentSuite,
            objectStatus: driveObjects.status,
        })
        .from(driveSentFiles)
        .innerJoin(driveAddLinks, eq(driveAddLinks.id, driveSentFiles.linkId))
        .innerJoin(driveObjects, eq(driveObjects.id, driveSentFiles.objectId))
        .where(
            and(
                eq(driveSentFiles.id, at.id),
                eq(driveSentFiles.linkId, at.linkId),
                eq(driveSentFiles.workspaceId, at.workspaceId),
                eq(driveSentFiles.status, 'waiting'),
                eq(driveAddLinks.makerUserId, userId),
            ),
        )
        .for('update', { of: driveSentFiles });
    return row ?? null;
}

/*
 * Takes one in: a new file in a folder of the same drive, over the object that is there, under keys
 * and a name the maker's device sealed. It replaces nothing. No byte moves and none is charged: they
 * have counted since the file was sent.
 *
 * Once. The row goes with the publish, so of two devices the second finds nothing (`gone`). Asked
 * again by the first, whose answer was lost, it says what it said (`taken`), known by the version's
 * id. A folder that can't take it is an answer, and the file goes on waiting.
 *
 * `audience`: who may open the folder, as the device saw it, since nobody is asked at that moment
 * (UploadBegin's).
 */
export async function takeInSentFile(
    input: NewFile & { linkId: string; sentId: string; audience: Buffer },
) {
    const { workspaceId, userId, linkId } = input;
    return transactionKeeping(['ok'], async (tx) => {
        const changeSeq = await nextChangeSeq(tx, workspaceId, userId);
        const file = await waitingFor(tx, userId, { workspaceId, linkId, id: input.sentId });
        if (!file) return takenBefore(tx, input);
        if (file.objectStatus !== 'ready') return { status: 'unavailable' as const };
        const place = await placeForFile(tx, input);
        if (place.status !== 'ok') return place;
        const audience = await audienceAt(tx, workspaceId, pathOf(place.parent));
        if (!input.audience.equals(audienceDigest(audience)))
            return { status: 'audience-changed' as const, audience };
        if (input.version.contentKeyEnvelope.length !== envelopeLengthFor(file.contentSuite))
            return { status: 'invalid' as const };
        // Never as the maker's own writing: a stranger wrote it, and everyone in the folder reads who did.
        const signed = await signedNewFile(tx, input, file.objectId, file.contentSuite);
        if (signed?.name.form !== 'saved' || signed.version.form !== 'saved')
            return { status: 'bad-signature' as const };
        const node = await publishNewFile(tx, input, signed, {
            objectId: file.objectId,
            parent: place.parent,
            changeSeq,
            writerLink: linkId,
        });
        if (!node) return { status: 'conflict' as const };
        await tx.delete(driveSentFiles).where(eq(driveSentFiles.objectId, file.objectId));
        return { status: 'ok' as const, node };
    });
}

/* What became of one that no longer waits: the file this very request made of it, or nothing to say. */
async function takenBefore(tx: Tx, input: NewFile & { linkId: string }) {
    const [version] = await tx
        .select({ nodeId: fileVersions.nodeId })
        .from(fileVersions)
        .where(
            and(
                eq(fileVersions.id, input.version.id),
                eq(fileVersions.nodeId, input.node.id),
                eq(fileVersions.workspaceId, input.workspaceId),
                eq(fileVersions.writerLink, input.linkId),
                // Nobody, once it is deleted for good.
                eq(fileVersions.writtenBy, input.userId),
            ),
        );
    if (!version) return { status: 'gone' as const };
    const [node] = await selectNodes(tx, [version.nodeId]);
    return { status: 'taken' as const, node: node! };
}

/* Deletes one instead, for good, and gives its bytes back. False when it no longer waits. */
export async function deleteWaitingFile(userId: string, at: SentFileAt) {
    return db.transaction(async (tx) => {
        await lockWorkspace(tx, at.workspaceId, userId);
        const file = await waitingFor(tx, userId, at);
        if (!file) return false;
        await dropSentFiles(tx, eq(driveSentFiles.objectId, file.objectId));
        return true;
    });
}
