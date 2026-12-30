import { and, asc, eq, gt, inArray, lt, ne, or, sql } from 'drizzle-orm';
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
    sealFileAnew,
    selectNodes,
    signedNewFile,
    transactionKeeping,
    walkAll,
    type NewFile,
    type Tx,
} from './drive';
import { mayEnd } from './family-shares';
import { heldBy, holdsWorkspace } from './membership';
import {
    driveAddLinks,
    driveNodes,
    driveObjects,
    driveSentFiles,
    fileVersions,
    workspaces,
} from './schema';

/*
 * What came through a link that lets people add files, on its way into the drive
 * (docs/editable-links-design.md 3 and 19), whether the link is live or ended since. It is there for
 * whoever holds the drive: the owner of My files, every member of a family. Who made the link doesn't
 * matter to it, and need not be there any more. Any of them takes it in who may add to the drive;
 * deleting it instead is for the link's maker and the family's managers.
 */

/* The most files answered or taken in at a time. */
export const WAITING_PAGE = 50;
/* How long a file that was taken in is left to the device that did, to read it back and close it. */
export const READ_BACK_MINUTES = 10;

/*
 * The whole files that wait for `userId`, in any drive they hold, up to WAITING_PAGE after `after`, an
 * object's id. By object and not by date: one that can't be taken in stays, and must not be in the
 * way of those after it.
 *
 * `everyone`: what came through other members' links too, and what was taken in, READ_BACK_MINUTES ago or
 * more, and never read back (`taken`). An app that doesn't ask for that has what came through its own
 * links. The maker's record goes to the maker alone, with the generation it is of.
 */
