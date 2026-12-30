import { and, eq, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import {
    overclaims,
    envelopeLengthFor,
    nextChangeSeq,
    selectNodes,
    standing,
    supersede,
    transactionKeeping,
    underUnrotatedParent,
    versionSigned,
    walk,
    type Tx,
} from './drive';
import { clock, newVersion } from './earlier-versions';
import { inFrozen } from './kept';
import { isPastKey } from './history';
import { settlingPool } from './pool';
import { checkRecords, keepSignatures, type RequestHalves } from './record-signatures';
import { driveNodes, driveObjects, fileVersions } from './schema';
import { noRoomToRestore, withRoom } from './version-space';

/*
 * Restoring an earlier version (docs/version-history-design.md 5): a new version on top that points at the same
 * stored bytes, its record sealed by the device under the file's present key. Nothing is swapped, so a version is
 * the file from one moment to another, once, and a record under a past key never becomes the present one.
 */
export type RestoreInput = {
    workspaceId: string;
    userId: string;
    nodeId: string;
    /*
     * The file's key as the device was served it: wrapped anew by a key change, and by a move, which may give the
     * file another key at the same epoch. Everybody who can open the file is served it, unlike its change number.
     */
    keyEnvelope: Buffer;
    /* The version restored, and the one it is to take the place of. */
    fromVersionId: string;
    expectedVersionId: string;
    version: {
        id: string;
        contentKeyEnvelope: Buffer;
        signature: Buffer;
        /* The name of the file's present key, which its record is under. */
        keyId: Buffer | null;
    };
    halves?: RequestHalves;
};

/*
 * Whether this restore was made already and its answer was lost: the version it asks for is there, by the same
 * person, of the bytes of the version it names, and it took the place of the one it was to take the place of.
 */
async function madeAlready(tx: Tx, input: RestoreInput) {
    const [from, over] = [alias(fileVersions, 'from_version'), alias(fileVersions, 'over_version')];
    const [made] = await tx
        .select({ id: fileVersions.id })
        .from(fileVersions)
        .innerJoin(from, eq(from.objectId, fileVersions.objectId))
        .innerJoin(over, eq(over.supersededAt, fileVersions.readyAt))
        .where(
            and(
                eq(fileVersions.id, input.version.id),
                eq(fileVersions.nodeId, input.nodeId),
                eq(fileVersions.status, 'ready'),
                // Whoever made it, also after a key change signed it again.
                eq(
                    sql`coalesce(${fileVersions.originSignerId}, ${fileVersions.signerId})`,
                    input.userId,
                ),
                eq(from.id, input.fromVersionId),
                eq(from.nodeId, input.nodeId),
                eq(over.id, input.expectedVersionId),
                eq(over.nodeId, input.nodeId),
            ),
        );
    return !!made;
}

/* Asked again it answers as the first time, with the file as it is by now, and makes nothing. */
export async function restoreAsNew(input: RestoreInput) {
    return withRoom(() => settlingPool(() => restoreAsNewOnce(input)));
}

async function restoreAsNewOnce(input: RestoreInput) {
    const { workspaceId, userId, nodeId, version } = input;
    // `again` is no outcome to commit: nothing changed, so the drive's change number doesn't either.
    const done = await transactionKeeping(['ok'], async (tx) => {
        const changeSeq = await nextChangeSeq(tx, workspaceId);
        const chain = await walk(tx, nodeId);
        if (
            !chain ||
            chain.node.workspace_id !== workspaceId ||
            chain.purged ||
            chain.node.kind !== 'file'
        )
            return { status: 'not-found' as const };
        const { refused } = await standing(tx, userId, chain);
        if (refused) return { status: refused };
        if (await madeAlready(tx, input))
            return { status: 'again' as const, node: (await selectNodes(tx, [nodeId]))[0]! };
        if (chain.trashed) return { status: 'trashed' as const };
        // A new record goes under the file's own key, which a key change that hasn't reached it is about to end.
        if (await underUnrotatedParent(tx, workspaceId, chain))
            return { status: 'rotating' as const };
        if (await inFrozen(tx, nodeId)) return { status: 'frozen' as const };
        const [node] = await tx
            .select({
                currentVersionId: driveNodes.currentVersionId,
                keyEnvelope: driveNodes.keyEnvelope,
                keyEpoch: driveNodes.keyEpoch,
            })
            .from(driveNodes)
            .where(eq(driveNodes.id, nodeId))
            .for('update');
        const presentId = node?.currentVersionId ?? null;
        if (!node || presentId === null) return { status: 'not-found' as const };
        if (
            presentId !== input.expectedVersionId ||
            !node.keyEnvelope?.equals(input.keyEnvelope) ||
            (await isPastKey(tx, nodeId, version.keyId))
        )
            return { status: 'stale' as const, currentVersionId: presentId };
        const [from] = await tx
            .select({
                nodeId: fileVersions.nodeId,
                status: fileVersions.status,
                supersededAt: fileVersions.supersededAt,
                readyAt: fileVersions.readyAt,
                writtenBy: fileVersions.writtenBy,
                writerLink: fileVersions.writerLink,
                objectId: driveObjects.id,
                contentSuite: driveObjects.contentSuite,
                contentRoot: driveObjects.contentRoot,
                objectStatus: driveObjects.status,
            })
            .from(fileVersions)
            .innerJoin(driveObjects, eq(driveObjects.id, fileVersions.objectId))
            .where(eq(fileVersions.id, input.fromVersionId));
        if (!from || from.nodeId !== nodeId || from.status !== 'ready')
            return { status: 'gone' as const };
        if (!from.supersededAt) return { status: 'not-superseded' as const };
        if (from.objectStatus !== 'ready')
            return { status: 'unavailable' as const, objectStatus: from.objectStatus };
        // The bytes are the ones that were stored, so the record is in their format.
        if (version.contentKeyEnvelope.length !== envelopeLengthFor(from.contentSuite))
            return { status: 'invalid' as const };
        const record = versionSigned({
            workspaceId,
            nodeId,
            versionId: version.id,
            objectId: from.objectId,
            contentSuite: from.contentSuite,
            contentRoot: from.contentRoot,
            contentKeyEnvelope: version.contentKeyEnvelope,
            signature: version.signature,
        });
        const [signed] = (await checkRecords(tx, userId, [record], input.halves)) ?? [];
        if (
            !signed ||
            (await overclaims(tx, { version: signed }, { nodeId, versionId: input.fromVersionId }))
        )
            return { status: 'bad-signature' as const };
        const noRoom = await noRoomToRestore(tx, workspaceId, nodeId, input.fromVersionId);
        if (noRoom) return noRoom;
        const now = await clock(tx);
        const [signature] = await keepSignatures(tx, [signed]);
        const [made] = await tx
            .insert(fileVersions)
            .values({
                id: version.id,
                nodeId,
                workspaceId,
                objectId: from.objectId,
                contentKeyEnvelope: version.contentKeyEnvelope,
                keyId: version.keyId,
                keyEpoch: version.keyId ? node.keyEpoch : null,
                signerId: userId,
                signature,
                // Whose writing it is stays: restoring somebody's version is no right to delete it later.
                writtenBy: from.writtenBy,
                writerLink: from.writerLink,
                status: 'ready',
                readyAt: now,
                ...newVersion(),
                restoredFrom: input.fromVersionId,
                restoredFromAt: from.readyAt,
                restoredBy: userId,
            })
            .onConflictDoNothing()
            .returning({ id: fileVersions.id });
        if (!made) return { status: 'conflict' as const };
        // No bytes are charged: the file has them already, and a file is charged once for them (giveBack).
        await supersede(tx, {
            workspaceId,
            nodeId,
            displacedId: presentId,
            versionId: version.id,
            at: now,
            saver: { userId },
            restoredFrom: input.fromVersionId,
        });
        await tx
            .update(driveNodes)
            .set({ currentVersionId: version.id, changeSeq, updatedAt: now })
            .where(eq(driveNodes.id, nodeId));
        const [restored] = await selectNodes(tx, [nodeId]);
        return { status: 'ok' as const, node: restored! };
    });
    return done.status === 'again' ? { ...done, status: 'ok' as const } : done;
}
