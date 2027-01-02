import { and, eq, inArray, isNotNull, isNull, ne, notInArray, or, sql } from 'drizzle-orm';
import { log } from '@hushos/logging';
import { db } from './client';
import {
    LINK_KDF_VERSION,
    LOW_EPOCH_MAX,
    SHARE_ENVELOPE_LENGTHS,
    ofServedLength,
    shareFormsHold,
    activeRotation,
    inRepair,
    REPAIR_MS,
    changeable,
    broughtByLink,
    envelopeLengthFor,
    lockWorkspace,
    nextChangeSeq,
    rotationAsked,
    rotationLanded,
    selectNodes,
    signerOf,
    NO_METADATA_ORIGIN,
    NO_NAME_BEFORE,
    metadataSigned,
    namesBefore,
    type NameBefore,
    walk,
    walkAll,
    type NodeRow,
    type Signer,
    type SignerKeys,
    type Tx,
    type StoredSignature,
    type VersionRow,
    versionSigned,
    vouchedFor,
} from './drive';
import { rekeyedFor } from '@hushos/crypto/rekeyed-scope';
import { resealIn, type Resealed } from './edit-links';
import {
    carriesPastKeys,
    dropPreviousEntries,
    hasPastKeys,
    countRead,
    historyWork,
    listSigners,
    keepReplacedHistory,
    planRing,
    previousEntriesBack,
    replacedEntries,
    writeRing,
    type HistoryWork,
    type RingInput,
    withPastKeys,
    type PastKeys,
} from './history';
import {
    dropKeptNames,
    dropReplacedKeys,
    hasKeptKey,
    hasReplacedIn,
    inFrozen,
    isFrozen,
    isHolder,
    keepKey,
    keepReplaced,
    keepSteps,
    uuids,
} from './kept';
import { recordedKeys } from './family-shares';
import {
    checkedRecord,
    checkedRekey,
    keepSignatures,
    listVersionOf,
    recordSignature,
    signedByLink,
    signingAccount,
    UpgradedIdentityError,
    type Checked,
    type KeptSignature,
    type RequestHalves,
    type SentRecord,
    type SigningAccount,
} from './record-signatures';
import { grantedByMember } from './membership';
import {
    metadataRekeyedStatement,
    versionRekeyedStatement,
    type RecordOriginInput,
} from './signatures';
import {
    accountIdentities,
    driveKeptKeys,
    driveKeptNames,
    driveKeptSteps,
    driveLinkGenerations,
    driveLinks,
    driveNodes,
    driveObjects,
    driveOriginDrops,
    driveReplacedParts,
    driveRotations,
    driveShares,
    familyRekeysDue,
    fileVersions,
    workspaces,
    type LinkRole,
} from './schema';

/*
 * Subtree key rotation, as docs/drive-design.md fixes it: one per workspace, a
 * target epoch above every epoch any node ever carried, a work query over the
 * nodes still below it (by their own epoch or the parent epoch they are
 * wrapped under), batches applied parents first with the change sequence as
 * the precondition, previous envelopes kept until the end, and a finish that
 * clears them. The client does the cryptography; nothing here opens a key.
 */

export const ROTATION_BATCH = 200;
/*
 * And as many earlier versions as a page of work reads whole, hashed one by one for the lists that close their keys
 * or handed out to be sealed again (countRead in history.ts): a file that would go past it waits for the next page.
 * A file is never split, so one with more than this is a page by itself.
 */
export const ROTATION_VERSIONS = 5_000;

/*
 * The kinds of link a device knows, by what it names in its request for work and in each node of a
 * batch. View links always: the released apps name nothing and know only those. A kind this server
 * doesn't know is passed over. A link of a kind the device doesn't know is left out of its work,
 * and its batch neither seals nor ends it: the link stays under the old key, opening for nobody
 * (drive.ts, linkOpens), until a device that knows it seals it again.
 */
export function knownLinkRoles(named: readonly string[] = []): LinkRole[] {
    return named.includes('editor') ? ['viewer', 'editor'] : ['viewer'];
}
/*
 * The edit links (docs/editable-links-design.md 6) a device that names the kind carries: every one, whoever
 * made it. In a family folder what opens one is the family's, so any member's device can seal it again; in
 * My files the owner's is the only one that walks. Left out by anybody, it waits under the old key for the
 * next device that can, and is never ended for it, though its maker is gone.
 */
const carriedEditLinks = (linkRoles?: readonly string[]) =>
    knownLinkRoles(linkRoles).includes('editor') ? eq(driveLinks.role, 'editor') : sql`false`;

export type RotationRow = typeof driveRotations.$inferSelect;

export type StartRotationInput = {
    workspaceId: string;
    nodeId: string;
    startedBy: string | null;
    /*
     * A target the caller drew itself (allocateKeyEpochs) so it could seal the
     * root's new key under it before starting: a group area's rotation re-keys
     * the root in the same transaction. It must be allocated and above every
     * epoch any node in the workspace carries. Without it, one is drawn here.
     */
    targetEpoch?: number;
    /* Started by a roster's rotation (groups.ts): a hold on the uploader does not apply. */
    byRoster?: boolean;
    /*
     * Started by the owner (or a manager) because a look opened this frozen item: it is this change's
     * work, frozen as it is. Started any other way on one, a change has nothing to do, and finishes.
     */
    frozen?: boolean;
    /*
     * Started by a manager's device to put back what a key change replaced, in the item or in it: the
     * change is the managers' until `repairUntil` (driveRotations), so that the batch that puts it back
     * is the first. Anybody else asking is refused. Where nothing is kept, it is an ordinary change.
     */
    repair?: boolean;
};
export async function startRotation(input: StartRotationInput) {
    return db.transaction((tx) => startRotationIn(tx, input));
}

export async function startRotationIn(tx: Tx, input: StartRotationInput) {
    await lockWorkspace(tx, input.workspaceId, input.startedBy ?? undefined, {
        roster: input.byRoster,
    });
    const chain = await walk(tx, input.nodeId);
    if (!changeable(chain, input.workspaceId)) return { status: 'not-found' as const };
    const holder = await isHolder(tx, input.workspaceId, input.startedBy);
    if (input.repair && !holder) return { status: 'forbidden' as const };
    const active = await activeRotation(tx, input.workspaceId);
    if (active) return { status: 'active' as const, rotation: active };
    let targetEpoch: number;
    if (input.targetEpoch === undefined) {
        // Drawn inside the transaction: the workspace row is already locked here. In a personal drive
        // it is above every epoch a new node may name too (epochWasAllocated): a folder made while the
        // change runs, at a higher one than its target, would keep the key it was made with, and what
        // is in it would be left out, or stay work for good.
        const [counter] = await tx
            .update(workspaces)
            .set({
                keyEpochSeq: sql`case when ${workspaces.ownerKind} = 'personal'
                    then greatest(${workspaces.keyEpochSeq}, ${LOW_EPOCH_MAX})
                    else ${workspaces.keyEpochSeq} end + 1`,
            })
            .where(eq(workspaces.id, input.workspaceId))
            .returning({ keyEpochSeq: workspaces.keyEpochSeq });
        if (!counter) return { status: 'not-found' as const };
        targetEpoch = counter.keyEpochSeq;
    } else {
        const [bounds] = await tx
            .select({
                allocated: workspaces.keyEpochSeq,
                carried:
                    sql<number>`(select coalesce(max(greatest(${driveNodes.keyEpoch}, coalesce(${driveNodes.prevKeyEpoch}, 0))), 0) from ${driveNodes} where ${driveNodes.workspaceId} = ${input.workspaceId})`.mapWith(
                        Number,
                    ),
            })
            .from(workspaces)
            .where(eq(workspaces.id, input.workspaceId));
        if (!bounds || input.targetEpoch > bounds.allocated || input.targetEpoch <= bounds.carried)
            return { status: 'stale' as const };
        targetEpoch = input.targetEpoch;
    }
    // One that ended by itself, for good (rotationRuns).
    await tx
        .update(driveRotations)
        .set({ finishedAt: new Date() })
        .where(
            and(
                eq(driveRotations.workspaceId, input.workspaceId),
                isNull(driveRotations.finishedAt),
            ),
        );
    const repair =
        input.repair === true && (await hasReplacedIn(tx, input.workspaceId, input.nodeId));
    const [rotation] = await tx
        .insert(driveRotations)
        .values({
            frozen: input.frozen === true && holder,
            repairUntil: repair ? new Date(Date.now() + REPAIR_MS) : null,
            workspaceId: input.workspaceId,
            nodeId: input.nodeId,
            targetEpoch,
            startedBy: input.startedBy,
            // By this server's clock, as every later stamp is.
            walkedAt: new Date(),
        })
        .returning({
            id: driveRotations.id,
            nodeId: driveRotations.nodeId,
            targetEpoch: driveRotations.targetEpoch,
        });
    return { status: 'ok' as const, rotation: rotation! };
}

export async function getRotation(workspaceId: string, nodeId: string) {
    const active = await activeRotation(db, workspaceId);
    return active && active.nodeId === nodeId ? active : null;
}

type SubtreeRow = { id: string; depth: number };

/* Every non-purged node beneath the root, root first, then by depth and id. */
async function subtree(tx: Tx, rootId: string) {
    const result = await tx.execute<SubtreeRow>(sql`
        with recursive tree as (
            select id, 0 as depth from drive_nodes where id = ${rootId}
            union all
            select n.id, t.depth + 1 from drive_nodes n join tree t on n.parent_id = t.id
            where n.purged_at is null and t.depth < 64
        )
        select id, depth from tree
    `);
    return result.rows;
}

export type RotationWorkNode = NodeRow & {
    currentVersion: VersionRow | null;
    depth: number;
    /* The name a member's batch replaced in this change, for a key given again to re-seal from. */
    nameBefore?: NameBefore;
    /* Each version with what the worker needs to reseal it in its object's own suite. */
    versions: {
        id: string;
        objectId: string;
        contentKeyEnvelope: Buffer;
        contentSuite: number;
        /* What the new signature says of a suite 4 version's bytes. */
        contentRoot: Buffer | null;
        plaintextSize: bigint | null;
        /* Who signed the envelope being replaced, so the client knows what it re-signs. */
        signer: Signer | null;
        signature: Buffer | null;
        /* The origin an earlier rotation kept, which the next one carries (see fileVersions). */
        originEnvelope: Buffer | null;
        originKeyEnvelope: Buffer | null;
        originSignerId: string | null;
        originSignature: Buffer | null;
        rekeySignature: Buffer | null;
        /* Carried as it was by an earlier change, as this one carries it. */
        unopened: boolean;
    }[];
    /* A file's past keys, where a change carries them (PastKeys): with `every`, also of one without a past. */
    history?: HistoryWork;
    shares: {
        id: string;
        granteeUserId: string;
        granteePublicKey: Buffer;
        granteeSigningPublicKey: Buffer;
        granteeMlDsaPublicKey: Buffer | null;
        granteeKemPublicKey: Buffer | null;
        granteeKeysSignature: Buffer | null;
        granteeKeyVersion: number;
        granteeIdentityVersion: number;
        /* In a family folder: the record its maker signed (docs/family-sharing-design.md 2). */
        record: WorkRecord | null;
    }[];
    links: {
        id: string;
        hasPassword: boolean;
        secretEnvelope: Buffer | null;
        kdfVersion: number;
        record: WorkRecord | null;
    }[];
    /* The edit links, to be sealed again (carriedEditLinks); absent when the asking device doesn't name the kind. */
    editLinks?: {
        id: string;
        kdfVersion: number;
        generation: number;
        /* What opens it again (resealIn), and of which of the folder's keys, in a family folder. */
        writerRecord: Buffer;
        writerRecordKeyVersion: number | null;
        /* Its present public keys, which whatever is opened has to make. */
        signingPublicKey: Buffer;
        mlDsaPublicKey: Buffer;
        record: WorkRecord | null;
    }[];
};
export type WorkRecord = { statement: Buffer; signature: Buffer; mlDsaKey: Buffer };

