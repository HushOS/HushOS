import { and, eq, inArray, isNotNull, sql } from 'drizzle-orm';
import { linksOf } from './auth';
import { db } from './client';
import { accessByNode, formerSealerColumns, seesEarlier, type Access, type Tx } from './drive';
import { isHolder, uuids } from './kept';
import { keptSigners } from './kept-repair';
import { workSigners } from './rotations';
import { accountIdentities, driveFormerSealers, driveNodes, fileVersions } from './schema';

type Asked = {
    userId: string;
    workspaceId: string;
    nodeIds: string[];
    versionIds: string[];
    pastKeys: boolean;
};

/*
 * The kept keys of whoever deleted their account and is named by these records. Somebody who has an account is left
 * out, as is a record the caller can't open.
 */
export async function formerWriters(input: Asked) {
    return db.transaction(async (tx) => keptKeys(tx, await named(tx, input)));
}

/*
 * The keys of everybody but the caller whom these records name, each person once: those of somebody with an account and
 * the links to them, and of somebody who is gone what is kept, alike. Left out are a record the caller can't open and
 * anybody there are no keys of to check with: a deleted account whose keys nobody kept, and one that is still on version 1.
 * All of it is read at one moment, or an account that goes meanwhile would be answered twice, or with keys and links
 * that don't meet.
 */
export async function recordWriters(input: Asked) {
    return db.transaction(
        async (tx) => {
            const ids = (await named(tx, input)).filter((id) => id !== input.userId);
            const present = await tx
                .select({
                    id: accountIdentities.userId,
                    keyVersion: accountIdentities.keyVersion,
                    identityVersion: accountIdentities.version,
                    encryptionPublicKey: accountIdentities.encryptionPublicKey,
                    signingPublicKey: accountIdentities.signingPublicKey,
                    mlDsaPublicKey: accountIdentities.mlDsaPublicKey,
                    kemPublicKey: accountIdentities.kemPublicKey,
                    keysSignature: accountIdentities.keysSignature,
                })
                .from(accountIdentities)
                .where(
                    sql`${accountIdentities.userId} = any(${uuids(ids)}) and ${accountIdentities.version} > 1`,
                );
            const links = await linksOf(
                tx,
                present.map(({ id }) => id),
            );
            return [
                ...present.map((person) => ({ ...person, links: links.get(person.id) ?? [] })),
                ...(await keptKeys(tx, ids)),
            ].sort((one, two) => (one.id < two.id ? -1 : 1));
        },
        { isolationLevel: 'repeatable read', accessMode: 'read only' },
    );
}

/* Only of an account that is gone are any kept. */
const keptKeys = (tx: Tx, ids: string[]) =>
    tx
        .select({ ...formerSealerColumns, links: driveFormerSealers.links })
        .from(driveFormerSealers)
        .where(sql`${driveFormerSealers.userId} = any(${uuids(ids)})`)
        .orderBy(driveFormerSealers.userId);

/*
 * Whom these records name, each person once, there or gone. The records are those the caller is served:
 * who wrote an item's name or a version, and who locked it again since; of a file also who signed the lists of its past
 * keys (listHistory). Of an item, too, whoever is named beside its own records, as each is handed out: to a member by
 * the work of a key change that runs (workSigners); to who holds the drive by what is kept for it (keptSigners). A
 * record the caller can't open is left out.
 */
async function named(
    tx: Tx,
    { userId, workspaceId, nodeIds, versionIds, pastKeys }: Asked,
): Promise<string[]> {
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
    // Once each, and as one value where they are looked up: files with many past keys name more people than a statement
    // takes values.
    const ids = new Set([
        ...opened.flatMap(({ signerId, writerId }) => [signerId, writerId]),
        ...lists.map(({ id }) => id),
        ...work,
        ...kept,
    ]);
    return [...ids].filter((id) => id !== null);
}