export async function listWaitingFiles(
    userId: string,
    after: string | null = null,
    everyone = false,
) {
    const rows = await db
        .select({
            id: driveSentFiles.id,
            linkId: driveSentFiles.linkId,
            objectId: driveSentFiles.objectId,
            // Always there by then (the table's check).
            keyEnvelope: sql<Buffer>`${driveSentFiles.keyEnvelope}`.mapWith(
                driveSentFiles.keyEnvelope,
            ),
            body: sql<Buffer>`${driveSentFiles.body}`.mapWith(driveSentFiles.body),
            receivedAt: sql<Date>`${driveSentFiles.receivedAt}`.mapWith(driveSentFiles.receivedAt),
            takenAt: driveSentFiles.takenAt,
            takenNodeId: driveSentFiles.nodeId,
            takenVersionId: driveSentFiles.versionId,
            takenSeq: driveSentFiles.takenSeq,
            objectKey: driveObjects.objectKey,
            contentSuite: driveObjects.contentSuite,
            contentRoot: driveObjects.contentRoot,
            chunkSize: driveObjects.chunkSize,
            chunkCount: driveObjects.chunkCount,
            contentNonce: driveObjects.contentNonce,
            ciphertextSize: driveObjects.ciphertextSize,
            workspaceId: driveAddLinks.workspaceId,
            nodeId: driveAddLinks.nodeId,
            makerUserId: driveAddLinks.makerUserId,
            generation: sql<number>`coalesce(${driveAddLinks.recordGeneration}, ${driveAddLinks.generation})`,
            // Kept for as long as anything waits (the table's trigger).
            makerRecord: driveAddLinks.makerRecord,
            endedAt: driveAddLinks.revokedAt,
        })
        .from(driveSentFiles)
        .innerJoin(driveAddLinks, eq(driveAddLinks.id, driveSentFiles.linkId))
        .innerJoin(driveObjects, eq(driveObjects.id, driveSentFiles.objectId))
        .where(
            and(
                inArray(driveSentFiles.workspaceId, heldBy(db, userId)),
                everyone
                    ? or(
                          eq(driveSentFiles.status, 'waiting'),
                          and(
                              eq(driveSentFiles.status, 'taken'),
                              lt(
                                  driveSentFiles.takenAt,
                                  sql`now() - make_interval(mins => ${READ_BACK_MINUTES})`,
                              ),
                          ),
                      )
                    : and(
                          eq(driveSentFiles.status, 'waiting'),
                          eq(driveAddLinks.makerUserId, userId),
                          gt(driveAddLinks.waiting, 0),
                      ),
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
        rows: page.map(({ generation, makerRecord, ...row }) => {
            const path = paths.get(row.nodeId);
            const own = path?.node.trashed_at ? [row.nodeId] : [];
            return {
                ...row,
                record:
                    row.makerUserId === userId && makerRecord ? { generation, makerRecord } : null,
                path: path ? pathOf(path) : [row.nodeId],
                trashed: [...(path?.trashedAncestors ?? []), ...own],
            };
        }),
        more: rows.length > WAITING_PAGE,
    };
}

export type SentFileAt = { workspaceId: string; linkId: string; id: string };

/*
 * One that waits, or was taken in and isn't closed, if `userId` holds the drive. Under the workspace's lock,
 * which all of its acts take, and every departure. Somebody the folder is only shared with has none.
 */
async function sentFileFor(tx: Tx, userId: string, at: SentFileAt) {
    if (!(await holdsWorkspace(tx, userId, at.workspaceId))) return null;
    const [row] = await tx
        .select({
            objectId: driveSentFiles.objectId,
            contentSuite: driveObjects.contentSuite,
            contentRoot: driveObjects.contentRoot,
            objectStatus: driveObjects.status,
            status: driveSentFiles.status,
            receivedAt: driveSentFiles.receivedAt,
            takenNodeId: driveSentFiles.nodeId,
            takenVersionId: driveSentFiles.versionId,
            takenSeq: driveSentFiles.takenSeq,
            folderId: driveAddLinks.nodeId,
            makerUserId: driveAddLinks.makerUserId,
            groupId: workspaces.groupId,
        })
        .from(driveSentFiles)
        .innerJoin(driveAddLinks, eq(driveAddLinks.id, driveSentFiles.linkId))
        .innerJoin(driveObjects, eq(driveObjects.id, driveSentFiles.objectId))
        .innerJoin(workspaces, eq(workspaces.id, driveSentFiles.workspaceId))
        .where(
            and(
                eq(driveSentFiles.id, at.id),
                eq(driveSentFiles.linkId, at.linkId),
                eq(driveSentFiles.workspaceId, at.workspaceId),
                inArray(driveSentFiles.status, ['waiting', 'taken']),
            ),
        )
        .for('update', { of: driveSentFiles });
    return row ?? null;
}

type TakeIn = NewFile & {
    linkId: string;
    sentId: string;
    audience: Buffer;
    /* The device reads the file back, and says when it has (closeTaken). In a family's folder alone. */
    readBack?: boolean;
    /* The file was taken in and doesn't open: sealed anew, over the key envelope the device read. */
    mends?: Buffer;
};

/*
 * Takes one in: a new file in a folder of the same drive, over the object that is there, under keys
 * and a name this device sealed. It replaces nothing. No byte moves and none is charged: they
 * have counted since the file was sent.
 *
 * Once, whoever asks. Its ids come from what was sent, so two devices ask for the same file: the second
 * hears that it is there (`taken`), as does the first asking again when its answer was lost. A folder that
 * can't take it is an answer, and the file goes on waiting.
 *
 * In a family's folder it goes where the link is; somewhere else is for the link's maker or a manager to
 * say. The row stays, `taken`, for a device that reads the file back, and else it goes with the publish.
 * `takenSeq` is what that device then closes it with; null where nothing is kept to close.
 *
 * `audience`: who may open the folder, as the device saw it, since nobody is asked at that moment
 * (UploadBegin's).
 */
export async function takeInSentFile(input: TakeIn) {
    const { workspaceId, userId, linkId } = input;
    return transactionKeeping(['ok'], async (tx) => {
        const changeSeq = await nextChangeSeq(tx, workspaceId, userId);
        const file = await sentFileFor(tx, userId, { workspaceId, linkId, id: input.sentId });
        if (!file) return takenBefore(tx, input);
        const { groupId } = file;
        if (file.status === 'taken') {
            const held = input.mends && (await unchanged(tx, input, file));
            if (!held) return takenBefore(tx, input, file);
            if (held.status !== 'ok') return held;
        } else if (
            groupId &&
            input.node.parentId !== file.folderId &&
            !(await mayEnd(tx, workspaceId, userId, file.makerUserId))
        )
            return { status: 'forbidden' as const };
        if (file.objectStatus !== 'ready') return { status: 'unavailable' as const };
        const place = await placeForFile(tx, input);
        if (place.status !== 'ok') return place;
        const audience = await audienceAt(tx, workspaceId, pathOf(place.parent));
        if (!input.audience.equals(audienceDigest(audience)))
            return { status: 'audience-changed' as const, audience };
        if (input.version.contentKeyEnvelope.length !== envelopeLengthFor(file.contentSuite))
            return { status: 'invalid' as const };
        // Never as the device's own writing: a stranger wrote it, and everyone in the folder reads who did.
        const signed = await signedNewFile(tx, input, file);
        if (signed?.name.form !== 'saved' || signed.version.form !== 'saved')
            return { status: 'bad-signature' as const };
        const where = eq(driveSentFiles.objectId, file.objectId);
        if (file.status === 'taken') {
            const node = await sealFileAnew(tx, input, signed, changeSeq);
            // The next device has its ten minutes too, if this one stops.
            await tx
                .update(driveSentFiles)
                .set({ takenSeq: changeSeq, takenAt: sql`clock_timestamp()` })
                .where(where);
            return { status: 'ok' as const, node, takenSeq: changeSeq };
        }
        const node = await publishNewFile(tx, input, signed, {
            objectId: file.objectId,
            parent: place.parent,
            changeSeq,
            writerLink: linkId,
            ...(groupId ? { forFamily: { cameAt: file.receivedAt! } } : {}),
        });
        if (!node) return { status: 'conflict' as const };
        const kept = !!groupId && !!input.readBack;
        if (kept)
            await tx
                .update(driveSentFiles)
                .set({
                    status: 'taken',
                    nodeId: input.node.id,
                    versionId: input.version.id,
                    takenSeq: changeSeq,
                    takenAt: sql`clock_timestamp()`,
                })
                .where(where);
        else await tx.delete(driveSentFiles).where(where);
        return { status: 'ok' as const, node, takenSeq: kept ? changeSeq : null };
    });
}

/*
 * Whether the file that was made of one is as it was taken in, held for sealing it anew. `changed`: somebody
 * has done something with it since, or the folder had new keys, and it stays as it is, for a manager to
 * delete if it opens for nobody. Null where another device has sealed it anew: the caller says what is there.
 */
async function unchanged(
    tx: Tx,
    { node, version, mends }: TakeIn,
    file: NonNullable<Awaited<ReturnType<typeof sentFileFor>>>,
) {
    if (node.id !== file.takenNodeId || version.id !== file.takenVersionId) return null;
    const [there] = await tx
        .select({
            changeSeq: driveNodes.changeSeq,
            othersSeq: driveNodes.othersSeq,
            parentId: driveNodes.parentId,
            keyEnvelope: driveNodes.keyEnvelope,
            keyEpoch: driveNodes.keyEpoch,
        })
        .from(driveNodes)
        .where(eq(driveNodes.id, node.id))
        .for('no key update');
    if (!there || there.changeSeq !== file.takenSeq || there.othersSeq !== null)
        return { status: 'changed' as const };
    if (!there.keyEnvelope?.equals(mends!)) return null;
    // A key of its own, and the folder it is in: the one it had may be known by its number somewhere.
    if (node.envelopes.keyEpoch === there.keyEpoch || node.parentId !== there.parentId)
        return { status: 'stale' as const };
    return { status: 'ok' as const };
}

/* What became of one that no longer waits: the file that was made of it, by whoever did, or nothing to say. */
async function takenBefore(
    tx: Tx,
    input: NewFile & { linkId: string },
    file?: { takenNodeId: string | null; takenVersionId: string | null; takenSeq: number | null },
) {
    if (!(await holdsWorkspace(tx, input.userId, input.workspaceId)))
        return { status: 'gone' as const };
    const [version] = await tx
        .select({ nodeId: fileVersions.nodeId })
        .from(fileVersions)
        .where(
            and(
                eq(fileVersions.id, input.version.id),
                eq(fileVersions.nodeId, input.node.id),
                eq(fileVersions.workspaceId, input.workspaceId),
                eq(fileVersions.writerLink, input.linkId),
                // Not once it is deleted for good.
                ne(fileVersions.status, 'purged'),
            ),
        );
    if (!version) return { status: 'gone' as const };
    const [node] = await selectNodes(tx, [version.nodeId]);
    // The drop there is by this id may be a later one, whose file is another.
    const its = file?.takenNodeId === input.node.id && file.takenVersionId === input.version.id;
    return { status: 'taken' as const, node: node!, takenSeq: its ? file.takenSeq : null };
}

/* What a device read back: the drop, its object, and which sealing of the file made of it (`takenSeq`). */
export type ReadBack = { linkId: string; id: string; objectId: string; takenSeq: number };

/*
 * The files made of these were read back and open, so what was sent goes: any member's device may say so
 * who may take one in. The file has the bytes. How many there still were.
 *
 * Only what the device had before it: one sealed anew since is for whoever did that to read, and a sender may
 * use a drop's id again once it is gone. Those stay, and that is no error. A file that was only renamed or
 * moved meanwhile closes: `takenSeq` is of the taking in, not the file's own.
 */
export async function closeTaken(userId: string, workspaceId: string, files: readonly ReadBack[]) {
    if (!files.length) return 0;
    return db.transaction(async (tx) => {
        await lockWorkspace(tx, workspaceId, userId);
        if (!(await holdsWorkspace(tx, userId, workspaceId))) return 0;
        const closed = await tx
            .delete(driveSentFiles)
            .where(
                and(
                    eq(driveSentFiles.workspaceId, workspaceId),
                    // One that waits has no `takenSeq` (the table's checks).
                    or(
                        ...files.map(({ linkId, id, objectId, takenSeq }) =>
                            and(
                                eq(driveSentFiles.linkId, linkId),
                                eq(driveSentFiles.id, id),
                                eq(driveSentFiles.objectId, objectId),
                                eq(driveSentFiles.takenSeq, takenSeq),
                            ),
                        ),
                    ),
                ),
            )
            .returning({ id: driveSentFiles.id });
        return closed.length;
    });
}

/*
 * Deletes one instead, for good, and gives its bytes back: for its link's maker, or a family's managers.
 * `gone` when it no longer waits, a file that was made of it included.
 */
export async function deleteWaitingFile(userId: string, at: SentFileAt) {
    return db.transaction(async (tx) => {
        await lockWorkspace(tx, at.workspaceId, userId);
        const file = await sentFileFor(tx, userId, at);
        if (file?.status !== 'waiting') return 'gone' as const;
        if (!(await mayEnd(tx, at.workspaceId, userId, file.makerUserId)))
            return 'forbidden' as const;
        await dropSentFiles(tx, eq(driveSentFiles.objectId, file.objectId));
        return 'deleted' as const;
    });
}