/*
 * Each node with everything sealed under its key, as the rotation re-seals it:
 * its ready versions, its live shares with the grantee's identity, and its live
 * links, leaving out any share or link whose granter has left the group (the
 * rotation revokes those as unsealed). Edit links are apart, and only for a
 * device that names the kind (carriedEditLinks). Rows in `page` order.
 */
/* A share's or link's record as the walk checks it, or null for one made without (My files, or before records). */
function recordOf(row: {
    record: Buffer | null;
    recordSignature: Buffer | null;
    recordMlDsaKey: Buffer | null;
}) {
    return row.record && row.recordSignature && row.recordMlDsaKey
        ? { statement: row.record, signature: row.recordSignature, mlDsaKey: row.recordMlDsaKey }
        : null;
}
/* The items the running change gave a key already, with the epoch the one before it had. */
const changedAlready = (
    nodes: readonly { id: string; prevKeyEnvelope: Buffer | null; prevKeyEpoch: number | null }[],
) =>
    new Map(
        nodes.flatMap(({ id, prevKeyEnvelope, prevKeyEpoch }) =>
            prevKeyEnvelope && prevKeyEpoch !== null ? [[id, prevKeyEpoch]] : [],
        ),
    );
/* The same, of those among `ids`. */
const changedOf = async (tx: Tx, ids: string[]) =>
    changedAlready(
        await tx
            .select({
                id: driveNodes.id,
                prevKeyEnvelope: driveNodes.prevKeyEnvelope,
                prevKeyEpoch: driveNodes.prevKeyEpoch,
            })
            .from(driveNodes)
            .where(inArray(driveNodes.id, ids)),
    );
async function workNodes(
    tx: Tx,
    page: SubtreeRow[],
    /* The kinds of link the asking device names. */
    linkRoles?: readonly string[],
    pastKeys?: PastKeys,
    askedBy?: string,
): Promise<RotationWorkNode[]> {
    const ids = page.map((row) => row.id);
    const nodes = await selectNodes(tx, ids);
    const byId = new Map(nodes.map((node) => [node.id, node]));
    const before = await namesBefore(tx, ids);
    const carries = new Set(
        pastKeys === 'every' ? ids : pastKeys === 'held' ? await withPastKeys(tx, ids) : [],
    );
    const versions = ids.length
        ? await tx
              .select({
                  id: fileVersions.id,
                  nodeId: fileVersions.nodeId,
                  objectId: fileVersions.objectId,
                  contentKeyEnvelope: fileVersions.contentKeyEnvelope,
                  contentSuite: driveObjects.contentSuite,
                  contentRoot: driveObjects.contentRoot,
                  plaintextSize: driveObjects.plaintextSize,
                  signerId: fileVersions.signerId,
                  signature: fileVersions.signature,
                  originEnvelope: fileVersions.originEnvelope,
                  originKeyEnvelope: fileVersions.originKeyEnvelope,
                  originSignerId: fileVersions.originSignerId,
                  originSignature: fileVersions.originSignature,
                  rekeySignature: fileVersions.rekeySignature,
                  unopened: fileVersions.unopened,
              })
              .from(fileVersions)
              .innerJoin(driveObjects, eq(driveObjects.id, fileVersions.objectId))
              .where(
                  and(
                      inArray(fileVersions.nodeId, ids),
                      eq(fileVersions.status, 'ready'),
                      // Earlier ones stay as they are, but for those nobody has named the key of.
                      ...(carries.size
                          ? [
                                or(
                                    notInArray(fileVersions.nodeId, [...carries]),
                                    isNull(fileVersions.supersededAt),
                                    isNull(fileVersions.keyId),
                                ),
                            ]
                          : []),
                  ),
              )
        : [];
    const list = askedBy && carries.size ? await listVersionOf(tx, askedBy) : 1;
    /* Of a file that has neither past keys nor earlier versions. */
    const nothing = { ...(list === 2 ? { list } : {}), entries: [], open: [], unnamed: [] };
    const history = await historyWork(tx, [...carries], list, changedAlready(nodes));
    const shares = ids.length
        ? await tx
              .select({
                  id: driveShares.id,
                  nodeId: driveShares.nodeId,
                  granteeUserId: driveShares.granteeUserId,
                  granteePublicKey: accountIdentities.encryptionPublicKey,
                  granteeSigningPublicKey: accountIdentities.signingPublicKey,
                  granteeMlDsaPublicKey: accountIdentities.mlDsaPublicKey,
                  granteeKemPublicKey: accountIdentities.kemPublicKey,
                  granteeKeysSignature: accountIdentities.keysSignature,
                  granteeKeyVersion: accountIdentities.keyVersion,
                  granteeIdentityVersion: accountIdentities.version,
                  record: driveShares.record,
                  recordSignature: driveShares.recordSignature,
                  recordMlDsaKey: driveShares.recordMlDsaKey,
              })
              .from(driveShares)
              .innerJoin(accountIdentities, eq(accountIdentities.userId, driveShares.granteeUserId))
              .where(
                  and(
                      inArray(driveShares.nodeId, ids),
                      isNull(driveShares.revokedAt),
                      // A departed member's share is not handed on: unsealed, rotateNodeIn revokes
                      // it; unless it carries a record, which outlives its maker
                      // (docs/family-sharing-design.md, decision 3) and every walk checks.
                      or(
                          isNotNull(driveShares.record),
                          grantedByMember(driveShares.granterUserId, driveShares.workspaceId),
                      ),
                  ),
              )
        : [];
    const links = ids.length
        ? await tx
              .select({
                  id: driveLinks.id,
                  nodeId: driveLinks.nodeId,
                  role: driveLinks.role,
                  hasPassword: driveLinks.hasPassword,
                  secretEnvelope: driveLinks.secretEnvelope,
                  kdfVersion: driveLinks.kdfVersion,
                  generation: driveLinks.generation,
                  writerRecord: driveLinks.writerRecord,
                  writerRecordKeyVersion: driveLinks.writerRecordKeyVersion,
                  signingPublicKey: driveLinkGenerations.signingPublicKey,
                  mlDsaPublicKey: driveLinkGenerations.mlDsaPublicKey,
                  record: driveLinks.record,
                  recordSignature: driveLinks.recordSignature,
                  recordMlDsaKey: driveLinks.recordMlDsaKey,
              })
              .from(driveLinks)
              .leftJoin(
                  driveLinkGenerations,
                  and(
                      eq(driveLinkGenerations.linkId, driveLinks.id),
                      eq(driveLinkGenerations.generation, driveLinks.generation),
                  ),
              )
              .where(
                  and(
                      inArray(driveLinks.nodeId, ids),
                      isNull(driveLinks.revokedAt),
                      or(
                          and(
                              eq(driveLinks.role, 'viewer'),
                              or(
                                  isNotNull(driveLinks.record),
                                  grantedByMember(driveLinks.granterUserId, driveLinks.workspaceId),
                              ),
                          ),
                          carriedEditLinks(linkRoles),
                      ),
                  ),
              )
        : [];
    const recorded = await recordedKeys(tx, shares);
    return page.flatMap<RotationWorkNode>((row) => {
        const node = byId.get(row.id);
        if (!node) return [];
        return [
            {
                ...node,
                depth: row.depth,
                ...(before.has(row.id) ? { nameBefore: before.get(row.id)! } : {}),
                versions: versions
                    .filter((v) => v.nodeId === row.id && v.objectId && v.contentKeyEnvelope)
                    .map((v) => ({
                        id: v.id,
                        objectId: v.objectId!,
                        contentKeyEnvelope: v.contentKeyEnvelope!,
                        contentSuite: v.contentSuite,
                        contentRoot: v.contentRoot,
                        plaintextSize: v.plaintextSize,
                        signer: signerOf(v.signerId),
                        signature: v.signature,
                        originEnvelope: v.originEnvelope,
                        originKeyEnvelope: v.originKeyEnvelope,
                        originSignerId: v.originSignerId,
                        originSignature: v.originSignature,
                        rekeySignature: v.rekeySignature,
                        unopened: v.unopened,
                    })),
                ...(carries.has(row.id) && node.kind === 'file'
                    ? { history: history.get(row.id) ?? nothing }
                    : {}),
                shares: shares
                    .filter((s) => s.nodeId === row.id)
                    .map((s) => {
                        const before = recorded.get(s.id);
                        return before
                            ? {
                                  ...s,
                                  granteePublicKey: before.encryptionPublicKey,
                                  granteeSigningPublicKey: before.signingPublicKey,
                                  granteeMlDsaPublicKey: before.mlDsaPublicKey,
                                  granteeKemPublicKey: before.kemPublicKey,
                                  granteeKeysSignature: before.keysSignature,
                                  granteeKeyVersion: before.keyVersion,
                                  granteeIdentityVersion: before.version,
                              }
                            : s;
                    })
                    .map((s) => ({
                        id: s.id,
                        granteeUserId: s.granteeUserId,
                        granteePublicKey: s.granteePublicKey,
                        granteeSigningPublicKey: s.granteeSigningPublicKey,
                        granteeMlDsaPublicKey: s.granteeMlDsaPublicKey,
                        granteeKemPublicKey: s.granteeKemPublicKey,
                        granteeKeysSignature: s.granteeKeysSignature,
                        granteeKeyVersion: s.granteeKeyVersion,
                        granteeIdentityVersion: s.granteeIdentityVersion,
                        record: recordOf(s),
                    })),
                links: links
                    .filter((l) => l.nodeId === row.id && l.role === 'viewer')
                    .map((l) => ({
                        id: l.id,
                        hasPassword: l.hasPassword,
                        secretEnvelope: l.secretEnvelope,
                        kdfVersion: l.kdfVersion,
                        record: recordOf(l),
                    })),
                ...(knownLinkRoles(linkRoles).includes('editor')
                    ? {
                          editLinks: links
                              .filter((l) => l.nodeId === row.id && l.role === 'editor')
                              .map((l) => ({
                                  id: l.id,
                                  kdfVersion: l.kdfVersion,
                                  generation: l.generation,
                                  writerRecord: l.writerRecord!,
                                  writerRecordKeyVersion: l.writerRecordKeyVersion,
                                  signingPublicKey: l.signingPublicKey!,
                                  mlDsaPublicKey: l.mlDsaPublicKey!,
                                  record: recordOf(l),
                              })),
                      }
                    : {}),
            },
        ];
    });
}

/*
 * A workspace's top-level root as a rotation re-seals it, whether or not a
 * rotation runs: what a group area's roster rotation (route 24, or a family
 * removal) re-keys in its own transaction, read before any Drive rotation
 * exists to list it. Null when the workspace has no root.
 */
