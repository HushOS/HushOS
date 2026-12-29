import { and, eq, inArray, isNotNull, sql } from 'drizzle-orm';
import { db } from './client';
import { accessByNode, formerSealerColumns, seesEarlier, type Access } from './drive';
import { isHolder, uuids } from './kept';
import { keptSigners } from './kept-repair';
import { workSigners } from './rotations';
import { driveFormerSealers, driveNodes, fileVersions } from './schema';

/*
 * The kept keys of whoever deleted their account and is named by these records, which are those the caller is served:
 * who wrote an item's name or a version, and who locked it again since; of a file also who signed the lists of its past
 * keys (listHistory). Of an item, too, whoever is named beside its own records, as each is handed out: to a member by
 * the work of a key change that runs (workSigners); to who holds the drive by what is kept for it (keptSigners). A
 * record the caller can't open is left out, and somebody who has an account, alike.
 */
export async function formerWriters(input: {
    userId: string;
    workspaceId: string;
    nodeIds: string[];
    versionIds: string[];
    pastKeys: boolean;
}) {
    const { userId, workspaceId, nodeIds, versionIds, pastKeys } = input;
    return db.transaction(async (tx) => {
        const nodes = await tx
            .select({
                nodeId: driveNodes.id,
                signerId: driveNodes.metadataSignerId,
                writerId: driveNodes.metadataOriginSignerId,
            })
            .from(driveNodes)
            .where(
                and(
                    inArray(driveNodes.id, nodeIds),
                    eq(driveNodes.workspaceId, workspaceId),
                    // Nobody has been shown a file whose upload isn't finished (listChildren).
                    isNotNull(driveNodes.changeSeq),
                ),
            );
        const versions = await tx
            .select({
                nodeId: fileVersions.nodeId,
                signerId: fileVersions.signerId,
                writerId: fileVersions.originSignerId,
                supersededAt: fileVersions.supersededAt,
            })
            .from(fileVersions)
            .where(
                and(
                    inArray(fileVersions.id, versionIds),
                    eq(fileVersions.workspaceId, workspaceId),
                    eq(fileVersions.status, 'ready'),
                ),
            );
        const access = await accessByNode(tx, userId, [...nodes, ...versions]);
        const opened = [
            ...nodes,
            ...versions.filter(
                (row) => !row.supersededAt || seesEarlier(access.get(row.nodeId) ?? null, pastKeys),
            ),
        ].filter(({ nodeId }) => access.get(nodeId));
        const items = (may: (access: Access) => boolean) =>
            nodes.flatMap(({ nodeId }) => {
                const theirs = access.get(nodeId);
                return theirs && may(theirs) ? [nodeId] : [];
            });
        const own = items((theirs) => theirs.role === 'owner');
        const work = await workSigners(tx, { workspaceId, itemIds: own });
        const holds = own.length > 0 && (await isHolder(tx, workspaceId, userId));
        const kept = holds ? await keptSigners(tx, own) : [];
        const { rows: lists } = await tx.execute<{ id: string }>(sql`
            select distinct signer as id from drive_history_keys k
            where k.node_id = any(${uuids(items(() => true))}) and exists (
                select 1 from file_versions v
                where v.node_id = k.node_id and v.key_id = k.key_id and v.status = 'ready'
                  and (v.superseded_at is null
                       or v.node_id = any(${uuids(items((theirs) => seesEarlier(theirs, pastKeys)))})))`);
        // Once each, and as one value: files with many past keys name more people than a statement takes values.
        const named = new Set([
            ...opened.flatMap(({ signerId, writerId }) => [signerId, writerId]),
            ...lists.map(({ id }) => id),
            ...work,
            ...kept,
        ]);
        const people = [...named].filter((id) => id !== null);
        // Only of an account that is gone are any kept.
        return tx
            .select({ ...formerSealerColumns, links: driveFormerSealers.links })
            .from(driveFormerSealers)
            .where(sql`${driveFormerSealers.userId} = any(${uuids(people)})`)
            .orderBy(driveFormerSealers.userId);
    });
}
