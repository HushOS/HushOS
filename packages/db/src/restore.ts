import { eq } from 'drizzle-orm';
import {
    overclaims,
    envelopeLengthFor,
    nextChangeSeq,
    selectNodes,
    signedBy,
    standing,
    supersede,
    transactionKeeping,
    underUnrotatedParent,
    versionSigned,
    walk,
} from './drive';
import { inFrozen } from './kept';
import { isPastKey } from './history';
import { driveNodes, driveObjects, fileVersions } from './schema';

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
     * The file as the device read it: a key change, or a move that gave it another key, raised its change number since.
     * Somebody it is shared with isn't told one, and says only which epoch its key had.
     */
    changeSeq?: number;
    keyEpoch: number;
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
};

export async function restoreAsNew(input: RestoreInput) {
    const { workspaceId, userId, nodeId, version } = input;
    return transactionKeeping(['ok'], async (tx) => {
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
        if (chain.trashed) return { status: 'trashed' as const };
        // A new record goes under the file's own key, which a key change that hasn't reached it is about to end.
        if (await underUnrotatedParent(tx, workspaceId, chain))
            return { status: 'rotating' as const };
        if (await inFrozen(tx, nodeId)) return { status: 'frozen' as const };
        const [node] = await tx
            .select({
                currentVersionId: driveNodes.currentVersionId,
                changeSeq: driveNodes.changeSeq,
                keyEpoch: driveNodes.keyEpoch,
            })
            .from(driveNodes)
            .where(eq(driveNodes.id, nodeId))
            .for('update');
        const presentId = node?.currentVersionId ?? null;
        if (!node || presentId === null) return { status: 'not-found' as const };
        if (
            presentId !== input.expectedVersionId ||
            node.keyEpoch !== input.keyEpoch ||
            (input.changeSeq !== undefined && node.changeSeq !== input.changeSeq) ||
            (await isPastKey(tx, nodeId, version.keyId))
        )
            return { status: 'stale' as const, currentVersionId: presentId };
        const [from] = await tx
            .select({
                nodeId: fileVersions.nodeId,
                status: fileVersions.status,
                supersededAt: fileVersions.supersededAt,
                writtenBy: fileVersions.writtenBy,
                writerLink: fileVersions.writerLink,
                objectId: driveObjects.id,
                contentSuite: driveObjects.contentSuite,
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
        const signed = versionSigned({
            workspaceId,
            nodeId,
            versionId: version.id,
            objectId: from.objectId,
            contentSuite: from.contentSuite,
            contentKeyEnvelope: version.contentKeyEnvelope,
            signature: version.signature,
        });
        if (
            !(await signedBy(tx, userId, [signed])) ||
            (await overclaims(
                tx,
                userId,
                { version: signed },
                { nodeId, versionId: input.fromVersionId },
            ))
        )
            return { status: 'bad-signature' as const };
        const now = new Date();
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
                signature: version.signature,
                // Whose writing it is stays: restoring somebody's version is no right to delete it later.
                writtenBy: from.writtenBy,
                writerLink: from.writerLink,
                status: 'ready',
                readyAt: now,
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
        });
        await tx
            .update(driveNodes)
            .set({ currentVersionId: version.id, changeSeq, updatedAt: now })
            .where(eq(driveNodes.id, nodeId));
        const [restored] = await selectNodes(tx, [nodeId]);
        return { status: 'ok' as const, node: restored!, displacedVersionId: presentId };
    });
}