export async function rootWorkIn(tx: Tx, workspaceId: string, linkRoles?: readonly string[]) {
    const [root] = await tx
        .select({ id: driveNodes.id })
        .from(driveNodes)
        .where(
            and(
                eq(driveNodes.workspaceId, workspaceId),
                isNull(driveNodes.parentId),
                isNull(driveNodes.purgedAt),
            ),
        );
    if (!root) return null;
    const [node] = await workNodes(tx, [{ id: root.id, depth: 0 }], linkRoles);
    return node ?? null;
}

/*
 * The nodes the rotation still has to visit: the root while its own epoch is
 * below the target, anything else while its own epoch or the parent epoch it
 * is wrapped under is. Breadth first, so a batch's parents come before its
 * children; `after` continues past a node the client could not apply yet.
 */
type RotationWorkInput = {
    workspaceId: string;
    rootId: string;
    targetEpoch: number;
    after?: { depth: number; id: string } | null;
    limit?: number;
    /* The most earlier versions the page may read whole (ROTATION_VERSIONS). */
    versions?: number;
    /* The kinds of link the asking device names (knownLinkRoles). Without them, view links alone. */
    linkRoles?: readonly string[];
    pastKeys?: PastKeys;
    /* Whose device asks: a file's past is told in the version of a list their keys sign (HistoryWork). */
    askedBy?: string;
};
export async function listRotationWork(input: RotationWorkInput) {
    return db.transaction((tx) => rotationWorkIn(tx, input));
}

async function rotationWorkIn(tx: Tx, input: RotationWorkInput) {
    const limit = Math.min(input.limit ?? ROTATION_BATCH, ROTATION_BATCH);
    const after = input.after;
    // A change on something frozen, or in it, has nothing to do, unless it was started for that.
    const running = await activeRotation(tx, input.workspaceId);
    const thawed = running?.nodeId === input.rootId && running.frozen ? input.rootId : null;
    if (await inFrozen(tx, input.rootId, thawed)) return { nodes: [], nextCursor: null };
    // A node made after the rotation began has a fresh key. Wrapped under the current key of a
    // parent already at the target, or of another such node, it was only ever wrapped under
    // keys no one the rotation shut out holds, so that whole fresh subtree is left out: else a
    // writer who kept adding nodes would keep the rotation open. `chain` is the fresh
    // subtree's ids from its top down to the node; `above` is the parent's. Two exceptions:
    // - A node wrapped under a key its parent no longer has (the parent re-keyed since) is not
    //   fresh: it is re-wrapped, or the finish would forget the key that opens it.
    // - An older node in a fresh subtree (moved there, its own created_at and key kept) that
    //   still needs its turn makes the whole fresh subtree above it work, parents first.
    // A new file whose upload hasn't finished (no change_seq) is not in the tree at all: a batch
    // can't name a change of it, so as work it would hold the rotation open until the upload
    // ended, and as an older node under a fresh folder it would make that subtree work. It needs
    // no turn: finishing after its folder's re-key is conflicted (settleCompletion), and it lands
    // only attached under the new key; finishing before, it is published and work like any other.
    const result = await tx.execute<SubtreeRow>(sql`
        with recursive started as (
            select coalesce(
                (select r.started_at from drive_rotations r
                 where r.workspace_id = ${input.workspaceId}
                   and r.node_id = ${input.rootId}
                   and r.finished_at is null),
                'infinity'::timestamptz) as at
        ),
        tree as (
            select id, 0 as depth, key_epoch, parent_key_epoch, null::int as folder_epoch,
                   array[]::uuid[] as chain, array[]::uuid[] as above
            from drive_nodes
            where id = ${input.rootId} and workspace_id = ${input.workspaceId}
            union all
            select n.id, t.depth + 1, n.key_epoch, n.parent_key_epoch, t.key_epoch,
                   case when n.created_at > (select at from started)
                             and n.parent_key_epoch = t.key_epoch
                             and (n.parent_key_epoch >= ${input.targetEpoch}
                                  or cardinality(t.chain) > 0)
                        then t.chain || n.id
                        else array[]::uuid[] end,
                   t.chain
            from drive_nodes n join tree t on n.parent_id = t.id
            where n.purged_at is null and n.change_seq is not null and t.depth < 64
              and not ${isFrozen('n')}
        ),
        reached as (
            select distinct t.above[1] as top from tree t
            where cardinality(t.chain) = 0 and cardinality(t.above) > 0
              and (t.key_epoch < ${input.targetEpoch}
                   or t.parent_key_epoch < ${input.targetEpoch})
        )
        select t.id, t.depth from tree t join drive_nodes n on n.id = t.id
        where n.purged_at is null
          and (n.key_epoch < ${input.targetEpoch}
               or (t.depth > 0 and n.parent_key_epoch < ${input.targetEpoch})
               -- Wrapped under a key its folder doesn't have any more: one given a key again at a
               -- fresh epoch above the target, after a batch wrapped this under the dead one.
               or (t.depth > 0 and n.parent_key_epoch < t.folder_epoch))
          and (cardinality(t.chain) = 0 or t.chain[1] in (select top from reached))
          ${after ? sql`and (t.depth, n.id) > (${after.depth}, ${after.id}::uuid)` : sql``}
        order by t.depth, n.id
        limit ${limit + 1}
    `);
    const page = await withinVersions(
        tx,
        result.rows.slice(0, limit),
        input.versions ?? ROTATION_VERSIONS,
        input.pastKeys,
    );
    const last = page.at(-1);
    const nodes = await workNodes(tx, page, input.linkRoles, input.pastKeys, input.askedBy);
    // Asked for before every batch: the change is being walked (underUnrotatedParent).
    await rotationAsked(tx, input.workspaceId, input.rootId);
    return {
        nodes,
        nextCursor:
            result.rows.length > page.length && last ? { depth: last.depth, id: last.id } : null,
    };
}

/* The files of a page up to the one whose earlier versions go past `most`; the first one always. */
async function withinVersions(tx: Tx, rows: SubtreeRow[], most: number, pastKeys?: PastKeys) {
    if (!rows.length) return rows;
    const ids = rows.map((row) => row.id);
    const read = await countRead(tx, ids, pastKeys ? await changedOf(tx, ids) : null);
    let sum = 0;
    const past = rows.findIndex((row) => (sum += read.get(row.id) ?? 0) > most);
    return past === -1 ? rows : rows.slice(0, Math.max(past, 1));
}

/* A node's name record as it stands, as the one from before a member's batch (prevMetadataEnvelope). */
function nameBefore(node: typeof driveNodes.$inferSelect) {
    return {
        prevMetadataKeyEpoch: node.keyEpoch,
        prevMetadataVersion: node.metadataVersion,
        prevMetadataEnvelope: node.metadataEnvelope,
        prevMetadataSignerId: node.metadataSignerId,
        prevMetadataSignature: node.metadataSignature,
        prevMetadataOriginEnvelope: node.metadataOriginEnvelope,
        prevMetadataOriginKeyEnvelope: node.metadataOriginKeyEnvelope,
        prevMetadataOriginSignerId: node.metadataOriginSignerId,
        prevMetadataOriginSignature: node.metadataOriginSignature,
        prevMetadataRekeySignature: node.metadataRekeySignature,
        prevMetadataUnopened: node.metadataUnopened,
    };
}

/*
 * Those of the items the change on `rootId` covers: one outside it, or frozen, is left out, but for `thawed`, which it
 * was started for. In the order asked, each once.
 */
async function coveredItems(
    tx: Tx,
    input: { workspaceId: string; rootId: string; itemIds: readonly string[] },
    thawed: string | null = null,
) {
    const ids = [...new Set(input.itemIds.map((id) => id.toLowerCase()))];
    const walks = await walkAll(tx, ids);
    const rows: SubtreeRow[] = [];
    for (const id of ids) {
        const chain = walks.get(id) ?? null;
        if (!changeable(chain, input.workspaceId)) continue;
        const inside =
            id === input.rootId || chain.ancestors.some(({ id: above }) => above === input.rootId);
        if (inside && !(await inFrozen(tx, id, thawed))) rows.push({ id, depth: chain.depth });
    }
    return rows;
}
/*
 * Whoever signed what the work of the change that runs has of these items beside their records of now: the name of
 * before it (namesBefore), and the lists of a file's past keys (historyWork).
 */
export async function workSigners(
    tx: Tx,
    input: { workspaceId: string; itemIds: readonly string[] },
) {
    const running = await activeRotation(tx, input.workspaceId);
    if (!running) return [];
    const rows = await coveredItems(
        tx,
        { ...input, rootId: running.nodeId },
        running.frozen ? running.nodeId : null,
    );
    const ids = rows.map(({ id }) => id);
    const names = [...(await namesBefore(tx, ids)).values()];
    return [
        ...names.flatMap(({ signerId, originSignerId }) => [signerId, originSignerId]),
        ...(await listSigners(tx, ids, await changedOf(tx, ids))),
    ];
}

/*
 * Items of a running change as its work has them, whether or not they are work: a folder a member's
 * batch gave a dead key is at the target already, and only its children are.
 */
export async function rotationItems(input: {
    workspaceId: string;
    rootId: string;
    itemIds: readonly string[];
    /* The kinds of link the asking device names (knownLinkRoles). */
    linkRoles?: readonly string[];
    pastKeys?: PastKeys;
    /* As the work's. */
    askedBy?: string;
}) {
    return db.transaction(async (tx) =>
        workNodes(
            tx,
            await coveredItems(tx, input),
            input.linkRoles,
            input.pastKeys,
            input.askedBy,
        ),
    );
}

/*
 * A re-keyed record's part of a rotation (docs/integrity-design.md, "Re-keyed
 * records"): the origin's opening key wrapped under the new node key, and the
 * rotating account's signature over the rekeyed statement. The origin itself
 * is never the client's: the server copies it from the row.
 */
export type RekeyInput = { originKeyEnvelope: Buffer; signature: Buffer };
/*
 * How one record of a rotated node is signed: the re-keyed form (`rekey`),
 * with or without a legacy signature beside it for readers that do not know
 * that form yet, or the legacy signature alone. `dropOrigin` says a legacy
 * re-seal means to drop the origin the row carries (the rotating client found
 * it unbound, or its signer gone); without it such a re-seal is refused, since
 * it is what a client that does not know origins sends.
 */
export type RotatedRecordSignatures = {
    signature: Buffer | null;
    rekey?: RekeyInput | null;
    dropOrigin?: boolean;
};

export type RotatedNodeInput = {
    id: string;
    changeSeq: number;
    /* The parent's current epoch the new envelope is wrapped under. */
    parentKeyEpoch: number;
    keyEnvelope: Buffer;
    /*
     * Absent for a rewrap: a node already at the target moved under a rotated parent keeps its key.
     * A rotated node's re-sealed metadata and versions carry the signatures of the account rotating.
     */
    rotated: {
        /*
         * Null: no key of the item opens the one it has, which goes along as it is, with its writer's
         * signature, and is marked. Only the owner (or a manager) says so of one not marked yet.
         */
        metadataEnvelope: Buffer | null;
        metadataSignature: Buffer | null;
        metadataRekey?: RekeyInput | null;
        metadataDropOrigin?: boolean;
        /*
         * The kept name of this metadata version goes in the place of one that doesn't open: sealed
         * and signed at the next version, as a rename. The owner's (or a manager's) alone to send.
         */
        metadataFromKept?: number | null;
        /*
         * The name a member's batch replaced goes back (kept.ts, keepReplaced), by its metadata
         * version: at the item's present one re-keyed from that record, its writer's still; an earlier
         * one as `metadataFromKept`, where a device found that the one given since opens with none of
         * the item's keys. A manager's alone to send, as `fromReplaced` on a version is.
         */
        metadataFromReplaced?: number | null;
        /* A version without an envelope goes along as it is, as the name does. */
        versions: ({
            id: string;
            contentKeyEnvelope: Buffer | null;
            /* From the record a member's batch replaced, not the one it has. */
            fromReplaced?: boolean;
        } & RotatedRecordSignatures)[];
        /* A file's past keys, in a change that carries them (`ring` in rotateNodeIn); never a folder's. */
        ring?: RingInput | null;
        /* Something carried may open with a kept key that was out of reach: what is kept stays. */
        hold?: boolean;
        /*
         * The item has the target's epoch already, or a later one, with an envelope that opens for
         * nobody (a member's batch gave it, or a move), and gets another key at this fresh epoch,
         * sealed from its previous one or from a kept one.
         */
        againAt?: number | null;
        /*
         * A holder's only: the item's key as it should have been wrapped before, under its folder's
         * key at the epoch it named. A released app wrapped some under the folder's new key with the
         * old one's label; kept as the previous envelope, what is wrapped under the item's old key
         * opens on any device that resumes the walk.
         */
        prevKeyEnvelope?: Buffer;
        /*
         * `prevShareEnvelope`: in a family folder, the node's current key sealed again to the
         * grantee by the walker at the node's current epoch, kept where the walker is not the
         * share's granter (whose own previous envelope the grantee could no longer open).
         */
        shares: { id: string; shareEnvelope: Buffer; prevShareEnvelope?: Buffer | null }[];
        links: { id: string; linkEnvelope: Buffer; secretEnvelope: Buffer }[];
        /*
         * The edit links it sealed again (carriedEditLinks), each for the generation it was handed, with in
         * My files the maker's word for the item's new key (resealIn). Their secret is nowhere under the
         * item's key, so there is none to send: one sent among `links` isn't taken.
         */
        editLinks?: (Resealed & { id: string; generation: number; linkEnvelope: Buffer })[];
        /*
         * Links the device could not re-seal: revoked, since nobody could open them anyway. An edit link
         * only from a device that names the kind.
         */
        unsealableLinks: string[];
        /* The kinds of link the device names: it seals and ends no other (knownLinkRoles). */
        linkRoles?: readonly string[];
    } | null;
};

/*
 * `unsupported`: a record signed in a form the server does not take there (a
 * legacy re-seal of a row that carries an origin, a re-key of a row with
 * nothing to keep, or in a group's area anything that would claim authorship),
 * or a version sealed otherwise than its stored file's suite has it.
 */
export type RotateOutcome =
    | 'ok'
    | 'stale'
    | 'not-found'
    | 'parent-not-ready'
    | 'already'
    | 'bad-signature'
    | 'unsupported'
    /* A group area's top folder, which only its roster re-keys (docs/groups-design.md 2.10). */
    | 'forbidden'
    /* A manager's device is putting something back in this change, which is the managers' until then. */
    | 'repair';

/* A record as the row holds it now: its envelope's signer and signature, and any origin kept. */
type StoredRecord = StoredSignature & {
    /* The kept origin's wrap and the binding its re-keyer (`signerId`) signed: a drop's evidence. */
    originKeyEnvelope?: Buffer | null;
    rekeySignature?: KeptSignature | null;
};
/* What one checked record writes, once its halves are stored: its signer and legacy signature, and its origin columns. */
export type SignedRecord = {
    signature: Checked | null;
    /* Signed as this account's own writing, by the legacy signature alone. */
    own?: true;
    origin: {
        envelope: Buffer;
        /* Null where a link signed it, which its signature names. */
        signerId: string | null;
        signature: KeptSignature;
        keyEnvelope: Buffer;
        rekeySignature: Checked;
    } | null;
    /*
     * The kept origin a legacy re-seal dropped (dropOrigin), recorded whole as evidence, with
     * the envelope the previous re-keyer sealed over it: their statement covers both.
     */
    dropped: {
        envelope: Buffer;
        signerId: string | null;
        signature: KeptSignature;
        keyEnvelope: Buffer;
        rekeySignature: KeptSignature;
        previousRekeyerId: string | null;
        previousEnvelope: Buffer;
    } | null;
};

/* Whether anybody can say whose a signature is: a link's names the link, an account's has its row's column. */
const isNamed = (record: Pick<StoredRecord, 'signerId' | 'signature'>) =>
    !!record.signerId || signedByLink(record.signature);

/*
 * One re-sealed record against the rules (docs/integrity-design.md, "What the
 * server enforces"), before anything is written:
 * - a re-keyed record's origin is the row's: the origin it already carries,
 *   else its current envelope, signer and signature, read under the rotation's
 *   change sequence precondition; never one the client sent. A record with no
 *   signature or no signer has nothing to keep and is refused re-keyed;
 * - the rekeyed statement is built from that origin, the submitted envelope
 *   and wrapped key and the target epoch, and verified under the rotating
 *   account's current key;
 * - a legacy signature beside it holds in any form, but claims authorship
 *   (ordinary or saved) only over the rotating account's own origin, in the
 *   very form that origin is signed in under the rotating account's key (a
 *   re-sealed origin never comes back ordinary), and in a group's area never;
 * - a legacy signature alone, on a row that carries an origin, only with
 *   `dropOrigin` and only re-sealed (decision D9); in a group's area only
 *   re-sealed, and only for a record there is no writer's signature to keep.
 * In every scope a stranger's file, sent through a link (`fromLink`), is refused
 * the ordinary legacy form, which would make it the rotating account's own writing.
 *
 * An account on version 3 keys signs in version 2 (docs/identity-v3-design.md 4): a re-keyed record with that one
 * signature and none beside it, or alone the re-sealed one, where there is nothing to keep or it is dropped. Its
 * own records too, in every scope, so that who wrote a record rests on what they signed and never on a second try.
 * A record that holds a signature of version 2 is kept by everybody. One a link signed is locked again only by
 * version 2, as version 1 has no words for a link: a member on version 2 keys leaves it to somebody on version 3.
 *
 * Outside that scope, and the re-keyed one (rekeyedFor, personal workspaces until native clients read origins),
 * a re-key is refused and the legacy form is taken exactly as before, writing no origin. One that claims as
 * its own what is nobody's is taken too, and counted (overclaimed, below).
 */
export async function checkRotatedRecord(input: {
    stored: StoredRecord;
    sent: RotatedRecordSignatures;
    by: SigningAccount;
    /* A stranger sent it through a link: this version, or the file whose name it is. */
    fromLink?: boolean;
    /* Where every record is re-keyed (rekeyedFor), whoever's it is. */
    inScope: boolean;
    group: boolean;
    /* The record with such an envelope and signature (metadataSigned, versionSigned). */
    record: (envelope: Buffer, signature: Buffer) => SentRecord;
    /* The submitted envelope, and the epoch of the key it is under. */
    envelope: Buffer;
    keyEpoch: number;
    /* What version 1 says of it. */
    rekeyed: (origin: RecordOriginInput) => Buffer;
}): Promise<SignedRecord | 'bad-signature' | 'unsupported'> {
    const { stored, sent, by, group, envelope } = input;
    const legacy =
        sent.signature && (await checkedRecord(by, input.record(envelope, sent.signature)));
    if (sent.signature && !legacy) return 'bad-signature';
    const legacyForm = legacy && legacy.form;
    if (legacyForm === 'ordinary' && input.fromLink) return 'unsupported';
    const writers = stored.originSignature ?? stored.signature;
    if (!by.whole && signedByLink(writers)) return 'unsupported';
    const inVersion2 = [writers, stored.rekeySignature].some(
        (each) => each && recordSignature(each),
    );
    // Whoever's it is, a signature with a named writer is kept there, and nobody's own words stand alone.
    const keeps = group || by.whole !== null || inVersion2;
    // Personal workspaces, for now: what shipped clients write, and nothing that leaves an origin.
    if (!keeps && !input.inScope) {
        if (sent.rekey) return 'unsupported';
        if (!legacy) return 'bad-signature';
        const own = legacyForm === 'ordinary' ? { own: true as const } : {};
        return { signature: legacy, origin: null, dropped: null, ...own };
    }
    const kept =
        stored.originEnvelope && stored.originSignature
            ? {
                  envelope: stored.originEnvelope,
                  signerId: stored.originSignerId,
                  signature: stored.originSignature,
              }
            : null;
    if (sent.rekey) {
        if (sent.dropOrigin || (by.whole && legacy)) return 'unsupported';
        const origin =
            kept ??
            (stored.envelope && stored.signature
                ? {
                      envelope: stored.envelope,
                      signerId: stored.signerId,
                      signature: stored.signature,
                  }
                : null);
        // Unsigned, or its writer no longer named: nothing to keep (decision D6), re-sealed instead.
        if (!origin || !isNamed(origin)) return 'unsupported';
        const { signature } = sent.rekey;
        const full = { ...origin, keyEnvelope: sent.rekey.originKeyEnvelope };
        const rekeySignature = await checkedRekey(
            by,
            input.record(envelope, signature).record,
            () => input.rekeyed({ ...full, signerId: full.signerId! }),
            signature,
            { ...full, keyEpoch: input.keyEpoch },
        );
        if (!rekeySignature) return 'bad-signature';
        if (legacyForm !== null && legacyForm !== 'resealed') {
            if (group || origin.signerId?.toLowerCase() !== by.userId) return 'unsupported';
            // Only the form the rotator's own origin holds in: never more than it signed.
            const own = await checkedRecord(by, input.record(origin.envelope, origin.signature));
            if (own?.form !== legacyForm) return 'unsupported';
        }
        return { signature: legacy, origin: { ...full, rekeySignature }, dropped: null };
    }
    if (!legacy) return 'bad-signature';
    if (kept && (!sent.dropOrigin || legacyForm !== 'resealed')) return 'unsupported';
    if (keeps) {
        if (legacyForm !== 'resealed') return 'unsupported';
        // A signed record with a named writer is kept, never re-signed in the walker's name.
        if (!kept && stored.signature && isNamed(stored)) return 'unsupported';
    }
    return {
        signature: legacy,
        origin: null,
        // The server cannot check binding, so a drop leaves a trace of whose signature went.
        dropped:
            kept &&
            isNamed(kept) &&
            stored.originKeyEnvelope &&
            stored.rekeySignature &&
            stored.envelope
                ? {
                      envelope: kept.envelope,
                      signerId: kept.signerId,
                      signature: kept.signature,
                      keyEnvelope: stored.originKeyEnvelope,
                      rekeySignature: stored.rekeySignature,
                      previousRekeyerId: stored.signerId,
                      previousEnvelope: stored.envelope,
                  }
                : null,
    };
}

/*
 * How many records of one item were signed as this account's own writing although what they are made
 * from is nobody's (drive.ts, vouchedFor): a copy, a move or a rename is refused for it. A key change
 * isn't, since a refused item stops the change for good and leaves what somebody lost still open to
 * them. No released app signs one so. Once the log has shown none for a while, this can refuse too, as
 * it does an account on version 3 keys, whose apps never did.
 */
type Claim = {
    stored: StoredSignature;
    signed: (envelope: Buffer, signature: Buffer) => SentRecord;
};
async function overclaimed(tx: Tx, claims: Claim[], by: SigningAccount) {
    const known: SignerKeys = new Map([[by.userId, { present: by.signingPublicKey }]]);
    let records = 0;
    for (const { stored, signed } of claims)
        if (!(await vouchedFor(tx, stored, signed, known))) records++;
    return records;
}

/*
 * Applies a batch parents first, each node in its own transaction under the
 * workspace lock: the change sequence must be what the client read, the parent
 * must already be at the target (or be the root's outside parent), and the
 * previous envelope is kept for a rotated node until the rotation finishes.
 */
export async function rotateNodes(input: {
    workspaceId: string;
    rootId: string;
    targetEpoch: number;
    /* The account rotating: every re-sealed envelope must carry its signature. */
    userId: string;
    nodes: RotatedNodeInput[];
    /*
     * The roster's own re-key of a group area's root (applyRotation does it in the roster's
     * transaction; tests stand in for it here). The Drive routes never set it, so no batch
     * re-keys or re-wraps a family folder's top folder.
     */
    byRoster?: boolean;
    pastKeys?: PastKeys;
    halves?: RequestHalves;
}) {
    /* `upgraded`: signed in version 1 by an account that has version 3 keys since (UpgradedIdentityError). */
    const results: { id: string; status: RotateOutcome; upgraded?: true }[] = [];
    const fromLink = await broughtByLink(
        db,
        input.nodes.map(({ id }) => id),
    );
    for (const item of input.nodes) {
        try {
            const status = await db.transaction((tx) =>
                rotateNodeIn(tx, input, item, fromLink.has(item.id)),
            );
            results.push({ id: item.id, status });
        } catch (error) {
            // Those before it stand, and the answer has to say so.
            if (!(error instanceof UpgradedIdentityError)) throw error;
            results.push({ id: item.id, status: 'bad-signature', upgraded: true });
        }
    }
    return results;
}

/* Every signature one node of a batch brings. */
const signaturesOf = (rotated: NonNullable<RotatedNodeInput['rotated']>) =>
    [
        rotated.metadataSignature,
        rotated.metadataRekey?.signature,
        ...rotated.versions.flatMap((version) => [version.signature, version.rekey?.signature]),
        ...(rotated.ring?.closes ?? []).map((close) => close.signature),
    ].filter((signature) => !!signature);
/* Those of one node as its columns take them, all its halves stored at once. */
async function signaturesKept(tx: Tx, all: readonly (Checked | null)[]) {
    const checked = all.filter((each) => each !== null);
    const kept = await keepSignatures(tx, checked);
    const columns = new Map(checked.map((each, at) => [each, kept[at]!]));
    return (each: Checked) => columns.get(each)!;
}

/*
 * One node of a rotation batch inside a caller's transaction: what rotateNodes
 * does per node, and what a group area's rotation does for the root in the
 * transaction that bumps the area's key version.
 */
export async function rotateNodeIn(
    tx: Tx,
    input: {
        workspaceId: string;
        rootId: string;
        targetEpoch: number;
        userId: string;
        /* The roster's own re-key of an area root: a hold on the uploader does not apply. */
        byRoster?: boolean;
        /*
         * The change carries a file's past keys and leaves its earlier versions as they are
         * (docs/version-history-design.md 4). Without it every version is sealed again, which no batch
         * may do to a file that has past keys already: it would have to open them first.
         */
        pastKeys?: PastKeys;
        /* The request's, with every record of the node in them that is signed in version 2. */
        halves?: RequestHalves;
        /* What the roster in the same request is signed with (signingAccount). */
        listKey?: Buffer;
    },
    item: RotatedNodeInput,
    /* Whether a link brought it (broughtByLink): settled as the item was made. */
    fromLink: boolean,
): Promise<RotateOutcome> {
    await lockWorkspace(tx, input.workspaceId, input.userId, {
        roster: input.byRoster,
    });
    const rotation = await activeRotation(tx, input.workspaceId);
    if (!rotation || rotation.nodeId !== input.rootId || rotation.targetEpoch !== input.targetEpoch)
        return 'not-found';
    const holder = await isHolder(tx, input.workspaceId, input.userId);
    if (!holder && inRepair(rotation)) return 'repair';
    const [node] = await tx
        .select()
        .from(driveNodes)
        .where(and(eq(driveNodes.id, item.id), eq(driveNodes.workspaceId, input.workspaceId)))
        .for('update');
    if (!node || node.purgedAt) return 'not-found';
    if (node.changeSeq !== item.changeSeq) return 'stale';
    const root = item.id === input.rootId;
    // Whose area this is: a group's takes no rotation that claims authorship (decision D3).
    const [workspace] = await tx
        .select({ ownerKind: workspaces.ownerKind, version: workspaces.workspaceKeyVersion })
        .from(workspaces)
        .where(eq(workspaces.id, input.workspaceId));
    const group = workspace?.ownerKind === 'group';
    // The one switch for where records are re-keyed (personal workspaces wait for native).
    const inScope = rekeyedFor({ ownerKind: group ? 'group' : 'personal' });
    if (!root) {
        const [parent] = await tx
            .select({ keyEpoch: driveNodes.keyEpoch })
            .from(driveNodes)
            .where(eq(driveNodes.id, node.parentId!));
        if (!parent || parent.keyEpoch < input.targetEpoch) return 'parent-not-ready';
        if (parent.keyEpoch !== item.parentKeyEpoch) return 'stale';
    } else if (!node.parentId) {
        // A group area's root is re-keyed or re-wrapped only by the roster that commits to its
        // key (applyRotation, docs/groups-design.md 2.10), never by a Drive batch, even during
        // the walk that roster started: its epoch and its area version are different counters,
        // so no "already" check below can tell a re-wrap of it apart.
        if (group && !input.byRoster) return 'forbidden';
        // Wrapped under the area's key at its current version: only a roster moves that version
        // (applyRotation bumps it first).
        if (group && item.parentKeyEpoch !== workspace.version) return 'stale';
    } else if (node.parentId) {
        const [parent] = await tx
            .select({ keyEpoch: driveNodes.keyEpoch })
            .from(driveNodes)
            .where(eq(driveNodes.id, node.parentId));
        if (!parent || parent.keyEpoch !== item.parentKeyEpoch) return 'stale';
    }
    // Frozen since the work was read, or in something that is: its keys stay as they are.
    if (await inFrozen(tx, item.id, root && rotation.frozen ? item.id : null)) return 'stale';
    const again = item.rotated?.againAt ?? null;
    if (again !== null) {
        const [counter] = await tx
            .select({ seq: workspaces.keyEpochSeq })
            .from(workspaces)
            .where(eq(workspaces.id, input.workspaceId));
        // Only from a key that is held beside the one it has: the previous, or a kept one of its epoch
        // (made since the change began, and moved with noise). And only where anyone but the owner
        // sends batches.
        if (
            !holder ||
            !group ||
            node.keyEpoch < input.targetEpoch ||
            !(node.prevKeyEnvelope || (await hasKeptKey(tx, item.id)))
        )
            return 'unsupported';
        if (again <= node.keyEpoch || again > counter!.seq) return 'stale';
    }
    /* The epoch its new key has: the target, but for one whose key at the target is dead. */
    const epoch = again ?? input.targetEpoch;
    const rewrap = again === null && node.keyEpoch >= input.targetEpoch;
    if (rewrap !== (item.rotated === null)) return 'stale';
    if (rewrap && node.parentKeyEpoch >= input.targetEpoch) return 'already';
    const now = new Date();
    const above = async () =>
        ((await walk(tx, item.id))?.ancestors ?? []).map((ancestor) => ancestor.id);
    if (rewrap) {
        const changeSeq = await nextChangeSeq(tx, input.workspaceId);
        // As a move's: the same key by its epoch, and nobody here can tell whether it is.
        if (!holder)
            await keepKey(tx, {
                workspaceId: input.workspaceId,
                nodeId: item.id,
                writer: input.userId,
                seen: true,
                above: await above(),
                changeSeq,
                always: true,
            });
        await tx
            .update(driveNodes)
            .set({
                keyEnvelope: item.keyEnvelope,
                parentKeyEpoch: item.parentKeyEpoch,
                // A new change sequence so devices sync, but not a new updated time:
                // rotating keys is not a change anyone made to the item.
                changeSeq,
            })
            .where(eq(driveNodes.id, item.id));
        await rotationLanded(tx, input.workspaceId, rotation);
        return 'ok';
    }
    const rotated = item.rotated!;
    // A file's past goes along or it has none: nothing here is half of each. One with a past key is
    // refused to an app that doesn't know them, which would seal versions it can't open. One that does
    // read the work as the server was set then: it reads it again.
    const past = node.kind === 'file' && (await hasPastKeys(tx, item.id));
    const carries =
        node.kind === 'file' && (input.pastKeys === 'every' || (input.pastKeys === 'held' && past));
    const ring = rotated.ring ?? null;
    if ((ring !== null) !== carries)
        return input.pastKeys && node.kind === 'file' ? 'stale' : 'unsupported';
    if (past && !carries) return 'unsupported';
    // Exactly the node's ready versions (the present one, where its past keys go along, and any earlier one whose
    // record goes back), each once, as the work listed them: one left out would stay sealed under the old key,
    // which nobody can reach once the rotation finishes, and one that is not ready (discarded since the read, which
    // does not move the node's change sequence) cannot be stored. Either way the client re-reads.
    const goesBack = rotated.versions
        .filter((sent) => sent.fromReplaced && sent.contentKeyEnvelope)
        .map((sent) => sent.id);
    const ready = await tx
        .select({
            id: fileVersions.id,
            supersededAt: fileVersions.supersededAt,
            objectId: fileVersions.objectId,
            contentSuite: driveObjects.contentSuite,
            contentRoot: driveObjects.contentRoot,
            envelope: fileVersions.contentKeyEnvelope,
            signerId: fileVersions.signerId,
            signature: fileVersions.signature,
            originEnvelope: fileVersions.originEnvelope,
            originSignerId: fileVersions.originSignerId,
            originSignature: fileVersions.originSignature,
            originKeyEnvelope: fileVersions.originKeyEnvelope,
            rekeySignature: fileVersions.rekeySignature,
            unopened: fileVersions.unopened,
            droppedSignerId: fileVersions.droppedSignerId,
            originDroppedBy: fileVersions.originDroppedBy,
            writerLink: fileVersions.writerLink,
        })
        .from(fileVersions)
        .innerJoin(driveObjects, eq(driveObjects.id, fileVersions.objectId))
        .where(
            and(
                eq(fileVersions.nodeId, item.id),
                eq(fileVersions.status, 'ready'),
                ...(ring
                    ? [or(isNull(fileVersions.supersededAt), inArray(fileVersions.id, goesBack))]
                    : []),
            ),
        );
    const submitted = new Set(rotated.versions.map((v) => v.id));
    if (
        submitted.size !== rotated.versions.length ||
        submitted.size !== ready.length ||
        ready.some((row) => !submitted.has(row.id))
    )
        return 'stale';
    // Sealed for keys that somebody has replaced since by upgrading: read and sealed again. Left to
    // the share's own row below, the share would end with nobody having asked for it.
    const sealed = rotated.shares.filter((share) =>
        SHARE_ENVELOPE_LENGTHS.includes(share.shareEnvelope.length),
    );
    const held = sealed.length
        ? await tx
              .select({
                  id: driveShares.id,
                  granteeUserId: driveShares.granteeUserId,
                  record: driveShares.record,
              })
              .from(driveShares)
              .where(
                  and(
                      inArray(
                          driveShares.id,
                          sealed.map((share) => share.id),
                      ),
                      eq(driveShares.nodeId, item.id),
                      isNull(driveShares.revokedAt),
                  ),
              )
        : [];
    const grantees = new Map(held.map((row) => [row.id, row.granteeUserId]));
    const recorded = await recordedKeys(tx, held);
    const forms = sealed.flatMap((share) => {
        const granteeUserId = grantees.get(share.id);
        if (!granteeUserId) return [];
        // A family's share, sealed to the keys its record names (recordedKeys).
        const granteeVersion = recorded.get(share.id)?.version;
        return [share.shareEnvelope, share.prevShareEnvelope].flatMap((shareEnvelope) =>
            shareEnvelope && SHARE_ENVELOPE_LENGTHS.includes(shareEnvelope.length)
                ? [{ granteeUserId, shareEnvelope, granteeVersion }]
                : [],
        );
    });
    if (!(await shareFormsHold(tx, input.userId, forms))) return 'stale';
    const by = await signingAccount(
        tx,
        input.userId,
        signaturesOf(rotated),
        input.halves,
        input.listKey,
    );
    if (!by) return 'bad-signature';
    // Every record is checked before anything is written. Signed over what is stored: the
    // node's kind and unchanged metadata version, each version's own object and suite, and
    // the epoch the rotation moves the node to.
    const nameCarried = rotated.metadataEnvelope === null;
    if (
        !holder &&
        (rotated.hold ||
            rotated.metadataFromKept ||
            rotated.metadataFromReplaced ||
            rotated.versions.some((sent) => sent.fromReplaced) ||
            (nameCarried && !node.metadataUnopened) ||
            rotated.versions.some(
                (sent) =>
                    sent.contentKeyEnvelope === null &&
                    !ready.find((row) => row.id === sent.id)!.unopened,
            ))
    )
        return 'unsupported';
    const newName = rotated.metadataEnvelope ?? node.metadataEnvelope!;
    /* The records a member's batch replaced that this one puts back: what it is checked against, as the row's own would be. */
    const putsBack =
        rotated.metadataFromReplaced || rotated.versions.some((sent) => sent.fromReplaced);
    const replaced = putsBack
        ? await tx.select().from(driveReplacedParts).where(eq(driveReplacedParts.nodeId, item.id))
        : [];
    const nameBack = rotated.metadataFromReplaced
        ? replaced.find((part) => part.metadataVersion === rotated.metadataFromReplaced)
        : null;
    if (nameBack === undefined || nameBack?.unopened) return 'stale';
    if (nameBack && (nameCarried || rotated.metadataFromKept)) return 'unsupported';
    /* A kept name at an earlier version goes back as a rename, in the sender's words. */
    const renames =
        !!rotated.metadataFromKept ||
        (nameBack !== null && nameBack.metadataVersion !== node.metadataVersion);
    let metadata: SignedRecord | 'bad-signature' | 'unsupported';
    /* What is signed as this account's own writing, and what each was made from. */
    const claims: Claim[] = [];
    const nameAt = (metadataVersion: number) => (envelope: Buffer, signature: Buffer) =>
        metadataSigned(input.workspaceId, item.id, node.kind, metadataVersion, {
            metadataEnvelope: envelope,
            metadataSignature: signature,
        });
    if (nameCarried) metadata = { signature: null, origin: null, dropped: null };
    else if (renames) {
        // As renameNode takes a name, at the next version and in the sender's own words.
        const [from] = rotated.metadataFromKept
            ? await tx
                  .select({
                      metadataVersion: driveKeptNames.metadataVersion,
                      signerId: driveKeptNames.metadataSignerId,
                      envelope: driveKeptNames.metadataEnvelope,
                      signature: driveKeptNames.metadataSignature,
                      originSignerId: driveKeptNames.metadataOriginSignerId,
                      originEnvelope: driveKeptNames.metadataOriginEnvelope,
                      originSignature: driveKeptNames.metadataOriginSignature,
                  })
                  .from(driveKeptNames)
                  .where(
                      and(
                          eq(driveKeptNames.nodeId, item.id),
                          eq(driveKeptNames.metadataVersion, rotated.metadataFromKept),
                          eq(driveKeptNames.keyEpoch, node.keyEpoch),
                          eq(driveKeptNames.unopened, false),
                      ),
                  )
            : [nameBack];
        if (!from) return 'stale';
        const { metadataSignature: sent } = rotated;
        const signature =
            sent && (await checkedRecord(by, nameAt(node.metadataVersion + 1)(newName, sent)));
        if (!signature) return 'bad-signature';
        if (signature.form === 'ordinary') {
            if (fromLink) return 'unsupported';
            const claim = { stored: from, signed: nameAt(from.metadataVersion!) };
            // A name nobody can be named for isn't theirs either, as with any record here (checkRotatedRecord).
            const theirs = from.originSignature
                ? { signerId: from.originSignerId, signature: from.originSignature }
                : from;
            if (by.whole && !(isNamed(theirs) && (await vouchedFor(tx, from, claim.signed))))
                return 'unsupported';
            claims.push(claim);
        }
        metadata = { signature, origin: null, dropped: null };
    } else {
        const check = (stored: Parameters<typeof checkRotatedRecord>[0]['stored']) =>
            checkRotatedRecord({
                stored,
                sent: {
                    signature: rotated.metadataSignature,
                    rekey: rotated.metadataRekey,
                    dropOrigin: rotated.metadataDropOrigin,
                },
                by,
                fromLink,
                inScope,
                group,
                record: nameAt(node.metadataVersion),
                envelope: newName,
                keyEpoch: epoch,
                rekeyed: (origin) =>
                    metadataRekeyedStatement(
                        {
                            workspaceId: input.workspaceId,
                            nodeId: item.id,
                            kind: node.kind,
                            metadataVersion: node.metadataVersion,
                            metadataEnvelope: newName,
                            keyEpoch: epoch,
                        },
                        origin,
                    ),
            });
        const present = {
            envelope: node.metadataEnvelope,
            signerId: node.metadataSignerId,
            signature: node.metadataSignature,
            originEnvelope: node.metadataOriginEnvelope,
            originSignerId: node.metadataOriginSignerId,
            originSignature: node.metadataOriginSignature,
            originKeyEnvelope: node.metadataOriginKeyEnvelope,
            rekeySignature: node.metadataRekeySignature,
        };
        metadata = await check(nameBack ?? present);
        // Given a key again: re-sealed, it may be from the name her batch replaced.
        if (
            typeof metadata === 'string' &&
            again !== null &&
            !nameBack &&
            node.prevMetadataEnvelope &&
            node.prevMetadataKeyEpoch === node.prevKeyEpoch &&
            node.prevMetadataVersion === node.metadataVersion
        )
            metadata = await check({
                envelope: node.prevMetadataEnvelope,
                signerId: node.prevMetadataSignerId,
                signature: node.prevMetadataSignature,
                originEnvelope: node.prevMetadataOriginEnvelope,
                originSignerId: node.prevMetadataOriginSignerId,
                originSignature: node.prevMetadataOriginSignature,
                originKeyEnvelope: node.prevMetadataOriginKeyEnvelope,
                rekeySignature: node.prevMetadataRekeySignature,
            });
    }
    if (typeof metadata === 'string') return metadata;
    if (metadata.own)
        claims.push({
            stored: {
                signerId: node.metadataSignerId,
                envelope: node.metadataEnvelope,
                signature: node.metadataSignature,
                originSignerId: node.metadataOriginSignerId,
                originEnvelope: node.metadataOriginEnvelope,
                originSignature: node.metadataOriginSignature,
            },
            signed: nameAt(node.metadataVersion),
        });
    const versions: {
        id: string;
        contentKeyEnvelope: Buffer;
        signed: SignedRecord;
        row: (typeof ready)[number];
        undropped: boolean;
    }[] = [];
    const carried: string[] = [];
    for (const version of rotated.versions) {
        const row = ready.find((v) => v.id === version.id)!;
        const { contentKeyEnvelope } = version;
        if (contentKeyEnvelope === null) {
            carried.push(version.id);
            continue;
        }
        // Its length goes with the stored file's suite, as in a copy, a restore and a take-in.
        if (contentKeyEnvelope.length !== envelopeLengthFor(row.contentSuite)) return 'unsupported';
        const fields = {
            workspaceId: input.workspaceId,
            nodeId: item.id,
            versionId: version.id,
            objectId: row.objectId!,
            contentSuite: row.contentSuite,
            contentKeyEnvelope,
        };
        const back = version.fromReplaced
            ? replaced.find((part) => part.versionId === version.id)
            : null;
        if (back === undefined || back?.unopened) return 'stale';
        const record = (envelope: Buffer, signature: Buffer) =>
            versionSigned({
                ...fields,
                contentRoot: row.contentRoot,
                contentKeyEnvelope: envelope,
                signature,
            });
        const signed = await checkRotatedRecord({
            stored: back ?? row,
            sent: version,
            by,
            fromLink: row.writerLink !== null,
            inScope,
            group,
            record,
            envelope: contentKeyEnvelope,
            keyEpoch: epoch,
            rekeyed: (origin) => versionRekeyedStatement({ ...fields, keyEpoch: epoch }, origin),
        });
        if (typeof signed === 'string') return signed;
        if (signed.own) claims.push({ stored: row, signed: record });
        versions.push({
            id: version.id,
            contentKeyEnvelope,
            signed,
            row,
            // The record it is from still has its writer's: what is noted of a drop since is over.
            undropped: !!back?.originEnvelope && signed.origin !== null,
        });
    }
    const plan = ring
        ? await planRing(tx, {
              workspaceId: input.workspaceId,
              nodeId: item.id,
              keyEpoch: node.keyEpoch,
              ring,
              signer: by,
              holder,
              sealed: ready.flatMap((row) => (row.supersededAt ? [row.id] : [])),
              since: again === null ? null : node.prevKeyEpoch,
          })
        : null;
    if (typeof plan === 'string') return plan;
    const records = await overclaimed(tx, claims, by);
    // Without ids: how many, and never whose or of what.
    if (records)
        log.warn({
            message: 'A key change signed what is nobody’s as written by its account',
            keyChange: { records },
        });
    // Nothing refuses the node from here on: a refusal that commits would leave halves without their record.
    const kept = await signaturesKept(tx, [
        ...[metadata, ...versions.map(({ signed }) => signed)].flatMap(({ signature, origin }) => [
            signature,
            origin && origin.rekeySignature,
        ]),
        ...(plan ? [...plan.closes.values()].map(({ signature }) => signature) : []),
    ]);
    /*
     * New keys for an item whose family share ended (family-shares.ts, rekeyDue): no longer due.
     * Only here, once every check passed: a refused node is answered and its transaction
     * committed (rotateNodes), and the item must stay due for the next walk.
     */
    await tx
        .delete(familyRekeysDue)
        .where(
            and(
                eq(familyRekeysDue.workspaceId, input.workspaceId),
                eq(familyRekeysDue.nodeId, item.id),
            ),
        );
    const changeSeq = await nextChangeSeq(tx, input.workspaceId);
    // Before anything of the item is overwritten. The top folder's key is its member list's to check.
    const nameOnly = renames && nameBack !== null;
    const compared = group && !input.byRoster && !holder;
    if (compared || (group && !input.byRoster && nameOnly))
        await keepReplaced(tx, {
            workspaceId: input.workspaceId,
            nodeId: item.id,
            writer: input.userId,
            changeSeq,
            above,
            nameOnly,
            ring: plan && { entries: replacedEntries(plan) },
        });
    if (plan && compared) await keepReplacedHistory(tx, item.id, plan);
    if (carries) await carriesPastKeys(tx);
    await tx
        .update(driveNodes)
        .set({
            // The first rotation of this node keeps its old envelope; a re-rotation
            // within the same run (never expected) would keep the oldest one.
            prevKeyEnvelope:
                node.prevKeyEnvelope ??
                (holder ? rotated.prevKeyEnvelope : undefined) ??
                node.keyEnvelope,
            // A member's batch gives a key nobody else can check: the name from before goes beside
            // the envelope from before, for a freeze to put back (freezeNodeIn).
            ...(group && !holder && !node.prevKeyEnvelope ? nameBefore(node) : {}),
            prevKeyEpoch: node.prevKeyEpoch ?? node.keyEpoch,
            prevParentKeyEpoch: node.prevParentKeyEpoch ?? node.parentKeyEpoch,
            keyEnvelope: item.keyEnvelope,
            keyEpoch: epoch,
            parentKeyEpoch: item.parentKeyEpoch,
            ...(nameCarried
                ? // As it stands, its writer's and not this account's.
                  { metadataUnopened: true }
                : {
                      ...NO_METADATA_ORIGIN,
                      metadataEnvelope: rotated.metadataEnvelope!,
                      metadataVersion: node.metadataVersion + (renames ? 1 : 0),
                      // The account rotating sealed the envelope: the re-keyer, whatever else it signed.
                      metadataSignerId: input.userId,
                      metadataSignature: metadata.signature && kept(metadata.signature),
                      metadataOriginEnvelope: metadata.origin?.envelope ?? null,
                      metadataOriginKeyEnvelope: metadata.origin?.keyEnvelope ?? null,
                      metadataOriginSignerId: metadata.origin?.signerId ?? null,
                      metadataOriginSignature: metadata.origin?.signature ?? null,
                      metadataRekeySignature:
                          metadata.origin && kept(metadata.origin.rekeySignature),
                  }),
            ...(nameBack?.originEnvelope && metadata.origin
                ? { metadataDroppedSignerId: null, metadataOriginDroppedBy: null }
                : {}),
            // A drop's trace stays with the record until it is purged: the first one counts.
            ...(metadata.dropped && !node.metadataOriginDroppedBy
                ? {
                      metadataDroppedSignerId: metadata.dropped.signerId,
                      metadataOriginDroppedBy: input.userId,
                  }
                : {}),
            changeSeq,
        })
        .where(eq(driveNodes.id, item.id));
    if (carried.length)
        await tx
            .update(fileVersions)
            // Under a key nobody knows: not the one it was named with.
            .set({ unopened: true, ...(ring ? { keyId: null, keyEpoch: null } : {}) })
            .where(and(inArray(fileVersions.id, carried), eq(fileVersions.nodeId, item.id)));
    for (const version of versions)
        await tx
            .update(fileVersions)
            .set({
                unopened: false,
                contentKeyEnvelope: version.contentKeyEnvelope,
                keyId: ring?.keyId ?? null,
                keyEpoch: ring ? epoch : null,
                signerId: input.userId,
                signature: version.signed.signature && kept(version.signed.signature),
                originEnvelope: version.signed.origin?.envelope ?? null,
                originKeyEnvelope: version.signed.origin?.keyEnvelope ?? null,
                originSignerId: version.signed.origin?.signerId ?? null,
                originSignature: version.signed.origin?.signature ?? null,
                rekeySignature: version.signed.origin && kept(version.signed.origin.rekeySignature),
                ...(version.undropped ? { droppedSignerId: null, originDroppedBy: null } : {}),
                ...(version.signed.dropped && !version.row.originDroppedBy
                    ? {
                          droppedSignerId: version.signed.dropped.signerId,
                          originDroppedBy: input.userId,
                      }
                    : {}),
            })
            .where(and(eq(fileVersions.id, version.id), eq(fileVersions.nodeId, item.id)));
    if (plan)
        await writeRing(
            tx,
            {
                workspaceId: input.workspaceId,
                nodeId: item.id,
                epoch,
                signerId: input.userId,
                waits: compared,
            },
            plan,
            kept,
        );
    await dropKeptNames(tx, item.id, rotated.hold || plan?.incomplete);
    // Every drop, as evidence that outlives the record: whose signature, which, who, when, and
    // every field of the previous re-keyer's statement that this rotation overwrites or a purge
    // takes (the envelope they sealed, its epoch, the node's kind or the version's object and
    // suite), so the row alone rebuilds that statement (docs/integrity-design.md).
    const drops = [
        ...(metadata.dropped
            ? [
                  {
                      dropped: metadata.dropped,
                      metadataVersion: node.metadataVersion,
                      nodeKind: node.kind,
                      versionId: null,
                      objectId: null,
                      contentSuite: null,
                      contentRoot: null,
                  },
              ]
            : []),
        ...versions.flatMap((version) =>
            version.signed.dropped
                ? [
                      {
                          dropped: version.signed.dropped,
                          metadataVersion: null,
                          nodeKind: null,
                          versionId: version.id,
                          objectId: version.row.objectId,
                          contentSuite: version.row.contentSuite,
                          contentRoot: version.row.contentRoot,
                      },
                  ]
                : [],
        ),
    ];
    if (drops.length)
        await tx.insert(driveOriginDrops).values(
            drops.map((drop) => ({
                workspaceId: input.workspaceId,
                nodeId: item.id,
                metadataVersion: drop.metadataVersion,
                versionId: drop.versionId,
                originSignerId: drop.dropped.signerId,
                originEnvelope: drop.dropped.envelope,
                originSignature: drop.dropped.signature,
                originKeyEnvelope: drop.dropped.keyEnvelope,
                previousRekeySignature: drop.dropped.rekeySignature,
                previousRekeyerId: drop.dropped.previousRekeyerId,
                previousEnvelope: drop.dropped.previousEnvelope,
                previousKeyEpoch: node.keyEpoch,
                nodeKind: drop.nodeKind,
                objectId: drop.objectId,
                contentSuite: drop.contentSuite,
                contentRoot: drop.contentRoot,
                droppedBy: input.userId,
                targetEpoch: epoch,
            })),
        );
    /*
     * Only suites 4 and 5 are written; anything else is left unsealed and revoked below. In a family folder
     * a share to the walker is left too: they open the item as a member, and the walker becomes
     * every share's granter, which no share to oneself may have (drive_shares_not_self), so
     * sealing it would roll the whole node back. One made before they joined ends here.
     */
    for (const share of sealed) {
        // The walker's own previous envelope, sealed at the node's current epoch: taken only in
        // suite 4 or 5 and only where the share's row stands at that epoch (what it was sealed for).
        const resealed =
            share.prevShareEnvelope &&
            SHARE_ENVELOPE_LENGTHS.includes(share.prevShareEnvelope.length)
                ? share.prevShareEnvelope
                : null;
        const theirs = resealed
            ? sql`when ${driveShares.keyEpoch} = ${node.keyEpoch} then ${resealed}::bytea`
            : sql``;
        const theirsEpoch = resealed
            ? sql`when ${driveShares.keyEpoch} = ${node.keyEpoch} then ${driveShares.keyEpoch}`
            : sql``;
        await tx
            .update(driveShares)
            .set(
                group
                    ? {
                          // In a family folder the walker seals it, under their own keys
                          // (docs/family-sharing-design.md 3): the grantee opens it as theirs.
                          // The previous envelope is kept where the walker sealed it; where
                          // another member did, the walker's re-seal of the node's current key
                          // takes its place (else none), so what is still under that key stays
                          // open to the grantee until the walk finishes.
                          prevShareEnvelope: sql`case when ${driveShares.granterUserId} = ${input.userId} then coalesce(${driveShares.prevShareEnvelope}, ${driveShares.shareEnvelope}) ${theirs} end`,
                          prevKeyEpoch: sql`case when ${driveShares.granterUserId} = ${input.userId} then coalesce(${driveShares.prevKeyEpoch}, ${driveShares.keyEpoch}) ${theirsEpoch} end`,
                          // The batch with the dead key left nothing that opens it: the one from before
                          // that is this account's, at that epoch.
                          ...(again === null || !node.prevKeyEnvelope
                              ? {}
                              : {
                                    prevShareEnvelope: resealed,
                                    prevKeyEpoch: resealed && node.prevKeyEpoch,
                                }),
                          granterUserId: input.userId,
                          formerSealerId: null,
                          shareEnvelope: share.shareEnvelope,
                          keyEpoch: epoch,
                          updatedAt: now,
                      }
                    : {
                          prevShareEnvelope: sql`coalesce(${driveShares.prevShareEnvelope}, ${driveShares.shareEnvelope})`,
                          prevKeyEpoch: sql`coalesce(${driveShares.prevKeyEpoch}, ${driveShares.keyEpoch})`,
                          shareEnvelope: share.shareEnvelope,
                          keyEpoch: epoch,
                          updatedAt: now,
                      },
            )
            .where(
                and(
                    eq(driveShares.id, share.id),
                    eq(driveShares.nodeId, item.id),
                    isNull(driveShares.revokedAt),
                    ...(group ? [ne(driveShares.granteeUserId, input.userId)] : []),
                    or(
                        isNotNull(driveShares.record),
                        grantedByMember(driveShares.granterUserId, driveShares.workspaceId),
                    ),
                ),
            );
    }
    // An edit link is sealed again, or ended, by a device that names the kind; from any other it is passed over.
    const editLink = carriedEditLinks(rotated.linkRoles);
    for (const link of rotated.links)
        await tx
            .update(driveLinks)
            .set({
                linkEnvelope: link.linkEnvelope,
                secretEnvelope: link.secretEnvelope,
                keyEpoch: epoch,
                kdfVersion: LINK_KDF_VERSION,
            })
            .where(
                and(
                    eq(driveLinks.id, link.id),
                    eq(driveLinks.nodeId, item.id),
                    eq(driveLinks.role, 'viewer'),
                    isNull(driveLinks.revokedAt),
                    or(
                        isNotNull(driveLinks.record),
                        grantedByMember(driveLinks.granterUserId, driveLinks.workspaceId),
                    ),
                ),
            );
    // One at another generation by now, or sent without what has to go with it, is left as one the device
    // said nothing of.
    for (const link of rotated.editLinks ?? []) {
        const [row] = await tx
            .select({ id: driveLinks.id, generation: driveLinks.generation })
            .from(driveLinks)
            .where(
                and(
                    eq(driveLinks.id, link.id),
                    eq(driveLinks.nodeId, item.id),
                    eq(driveLinks.generation, link.generation),
                    editLink,
                    isNull(driveLinks.revokedAt),
                ),
            )
            .for('update');
        const at = { nodeId: item.id, keyEpoch: epoch, behind: true };
        if (row) await resealIn(tx, input.workspaceId, input.userId, { ...row, ...at }, link);
    }
    if (rotated.unsealableLinks.length)
        await tx
            .update(driveLinks)
            .set({ revokedAt: now })
            .where(
                and(
                    inArray(driveLinks.id, rotated.unsealableLinks),
                    eq(driveLinks.nodeId, item.id),
                    or(eq(driveLinks.role, 'viewer'), editLink),
                    isNull(driveLinks.revokedAt),
                ),
            );
    // Anything still sealed under the old key that the client did not re-seal is dead: revoke it. An
    // edit link waits there instead, for a device that knows the kind and can open it.
    await tx
        .update(driveShares)
        .set({ revokedAt: now, updatedAt: now })
        .where(
            and(
                eq(driveShares.nodeId, item.id),
                isNull(driveShares.revokedAt),
                sql`${driveShares.keyEpoch} < ${epoch}`,
            ),
        );
    await tx
        .update(driveLinks)
        .set({ revokedAt: now })
        .where(
            and(
                eq(driveLinks.nodeId, item.id),
                eq(driveLinks.role, 'viewer'),
                isNull(driveLinks.revokedAt),
                sql`${driveLinks.keyEpoch} < ${epoch}`,
            ),
        );
    await rotationLanded(tx, input.workspaceId, rotation);
    return 'ok';
}

export type FreezeOutcome = 'ok' | 'stale' | 'not-found' | 'parent-not-ready' | 'forbidden';
export type Frozen = { id: string; status: FreezeOutcome; changeSeq?: number };

/*
 * Sets aside items whose key opens under nothing, so the change closes around them (kept.ts, isFrozen;
 * docs/drive-design.md, "Items that don't open in a key change"). The server can't tell that it doesn't
 * open: it takes the word of the owner's device (a manager's), which had every kept key to try, for the
 * item as it is (`changeSeq`), in a folder that has its new key. Nothing is lost if that was wrong. Every
 * envelope it has is kept with the path above it, so that the keys it may open under are there for later.
 */
export async function freezeNodes(input: {
    workspaceId: string;
    rootId: string;
    targetEpoch: number;
    userId: string;
    nodes: readonly { id: string; changeSeq: number }[];
}) {
    const results: Frozen[] = [];
    for (const { id, changeSeq } of input.nodes)
        results.push({
            id,
            ...(await db.transaction((tx) => freezeNodeIn(tx, input, id, changeSeq))),
        });
    return results;
}
async function freezeNodeIn(
    tx: Tx,
    input: { workspaceId: string; rootId: string; targetEpoch: number; userId: string },
    nodeId: string,
    seen: number,
): Promise<{ status: FreezeOutcome; changeSeq?: number }> {
    const { workspaceId, rootId, targetEpoch, userId } = input;
    await lockWorkspace(tx, workspaceId, userId);
    const rotation = await activeRotation(tx, workspaceId);
    const as = (status: FreezeOutcome) => ({ status });
    if (!rotation || rotation.nodeId !== rootId || rotation.targetEpoch !== targetEpoch)
        return as('not-found');
    if (!(await isHolder(tx, workspaceId, userId))) return as('forbidden');
    const chain = await walk(tx, nodeId);
    const root = nodeId === rootId;
    if (
        !changeable(chain, workspaceId) ||
        !(root || chain.ancestors.some((ancestor) => ancestor.id === rootId))
    )
        return as('not-found');
    // Nothing is above a top folder to set it aside from; a family's is its member list's to re-key.
    if (chain.node.parent_id === null) return as('forbidden');
    if (Number(chain.node.change_seq) !== seen) return as('stale');
    if (!root && chain.ancestors.at(-1)!.keyEpoch < targetEpoch) return as('parent-not-ready');
    if (await inFrozen(tx, nodeId, nodeId)) return as('stale');
    // Started for a frozen item that turned out not to open after all: it goes on as it was.
    if (root && rotation.frozen)
        await tx
            .update(driveRotations)
            .set({ frozen: false })
            .where(eq(driveRotations.id, rotation.id));
    if (await inFrozen(tx, nodeId)) return { status: 'ok', changeSeq: seen };
    const changeSeq = await nextChangeSeq(tx, workspaceId);
    /*
     * One this change gave a key already, which opens for nobody (a member's batch in a family): its
     * envelope from before goes back, and is what is frozen. Else the finish would clear it with the
     * other previous envelopes, and with it the only key to what is inside.
     */
    const [before] = await tx.select().from(driveNodes).where(eq(driveNodes.id, nodeId));
    if (before!.prevKeyEnvelope) {
        await carriesPastKeys(tx);
        /*
         * The one it had from this change stays as a step, with the path above it: a cut look freezes
         * without being sure, and it may have been good. Then what was made in the folder since is
         * under that key alone, and names it. Never a kept key of the folder's own: every app refuses
         * a page with one from a later epoch than its item's.
         */
        const above = chain.ancestors.map((ancestor) => ancestor.id);
        await keepSteps(tx, workspaceId, nodeId, above);
        await tx
            .insert(driveKeptSteps)
            .values({
                workspaceId,
                nodeId,
                keyEpoch: before!.keyEpoch,
                keyEnvelope: before!.keyEnvelope!,
                parentId: before!.parentId,
                parentKeyEpoch: before!.parentKeyEpoch,
                previous: false,
            })
            .onConflictDoNothing();
        /*
         * With the name it had, where a member's batch replaced that too: in its place, if nothing was
         * written over it since. Else the present name stays, and the one from before is kept beside
         * it, for a look to choose: a later rename may be someone's honest one, and its only copy.
         */
        const theirs = before!.prevMetadataKeyEpoch === before!.prevKeyEpoch;
        const saved =
            theirs && before!.prevMetadataEnvelope
                ? {
                      metadataEnvelope: before!.prevMetadataEnvelope,
                      metadataSignerId: before!.prevMetadataSignerId,
                      metadataSignature: before!.prevMetadataSignature,
                      metadataOriginEnvelope: before!.prevMetadataOriginEnvelope,
                      metadataOriginKeyEnvelope: before!.prevMetadataOriginKeyEnvelope,
                      metadataOriginSignerId: before!.prevMetadataOriginSignerId,
                      metadataOriginSignature: before!.prevMetadataOriginSignature,
                      metadataRekeySignature: before!.prevMetadataRekeySignature,
                  }
                : null;
        const inPlace = saved !== null && before!.prevMetadataVersion === before!.metadataVersion;
        await tx
            .update(driveNodes)
            .set({
                keyEnvelope: before!.prevKeyEnvelope,
                keyEpoch: before!.prevKeyEpoch!,
                parentKeyEpoch: before!.prevParentKeyEpoch!,
                prevKeyEnvelope: null,
                prevKeyEpoch: null,
                prevParentKeyEpoch: null,
                ...(inPlace ? { ...saved, metadataUnopened: false } : {}),
                ...NO_NAME_BEFORE,
            })
            .where(eq(driveNodes.id, nodeId));
        await previousEntriesBack(tx, nodeId, before!.prevKeyEpoch!);
        // And a share's, sealed under the same key: every app opens the item's own row with the present
        // one. A batch keeps one its own sender sealed, so it opens under the sharer the row names.
        await tx
            .update(driveShares)
            .set({
                shareEnvelope: sql`${driveShares.prevShareEnvelope}`,
                keyEpoch: before!.prevKeyEpoch!,
                prevShareEnvelope: null,
                prevKeyEpoch: null,
                updatedAt: new Date(),
            })
            .where(
                and(
                    eq(driveShares.nodeId, nodeId),
                    isNull(driveShares.revokedAt),
                    eq(driveShares.prevKeyEpoch, before!.prevKeyEpoch!),
                    ofServedLength(driveShares.prevShareEnvelope),
                ),
            );
        // Apart, as a name that went back changes the envelope, which clears the mark by itself.
        if (inPlace && before!.prevMetadataUnopened)
            await tx
                .update(driveNodes)
                .set({ metadataUnopened: true })
                .where(eq(driveNodes.id, nodeId));
        if (saved && !inPlace) {
            const kept = {
                workspaceId,
                keyEpoch: before!.prevKeyEpoch!,
                ...saved,
                metadataEnvelope: saved.metadataEnvelope!,
                byOther: true,
                unopened: before!.prevMetadataUnopened ?? false,
            };
            // One kept at that version already was kept at the dead key's epoch, where no key opens it.
            await tx
                .insert(driveKeptNames)
                .values({ nodeId, metadataVersion: before!.prevMetadataVersion!, ...kept })
                .onConflictDoUpdate({
                    target: [driveKeptNames.nodeId, driveKeptNames.metadataVersion],
                    set: kept,
                    setWhere: sql`${driveKeptNames.keyEpoch} <> ${before!.prevKeyEpoch!}`,
                });
        }
    }
    await keepSteps(
        tx,
        workspaceId,
        nodeId,
        chain.ancestors.map((ancestor) => ancestor.id),
    );
    const [node] = await tx.select().from(driveNodes).where(eq(driveNodes.id, nodeId));
    await tx.insert(driveKeptKeys).values({
        nodeId,
        replacedSeq: changeSeq,
        workspaceId,
        keyEnvelope: node!.keyEnvelope!,
        keyEpoch: node!.keyEpoch,
        parentId: node!.parentId!,
        parentKeyEpoch: node!.parentKeyEpoch,
        replacedBy: null,
        byOther: false,
        repaired: false,
        frozen: true,
    });
    await tx.update(driveNodes).set({ changeSeq }).where(eq(driveNodes.id, nodeId));
    return { status: 'ok', changeSeq };
}

/*
 * Finishes when nothing is left to visit: previous envelopes and grants go,
 * the row is closed. Returns false while work remains.
 */
export async function finishRotation(input: {
    workspaceId: string;
    rootId: string;
    targetEpoch: number;
}) {
    const remaining = await listRotationWork({ ...input, limit: 1 });
    if (remaining.nodes.length) return false;
    return db.transaction(async (tx) => {
        await lockWorkspace(tx, input.workspaceId);
        const rotation = await activeRotation(tx, input.workspaceId);
        if (!rotation || rotation.nodeId !== input.rootId) return false;
        // Again under the workspace's lock, which every rotation batch takes: a batch from a page
        // read earlier may have re-keyed a fresh folder since the check above, making what hangs
        // under it work, and clearing the previous keys now would lose the key that opens it.
        if ((await rotationWorkIn(tx, { ...input, limit: 1 })).nodes.length) return false;
        // Started on or in something frozen, it had nothing to do, and clears nothing either: what
        // is kept there is a thaw's to start from.
        const all = (await inFrozen(tx, input.rootId))
            ? []
            : (await subtree(tx, input.rootId)).map((row) => row.id);
        /*
         * What is frozen, and all in it, keeps its previous envelopes: it was no work, and one in it
         * this change gave a key that opens for nobody may open by nothing else. A thaw starts from them.
         */
        const spared = await tx.execute<{ id: string }>(sql`
            with recursive down as (
                select n.id from drive_nodes n where n.id = any(${uuids(all)}) and ${isFrozen('n')}
                union
                select c.id from drive_nodes c join down on c.parent_id = down.id
            )
            select id from down`);
        const frozen = new Set(spared.rows.map((row) => row.id));
        const ids = all.filter((id) => !frozen.has(id));
        for (let at = 0; at < ids.length; at += 1000) {
            const slice = ids.slice(at, at + 1000);
            await tx
                .update(driveNodes)
                .set({
                    prevKeyEnvelope: null,
                    prevKeyEpoch: null,
                    prevParentKeyEpoch: null,
                    ...NO_NAME_BEFORE,
                })
                .where(inArray(driveNodes.id, slice));
            await tx
                .update(driveShares)
                .set({ prevShareEnvelope: null, prevKeyEpoch: null })
                .where(inArray(driveShares.nodeId, slice));
            await dropPreviousEntries(tx, slice);
            await dropReplacedKeys(tx, input.workspaceId, slice);
        }
        await tx
            .update(driveRotations)
            .set({ finishedAt: new Date() })
            .where(eq(driveRotations.id, rotation.id));
        return true;
    });
}
