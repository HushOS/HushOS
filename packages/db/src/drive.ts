import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { log, sanitizeFailure } from '@hushos/logging';
import {
    and,
    asc,
    count,
    desc,
    eq,
    gt,
    inArray,
    isNotNull,
    isNull,
    lte,
    lt,
    ne,
    not,
    notExists,
    notInArray,
    or,
    type SQL,
    sql,
} from 'drizzle-orm';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';
import { dropSentFiles, endAddLinks, holdsAddLinks } from './add-links-end';
import { copyWhenRetired, publishedWhenRetired } from './retire-objects';
import { db } from './client';
import { grantedByMember, holdsWorkspace } from './membership';
import {
    asked,
    FilesWaitingError,
    hasWaitingIn,
    lookAtFolders,
    lookAtTrash,
    settle,
    type WaitingTold,
    withWaiting,
} from './waiting';
import {
    checkShareRecord,
    familySharing,
    inFamily,
    isRekeyDue,
    linkMaker,
    makerOf,
    mayEnd,
    rekeyDue,
    topFolders,
    type ShareRecordInput,
} from './family-shares';
import { SIGNED_CONTENT_SUITE } from '@hushos/crypto/content-v4';
import { linkEnds } from '@hushos/crypto/identity-links';
import { madeWith, nothingMade, type Made } from '@hushos/crypto/made';
import { SIZES } from '@hushos/crypto/sizes';
import { mayDelete } from './deletes';
import {
    adoptEarlier,
    clock,
    countEarlier,
    earlierVersions,
    isEarlier,
    keepsMore,
    markReplaced,
    MAX_EARLIER_VERSIONS,
    newVersion,
    pastCount,
    toCompare,
    type Saver,
} from './earlier-versions';
import {
    dropHistory,
    dropUnusedKeys,
    grouped,
    hasPastKeys,
    isPastKey,
    pastKeysOf,
} from './history';
import {
    dropKept,
    dropReplaced,
    hasReplacedIn,
    inFrozen,
    isFrozen,
    isHolder,
    keepKey,
    keepName,
    maySaveFrom,
    NO_JIT,
    uuids,
    withReplaced,
} from './kept';
export { MAX_KEPT_BY_OTHERS } from './kept';
import { insertObject } from './object-ids';
import {
    dropHashes,
    isSigned,
    keepBytes,
    takeParts,
    uploadedBytes,
    type SentParts,
} from './upload-parts';
import { signedAndOver } from './unfinished-uploads';
import {
    checkRecords,
    keepSignatures,
    listVersionOf,
    NeedsIdentityV3Error,
    recordSignature,
    signingIdentity,
    type CheckedRecord,
    type KeptSignature,
    type RequestHalves,
    type SentRecord,
} from './record-signatures';
import { heldObjectCondition } from './reports';
import { settlingPool, storageFigures, type StorageFigures } from './pool';
import { identityV3 } from '@hushos/env/identity-v3';
import { versionsEnv } from '@hushos/env/versions';
import { admit, noRoomToRestore, withRoom } from './version-space';
import { driftOf } from './counted';
import { staysOf } from './version-stays';
import { openShareCursor, sealShareCursor } from './share-cursor';
import {
    metadataSigned as metadataSignedStatement,
    signedForm,
    storedBytes,
    versionSigned as versionSignedStatement,
    type SignedStatement,
} from './signatures';
import {
    accountIdentities,
    accountIdentityHistory,
    driveAddLinks,
    driveKeptNames,
    driveFormerSealers,
    driveLinks,
    driveNodes,
    driveObjectDeletions,
    driveObjectHashes,
    driveObjects,
    driveRotations,
    driveShareEvents,
    driveSentFiles,
    driveShares,
    driveSweeps,
    driveUploads,
    fileVersions,
    groupHolds,
    groupMemberships,
    groups,
    personalWorkspaces,
    users,
    workspaceKeys,
    workspaceStorage,
    workspaces,
    workspaceDocuments,
} from './schema';
import type { PartCheck, UploadRefusal } from './schema/drive';
import { bytes, oneOf } from './schema/bytes';

/*
 * The Drive tree, as docs/drive-design.md fixes it. Every write is one
 * transaction that first locks the workspace row, which serialises writes within a
 * workspace; that lock is what makes the cycle and depth checks sound. It takes one
 * `change_seq` for each node it changes, and none when it changes none (an upload
 * begun or aborted, an earlier version discarded, a write refused): a client tells
 * its own changes from other devices' by the numbers its replies name, so a number
 * no node carries would read as a change it was never told of. Every operation reads a fixed number of rows
 * whatever the size of the tree: the ancestor walk is capped, listings are paged,
 * and nothing here fans out over a subtree.
 *
 * Results are discriminated by `status`; the API layer turns them into HTTP
 * codes and messages. Envelopes are opaque Buffers here.
 */

export type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/* Thrown to undo a transaction whose result is a refusal; carries the result out. */
class Refusal extends Error {
    constructor(readonly result: unknown) {
        super('refused');
    }
}

/*
 * What failed once a transaction's work was done and its commit was on its way, with what the work came to:
 * the database may have committed that, and only the answer was lost. Anything thrown before was rolled back.
 */
const atCommit = new WeakMap<object, unknown>();
/* Whether this failure may have left behind what `wrote` says a result stands for: a refusal wrote no such thing. */
export const mayHaveCommitted = <T>(error: unknown, wrote: (result: T) => boolean) =>
    typeof error === 'object' &&
    error !== null &&
    atCommit.has(error) &&
    wrote(atCommit.get(error) as T);
/* A transaction whose failure can be asked about so. For one that a caller has to clear up after. */
export async function transact<T>(work: (tx: Tx) => Promise<T>): Promise<T> {
    const done: T[] = [];
    try {
        return await db.transaction(async (tx) => {
            const result = await work(tx);
            done.push(result);
            return result;
        });
    } catch (error) {
        if (done.length && typeof error === 'object' && error !== null)
            atCommit.set(error, done[0]);
        throw error;
    }
}

/*
 * A transaction that commits only the outcomes named in `keep`; any other
 * result is returned with every write before it undone. For writes that can
 * be refused partway (an id already taken, a later folder in a batch), where a
 * plain return would commit what came before: a storage reservation, a node
 * with no version, the first folders of a batch that "lands whole or not at all".
 */
export function transactionKeeping<T extends { status: string }>(
    keep: readonly T['status'][],
    work: (tx: Tx) => Promise<T>,
) {
    return transactionWhere<T>((status) => keep.includes(status), work);
}
/* The same, committing every outcome but those named: for work whose refusals mostly let go of something. */
function transactionUndoing<T extends { status: string }>(
    undo: readonly T['status'][],
    work: (tx: Tx) => Promise<T>,
) {
    return transactionWhere<T>((status) => !undo.includes(status), work);
}
async function transactionWhere<T extends { status: string }>(
    commits: (status: T['status']) => boolean,
    work: (tx: Tx) => Promise<T>,
): Promise<T> {
    try {
        return await transact(async (tx) => {
            const result = await work(tx);
            if (!commits(result.status)) throw new Refusal(result);
            return result;
        });
    } catch (error) {
        if (error instanceof Refusal) return error.result as T;
        throw error;
    }
}

export const MAX_DEPTH = 64;
export const WALK_CAP = 128;
export const PAGE_SIZE = 500;

export type NodeKind = 'folder' | 'file';

type ChainRow = {
    id: string;
    parent_id: string | null;
    workspace_id: string;
    kind: NodeKind;
    key_epoch: number;
    trashed_at: Date | null;
    purged_at: Date | null;
    removed_at: Date | null;
    height_bound: number;
    change_seq: string | null;
    depth: number;
};

export type Ancestor = { id: string; parentId: string | null; keyEpoch: number };

export type Walk = {
    node: ChainRow;
    /* Root first, ending with the node's parent; empty for the root. */
    ancestors: Ancestor[];
    depth: number; // the root is 0
    trashed: boolean; // the node or any ancestor
    /* The ancestors with a trashed_at of their own, root first; the node is not among them. */
    trashedAncestors: string[];
    purged: boolean;
    /* An operator removed it, or a folder above it (removeNodesIn). */
    removed: boolean;
    rootId: string;
};

/*
 * One recursive query from a node up to the root, capped at WALK_CAP rows. A
 * chain that does not reach a root inside the cap is treated as not found: no
 * legal tree is that deep, so it is corruption, not a limit anyone can hit.
 */
export async function walk(tx: Tx, nodeId: string): Promise<Walk | null> {
    const result = await tx.execute<ChainRow>(sql`
        with recursive chain as (
            select id, parent_id, workspace_id, kind, key_epoch, trashed_at, purged_at,
                   removed_at, height_bound, change_seq, 1 as depth
            from drive_nodes where id = ${nodeId}
            union all
            select n.id, n.parent_id, n.workspace_id, n.kind, n.key_epoch, n.trashed_at,
                   n.purged_at, n.removed_at, n.height_bound, n.change_seq, c.depth + 1
            from drive_nodes n join chain c on n.id = c.parent_id
            where c.depth < ${WALK_CAP}
        )
        select * from chain order by depth
    `);
    return chainWalk(result.rows);
}

/*
 * walk for many nodes in one recursive query, seeded with all of them: one
 * statement however many there are, where a walk each would cost a round trip
 * each. Every id comes back, null where walk would give null.
 */
export async function walkAll(tx: Tx, nodeIds: string[]): Promise<Map<string, Walk | null>> {
    const result = await tx.execute<ChainRow & { origin: string }>(sql`
        with recursive chain as (
            select id as origin, id, parent_id, workspace_id, kind, key_epoch, trashed_at,
                   purged_at, removed_at, height_bound, change_seq, 1 as depth
            from drive_nodes where id = any(string_to_array(${nodeIds.join(',')}, ',')::uuid[])
            union all
            select c.origin, n.id, n.parent_id, n.workspace_id, n.kind, n.key_epoch,
                   n.trashed_at, n.purged_at, n.removed_at, n.height_bound, n.change_seq,
                   c.depth + 1
            from drive_nodes n join chain c on n.id = c.parent_id
            where c.depth < ${WALK_CAP}
        )
        select * from chain order by origin, depth
    `);
    const chains = new Map<string, ChainRow[]>();
    for (const { origin, ...row } of result.rows) {
        const chain = chains.get(origin);
        if (chain) chain.push(row);
        else chains.set(origin, [row]);
    }
    return new Map(nodeIds.map((id) => [id, chainWalk(chains.get(id.toLowerCase()) ?? [])]));
}

/* A walk from its chain's rows, the node first and the root last. */
function chainWalk(rows: ChainRow[]): Walk | null {
    const node = rows[0];
    const top = rows.at(-1);
    if (!node || !top || top.parent_id !== null) return null;
    const ancestors = rows
        .slice(1)
        .reverse()
        .map((row) => ({ id: row.id, parentId: row.parent_id, keyEpoch: row.key_epoch }));
    return {
        node,
        ancestors,
        depth: rows.length - 1,
        trashed: rows.some((row) => row.trashed_at !== null),
        trashedAncestors: rows
            .slice(1)
            .filter((row) => row.trashed_at !== null)
            .map((row) => row.id)
            .reverse(),
        purged: rows.some((row) => row.purged_at !== null),
        removed: rows.some((row) => row.removed_at !== null),
        rootId: top.id,
    };
}

/*
 * Whether a node someone names by id is there for them to change: in this workspace, not
 * purged, and published. The file a first upload will make has no change number until the
 * upload finishes, and nobody is told of it. A write to it would give it one: every device
 * would hear of the file, and cancelling the upload removes the row with no tombstone to
 * take it back (dropUnseenNode). Finishing, attaching and cancelling an upload go by the
 * upload, and don't ask this.
 */
export function changeable(chain: Walk | null, workspaceId: string): chain is Walk {
    return (
        chain !== null &&
        chain.node.workspace_id === workspaceId &&
        !chain.purged &&
        chain.node.change_seq !== null
    );
}

/*
 * A move across a share boundary: shares above the old parent but not the
 * new one see the node leave; shares above the new parent but not the old
 * one see it enter. A share on the moved node itself is on both sides.
 */
async function recordShareEvents(
    tx: Tx,
    changeSeq: number,
    nodeId: string,
    fromChain: string[],
    toChain: string[],
) {
    const ids = [...new Set([...fromChain, ...toChain])];
    if (!ids.length) return;
    const shares = await tx
        .select({ id: driveShares.id, nodeId: driveShares.nodeId })
        .from(driveShares)
        .where(and(inArray(driveShares.nodeId, ids), isNull(driveShares.revokedAt)));
    const from = new Set(fromChain);
    const to = new Set(toChain);
    const events = shares.flatMap((share) => {
        const before = from.has(share.nodeId);
        const after = to.has(share.nodeId);
        if (before === after) return [];
        return [
            {
                shareId: share.id,
                changeSeq,
                nodeId,
                kind: before ? ('left' as const) : ('entered' as const),
            },
        ];
    });
    if (events.length) await tx.insert(driveShareEvents).values(events);
}

/*
 * Whether a rotation still runs. A repair (`repairUntil`) whose time is past with nothing re-keyed ended
 * by itself: what it was to put back may open for nobody else, so that only a manager's device could
 * walk it, and it would hold up every later change. startRotationIn stamps it as the next one starts.
 */
export const rotationRuns = () => sql`(
    ${driveRotations.finishedAt} is null
    and (${driveRotations.repairUntil} is null or ${driveRotations.repairUntil} > ${new Date()}
         or exists (select 1 from drive_nodes top where top.id = ${driveRotations.nodeId}
                    and top.key_epoch >= ${driveRotations.targetEpoch})))`;

/* The rotation running in a workspace, if any. */
export async function activeRotation(tx: Tx | typeof db, workspaceId: string) {
    const [row] = await tx
        .select({
            id: driveRotations.id,
            nodeId: driveRotations.nodeId,
            targetEpoch: driveRotations.targetEpoch,
            walkedAt: driveRotations.walkedAt,
            frozen: driveRotations.frozen,
            repairUntil: driveRotations.repairUntil,
            startedAt: driveRotations.startedAt,
        })
        .from(driveRotations)
        .where(and(eq(driveRotations.workspaceId, workspaceId), rotationRuns()));
    return row ?? null;
}

/*
 * How long a key change counts as being walked after it started, a batch of it landed, or a device
 * asked for its work. A walk asks before each batch and seals the batch in seconds. One that stopped
 * (a device gone, an item that never opens) holds nothing up once that time is past, and is asked for
 * again by whichever device resumes it.
 */
export const ROTATION_WALKED_MS = 10 * 60_000;
/*
 * How many asks since the start or the last landed batch move `walked_at`. A walk stuck on an item
 * that never opens asks again at every opening of the app and lands nothing: its asks stop holding
 * anything up after these. A walk whose last ask led to a batch asks with the count at zero.
 */
export const ROTATION_WALK_ASKS = 3;
/* An ask moves `walked_at` no more often than this: the row it locks is held only to the commit. */
const ROTATION_ASK_STAMP_MS = 30_000;

/* A device asked for a key change's work. Last in the ask's transaction, so the row is locked briefly. */
export async function rotationAsked(tx: Tx, workspaceId: string, rootId: string) {
    const now = new Date();
    const stale = new Date(now.getTime() - ROTATION_ASK_STAMP_MS);
    await tx
        .update(driveRotations)
        .set({
            walkAsks: sql`least(${driveRotations.walkAsks} + 1, 32767)`,
            walkedAt: sql`case when ${driveRotations.walkAsks} < ${ROTATION_WALK_ASKS}
                                and ${driveRotations.walkedAt} < ${stale}
                           then ${now}::timestamptz else ${driveRotations.walkedAt} end`,
        })
        .where(rotationOf(workspaceId, rootId));
}
/*
 * How long a repair (driveRotations, `repairUntil`) is the managers' after it started or a batch of it
 * landed. Asks don't move it: a device that lands nothing keeps nobody waiting longer. Nor do batches
 * past an hour from its start: from then on it is anybody's, whatever still lands.
 */
export const REPAIR_MS = 10 * 60_000;
export const REPAIR_MOST_MS = 60 * 60_000;
export const inRepair = (rotation: { repairUntil: Date | null }) =>
    rotation.repairUntil !== null && rotation.repairUntil.getTime() > Date.now();

/* A batch of a key change landed: it is being walked, and asks count from here. */
export async function rotationLanded(
    tx: Tx,
    workspaceId: string,
    rotation: { nodeId: string; startedAt: Date; repairUntil: Date | null },
) {
    const most = rotation.startedAt.getTime() + REPAIR_MOST_MS;
    const repair = inRepair(rotation)
        ? { repairUntil: new Date(Math.min(Date.now() + REPAIR_MS, most)) }
        : {};
    await tx
        .update(driveRotations)
        .set({ walkedAt: new Date(), walkAsks: 0, ...repair })
        .where(rotationOf(workspaceId, rotation.nodeId));
}
const rotationOf = (workspaceId: string, rootId: string) =>
    and(
        eq(driveRotations.workspaceId, workspaceId),
        eq(driveRotations.nodeId, rootId),
        isNull(driveRotations.finishedAt),
    );

/*
 * While a rotation runs: whether `parent` (or, for a new version, the file
 * itself) is inside the run's subtree and not re-keyed yet (its key epoch below
 * the target). Refused as `rotating`: the client waits for the walk and tries
 * again.
 *
 * In a group area always: a node made there, or moved there, would be wrapped
 * under a key a removed member holds, and the walk only re-wraps a node already
 * at the target, never re-keys it, so that key would stay theirs for good
 * (docs/groups-server.md 8, "Uploads wait").
 *
 * In a personal workspace only while the change is being walked (`walkedByNow`):
 * the device walking it holds the folder's new key before the server has it, and
 * a client that wraps or seals with that key under the old epoch's number makes
 * something no other device opens. A change nobody walks holds nothing up.
 */
export async function underUnrotatedParent(tx: Tx, workspaceId: string, parent: Walk) {
    const rotation = await activeRotation(tx, workspaceId);
    if (!rotation) return false;
    const inside =
        parent.node.id === rotation.nodeId ||
        parent.ancestors.some((ancestor) => ancestor.id === rotation.nodeId);
    if (!inside) return false;
    if (parent.node.key_epoch >= rotation.targetEpoch) {
        // The change's own top, re-keyed: its parent is outside, and its envelope never names the target.
        if (parent.node.id === rotation.nodeId) return false;
        // At the target but still wrapped under its parent's old key (made under an unreached
        // folder before this rule, or by a server that did not keep it): not reached either.
        // A top folder is wrapped under its area's key version, which is no node epoch.
        if (parent.node.parent_id === null) return false;
        const [row] = await tx
            .select({ parentKeyEpoch: driveNodes.parentKeyEpoch })
            .from(driveNodes)
            .where(eq(driveNodes.id, parent.node.id));
        if (!row || row.parentKeyEpoch >= rotation.targetEpoch) return false;
    }
    const [workspace] = await tx
        .select({ ownerKind: workspaces.ownerKind })
        .from(workspaces)
        .where(eq(workspaces.id, workspaceId));
    return workspace?.ownerKind === 'group' || walkedByNow(rotation);
}
const walkedByNow = (rotation: { walkedAt: Date }) =>
    Date.now() - rotation.walkedAt.getTime() < ROTATION_WALKED_MS;

/*
 * Whether a running rotation keeps a node from a new parent: it has reached the
 * node (one still carrying its previous envelope), or the node would leave its
 * subtree, or `destination` is not re-keyed yet (underUnrotatedParent). What is
 * in a node the rotation has reached, and is not re-keyed itself, opens only
 * through that previous envelope, which is bound to the old parent; and out of
 * the subtree it is no work any more, so the rotation would finish without it
 * and none of it would open again. Asked by every write that changes a
 * parent: a move, and a restore to the top folder.
 *
 * In a family folder it also keeps the folders above what it re-keys where they are, but for whoever
 * manages the family: what is inside is wrapped under a path that opens from the top, and noise over
 * a wrap of it would hold the rotation up, while the rotation holds up the new keys that mend it.
 */
async function heldByRotation(
    tx: Tx,
    workspaceId: string,
    node: Walk,
    destination: Walk,
    writer: string | undefined,
) {
    const rotation = await activeRotation(tx, workspaceId);
    if (!rotation) return false;
    const [self] = await tx
        .select({ prev: driveNodes.prevKeyEnvelope })
        .from(driveNodes)
        .where(eq(driveNodes.id, node.node.id));
    const inside = (walked: Walk) =>
        walked.node.id === rotation.nodeId ||
        walked.ancestors.some((ancestor) => ancestor.id === rotation.nodeId);
    if (self?.prev || (inside(node) && !inside(destination))) return true;
    if (await aboveRotation(tx, workspaceId, node, rotation.nodeId, writer)) return true;
    return underUnrotatedParent(tx, workspaceId, destination);
}

async function aboveRotation(
    tx: Tx,
    workspaceId: string,
    node: Walk,
    rootId: string,
    writer: string | undefined,
) {
    const root = await walk(tx, rootId);
    if (!root?.ancestors.some((ancestor) => ancestor.id === node.node.id)) return false;
    const [workspace] = await tx
        .select({ ownerKind: workspaces.ownerKind })
        .from(workspaces)
        .where(eq(workspaces.id, workspaceId));
    return workspace?.ownerKind === 'group' && !(await isHolder(tx, workspaceId, writer ?? null));
}

/*
 * Locks the workspace row until the transaction ends, as taking a change number does, without taking
 * one: for a write that may change no node, or finds out only later. With the writer named, a group
 * area also checks, under that lock, that they may still write there (requireStillWriter). Returns
 * the last number taken.
 */
export async function lockWorkspace(
    tx: Tx,
    workspaceId: string,
    writer?: string,
    /* A roster's own Drive writes (its area rotations): membership checked, holds not. */
    options: { roster?: boolean } = {},
) {
    const [row] = await tx
        .select({ changeSeq: workspaces.changeSeq, groupId: workspaces.groupId })
        .from(workspaces)
        .where(eq(workspaces.id, workspaceId))
        // The lock an update of the counter takes, so the two always queue on each other.
        .for('no key update');
    if (!row) throw new Error('Workspace not found.');
    // A personal workspace (no group) needs nothing more.
    if (writer) await requireStillWriter(tx, workspaceId, writer, row.groupId, options);
    return row.changeSeq;
}

/*
 * Locks the workspace row (lockWorkspace) and takes the next change number, for the one node this
 * transaction then changes. A transaction that may still refuse must undo it (transactionKeeping),
 * or take it only once it no longer can.
 */
export async function nextChangeSeq(tx: Tx, workspaceId: string, writer?: string) {
    const [row] = await tx
        .update(workspaces)
        .set({ changeSeq: sql`${workspaces.changeSeq} + 1` })
        .where(eq(workspaces.id, workspaceId))
        .returning({ changeSeq: workspaces.changeSeq, groupId: workspaces.groupId });
    if (!row) throw new Error('Workspace not found.');
    if (writer) await requireStillWriter(tx, workspaceId, writer, row.groupId);
    return row.changeSeq;
}

/*
 * Whether the account may start a subtree rotation here: anyone who owns a
 * personal workspace; in a group area only an active `members` holder, since
 * a group's area keys move only through its rosters (docs/groups-server.md
 * 8), and a rotation someone else started and left would otherwise stall
 * every roster that rotates the area.
 */
export async function mayStartRotation(userId: string, workspaceId: string, nodeId?: string) {
    const [row] = await db
        .select({
            ownerKind: workspaces.ownerKind,
            roles: groupMemberships.roles,
            state: groupMemberships.state,
        })
        .from(workspaces)
        .leftJoin(
            groupMemberships,
            and(
                eq(groupMemberships.groupId, workspaces.groupId),
                eq(groupMemberships.userId, userId),
            ),
        )
        .where(eq(workspaces.id, workspaceId));
    if (!row) return false;
    if (row.ownerKind === 'personal') return true;
    if (row.state !== 'active') return false;
    // Any member re-keys an item whose family share ended (family-shares.ts, rekeyDue): the
    // device that ended it starts the key change, as Stop sharing does in My files.
    if (nodeId !== undefined && (await isRekeyDue(workspaceId, nodeId))) return true;
    return (row.roles ?? []).includes('members');
}

/*
 * Whether the account may rename this workspace's top folder: anyone in a personal workspace
 * (its owner, or an editor the server already let in); in a group area only an active
 * `members` holder, as only they make and delete family folders.
 */
async function mayNameTop(tx: Tx, workspaceId: string, userId: string) {
    const [row] = await tx
        .select({
            ownerKind: workspaces.ownerKind,
            roles: groupMemberships.roles,
            state: groupMemberships.state,
        })
        .from(workspaces)
        .leftJoin(
            groupMemberships,
            and(
                eq(groupMemberships.groupId, workspaces.groupId),
                eq(groupMemberships.userId, userId),
            ),
        )
        .where(eq(workspaces.id, workspaceId));
    if (!row) return false;
    if (row.ownerKind === 'personal') return true;
    return row.state === 'active' && (row.roles ?? []).includes('members');
}

/*
 * Whether `nodeId` is the root of a group area (a family folder's top folder):
 * its key changes only with a roster rotation, which commits to it
 * (docs/groups-design.md 2.10), never with a Drive rotation started there.
 */
export async function isGroupAreaRoot(workspaceId: string, nodeId: string) {
    const [row] = await db
        .select({ id: driveNodes.id })
        .from(driveNodes)
        .innerJoin(workspaces, eq(workspaces.id, driveNodes.workspaceId))
        .where(
            and(
                eq(driveNodes.id, nodeId),
                eq(driveNodes.workspaceId, workspaceId),
                isNull(driveNodes.parentId),
                eq(workspaces.ownerKind, 'group'),
            ),
        );
    return row !== undefined;
}

/*
 * A write in a group area its writer may no longer make: their access ended after the
 * Drive domain checked it (`ended`), or a holder holds them ahead of a removal (`held`).
 */
export class AccessEndedError extends Error {
    constructor(readonly reason: 'ended' | 'held' = 'ended') {
        super(reason === 'held' ? 'Writes here are paused.' : 'Access to this workspace ended.');
        this.name = 'AccessEndedError';
    }
}

/*
 * Inside a Drive write, after the workspace row is locked: in a group area,
 * the writer must still be a member (membership.ts) or hold a live editor
 * share there. The Drive domain checked access before the write's
 * transaction; a departure takes the same row lock (lockAreas) and revokes
 * the person's key and shares to them in one transaction, so this check,
 * under the lock, sees it either fully or not at all. Without it a removal
 * committing in between would let one write (a share or link that escapes the
 * revocation, say) land after it. A writer a holder holds ahead of their
 * removal (group_holds) is refused too, so they cannot keep moving the area's
 * epochs past the remover's rotation. Personal workspaces take nothing more.
 */
export async function requireStillWriter(
    tx: Tx,
    workspaceId: string,
    writer: string,
    /* The area's group, when the caller already holds the workspace row locked (null: personal). */
    locked?: string | null,
    /*
     * A roster's own writes skip the hold: holders are equal peers who race on rosters, and a
     * target who holds their remover must not be able to block the removal's rotation.
     */
    options: { roster?: boolean } = {},
) {
    let groupId = locked;
    if (groupId === undefined) {
        // A personal workspace takes no lock and no wait here: only its owner writes there.
        const [kind] = await tx
            .select({ groupId: workspaces.groupId })
            .from(workspaces)
            .where(eq(workspaces.id, workspaceId));
        if (!kind?.groupId) return;
        // A group area's row under a share lock, which a departure's lock on it waits for.
        await tx
            .select({ id: workspaces.id })
            .from(workspaces)
            .where(eq(workspaces.id, workspaceId))
            .for('share');
        groupId = kind.groupId;
    }
    if (!groupId) return;
    const [held] = options.roster
        ? []
        : await tx
              .select({ userId: groupHolds.userId })
              .from(groupHolds)
              .where(
                  and(
                      eq(groupHolds.groupId, groupId),
                      eq(groupHolds.userId, writer),
                      // Not now(), the transaction's start: the lock may have been waited for since.
                      gt(groupHolds.expiresAt, sql`statement_timestamp()`),
                  ),
              );
    if (held) throw new AccessEndedError('held');
    if (await holdsWorkspace(tx, writer, workspaceId)) return;
    const [share] = await tx
        .select({ id: driveShares.id })
        .from(driveShares)
        .where(
            and(
                eq(driveShares.workspaceId, workspaceId),
                eq(driveShares.granteeUserId, writer),
                eq(driveShares.role, 'editor'),
                isNull(driveShares.revokedAt),
            ),
        )
        .limit(1);
    if (!share) throw new AccessEndedError();
}

/* The highest epoch a new node in a personal drive is handed, or may be written at. */
export const LOW_EPOCH_MAX = 10_000;

/*
 * Reserves `count` node key epochs. The counter only has to stay at or above every epoch a node
 * has ever carried, so every later rotation's target, drawn above it, re-keys every node below.
 *
 * - A family folder hands out the counter's next values (no one outside the family sees them).
 * - A personal drive, the only kind that is shared, hands out 1 to `count` to the owner and
 *   editors alike, with the counter raised to at least `count`. Never the counter itself, which
 *   would let a grantee count the owner's activity from the epochs of nodes in the share, or by
 *   asking. A node made at a low epoch is re-keyed by the next rotation that covers it, and its
 *   context binds its own id, so two nodes may share an epoch.
 *
 * With the writer named, a group area refuses a writer who is held or no longer in it.
 */
export async function allocateKeyEpochs(workspaceId: string, count: number, writer?: string) {
    if (!Number.isInteger(count) || count < 1 || count > LOW_EPOCH_MAX)
        throw new Error('Invalid epoch count.');
    return db.transaction(async (tx) => {
        const [workspace] = await tx
            .select({ ownerKind: workspaces.ownerKind })
            .from(workspaces)
            .where(eq(workspaces.id, workspaceId));
        if (!workspace) return null;
        if (workspace.ownerKind === 'personal') {
            await tx
                .update(workspaces)
                .set({ keyEpochSeq: sql`greatest(${workspaces.keyEpochSeq}, ${count})` })
                .where(eq(workspaces.id, workspaceId));
            return { from: 1, to: count };
        }
        const [row] = await tx
            .update(workspaces)
            .set({ keyEpochSeq: sql`${workspaces.keyEpochSeq} + ${count}` })
            .where(eq(workspaces.id, workspaceId))
            .returning({ keyEpochSeq: workspaces.keyEpochSeq, groupId: workspaces.groupId });
        if (!row) return null;
        if (writer) await requireStillWriter(tx, workspaceId, writer, row.groupId);
        return { from: row.keyEpochSeq - count + 1, to: row.keyEpochSeq };
    });
}

/*
 * Whether a new node's key epoch is one the workspace hands out. In a personal drive that is any
 * epoch to LOW_EPOCH_MAX, with the counter raised to cover it here: held to the counter itself,
 * an accepted or refused write would tell a grantee where it stands, and a few rolled-back probes
 * would read it exactly. In a family folder, one the counter has reached.
 */
async function epochWasAllocated(tx: Tx, workspaceId: string, keyEpoch: number) {
    const [row] = await tx
        .select({ keyEpochSeq: workspaces.keyEpochSeq, ownerKind: workspaces.ownerKind })
        .from(workspaces)
        .where(eq(workspaces.id, workspaceId));
    if (!row || !Number.isInteger(keyEpoch) || keyEpoch < 1) return false;
    if (row.ownerKind !== 'personal') return keyEpoch <= row.keyEpochSeq;
    if (keyEpoch > LOW_EPOCH_MAX) return false;
    await tx
        .update(workspaces)
        .set({ keyEpochSeq: sql`greatest(${workspaces.keyEpochSeq}, ${keyEpoch})` })
        .where(eq(workspaces.id, workspaceId));
    return true;
}

/* Raises the height bound on every ancestor lower than its distance to a new leaf. */
export async function raiseHeightBounds(tx: Tx, ancestors: Ancestor[], leafHeight: number) {
    // ancestors is root first; the parent is last and one level above the leaf.
    for (let i = 0; i < ancestors.length; i++) {
        const distance = ancestors.length - i + leafHeight;
        const ancestor = ancestors[i]!;
        await tx
            .update(driveNodes)
            .set({ heightBound: distance })
            .where(and(eq(driveNodes.id, ancestor.id), lt(driveNodes.heightBound, distance)));
    }
}

const nodeColumns = {
    id: driveNodes.id,
    envelopeSuite: driveNodes.envelopeSuite,
    metadataSignerId: driveNodes.metadataSignerId,
    metadataSignature: driveNodes.metadataSignature,
    metadataOriginEnvelope: driveNodes.metadataOriginEnvelope,
    metadataOriginKeyEnvelope: driveNodes.metadataOriginKeyEnvelope,
    metadataOriginSignerId: driveNodes.metadataOriginSignerId,
    metadataOriginSignature: driveNodes.metadataOriginSignature,
    metadataRekeySignature: driveNodes.metadataRekeySignature,
    metadataDroppedSignerId: driveNodes.metadataDroppedSignerId,
    metadataOriginDroppedBy: driveNodes.metadataOriginDroppedBy,
    metadataUnopened: driveNodes.metadataUnopened,
    frozen: isFrozen('drive_nodes').mapWith(Boolean),
    workspaceId: driveNodes.workspaceId,
    parentId: driveNodes.parentId,
    kind: driveNodes.kind,
    keyEpoch: driveNodes.keyEpoch,
    parentKeyEpoch: driveNodes.parentKeyEpoch,
    keyEnvelope: driveNodes.keyEnvelope,
    prevKeyEnvelope: driveNodes.prevKeyEnvelope,
    prevKeyEpoch: driveNodes.prevKeyEpoch,
    prevParentKeyEpoch: driveNodes.prevParentKeyEpoch,
    metadataVersion: driveNodes.metadataVersion,
    metadataEnvelope: driveNodes.metadataEnvelope,
    currentVersionId: driveNodes.currentVersionId,
    trashedAt: driveNodes.trashedAt,
    changeSeq: driveNodes.changeSeq,
    heightBound: driveNodes.heightBound,
    createdAt: driveNodes.createdAt,
    updatedAt: driveNodes.updatedAt,
};
const versionColumns = {
    id: fileVersions.id,
    objectId: fileVersions.objectId,
    contentKeyEnvelope: fileVersions.contentKeyEnvelope,
    status: fileVersions.status,
    plaintextSize: driveObjects.plaintextSize,
    ciphertextSize: driveObjects.ciphertextSize,
    chunkSize: driveObjects.chunkSize,
    chunkCount: driveObjects.chunkCount,
    contentNonce: driveObjects.contentNonce,
    contentSuite: driveObjects.contentSuite,
    contentRoot: driveObjects.contentRoot,
    objectStatus: driveObjects.status,
    createdAt: fileVersions.createdAt,
    readyAt: fileVersions.readyAt,
    signerId: fileVersions.signerId,
    signature: fileVersions.signature,
    originEnvelope: fileVersions.originEnvelope,
    originKeyEnvelope: fileVersions.originKeyEnvelope,
    originSignerId: fileVersions.originSignerId,
    originSignature: fileVersions.originSignature,
    rekeySignature: fileVersions.rekeySignature,
    droppedSignerId: fileVersions.droppedSignerId,
    originDroppedBy: fileVersions.originDroppedBy,
    unopened: fileVersions.unopened,
    writerLink: fileVersions.writerLink,
};
/*
 * What every write that sets a record's envelope outside a rotation clears: the
 * origin a rotation kept and the re-keyer's signature over it, which describe
 * the envelope being replaced (docs/integrity-design.md, "What the server
 * enforces").
 */
export const NO_METADATA_ORIGIN = {
    metadataOriginEnvelope: null,
    metadataOriginKeyEnvelope: null,
    metadataOriginSignerId: null,
    metadataOriginSignature: null,
    metadataRekeySignature: null,
    // Nor is it the envelope a key change carried as it was.
    metadataUnopened: false,
} as const;
export const NO_VERSION_ORIGIN = {
    originEnvelope: null,
    originKeyEnvelope: null,
    originSignerId: null,
    originSignature: null,
    rekeySignature: null,
    unopened: false,
} as const;
/*
 * A purge clears a dropped origin's trace with everything else; a rename does
 * not, so writing a record again never hides that its origin was dropped
 * (drive_origin_drops keeps the evidence either way).
 */
/* No name from before a member's batch kept (driveNodes.prevMetadataEnvelope): after a key change, or a purge. */
export const NO_NAME_BEFORE = {
    prevMetadataKeyEpoch: null,
    prevMetadataVersion: null,
    prevMetadataEnvelope: null,
    prevMetadataSignerId: null,
    prevMetadataSignature: null,
    prevMetadataOriginEnvelope: null,
    prevMetadataOriginKeyEnvelope: null,
    prevMetadataOriginSignerId: null,
    prevMetadataOriginSignature: null,
    prevMetadataRekeySignature: null,
    prevMetadataUnopened: null,
} as const;

export const PURGED_METADATA_ORIGIN = {
    ...NO_METADATA_ORIGIN,
    metadataDroppedSignerId: null,
    metadataOriginDroppedBy: null,
} as const;
export const PURGED_VERSION_ORIGIN = {
    ...NO_VERSION_ORIGIN,
    droppedSignerId: null,
    originDroppedBy: null,
    writtenBy: null,
    restoredBy: null,
} as const;
/*
 * Who wrote a record: the account id alone. A client names a signer from its
 * own pins ("you", a checked contact) or not at all; the server hands out no
 * name or email of a co-editor to whoever can see the record.
 */
export type Signer = { id: string };
type RawNodeRow = Omit<
    typeof driveNodes.$inferSelect,
    | 'createdBy'
    | 'createdLink'
    | 'othersSeq'
    | 'purgedAt'
    | 'purgedAncestorIds'
    | 'versionChanges'
    | keyof typeof NO_NAME_BEFORE
> & {
    /* A key change went by and nothing opened its key (kept.ts, isFrozen). */
    frozen: boolean;
};
export type NodeRow = RawNodeRow & { metadataSigner: Signer | null };
type RawVersionRow = Omit<VersionRow, 'signer'>;
export type VersionRow = {
    id: string;
    objectId: string;
    contentKeyEnvelope: Buffer | null;
    signerId: string | null;
    signature: KeptSignature | null;
    signer: Signer | null;
    /* A re-keyed version's origin (see fileVersions); all null otherwise. */
    originEnvelope: Buffer | null;
    originKeyEnvelope: Buffer | null;
    originSignerId: string | null;
    originSignature: KeptSignature | null;
    rekeySignature: KeptSignature | null;
    /* A dropped origin's signer and who dropped it (see fileVersions); null otherwise. */
    droppedSignerId: string | null;
    originDroppedBy: string | null;
    /* A key change carried its envelope as it was: no reader tries it. */
    unopened: boolean;
    /* The link it was sent through; null for one an account wrote. */
    writerLink: string | null;
    status: 'pending' | 'ready' | 'purged';
    /* Suite 1 only; null under suite 2, where the envelope carries it. */
    plaintextSize: bigint | null;
    ciphertextSize: bigint;
    chunkSize: number;
    chunkCount: number;
    contentNonce: Buffer;
    contentSuite: number;
    /* Suite 4 only: what its writer's signature says of the bytes. */
    contentRoot: Buffer | null;
    objectStatus: 'pending' | 'ready' | 'missing';
    createdAt: Date;
    readyAt: Date | null;
};

/* A signer column as the view it is served as. In a family's folder it may name an account that is gone. */
export function signerOf(id: string | null | undefined): Signer | null {
    return id ? { id } : null;
}
function withVersionSigner(version: RawVersionRow): VersionRow {
    return { ...version, signer: signerOf(version.signerId) };
}
/* Node rows read without their versions (an update's returning clause), with their signers. */
function signNodes(nodes: RawNodeRow[]): NodeRow[] {
    return nodes.map((node) => ({ ...node, metadataSigner: signerOf(node.metadataSignerId) }));
}

/* The name record a member's batch replaced in a key change (prevMetadataEnvelope), as it was. */
export type NameBefore = {
    metadataVersion: number;
    envelope: Buffer;
    signerId: string | null;
    signature: Buffer | null;
    originEnvelope: Buffer | null;
    originKeyEnvelope: Buffer | null;
    originSignerId: string | null;
    originSignature: Buffer | null;
    rekeySignature: Buffer | null;
};
/* Those of `ids` that have one, by id. */
export async function namesBefore(tx: Tx, ids: readonly string[]) {
    const found = new Map<string, NameBefore>();
    if (!ids.length) return found;
    const rows = await tx
        .select({
            id: driveNodes.id,
            metadataVersion: driveNodes.prevMetadataVersion,
            envelope: driveNodes.prevMetadataEnvelope,
            signerId: driveNodes.prevMetadataSignerId,
            signature: driveNodes.prevMetadataSignature,
            originEnvelope: driveNodes.prevMetadataOriginEnvelope,
            originKeyEnvelope: driveNodes.prevMetadataOriginKeyEnvelope,
            originSignerId: driveNodes.prevMetadataOriginSignerId,
            originSignature: driveNodes.prevMetadataOriginSignature,
            rekeySignature: driveNodes.prevMetadataRekeySignature,
        })
        .from(driveNodes)
        .where(
            and(
                inArray(driveNodes.id, [...ids]),
                isNotNull(driveNodes.prevMetadataEnvelope),
                eq(driveNodes.prevMetadataKeyEpoch, driveNodes.prevKeyEpoch),
            ),
        );
    for (const { id, metadataVersion, envelope, ...rest } of rows)
        found.set(id, { metadataVersion: metadataVersion!, envelope: envelope!, ...rest });
    return found;
}

export async function selectNodes(tx: Tx, ids: string[]) {
    if (!ids.length) return [] as (NodeRow & { currentVersion: VersionRow | null })[];
    const rows = await tx
        .select({ node: nodeColumns, version: versionColumns })
        .from(driveNodes)
        .leftJoin(fileVersions, eq(fileVersions.id, driveNodes.currentVersionId))
        .leftJoin(driveObjects, eq(driveObjects.id, fileVersions.objectId))
        .where(inArray(driveNodes.id, ids));
    return rows.map((row) => ({
        ...(row.node as RawNodeRow),
        metadataSigner: signerOf(row.node.metadataSignerId),
        currentVersion: row.version.id ? withVersionSigner(row.version as RawVersionRow) : null,
    }));
}

export type { SignedStatement };
export {
    NeedsIdentityV3Error,
    OutdatedIdentityError,
    UpgradedIdentityError,
} from './record-signatures';
/*
 * The Ed25519 key `userId` signs records with now, or null without an
 * identity. A version 1 identity signs nothing: clients upgrade it on unlock
 * before any write (docs/identity-pq-design.md 5), so only an outdated client
 * gets here, and it is told so.
 */
export async function currentSigningKey(tx: Tx, userId: string) {
    return (await signingIdentity(tx, userId))?.signingPublicKey ?? null;
}
/*
 * Whether `sent` (checkRecords), made from what `from` names, is signed as its signer's own writing although
 * the record there is nobody's (docs/integrity-design.md, "What the server enforces"): one that was saved
 * from a link or sent through one, or locked again by somebody who couldn't check it. Their signature
 * would have everyone in the folder read it as written by whoever copied, moved or renamed it. The
 * name is the link's in a file that a link brought, whatever was saved into it since.
 */
export async function overclaims(
    tx: Tx,
    sent: { name?: CheckedRecord; version?: CheckedRecord },
    /* `metadataVersion`, `keyEpoch`: the name's as the app saw it. With another there now, the write is stale. */
    from: { nodeId: string; versionId?: string; metadataVersion?: number; keyEpoch?: number },
) {
    const claimed = (signed?: CheckedRecord) => signed?.form === 'ordinary';
    if (claimed(sent.name)) {
        if ((await broughtByLink(tx, [from.nodeId])).size) return true;
        if (!(await nameVouchedFor(tx, from))) return true;
    }
    return (
        claimed(sent.version) && !!from.versionId && !(await versionVouchedFor(tx, from.versionId))
    );
}
export type StoredSignature = {
    signerId: string | null;
    envelope: Buffer | null;
    signature: KeptSignature | null;
    originSignerId: string | null;
    originEnvelope: Buffer | null;
    originSignature: KeptSignature | null;
};
/* A signer's keys, the present one first; those they replaced once they were needed. */
export type SignerKeys = Map<string, { present: Uint8Array | null; earlier?: Uint8Array[] }>;
/* Those of somebody with an account; else those kept of one who is gone, if any are (driveFormerSealers). */
async function keysOfSigner(tx: Tx, signerId: string) {
    const [signer] = await tx
        .select({ key: accountIdentities.signingPublicKey })
        .from(accountIdentities)
        .where(eq(accountIdentities.userId, signerId));
    if (signer) return { present: signer.key };
    const [kept] = await tx
        .select({ key: driveFormerSealers.signingPublicKey, links: driveFormerSealers.links })
        .from(driveFormerSealers)
        .where(eq(driveFormerSealers.userId, signerId));
    if (!kept) return { present: null };
    return {
        present: kept.key,
        earlier: kept.links.map((link) =>
            Buffer.from(linkEnds(link).old.signingPublicKey, 'base64url'),
        ),
    };
}
async function formBySigner(tx: Tx, signerId: string, signed: SignedStatement, known: SignerKeys) {
    let keys = known.get(signerId);
    if (!keys) {
        keys = await keysOfSigner(tx, signerId);
        known.set(signerId, keys);
    }
    const form = keys.present && signedForm(keys.present, signed);
    if (form) return form;
    keys.earlier ??= (
        await tx
            .selectDistinct({ key: accountIdentityHistory.signingPublicKey })
            .from(accountIdentityHistory)
            .where(eq(accountIdentityHistory.userId, signerId))
    ).map(({ key }) => key);
    for (const key of keys.earlier) {
        const held = signedForm(key, signed);
        if (held) return held;
    }
    return null;
}
/*
 * Whether its signer wrote it, for all the server can tell: by the record a key change kept of the
 * writer's, if one did, and under the signer's earlier keys as well, also those kept of somebody whose
 * account is gone. Only what can be told is held against it.
 */
export async function vouchedFor(
    tx: Tx,
    record: StoredSignature,
    signed: (envelope: Buffer, signature: Buffer) => SignedStatement,
    known: SignerKeys = new Map(),
) {
    const [signerId, envelope, signature] = record.originSignature
        ? [record.originSignerId, record.originEnvelope, record.originSignature]
        : [record.signerId, record.envelope, record.signature];
    // Version 2 says in front of the signature who signed and how, and was checked as it was stored.
    const whole = signature && recordSignature(signature);
    if (whole) return whole.writer === 'account' && whole.form === 'written';
    if (!signerId || !envelope || !signature) return true;
    const form = await formBySigner(tx, signerId, signed(envelope, signature), known);
    return form === null || form === 'ordinary';
}
/*
 * The name an item has, or one that is kept of it (kept.ts): an app puts such a one back by a rename
 * and signs it by what that one was, whatever the name in its place is.
 */
async function nameVouchedFor(
    tx: Tx,
    { nodeId, ...seen }: { nodeId: string; metadataVersion?: number; keyEpoch?: number },
) {
    const [node] = await tx
        .select({
            workspaceId: driveNodes.workspaceId,
            kind: driveNodes.kind,
            metadataVersion: driveNodes.metadataVersion,
            keyEpoch: driveNodes.keyEpoch,
            signerId: driveNodes.metadataSignerId,
            envelope: driveNodes.metadataEnvelope,
            signature: driveNodes.metadataSignature,
            originSignerId: driveNodes.metadataOriginSignerId,
            originEnvelope: driveNodes.metadataOriginEnvelope,
            originSignature: driveNodes.metadataOriginSignature,
        })
        .from(driveNodes)
        .where(eq(driveNodes.id, nodeId));
    if (!node) return true;
    const { metadataVersion = node.metadataVersion, keyEpoch = node.keyEpoch } = seen;
    if (metadataVersion !== node.metadataVersion || keyEpoch !== node.keyEpoch) return true;
    const { workspaceId, kind } = node;
    const known: SignerKeys = new Map();
    const vouched = (name: StoredSignature & { metadataVersion: number }) =>
        vouchedFor(
            tx,
            name,
            (metadataEnvelope, metadataSignature) =>
                metadataSigned(workspaceId, nodeId, kind, name.metadataVersion, {
                    metadataEnvelope,
                    metadataSignature,
                }),
            known,
        );
    if (await vouched(node)) return true;
    const kept = await tx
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
        .where(eq(driveKeptNames.nodeId, nodeId));
    for (const name of kept) if (await vouched(name)) return true;
    return false;
}
async function versionVouchedFor(tx: Tx, versionId: string) {
    const [version] = await tx
        .select({
            workspaceId: fileVersions.workspaceId,
            nodeId: fileVersions.nodeId,
            objectId: fileVersions.objectId,
            contentSuite: driveObjects.contentSuite,
            contentRoot: driveObjects.contentRoot,
            writerLink: fileVersions.writerLink,
            signerId: fileVersions.signerId,
            envelope: fileVersions.contentKeyEnvelope,
            signature: fileVersions.signature,
            originSignerId: fileVersions.originSignerId,
            originEnvelope: fileVersions.originEnvelope,
            originSignature: fileVersions.originSignature,
        })
        .from(fileVersions)
        .innerJoin(driveObjects, eq(driveObjects.id, fileVersions.objectId))
        .where(eq(fileVersions.id, versionId));
    if (!version) return true;
    if (version.writerLink) return false;
    const { workspaceId, nodeId, contentSuite, contentRoot } = version;
    return vouchedFor(tx, version, (contentKeyEnvelope, signature) =>
        versionSigned({
            workspaceId,
            nodeId,
            versionId,
            objectId: version.objectId!,
            contentSuite,
            contentRoot,
            contentKeyEnvelope,
            signature,
        }),
    );
}
/*
 * Which of these a link brought: the item says so itself. One taken in before items did (`created_link`) has only
 * its versions to say it, of which the one that came by the link stays for that when it is emptied (removeEmptied).
 */
export async function broughtByLink(tx: Pick<Tx, 'select'>, nodeIds: string[]) {
    const rows = await tx
        .select({ id: driveNodes.id })
        .from(driveNodes)
        .where(
            and(
                inArray(driveNodes.id, nodeIds),
                sql`(${driveNodes.createdLink} is not null or exists (
                    select 1 from file_versions v
                    where v.node_id = ${driveNodes.id} and v.writer_link is not null))`,
            ),
        );
    return new Set(rows.map(({ id }) => id));
}

/* A node's name and its version's record as they are about to be stored, as both versions of a signature have them. */
export function metadataSigned(
    workspaceId: string,
    nodeId: string,
    kind: NodeKind,
    metadataVersion: number,
    {
        metadataEnvelope: envelope,
        metadataSignature,
    }: Pick<NodeEnvelopes, 'metadataEnvelope' | 'metadataSignature'>,
): SentRecord {
    const statement = { workspaceId, nodeId, kind, metadataVersion };
    return {
        ...metadataSignedStatement({ ...statement, metadataEnvelope: envelope }, metadataSignature),
        record: { record: 'metadata', statement, envelope },
    };
}
export function versionSigned(input: {
    workspaceId: string;
    nodeId: string;
    versionId: string;
    objectId: string;
    contentSuite: number;
    /* The root on the row of that very object: never one the caller was sent. */
    contentRoot: Buffer | null;
    contentKeyEnvelope: Buffer;
    signature: Buffer;
}): SentRecord {
    const { signature, contentKeyEnvelope: envelope, contentRoot, ...statement } = input;
    const { contentSuite } = input;
    return {
        ...versionSignedStatement({ ...statement, contentKeyEnvelope: envelope }, signature),
        record: {
            record: 'version',
            statement,
            envelope,
            bytes: storedBytes({ contentSuite, contentRoot }),
        },
    };
}

/* The user's personal workspace and their grant to its key, for opening Drive. */
export async function getPersonalWorkspace(userId: string) {
    const [row] = await db
        .select({
            workspaceId: personalWorkspaces.workspaceId,
            grant: workspaceKeys,
            changeSeq: workspaces.changeSeq,
        })
        .from(personalWorkspaces)
        .innerJoin(workspaces, eq(workspaces.id, personalWorkspaces.workspaceId))
        .leftJoin(
            workspaceKeys,
            and(
                eq(workspaceKeys.workspaceId, personalWorkspaces.workspaceId),
                eq(workspaceKeys.userId, userId),
            ),
        )
        .where(eq(personalWorkspaces.userId, userId));
    if (!row) return null;
    const [rootId] = await db
        .select({ id: driveNodes.id })
        .from(driveNodes)
        .where(and(eq(driveNodes.workspaceId, row.workspaceId), isNull(driveNodes.parentId)));
    const [root] = rootId
        ? await db.transaction((tx) => selectNodes(tx, [rootId.id]))
        : [undefined];
    return {
        workspaceId: row.workspaceId,
        changeSeq: row.changeSeq,
        grant: row.grant?.workspaceId ? row.grant : null,
        root: root ?? null,
        rotation: await activeRotation(db, row.workspaceId),
    };
}

/*
 * Whether the person holds the workspace's key and may use it: their own
 * personal workspace, or an area of a group they are an active member of
 * (membership.ts, the one definition Drive's authorization also uses).
 */
export async function isMember(userId: string, workspaceId: string) {
    return holdsWorkspace(db, userId, workspaceId);
}

export type NodeEnvelopes = {
    keyEpoch: number;
    parentKeyEpoch: number;
    keyEnvelope: Buffer;
    metadataEnvelope: Buffer;
    /* The writer's Ed25519 signature over the metadata statement (docs/integrity-design.md). */
    metadataSignature: Buffer;
};

/*
 * The root: created once, in the request that stores its envelope. Its parent key
 * is the workspace key, so `parentKeyEpoch` is the workspace key's own version.
 */
export type CreateRootInput = {
    workspaceId: string;
    userId: string;
    id: string;
    envelopes: NodeEnvelopes;
    halves?: RequestHalves;
    /* With a member list, whose request goes again byte for byte: the key it is signed with (signingAccount). */
    listKey?: Buffer;
};
export async function createRoot(input: CreateRootInput) {
    return db.transaction((tx) => createRootIn(tx, input));
}

/* createRoot inside a caller's transaction: a group area's root lands with the area itself. */
export async function createRootIn(tx: Tx, input: CreateRootInput) {
    await lockWorkspace(tx, input.workspaceId, input.userId);
    const [existing] = await tx
        .select({ id: driveNodes.id })
        .from(driveNodes)
        .where(and(eq(driveNodes.workspaceId, input.workspaceId), isNull(driveNodes.parentId)));
    if (existing)
        return { status: 'exists' as const, root: (await selectNodes(tx, [existing.id]))[0]! };
    if (!(await epochWasAllocated(tx, input.workspaceId, input.envelopes.keyEpoch)))
        return { status: 'stale' as const };
    const record = metadataSigned(input.workspaceId, input.id, 'folder', 1, input.envelopes);
    const { halves, listKey } = input;
    const [name] = (await checkRecords(tx, input.userId, [record], halves, listKey)) ?? [];
    if (!name) return { status: 'bad-signature' as const };
    const changeSeq = await nextChangeSeq(tx, input.workspaceId);
    const [metadataSignature] = await keepSignatures(tx, [name]);
    await tx.insert(driveNodes).values({
        id: input.id,
        workspaceId: input.workspaceId,
        parentId: null,
        kind: 'folder',
        ...input.envelopes,
        metadataSignature,
        metadataSignerId: input.userId,
        createdBy: input.userId,
        changeSeq,
    });
    return { status: 'created' as const, root: (await selectNodes(tx, [input.id]))[0]! };
}

/*
 * A folder's live children, keyed by id, with the ancestor chain for breadcrumbs.
 * A listing inside a trashed or purged subtree is refused: nothing under a
 * trashed folder is reachable. Children without a `change_seq` are invisible.
 */
export async function listChildren(input: {
    workspaceId: string;
    parentId: string;
    after?: string;
    limit?: number;
    /* The share root a grantee entered through: ancestors above it are not theirs to see. */
    boundary?: string | null;
}) {
    return db.transaction(async (tx) => {
        const chain = await walk(tx, input.parentId);
        if (!chain || chain.node.workspace_id !== input.workspaceId || chain.purged)
            return { status: 'not-found' as const };
        // Before the kind: the phones ask this of a file, to learn that it is in the Trash.
        if (chain.trashed) return { status: 'trashed' as const };
        if (chain.node.kind !== 'folder') return { status: 'not-found' as const };
        const limit = Math.min(input.limit ?? PAGE_SIZE, PAGE_SIZE);
        const ids = await tx
            .select({ id: driveNodes.id })
            .from(driveNodes)
            .where(
                and(
                    eq(driveNodes.parentId, input.parentId),
                    isNull(driveNodes.trashedAt),
                    isNull(driveNodes.purgedAt),
                    sql`${driveNodes.changeSeq} is not null`,
                    input.after ? gt(driveNodes.id, input.after) : undefined,
                ),
            )
            .orderBy(asc(driveNodes.id))
            .limit(limit + 1);
        const page = ids.slice(0, limit).map((row) => row.id);
        const children = await selectNodes(tx, page);
        children.sort((a, b) => (a.id < b.id ? -1 : 1));
        const [folder] = await selectNodes(tx, [input.parentId]);
        const ancestors = await selectNodes(
            tx,
            chain.ancestors.map((ancestor) => ancestor.id),
        );
        let ordered = chain.ancestors.map((a) => ancestors.find((row) => row.id === a.id)!);
        if (input.boundary) {
            const at = ordered.findIndex((row) => row.id === input.boundary);
            ordered = at >= 0 ? ordered.slice(at) : input.parentId === input.boundary ? [] : [];
        }
        return {
            status: 'ok' as const,
            folder: folder!,
            ancestors: ordered,
            children,
            nextCursor: ids.length > limit ? page.at(-1)! : null,
        };
    });
}

export type NewFolder = { id: string; envelopes: NodeEnvelopes };

/*
 * Creates folders under one parent in one transaction, in the order given. A
 * folder may name an earlier folder in the same batch as its parent, which is how
 * "one/two/three" becomes a chain in one request. Every envelope states the parent
 * key epoch it wrapped under and is refused if that epoch has moved. Each folder
 * takes its own change number, in that order, so parents precede children in the
 * feed; `changeSeq` is the last.
 */
export async function createFolders(input: {
    workspaceId: string;
    userId: string;
    folders: (NewFolder & { parentId: string })[];
    halves?: RequestHalves;
}) {
    return transactionKeeping(['created'], async (tx) => {
        // One number per folder: a feed page may end between any two of them (see listChanges).
        const firstSeq = (await lockWorkspace(tx, input.workspaceId, input.userId)) + 1;
        const changeSeq = await moreChangeSeqs(tx, input.workspaceId, input.folders.length);
        // Every folder's signature first: a batch lands whole or not at all.
        const names = await checkRecords(
            tx,
            input.userId,
            input.folders.map((folder) =>
                metadataSigned(input.workspaceId, folder.id, 'folder', 1, folder.envelopes),
            ),
            input.halves,
        );
        if (!names) return { status: 'bad-signature' as const, id: null };
        // For them all at once; a folder refused below undoes it with the rest.
        const signatures = await keepSignatures(tx, names);
        const created = new Map<
            string,
            { depth: number; keyEpoch: number; ancestors: Ancestor[] }
        >();
        const ids: string[] = [];
        for (const [index, folder] of input.folders.entries()) {
            const inBatch = created.get(folder.parentId);
            let parentDepth: number;
            let parentEpoch: number;
            let ancestors: Ancestor[];
            if (inBatch) {
                parentDepth = inBatch.depth;
                parentEpoch = inBatch.keyEpoch;
                ancestors = inBatch.ancestors;
            } else {
                const chain = await walk(tx, folder.parentId);
                if (
                    !chain ||
                    chain.node.workspace_id !== input.workspaceId ||
                    chain.purged ||
                    chain.node.kind !== 'folder'
                )
                    return { status: 'not-found' as const, id: folder.parentId };
                if (chain.trashed)
                    return { status: 'parent-trashed' as const, id: folder.parentId };
                if (await underUnrotatedParent(tx, input.workspaceId, chain))
                    return { status: 'rotating' as const, id: folder.parentId };
                if (await inFrozen(tx, folder.parentId))
                    return { status: 'frozen' as const, id: folder.parentId };
                parentDepth = chain.depth;
                parentEpoch = chain.node.key_epoch;
                ancestors = [
                    ...chain.ancestors,
                    { id: chain.node.id, parentId: chain.node.parent_id, keyEpoch: parentEpoch },
                ];
            }
            if (parentDepth + 1 > MAX_DEPTH) return { status: 'too-deep' as const, id: folder.id };
            if (folder.envelopes.parentKeyEpoch !== parentEpoch)
                return { status: 'stale' as const, id: folder.parentId };
            if (!(await epochWasAllocated(tx, input.workspaceId, folder.envelopes.keyEpoch)))
                return { status: 'stale' as const, id: folder.id };
            const [row] = await tx
                .insert(driveNodes)
                .values({
                    id: folder.id,
                    workspaceId: input.workspaceId,
                    parentId: folder.parentId,
                    kind: 'folder',
                    ...folder.envelopes,
                    metadataSignature: signatures[index]!,
                    metadataSignerId: input.userId,
                    createdBy: input.userId,
                    changeSeq: firstSeq + index,
                })
                // The id only: any other clash is a bug to surface, never "already exists".
                .onConflictDoNothing({ target: driveNodes.id })
                .returning({ id: driveNodes.id });
            if (!row) return { status: 'conflict' as const, id: folder.id };
            ids.push(row.id);
            await raiseHeightBounds(tx, ancestors, 0);
            created.set(folder.id, {
                depth: parentDepth + 1,
                keyEpoch: folder.envelopes.keyEpoch,
                ancestors: [
                    ...ancestors,
                    {
                        id: folder.id,
                        parentId: folder.parentId,
                        keyEpoch: folder.envelopes.keyEpoch,
                    },
                ],
            });
        }
        const rows = await selectNodes(tx, ids);
        const nodes = ids.map((id) => rows.find((row) => row.id === id)!);
        return { status: 'created' as const, nodes, changeSeq };
    });
}

/* Replaces the metadata envelope; refuses a stale version or epoch with the current row. */
export async function renameNode(input: {
    workspaceId: string;
    nodeId: string;
    /* The account writing, whose signature this must be. */
    userId: string;
    metadataVersion: number; // the version the client saw
    keyEpoch: number; // the epoch the new envelope was encrypted under
    metadataEnvelope: Buffer;
    /* Signed over the version the envelope will have: the one seen, plus one. */
    metadataSignature: Buffer;
    /* As moveNode's. */
    changeSeq?: number;
    /* Leaves the item's changed date as it is: only details nobody typed were added (api.ts rename). */
    quiet?: boolean;
    halves?: RequestHalves;
}) {
    return transactionKeeping(['ok'], async (tx) => {
        const changeSeq = await nextChangeSeq(tx, input.workspaceId, input.userId);
        const chain = await walk(tx, input.nodeId);
        if (!changeable(chain, input.workspaceId)) return { status: 'not-found' as const };
        if (chain.trashed) return { status: 'trashed' as const };
        // A family folder's top folder carries the folder's name, which those who manage the
        // family give and change, as they make and delete family folders: anyone else renames
        // what is inside, never the folder itself.
        if (chain.depth === 0 && !(await mayNameTop(tx, input.workspaceId, input.userId)))
            return { status: 'not-manager' as const };
        const record = metadataSigned(
            input.workspaceId,
            input.nodeId,
            chain.node.kind,
            input.metadataVersion + 1,
            input,
        );
        const [name] = (await checkRecords(tx, input.userId, [record], input.halves)) ?? [];
        if (!name) return { status: 'bad-signature' as const };
        if (!asSeen(chain, input.changeSeq)) {
            const [current] = await selectNodes(tx, [input.nodeId]);
            return { status: 'stale' as const, node: current! };
        }
        if (await inFrozen(tx, input.nodeId)) return { status: 'frozen' as const };
        if (await overclaims(tx, { name }, input)) {
            // An app that put back a kept name, and named the change it saw: that name can be settled
            // meanwhile without a new number (kept-repair.ts, confirmKept), so it looks again.
            if (input.changeSeq === undefined) return { status: 'bad-signature' as const };
            const [current] = await selectNodes(tx, [input.nodeId]);
            return { status: 'stale' as const, node: current! };
        }
        const { workspaceId, nodeId, userId: writer } = input;
        if (
            !(await keepName(tx, {
                workspaceId,
                nodeId,
                writer,
                seen: input.changeSeq !== undefined,
            }))
        )
            return { status: 'too-many-kept' as const };
        const [metadataSignature] = await keepSignatures(tx, [name]);
        const [updated] = await tx
            .update(driveNodes)
            .set({
                metadataEnvelope: input.metadataEnvelope,
                metadataVersion: input.metadataVersion + 1,
                metadataSignerId: input.userId,
                metadataSignature,
                ...NO_METADATA_ORIGIN,
                changeSeq,
                ...(input.quiet ? {} : { updatedAt: new Date() }),
            })
            .where(
                and(
                    eq(driveNodes.id, input.nodeId),
                    eq(driveNodes.metadataVersion, input.metadataVersion),
                    eq(driveNodes.keyEpoch, input.keyEpoch),
                ),
            )
            .returning(nodeColumns);
        if (updated)
            return {
                status: 'ok' as const,
                node: signNodes([updated as RawNodeRow])[0]!,
            };
        const [current] = await selectNodes(tx, [input.nodeId]);
        return { status: 'stale' as const, node: current! };
    });
}

/* Whether an item may get another folder: anything but what is in a frozen one, which only the repair takes out. */
async function mayLeave(tx: Tx, input: Parameters<typeof maySaveFrom>[1]) {
    return !(await inFrozen(tx, input.nodeId, input.nodeId)) || (await maySaveFrom(tx, input));
}

/*
 * Moves a node: the same node key rewrapped under the destination's key. Two
 * bounded walks and one row update, whatever the size of the subtree.
 */
export async function moveNode(input: {
    workspaceId: string;
    /* The account writing: in a group area, checked again under the lock. */
    writer?: string;
    nodeId: string;
    parentId: string;
    parentKeyEpoch: number;
    keyEnvelope: Buffer;
    /*
     * The node key epoch `keyEnvelope` wraps. A key from before a rotation, wrapped under the new
     * parent, would replace the envelope of the node's current key, and the node and everything
     * below it would never open again: refused as stale, naming the node as it is. The phone apps
     * up to 1.15.0 send none; required once the released apps all send it.
     */
    keyEpoch?: number;
    /*
     * The item's change number as the owner's device saw it: refused as stale once anything else
     * changed the item. Without it, what the move replaces is kept whoever writes (kept.ts).
     */
    changeSeq?: number;
    /* The key wrapped is the one the item has, not a kept one put back (keepKey). */
    sameKey?: boolean;
}) {
    return transactionKeeping(['ok'], async (tx) => {
        const changeSeq = await nextChangeSeq(tx, input.workspaceId, input.writer);
        const chain = await walk(tx, input.nodeId);
        if (!changeable(chain, input.workspaceId)) return { status: 'not-found' as const };
        if (chain.node.parent_id === null) return { status: 'root' as const };
        if (chain.trashed) return { status: 'trashed' as const };
        // Which is also why a kept key from before a key change is never put back.
        if (
            !asSeen(chain, input.changeSeq) ||
            (input.keyEpoch !== undefined && input.keyEpoch !== chain.node.key_epoch)
        ) {
            const [current] = await selectNodes(tx, [input.nodeId]);
            return { status: 'stale' as const, node: current! };
        }
        const destination = await walk(tx, input.parentId);
        if (
            !destination ||
            destination.node.workspace_id !== input.workspaceId ||
            destination.purged ||
            destination.node.kind !== 'folder'
        )
            return { status: 'not-found' as const };
        if (destination.trashed) return { status: 'parent-trashed' as const };
        if (
            destination.node.id === input.nodeId ||
            destination.ancestors.some((ancestor) => ancestor.id === input.nodeId)
        )
            return { status: 'cycle' as const };
        if (destination.depth + 1 + chain.node.height_bound > MAX_DEPTH)
            return { status: 'too-deep' as const };
        if (await heldByRotation(tx, input.workspaceId, chain, destination, input.writer))
            return { status: 'rotating' as const };
        if (
            (await inFrozen(tx, input.parentId)) ||
            !(await mayLeave(tx, { ...input, seen: input.changeSeq !== undefined }))
        )
            return { status: 'frozen' as const };
        if (input.parentKeyEpoch !== destination.node.key_epoch) {
            const [current] = await selectNodes(tx, [input.parentId]);
            return { status: 'stale' as const, node: current! };
        }
        const keeps = await keepKey(tx, {
            workspaceId: input.workspaceId,
            nodeId: input.nodeId,
            writer: input.writer,
            above: chain.ancestors.map((ancestor) => ancestor.id),
            seen: input.changeSeq !== undefined,
            sameKey: input.sameKey,
            changeSeq,
        });
        if (!keeps) return { status: 'too-many-kept' as const };
        const [moved] = await tx
            .update(driveNodes)
            .set({
                parentId: input.parentId,
                parentKeyEpoch: input.parentKeyEpoch,
                keyEnvelope: input.keyEnvelope,
                changeSeq,
                updatedAt: new Date(),
            })
            .where(eq(driveNodes.id, input.nodeId))
            .returning(nodeColumns);
        await recordShareEvents(
            tx,
            changeSeq,
            input.nodeId,
            chain.ancestors.map((a) => a.id),
            [...destination.ancestors.map((a) => a.id), destination.node.id],
        );
        await raiseHeightBounds(
            tx,
            [
                ...destination.ancestors,
                {
                    id: destination.node.id,
                    parentId: destination.node.parent_id,
                    keyEpoch: destination.node.key_epoch,
                },
            ],
            chain.node.height_bound,
        );
        return { status: 'ok' as const, node: signNodes([moved as RawNodeRow])[0]! };
    });
}

/* The most nodes one trashNodes or restoreNodes call takes: protocol.ts MAX_TRASH_BATCH says the same. */
export const MAX_NODE_BATCH = 200;

/*
 * A batch that could not get, or could not keep, its workspace's lock in time:
 * nothing moved, and the caller may try again. Every other write in the
 * workspace queues on that lock while holding one of the server's pooled
 * connections, so a batch never waits for it long and never keeps it long.
 */
export class BatchBusyError extends Error {
    override name = 'BatchBusyError';
    constructor() {
        super('Too many changes are being made here at once.');
    }
}
/* Waiting for any lock, and any one statement, in a batch's transaction. */
const BATCH_LOCK_TIMEOUT = '2s';
const BATCH_STATEMENT_TIMEOUT = '2s';
/* The longest a batch keeps the workspace's lock once it has it. */
export const BATCH_HOLD_MS = 2_000;
/* How long a purge batch keeps purging before it answers the rest `busy` (purgeNodes). */
export const PURGE_BUDGET_MS = 1_000;

/* Postgres's codes for a lock or statement timeout, anywhere in a driver error's causes. */
function timedOut(error: unknown) {
    for (let at = error; at && typeof at === 'object'; at = (at as { cause?: unknown }).cause) {
        const code = (at as { code?: unknown }).code;
        if (code === '55P03' || code === '57014') return true;
    }
    return false;
}

/*
 * A batch's transaction, under the timeouts above. `holding` starts the clock
 * once the lock is taken and returns the check the batch calls as it goes: past
 * BATCH_HOLD_MS it throws, and the transaction rolls back.
 */
export async function inBatch<T>(
    work: (tx: Tx, holding: () => () => void) => Promise<T>,
): Promise<T> {
    try {
        return await db.transaction(async (tx) => {
            await tx.execute(sql.raw(`set local lock_timeout = '${BATCH_LOCK_TIMEOUT}'`));
            await tx.execute(sql.raw(`set local statement_timeout = '${BATCH_STATEMENT_TIMEOUT}'`));
            return work(tx, () => {
                const since = performance.now();
                return () => {
                    if (performance.now() - since > BATCH_HOLD_MS) throw new BatchBusyError();
                };
            });
        });
    } catch (error) {
        if (timedOut(error)) throw new BatchBusyError();
        throw error;
    }
}

/* Why a node may not go to the trash, by its walk; null when it may. */
function trashRefusal(chain: Walk | null, workspaceId: string) {
    if (!changeable(chain, workspaceId)) return 'not-found' as const;
    if (chain.node.parent_id === null) return 'root' as const;
    if (chain.trashed) return 'trashed' as const;
    return null;
}

/*
 * Moves nodes to the trash (`at`), or back in place (null), the first taking
 * change number `firstSeq` and each after it the next, in the order given: the
 * caller holds the workspace's lock and has taken those numbers. Neither is a
 * change to an item: its date stays what it was, and trashedAt says when.
 */
export async function markTrashed(
    tx: Tx,
    ids: string[],
    firstSeq: number,
    at: Date | null,
    /* An operator's (removeNodesIn): marked, dated, and one already in the Trash stays there since then. */
    { removed = false } = {},
) {
    const order = sql`array_position(string_to_array(${ids.join(',')}, ',')::uuid[], ${driveNodes.id})`;
    const rows = await tx
        .update(driveNodes)
        .set({
            trashedAt: removed ? sql`coalesce(${driveNodes.trashedAt}, ${at})` : at,
            changeSeq: sql`${firstSeq}::bigint - 1 + ${order}`,
            ...(removed ? { removedAt: at, updatedAt: at! } : {}),
        })
        .where(inArray(driveNodes.id, ids))
        .returning(nodeColumns);
    const byId = new Map(signNodes(rows as RawNodeRow[]).map((node) => [node.id, node]));
    return ids.map((id) => byId.get(id)!);
}

/*
 * `count` change numbers at once, under the lock already held: one write for a batch, never one per
 * node. Returns the last.
 */
export async function moreChangeSeqs(tx: Tx, workspaceId: string, count: number) {
    const [row] = await tx
        .update(workspaces)
        .set({ changeSeq: sql`${workspaces.changeSeq} + ${count}` })
        .where(eq(workspaces.id, workspaceId))
        .returning({ changeSeq: workspaces.changeSeq });
    return row!.changeSeq;
}

export async function trashNode(input: { workspaceId: string; nodeId: string; writer?: string }) {
    return transactionKeeping(['ok'], async (tx) => {
        const changeSeq = await nextChangeSeq(tx, input.workspaceId, input.writer);
        switch (trashRefusal(await walk(tx, input.nodeId), input.workspaceId)) {
            case 'not-found':
                return { status: 'not-found' as const };
            case 'root':
                return { status: 'root' as const };
            case 'trashed':
                return { status: 'trashed' as const };
        }
        const [node] = await markTrashed(tx, [input.nodeId], changeSeq, new Date());
        return { status: 'ok' as const, node: node! };
    });
}

export type TrashRefusal = 'not-found' | 'forbidden' | 'root' | 'trashed';
export type TrashOutcome =
    | { id: string; status: 'trashed'; trashedAt: Date; changeSeq: number }
    /* Inside `by`, a folder of the same request that went: it is in the trash with it. */
    | { id: string; status: 'covered'; by: string }
    | { id: string; status: 'refused'; reason: TrashRefusal };

/*
 * A selection to the trash in one transaction: every node trashNode would
 * move, moved as it would, and the rest refused one by one, so one refusal
 * keeps none of the others back. (Nothing about trashing one node depends on
 * another, so all-or-nothing would only make a person redo the rest.) A writer
 * who may no longer write here (requireStillWriter) moves nothing: that is
 * about the person, not the node, and throws like it does for one.
 *
 * As trashNode's route does, access comes first, without the lock: someone
 * who is not a member is checked node by node by the authorization walk
 * (accessFor), and a request with nothing they may trash is answered without
 * the lock ever being taken. Then trashNode's order: the workspace's lock,
 * each remaining node's walk and, for a non-member, its access again (a share
 * revoked meanwhile counts), then one write. The lock is held at most
 * BATCH_HOLD_MS (inBatch). A node whose walk passes but which sits inside
 * another that goes is `covered`, not trashed on its own: trashed separately,
 * Undo of its folder would leave it behind. One inside a refused node of the
 * request (the top folder, say) is judged on its own. Each that moves takes
 * its own change number, in the order given, so a feed read a page at a time
 * never splits a batch on a shared number; refusals take none.
 */
export async function trashNodes(input: {
    workspaceId: string;
    nodeIds: string[];
    writer: string;
}) {
    const { workspaceId, nodeIds, writer } = input;
    if (nodeIds.length < 1 || nodeIds.length > MAX_NODE_BATCH)
        throw new RangeError(`Trash between 1 and ${MAX_NODE_BATCH} items at a time.`);
    if (new Set(nodeIds).size !== nodeIds.length) throw new RangeError('An item is named twice.');
    const access = (tx: Tx, chain: Walk | null): Promise<TrashRefusal | null> =>
        trashRefusal(chain, workspaceId) === 'not-found'
            ? Promise.resolve('not-found')
            : accessFor(tx, writer, chain!).then((found) =>
                  !found ? 'not-found' : atLeast(found.role, 'editor') ? null : 'forbidden',
              );
    // Outside the lock: what someone who is not a member may trash at all.
    const refused = new Map<string, TrashRefusal>();
    if (!(await holdsWorkspace(db, writer, workspaceId))) {
        await db.transaction(async (tx) => {
            for (const id of nodeIds) {
                const refusal = await access(tx, await walk(tx, id));
                if (refusal) refused.set(id, refusal);
            }
        });
        if (refused.size === nodeIds.length)
            return nodeIds.map((id): TrashOutcome => ({
                id,
                status: 'refused',
                reason: refused.get(id)!,
            }));
    }
    return inBatch(async (tx, holding) => {
        const firstSeq = (await lockWorkspace(tx, workspaceId, writer)) + 1;
        const inTime = holding();
        // Everything here is theirs, or each node is theirs to trash by the share above it.
        const member = await holdsWorkspace(tx, writer, workspaceId);
        const checked: { id: string; chain: Walk | null; refusal: TrashRefusal | null }[] = [];
        for (const id of nodeIds) {
            if (refused.has(id)) {
                checked.push({ id, chain: null, refusal: refused.get(id)! });
                continue;
            }
            const chain = await walk(tx, id);
            const refusal =
                (member ? null : await access(tx, chain)) ?? trashRefusal(chain, workspaceId);
            checked.push({ id, chain, refusal });
            inTime();
        }
        const passed = new Set(checked.filter((entry) => !entry.refusal).map((entry) => entry.id));
        const outcomes: (TrashOutcome | { id: string; status: 'going' })[] = checked.map(
            ({ id, chain, refusal }) => {
                if (refusal) return { id, status: 'refused', reason: refusal };
                // Root first: the outermost of the request's nodes above it, which always goes.
                const by = chain!.ancestors.find((ancestor) => passed.has(ancestor.id));
                if (by) return { id, status: 'covered', by: by.id };
                return { id, status: 'going' };
            },
        );
        const going = outcomes.filter((entry) => entry.status === 'going').map(({ id }) => id);
        if (going.length) await moreChangeSeqs(tx, workspaceId, going.length);
        const moved = going.length
            ? new Map(
                  (await markTrashed(tx, going, firstSeq, new Date())).map((node) => [
                      node.id,
                      node,
                  ]),
              )
            : new Map<string, NodeRow>();
        inTime();
        return outcomes.map((entry): TrashOutcome => {
            if (entry.status !== 'going') return entry;
            const node = moved.get(entry.id)!;
            return {
                id: entry.id,
                status: 'trashed',
                trashedAt: node.trashedAt!,
                changeSeq: node.changeSeq!,
            };
        });
    });
}

/*
 * An operator's removal on a report: trashed like the owner would, and marked. The mark covers the
 * node and everything in it, by the walk: none of it can be restored, and nobody reaches it through
 * a share or a link (accessFor, authorizeLink). Every live share and link on any of it ends here,
 * for good: a link that lets people add files is emptied as it does (add-links-end.ts).
 */
export async function removeNode(input: { workspaceId: string; nodeId: string }) {
    const { workspaceId, nodeId } = input;
    const { removed, ...ended } = await db.transaction((tx) =>
        removeNodesIn(tx, workspaceId, [nodeId]),
    );
    if (!removed) return { status: 'not-found' as const };
    return { status: 'ok' as const, ...ended };
}
/*
 * The same of several, inside a caller's transaction: resolving a report removes and closes at
 * once. One that is gone, or is the top of its drive, is left out, and so is one inside another of
 * them: that goes with the folder it is in.
 */
export async function removeNodesIn(tx: Tx, workspaceId: string, nodeIds: string[]) {
    const seq = await lockWorkspace(tx, workspaceId);
    const { rows } = await tx.execute<{ id: string }>(sql`
        with recursive up as (
            select id as item, id, parent_id, purged_at from drive_nodes
            where id in ${nodeIds} and workspace_id = ${workspaceId}
              and parent_id is not null and change_seq is not null
            union all
            select up.item, n.id, n.parent_id, n.purged_at
            from up join drive_nodes n on n.id = up.parent_id
        )
        select item as id from up
        group by item
        having bool_and(purged_at is null) and bool_and(id = item or id not in ${nodeIds})
        order by item`);
    const ids = rows.map(({ id }) => id);
    if (!ids.length) return { removed: 0, shares: 0, links: 0 };
    const now = new Date();
    await moreChangeSeqs(tx, workspaceId, ids.length);
    await markTrashed(tx, ids, seq + 1, now, { removed: true });
    const held = await openedWithin(tx, workspaceId, ids);
    if (!held.length) return { removed: ids.length, shares: 0, links: 0 };
    const shares = await tx
        .update(driveShares)
        .set({ revokedAt: now, updatedAt: now })
        .where(and(inArray(driveShares.nodeId, held), isNull(driveShares.revokedAt)))
        .returning({ id: driveShares.id });
    const links = await tx
        .update(driveLinks)
        .set({ revokedAt: now })
        .where(and(inArray(driveLinks.nodeId, held), isNull(driveLinks.revokedAt)))
        .returning({ id: driveLinks.id });
    // What was sent to any of it and never taken in goes too.
    await dropSentFiles(tx, inArray(driveAddLinks.nodeId, held));
    const added = await endAddLinks(tx, inArray(driveAddLinks.nodeId, held));
    return { removed: ids.length, shares: shares.length, links: links.length + added };
}

/*
 * Those of the nodes and of what is in them, at any depth and in the Trash too, that have a live
 * share or a link of either kind, or files sent to them that wait. It walks up from those, not down
 * through the folders, which can hold any number of items. Under the drive's lock, so none is made
 * and nothing moves meanwhile.
 */
async function openedWithin(tx: Tx, workspaceId: string, nodeIds: string[]) {
    const { rows } = await tx.execute<{ held: string }>(sql`
        with recursive held as (
            select node_id from drive_shares
            where workspace_id = ${workspaceId} and revoked_at is null
            union
            select node_id from drive_links
            where workspace_id = ${workspaceId} and revoked_at is null
            union
            select node_id from drive_add_links
            where workspace_id = ${workspaceId} and (revoked_at is null or waiting > 0)
        ),
        up as (
            select node_id as held, node_id as id from held
            union
            select u.held, n.parent_id from up u join drive_nodes n on n.id = u.id
            where u.id not in ${nodeIds} and n.parent_id is not null
        )
        select held from up where id in ${nodeIds}
    `);
    return rows.map(({ held }) => held);
}

/*
 * What removing these items of a report takes, their contents and what is in the Trash there
 * included, for the operator who is asked first.
 *
 * `peoples`: the items people put there: one a person made, or one a link brought that a person has
 * since saved a version of, or is saving one to. What came through a link and nobody wrote to is not
 * among them, also when somebody renamed or shared it; nor is the reported folder, which it is about.
 * `unseen`: the items the report doesn't show, whoever put them there (they came after it, or were
 * more than it holds), and the files sent there that wait.
 * `latest`: the newest change among what is in the items, theirs left out: a number that has moved
 * says that something came or changed, where a count can stay the same. Whoever keeps changing a
 * file can't put off the removal of that file so; in a folder they can, until they are suspended.
 */
export async function goesWith(tx: Tx, workspaceId: string, nodeIds: string[], reportId: string) {
    const { rows } = await tx.execute<{ peoples: number; unseen: number; latest: string }>(sql`
        with recursive down as (
            select id, created_link, change_seq from drive_nodes
            where id in ${nodeIds} and workspace_id = ${workspaceId} and purged_at is null
            union
            select n.id, n.created_link, n.change_seq
            from down join drive_nodes n on n.parent_id = down.id
            where n.purged_at is null
        )
        select
            count(*) filter (where (created_link is null or exists (
                select 1 from file_versions v
                where v.node_id = down.id and v.writer_link is null and v.status <> 'purged'
            )) and not exists (
                select 1 from drive_reports r
                where r.id = ${reportId} and r.node_id = down.id and r.node_kind = 'folder'
            ))::int as peoples,
            count(*) filter (where not exists (
                select 1 from drive_report_items i
                where i.report_id = ${reportId} and i.node_id = down.id
            ))::int as unseen,
            coalesce(max(change_seq) filter (where id not in ${nodeIds}), 0) as latest
        from down where change_seq is not null`);
    const { peoples, unseen, latest } = rows[0]!;
    const held = await openedWithin(tx, workspaceId, nodeIds);
    const [sent] = held.length
        ? await tx
              .select({ waiting: sql<number>`coalesce(sum(${driveAddLinks.waiting}), 0)::int` })
              .from(driveAddLinks)
              .where(inArray(driveAddLinks.nodeId, held))
        : [];
    return { peoples, unseen: unseen + (sent?.waiting ?? 0), latest: Number(latest) };
}

/* Why a node may not come back from the trash, by its walk; null when it may. */
function restoreRefusal(chain: Walk | null, workspaceId: string) {
    if (!changeable(chain, workspaceId)) return 'not-found' as const;
    // Before anything else: what a removed folder holds stays with it, wherever it would go.
    if (chain.removed) return 'removed' as const;
    if (chain.node.trashed_at === null) return 'not-trashed' as const;
    return null;
}

/*
 * Restores a node. If its parent is itself effectively trashed the caller must
 * supply a new home: a rewrapped envelope for the root, applied as a move and a
 * restore in one transaction.
 */
export async function restoreNode(input: {
    workspaceId: string;
    /* The account writing: in a group area, checked again under the lock. */
    writer?: string;
    nodeId: string;
    /*
     * `keyEpoch` as moveNode's: the node key epoch `keyEnvelope` wraps, refused as stale when the
     * node has another by now. The phone apps up to 1.15.0 send none; required once the released
     * apps all send it. `changeSeq` and `sameKey` as moveNode's.
     */
    toRoot?: {
        parentKeyEpoch: number;
        keyEnvelope: Buffer;
        keyEpoch?: number;
        changeSeq?: number;
        sameKey?: boolean;
    };
}) {
    return transactionKeeping(['ok'], async (tx) => {
        const changeSeq = await nextChangeSeq(tx, input.workspaceId, input.writer);
        const found = await walk(tx, input.nodeId);
        const refusal = restoreRefusal(found, input.workspaceId);
        if (refusal) return { status: refusal };
        const chain = found!;
        // A folder above it is itself in the trash: it needs a new home.
        const parentTrashed = chain.trashedAncestors.length > 0;
        // Restoring is not a change either: a folder comes back with the date it had, not today's.
        const set: Partial<typeof driveNodes.$inferInsert> = {
            trashedAt: null,
            changeSeq,
        };
        if (parentTrashed) {
            if (!input.toRoot) return { status: 'parent-trashed' as const };
            // Under the workspace's lock, as a rotation's batch takes it: nothing re-keys the node
            // between this and the envelope's write.
            if (
                !asSeen(chain, input.toRoot.changeSeq) ||
                (input.toRoot.keyEpoch !== undefined &&
                    input.toRoot.keyEpoch !== chain.node.key_epoch)
            ) {
                const [current] = await selectNodes(tx, [input.nodeId]);
                return { status: 'stale' as const, node: current! };
            }
            const root = await walk(tx, chain.rootId);
            if (!root) return { status: 'not-found' as const };
            // A new parent, as a move gives: what a move may not take out of a rotation stays here too.
            if (await heldByRotation(tx, input.workspaceId, chain, root, input.writer))
                return { status: 'rotating' as const };
            const { changeSeq: named, sameKey } = input.toRoot;
            if (!(await mayLeave(tx, { ...input, seen: named !== undefined, sameKey })))
                return { status: 'frozen' as const };
            if (input.toRoot.parentKeyEpoch !== root.node.key_epoch) {
                const [current] = await selectNodes(tx, [chain.rootId]);
                return { status: 'stale' as const, node: current! };
            }
            if (1 + chain.node.height_bound > MAX_DEPTH) return { status: 'too-deep' as const };
            const keeps = await keepKey(tx, {
                workspaceId: input.workspaceId,
                nodeId: input.nodeId,
                writer: input.writer,
                above: chain.ancestors.map((ancestor) => ancestor.id),
                seen: input.toRoot.changeSeq !== undefined,
                sameKey: input.toRoot.sameKey,
                changeSeq,
            });
            if (!keeps) return { status: 'too-many-kept' as const };
            set.parentId = chain.rootId;
            set.parentKeyEpoch = input.toRoot.parentKeyEpoch;
            set.keyEnvelope = input.toRoot.keyEnvelope;
        }
        const [node] = await tx
            .update(driveNodes)
            .set(set)
            .where(eq(driveNodes.id, input.nodeId))
            .returning(nodeColumns);
        if (parentTrashed) {
            const root = await walk(tx, chain.rootId);
            if (root)
                await raiseHeightBounds(
                    tx,
                    [{ id: root.node.id, parentId: null, keyEpoch: root.node.key_epoch }],
                    chain.node.height_bound,
                );
        }
        return { status: 'ok' as const, node: signNodes([node as RawNodeRow])[0]! };
    });
}

export type RestoreRefusal = 'not-found' | 'not-trashed' | 'removed' | 'parent-trashed';
export type RestoreOutcome =
    | { id: string; status: 'restored'; changeSeq: number }
    | { id: string; status: 'refused'; reason: RestoreRefusal };

/*
 * Undo for trashNodes: puts nodes back where they were, in one transaction,
 * as restoreNode does without a new home, each refused one by one. Restoring
 * to the top folder re-wraps a node's key, which only its client can do, so
 * it stays restoreNode's. A node with a folder above it in the trash is refused
 * as `parent-trashed`, unless every such folder comes back in the same
 * request: then it comes back after them, whatever the order given.
 *
 * Each node is walked once, under the lock. Nothing but these nodes' own
 * trashed_at changes in the request, so which come back, and in what order,
 * follows from those walks alone: never a walk per pass, whatever the depth.
 * Change numbers go in the order the nodes come back.
 */
export async function restoreNodes(input: {
    workspaceId: string;
    nodeIds: string[];
    writer: string;
}) {
    const { workspaceId, nodeIds, writer } = input;
    if (nodeIds.length < 1 || nodeIds.length > MAX_NODE_BATCH)
        throw new RangeError(`Restore between 1 and ${MAX_NODE_BATCH} items at a time.`);
    if (new Set(nodeIds).size !== nodeIds.length) throw new RangeError('An item is named twice.');
    return inBatch(async (tx, holding) => {
        const firstSeq = (await lockWorkspace(tx, workspaceId, writer)) + 1;
        const inTime = holding();
        const outcomes = new Map<string, RestoreOutcome>();
        // What may come back, with the folders above each that must come back first.
        const waiting = new Map<string, string[]>();
        for (const id of nodeIds) {
            const chain = await walk(tx, id);
            const refusal = restoreRefusal(chain, workspaceId);
            if (refusal) outcomes.set(id, { id, status: 'refused', reason: refusal });
            else waiting.set(id, chain!.trashedAncestors);
            inTime();
        }
        // In passes, in memory: each takes what has every trashed folder above it back already.
        const back: string[] = [];
        const returned = new Set<string>();
        for (let more = true; more;) {
            more = false;
            for (const [id, above] of waiting)
                if (above.every((folder) => returned.has(folder))) {
                    back.push(id);
                    returned.add(id);
                    waiting.delete(id);
                    more = true;
                }
        }
        for (const id of waiting.keys())
            outcomes.set(id, { id, status: 'refused', reason: 'parent-trashed' });
        if (back.length) await moreChangeSeqs(tx, workspaceId, back.length);
        if (back.length)
            for (const node of await markTrashed(tx, back, firstSeq, null))
                outcomes.set(node.id, {
                    id: node.id,
                    status: 'restored',
                    changeSeq: node.changeSeq!,
                });
        inTime();
        return nodeIds.map((id) => outcomes.get(id)!);
    });
}

/*
 * A trash page's cursor: where the last row stood in the order, as the microseconds
 * of its `trashed_at` and its id, "1790320010367123.<uuid>". Microseconds because
 * that is what Postgres keeps: a millisecond cursor would skip or repeat rows
 * trashed within the same millisecond.
 */
export const TRASH_CURSOR_PATTERN =
    '^[0-9]{1,18}\\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';

export function parseTrashCursor(cursor: string): { micros: bigint; id: string } | null {
    if (!new RegExp(TRASH_CURSOR_PATTERN).test(cursor)) return null;
    const [micros, id] = cursor.split('.') as [string, string];
    return { micros: BigInt(micros), id };
}

const trashedMicros = sql`(extract(epoch from ${driveNodes.trashedAt}) * 1000000)::bigint`;

/* Every node with its own `trashed_at`, newest first (the id breaking ties), with its chain for context. */
export async function listTrash(input: {
    workspaceId: string;
    /* Who asks: each item says whether they may delete it for good (deletes.ts); with nobody, no. */
    asking?: string;
    after?: string;
    limit?: number;
}) {
    const after = input.after === undefined ? null : parseTrashCursor(input.after);
    if (input.after !== undefined && !after) throw new TypeError('Malformed trash cursor');
    return db.transaction(async (tx) => {
        const limit = Math.min(input.limit ?? PAGE_SIZE, PAGE_SIZE);
        const ids = await tx
            .select({ id: driveNodes.id, micros: sql<string>`${trashedMicros}::text` })
            .from(driveNodes)
            .where(
                and(
                    eq(driveNodes.workspaceId, input.workspaceId),
                    sql`${driveNodes.trashedAt} is not null`,
                    isNull(driveNodes.purgedAt),
                    // Keyset on the order itself: older, or as old with a later id.
                    after
                        ? sql`(${trashedMicros} < ${after.micros.toString()}::bigint or (${trashedMicros} = ${after.micros.toString()}::bigint and ${driveNodes.id} > ${after.id}::uuid))`
                        : undefined,
                ),
            )
            .orderBy(desc(driveNodes.trashedAt), asc(driveNodes.id))
            .limit(limit + 1);
        const page = ids.slice(0, limit).map((row) => row.id);
        const nodes = await selectNodes(tx, page);
        const ordered = page.map((id) => nodes.find((node) => node.id === id)!);
        const items = [];
        for (const node of ordered) {
            const chain = await walk(tx, node.id);
            // Under a purged ancestor the row is gone as far as the person is concerned:
            // the fan-out will purge it, and nothing they do here could reach it.
            if (!chain || chain.purged) continue;
            const ancestors = await selectNodes(
                tx,
                chain.ancestors.map((a) => a.id),
            );
            items.push({
                node,
                ancestors: chain.ancestors.map((a) => ancestors.find((row) => row.id === a.id)!),
                // An ancestor is itself in the trash: a restore needs a new home.
                parentTrashed: ancestors.some((ancestor) => ancestor.trashedAt !== null),
            });
        }
        const last = ids[limit - 1];
        const deletable = input.asking
            ? await mayDelete(
                  tx,
                  input.workspaceId,
                  input.asking,
                  items.map((item) => item.node.id),
              )
            : new Set<string>();
        return {
            items: items.map((item) => ({ ...item, mayDelete: deletable.has(item.node.id) })),
            nextCursor: ids.length > limit && last ? `${last.micros}.${last.id}` : null,
        };
    });
}

/* ------------------------------------------------------------------------- */
/* Uploads                                                                    */
/* ------------------------------------------------------------------------- */

/*
 * The upload protocol from the design: begin reserves bytes and inserts pending
 * rows; complete moves open -> completing, finishes at the store (the caller's
 * job, between the two steps), then publishes under the workspace lock after
 * rechecking every precondition; abort and expiry release. `used_bytes` and
 * `reserved_bytes` change only here and in purge, never from a client number.
 */

/*
 * What a workspace may still take, under the locks the reservation needs: a
 * family folder, or a family member's own files, read the family's pool
 * (docs/families-shared-pool.md 3.6, pool.ts); anything else its own
 * allowance. The pool row is locked before the storage row, so reservations
 * anywhere in one pool queue on it and cannot both spend the same free bytes;
 * each workspace still counts its own bytes, so purges and releases are
 * unchanged. Throws PoolMovedError when the owner's family changed under the
 * check: the caller runs its transaction again (settlingPool).
 *
 * `free` is what a reservation is checked against (admit), and what a refusal names. A pool's counts every other
 * part (the family folders, each other member's own files) in whole GiB and only the workspace's own part to the
 * byte (pool.ts PoolPart), so the answers to a run of upload begins, each cancelled once it got through, learn the
 * writer's own bytes and nothing finer than a GiB of anyone else's (docs/families-shared-pool.md 3.6).
 */
export async function freeBytes(tx: Tx, workspaceId: string) {
    return storageFigures(tx, workspaceId, { lock: true });
}

export async function adjustStorage(tx: Tx, workspaceId: string, used: bigint, reserved: bigint) {
    await tx
        .update(workspaceStorage)
        .set({
            usedBytes: sql`${workspaceStorage.usedBytes} + ${used}`,
            reservedBytes: sql`${workspaceStorage.reservedBytes} + ${reserved}`,
            updatedAt: new Date(),
        })
        .where(eq(workspaceStorage.workspaceId, workspaceId));
}

/*
 * The version envelope's length follows the object's suite: the key alone (1), the key with the sizes (2 and 3), or
 * those with the thumbnail's hash and the chunk's size (4).
 */
const ENVELOPE_LENGTHS: Record<number, number> = {
    ...SIZES.versionEnvelope,
    [SIGNED_CONTENT_SUITE]: SIZES.versionEnvelopeV4,
};
export function envelopeLengthFor(contentSuite: number) {
    const length = ENVELOPE_LENGTHS[contentSuite];
    if (length === undefined) throw new Error('Not a content suite this server knows.');
    return length;
}

/*
 * The bytes of versions just purged: back only where no other version of the file has them, since a restored
 * version shares them with the one it came from and a file is charged once for them (restore.ts).
 */
async function giveBack(tx: Tx, workspaceId: string, nodeId: string, objectIds: readonly string[]) {
    if (!objectIds.length) return;
    await tx
        .update(workspaceStorage)
        .set({
            usedBytes: sql`${workspaceStorage.usedBytes} - (
                select coalesce(sum(o.ciphertext_size), 0)::bigint from drive_objects o
                where o.id = any(${uuids(objectIds)})
                  and not exists (select 1 from file_versions v
                                  where v.object_id = o.id and v.node_id = ${nodeId}::uuid
                                    and v.status = 'ready'))`,
            updatedAt: new Date(),
        })
        .where(eq(workspaceStorage.workspaceId, workspaceId));
}

/*
 * When a version's last reference to an object goes, the object row is replaced
 * by an outbox row in the same transaction; the worker takes it from there.
 */
async function retireUnreferenced(
    tx: Tx,
    objectIds: readonly string[],
    /*
     * The versions a limit just took: the replica keeps only their bytes for LIMIT_UNDO_DAYS. Not the bytes of one
     * that some other version had too, which was deleted for another reason.
     */
    byLimit: readonly string[] = [],
) {
    if (!objectIds.length) return;
    const onlyThose = sql`not exists (
        select 1 from file_versions v where v.object_id = gone.id and v.id <> all(${uuids(byLimit)}))`;
    await tx.execute(sql`
        with gone as (
            delete from ${driveObjects} where ${driveObjects.id} = any(${uuids(objectIds)})
              and not exists (select 1 from file_versions v
                              where v.object_id = ${driveObjects.id} and v.status <> 'purged')
            returning id, workspace_id, object_key, status, damaged_at, replicated_at, copy_begun, ciphertext_size,
                content_suite
        )
        insert into ${driveObjectDeletions}
            (object_id, workspace_id, object_key, published, replicated, copy_begun, ciphertext_size, content_suite,
                replica_days)
        select id, workspace_id, object_key, ${publishedWhenRetired}, replicated_at is not null,
            ${copyWhenRetired(sql`status`, sql`copy_begun`)}, ciphertext_size, content_suite,
            ${byLimit.length ? sql`case when ${onlyThose} then ${LIMIT_UNDO_DAYS}::smallint end` : sql`null::smallint`}
        from gone
        on conflict do nothing
    `);
}

/*
 * How long the replica keeps an earlier version that went because of a limit: what it takes in all is what the limit
 * is for. Everything else stays there for REPLICA_UNDO_DAYS (packages/drive jobs.ts).
 */
const LIMIT_UNDO_DAYS = 3;

/* How long a refused upload with an audience waits for its uploader, from its first refusal. */
export const KEPT_UPLOAD_HOURS = 72;
/* And one in suite 4, with an audience or without: the worker may have finished it, and nobody have heard yet. */
export const KEPT_SIGNED_HOURS = 7 * 24;
/* The most one account may have waiting so, over every drive: past it the oldest go (dropOldestKept). */
export const MAX_KEPT_UPLOAD_BYTES = 10n * 1024n * 1024n * 1024n;

/* A new version's record: `keyId`, the name of the file's key it is sealed under, from an app that gives one. */
type VersionInput = {
    id: string;
    contentKeyEnvelope: Buffer;
    signature: Buffer;
    keyId?: Buffer | null;
};
const nameOfKey = (keyId: Buffer | null | undefined, keyEpoch: number) =>
    keyId ? { keyId, keyEpoch } : { keyId: null, keyEpoch: null };
export type UploadBegin = {
    workspaceId: string;
    userId: string;
    /* A new file node, invisible until its first version is ready, or an existing file. */
    node:
        | { existing: false; id: string; parentId: string; envelopes: NodeEnvelopes }
        | {
              existing: true;
              id: string;
              keyEpoch: number;
              expectedVersionId: string | null;
              /*
               * An editor's save: the folder the file was in when the editor checked it. Begin and
               * complete both refuse the version once the file is elsewhere (a move keeps its key
               * epoch and current version, so those two alone would publish it there). Absent: not asked.
               */
              expectedParentId?: string | null;
              /*
               * A save from an editing session (docs/editing-design.md section 3): its random id,
               * and the version it amends, the session's own (null: a new version). Absent: not asked.
               */
              editSession?: { id: string; amends: string | null } | null;
          };
    /* The content-key envelope and the writer's signature over the version statement. */
    version: Omit<VersionInput, 'signature'> & { signature: Buffer | null };
    /* The lattice halves the request brought, of what is signed in version 2. */
    halves?: RequestHalves;
    /*
     * In suite 4: the hashes that come with the begin, and how the store is made to check the parts. The version's
     * signature comes with them where they are all there are, and is null where they aren't (takeParts).
     */
    bytes?: { parts: SentParts['parts']; check: PartCheck };
    /* Suites 2 to 4: the sizes are in the envelope, so the row carries only the declared object size. */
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
    /*
     * The file this upload moves here from another workspace of the same pool: the
     * new file is its copy, re-encrypted on the device under this workspace's keys,
     * and completion removes it (docs/families-shared-pool.md 3.8).
     */
    moveOf?: MoveOf;
    /*
     * Who the person said may open the folder this lands in (audienceDigest), from a member only.
     * Asked here and again when it is published; an upload with one that is refused is kept.
     */
    audience?: Buffer;
};

/*
 * A move's source as the client names it: the file and the version it read, and the change
 * sequence its listing had for it (absent from clients released before it was asked for).
 */
export type MoveOf = { workspaceId: string; nodeId: string; versionId: string; changeSeq?: number };

/* A move's source as begin found it, which completion holds it to. */
type MoveRecord = MoveOf & { changeSeq: number; freedBytes: bigint; by: string };

/*
 * What removing `nodeId` gives back: the bytes of every ready version, the present one and earlier ones, once
 * where several share them, as a file is charged for them (giveBack).
 */
async function bytesFreedBy(tx: Tx, nodeId: string) {
    const stored = tx
        .select({ id: fileVersions.objectId })
        .from(fileVersions)
        .where(and(eq(fileVersions.nodeId, nodeId), eq(fileVersions.status, 'ready')));
    const [row] = await tx
        .select({ bytes: sql<string>`coalesce(sum(${driveObjects.ciphertextSize}), 0)::text` })
        .from(driveObjects)
        .where(inArray(driveObjects.id, stored));
    return BigInt(row?.bytes ?? '0');
}

async function sizeOfVersion(tx: Tx, versionId: string) {
    const [row] = await tx
        .select({ bytes: driveObjects.ciphertextSize })
        .from(fileVersions)
        .innerJoin(driveObjects, eq(driveObjects.id, fileVersions.objectId))
        .where(eq(fileVersions.id, versionId));
    return row?.bytes ?? 0n;
}

/*
 * A manager of the family whose folder `workspaceId` is has paused `userId`'s writes there
 * (group_holds). As of this statement: now() is the transaction's start, and the folder's lock may
 * have been waited for since, past the pause's end.
 */
export async function isHeld(tx: Tx | typeof db, userId: string, workspaceId: string) {
    const [held] = await tx
        .select({ userId: groupHolds.userId })
        .from(groupHolds)
        .innerJoin(workspaces, eq(workspaces.groupId, groupHolds.groupId))
        .where(
            and(
                eq(workspaces.id, workspaceId),
                eq(groupHolds.userId, userId),
                gt(groupHolds.expiresAt, sql`statement_timestamp()`),
            ),
        );
    return held !== undefined;
}

/*
 * The company hook (docs/families-shared-pool.md 6.4): HushOS's own move takes
 * nothing out of a company's area unless the company's policy allows it, for that
 * person or for everyone. Company plans and their policies don't exist yet, so
 * every company area refuses: this is where the rule attaches, not the rule. It
 * stops HushOS's move and nothing more: anyone who can open a company file can
 * save a copy of it, so no copy may say a file "can't leave", only that HushOS
 * won't move it. Personal and family workspaces are always allowed.
 */
async function movePolicyAllows(tx: Tx, sourceWorkspaceId: string, _userId: string) {
    const [row] = await tx
        .select({ kind: groups.kind })
        .from(workspaces)
        .innerJoin(groups, eq(groups.id, workspaces.groupId))
        .where(eq(workspaces.id, sourceWorkspaceId));
    return row?.kind !== 'org';
}

/*
 * Whether a move's source draws from the destination's pool, the destination's
 * figures having been read under the pool's lock (freeBytes): a member's own
 * files and their family's folders while the family's plan is live, or two
 * folders of one family. Under that lock the source owner's membership and the
 * plan are settled (every membership change and billing's pool write take it),
 * so the answer holds until commit. A destination on its own allowance (billing
 * off, no live plan, a group made before billing) shares a pool with nothing,
 * and a company area's pool is never a family's.
 */
async function samePool(tx: Tx, destination: StorageFigures, sourceWorkspaceId: string) {
    if (!destination.pool) return false;
    const source = await storageFigures(tx, sourceWorkspaceId, { lock: false });
    return source?.pool?.groupId === destination.pool.groupId;
}

/*
 * Whether `userId` may move this file out of its drive: a move deletes its source for good, every
 * version of it, so it asks what deleting asks (deletes.ts).
 */
const mayMoveOut = async (tx: Tx, { workspaceId, nodeId }: MoveOf, userId: string) =>
    (await mayDelete(tx, workspaceId, userId, [nodeId])).size > 0;

/*
 * Which of these files `userId` may not move out of the drive, as a move of each is told at begin and
 * again at its end: for an app to ask before it reads any of them. Null for who isn't a member.
 */
export async function staysOnMove(input: {
    workspaceId: string;
    userId: string;
    nodeIds: string[];
}) {
    const { workspaceId, userId, nodeIds } = input;
    return db.transaction(
        async (tx) => {
            if (!(await holdsWorkspace(tx, userId, workspaceId))) return null;
            const may = await mayDelete(tx, workspaceId, userId, nodeIds);
            return nodeIds.filter((id) => !may.has(id));
        },
        { accessMode: 'read only' },
    );
}

/*
 * A move's source at begin (docs/families-shared-pool.md 3.8): a file in another
 * workspace, which the mover holds as a member (never through a share) and may
 * delete for good, at the version they read, and not in the Trash. With the listed change
 * sequence named, nothing at all has been done to it since (a rename or a move keeps
 * its version): completion deletes it, so it must be where the mover saw it. Anything
 * that changed is `move-stale`, as at completion. The destination must be the mover's
 * too: a move lands in their own files or their family's folders, not in a folder
 * someone shares with them. What its versions free is what the move's reservation is
 * lowered by.
 */
async function moveSourceAtBegin(
    tx: Tx,
    input: UploadBegin & { moveOf: MoveOf },
): Promise<
    | MoveRecord
    | { status: 'invalid' | 'not-found' | 'policy' | 'move-stale' | 'move-not-theirs' | 'held' }
> {
    const { moveOf } = input;
    if (input.node.existing || moveOf.workspaceId === input.workspaceId)
        return { status: 'invalid' };
    if (!(await holdsWorkspace(tx, input.userId, input.workspaceId)))
        return { status: 'not-found' };
    if (!(await holdsWorkspace(tx, input.userId, moveOf.workspaceId)))
        return { status: 'not-found' };
    if (!(await movePolicyAllows(tx, moveOf.workspaceId, input.userId)))
        return { status: 'policy' };
    const chain = await walk(tx, moveOf.nodeId);
    if (
        !chain ||
        chain.node.workspace_id !== moveOf.workspaceId ||
        chain.purged ||
        chain.node.kind !== 'file'
    )
        return { status: 'not-found' };
    if (chain.trashed) return { status: 'move-stale' };
    const [node] = await tx
        .select({ currentVersionId: driveNodes.currentVersionId, changeSeq: driveNodes.changeSeq })
        .from(driveNodes)
        .where(eq(driveNodes.id, moveOf.nodeId));
    if (
        !node ||
        node.changeSeq === null ||
        node.currentVersionId !== moveOf.versionId ||
        (moveOf.changeSeq !== undefined && node.changeSeq !== moveOf.changeSeq)
    )
        return { status: 'move-stale' };
    if (!(await mayMoveOut(tx, moveOf, input.userId))) return { status: 'move-not-theirs' };
    // Last, as at completion: a pause ends, and the same move can be made then.
    if (await isHeld(tx, input.userId, moveOf.workspaceId)) return { status: 'held' };
    return {
        ...moveOf,
        changeSeq: node.changeSeq,
        freedBytes: await bytesFreedBy(tx, moveOf.nodeId),
        by: input.userId,
    };
}

/* How long an editing session's version stays amendable, from its making to the amending save's begin. */
export const AMEND_WINDOW_SECONDS = 3600;

/*
 * Whether `versionId` may be amended by a save `userId` began in `sessionId`
 * (docs/editing-design.md sections 3 and 6): a ready version of `nodeId` that an
 * upload of that same session, begun by that same account, published, made less
 * than an hour before `at`, the amending save's begin (null: now, at begin
 * itself). Whose it is and which session made it can't change once it landed,
 * and the hour is counted to the begin, so completion asks the same question
 * and gets the same answer unless the version itself went.
 */
async function amendable(
    tx: Tx,
    input: {
        nodeId: string;
        versionId: string;
        sessionId: string;
        userId: string;
        at: Date | null;
    },
) {
    // As of this statement, not the transaction's start: begin waited for the folder's lock first.
    const at = input.at ? sql`${input.at.toISOString()}::timestamptz` : sql`statement_timestamp()`;
    const [row] = await tx
        .select({ id: fileVersions.id })
        .from(fileVersions)
        .innerJoin(
            driveUploads,
            and(
                eq(driveUploads.versionId, fileVersions.id),
                eq(driveUploads.nodeId, fileVersions.nodeId),
            ),
        )
        .where(
            and(
                eq(fileVersions.id, input.versionId),
                eq(fileVersions.nodeId, input.nodeId),
                eq(fileVersions.status, 'ready'),
                eq(driveUploads.status, 'completed'),
                eq(driveUploads.editSessionId, input.sessionId),
                eq(driveUploads.editedBy, input.userId),
                // And the version is this account's writing, as signed: the writer, or the writer a key
                // change kept (a re-keyed version is signed by the account that re-keyed it, with the
                // writer kept as its origin). An attach by another account on an older server, which
                // re-signs without clearing the upload's session, never leaves it amendable.
                sql`coalesce(${fileVersions.originSignerId}, ${fileVersions.signerId}) = ${input.userId}`,
                sql`${fileVersions.createdAt} > ${at} - make_interval(secs => ${AMEND_WINDOW_SECONDS})`,
            ),
        )
        .limit(1);
    return row !== undefined;
}

/*
 * The account's own row, for a write that names it as a version's signer: the database takes the lock then. After the
 * drive's and before any upload's, as deleting the account takes them.
 */
export async function lockWriter(tx: Tx, userId: string) {
    await tx.select({ id: users.id }).from(users).where(eq(users.id, userId)).for('key share');
}

/*
 * The upload an earlier `beginUpload` of this very input made, still open: the answer to it was lost,
 * and the app asked again. Everything the first one stored is what this one says, or it isn't that
 * one: null, and the ids being taken refuses it as they do anyone's. Under the folder's lock, as the
 * first was made, so two at the same moment are one upload and one reservation.
 */
async function begunAlready(tx: Tx, input: UploadBegin) {
    const { node, version, object, moveOf } = input;
    const found = tx
        .select({
            id: driveUploads.id,
            node: driveNodes,
            version: fileVersions,
            object: driveObjects,
            upload: driveUploads,
        })
        .from(driveUploads)
        .innerJoin(fileVersions, eq(fileVersions.id, driveUploads.versionId))
        .innerJoin(driveNodes, eq(driveNodes.id, driveUploads.nodeId))
        .innerJoin(driveObjects, eq(driveObjects.id, driveUploads.objectId))
        .where(
            and(
                eq(driveUploads.workspaceId, input.workspaceId),
                eq(driveUploads.versionId, version.id),
                eq(driveUploads.status, 'open'),
                eq(fileVersions.writtenBy, input.userId),
                // In suite 4 it is signed at its end: whether that was since, and what is sent now, is takeParts'.
                input.bytes ? undefined : eq(fileVersions.signerId, input.userId),
            ),
        );
    // One in suite 4 may be given more hashes just now, which takes its own lock and not the folder's (addParts).
    const [row] = await (input.bytes ? found.for('update', { of: driveUploads }) : found);
    if (!row) return null;
    // By the time it is now: a time in the query may be from before its lock was waited for.
    const over = row.upload.expiresAt.getTime() <= Date.now();
    // Out of time, one in suite 4 is still said to be that one; of the others the ids are only taken.
    if (over && !input.bytes) return null;
    const keyEpoch = node.existing ? node.keyEpoch : node.envelopes.keyEpoch;
    const session = (node.existing && node.editSession) || null;
    const asked = {
        nodeId: node.id,
        newNode: !node.existing,
        keyEpoch,
        ...(node.existing
            ? { expectedVersionId: node.expectedVersionId }
            : {
                  parentId: node.parentId,
                  ...node.envelopes,
                  metadataSignerId: input.userId,
                  metadataVersion: 1,
              }),
        expectedParentId: (node.existing && node.expectedParentId) || null,
        editSessionId: session?.id ?? null,
        amendsVersionId: session?.amends ?? null,
        contentKeyEnvelope: version.contentKeyEnvelope,
        signature: input.bytes ? null : version.signature,
        name: nameOfKey(version.keyId, keyEpoch),
        object: {
            id: object.id,
            objectKey: object.objectKey,
            contentSuite: object.contentSuite,
            chunkSize: object.chunkSize,
            chunkCount: object.chunkCount,
            contentNonce: object.contentNonce,
            ciphertextSize: object.ciphertextSize,
        },
        audience: input.audience ?? null,
        move: moveOf
            ? [moveOf.workspaceId, moveOf.nodeId, moveOf.versionId, input.userId]
            : [null, null, null, null],
        moveChangeSeq: moveOf?.changeSeq ?? row.upload.moveChangeSeq,
    };
    const made = {
        nodeId: row.upload.nodeId,
        newNode: row.upload.newNode,
        keyEpoch: row.upload.keyEpoch,
        ...(node.existing
            ? { expectedVersionId: row.upload.expectedVersionId }
            : {
                  parentId: row.node.parentId,
                  parentKeyEpoch: row.node.parentKeyEpoch,
                  keyEnvelope: row.node.keyEnvelope,
                  metadataEnvelope: row.node.metadataEnvelope,
                  metadataSignature: row.node.metadataSignature,
                  metadataSignerId: row.node.metadataSignerId,
                  metadataVersion: row.node.metadataVersion,
              }),
        expectedParentId: row.upload.expectedParentId,
        editSessionId: row.upload.editSessionId,
        amendsVersionId: row.upload.amendsVersionId,
        contentKeyEnvelope: row.version.contentKeyEnvelope,
        signature: input.bytes ? null : row.version.signature,
        name: { keyId: row.version.keyId, keyEpoch: row.version.keyEpoch },
        object: {
            id: row.object.id,
            objectKey: row.object.objectKey,
            contentSuite: row.object.contentSuite,
            chunkSize: row.object.chunkSize,
            chunkCount: row.object.chunkCount,
            contentNonce: row.object.contentNonce,
            ciphertextSize: row.object.ciphertextSize,
        },
        audience: row.upload.audience,
        move: [
            row.upload.moveWorkspaceId,
            row.upload.moveNodeId,
            row.upload.moveVersionId,
            row.upload.moveBy,
        ],
        moveChangeSeq: row.upload.moveChangeSeq,
    };
    return isDeepStrictEqual(asked, made)
        ? { id: row.id, over, partCheck: row.upload.partCheck }
        : null;
}

export async function beginUpload(input: UploadBegin) {
    return withRoom(() => settlingPool(() => beginUploadOnce(input)));
}

async function beginUploadOnce(input: UploadBegin) {
    const signed = input.object.contentSuite === SIGNED_CONTENT_SUITE;
    if (signed !== (input.bytes !== undefined))
        throw new Error('Only an upload in suite 4 has its hashes sent.');
    return transactionKeeping(['ok'], async (tx) => {
        /* What comes with a begin in suite 4 beside the file itself: all of it is taken, or nothing is begun. */
        const taking = async (id: string, partCheck: PartCheck | null) => {
            if (!input.bytes) return null;
            const { workspaceId, node, version, object, halves, moveOf } = input;
            const upload = {
                id,
                workspaceId,
                nodeId: node.id,
                versionId: version.id,
                objectId: object.id,
            };
            const { chunkCount, ciphertextSize, contentNonce } = object;
            const taken = await takeParts(
                tx,
                {
                    ...upload,
                    chunkCount,
                    ciphertextSize,
                    contentNonce,
                    partCheck,
                    from: moveOf ?? null,
                },
                input.userId,
                { parts: input.bytes.parts, signature: version.signature, halves },
            );
            return taken.status === 'ok' ? null : taken;
        };
        /* The one that was begun by this very request before (begunAlready). */
        const goingOn = async ({
            id,
            over,
            partCheck,
        }: {
            id: string;
            over: boolean;
            partCheck: PartCheck | null;
        }) => {
            if (over) return { status: 'expired' as const };
            return (
                (await taking(id, partCheck)) ?? {
                    status: 'ok' as const,
                    uploadId: id,
                    again: true as const,
                }
            );
        };
        // Whether they may write there is asked below, of the very folder or file (`standing`), and
        // answered, not thrown: the caller has an upload open at the store to let go of.
        await lockWorkspace(tx, input.workspaceId);
        if (signed) await lockWriter(tx, input.userId);
        let keyEpoch: number;
        let expectedVersionId: string | null = null;
        /* Where it lands, and the share it is written through (null: a member). */
        let place: { chain: Walk; shareId: string | null };
        if (input.node.existing) {
            const chain = await walk(tx, input.node.id);
            if (
                !chain ||
                chain.node.workspace_id !== input.workspaceId ||
                chain.purged ||
                chain.node.kind !== 'file'
            )
                return { status: 'not-found' as const };
            const { refused, shareId } = await standing(tx, input.userId, chain);
            if (refused) return { status: refused };
            place = { chain, shareId };
            const again = await begunAlready(tx, input);
            if (again) return goingOn(again);
            // An editor's save (held to a folder) finds a trashed file, or one in a trashed folder,
            // gone from where it looked: stale, so it offers the moved-or-deleted choices. Naming
            // no current version, as completion does for a file gone from its folder.
            if (chain.trashed)
                return input.node.expectedParentId
                    ? { status: 'stale' as const, currentVersionId: null }
                    : { status: 'trashed' as const };
            // A new version goes under the file's own key: one the walk has not reached is a key
            // a removed member may hold (the same rule as for a new node's parent).
            if (await underUnrotatedParent(tx, input.workspaceId, chain))
                return { status: 'rotating' as const };
            if (await inFrozen(tx, input.node.id)) return { status: 'frozen' as const };
            const [current] = await tx
                .select({ currentVersionId: driveNodes.currentVersionId })
                .from(driveNodes)
                .where(eq(driveNodes.id, input.node.id));
            const currentVersionId = current?.currentVersionId ?? null;
            // Nobody's yet: its first upload has not published it, so there is nothing to add to.
            if (currentVersionId === null) return { status: 'not-found' as const };
            // Moved since the editor looked: refused as a version race is (the client finds it gone
            // from its folder), naming no version. Asked first: a file moved and re-keyed must never
            // be answered with a version, which a client would offer to save on top of where it isn't.
            if (input.node.expectedParentId && chain.node.parent_id !== input.node.expectedParentId)
                return { status: 'stale' as const, currentVersionId: null };
            // Every `stale` below names the version current now (docs/editing-design.md section 6):
            // one that is still the version the save started from is a key that moved, or an amend
            // refused (which says so), never someone else's save.
            if (
                chain.node.key_epoch !== input.node.keyEpoch ||
                (await isPastKey(tx, input.node.id, input.version.keyId))
            )
                return { status: 'stale' as const, currentVersionId };
            expectedVersionId = currentVersionId;
            if (expectedVersionId !== input.node.expectedVersionId)
                return { status: 'stale' as const, currentVersionId };
            // A later save in an editing session amends the session's own version: only while it
            // is the current one, was published by this account in this session, within the hour.
            const amends = input.node.editSession?.amends ?? null;
            if (
                amends !== null &&
                (amends !== currentVersionId ||
                    !(await amendable(tx, {
                        nodeId: input.node.id,
                        versionId: amends,
                        sessionId: input.node.editSession!.id,
                        userId: input.userId,
                        at: null,
                    })))
            )
                // Said apart from a key that moved: the client saves a new version instead, at once.
                return { status: 'stale' as const, currentVersionId, amendRefused: true as const };
            keyEpoch = input.node.keyEpoch;
        } else {
            const parent = await walk(tx, input.node.parentId);
            if (
                !parent ||
                parent.node.workspace_id !== input.workspaceId ||
                parent.purged ||
                parent.node.kind !== 'folder'
            )
                return { status: 'not-found' as const };
            const { refused, shareId } = await standing(tx, input.userId, parent);
            if (refused) return { status: refused };
            place = { chain: parent, shareId };
            const again = await begunAlready(tx, input);
            if (again) return goingOn(again);
            if (parent.trashed) return { status: 'parent-trashed' as const };
            if (await underUnrotatedParent(tx, input.workspaceId, parent))
                return { status: 'rotating' as const };
            if (await inFrozen(tx, input.node.parentId)) return { status: 'frozen' as const };
            if (parent.depth + 1 > MAX_DEPTH) return { status: 'too-deep' as const };
            if (input.node.envelopes.parentKeyEpoch !== parent.node.key_epoch)
                return { status: 'stale' as const };
            if (!(await epochWasAllocated(tx, input.workspaceId, input.node.envelopes.keyEpoch)))
                return { status: 'stale' as const };
            keyEpoch = input.node.envelopes.keyEpoch;
        }
        if (input.audience) {
            // A share's editor isn't told who else can open the folder, not even by a yes or a no.
            if (place.shareId !== null) return { status: 'not-found' as const };
            const audience = await audienceAt(tx, input.workspaceId, pathOf(place.chain));
            if (!input.audience.equals(audienceDigest(audience)))
                return { status: 'audience-changed' as const, audience };
        }
        const records: SentRecord[] = [];
        if (!input.node.existing)
            records.push(
                metadataSigned(input.workspaceId, input.node.id, 'file', 1, input.node.envelopes),
            );
        // Only version 3 keys sign the bytes: said now and not once they are all sent.
        if (signed) {
            if ((await listVersionOf(tx, input.userId)) === 1) throw new NeedsIdentityV3Error();
        } else {
            // And with it on, an account that has them begins nothing without: only what it had begun goes on, above.
            if (identityV3.files && (await listVersionOf(tx, input.userId)) === 2)
                return { status: 'unsupported' as const };
            if (!input.version.signature) return { status: 'bad-signature' as const };
            records.push(
                versionSigned({
                    workspaceId: input.workspaceId,
                    nodeId: input.node.id,
                    versionId: input.version.id,
                    objectId: input.object.id,
                    contentSuite: input.object.contentSuite,
                    contentRoot: null,
                    contentKeyEnvelope: input.version.contentKeyEnvelope,
                    signature: input.version.signature,
                }),
            );
        }
        const checked = await checkRecords(tx, input.userId, records, input.halves);
        if (!checked) return { status: 'bad-signature' as const };
        const versionRecord = signed ? undefined : checked.at(-1);
        const name = input.node.existing ? undefined : checked[0];
        let move: MoveRecord | null = null;
        if (input.moveOf) {
            const source = await moveSourceAtBegin(tx, { ...input, moveOf: input.moveOf });
            if ('status' in source) return { status: source.status };
            // Named by its version alone, it may have been signed anew since the app read it.
            if (await overclaims(tx, { name, version: versionRecord }, source))
                return {
                    status: input.moveOf.changeSeq === undefined ? 'move-stale' : 'bad-signature',
                } as const;
            move = source;
        }
        const storage = await freeBytes(tx, input.workspaceId);
        if (!storage) return { status: 'not-found' as const };
        // Within one pool a move is pool-neutral: it reserves only what the copy takes beyond
        // what the source frees, so a move into a full pool still goes. Across two (billing
        // off, no live plan, a company area) the source frees another allowance, so the copy
        // is charged in full, as an upload is. Either way completion removes the source.
        const size = input.object.ciphertextSize;
        const pooled = move !== null && (await samePool(tx, storage, move.workspaceId));
        const beyond = (freed: bigint) => (size > freed ? size - freed : 0n);
        const stored = move && pooled ? beyond(move.freedBytes) : size;
        // Its earlier versions aren't there for it to lean on once they may be cleared while it is under way.
        const reserve =
            move && pooled && versionsEnv.DRIVE_KEEP_VERSIONS_ENABLED
                ? beyond(await sizeOfVersion(tx, move.versionId))
                : stored;
        if (reserve > 0n) {
            const admitted = await admit(tx, input.workspaceId, storage, { stored, live: reserve });
            if (admitted.status !== 'ok') return admitted;
        }
        await adjustStorage(tx, input.workspaceId, 0n, reserve);
        const kept = await keepSignatures(tx, checked);
        const versionSignature = (versionRecord && kept.at(-1)) ?? null;
        const metadataSignature = name && kept[0];
        if (!input.node.existing) {
            const [node] = await tx
                .insert(driveNodes)
                .values({
                    id: input.node.id,
                    workspaceId: input.workspaceId,
                    parentId: input.node.parentId,
                    kind: 'file',
                    ...input.node.envelopes,
                    metadataSignature: metadataSignature!,
                    metadataSignerId: input.userId,
                    createdBy: input.userId,
                    changeSeq: null,
                })
                .onConflictDoNothing()
                .returning({ id: driveNodes.id });
            if (!node) return { status: 'conflict' as const };
        }
        // Client-generated ids: one already taken, in this workspace or any other, is the
        // same refusal as a taken node id, and undoes the reservation above. So is an object's that
        // was let go of (insertObject).
        const object = await insertObject(tx, {
            id: input.object.id,
            workspaceId: input.workspaceId,
            objectKey: input.object.objectKey,
            contentSuite: input.object.contentSuite,
            chunkSize: input.object.chunkSize,
            chunkCount: input.object.chunkCount,
            contentNonce: input.object.contentNonce,
            plaintextSize: null,
            ciphertextSize: input.object.ciphertextSize,
            status: 'pending',
        });
        if (!object) return { status: 'conflict' as const };
        const [version] = await tx
            .insert(fileVersions)
            .values({
                id: input.version.id,
                nodeId: input.node.id,
                workspaceId: input.workspaceId,
                objectId: input.object.id,
                contentKeyEnvelope: input.version.contentKeyEnvelope,
                ...nameOfKey(input.version.keyId, keyEpoch),
                signerId: versionSignature && input.userId,
                signature: versionSignature,
                writtenBy: input.userId,
                status: 'pending',
                ...newVersion(),
            })
            .onConflictDoNothing()
            .returning({ id: fileVersions.id });
        if (!version) return { status: 'conflict' as const };
        const [upload] = await tx
            .insert(driveUploads)
            .values({
                workspaceId: input.workspaceId,
                nodeId: input.node.id,
                versionId: input.version.id,
                objectId: input.object.id,
                objectKey: input.object.objectKey,
                keyEpoch,
                expectedVersionId,
                expectedParentId: (input.node.existing && input.node.expectedParentId) || null,
                ...(input.node.existing &&
                    input.node.editSession && {
                        editSessionId: input.node.editSession.id,
                        editedBy: input.userId,
                        amendsVersionId: input.node.editSession.amends,
                    }),
                newNode: !input.node.existing,
                multipartId: input.multipartId,
                reservedBytes: reserve,
                expiresAt: input.expiresAt,
                status: 'open',
                audience: input.audience ?? null,
                begunBy: input.audience ? input.userId : null,
                partCheck: input.bytes?.check ?? null,
                ...(move && {
                    moveWorkspaceId: move.workspaceId,
                    moveNodeId: move.nodeId,
                    moveVersionId: move.versionId,
                    moveChangeSeq: move.changeSeq,
                    moveFreedBytes: move.freedBytes,
                    moveBy: move.by,
                }),
            })
            // The one conflict left is drive_uploads_one_move_idx: another move of the same
            // file is under way, and its source's bytes can't lower two reservations.
            .onConflictDoNothing()
            .returning({ id: driveUploads.id });
        if (!upload) return { status: 'moving' as const };
        return (
            (await taking(upload.id, input.bytes?.check ?? null)) ?? {
                status: 'ok' as const,
                uploadId: upload.id,
                again: false,
            }
        );
    });
}

/* An upload that carries no name record, or no longer. */
const NO_NAME = {
    nameVersion: null,
    nameKeyEpoch: null,
    nameEnvelope: null,
    nameSignature: null,
    nameChangeSeq: null,
};
/* What an upload carried only until it ended. */
const ENDED = { ...NO_NAME, audience: null, refusedFor: null, refusedAt: null };
export const uploadColumns = {
    id: driveUploads.id,
    workspaceId: driveUploads.workspaceId,
    nodeId: driveUploads.nodeId,
    versionId: driveUploads.versionId,
    objectId: driveUploads.objectId,
    keyEpoch: driveUploads.keyEpoch,
    expectedVersionId: driveUploads.expectedVersionId,
    expectedParentId: driveUploads.expectedParentId,
    editSessionId: driveUploads.editSessionId,
    editedBy: driveUploads.editedBy,
    begunBy: driveUploads.begunBy,
    amendsVersionId: driveUploads.amendsVersionId,
    newNode: driveUploads.newNode,
    multipartId: driveUploads.multipartId,
    reservedBytes: driveUploads.reservedBytes,
    expiresAt: driveUploads.expiresAt,
    status: driveUploads.status,
    completingAt: driveUploads.completingAt,
    createdAt: driveUploads.createdAt,
    nameVersion: driveUploads.nameVersion,
    nameKeyEpoch: driveUploads.nameKeyEpoch,
    nameEnvelope: driveUploads.nameEnvelope,
    nameSignature: driveUploads.nameSignature,
    nameChangeSeq: driveUploads.nameChangeSeq,
    audience: driveUploads.audience,
    refusedFor: driveUploads.refusedFor,
    refusedAt: driveUploads.refusedAt,
    objectKey: driveUploads.objectKey,
    partCheck: driveUploads.partCheck,
    contentSuite: driveObjects.contentSuite,
    contentNonce: driveObjects.contentNonce,
    chunkSize: driveObjects.chunkSize,
    chunkCount: driveObjects.chunkCount,
    ciphertextSize: driveObjects.ciphertextSize,
};
/* The object framing is null once the object row was retired (aborted uploads). */
export type UploadRow = Omit<
    { [K in keyof typeof uploadColumns]: (typeof uploadColumns)[K]['_']['data'] },
    | 'partCheck'
    | 'contentSuite'
    | 'contentNonce'
    | 'chunkSize'
    | 'chunkCount'
    | 'ciphertextSize'
    | 'expectedVersionId'
    | 'expectedParentId'
    | 'editSessionId'
    | 'editedBy'
    | 'amendsVersionId'
    | keyof typeof ENDED
> & {
    expectedVersionId: string | null;
    expectedParentId: string | null;
    editSessionId: string | null;
    editedBy: string | null;
    amendsVersionId: string | null;
    nameVersion: number | null;
    nameKeyEpoch: number | null;
    nameEnvelope: Buffer | null;
    nameSignature: KeptSignature | null;
    nameChangeSeq: number | null;
    audience: Buffer | null;
    refusedFor: UploadRefusal | null;
    refusedAt: Date | null;
    partCheck: PartCheck | null;
    contentSuite: number | null;
    contentNonce: Buffer | null;
    chunkSize: number | null;
    chunkCount: number | null;
    ciphertextSize: bigint | null;
};

export async function getUpload(workspaceId: string, uploadId: string): Promise<UploadRow | null> {
    const [row] = await db
        .select(uploadColumns)
        .from(driveUploads)
        .leftJoin(driveObjects, eq(driveObjects.id, driveUploads.objectId))
        .where(and(eq(driveUploads.id, uploadId), eq(driveUploads.workspaceId, workspaceId)));
    return (row as UploadRow | undefined) ?? null;
}

/* Those of these uploads that there are, in any order. */
export async function getUploads(workspaceId: string, uploadIds: string[]) {
    const rows = await db
        .select(uploadColumns)
        .from(driveUploads)
        .leftJoin(driveObjects, eq(driveObjects.id, driveUploads.objectId))
        .where(and(eq(driveUploads.workspaceId, workspaceId), inArray(driveUploads.id, uploadIds)));
    return rows as UploadRow[];
}

/*
 * When an attempt to finish an upload begins, which is also what it is told from others by (finishCompleting): later than
 * the one before it in any case, by the database's clock alone and as fine as it is read again.
 */
export const nextAttempt = sql`date_trunc('milliseconds', greatest(clock_timestamp(),
    ${driveUploads.completingAt} + interval '1 millisecond'))`.mapWith(driveUploads.completingAt);

/* `hours` from now, and never past `most` hours after the upload began, by the clock and not by when this began. */
export const moreTime = ({ hours, most }: { hours: number; most: number }) =>
    sql`least(clock_timestamp() + make_interval(hours => ${hours}), ${driveUploads.createdAt} + make_interval(hours => ${most}))`;

/*
 * More time for an upload, for whoever began it: `hours` from now, never past `most` hours after it
 * began. How it stands then: null for one that is gone. One that isn't open any more
 * gets none, and one that ended stays ended, for the sweep may be letting go of it. Nor does anybody
 * who may not write here now, held or without access any more: it would keep their room taken all the
 * longer. A move keeps the time it began with: what it moves, and the room it reckons with, may be out
 * of their reach by now. What it reserves doesn't change.
 */
export async function extendUpload(
    workspaceId: string,
    uploadId: string,
    userId: string,
    time: { hours: number; most: number },
) {
    return db.transaction(async (tx) => {
        // Under the workspace's lock, which ending a share or a membership takes too. The time is the
        // clock's below: now() is when this began, before it waited for the lock.
        await lockWorkspace(tx, workspaceId);
        const its = and(eq(driveUploads.id, uploadId), eq(driveUploads.workspaceId, workspaceId));
        const [at] = await tx.select({ nodeId: driveUploads.nodeId }).from(driveUploads).where(its);
        const may = at && (await standing(tx, userId, await walk(tx, at.nodeId)));
        if (may && !may.refused)
            await tx
                .update(driveUploads)
                .set({ expiresAt: moreTime(time) })
                .where(
                    and(
                        its,
                        inArray(
                            driveUploads.versionId,
                            tx
                                .select({ id: fileVersions.id })
                                .from(fileVersions)
                                .where(eq(fileVersions.writtenBy, userId)),
                        ),
                        eq(driveUploads.status, 'open'),
                        isNull(driveUploads.moveNodeId),
                        gt(driveUploads.expiresAt, sql`clock_timestamp()`),
                    ),
                );
        const [stands] = await tx
            .select({ status: driveUploads.status, expiresAt: driveUploads.expiresAt })
            .from(driveUploads)
            .where(its);
        return stands ?? null;
    });
}

/*
 * The uploads `userId` began with these versions here, whatever became of them: a batch sent again,
 * its answer lost, is told of what it began and begins nothing twice.
 */
export async function uploadsOfVersions(workspaceId: string, userId: string, versionIds: string[]) {
    if (!versionIds.length) return [];
    const rows = await db
        .select(uploadColumns)
        .from(driveUploads)
        .innerJoin(fileVersions, eq(fileVersions.id, driveUploads.versionId))
        .leftJoin(driveObjects, eq(driveObjects.id, driveUploads.objectId))
        .where(
            and(
                eq(driveUploads.workspaceId, workspaceId),
                inArray(driveUploads.versionId, versionIds),
                eq(fileVersions.writtenBy, userId),
            ),
        );
    return rows as UploadRow[];
}

/* A file's name record sent with its completion: renameNode's fields. */
export type CompletedName = {
    metadataVersion: number; // the version it replaces
    keyEpoch: number; // the epoch it was encrypted under
    metadataEnvelope: Buffer;
    /* Signed over the version it will have: the one it replaces, plus one. */
    metadataSignature: Buffer;
    /* As moveNode's: never for a new file, which has none. */
    changeSeq?: number;
};

/*
 * Step one of complete: open -> completing. A repeat while completing is allowed (a retry).
 * With the writer named, a group area re-checks under the area's lock that they may still
 * write there; the area row first, as finishCompleting takes it, then the upload.
 * And what the upload came to is told only to someone who may still write its file, or began it
 * (hadLanded).
 *
 * `name` is the file's name record sealed again now that all its bytes were read. Only whoever
 * began the upload may send one, and only the first request's counts: a repeat's is ignored, as
 * its parts are once the store has them. It is kept with the upload, so that the worker
 * publishes it as the route would, and looked at again when it is (nameToPublish).
 *
 * `audience`: who may open the folder, as the person has said yes to by now. Only whoever began the
 * upload may name one, and only of an upload begun with one. It takes the place of begin's, and it is
 * what starts a refused upload again (kept, in settleCompletion): its object is whole at the store,
 * so nothing is sent twice. One whose keys changed is refused again: it needs new ones (attachUpload).
 *
 * `partCount`: how many parts the request lists. Asked before anything is changed: a request that
 * finishes nothing is no attempt, and gives the upload no more time.
 */
export async function startCompleting(
    workspaceId: string,
    uploadId: string,
    writer?: string,
    name?: CompletedName,
    audience?: Buffer,
    halves?: RequestHalves,
    partCount?: number,
) {
    return db.transaction(async (tx) => {
        if (writer) await requireStillWriter(tx, workspaceId, writer);
        const [read] = await tx
            .select({ ...uploadColumns, nextAttempt })
            .from(driveUploads)
            .leftJoin(driveObjects, eq(driveObjects.id, driveUploads.objectId))
            .where(and(eq(driveUploads.id, uploadId), eq(driveUploads.workspaceId, workspaceId)))
            .for('update', { of: driveUploads });
        if (!read) return { status: 'not-found' as const };
        /* This attempt: asked again it is one of its own, which the expiry job leaves alone for its hour. */
        const { nextAttempt: completingAt, ...upload } = read;
        const landed = upload.status === 'completed' ? await nodeOf(tx, upload.nodeId) : null;
        const chain = writer ? await walk(tx, upload.nodeId) : null;
        if (hadLanded(upload, chain, writer, audience))
            return { status: 'completed' as const, node: null, shareId: null };
        const asks = writer ? await standing(tx, writer, chain) : null;
        if (asks?.refused) return { status: asks.refused };
        if (upload.status === 'completed')
            return {
                status: 'completed' as const,
                node: landed,
                shareId: asks?.shareId ?? null,
            };
        if (upload.status === 'aborted') return { status: 'aborted' as const };
        if (audience) {
            // A member still, as at begin: a share's editor could try sets until one fits.
            const own = writer && (await uploaderOf(tx, upload.versionId)) === writer;
            if (!own || asks?.shareId !== null) return { status: 'not-found' as const };
            if (!upload.audience) return { status: 'no-audience' as const };
        }
        const again =
            upload.status === 'conflicted' && audience !== undefined && upload.refusedAt !== null;
        if (upload.status === 'conflicted' && !again)
            return { status: 'conflicted' as const, upload };
        // In suite 4 the signature is the last thing to come, and nothing finishes without it. With it, the time
        // running out ends nothing by itself: only that somebody lets go of it does.
        const inFour = upload.contentSuite === SIGNED_CONTENT_SUITE;
        const signed = !inFour || (await isSigned(tx, upload.versionId));
        const goesOn =
            upload.status === 'completing' || (upload.status === 'open' && inFour && signed);
        if (!goesOn && upload.expiresAt.getTime() <= Date.now())
            return { status: 'expired' as const };
        // In suite 4 the store is asked for the parts, and no list of them is taken.
        if (partCount !== undefined && (inFour || partCount !== upload.chunkCount))
            return { status: 'parts-missing' as const };
        if (!signed) return { status: 'signature-due' as const };
        if (upload.status === 'open') {
            let checked: CheckedRecord | undefined;
            if (name) {
                const by = await uploaderOf(tx, upload.versionId);
                const record = metadataSigned(
                    workspaceId,
                    upload.nodeId,
                    'file',
                    name.metadataVersion + 1,
                    name,
                );
                if (by && by === writer)
                    checked = (await checkRecords(tx, by, [record], halves))?.[0];
                if (
                    !checked ||
                    (await overclaims(tx, { name: checked }, { ...name, nodeId: upload.nodeId }))
                )
                    return { status: 'bad-signature' as const };
            }
            const [nameSignature] = checked ? await keepSignatures(tx, [checked]) : [];
            await tx
                .update(driveUploads)
                .set({
                    status: 'completing',
                    completingAt,
                    ...(name &&
                        nameSignature && {
                            nameVersion: name.metadataVersion,
                            nameKeyEpoch: name.keyEpoch,
                            nameEnvelope: name.metadataEnvelope,
                            nameSignature,
                            nameChangeSeq: name.changeSeq ?? null,
                        }),
                })
                .where(eq(driveUploads.id, uploadId));
        }
        if (upload.status === 'completing')
            await tx
                .update(driveUploads)
                .set({ completingAt })
                .where(eq(driveUploads.id, uploadId));
        // Only once nothing above refused the request: a yes that came with a bad record is none.
        if (audience)
            await tx
                .update(driveUploads)
                .set({ audience, ...(again && { status: 'completing', completingAt }) })
                .where(eq(driveUploads.id, uploadId));
        // Fail early on a version race; the authoritative check runs again under the lock.
        const [node] = await tx
            .select({
                currentVersionId: driveNodes.currentVersionId,
                keyEpoch: driveNodes.keyEpoch,
                parentId: driveNodes.parentId,
            })
            .from(driveNodes)
            .where(eq(driveNodes.id, upload.nodeId));
        const stale =
            !node ||
            node.keyEpoch !== upload.keyEpoch ||
            (!upload.newNode && node.currentVersionId !== upload.expectedVersionId) ||
            (upload.expectedParentId !== null && node.parentId !== upload.expectedParentId);
        return {
            status: 'ok' as const,
            upload: { ...(upload as UploadRow), completingAt },
            stale,
        };
    });
}

/* A finished upload's file as it is now. */
async function nodeOf(tx: Tx, nodeId: string) {
    const [node] = await selectNodes(tx, [nodeId]);
    return node ?? null;
}

/*
 * Who began an upload: its version's signer, which nothing changes while the upload is live; or its writer, while a
 * version in suite 4 isn't signed yet.
 */
export async function uploaderOf(tx: Tx, versionId: string) {
    const [version] = await tx
        .select({ signerId: fileVersions.signerId, writtenBy: fileVersions.writtenBy })
        .from(fileVersions)
        .where(eq(fileVersions.id, versionId));
    return version?.signerId ?? version?.writtenBy ?? null;
}

/*
 * An upload that became a file, and the file (or a folder it was in) was deleted for good since. Its
 * own beginner is told that it had landed, when the answer to its completion was lost: "not found"
 * would have a phone send again what was deleted on purpose. Only in answer to a request with an
 * audience, whose upload ends with nobody watching, and to nobody else: `standing` refuses them.
 */
const hadLanded = (
    upload: { status: string; begunBy: string | null },
    chain: Walk | null,
    writer: string | undefined,
    audience: Buffer | undefined,
) =>
    audience !== undefined &&
    upload.status === 'completed' &&
    chain?.purged === true &&
    upload.begunBy === writer;

/*
 * Whether `userId` may write this node now, asked in the transaction that publishes on it or
 * answers about it: `refused` says why not (no access, an account deleted since included; a
 * viewer's; or, in a family folder, a manager's pause: requireStillWriter's rule, which throws
 * instead and so can release nothing), else the share they write through (null: a member).
 */
export async function standing(tx: Tx, userId: string | null, chain: Walk | null) {
    const access = userId && chain && !chain.purged ? await accessFor(tx, userId, chain) : null;
    if (!userId || !chain || !access) return { refused: 'not-found' as const };
    if (!atLeast(access.role, 'editor')) return { refused: 'forbidden' as const };
    if (await isHeld(tx, userId, chain.node.workspace_id)) return { refused: 'held' as const };
    return { refused: null, shareId: access.shareId };
}

/*
 * Releases what an upload holds: bytes back from reserved, the pending version
 * purged, the object retired through the outbox (a delete at the store for a key
 * that never existed is harmless, and the rule that every key is named by an
 * object row or an outbox row stays whole), and a never-published node removed
 * without a tombstone.
 */
async function releaseUpload(tx: Tx, upload: UploadRow, status: 'aborted' | 'completed') {
    await adjustStorage(tx, upload.workspaceId, 0n, -upload.reservedBytes);
    await tx
        .update(fileVersions)
        .set(purgedVersion(new Date()))
        .where(eq(fileVersions.id, upload.versionId));
    await tx
        .update(driveUploads)
        .set({ status, reservedBytes: 0n, ...ENDED })
        .where(eq(driveUploads.id, upload.id));
    await dropHashes(tx, [upload.id]);
    if (upload.objectId) await retireUnreferenced(tx, [upload.objectId]);
    if (upload.newNode) await dropUnseenNode(tx, upload.nodeId);
}

/*
 * Removes the node an upload of a new file made, under the workspace's lock, its tombstoned
 * versions and settled uploads with it: only one that was never published and that nothing else
 * is on (another upload, or a version of one). Whatever else is there is not this upload's.
 */
async function dropUnseenNode(tx: Tx, nodeId: string) {
    const versions = tx
        .select({ id: fileVersions.id })
        .from(fileVersions)
        .where(and(eq(fileVersions.nodeId, nodeId), ne(fileVersions.status, 'purged')));
    const uploads = tx
        .select({ id: driveUploads.id })
        .from(driveUploads)
        .where(
            and(
                eq(driveUploads.nodeId, nodeId),
                inArray(driveUploads.status, ['open', 'completing', 'conflicted']),
            ),
        );
    await tx
        .delete(driveNodes)
        .where(
            and(
                eq(driveNodes.id, nodeId),
                isNull(driveNodes.currentVersionId),
                notExists(versions),
                notExists(uploads),
            ),
        );
}

/*
 * The source a move upload names, read before its completion's transaction so
 * that both workspaces can be locked in order. Written once at begin and never
 * changed, so a read outside the transaction is the one inside it.
 */
async function moveOfUpload(workspaceId: string, uploadId: string): Promise<MoveRecord | null> {
    const [row] = await db
        .select({
            workspaceId: driveUploads.moveWorkspaceId,
            nodeId: driveUploads.moveNodeId,
            versionId: driveUploads.moveVersionId,
            changeSeq: driveUploads.moveChangeSeq,
            freedBytes: driveUploads.moveFreedBytes,
            by: driveUploads.moveBy,
        })
        .from(driveUploads)
        .where(and(eq(driveUploads.id, uploadId), eq(driveUploads.workspaceId, workspaceId)));
    if (!row?.workspaceId || !row.nodeId || !row.versionId || row.changeSeq === null) return null;
    if (row.freedBytes === null || !row.by) return null;
    return row as MoveRecord;
}

/*
 * The workspace locks a completion or attach takes: the destination's, and for a
 * move the source's too, in the order every write that holds both takes them
 * (docs/families-shared-pool.md 3.6): a group's areas first, in id order, as
 * lockAreas takes them, then a personal workspace, as account deletion does
 * (departAllForDeletion's lockAreas, then the account's own workspace). Two moves
 * in opposite directions queue on the area; a move racing its mover's account
 * deletion queues too, instead of deadlocking. Each one's change number is taken
 * only as the copy is published and its source purged (nextChangeSeq). Returns
 * whether the source's workspace is there: gone (an account deleted, a family
 * folder purged), the move is stale.
 */
async function lockForCompletion(
    tx: Tx,
    workspaceId: string,
    writer: string | undefined,
    move: MoveRecord | null,
) {
    if (!move) {
        await lockWorkspace(tx, workspaceId, writer);
        return false;
    }
    let sourceThere = false;
    // Read before any lock: who owns a workspace never changes.
    const kinds = await tx
        .select({ id: workspaces.id, ownerKind: workspaces.ownerKind })
        .from(workspaces)
        .where(inArray(workspaces.id, [workspaceId, move.workspaceId]));
    const personal = (id: string) =>
        kinds.find((kind) => kind.id === id)?.ownerKind === 'personal' ? 1 : 0;
    const ids = [workspaceId, move.workspaceId].sort(
        (a, b) => personal(a) - personal(b) || (a.toLowerCase() < b.toLowerCase() ? -1 : 1),
    );
    for (const id of ids) {
        if (id === workspaceId) {
            await lockWorkspace(tx, workspaceId, writer);
            continue;
        }
        const [row] = await tx
            .select({ id: workspaces.id })
            .from(workspaces)
            .where(eq(workspaces.id, id))
            .for('no key update');
        sourceThere = row !== undefined;
    }
    return sourceThere;
}

/*
 * Whether a move may still finish, under both workspaces' locks (and the pool's,
 * for a move charged less than its copy; docs/families-shared-pool.md 3.8): the
 * source's workspace is there, its mover still holds it and the destination (not
 * left, removed or held), a move that
 * leaned on the source's bytes is still within one pool (a member who left, or a
 * plan that ended, makes it two), and the file is as begin found it: not trashed
 * or deleted, nothing written to it (its change sequence: no rename, move, new or
 * restored version), its versions free what begin counted (none discarded), or, where the file keeps many and the
 * worker clears them, still as much as the move leans on beside what it reserved.
 * Anything else is `stale`: the copy is released and the source left as it is,
 * newer version and all. So it is, as `move-not-theirs`, where the mover may not delete
 * the file for good (any more): they stopped managing the family since begin, say. A
 * source where all that holds but an upload of a new version is under way is `busy`:
 * deleting it would throw that version away, so the copy is released too, but the same
 * move can be made again once that upload ended.
 */
async function moveStanding(
    tx: Tx,
    row: UploadRow,
    move: MoveRecord,
    sourceThere: boolean,
): Promise<'holds' | 'move-stale' | 'move-not-theirs' | 'move-busy' | 'held'> {
    if (!(await sourceAsBegun(tx, row, move, sourceThere))) return 'move-stale';
    if (!(await mayMoveOut(tx, move, move.by))) return 'move-not-theirs';
    for (const workspaceId of [move.workspaceId, row.workspaceId])
        if (await isHeld(tx, move.by, workspaceId)) return 'held';
    const [pending] = await tx
        .select({ id: driveUploads.id })
        .from(driveUploads)
        .where(
            and(
                eq(driveUploads.nodeId, move.nodeId),
                inArray(driveUploads.status, ['open', 'completing', 'conflicted']),
            ),
        )
        .limit(1);
    return pending ? 'move-busy' : 'holds';
}

async function sourceAsBegun(tx: Tx, row: UploadRow, move: MoveRecord, sourceThere: boolean) {
    if (!sourceThere) return false;
    const [space] = await tx
        .select({ deletedAt: workspaces.deletedAt })
        .from(workspaces)
        .where(eq(workspaces.id, move.workspaceId));
    if (!space || space.deletedAt) return false;
    if (!(await holdsWorkspace(tx, move.by, move.workspaceId))) return false;
    // And the destination still theirs: the worker completes with no writer, and must not
    // land the copy where its mover can no longer open it while deleting their original.
    if (!(await holdsWorkspace(tx, move.by, row.workspaceId))) return false;
    // Charged in full, the copy spends nothing of the source's: one pool or two, it may land.
    if (row.ciphertextSize === null || row.reservedBytes < row.ciphertextSize) {
        const destination = await freeBytes(tx, row.workspaceId);
        if (!destination || !(await samePool(tx, destination, move.workspaceId))) return false;
    }
    const chain = await walk(tx, move.nodeId);
    if (
        !chain ||
        chain.node.workspace_id !== move.workspaceId ||
        chain.purged ||
        chain.trashed ||
        chain.node.kind !== 'file'
    )
        return false;
    const [node] = await tx
        .select({ currentVersionId: driveNodes.currentVersionId, changeSeq: driveNodes.changeSeq })
        .from(driveNodes)
        .where(eq(driveNodes.id, move.nodeId));
    if (!node || node.currentVersionId !== move.versionId || node.changeSeq !== move.changeSeq)
        return false;
    const frees = await bytesFreedBy(tx, move.nodeId);
    if (frees === move.freedBytes) return true;
    // Of a file that keeps more versions the worker may have cleared some since. That is nothing to a move that didn't
    // lean on them: what it reserved is all the copy takes beyond what the source still frees.
    return (
        row.ciphertextSize !== null &&
        row.ciphertextSize - frees <= row.reservedBytes &&
        (await keepsMore(tx, move.nodeId))
    );
}

/*
 * A move's copy is published: its source is purged in the same transaction, and
 * the upload forgets where it came from, so no row links the two once it is done.
 * Only after `moveStanding` said so in this transaction, whoever may delete the source included.
 */
async function settleMove(tx: Tx, { id: uploadId }: UploadRow, move: MoveRecord) {
    const sourceSeq = await nextChangeSeq(tx, move.workspaceId);
    await purgeOne(tx, move.workspaceId, move.nodeId, sourceSeq);
    await tx
        .update(driveUploads)
        .set({
            moveWorkspaceId: null,
            moveNodeId: null,
            moveVersionId: null,
            moveChangeSeq: null,
            moveFreedBytes: null,
            moveBy: null,
        })
        .where(eq(driveUploads.id, uploadId));
}

/*
 * Step three of complete, under the workspace lock. `storedSize` is what the
 * store reports after the multipart upload finished; anything but the reserved
 * size aborts. A precondition that moved leaves the upload `conflicted` with
 * its bytes still reserved and its object in the store, for attach or abort: in
 * suite 4 for a week from then, in the others until its time is over.
 *
 * A move (docs/families-shared-pool.md 3.8) also removes its source here, in the
 * same transaction as the copy's publish: deleted outright, never to the Trash,
 * so no commit leaves both counted or neither there. A source that changed is
 * `stale`: the copy is released, the source untouched.
 *
 * Whoever completes it, the route or the worker, it is the account that began the
 * upload which must still be able to write there: an editor whose share ended or
 * dropped to viewer, a family member who left or whom a manager paused, publishes
 * nothing and charges the folder's owner nothing.
 *
 * What is answered is asked of whoever is asking (`asker`, which the worker has
 * none of), in the same transaction: someone who completes another's upload and lost
 * the folder while the store worked learns nothing of what became of it. `released`
 * says the upload was let go of here, its object queued for deletion.
 *
 * `attempt`: when the upload began completing, as the worker took it (takeUnfinished), or as the route's own request set
 * it where the store has nothing whole. What the store answered since counts for that attempt alone, so in any other
 * state nothing is done; only, whoever asks is told of the file that another request has made of it.
 */
export async function finishCompleting(
    workspaceId: string,
    uploadId: string,
    storedSize: bigint | null,
    asker?: string,
    attempt?: Date | null,
) {
    const move = await moveOfUpload(workspaceId, uploadId);
    const { outcome, kept } = await settlingPool(() =>
        finishCompletingOnce(workspaceId, uploadId, storedSize, move, asker, attempt),
    );
    // What this one was answered is settled already; a failure here leaves too much until the next.
    if (kept)
        await dropOldestKept(uploadId).catch((error: unknown) =>
            log.warn({
                message: 'Could not let go of refused uploads',
                failure: sanitizeFailure(error),
            }),
        );
    return outcome;
}

async function finishCompletingOnce(
    workspaceId: string,
    uploadId: string,
    storedSize: bigint | null,
    move: MoveRecord | null,
    asker?: string,
    attempt?: Date | null,
) {
    return db.transaction(async (tx) => {
        const sourceThere = await lockForCompletion(tx, workspaceId, undefined, move);
        const [upload] = await tx
            .select(uploadColumns)
            .from(driveUploads)
            .leftJoin(driveObjects, eq(driveObjects.id, driveUploads.objectId))
            .where(and(eq(driveUploads.id, uploadId), eq(driveUploads.workspaceId, workspaceId)))
            .for('update', { of: driveUploads });
        if (!upload) return { outcome: { status: 'not-found' as const }, kept: false };
        const row = upload as UploadRow;
        if (
            attempt &&
            !(asker && row.status === 'completed') &&
            (row.status !== 'completing' || row.completingAt?.getTime() !== attempt.getTime())
        )
            return {
                outcome: { status: 'not-completing' as const, uploadStatus: row.status },
                kept: false,
            };
        const chain = await walk(tx, row.nodeId);
        const asks = asker ? await standing(tx, asker, chain) : null;
        const settled = await settleCompletion(tx, row, chain, storedSize, move, sourceThere, {
            fromWorker: !!attempt && !asker,
        });
        const answer = () => {
            if (asks?.refused)
                return settled.status === 'held' && asks.refused === 'held'
                    ? settled
                    : { status: asks.refused };
            // Whether others can open the folder is for its members: as begin answers someone who
            // writes through a share.
            if (settled.status === 'audience-changed' && asks && asks.shareId !== null)
                return { status: 'not-found' as const };
            return 'node' in settled ? { ...settled, shareId: asks?.shareId ?? null } : settled;
        };
        // Whether it was kept, whatever the answer says of it: its bytes count (dropOldestKept).
        return { outcome: answer(), kept: 'keptUntil' in settled };
    });
}

/* What becomes of a completing upload, under the locks finishCompletingOnce took. */
async function settleCompletion(
    tx: Tx,
    row: UploadRow,
    chain: Walk | null,
    storedSize: bigint | null,
    move: MoveRecord | null,
    sourceThere: boolean,
    { fromWorker }: { fromWorker: boolean },
) {
    const { workspaceId, id: uploadId } = row;
    const released = async <T extends { status: string }>(answer: T) => {
        await releaseUpload(tx, row, 'aborted');
        return { ...answer, released: true as const };
    };
    // Kept for its uploader to finish with another yes, once the folder is back, or with new keys: its
    // bytes stay counted and its object stays at the store. The time runs from the first refusal.
    const signedSuite = row.contentSuite === SIGNED_CONTENT_SUITE;
    const keptHours = signedSuite ? KEPT_SIGNED_HOURS : KEPT_UPLOAD_HOURS;
    const kept = async <T extends { status: string }>(refusedFor: UploadRefusal, answer: T) => {
        const now = new Date();
        const keptUntil = row.refusedAt
            ? row.expiresAt
            : new Date(now.getTime() + keptHours * 3600 * 1000);
        await tx
            .update(driveUploads)
            .set({
                status: 'conflicted',
                refusedFor,
                refusedAt: row.refusedAt ?? now,
                expiresAt: keptUntil,
            })
            .where(eq(driveUploads.id, uploadId));
        return { ...answer, keptUntil };
    };
    if (row.status === 'completed')
        return { status: 'completed' as const, node: await nodeOf(tx, row.nodeId) };
    if (row.status !== 'completing' && row.status !== 'conflicted')
        return { status: 'not-completing' as const, uploadStatus: row.status };
    // A deleted family folder takes nothing more (the worker reaches this without any
    // route's check): the upload is released, its object retired, as for a purged node.
    const [space] = await tx
        .select({ deletedAt: workspaces.deletedAt })
        .from(workspaces)
        .where(eq(workspaces.id, workspaceId));
    if (space?.deletedAt) return released({ status: 'purged' as const });
    // The worker found nothing whole at the store, for one of a phone's backup: whoever asked for its end was cut off, or
    // the store was away. Its phone keeps what it sent and asks once more, which may be days later, so it stays as it is
    // for the rest of its time. No other app does that: they start over. Not one that was kept: its object was there, and
    // it has no parts to go on with. Nor one whose uploader is no member any more, and so can't end it (startCompleting),
    // whatever was shared with them since: it would only hold the owner's space.
    if (
        fromWorker &&
        storedSize === null &&
        row.audience &&
        !row.refusedAt &&
        row.expiresAt.getTime() > Date.now()
    ) {
        const by = await uploaderOf(tx, row.versionId);
        if (by && chain && !chain.purged && (await holdsWorkspace(tx, by, workspaceId)))
            return {
                status: 'not-completing' as const,
                uploadStatus: row.status,
                waits: true as const,
            };
    }
    if (storedSize === null || row.ciphertextSize === null || storedSize !== row.ciphertextSize)
        return released({ status: 'size-mismatch' as const, storedSize });
    // Completing asks it first (startCompleting). Here for whatever else may finish one: unsigned, it is no file.
    if (row.contentSuite === SIGNED_CONTENT_SUITE && !(await isSigned(tx, row.versionId)))
        return released({ status: 'signature-due' as const });
    if (!chain || chain.purged) return released({ status: 'purged' as const });
    // Begin asked whether the uploader may write here; the object store was waited for since.
    const { refused } = await standing(tx, await uploaderOf(tx, row.versionId), chain);
    if (refused === 'held' && row.audience) return kept('held', { status: refused });
    if (refused) return released({ status: refused });
    if (move) {
        const held = await moveStanding(tx, row, move, sourceThere);
        if (held !== 'holds') return released({ status: held });
    }
    // A new file whose folder (or a folder above it) went to the trash after begin: trashing
    // changes no epoch, so nothing else here would stop it landing in the trash. Released, as
    // begin refuses it (`parent-trashed`): an upload, an editor's copy or a tool's result alike.
    // One with an audience, which nobody is waiting beside, is kept for when the folder comes back.
    if (row.audience && chain.trashed)
        return kept('parent-trashed', { status: 'parent-trashed' as const });
    if (row.newNode && chain.trashed) return released({ status: 'parent-trashed' as const });
    // Frozen since begin: what landed would be under a key that is owed. Its bytes go, and begin
    // refuses another try.
    if (await inFrozen(tx, row.nodeId)) return released({ status: 'frozen' as const });
    let conflicted = chain.node.key_epoch !== row.keyEpoch;
    const [node] = await tx
        .select({
            currentVersionId: driveNodes.currentVersionId,
            parentId: driveNodes.parentId,
            parentKeyEpoch: driveNodes.parentKeyEpoch,
            metadataVersion: driveNodes.metadataVersion,
            metadataSignerId: driveNodes.metadataSignerId,
        })
        .from(driveNodes)
        .where(eq(driveNodes.id, row.nodeId));
    if (!node) return { status: 'not-found' as const };
    // For a new file too (null): never over a version someone else published on it.
    if (node.currentVersionId !== row.expectedVersionId) conflicted = true;
    // Publishing a file nobody has seen yet (a new file, or a second upload onto one that an older
    // server took): its key is wrapped under its folder's key as it was at begin, and a rotation
    // never re-keys an unpublished file. A folder re-keyed since is a conflict.
    else if (row.newNode || node.currentVersionId === null) {
        const parent = chain.ancestors.at(-1);
        if (!parent || parent.keyEpoch !== node.parentKeyEpoch) conflicted = true;
    }
    // An amend asks begin's question again under the lock: its version (the one expected, so
    // current) still the session's own and still there.
    else if (!(await stillAmendable(tx, row, null))) conflicted = true;
    // Moved since the editor looked, under the lock: nothing is published there. Answered as
    // conflicted naming no current version, which a client takes for a file gone from its folder.
    // Trashing (the file or a folder above it) moves nothing and changes no version: for a
    // save held to a folder, a file in the trash is gone from it too.
    const moved =
        row.expectedParentId !== null && (node.parentId !== row.expectedParentId || chain.trashed);
    if (conflicted || moved) {
        const answer = {
            status: 'conflicted' as const,
            currentVersionId: moved ? null : node.currentVersionId,
        };
        if (row.audience) return kept('changed', answer);
        // A move keeps the time it has: its original is still there, and can't be moved again while this one waits.
        const waits = signedSuite && !move;
        // Refused by a request beside this one already: its time began then.
        const keptUntil =
            waits && row.status !== 'conflicted'
                ? new Date(Date.now() + keptHours * 3600 * 1000)
                : row.expiresAt;
        await tx
            .update(driveUploads)
            .set({ status: 'conflicted', expiresAt: keptUntil })
            .where(eq(driveUploads.id, uploadId));
        return waits ? { ...answer, keptUntil } : answer;
    }
    // Asked last, in the transaction that would show the file: whatever could let more people open the
    // folder (a share, a link or its end date, a move of it or of one above) takes the lock held here.
    if (row.audience) {
        const audience = await audienceAt(tx, workspaceId, pathOf(chain));
        if (!row.audience.equals(audienceDigest(audience)))
            return kept('audience', { status: 'audience-changed' as const, audience });
    }

    const name = await nameToPublish(tx, row, chain, node);
    const published = await publishUpload(tx, row, chain.ancestors, node.currentVersionId, name);
    if (move) await settleMove(tx, row, move);
    return published;
}

/*
 * The name record this upload came with, as the file's row takes it, or null: none was sent, or a
 * rename or a key change came between. The file lands either way, under the name it has. Asked in
 * the transaction that publishes, under the workspace's lock, which every rename and key change
 * takes; asked only when completing started, one that came while the store worked would be written
 * over, or left with a name no key opens. The uploader, who signed it, may still write here (standing).
 *
 * Over an existing file, only from the owner, someone who manages the family, or whoever sealed the
 * name there now. A name anyone else replaces is kept (keepName), and a new version is saved far more
 * often than a file is renamed: theirs would use up the hundred there is room for.
 */
async function nameToPublish(
    tx: Tx,
    row: UploadRow,
    chain: Walk,
    {
        metadataVersion,
        metadataSignerId,
    }: { metadataVersion: number; metadataSignerId: string | null },
) {
    if (row.nameEnvelope === null || row.nameVersion !== metadataVersion) return null;
    if (row.nameKeyEpoch !== chain.node.key_epoch || chain.trashed) return null;
    const writer = await uploaderOf(tx, row.versionId);
    if (!writer) return null;
    // As a rename: what someone else would write over is kept for the owner's device to judge. A
    // new file's first name, which nobody but its uploader has, is replaced without a trace.
    if (!row.newNode) {
        const seen = row.nameChangeSeq;
        if (!asSeen(chain, seen ?? undefined)) return null;
        const { workspaceId, nodeId } = row;
        if (metadataSignerId !== writer && !(await isHolder(tx, workspaceId, writer))) return null;
        if (!(await keepName(tx, { workspaceId, nodeId, writer, seen: seen !== null })))
            return null;
    }
    return {
        metadataEnvelope: row.nameEnvelope,
        metadataVersion: metadataVersion + 1,
        metadataSignerId: writer,
        metadataSignature: row.nameSignature,
        ...NO_METADATA_ORIGIN,
    };
}

/*
 * An amending upload's version is still amendable, under the completion's lock:
 * begin's check (amendable), with the hour counted to the upload's begin, so only
 * the amended version going (purged, discarded) changes the answer. `signer`: the
 * account signing the version now (an attach), which must be the session's; null at
 * completion, whose signature begin checked. Whether that account may still write the file is
 * asked of every upload before this (standing). Any other upload amends nothing and passes.
 */
async function stillAmendable(tx: Tx, row: UploadRow, signer: string | null) {
    if (row.amendsVersionId === null) return true;
    if (row.editSessionId === null || row.editedBy === null) return false;
    // An attach signs the version afresh, as the account attaching: only the session's own account
    // may publish over (and purge) the session's version. Completion keeps begin's signature.
    if (signer !== null && signer !== row.editedBy) return false;
    return amendable(tx, {
        nodeId: row.nodeId,
        versionId: row.amendsVersionId,
        sessionId: row.editSessionId,
        userId: row.editedBy,
        at: row.createdAt,
    });
}

/*
 * `versionId`, whose row is there already, takes the present version's place, which becomes an earlier one.
 *
 * A file that keeps more versions (keepsMore) keeps the others too, for the worker to judge by their age
 * (clear-versions.ts), and only what is over MAX_EARLIER_VERSIONS goes here. Not for a link, whose save deletes
 * nothing: `full` says that there is no more room for one, and nothing is changed.
 *
 * Any other file has one earlier version: those before it are purged, but one whose record a manager's device has
 * yet to compare.
 */
export async function supersede(
    tx: Tx,
    input: {
        workspaceId: string;
        nodeId: string;
        displacedId: string;
        versionId: string;
        /* The time `versionId` has as its own (readyAt), by the database's clock. */
        at: Date;
        saver: Saver;
        /* The earlier version a restore has just taken the bytes of. */
        restoredFrom?: string;
    },
): Promise<'ok' | 'full'> {
    const { workspaceId, nodeId, displacedId, versionId, at, saver, restoredFrom } = input;
    if (await keepsMore(tx, nodeId)) {
        const byLink = 'linkId' in saver;
        const full = (await countEarlier(tx, nodeId)) >= MAX_EARLIER_VERSIONS;
        if (full && byLink) return 'full';
        await markReplaced(tx, { nodeId, displacedId, saver, at });
        await tx
            .update(fileVersions)
            .set({ retained: true, ...(!byLink && { weigh: true }) })
            .where(eq(fileVersions.id, versionId));
        if (!full) return 'ok';
        const surplus = pastCount(
            await earlierVersions(tx, nodeId, versionId),
            at.getTime(),
            restoredFrom,
        );
        if (surplus.length)
            await purgeVersions(
                tx,
                workspaceId,
                nodeId,
                sql`${fileVersions.id} = any(${uuids(surplus)})`,
                'count',
            );
        return 'ok';
    }
    await purgeVersions(
        tx,
        workspaceId,
        nodeId,
        and(
            notInArray(fileVersions.id, [displacedId, versionId]),
            // Its record waits for a manager's device: the clean-up takes it once confirmed.
            sql`not ${toCompare(sql`${fileVersions}`)}`,
        )!,
        'replaced',
    );
    await tx.update(fileVersions).set({ supersededAt: at }).where(eq(fileVersions.id, displacedId));
    return 'ok';
}

/* What an upload in suite 4 has that its root is over, or null for any other. */
function signedBytes({
    id,
    objectId,
    contentSuite,
    contentNonce,
    chunkCount,
    ciphertextSize,
}: UploadRow) {
    if (contentSuite !== SIGNED_CONTENT_SUITE) return null;
    if (!objectId || !contentNonce || !chunkCount || !ciphertextSize)
        throw new Error('A live upload has its object.');
    return { id, objectId, contentNonce, chunkCount, ciphertextSize };
}

/*
 * The publish step shared by complete and attach, under the workspace lock the
 * caller took: bytes move from reserved to used, the version becomes current, the
 * displaced version is superseded (`supersede`).
 */
async function publishUpload(
    tx: Tx,
    row: UploadRow,
    ancestors: Ancestor[],
    displacedId: string | null,
    /* The file's name record goes in with its version, in one step and one change number (nameToPublish). */
    name: Awaited<ReturnType<typeof nameToPublish>> = null,
) {
    const changeSeq = await nextChangeSeq(tx, row.workspaceId);
    const now = await clock(tx);
    await adjustStorage(tx, row.workspaceId, row.ciphertextSize!, -row.reservedBytes);
    // Before the object is ready, which it can't be without its root.
    const bytes = signedBytes(row);
    if (bytes) await keepBytes(tx, bytes);
    await tx
        .update(driveObjects)
        .set({ status: 'ready', readyAt: now })
        .where(eq(driveObjects.id, row.objectId!));
    await tx
        .update(fileVersions)
        .set({ status: 'ready', readyAt: now })
        .where(eq(fileVersions.id, row.versionId));
    // Before the version it had goes: what the file took until now is read from that one (`present_bytes`).
    await tx
        .update(driveNodes)
        .set({ currentVersionId: row.versionId, changeSeq, updatedAt: now, ...name })
        .where(eq(driveNodes.id, row.nodeId));
    if (displacedId && row.amendsVersionId === displacedId) {
        // An editing session's later save (docs/editing-design.md section 3): the version it
        // amends is purged here, its bytes given back and its object sent to the outbox in this
        // same transaction; the version before the session stays the earlier one, untouched.
        const keeps = await keepsMore(tx, row.nodeId);
        const which = eq(fileVersions.id, displacedId);
        await purgeVersions(tx, row.workspaceId, row.nodeId, which, 'person');
        if (keeps) {
            await adoptEarlier(tx, row.nodeId);
            await tx
                .update(fileVersions)
                .set({ retained: true, weigh: true })
                .where(eq(fileVersions.id, row.versionId));
        }
    } else if (displacedId)
        await supersede(tx, {
            workspaceId: row.workspaceId,
            nodeId: row.nodeId,
            displacedId,
            versionId: row.versionId,
            at: now,
            saver: { userId: await uploaderOf(tx, row.versionId) },
        });
    if (row.newNode) await raiseHeightBounds(tx, ancestors, 0);
    await tx
        .update(driveUploads)
        .set({ status: 'completed', reservedBytes: 0n, ...ENDED })
        .where(eq(driveUploads.id, row.id));
    const [withVersion] = await selectNodes(tx, [row.nodeId]);
    return {
        status: 'published' as const,
        node: withVersion!,
        displacedVersionId: displacedId,
    };
}

/* Either way a fresh content-key envelope, so a fresh signature by the account attaching. */
export type AttachInput = {
    userId: string;
    contentKeyEnvelope: Buffer;
    versionSignature: Buffer;
    keyId?: Buffer | null;
    halves?: RequestHalves;
    /* Who may open the folder it lands in, as UploadBegin's: needed for an upload begun with one. */
    audience?: Buffer;
} & (
    | { mode: 'same-node'; keyEpoch: number }
    | {
          mode: 'sibling';
          node: {
              id: string;
              parentId: string;
              keyEpoch: number;
              parentKeyEpoch: number;
              keyEnvelope: Buffer;
              metadataEnvelope: Buffer;
              metadataSignature: Buffer;
          };
      }
);

/*
 * Attach: a `conflicted` upload's finished object is published under fresh keys
 * without a second upload, because the content's associated data names the
 * object and not the node. Same node for an epoch race, which still requires
 * the version precondition begin recorded; a new sibling for a version race,
 * which overwrites nothing. Every envelope's epoch is checked against the tree as
 * it is now, never against what begin saw.
 */
export async function attachUpload(
    workspaceId: string,
    uploadId: string,
    input: AttachInput,
    writer?: string,
) {
    const move = await moveOfUpload(workspaceId, uploadId);
    return settlingPool(() => attachUploadOnce(workspaceId, uploadId, input, move, writer));
}

async function attachUploadOnce(
    workspaceId: string,
    uploadId: string,
    input: AttachInput,
    move: MoveRecord | null,
    writer?: string,
) {
    // Every other refusal comes before the first write, or lets the upload go and has to be kept.
    return transactionUndoing(['conflict'], async (tx) => {
        const sourceThere = await lockForCompletion(tx, workspaceId, writer, move);
        const [upload] = await tx
            .select(uploadColumns)
            .from(driveUploads)
            .leftJoin(driveObjects, eq(driveObjects.id, driveUploads.objectId))
            .where(and(eq(driveUploads.id, uploadId), eq(driveUploads.workspaceId, workspaceId)))
            .for('update', { of: driveUploads });
        if (!upload) return { status: 'not-found' as const };
        const row = upload as UploadRow;
        // The version will be the attaching account's, and so is the answer: as completion asks.
        const chain = await walk(tx, row.nodeId);
        if (hadLanded(row, chain, writer, input.audience))
            return { status: 'completed' as const, node: null, shareId: null };
        const { refused, shareId } = await standing(tx, input.userId, chain);
        if (refused) return { status: refused };
        // A move's source goes with the copy's publish, in this transaction (finishCompleting).
        const settled = async <T extends object>(published: T) => {
            if (move) await settleMove(tx, row, move);
            return { ...published, shareId };
        };
        if (row.status === 'completed')
            return {
                status: 'completed' as const,
                node: await nodeOf(tx, row.nodeId),
                shareId,
            };
        if (row.status !== 'conflicted')
            return { status: 'not-conflicted' as const, uploadStatus: row.status };
        if (row.objectId === null || row.ciphertextSize === null)
            return { status: 'not-conflicted' as const, uploadStatus: row.status };
        if (row.contentSuite === null)
            return { status: 'not-conflicted' as const, uploadStatus: row.status };
        // The envelope of suite 4 is longer than any other, and nothing opens one in the other's place.
        const signedBytesIn = input.contentKeyEnvelope.length === SIZES.versionEnvelopeV4;
        if (signedBytesIn !== (row.contentSuite === SIGNED_CONTENT_SUITE))
            return { status: 'bad-envelope' as const };
        if (row.audience && !input.audience) return { status: 'no-audience' as const };
        if (
            input.audience &&
            (shareId !== null || (await uploaderOf(tx, row.versionId)) !== input.userId)
        )
            return { status: 'not-found' as const };
        // Kept until a time it was told (settleCompletion), and past it: the expiry job is about to let it go.
        const kept = row.refusedAt || (row.contentSuite === SIGNED_CONTENT_SUITE && !move);
        if (kept && row.expiresAt.getTime() <= Date.now()) return { status: 'expired' as const };
        /* Begin's question, asked again of the place it is published in; the upload stays as it is. */
        const openedUp = async (place: Walk) => {
            if (!input.audience) return null;
            const audience = await audienceAt(tx, workspaceId, pathOf(place));
            return input.audience.equals(audienceDigest(audience))
                ? null
                : { status: 'audience-changed' as const, audience };
        };
        if (move) {
            const held = await moveStanding(tx, row, move, sourceThere);
            if (held !== 'holds') {
                await releaseUpload(tx, row, 'aborted');
                return { status: held };
            }
        }
        const nodeId = input.mode === 'same-node' ? row.nodeId : input.node.id;
        const bytes = signedBytes(row);
        const records = [
            versionSigned({
                workspaceId,
                nodeId,
                versionId: row.versionId,
                objectId: row.objectId,
                contentSuite: row.contentSuite,
                contentRoot: bytes && (await uploadedBytes(tx, bytes)).root,
                contentKeyEnvelope: input.contentKeyEnvelope,
                signature: input.versionSignature,
            }),
        ];
        if (input.mode === 'sibling')
            records.push(metadataSigned(workspaceId, nodeId, 'file', 1, input.node));
        const [version, name] = (await checkRecords(tx, input.userId, records, input.halves)) ?? [];
        if (!version || (move && (await overclaims(tx, { name, version }, move))))
            return { status: 'bad-signature' as const };
        const signedWith = (signature: KeptSignature) => ({
            signerId: input.userId,
            signature,
            ...NO_VERSION_ORIGIN,
        });

        if (input.mode === 'same-node') {
            if (!chain || chain.purged) {
                await releaseUpload(tx, row, 'aborted');
                return { status: 'purged' as const };
            }
            if (await underUnrotatedParent(tx, workspaceId, chain))
                return { status: 'rotating' as const };
            if (await inFrozen(tx, row.nodeId)) {
                await releaseUpload(tx, row, 'aborted');
                return { status: 'frozen' as const };
            }
            if (
                chain.node.key_epoch !== input.keyEpoch ||
                (await isPastKey(tx, row.nodeId, input.keyId))
            )
                return { status: 'stale' as const };
            const [node] = await tx
                .select({
                    currentVersionId: driveNodes.currentVersionId,
                    parentId: driveNodes.parentId,
                })
                .from(driveNodes)
                .where(eq(driveNodes.id, row.nodeId));
            if (!node) return { status: 'not-found' as const };
            // Moved or trashed since the editor looked: never attached there either.
            if (
                row.expectedParentId !== null &&
                (node.parentId !== row.expectedParentId || chain.trashed)
            )
                return { status: 'conflicted' as const, currentVersionId: null };
            // A file nobody has seen yet takes no attach as itself: its key is wrapped under its
            // folder's key as it was at begin, which a rotation may have let go since.
            if (
                row.newNode ||
                node.currentVersionId === null ||
                node.currentVersionId !== row.expectedVersionId ||
                !(await stillAmendable(tx, row, input.userId))
            )
                return { status: 'conflicted' as const, currentVersionId: node.currentVersionId };
            const opened = await openedUp(chain);
            if (opened) return opened;
            const [signature] = await keepSignatures(tx, [version]);
            await tx
                .update(fileVersions)
                .set({
                    contentKeyEnvelope: input.contentKeyEnvelope,
                    ...nameOfKey(input.keyId, input.keyEpoch),
                    ...signedWith(signature),
                })
                .where(eq(fileVersions.id, row.versionId));
            await tx
                .update(driveUploads)
                .set({
                    keyEpoch: input.keyEpoch,
                    // Signed by another account than the session's: the version is theirs, and no later
                    // save of the session may amend (and purge) it.
                    ...(row.editedBy !== null &&
                        row.editedBy !== input.userId && { editSessionId: null, editedBy: null }),
                })
                .where(eq(driveUploads.id, uploadId));
            return settled(
                await publishUpload(
                    tx,
                    { ...row, keyEpoch: input.keyEpoch },
                    chain.ancestors,
                    node.currentVersionId,
                ),
            );
        }

        const parent = await walk(tx, input.node.parentId);
        if (
            !parent ||
            parent.node.workspace_id !== workspaceId ||
            parent.purged ||
            parent.node.kind !== 'folder'
        )
            return { status: 'not-found' as const };
        // A new file in the folder: an editor's there, as at begin. Whoever may write the file this
        // upload was to replace (a share of the file alone) may have no say, or less, in its folder.
        const access = await accessFor(tx, input.userId, parent);
        if (!access) return { status: 'not-found' as const };
        if (!atLeast(access.role, 'editor')) return { status: 'forbidden' as const };
        if (parent.trashed) return { status: 'parent-trashed' as const };
        if (await underUnrotatedParent(tx, workspaceId, parent))
            return { status: 'rotating' as const };
        if (await inFrozen(tx, input.node.parentId)) {
            await releaseUpload(tx, row, 'aborted');
            return { status: 'frozen' as const };
        }
        if (parent.depth + 1 > MAX_DEPTH) return { status: 'too-deep' as const };
        if (input.node.parentKeyEpoch !== parent.node.key_epoch)
            return { status: 'stale' as const };
        if (!(await epochWasAllocated(tx, workspaceId, input.node.keyEpoch)))
            return { status: 'stale' as const };
        const opened = await openedUp(parent);
        if (opened) return opened;
        const [signature, metadataSignature] = await keepSignatures(tx, [version, name!]);
        const [created] = await tx
            .insert(driveNodes)
            .values({
                id: input.node.id,
                workspaceId,
                parentId: input.node.parentId,
                kind: 'file',
                keyEpoch: input.node.keyEpoch,
                parentKeyEpoch: input.node.parentKeyEpoch,
                keyEnvelope: input.node.keyEnvelope,
                metadataEnvelope: input.node.metadataEnvelope,
                metadataSignerId: input.userId,
                metadataSignature,
                createdBy: input.userId,
                changeSeq: null,
            })
            .onConflictDoNothing()
            .returning({ id: driveNodes.id });
        if (!created) return { status: 'conflict' as const };
        // The version moves to the new node with its fresh envelope; a node begin
        // created for this upload, which nobody has seen, goes with the old plan.
        await tx
            .update(fileVersions)
            .set({
                nodeId: input.node.id,
                contentKeyEnvelope: input.contentKeyEnvelope,
                ...nameOfKey(input.keyId, input.node.keyEpoch),
                ...signedWith(signature),
            })
            .where(eq(fileVersions.id, row.versionId));
        await tx
            .update(driveUploads)
            .set({
                nodeId: input.node.id,
                keyEpoch: input.node.keyEpoch,
                expectedVersionId: null,
                // A new file amends nothing: the session's version stays where it was.
                amendsVersionId: null,
                // Signed by another account than the session's: never the session's to amend later.
                ...(row.editedBy !== null &&
                    row.editedBy !== input.userId && { editSessionId: null, editedBy: null }),
                newNode: true,
            })
            .where(eq(driveUploads.id, uploadId));
        if (row.newNode) await dropUnseenNode(tx, row.nodeId);
        const ancestors: Ancestor[] = [
            ...parent.ancestors,
            {
                id: parent.node.id,
                parentId: parent.node.parent_id,
                keyEpoch: parent.node.key_epoch,
            },
        ];
        return settled(
            await publishUpload(
                tx,
                {
                    ...row,
                    nodeId: input.node.id,
                    keyEpoch: input.node.keyEpoch,
                    expectedVersionId: null,
                    newNode: true,
                },
                ancestors,
                null,
            ),
        );
    });
}

/*
 * Why `by` may not cancel this upload (null when they may), as its row and their access are in
 * this transaction. An editor of its file may, and is told what became of it. Whoever began it may
 * also once that ended, the bytes it holds being the folder owner's, but only while there is
 * something to cancel: of one that is finishing, finished or gone they learn nothing.
 */
async function abortRefusal(tx: Tx, row: UploadRow, by: string) {
    const own = (await uploaderOf(tx, row.versionId)) === by;
    if (own && (row.status === 'open' || row.status === 'conflicted')) return null;
    const { refused } = await standing(tx, by, await walk(tx, row.nodeId));
    // A pause stops what they do to others' uploads, not hearing of their own.
    return own && refused === 'held' ? null : refused;
}

/*
 * Abort, from the client (`by`, whose right to it is settled here, under the lock) or from
 * expiry. Refuses an upload that is completing: only what the store says settles that one
 * (finishCompleting). `due`: only while it is past its time, as the
 * sweep listed it: whoever sends it may have been given more since (extendUpload), or finish it now.
 */
export async function abortUpload(
    workspaceId: string,
    uploadId: string,
    options: { by?: string; due?: boolean } = {},
) {
    return db.transaction(async (tx) => {
        const read = () =>
            tx
                .select(uploadColumns)
                .from(driveUploads)
                .leftJoin(driveObjects, eq(driveObjects.id, driveUploads.objectId))
                .where(
                    and(eq(driveUploads.id, uploadId), eq(driveUploads.workspaceId, workspaceId)),
                );
        const { by } = options;
        if (by) {
            // Before the lock as well: nobody holds up a workspace they have no business in by naming
            // an id.
            const [seen] = await read();
            if (!seen) return { status: 'not-found' as const };
            const refused = await abortRefusal(tx, seen as UploadRow, by);
            if (refused) return { status: refused };
        }
        await lockWorkspace(tx, workspaceId);
        const [upload] = await read().for('update', { of: driveUploads });
        if (!upload) return { status: 'not-found' as const };
        const row = upload as UploadRow;
        const refused = by ? await abortRefusal(tx, row, by) : null;
        if (refused) return { status: refused };
        if (options.due) {
            // Asked only now, with the row locked: what was read before may be out of date.
            const [over] = await tx
                .select({ id: driveUploads.id })
                .from(driveUploads)
                .where(
                    and(
                        eq(driveUploads.id, uploadId),
                        inArray(driveUploads.status, ['open', 'conflicted']),
                        lte(driveUploads.expiresAt, sql`now()`),
                        not(signedAndOver),
                    ),
                );
            // There is none that is due.
            if (!over) return { status: 'not-found' as const };
        }
        if (row.status === 'completing') return { status: 'completing' as const };
        if (row.status === 'completed') return { status: 'completed' as const };
        if (row.status === 'aborted')
            return { status: 'ok' as const, upload: row, alreadyAborted: true };
        await releaseUpload(tx, row, 'aborted');
        return { status: 'ok' as const, upload: row, alreadyAborted: false };
    });
}

/*
 * Lets go of an account's oldest refused uploads once it holds more than MAX_KEPT_UPLOAD_BYTES of
 * them, wherever they are, but for those in suite 4, whose space alone limits them. The newest stays
 * even when it is larger than that alone, or a long video could never wait. After the refusal is saved,
 * and each in a transaction of its own: another may be in another drive, whose lock can't be taken
 * while this one's is held. One that its uploader is finishing again is left alone (abortUpload).
 */
async function dropOldestKept(uploadId: string) {
    const uploader = db
        .select({ id: fileVersions.signerId })
        .from(driveUploads)
        .innerJoin(fileVersions, eq(fileVersions.id, driveUploads.versionId))
        .where(eq(driveUploads.id, uploadId));
    const rows = await db
        .select({
            id: driveUploads.id,
            workspaceId: driveUploads.workspaceId,
            bytes: driveUploads.reservedBytes,
        })
        .from(driveUploads)
        .innerJoin(fileVersions, eq(fileVersions.id, driveUploads.versionId))
        .innerJoin(driveObjects, eq(driveObjects.id, driveUploads.objectId))
        .where(
            and(
                isNotNull(driveUploads.refusedAt),
                eq(driveUploads.status, 'conflicted'),
                ne(driveObjects.contentSuite, SIGNED_CONTENT_SUITE),
                inArray(fileVersions.signerId, uploader),
            ),
        )
        .orderBy(desc(driveUploads.refusedAt), desc(driveUploads.id));
    let held = 0n;
    for (const [at, { id, workspaceId, bytes }] of rows.entries()) {
        held += bytes;
        if (at > 0 && held > MAX_KEPT_UPLOAD_BYTES) await abortUpload(workspaceId, id);
    }
}

/*
 * Uploads past their expiry, for the worker's sweep. Not one that may be whole at the store: that is finished or let go
 * of by what the store says of it (unfinished-uploads.ts).
 */
export async function listExpiredUploads(limit = 100) {
    const rows = await db
        .select(uploadColumns)
        .from(driveUploads)
        .leftJoin(driveObjects, eq(driveObjects.id, driveUploads.objectId))
        .where(
            and(
                inArray(driveUploads.status, ['open', 'conflicted']),
                lte(driveUploads.expiresAt, sql`now()`),
                not(signedAndOver),
            ),
        )
        .orderBy(asc(driveUploads.expiresAt))
        .limit(limit);
    return rows as UploadRow[];
}

/*
 * Drops the name record left on an upload that has ended. This server clears it as the upload ends;
 * one from before the columns, beside this one during a deploy, ends an upload without knowing of it.
 */
export async function clearSettledNames() {
    await db
        .update(driveUploads)
        .set(NO_NAME)
        .where(
            and(
                isNotNull(driveUploads.nameVersion),
                inArray(driveUploads.status, ['completed', 'aborted']),
            ),
        );
}

/*
 * Storage figures for a workspace, exact, read once without locks: the path
 * the account's figures take (getStorageAllowance), not the one a reservation
 * takes (freeBytes).
 */
export async function getStorage(workspaceId: string) {
    return storageFigures(db, workspaceId, { lock: false });
}

/* ------------------------------------------------------------------------- */
/* Downloads                                                                  */
/* ------------------------------------------------------------------------- */

/*
 * A version a member may read: the walk grants access and refuses a purged
 * chain, and only a version whose object the store has confirmed is offered.
 * Trash does not block reads; being over quota never does.
 */
export async function getVersionForDownload(workspaceId: string, versionId: string) {
    return db.transaction(async (tx) => {
        const [row] = await tx
            .select({ version: versionColumns, nodeId: fileVersions.nodeId })
            .from(fileVersions)
            .innerJoin(driveObjects, eq(driveObjects.id, fileVersions.objectId))
            .where(and(eq(fileVersions.id, versionId), eq(fileVersions.workspaceId, workspaceId)));
        if (!row) return { status: 'not-found' as const };
        const chain = await walk(tx, row.nodeId);
        if (!chain || chain.purged) return { status: 'not-found' as const };
        const version = withVersionSigner(row.version as RawVersionRow);
        if (version.status !== 'ready' || version.objectStatus !== 'ready')
            return { status: 'not-ready' as const, objectStatus: version.objectStatus };
        const [node] = await selectNodes(tx, [row.nodeId]);
        return {
            status: 'ok' as const,
            version,
            node: node!,
            objectKey: objectKeyFor(workspaceId, version.objectId),
        };
    });
}

/* The same check for many versions at once; a version that fails it is simply absent. */
export async function getVersionsForDownload(workspaceId: string, versionIds: string[]) {
    if (!versionIds.length) return [];
    return db.transaction(async (tx) => {
        const rows = await tx
            .select({ version: versionColumns, nodeId: fileVersions.nodeId })
            .from(fileVersions)
            .innerJoin(driveObjects, eq(driveObjects.id, fileVersions.objectId))
            .where(
                and(
                    inArray(fileVersions.id, versionIds),
                    eq(fileVersions.workspaceId, workspaceId),
                ),
            );
        const out: { version: RawVersionRow; objectKey: string }[] = [];
        for (const row of rows) {
            const version = row.version as RawVersionRow;
            if (version.status !== 'ready' || version.objectStatus !== 'ready') continue;
            const chain = await walk(tx, row.nodeId);
            if (!chain || chain.purged) continue;
            out.push({ version, objectKey: objectKeyFor(workspaceId, version.objectId) });
        }
        return out;
    });
}

/*
 * What a phone asks before it skips a photo, or about one it sent long ago: whether that very version
 * of the file is still here (docs/photos-design.md 3.5).
 *
 * - `there`: it is the file's current version, whole, and its stored file isn't known to be missing.
 * - `missing`: the same, but the stored file is gone (recordObjectAudit), or no key opens the version
 *   (`unopened`). Sent again, it is whole.
 * - `set-aside`: it, or a folder above it, was set aside in a key change (isFrozen). Nobody can open
 *   it, and nothing can be sent there, so sending it again doesn't help.
 * - `replaced`: the file is here with another version.
 * - `trashed`: it, or a folder above it, is in the Trash.
 * - `gone`: no such file in this workspace, one that never finished uploading, or one that this
 *   asker isn't told of.
 *
 * This is the server's word, not the bytes: enough to leave an upload out, never to remove a photo.
 */
export type CopyState = 'there' | 'missing' | 'set-aside' | 'replaced' | 'trashed' | 'gone';
export type CopyAnswer = {
    id: string;
    state: CopyState;
    /*
     * With `within`: whether it is somewhere in that folder. Without: whether nobody but the drive's
     * owner can open it, so never in a family folder. A share or a link counts until it is ended or
     * past its end date, also one that waits to be sealed again after a key change.
     */
    placed: boolean;
};
/*
 * For a member of the workspace. Anyone else is answered only about what is in `within`, a folder they
 * may write to through a share: an item outside it is `gone`, like one that never was. Null for
 * everybody else.
 */
export async function checkCopies(input: {
    workspaceId: string;
    userId: string;
    within: string | null;
    items: readonly { id: string; versionId: string }[];
}): Promise<CopyAnswer[] | null> {
    const { workspaceId, userId, within, items } = input;
    if (!items.length) return [];
    const ids = items.map((item) => item.id);
    // One snapshot: a share made while this reads is either in all of it or in none.
    return db.transaction(async (tx) => {
        const member = await holdsWorkspace(tx, userId, workspaceId);
        if (!member) {
            const folder = within === null ? null : await walk(tx, within);
            if (!folder || folder.purged || folder.node.workspace_id !== workspaceId) return null;
            const access = await accessFor(tx, userId, folder);
            if (!access || !atLeast(access.role, 'editor')) return null;
        }
        const chains = await walkAll(tx, ids);
        const files = await tx
            .select({
                id: driveNodes.id,
                currentVersionId: driveNodes.currentVersionId,
                status: fileVersions.status,
                unopened: fileVersions.unopened,
                objectStatus: driveObjects.status,
                ownerKind: workspaces.ownerKind,
            })
            .from(driveNodes)
            .innerJoin(workspaces, eq(workspaces.id, driveNodes.workspaceId))
            .innerJoin(fileVersions, eq(fileVersions.id, driveNodes.currentVersionId))
            .innerJoin(driveObjects, eq(driveObjects.id, fileVersions.objectId))
            .where(and(inArray(driveNodes.id, ids), eq(driveNodes.workspaceId, workspaceId)));
        const byId = new Map(files.map((file) => [file.id, file]));
        const above = new Set(
            [...chains.values()].flatMap((chain) => (chain ? pathOf(chain) : [])),
        );
        const setAside = await frozenAmong(tx, [...above]);
        const open = new Set(
            within === null ? (await openedTo(tx, [...above])).map(({ nodeId }) => nodeId) : [],
        );
        return items.map(({ id, versionId }): CopyAnswer => {
            const chain = chains.get(id);
            const file = byId.get(id);
            if (!chain || chain.purged || !file) return { id, state: 'gone', placed: false };
            const placed =
                within === null
                    ? file.ownerKind === 'personal' && !pathOf(chain).some((at) => open.has(at))
                    : chain.ancestors.some((at) => at.id === within);
            if (!member && !placed) return { id, state: 'gone', placed: false };
            const state = chain.trashed
                ? 'trashed'
                : pathOf(chain).some((at) => setAside.has(at))
                  ? 'set-aside'
                  : file.currentVersionId !== versionId
                    ? 'replaced'
                    : file.objectStatus === 'missing' || file.unopened
                      ? 'missing'
                      : file.status === 'ready' && file.objectStatus === 'ready'
                        ? 'there'
                        : 'gone';
            return { id, state, placed };
        });
    }, SNAPSHOT);
}
/* Which of these items are frozen themselves (kept.ts, isFrozen). */
async function frozenAmong(tx: Tx, nodeIds: string[]) {
    if (!nodeIds.length) return new Set<string>();
    const found = await tx
        .select({ id: driveNodes.id })
        .from(driveNodes)
        .where(and(inArray(driveNodes.id, nodeIds), isFrozen('drive_nodes')));
    return new Set(found.map(({ id }) => id));
}
/* An item and every folder above it. */
export function pathOf(chain: Walk) {
    return [chain.node.id, ...chain.ancestors.map(({ id }) => id)];
}
/*
 * Who these items are shared with, and by which links, by CopyAnswer's rule: each until it is ended or
 * past its end date, whatever its keys. A key change moves nobody in or out.
 */
async function openedTo(tx: Tx, nodeIds: string[]) {
    if (!nodeIds.length) return [];
    const shared = await tx
        .select({ nodeId: driveShares.nodeId, id: driveShares.granteeUserId })
        .from(driveShares)
        .where(and(inArray(driveShares.nodeId, nodeIds), isNull(driveShares.revokedAt)));
    const linked = await tx
        .select({ nodeId: driveLinks.nodeId, id: driveLinks.id })
        .from(driveLinks)
        .where(
            and(
                inArray(driveLinks.nodeId, nodeIds),
                isNull(driveLinks.revokedAt),
                or(isNull(driveLinks.expiresAt), gt(driveLinks.expiresAt, new Date())),
            ),
        );
    return [
        ...shared.map(({ nodeId, id }) => ({ nodeId, who: `person:${id}` })),
        ...linked.map(({ nodeId, id }) => ({ nodeId, who: `link:${id}` })),
    ];
}

/*
 * Everyone besides the uploader who can open what lands on this path (docs/photos-design.md 3.3):
 * `person:<account id>`, `link:<link id>`, and in a family's folder `family:<group id>`, one entry
 * however many are in it. Sorted, each once. The owner of a personal drive is not named.
 */
export async function audienceAt(tx: Tx, workspaceId: string, path: string[]) {
    const [space] = await tx
        .select({ groupId: workspaces.groupId })
        .from(workspaces)
        .where(eq(workspaces.id, workspaceId));
    const who = new Set((await openedTo(tx, path)).map((opened) => opened.who));
    if (space?.groupId) who.add(`family:${space.groupId}`);
    return [...who].sort();
}
/* The same for a folder, asked before anything is opened at the store; null when it isn't there. */
export async function audienceOf(workspaceId: string, nodeId: string) {
    return db.transaction(async (tx) => {
        const chain = await walk(tx, nodeId);
        if (!chain || chain.purged || chain.node.workspace_id !== workspaceId) return null;
        return audienceAt(tx, workspaceId, pathOf(chain));
    }, SNAPSHOT);
}
/*
 * What a client sends of it: SHA-256 over the label and the entries, sorted, each on a line of its
 * own with none after the last. Every client computes the same (drive.audience.test.ts has examples).
 */
export function audienceDigest(audience: readonly string[]) {
    return createHash('sha256')
        .update(['hushos/upload-audience/v1', ...[...new Set(audience)].sort()].join('\n'))
        .digest();
}

function objectKeyFor(workspaceId: string, objectId: string) {
    return `ws/${workspaceId}/${objectId}`;
}

/* Marks an object read, at most once an hour, so tiering can tell cold objects from warm. */
export async function touchObjectRead(objectId: string) {
    await db
        .update(driveObjects)
        .set({ lastReadAt: new Date() })
        .where(
            and(
                eq(driveObjects.id, objectId),
                sql`(${driveObjects.lastReadAt} is null or ${driveObjects.lastReadAt} < now() - interval '1 hour')`,
            ),
        );
}

/* ------------------------------------------------------------------------- */
/* Copy and versions                                                          */
/* ------------------------------------------------------------------------- */

/* A new file over an object that is at the store already, sealed and signed on `userId`'s device. */
export type NewFile = {
    workspaceId: string;
    userId: string;
    node: { id: string; parentId: string; envelopes: NodeEnvelopes };
    version: VersionInput;
    halves?: RequestHalves;
};

/* The folder it goes into, or why that can't take it as it was sealed. Under the workspace's lock. */
export async function placeForFile(tx: Tx, { workspaceId, node }: NewFile) {
    const parent = await walk(tx, node.parentId);
    if (
        !parent ||
        parent.node.workspace_id !== workspaceId ||
        parent.purged ||
        parent.node.kind !== 'folder'
    )
        return { status: 'not-found' as const };
    if (parent.trashed) return { status: 'parent-trashed' as const };
    if (await underUnrotatedParent(tx, workspaceId, parent)) return { status: 'rotating' as const };
    if (await inFrozen(tx, node.parentId)) return { status: 'frozen' as const };
    if (parent.depth + 1 > MAX_DEPTH) return { status: 'too-deep' as const };
    if (node.envelopes.parentKeyEpoch !== parent.node.key_epoch)
        return { status: 'stale' as const };
    if (!(await epochWasAllocated(tx, workspaceId, node.envelopes.keyEpoch)))
        return { status: 'stale' as const };
    return { status: 'ok' as const, parent };
}

/* Its two records as `userId` signed them over this object, or null: checkRecords. */
export async function signedNewFile(
    tx: Tx,
    { workspaceId, userId, node, version, halves }: NewFile,
    object: { objectId: string; contentSuite: number; contentRoot: Buffer | null },
) {
    const records = [
        metadataSigned(workspaceId, node.id, 'file', 1, node.envelopes),
        versionSigned({
            workspaceId,
            nodeId: node.id,
            versionId: version.id,
            objectId: object.objectId,
            contentSuite: object.contentSuite,
            contentRoot: object.contentRoot,
            contentKeyEnvelope: version.contentKeyEnvelope,
            signature: version.signature,
        }),
    ];
    const [name, signed] = (await checkRecords(tx, userId, records, halves)) ?? [];
    return name && signed ? { name, version: signed } : null;
}
export type SignedFile = NonNullable<Awaited<ReturnType<typeof signedNewFile>>>;

/*
 * Its rows, there for everyone at once; null when one of its ids is taken. The bytes are the caller's to count.
 *
 * `forFamily`: what a link brought into a family's folder, which any member's device takes in. Nobody there
 * wrote it, so it is no one's own to delete for good (deletes.ts), and its date is when it came whole.
 */
export async function publishNewFile(
    tx: Tx,
    { workspaceId, userId, node, version }: NewFile,
    signed: SignedFile,
    at: {
        objectId: string;
        parent: Walk;
        changeSeq: number;
        writerLink?: string;
        forFamily?: { cameAt: Date };
    },
) {
    const now = new Date();
    const by = at.forFamily ? null : userId;
    const came = at.forFamily?.cameAt ?? now;
    const [metadataSignature, signature] = await keepSignatures(tx, [signed.name, signed.version]);
    const [made] = await tx
        .insert(driveNodes)
        .values({
            id: node.id,
            workspaceId,
            parentId: node.parentId,
            kind: 'file',
            ...node.envelopes,
            metadataSignature,
            metadataSignerId: userId,
            createdBy: by,
            createdLink: at.writerLink,
            createdAt: came,
            changeSeq: at.changeSeq,
        })
        // The id only: any other clash is a bug to surface, never "already exists".
        .onConflictDoNothing({ target: driveNodes.id })
        .returning({ id: driveNodes.id });
    if (!made) return null;
    const [first] = await tx
        .insert(fileVersions)
        .values({
            id: version.id,
            nodeId: node.id,
            workspaceId,
            objectId: at.objectId,
            contentKeyEnvelope: version.contentKeyEnvelope,
            ...nameOfKey(version.keyId, node.envelopes.keyEpoch),
            signerId: userId,
            signature,
            writtenBy: by,
            writerLink: at.writerLink,
            status: 'ready',
            createdAt: came,
            readyAt: came,
            ...newVersion(),
        })
        .onConflictDoNothing()
        .returning({ id: fileVersions.id });
    if (!first) return null;
    await tx
        .update(driveNodes)
        .set({ currentVersionId: version.id, updatedAt: now })
        .where(eq(driveNodes.id, node.id));
    const { parent } = at;
    const { id, parent_id: parentId, key_epoch: keyEpoch } = parent.node;
    await raiseHeightBounds(tx, [...parent.ancestors, { id, parentId, keyEpoch }], 0);
    const [row] = await selectNodes(tx, [node.id]);
    return row!;
}

/*
 * The same file sealed anew, under the same ids and in the same place, by whoever holds it: one that was
 * published and opened for nobody (take-in.ts). The caller has seen that nothing has changed it since, a key
 * change included, so there is nothing kept beside it to let go of.
 */
export async function sealFileAnew(
    tx: Tx,
    { userId, node, version }: NewFile,
    signed: SignedFile,
    changeSeq: number,
) {
    const [metadataSignature, signature] = await keepSignatures(tx, [signed.name, signed.version]);
    await tx
        .update(fileVersions)
        .set({
            contentKeyEnvelope: version.contentKeyEnvelope,
            ...nameOfKey(version.keyId, node.envelopes.keyEpoch),
            signerId: userId,
            signature,
        })
        .where(eq(fileVersions.id, version.id));
    await tx
        .update(driveNodes)
        .set({
            ...node.envelopes,
            metadataSignature,
            metadataSignerId: userId,
            changeSeq,
            updatedAt: new Date(),
        })
        .where(eq(driveNodes.id, node.id));
    const [row] = await selectNodes(tx, [node.id]);
    return row!;
}

export type CopyFile = NewFile & {
    sourceNodeId: string;
    /* The version the client rewrapped; anything else means the file moved on. */
    sourceVersionId: string;
};

/*
 * Copy within a workspace moves no bytes: a new file node with a fresh key,
 * whose first version points at the same object as the source's current
 * version, under a version envelope the client resealed in the object's own
 * suite (the object is shared, so the envelope's format must follow it). The
 * allowance is checked exactly as upload begin does, and the copy pays for the
 * object like any other version, so purging either copy gives its bytes back
 * and the object retires when the last reference goes.
 */
export async function copyFile(input: CopyFile) {
    return withRoom(() => settlingPool(() => copyFileOnce(input)));
}

async function copyFileOnce(input: CopyFile) {
    return transactionKeeping(['ok'], async (tx) => {
        const changeSeq = await nextChangeSeq(tx, input.workspaceId, input.userId);
        const source = await walk(tx, input.sourceNodeId);
        if (
            !source ||
            source.node.workspace_id !== input.workspaceId ||
            source.purged ||
            source.node.kind !== 'file'
        )
            return { status: 'not-found' as const };
        if (source.trashed) return { status: 'trashed' as const };
        const [current] = await tx
            .select({ version: versionColumns })
            .from(driveNodes)
            .innerJoin(fileVersions, eq(fileVersions.id, driveNodes.currentVersionId))
            .innerJoin(driveObjects, eq(driveObjects.id, fileVersions.objectId))
            .where(eq(driveNodes.id, input.sourceNodeId));
        const version = current?.version as VersionRow | undefined;
        if (!version || version.id !== input.sourceVersionId || version.status !== 'ready')
            return { status: 'stale' as const };
        if (version.objectStatus !== 'ready')
            return { status: 'unavailable' as const, objectStatus: version.objectStatus };
        const place = await placeForFile(tx, input);
        if (place.status !== 'ok') return place;
        if (input.version.contentKeyEnvelope.length !== envelopeLengthFor(version.contentSuite))
            return { status: 'invalid' as const };
        const from = { nodeId: input.sourceNodeId, versionId: version.id };
        const signed = await signedNewFile(tx, input, version);
        if (!signed) return { status: 'bad-signature' as const };
        // The source is named by its version alone: its records may have been signed anew since the
        // app read them. Every app says that it changed, and copying it again works.
        if (await overclaims(tx, signed, from)) return { status: 'stale' as const };
        const cost = version.ciphertextSize;
        const storage = await freeBytes(tx, input.workspaceId);
        if (!storage) return { status: 'not-found' as const };
        const admitted = await admit(tx, input.workspaceId, storage, { stored: cost });
        if (admitted.status !== 'ok') return admitted;
        const node = await publishNewFile(tx, input, signed, {
            objectId: version.objectId,
            parent: place.parent,
            changeSeq,
        });
        if (!node) return { status: 'conflict' as const };
        await adjustStorage(tx, input.workspaceId, cost, 0n);
        return { status: 'ok' as const, node, changeSeq };
    });
}

export type VersionListRow = VersionRow & {
    supersededAt: Date | null;
    createdAt: Date;
    /* Whether the person asking may delete it (discardVersion); the current one, once it's replaced. */
    mayDelete: boolean;
};

/* A file's current version and the one it displaced, newest first; purged ones are gone. */
export async function listVersions(workspaceId: string, nodeId: string, asking?: string) {
    return db.transaction(async (tx) => {
        const chain = await walk(tx, nodeId);
        if (
            !chain ||
            chain.node.workspace_id !== workspaceId ||
            chain.purged ||
            chain.node.kind !== 'file'
        )
            return null;
        const [node] = await tx
            .select({ currentVersionId: driveNodes.currentVersionId })
            .from(driveNodes)
            .where(eq(driveNodes.id, nodeId));
        const rows = await tx
            .select({
                version: versionColumns,
                supersededAt: fileVersions.supersededAt,
                createdAt: fileVersions.createdAt,
                writtenBy: fileVersions.writtenBy,
            })
            .from(fileVersions)
            .innerJoin(driveObjects, eq(driveObjects.id, fileVersions.objectId))
            .where(and(eq(fileVersions.nodeId, nodeId), eq(fileVersions.status, 'ready')))
            .orderBy(desc(fileVersions.readyAt));
        const holder = asking !== undefined && (await isHolder(tx, workspaceId, asking));
        const access = holder || !asking ? null : await accessFor(tx, asking, chain);
        const writes = access !== null && atLeast(access.role, 'editor');
        return {
            currentVersionId: node?.currentVersionId ?? null,
            versions: rows.map((row): VersionListRow => {
                const version = withVersionSigner(row.version as RawVersionRow);
                return {
                    ...version,
                    supersededAt: row.supersededAt,
                    createdAt: row.createdAt,
                    mayDelete: holder || (writes && row.writtenBy === asking),
                };
            }),
        };
    });
}

/*
 * Whether somebody with this access to a file is told of its earlier versions: where the server keeps past keys, not who
 * may only view it.
 */
export const seesEarlier = (access: Access | null, pastKeys: boolean) =>
    !pastKeys || (access !== null && atLeast(access.role, 'editor'));

/* The earlier versions (v) of a file that discardHistory deletes. */
const earlierThan = (nodeId: string) => sql`(
    v.node_id = ${nodeId} and ${isEarlier(sql`v`)}
    and not exists (select 1 from drive_nodes n where n.id = v.node_id and n.current_version_id = v.id))`;
const earlierOf = (nodeId: string, which: SQL = sql`true`) =>
    sql<number>`(select count(*)::int from file_versions v where ${earlierThan(nodeId)} and ${which})`;

/* Every read of an answer sees the same moment. It locks nothing and never has to retry. */
const SNAPSHOT = { isolationLevel: 'repeatable read', accessMode: 'read only' } as const;
/* How many versions a page of a file's history has. */
export const HISTORY_PAGE = 50;
/*
 * A page of a file's versions, newest first, with the past keys those are under; `after` is the last version of
 * the page before. Someone who may only view the file is given its present version alone.
 * All of it is as of one moment: what is done to a version is held to the present one and the number given here, so a
 * save between two of these reads would let somebody act over one that isn't in their list.
 */
export async function listHistory(input: {
    workspaceId: string;
    nodeId: string;
    userId: string;
    after: string | null;
    pastKeys: boolean;
    /*
     * The app keeps a key's list from the page that first has a version under it, and needs it no more after that:
     * it has 32 bytes for each version there was, on every page the same.
     */
    listsOnce?: boolean;
}) {
    const { workspaceId, nodeId, userId, after, pastKeys, listsOnce = false } = input;
    return db.transaction(async (tx) => {
        const chain = await walk(tx, nodeId);
        if (
            !chain ||
            chain.node.workspace_id !== workspaceId ||
            chain.purged ||
            chain.node.kind !== 'file'
        )
            return null;
        const holder = await isHolder(tx, workspaceId, userId);
        const access = await accessFor(tx, userId, chain);
        if (!holder && !access) return null;
        const writes = holder || (access !== null && atLeast(access.role, 'editor'));
        const whole = holder || seesEarlier(access, pastKeys);
        const keeps = whole && versionsEnv.DRIVE_KEEP_VERSIONS_ENABLED;
        // Whom a manager has paused deletes nothing (requireStillWriter), a manager neither.
        const paused = writes && (await isHeld(tx, userId, workspaceId));
        // Where the page before this one ended, looked up once: the row of a version that was deleted goes at last
        // too (removeEmptied), and a page after it would be an empty one, which reads as the end of the list.
        const ended = after
            ? await tx.execute<{ at: string | null }>(sql`
                  select ready_at::text as at from file_versions where id = ${after} and node_id = ${nodeId}`)
            : null;
        const endedAt = ended?.rows[0]?.at;
        if (after && !endedAt) return null;
        const cursor = sql`(${endedAt}::timestamptz, ${after}::uuid)`;
        const rows = await tx
            .select({
                version: versionColumns,
                supersededAt: fileVersions.supersededAt,
                createdAt: fileVersions.createdAt,
                writtenBy: fileVersions.writtenBy,
                keyId: fileVersions.keyId,
                keyEpoch: fileVersions.keyEpoch,
                restoredFromAt: fileVersions.restoredFromAt,
                versionChanges: driveNodes.versionChanges,
                earlier: keeps ? earlierOf(nodeId) : sql<number>`0`,
                others: keeps
                    ? earlierOf(nodeId, sql`v.written_by is distinct from ${userId}::uuid`)
                    : sql<number>`0`,
            })
            .from(fileVersions)
            .innerJoin(driveNodes, eq(driveNodes.id, fileVersions.nodeId))
            .innerJoin(driveObjects, eq(driveObjects.id, fileVersions.objectId))
            .where(
                and(
                    eq(fileVersions.nodeId, nodeId),
                    eq(fileVersions.status, 'ready'),
                    whole ? undefined : isNull(fileVersions.supersededAt),
                    after
                        ? sql`(${fileVersions.readyAt}, ${fileVersions.id}) < ${cursor}`
                        : undefined,
                ),
            )
            .orderBy(desc(fileVersions.readyAt), desc(fileVersions.id))
            .limit(HISTORY_PAGE + 1);
        const page = rows.slice(0, HISTORY_PAGE);
        const keyIds = page.flatMap((row) => (row.keyId ? [row.keyId] : []));
        const listed =
            after && listsOnce && keyIds.length
                ? await tx
                      .selectDistinct({ keyId: fileVersions.keyId })
                      .from(fileVersions)
                      .where(
                          and(
                              eq(fileVersions.nodeId, nodeId),
                              eq(fileVersions.status, 'ready'),
                              inArray(fileVersions.keyId, keyIds),
                              sql`(${fileVersions.readyAt}, ${fileVersions.id}) >= ${cursor}`,
                          ),
                      )
                : [];
        const [node] = await tx
            .select({ currentVersionId: driveNodes.currentVersionId })
            .from(driveNodes)
            .where(eq(driveNodes.id, nodeId));
        const stays =
            keeps && page.some((row) => row.supersededAt)
                ? await staysOf(tx, workspaceId, nodeId)
                : null;
        return {
            currentVersionId: node?.currentVersionId ?? null,
            versions: page.map((row) => ({
                ...withVersionSigner(row.version as RawVersionRow),
                supersededAt: row.supersededAt,
                createdAt: row.createdAt,
                keyId: row.keyId,
                keyEpoch: row.keyEpoch,
                mayDelete: !paused && (holder || (writes && row.writtenBy === userId)),
                /* Only where this server keeps them, and for somebody who is told of them. */
                kept: keeps
                    ? {
                          restoredFromAt: row.restoredFromAt,
                          stays: stays?.get(row.version.id as string) ?? null,
                      }
                    : null,
            })),
            pastKeys: await pastKeysOf(
                tx,
                nodeId,
                keyIds,
                listed.flatMap((row) => (row.keyId ? [row.keyId] : [])),
            ),
            nextCursor: rows.length > HISTORY_PAGE ? page.at(-1)!.version.id : null,
            /* Every version there is, on this page and the others; not where a viewer is told of the present one only. */
            whole,
            /* For discardHistory, which deletes those of the other pages too. */
            versionChanges: whole ? (rows[0]?.versionChanges ?? null) : null,
            /* All of its earlier versions, and whether that deletes them for this person. */
            earlier:
                keeps && rows[0]
                    ? {
                          versions: rows[0].earlier,
                          mayDelete: !paused && (holder || (writes && rows[0].others === 0)),
                      }
                    : null,
        };
    }, SNAPSHOT);
}

/*
 * Restoring an earlier version is one swap under the workspace lock: the
 * superseded version becomes current and the displaced one takes its place as
 * the earlier version, so nothing is purged and no bytes move. Refused for a
 * version that is not the file's superseded one, for a file in the trash, and
 * where the drive's files have no room for it to be one (noRoomToRestore).
 */
export async function restoreVersion(workspaceId: string, versionId: string, writer?: string) {
    return withRoom(() => settlingPool(() => restoreVersionOnce(workspaceId, versionId, writer)));
}

async function restoreVersionOnce(workspaceId: string, versionId: string, writer?: string) {
    return transactionKeeping(['ok'], async (tx) => {
        const changeSeq = await nextChangeSeq(tx, workspaceId, writer);
        const [row] = await tx
            .select({
                nodeId: fileVersions.nodeId,
                status: fileVersions.status,
                supersededAt: fileVersions.supersededAt,
                objectStatus: driveObjects.status,
            })
            .from(fileVersions)
            .innerJoin(driveObjects, eq(driveObjects.id, fileVersions.objectId))
            .where(and(eq(fileVersions.id, versionId), eq(fileVersions.workspaceId, workspaceId)));
        if (!row || row.status !== 'ready') return { status: 'not-found' as const };
        const chain = await walk(tx, row.nodeId);
        if (!chain || chain.purged) return { status: 'not-found' as const };
        if (chain.trashed) return { status: 'trashed' as const };
        if (await inFrozen(tx, row.nodeId)) return { status: 'frozen' as const };
        const [node] = await tx
            .select({ currentVersionId: driveNodes.currentVersionId })
            .from(driveNodes)
            .where(eq(driveNodes.id, row.nodeId))
            .for('update');
        if (!node?.currentVersionId || node.currentVersionId === versionId || !row.supersededAt)
            return { status: 'not-superseded' as const };
        if (row.objectStatus !== 'ready')
            return { status: 'unavailable' as const, objectStatus: row.objectStatus };
        // The swap seals nothing: once the file has past keys, it could make a record the present one that
        // opens for nobody who has the file's key (restoreAsNew seals it again).
        if (await hasPastKeys(tx, row.nodeId)) return { status: 'outdated' as const };
        const noRoom = await noRoomToRestore(tx, workspaceId, row.nodeId, versionId);
        if (noRoom) return noRoom;
        const now = await clock(tx);
        const keeps = await keepsMore(tx, row.nodeId);
        if (keeps)
            await markReplaced(tx, {
                nodeId: row.nodeId,
                displacedId: node.currentVersionId,
                saver: { userId: writer ?? null },
                at: now,
            });
        else
            await tx
                .update(fileVersions)
                .set({ supersededAt: now })
                .where(eq(fileVersions.id, node.currentVersionId));
        await tx
            .update(fileVersions)
            .set({
                supersededAt: null,
                monthKept: false,
                // It is the file by this person's choice now, whoever wrote it (asReplaced). Its ready_at stays, so it
                // counts as the file since then: longer than it was, never shorter.
                restoredFrom: versionId,
                restoredFromAt: sql`${fileVersions.readyAt}`,
                restoredBy: writer ?? null,
                ...(keeps && { weigh: true }),
            })
            .where(eq(fileVersions.id, versionId));
        // A version restored is the file's again by choice, not an editing session's: no later save
        // of the session that made it may amend (and purge) it.
        await tx
            .update(driveUploads)
            .set({ editSessionId: null, editedBy: null, amendsVersionId: null })
            .where(
                and(eq(driveUploads.versionId, versionId), isNotNull(driveUploads.editSessionId)),
            );
        await tx
            .update(driveNodes)
            .set({ currentVersionId: versionId, changeSeq, updatedAt: now })
            .where(eq(driveNodes.id, row.nodeId));
        const [restored] = await selectNodes(tx, [row.nodeId]);
        return {
            status: 'ok' as const,
            node: restored!,
            displacedVersionId: node.currentVersionId,
        };
    });
}

/*
 * Discards a file's earlier version now, giving its bytes back; the current version is never touched.
 * `whileCurrent`: only while that version is still the file's current one, decided under the node's
 * lock in the same transaction (the image editor's Replace and delete the original: once someone else
 * saved, the history under their version is never deleted on the strength of an older look).
 * `forbidden`: another person's version, for anyone but the drive's owner or a family's manager
 * (deletes.ts).
 */
export async function discardVersion(
    workspaceId: string,
    versionId: string,
    writer?: string,
    whileCurrent?: string,
) {
    return db.transaction(async (tx) => {
        await lockWorkspace(tx, workspaceId, writer);
        const [version] = await tx
            .select({
                status: fileVersions.status,
                nodeId: fileVersions.nodeId,
                supersededAt: fileVersions.supersededAt,
                writtenBy: fileVersions.writtenBy,
            })
            .from(fileVersions)
            .where(and(eq(fileVersions.id, versionId), eq(fileVersions.workspaceId, workspaceId)))
            .for('update');
        if (!version || version.status !== 'ready') return { status: 'not-found' as const };
        const chain = await walk(tx, version.nodeId);
        if (!chain || chain.purged) return { status: 'not-found' as const };
        const [node] = await tx
            .select({ currentVersionId: driveNodes.currentVersionId })
            .from(driveNodes)
            .where(eq(driveNodes.id, version.nodeId))
            .for('update');
        // The caller's precondition first: a version restored since (now current) is `moved` too.
        if (whileCurrent !== undefined && node?.currentVersionId !== whileCurrent)
            return { status: 'moved' as const, currentVersionId: node?.currentVersionId ?? null };
        if (node?.currentVersionId === versionId || !version.supersededAt)
            return { status: 'current' as const };
        // Someone who saved over a file must not be able to delete what they saved over.
        if (writer && version.writtenBy !== writer && !(await isHolder(tx, workspaceId, writer)))
            return { status: 'forbidden' as const, family: await isFamilys(tx, workspaceId) };
        const which = eq(fileVersions.id, versionId);
        await purgeVersions(tx, workspaceId, version.nodeId, which, 'person');
        return { status: 'ok' as const };
    });
}

/*
 * Every earlier version of a file at once, only while `whileCurrent` is its present one and nothing was saved or
 * restored since listHistory gave `versionChanges`: a restore may have made the one the person asking looked at the
 * present one again, over one they haven't seen.
 * All of them or none, by the rule of each (discardVersion): `not-theirs` where one of them isn't. `versions`, how
 * many somebody was asked about, holds it to that number: the worker may have cleared some of them since.
 */
export async function discardHistory(input: {
    workspaceId: string;
    nodeId: string;
    writer: string;
    whileCurrent: string;
    versionChanges: number;
    versions?: number;
}) {
    const { workspaceId, nodeId, writer, whileCurrent, versionChanges, versions } = input;
    return db.transaction(async (tx) => {
        await lockWorkspace(tx, workspaceId, writer);
        const chain = await walk(tx, nodeId);
        if (chain?.node.workspace_id !== workspaceId || chain.node.kind !== 'file')
            return { status: 'not-found' as const };
        // Asked again under the lock: a share may have ended, or become one to view, since the request came in.
        const { refused } = await standing(tx, writer, chain);
        if (refused) return { status: refused };
        const [node] = await tx
            .select({
                currentVersionId: driveNodes.currentVersionId,
                versionChanges: driveNodes.versionChanges,
            })
            .from(driveNodes)
            .where(eq(driveNodes.id, nodeId))
            .for('update');
        const currentVersionId = node?.currentVersionId ?? null;
        if (currentVersionId !== whileCurrent || node?.versionChanges !== versionChanges)
            return { status: 'moved' as const, currentVersionId };
        if (versions !== undefined) {
            const { rows } = await tx.execute<{ count: number }>(
                sql`select ${earlierOf(nodeId)} as count`,
            );
            if (rows[0]!.count !== versions) return { status: 'moved' as const, currentVersionId };
        }
        const earlier = and(
            isNotNull(fileVersions.supersededAt),
            ne(fileVersions.id, currentVersionId),
        )!;
        if (!(await isHolder(tx, workspaceId, writer))) {
            const [other] = await tx
                .select({ id: fileVersions.id })
                .from(fileVersions)
                .where(
                    and(
                        eq(fileVersions.nodeId, nodeId),
                        eq(fileVersions.status, 'ready'),
                        earlier,
                        // One whose writer isn't known is nobody's.
                        sql`${fileVersions.writtenBy} is distinct from ${writer}::uuid`,
                    ),
                )
                .limit(1);
            if (other)
                return { status: 'not-theirs' as const, family: await isFamilys(tx, workspaceId) };
        }
        const discarded = await purgeVersions(tx, workspaceId, nodeId, earlier, 'person');
        return { status: 'ok' as const, discarded };
    });
}

/* ------------------------------------------------------------------------- */
/* Purge, the outbox, and the worker                                          */
/* ------------------------------------------------------------------------- */

const purgedVersion = (at: Date) => ({
    status: 'purged' as const,
    contentKeyEnvelope: null,
    signerId: null,
    signature: null,
    ...PURGED_VERSION_ORIGIN,
    purgedAt: at,
});

/* A file's own two limits; making room in its drive, and that where the drive holds twice its space (make-room.ts). */
type Limit = 'size' | 'count' | 'room' | 'crowded';
const isLimit = (why: string): why is Limit => ['size', 'count', 'room', 'crowded'].includes(why);

/*
 * Purges the stored versions of one file that `which` names, under the workspace's lock, which the caller took:
 * their bytes go back from `used`, their objects to the outbox once nothing else references them, and the keys
 * only they were under go too. The same few statements however many there are: a file may have a thousand. How
 * many went.
 *
 * `why`: a person asked, the file itself goes, they are past their time, or a limit. The
 * database refuses an earlier version that is kept without one of these, or against what it promises
 * (file_versions_retained), and with it the whole transaction. `replaced`, the rule of a file that keeps one
 * earlier version, is none of them.
 *
 * What came through a link and hasn't been read back goes with the version that was made of it (take-in.ts),
 * also where a copy of the file keeps the object: there is nothing left to seal anew.
 */
export async function purgeVersions(
    tx: Tx,
    workspaceId: string,
    nodeId: string,
    /* `with-item`: every one, with the file itself, whose kept records and past keys go together (purgeOne). */
    which: SQL | 'with-item',
    why: 'person' | 'item' | 'age' | 'replaced' | Limit,
) {
    const only = which === 'with-item' ? undefined : which;
    await tx.execute(sql`select set_config('drive.version_reason', ${why}, true)`);
    const gone = await tx
        .update(fileVersions)
        .set(purgedVersion(new Date()))
        .where(and(eq(fileVersions.nodeId, nodeId), eq(fileVersions.status, 'ready'), only))
        .returning({
            id: fileVersions.id,
            objectId: fileVersions.objectId,
            writerLink: fileVersions.writerLink,
        });
    if (!gone.length) return 0;
    const brought = gone.filter((version) => version.writerLink !== null);
    if (brought.length)
        await tx.delete(driveSentFiles).where(
            and(
                inArray(driveSentFiles.linkId, [...new Set(brought.map((at) => at.writerLink!))]),
                eq(driveSentFiles.status, 'taken'),
                inArray(
                    driveSentFiles.versionId,
                    brought.map((version) => version.id),
                ),
            ),
        );
    if (only) {
        await dropReplaced(
            tx,
            workspaceId,
            [nodeId],
            gone.map((version) => version.id),
        );
        await dropUnusedKeys(tx, [nodeId]);
    }
    const objectIds = [...new Set(gone.flatMap((version) => version.objectId ?? []))];
    await giveBack(tx, workspaceId, nodeId, objectIds);
    await retireUnreferenced(tx, objectIds, isLimit(why) ? gone.map((version) => version.id) : []);
    return gone.length;
}

/*
 * The uploads under way onto a file that is purged end with it, and give back what they reserved, all of them in
 * one go. But for one that is completing: it takes the same lock later, finds the node purged and aborts itself;
 * touching it here would race the store.
 */
async function endUploads(tx: Tx, workspaceId: string, nodeId: string) {
    const pending = await tx
        .select({ id: fileVersions.id })
        .from(fileVersions)
        .where(and(eq(fileVersions.nodeId, nodeId), eq(fileVersions.status, 'pending')));
    if (!pending.length) return;
    const ids = pending.map((version) => version.id);
    const live = await tx
        .select({
            id: driveUploads.id,
            versionId: driveUploads.versionId,
            status: driveUploads.status,
            reservedBytes: driveUploads.reservedBytes,
        })
        .from(driveUploads)
        .where(
            and(
                inArray(driveUploads.versionId, ids),
                inArray(driveUploads.status, ['open', 'completing', 'conflicted']),
            ),
        )
        .for('update');
    const ended = live.filter((upload) => upload.status !== 'completing');
    if (ended.length) {
        const reserved = ended.reduce((sum, upload) => sum + upload.reservedBytes, 0n);
        await adjustStorage(tx, workspaceId, 0n, -reserved);
        const uploadIds = ended.map((upload) => upload.id);
        await tx
            .update(driveUploads)
            .set({ status: 'aborted', reservedBytes: 0n, ...ENDED })
            .where(inArray(driveUploads.id, uploadIds));
        await dropHashes(tx, uploadIds);
    }
    const completing = new Set(
        live.filter((upload) => upload.status === 'completing').map((upload) => upload.versionId),
    );
    const over = ids.filter((id) => !completing.has(id));
    if (!over.length) return;
    const gone = await tx
        .update(fileVersions)
        .set(purgedVersion(new Date()))
        .where(inArray(fileVersions.id, over))
        .returning({ objectId: fileVersions.objectId });
    await retireUnreferenced(
        tx,
        gone.flatMap((version) => version.objectId ?? []),
    );
}

/*
 * Purges one node under the workspace lock the caller took: every version goes,
 * the envelopes are cleared, every live share and link on the node is revoked
 * (nothing comes back from a purge), and the row stays as a tombstone with the
 * next change sequence. Descendants are left to the fan-out; until it reaches
 * them they are unreachable through this node.
 */
async function purgeOne(
    tx: Tx,
    workspaceId: string,
    nodeId: string,
    changeSeq: number,
    /* Its ancestors' ids, root first, when the caller walked it under this lock already. */
    ancestorIds?: string[],
) {
    const [node] = await tx
        .select({ id: driveNodes.id, kind: driveNodes.kind, purgedAt: driveNodes.purgedAt })
        .from(driveNodes)
        .where(and(eq(driveNodes.id, nodeId), eq(driveNodes.workspaceId, workspaceId)))
        .for('update');
    if (!node || node.purgedAt) return false;
    // Where it was when it went, for the share feeds: tombstones keep their parent, so
    // the walk reaches the root through any ancestor purged before it.
    const purgedAncestorIds =
        ancestorIds ?? (await walk(tx, nodeId))?.ancestors.map((ancestor) => ancestor.id) ?? [];
    const now = new Date();
    await tx
        .update(driveNodes)
        .set({
            purgedAt: now,
            purgedAncestorIds,
            keyEnvelope: null,
            metadataEnvelope: null,
            metadataSignerId: null,
            metadataSignature: null,
            ...PURGED_METADATA_ORIGIN,
            // What a key change kept, which a frozen folder's contents hold after it finished.
            prevKeyEnvelope: null,
            prevKeyEpoch: null,
            prevParentKeyEpoch: null,
            ...NO_NAME_BEFORE,
            changeSeq,
            updatedAt: now,
        })
        .where(eq(driveNodes.id, nodeId));
    // After the row above: what the file took is read from its version (`present_bytes`).
    if (node.kind === 'file') {
        await endUploads(tx, workspaceId, nodeId);
        await purgeVersions(tx, workspaceId, nodeId, 'with-item', 'item');
    }
    await tx
        .update(driveShares)
        .set({ revokedAt: now, updatedAt: now })
        .where(and(eq(driveShares.nodeId, nodeId), isNull(driveShares.revokedAt)));
    await tx
        .update(driveLinks)
        .set({ revokedAt: now })
        .where(and(eq(driveLinks.nodeId, nodeId), isNull(driveLinks.revokedAt)));
    if (node.kind === 'folder' && (await holdsAddLinks(tx, nodeId))) {
        // What was sent to it and never taken in goes with it.
        await dropSentFiles(tx, eq(driveAddLinks.nodeId, nodeId));
        await endAddLinks(tx, eq(driveAddLinks.nodeId, nodeId));
    }
    await dropKept(tx, workspaceId, [nodeId]);
    await dropReplaced(tx, workspaceId, [nodeId]);
    if (node.kind === 'file') await dropHistory(tx, nodeId);
    return true;
}

/*
 * Delete forever: a person's request for one trashed node, or the sweep's for a
 * trash root past retention. The node itself must carry `trashed_at`; anything
 * merely inside a trashed folder goes with that folder. A person's (`writer`) only
 * for what they may delete (deletes.ts), and as part of emptying the Trash (`emptying`) only
 * while they hold the drive, their own items too; the sweep asks nobody. `unchangedSince`: only while
 * neither it nor anything in it has a change number above that one.
 */
export async function purgeNode(input: {
    workspaceId: string;
    nodeId: string;
    writer?: string;
    emptying?: boolean;
    unchangedSince?: number;
    /*
     * The sweep's, in days: refused unless it has been in the Trash for longer still, and where something in it
     * is still to be compared or taken in (purgeExpiredTrash).
     */
    expiredAfter?: number;
    /* What the person was told waits, in it at least (waiting.ts). */
    waiting?: WaitingTold[];
}) {
    return transactionKeeping(['ok'], async (tx) => {
        const changeSeq = await nextChangeSeq(tx, input.workspaceId, input.writer);
        const chain = await walk(tx, input.nodeId);
        switch (purgeRefusal(chain, input.workspaceId)) {
            case 'not-found':
                return { status: 'not-found' as const };
            case 'root':
                return { status: 'root' as const };
            case 'not-trashed':
                return { status: 'not-trashed' as const };
        }
        if (
            input.writer &&
            !(input.emptying
                ? await isHolder(tx, input.workspaceId, input.writer)
                : (await mayDelete(tx, input.workspaceId, input.writer, [input.nodeId])).size > 0)
        )
            return { status: 'forbidden' as const };
        if (input.unchangedSince !== undefined) {
            const { rows } = await tx.execute<{ one: number }>(sql`
                with recursive ${changedSince(input.workspaceId, input.unchangedSince)}
                select 1 as one from changed where id = ${input.nodeId}`);
            if (rows.length) return { status: 'changed' as const };
        }
        if (input.expiredAfter !== undefined) {
            const [expired] = await tx
                .select({ id: driveNodes.id })
                .from(driveNodes)
                .where(and(eq(driveNodes.id, input.nodeId), trashedLongerThan(input.expiredAfter)));
            if (
                !expired ||
                (await hasReplacedIn(tx, input.workspaceId, input.nodeId)) ||
                (await hasWaitingIn(tx, input.workspaceId, input.nodeId))
            )
                return { status: 'waits' as const };
        }
        if (input.writer)
            await askAboutWaiting(tx, input.workspaceId, foldersOf([chain]), input.waiting);
        await purgeOne(tx, input.workspaceId, input.nodeId, changeSeq);
        return { status: 'ok' as const };
    });
}

/* Nothing is sent to a file. */
const foldersOf = (chains: (Walk | null | undefined)[]) =>
    new Set(chains.flatMap((chain) => (chain?.node.kind === 'folder' ? [chain.node.id] : [])));
/* Throws where more waits in these folders, sent through links, than the person was told of (waiting.ts). */
async function askAboutWaiting(
    tx: Tx,
    workspaceId: string,
    folders: ReadonlySet<string>,
    told: WaitingTold[] | undefined,
) {
    if (!folders.size) return;
    const ask = asked(told);
    await lookAtFolders(tx, ask, workspaceId, folders);
    settle(ask);
}
/* Which of some items emptying the Trash leaves, asked with `upTo`: as liveTrashRoots leaves them out. */
export const staysSince =
    (tx: Tx, workspaceId: string, upTo: number | undefined) =>
    async (ids: string[]): Promise<ReadonlySet<string>> => {
        if (upTo === undefined) return new Set();
        const { rows } = await tx.execute<{ id: string }>(sql`
            with recursive ${changedSince(workspaceId, upTo)}
            select id from changed
            where id = any(string_to_array(${ids.join(',')}, ',')::uuid[])`);
        return new Set(rows.map(({ id }) => id));
    };
/* The same of all that emptying the Trash takes. */
async function askAboutTrash(
    tx: Tx,
    workspaceId: string,
    upTo: number | undefined,
    told: WaitingTold[] | undefined,
) {
    const ask = asked(told);
    await lookAtTrash(tx, ask, workspaceId, staysSince(tx, workspaceId, upTo));
    settle(ask);
}

/* Why a node may not be deleted forever, by its walk; null when it may. */
function purgeRefusal(chain: Walk | null, workspaceId: string) {
    if (!changeable(chain, workspaceId)) return 'not-found' as const;
    if (chain.node.parent_id === null) return 'root' as const;
    if (chain.node.trashed_at === null) return 'not-trashed' as const;
    return null;
}

/*
 * How many items, over a whole request, a purge looks at to see that they are still what was made
 * (stillAsMade): past the 10,000 files and 10,000 folders an archive may be extracted to. It took
 * 0.14 s of the 2 s a batch may hold the lock (BATCH_HOLD_MS) on a laptop, in step with the number.
 */
export const MAX_MADE_ITEMS = 25_000;

/*
 * Which of the nodes `made` names are, with everything below them, still exactly what their maker
 * made (@hushos/crypto/made): each thing where it was made, under the metadata it was made with (a new
 * name or colour raises its version; a key change's re-seal doesn't, nor a tag, which isn't kept in
 * it), each file with the one version it was made with and none being uploaded onto it, nothing added
 * or gone, nothing inside put in the Trash on its own, and no live share or link on any of it. Asked
 * under the workspace's lock, which every write that could change the answer takes.
 *
 * The same few statements however many nodes there are, reading no more below each than one thing
 * past what its maker says there is: the caller holds those to MAX_MADE_ITEMS. The index on a node's
 * parent leaves out what is in the Trash on its own, so that is looked for once, in the workspace's
 * Trash. `offset 0`, with table scans off for this one query, holds each node's children and versions
 * to a look-up in their index: left to the planner, whose counts are from before the files were made,
 * ten thousand of them read every node there is once each. Nor is the query compiled first (`jit`): with
 * counts from just after they were made the planner expects fifty times the rows there are, and
 * compiling took longer than the look.
 */
async function stillAsMade(tx: Tx, workspaceId: string, made: ReadonlyMap<string, Made>) {
    if (!made.size) return new Set<string>();
    const asked = [...made].map(([id, { count }]) => `${id}:${count}`).join(',');
    await tx.execute(sql`set local enable_seqscan = off`);
    await tx.execute(NO_JIT);
    const { rows } = await tx.execute<{
        root: string;
        id: string;
        parent_id: string;
        metadata_version: number;
        version_id: string | null;
        touched: boolean;
    }>(sql`
        select r.root, m.*
        from (
            select split_part(one, ':', 1)::uuid as root, split_part(one, ':', 2)::int as said
            from unnest(string_to_array(${asked}, ',')) as one
        ) r
        cross join lateral (
            with recursive below as (
                select id, parent_id, metadata_version from drive_nodes where id = r.root
                union all
                select n.id, n.parent_id, n.metadata_version
                from below b cross join lateral (
                    select id, parent_id, metadata_version from drive_nodes
                    where parent_id = b.id and trashed_at is null and purged_at is null
                    offset 0
                ) n
            )
            select b.id, b.parent_id, b.metadata_version, v.id as version_id,
                   b.id in (select t.parent_id from drive_nodes t
                            where t.workspace_id = ${workspaceId} and t.trashed_at is not null
                              and t.purged_at is null)
                   or b.id in (select s.node_id from drive_shares s
                               where s.workspace_id = ${workspaceId} and s.revoked_at is null)
                   or b.id in (select l.node_id from drive_links l
                               where l.workspace_id = ${workspaceId} and l.revoked_at is null)
                   or b.id in (select a.node_id from drive_add_links a
                               where a.workspace_id = ${workspaceId}
                                 and (a.revoked_at is null or a.waiting > 0))
                       as touched
            from below b
            left join lateral (
                select id from file_versions
                where node_id = b.id and status <> 'purged'
                offset 0
            ) v on true
            limit r.said + 1
        ) m
    `);
    await tx.execute(sql`set local jit to default`);
    await tx.execute(sql`set local enable_seqscan to default`);
    const found = new Map([...made].map(([id, { key }]) => [id, nothingMade(key)]));
    const touched = new Set<string>();
    for (const row of rows) {
        if (row.touched) touched.add(row.root);
        const item = {
            id: row.id,
            parentId: row.parent_id,
            metadataVersion: row.metadata_version,
            versionId: row.version_id,
        };
        found.set(row.root, madeWith(found.get(row.root)!, item));
    }
    return new Set(
        [...made].flatMap(([id, said]) => {
            const is = found.get(id)!;
            const same = is.count === said.count && is.digest === said.digest;
            return same && !touched.has(id) ? [id] : [];
        }),
    );
}

/* What a clean-up says of an item: what it made of it, and when it put it in the Trash itself. */
export type MadeAndTrashed = Made & { trashedAt: Date };

/*
 * `forbidden`: not theirs alone, and they neither own the drive nor manage the family (deletes.ts).
 * `changed`: not what the request said was made and trashed there (`made`), or not frozen as it said
 * (`frozen`), so nothing of it went.
 */
export type PurgeRefusal = 'not-found' | 'root' | 'not-trashed' | 'forbidden' | 'busy' | 'changed';
export type PurgeOutcome =
    | { id: string; status: 'purged'; changeSeq: number }
    /* Inside `by`, a folder of the same request that was purged: the fan-out takes it with it. */
    | { id: string; status: 'covered'; by: string }
    | { id: string; status: 'refused'; reason: PurgeRefusal };

/*
 * Delete forever for a selection, in one transaction: each node purgeNode
 * would purge is purged by the same purgeOne (versions, the outbox, shares and
 * links, the tombstone), and the rest refused one by one, so one refusal keeps
 * none of the others back. Only a node with its own trashed_at goes, never a
 * top folder. A node inside another of the request that goes is `covered`:
 * the fan-out purges it with its folder, as it would after a single purge of
 * the folder, rather than this request purging it on its own.
 *
 * Purging is a member's (the route's requireMember): someone who is not one
 * is answered without the workspace's lock ever being taken. A member who doesn't
 * manage the family purges only what is theirs alone (deletes.ts), a clean-up
 * (`made`) included: what they say they made is their word. A member who is
 * held or has left in a group area moves nothing (requireStillWriter, under
 * the lock). Each purged node takes its own change number, in the order
 * given, as for trashNodes.
 *
 * A purge costs a dozen statements a node (its versions, storage, the outbox,
 * shares and links), so 200 files can take a second here and more on a slower
 * database: a request stops purging once it has held the lock `budgetMs`
 * (PURGE_BUDGET_MS), keeps what it purged, and answers the rest `busy`, with
 * whatever is covered by them, for the client to send again. BATCH_HOLD_MS
 * still ends anything that runs past it, rolling it all back.
 *
 * With `made`, a clean-up's delete that nobody asked for: each node goes only while it and all it
 * holds are still what the caller made (stillAsMade), checked under the same lock it is purged under.
 * One that isn't, or that `made` doesn't speak of, is refused `changed`, and whatever else of the
 * request is inside it with it: it stays in the Trash whole. So is one whose `trashed_at` isn't the
 * caller's own: someone put it back, and it was trashed again since. One put back and still there is
 * `not-trashed`, as for any delete. One of more than MAX_MADE_ITEMS is never looked through, so never
 * deleted this way; a request of more altogether leaves the rest `busy`.
 *
 * With `frozen`, one item a device found nothing opens (kept.ts, isFrozen), and the change number it
 * found that at: it goes only while it is still frozen and still at that number, checked under the
 * same lock. Another device may have opened it since, and what opens is never deleted for not opening.
 * One at a time: a folder named with something in it would take that along, refused or not.
 */
export async function purgeNodes(input: {
    workspaceId: string;
    nodeIds: string[];
    writer: string;
    made?: ReadonlyMap<string, MadeAndTrashed>;
    frozen?: number;
    /* What the person was told waits in all they delete (waiting.ts): with more in these, none of them goes. */
    waiting?: WaitingTold[];
    /* How long it may keep purging once it holds the lock; tests set it low. */
    budgetMs?: number;
}) {
    const { workspaceId, nodeIds, writer, made, frozen, budgetMs = PURGE_BUDGET_MS } = input;
    if (nodeIds.length < 1 || nodeIds.length > MAX_NODE_BATCH)
        throw new RangeError(`Delete between 1 and ${MAX_NODE_BATCH} items at a time.`);
    if (new Set(nodeIds).size !== nodeIds.length) throw new RangeError('An item is named twice.');
    if (frozen !== undefined && nodeIds.length > 1)
        throw new RangeError('Delete a frozen item by itself.');
    if (!(await holdsWorkspace(db, writer, workspaceId)))
        return nodeIds.map((id): PurgeOutcome => ({ id, status: 'refused', reason: 'not-found' }));
    return inBatch(async (tx, holding) => {
        const firstSeq = (await lockWorkspace(tx, workspaceId, writer)) + 1;
        const inTime = holding();
        // The budget counts from the lock; the walks are one statement, so they spend little of it.
        const since = performance.now();
        const walks = await walkAll(tx, nodeIds);
        inTime();
        const checked = nodeIds.map((id) => {
            const chain = walks.get(id)!;
            return { id, chain, refusal: purgeRefusal(chain, workspaceId) as PurgeRefusal | null };
        });
        const possible = checked.filter((entry) => !entry.refusal);
        const allowed = await mayDelete(
            tx,
            workspaceId,
            writer,
            possible.map((entry) => entry.id),
        );
        inTime();
        for (const entry of possible) if (!allowed.has(entry.id)) entry.refusal = 'forbidden';
        const [one] = checked;
        if (frozen !== undefined && !one!.refusal) {
            const still = await tx
                .select({ id: driveNodes.id })
                .from(driveNodes)
                .where(and(eq(driveNodes.id, one!.id), isFrozen('drive_nodes')));
            inTime();
            // Nor while something of it, or of a folder above it, waits to be compared (keepReplaced).
            const above = one!.chain!.ancestors.map((ancestor) => ancestor.id);
            const { rows: waits } = await tx.execute<{ one: number }>(sql`
                select 1 as one from drive_replaced_parts
                where node_id = any(string_to_array(${[one!.id, ...above].join(',')}, ',')::uuid[])
                limit 1`);
            inTime();
            if (!still.length || waits.length > 0 || Number(one!.chain!.node.change_seq) !== frozen)
                one!.refusal = 'changed';
        }
        // What a person asks for goes even when the folder it is in, asked for too, isn't theirs to
        // delete and stays. A clean-up nobody asked for keeps such a folder whole (below).
        const passed = new Set(checked.filter((entry) => !entry.refusal).map((entry) => entry.id));
        if (made) {
            const named = new Set(possible.map((entry) => entry.id));
            // Put in the Trash by the caller and there since; small enough to look through at all; and
            // of those, as many as one request looks through, the rest waiting for the next.
            const looked = new Map<string, Made>();
            let items = 0;
            for (const entry of checked) {
                const said = made.get(entry.id);
                // Only in the Trash through a folder: moved there since.
                if (entry.refusal === 'not-trashed' && entry.chain!.trashed)
                    entry.refusal = 'changed';
                if (entry.refusal) continue;
                const trashedAt = new Date(entry.chain!.node.trashed_at!).getTime();
                if (said?.trashedAt.getTime() !== trashedAt || said.count > MAX_MADE_ITEMS)
                    entry.refusal = 'changed';
                else if (items + said.count > MAX_MADE_ITEMS) entry.refusal = 'busy';
                else {
                    items += said.count;
                    looked.set(entry.id, said);
                }
            }
            const asMade = await stillAsMade(tx, workspaceId, looked);
            inTime();
            // One inside another of them was put in the Trash on its own, so the other is kept
            // back, and it with it.
            for (const entry of checked)
                if (
                    !entry.refusal &&
                    (!asMade.has(entry.id) ||
                        entry.chain!.ancestors.some((ancestor) => named.has(ancestor.id)))
                )
                    entry.refusal = 'changed';
            // So none of what is left is inside another.
            passed.clear();
        }
        const outcomes = new Map<string, PurgeOutcome>();
        const going: string[] = [];
        for (const { id, chain, refusal } of checked) {
            if (refusal) outcomes.set(id, { id, status: 'refused', reason: refusal });
            else {
                // Root first: the outermost of the request's nodes above it, which always goes.
                const by = chain!.ancestors.find((ancestor) => passed.has(ancestor.id));
                if (by) outcomes.set(id, { id, status: 'covered', by: by.id });
                else going.push(id);
            }
        }
        const folders = foldersOf(going.map((id) => walks.get(id)));
        await askAboutWaiting(tx, workspaceId, folders, input.waiting);
        inTime();
        const left = new Set<string>();
        let purged = 0;
        for (const id of going) {
            // Past the budget, with at least one done: the rest wait for the next request.
            if (purged > 0 && performance.now() - since > budgetMs) {
                left.add(id);
                continue;
            }
            // Each tombstone its own number, in order, from the lock's: the lock keeps them ours.
            const changeSeq = firstSeq + purged;
            const ancestorIds = walks.get(id)!.ancestors.map((ancestor) => ancestor.id);
            await purgeOne(tx, workspaceId, id, changeSeq, ancestorIds);
            outcomes.set(id, { id, status: 'purged', changeSeq });
            purged++;
            inTime();
        }
        // The counter catches up once, past the last number a tombstone took.
        if (purged) await moreChangeSeqs(tx, workspaceId, purged);
        for (const [id, outcome] of outcomes)
            if (outcome.status === 'covered' && left.has(outcome.by)) left.add(id);
        for (const id of left) outcomes.set(id, { id, status: 'refused', reason: 'busy' });
        return nodeIds.map((id) => outcomes.get(id)!);
    });
}

/*
 * Removes a copy its maker made and then didn't share (a photo cleaned for a share or link that was
 * refused, docs/editing-design.md "As built: cleaned share copies"), only while it is still nothing
 * but that: the version the maker minted is the copy's current and only one, none is being uploaded
 * onto it, nobody has a live share or link on it, and it is where and as it was made (its parent and
 * its metadata's version, which a move, a new name or a colour changes and a key change's re-seal or a tag doesn't). The copy is in sight from the moment it is
 * saved, so in a family folder or a shared one someone may have saved over it or shared it by now,
 * and deleting it by its id would take their work. Checked under the workspace's lock, which every
 * version, share and link takes too, and removed in the same transaction: deleted forever for who
 * may delete it (deletes.ts), put in its owner's Trash for an editor, as their clean-up always was.
 */
export async function removeUnsharedCopy(input: {
    workspaceId: string;
    nodeId: string;
    versionId: string;
    /* As its maker created it. */
    parentId: string;
    metadataVersion: number;
    writer: string;
}) {
    return db.transaction(async (tx) => {
        await lockWorkspace(tx, input.workspaceId, input.writer);
        const chain = await walk(tx, input.nodeId);
        if (!chain || chain.node.workspace_id !== input.workspaceId || chain.purged)
            return { status: 'not-found' as const };
        // Asked again under the lock: a share ended since the route's own check no longer counts.
        const access = await accessFor(tx, input.writer, chain);
        if (!access) return { status: 'not-found' as const };
        if (!atLeast(access.role, 'editor')) return { status: 'forbidden' as const };
        if (chain.node.parent_id === null || chain.node.kind !== 'file')
            return { status: 'changed' as const };
        const made = madeWith(nothingMade(), {
            id: input.nodeId,
            parentId: input.parentId,
            metadataVersion: input.metadataVersion,
            versionId: input.versionId,
        });
        if (!(await stillAsMade(tx, input.workspaceId, new Map([[input.nodeId, made]]))).size)
            return { status: 'changed' as const };
        // Its ids are no secret in a shared or family folder, so naming them doesn't make it theirs.
        if (
            access.role === 'owner' &&
            (await mayDelete(tx, input.workspaceId, input.writer, [input.nodeId])).size
        ) {
            const changeSeq = await nextChangeSeq(tx, input.workspaceId);
            await purgeOne(tx, input.workspaceId, input.nodeId, changeSeq);
            return { status: 'deleted' as const };
        }
        if (chain.node.trashed_at === null) {
            const changeSeq = await nextChangeSeq(tx, input.workspaceId);
            await markTrashed(tx, [input.nodeId], changeSeq, new Date());
        }
        return { status: 'trashed' as const };
    });
}

/*
 * The trash roots a person can still act on: rows with their own `trashed_at`
 * and no purged ancestor, oldest first. A trashed item inside a folder that was
 * since deleted forever is not one of them: the fan-out purges it, purgeNode
 * refuses it, and counting it would leave the trash "not empty" until then.
 * `upTo`: only those that are as they were at that change number, with all that is in them. `at` is the
 * number they were read at.
 */
async function liveTrashRoots(workspaceId: string, limit: number, upTo?: number) {
    const { rows } = await db.execute<{ root: string; at: string }>(sql`
        with recursive ${changedSince(workspaceId, upTo)},
        up as (
            select n.id as root, n.parent_id, n.trashed_at as root_trashed_at, false as gone
            from drive_nodes n
            where n.workspace_id = ${workspaceId}
              and n.trashed_at is not null and n.purged_at is null
              and not exists (select 1 from changed c where c.id = n.id)
            union all
            select u.root, p.parent_id, u.root_trashed_at, p.purged_at is not null
            from up u join drive_nodes p on p.id = u.parent_id
            where not u.gone
        )
        select root, (select change_seq from workspaces where id = ${workspaceId}) as at from up
        group by root, root_trashed_at
        having not bool_or(gone)
        order by root_trashed_at asc, root asc
        limit ${limit}
    `);
    return { roots: rows.map((row) => row.root), at: Number(rows[0]?.at ?? 0) };
}

/*
 * Empty trash, in bounded steps: up to `limit` trash roots are purged in their
 * own transactions, and the caller learns how many remain, so a trash holding
 * a hundred thousand roots is drained by repeated requests rather than one.
 * Somebody who stops holding the drive on the way empties no more: `forbidden`, with
 * what went before it gone.
 * `upTo`: the change number the question was read at (getStorageBreakdown). Only what was there then and is as it
 * was goes: what came in since stays, and so does a folder or file with something newer in it, and neither is
 * counted as remaining. Without it, as apps from before it ask, whatever is there.
 * Where more files wait in what goes, sent through links, than they were told of (`waiting`), it is refused with
 * all that waits there: asked of all of it before anything goes, and of each as it goes. One that holds more only
 * by then ends the batch before it, and the next request is the one refused.
 */
export async function emptyTrash(
    workspaceId: string,
    {
        limit = 100,
        writer,
        upTo,
        waiting,
    }: { limit?: number; writer?: string; upTo?: number; waiting?: WaitingTold[] } = {},
) {
    const askOfAll = async () => {
        if (writer) await db.transaction((tx) => askAboutTrash(tx, workspaceId, upTo, waiting));
    };
    await askOfAll();
    const { roots, at } = await liveTrashRoots(workspaceId, limit, upTo);
    let purged = 0;
    for (const root of roots) {
        let result;
        try {
            result = await purgeNode({
                workspaceId,
                nodeId: root,
                writer,
                emptying: true,
                // Up to that read they are as asked about; from there on it is looked at under the lock.
                unchangedSince: upTo === undefined ? undefined : at,
                waiting,
            });
        } catch (error) {
            if (!(error instanceof FilesWaitingError)) throw error;
            if (purged) break;
            await askOfAll();
            throw error;
        }
        if (result.status === 'forbidden') return { status: 'forbidden' as const, purged };
        if (result.status === 'ok') purged++;
    }
    // Bounded like the batch itself: the caller only needs zero or not.
    const remaining = (await liveTrashRoots(workspaceId, limit + 1, upTo)).roots.length;
    return { status: 'ok' as const, purged, remaining };
}

/*
 * The fan-out: nodes whose parent is purged but which are not themselves. One
 * level per call; the worker calls until nothing is returned. Each node is its
 * own short transaction, so a huge subtree never holds the workspace lock long.
 */
export async function purgeDescendants(limit = 1000) {
    const parent = sql`p`;
    const rows = await db.execute<{ id: string; workspace_id: string }>(sql`
        select n.id, n.workspace_id
        from drive_nodes n
        join drive_nodes ${parent} on p.id = n.parent_id
        where p.purged_at is not null and n.purged_at is null
        order by n.workspace_id
        limit ${limit}
    `);
    let purged = 0;
    for (const row of rows.rows) {
        const { status } = await transactionKeeping(['purged'], async (tx) => {
            const changeSeq = await nextChangeSeq(tx, row.workspace_id);
            return {
                status: (await purgeOne(tx, row.workspace_id, row.id, changeSeq))
                    ? 'purged'
                    : 'gone',
            };
        });
        if (status === 'purged') purged++;
    }
    return purged;
}

/* By the time it was put in the Trash last. */
const trashedLongerThan = (days: number) =>
    sql`${driveNodes.trashedAt} < now() - make_interval(days => ${days})`;

/*
 * Trash roots past retention, purged like a person's delete-forever would. Not one that has, itself or
 * in it, something a manager's device still has to compare (kept.ts, keepReplaced), or files sent through
 * links that are still to be taken in (waiting.ts): it waits for that, or for somebody who may delete it.
 * How long each has been there is asked again as it goes (purgeNode).
 */
export async function purgeExpiredTrash(retentionDays: number, limit = 100) {
    const rows = await db
        .select({ id: driveNodes.id, workspaceId: driveNodes.workspaceId })
        .from(driveNodes)
        .where(
            and(
                trashedLongerThan(retentionDays),
                isNull(driveNodes.purgedAt),
                // Here and not after the limit, or as many of them as that would hold up all the rest.
                sql`${driveNodes.id} not in (${withReplaced(sql`select p.workspace_id from drive_replaced_parts p`)})`,
                sql`${driveNodes.id} not in (${withWaiting()})`,
            ),
        )
        .orderBy(asc(driveNodes.trashedAt))
        .limit(limit);
    let purged = 0;
    for (const row of rows) {
        const result = await purgeNode({
            workspaceId: row.workspaceId,
            nodeId: row.id,
            expiredAfter: retentionDays,
        });
        if (result.status === 'ok') purged++;
    }
    return purged;
}

/*
 * A person's: every earlier version in a drive now, a batch at a time, for who holds it (deletes.ts).
 * Asked again under the lock of each one's own transaction, so somebody who stops managing the family
 * or leaves it meanwhile deletes no more: `forbidden`, with what went before it gone. A current version is
 * never touched, whatever its timestamps say: the check is on the node's pointer, not the row.
 * `upTo`: only those replaced by then, as getStorageBreakdown said, so that what somebody saves over after the
 * question stays. Without it, as apps from before it ask, whatever is there.
 */
export async function discardSupersededVersions(
    workspaceId: string,
    deleter: string,
    { limit = 200, upTo }: { limit?: number; upTo?: string } = {},
) {
    /* Whether `version` is one of them, asked as they are picked and again under the lock: it may have come back. */
    const there = (version: SQL) => sql`(
        ${isEarlier(version)} and ${version}.workspace_id = ${workspaceId} and ${replacedBy(version, upTo)}
        and not exists (select 1 from drive_nodes n
                        where n.id = ${version}.node_id and n.current_version_id = ${version}.id))`;
    const { rows } = await db.execute<{ id: string; node_id: string }>(sql`
        select v.id, v.node_id from file_versions v
        where ${there(sql`v`)}
        order by v.superseded_at
        limit ${limit}
    `);
    let purged = 0;
    // A file's together, in one transaction: the longest-ago replaced file first.
    for (const [nodeId, versions] of grouped(rows)) {
        const allowed = await db.transaction(async (tx) => {
            await lockWorkspace(tx, workspaceId, deleter);
            if (!(await isHolder(tx, workspaceId, deleter))) return false;
            const picked = uuids(versions.map((version) => version.id));
            const which = sql`${fileVersions.id} = any(${picked}) and ${there(sql`${fileVersions}`)}`;
            purged += await purgeVersions(tx, workspaceId, nodeId, which, 'person');
            return true;
        });
        if (!allowed) return { status: 'forbidden' as const, purged };
    }
    return { status: 'ok' as const, purged };
}

/*
 * Tombstones past their window, leaves first: a row with children still present
 * is skipped, and the non-cascading parent key would refuse it anyway.
 */
export async function deleteExpiredTombstones(tombstoneDays: number, limit = 1000) {
    return db.transaction(async (tx) => {
        const result = await tx.execute<{
            id: string;
            workspace_id: string;
            change_seq: string | null;
        }>(sql`
            delete from drive_nodes
            where id in (
                select t.id from drive_nodes t
                where t.purged_at is not null
                  and t.purged_at < now() - make_interval(days => ${tombstoneDays})
                  and not exists (select 1 from drive_nodes c where c.parent_id = t.id)
                limit ${limit}
            )
            returning id, workspace_id, change_seq
        `);
        // Each workspace remembers the newest deletion it can no longer tell a client about.
        const highest = new Map<string, number>();
        for (const row of result.rows) {
            const seq = row.change_seq === null ? 0 : Number(row.change_seq);
            highest.set(row.workspace_id, Math.max(highest.get(row.workspace_id) ?? 0, seq));
        }
        for (const [workspaceId, seq] of highest)
            await tx
                .update(workspaces)
                .set({
                    tombstonesDroppedThrough: sql`greatest(${workspaces.tombstonesDroppedThrough}, ${seq})`,
                })
                .where(eq(workspaces.id, workspaceId));
        return result.rows.length;
    });
}

/* Whether an earlier version was replaced by then, or, where nobody says when, at all. */
const replacedBy = (version: SQL, upTo: string | undefined) =>
    upTo === undefined ? sql`true` : sql`${version}.superseded_at <= ${upTo}::timestamptz`;
/*
 * `changed`: every item of a drive with a change number above `since`, and every folder above one; none where no
 * number is given. Whatever happens to an item (the Trash and back, a new version, a move) gives it the drive's next
 * number, in one transaction under the drive's lock, so what was read at a number shows all up to it and nothing
 * after. Up from what changed and not down through a folder, which can hold any number of items. Not what was
 * deleted for good: its folder has less in it, and emptying the Trash does that itself.
 */
const changedSince = (workspaceId: string, since: number | undefined) => sql`changed as (
    select id, parent_id from drive_nodes
    where workspace_id = ${workspaceId} and change_seq > ${since ?? null}::bigint and purged_at is null
    union
    select p.id, p.parent_id from changed c join drive_nodes p on p.id = c.parent_id
)`;
/* A drive's trash, with everything in it. */
const trashedIn = (workspaceId: string) => sql`trashed as (
    select id from drive_nodes
    where workspace_id = ${workspaceId} and trashed_at is not null and purged_at is null
    union
    select n.id from drive_nodes n join trashed t on n.parent_id = t.id
    where n.purged_at is null
)`;
/* Whether a version (v) of an item (n) is an earlier one that discardSupersededVersions takes. */
const removableIn = (workspaceId: string) => sql`(
    v.workspace_id = ${workspaceId} and ${isEarlier(sql`v`)}
    and n.current_version_id is distinct from v.id and n.purged_at is null)`;

/*
 * What a person could free without losing anything current: bytes held by
 * everything in the trash (trashed roots and all beneath them, with what
 * waits to be taken in there) and by earlier versions of files. Both count against quota until purged.
 * `trashUpTo` is the drive's change number as they were counted, null with nothing in the trash: with it emptyTrash
 * takes what was counted here, and no more.
 * `superseded` leaves out those of files in the trash, which `trash` has. `removable` is what
 * discardSupersededVersions takes, those too, and `removableUpTo` when the last of them was replaced, to the
 * microsecond, null where there is none. That one and no clock: a save whose version isn't among them yet has read its
 * time already. It did so with the drive's lock, though, which it had after all of these were there.
 */
export async function getStorageBreakdown(workspaceId: string) {
    const [row] = await db.transaction(async (tx) => {
        await tx.execute(NO_JIT);
        const { rows } = await tx.execute<{
            trash_bytes: string;
            trash_items: number;
            change_seq: string;
            superseded_bytes: string;
            superseded_versions: number;
            removable_bytes: string;
            removable_versions: number;
            removable_up_to: string | null;
        }>(sql`
            with recursive ${trashedIn(workspaceId)},
            trash_versions as (
                select distinct v.node_id, o.id, o.ciphertext_size as bytes
                from file_versions v
                join drive_objects o on o.id = v.object_id
                where v.node_id in (select id from trashed) and v.status = 'ready'
            ),
            -- Sent to a folder in there and not taken in yet: deleted with it.
            trash_waiting as (
                select coalesce(sum(o.ciphertext_size), 0) as bytes
                from drive_sent_files s
                join drive_add_links l on l.id = s.link_id
                join drive_objects o on o.id = s.object_id
                where s.workspace_id = ${workspaceId} and s.status = 'waiting'
                  and l.node_id in (select id from trashed)
            ),
            removable as (
                select v.id, v.node_id, v.object_id, v.superseded_at,
                       v.node_id in (select id from trashed) as in_trash,
                       -- Freed by deleting them all: not what the present version was restored from.
                       case when exists (select 1 from file_versions p
                                         where p.id = n.current_version_id and p.object_id = v.object_id)
                            then 0 else o.ciphertext_size end as bytes
                from file_versions v
                join drive_nodes n on n.id = v.node_id
                join drive_objects o on o.id = v.object_id
                where ${removableIn(workspaceId)}
            ),
            -- Once for the versions of a file that share them.
            removable_objects as (select distinct node_id, object_id, in_trash, bytes from removable)
            select
                ((select coalesce(sum(bytes), 0) from trash_versions) + (select bytes from trash_waiting))::text
                    as trash_bytes,
                (select count(*) from trashed)::int as trash_items,
                (select change_seq from workspaces where id = ${workspaceId})::text as change_seq,
                (select coalesce(sum(bytes), 0) from removable_objects where not in_trash)::text
                    as superseded_bytes,
                (select count(*) from removable where not in_trash)::int as superseded_versions,
                (select coalesce(sum(bytes), 0) from removable_objects)::text as removable_bytes,
                (select count(*) from removable)::int as removable_versions,
                (select to_char(max(superseded_at) at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') from removable)
                    as removable_up_to
        `);
        return rows;
    });
    return {
        trashBytes: BigInt(row?.trash_bytes ?? '0'),
        trashItems: row?.trash_items ?? 0,
        trashUpTo: row?.trash_items ? Number(row.change_seq) : null,
        supersededBytes: BigInt(row?.superseded_bytes ?? '0'),
        supersededVersions: row?.superseded_versions ?? 0,
        removableBytes: BigInt(row?.removable_bytes ?? '0'),
        removableVersions: row?.removable_versions ?? 0,
        removableUpTo: row?.removable_up_to ?? null,
    };
}

/*
 * How many earlier versions there are, `upTo` a time only those replaced by then: all, and without those of files in
 * the trash. Not what deleting them frees, as one that stays may have the same bytes.
 */
export async function countSupersededVersions(workspaceId: string, upTo?: string) {
    return db.transaction(async (tx) => {
        await tx.execute(NO_JIT);
        const { rows } = await tx.execute<{ superseded: number; removable: number }>(sql`
            with recursive ${trashedIn(workspaceId)}
            select count(*)::int as removable,
                   (count(*) filter (where v.node_id not in (select id from trashed)))::int as superseded
            from file_versions v join drive_nodes n on n.id = v.node_id
            where ${removableIn(workspaceId)} and ${replacedBy(sql`v`, upTo)}`);
        return rows[0]!;
    });
}

/* A deleted object whose only copy is the primary's: it stays until the replica has one. */
const waitsForCopy = and(
    eq(driveObjectDeletions.published, true),
    eq(driveObjectDeletions.replicated, false),
);
const primaryStillThere = and(
    isNull(driveObjectDeletions.doneAt),
    isNull(driveObjectDeletions.primaryDeletedAt),
);

/* Those a store refused last time come after all the others, however many they are. */
const failedLast = (failedAt: AnyPgColumn) => sql`${failedAt} asc nulls first`;

/*
 * No object there is has the row's key. An id is used once (object-ids.ts), but wasn't always, and
 * what a row left from then would delete are the bytes of a file.
 */
const keyOfNoObject = sql`not exists (
    select 1 from ${driveObjects} where ${driveObjects.objectKey} = ${driveObjectDeletions.objectKey})`;

/* Asked again right before a store is told to delete, as a page of rows takes a while. */
export async function isKeyOfAnObject(objectKey: string) {
    const rows = await db
        .select({ id: driveObjects.id })
        .from(driveObjects)
        .where(eq(driveObjects.objectKey, objectKey));
    return rows.length > 0;
}

/*
 * Outbox rows whose primary copy can go now, oldest first. With a replica those that wait for their
 * copy are left out, however many they are: they would fill the page and hold up all the others.
 */
export async function listPendingObjectDeletions(limit = 200, replica = false) {
    return db
        .select()
        .from(driveObjectDeletions)
        .where(
            and(
                primaryStillThere,
                replica ? sql`not ${waitsForCopy}` : undefined,
                // An open or held report names the object: it stays until the report lets go.
                heldObjectCondition(driveObjectDeletions.objectKey),
                keyOfNoObject,
            ),
        )
        .orderBy(failedLast(driveObjectDeletions.failedAt), asc(driveObjectDeletions.createdAt))
        .limit(limit);
}

/* How many wait for their copy. */
export async function countDeletionsWaiting() {
    const [row] = await db
        .select({ waiting: count() })
        .from(driveObjectDeletions)
        .where(and(primaryStillThere, waitsForCopy));
    return row?.waiting ?? 0;
}

/*
 * Rows that were closed though a copy may be at the replica and it was never asked to delete it: by a
 * worker of a version before `copy_begun`, or while no replica was configured. With one they are
 * opened again, the undo window counted from when the primary copy went.
 */
export async function reopenDeletions(undoDays: number, limit = 1000) {
    const { rows } = await db.execute<{ object_id: string }>(sql`
        update drive_object_deletions set
            done_at = null,
            primary_deleted_at = coalesce(primary_deleted_at, done_at),
            delete_replica_after = greatest(
                now(), coalesce(primary_deleted_at, done_at) + make_interval(days => least(${undoDays}, replica_days)))
        where object_id in (
            select object_id from drive_object_deletions
            where done_at is not null and delete_replica_after is null
              and (replicated or copy_begun is distinct from false)
              and ${keyOfNoObject}
            limit ${limit}
            for update skip locked)
        returning object_id
    `);
    return rows.length;
}

/*
 * The primary copy is gone. With a replica the row waits until `undoUntil`, or for its own shorter time, and then
 * the copy there goes, whether or not the row knows of one: a worker that was killed, or one of an older version,
 * may have made it and told nobody, and deleting what isn't there does no harm. Only an upload that
 * never became a file is done with: none was ever copied.
 *
 * The list of its hashes goes with the primary copy, and here alone: every way a stored file can go ends here, and
 * one that a report holds doesn't come this far (listPendingObjectDeletions).
 *
 * Without a replica (null) the row is done. Should one be configured again, reopenDeletions finds those
 * whose object it had, or may have.
 */
export async function markPrimaryDeleted(objectId: string, undoUntil: Date | null) {
    const now = new Date();
    const copied = sql`(${driveObjectDeletions.replicated} or ${driveObjectDeletions.copyBegun} is distinct from false)`;
    await db.transaction(async (tx) => {
        await tx
            .update(driveObjectDeletions)
            .set({
                primaryDeletedAt: now,
                failedAt: null,
                deleteReplicaAfter:
                    undoUntil &&
                    sql`case when ${copied} then least(${undoUntil}::timestamptz,
                        now() + make_interval(days => ${driveObjectDeletions.replicaDays})) end`,
                doneAt: undoUntil ? sql`case when ${copied} then null else now() end` : sql`now()`,
            })
            .where(eq(driveObjectDeletions.objectId, objectId));
        await tx.delete(driveObjectHashes).where(eq(driveObjectHashes.objectId, objectId));
    });
}

/*
 * How long the lists of these stored files are (drive_object_hashes), and the lists. Whoever knows a file's id may
 * not read its list for that: the caller has asked who may read the file.
 */
export async function hashListLengths(objectIds: string[]) {
    if (!objectIds.length) return new Map<string, number>();
    const rows = await db
        .select({
            objectId: driveObjectHashes.objectId,
            length: sql<number>`octet_length(${driveObjectHashes.hashes})`,
        })
        .from(driveObjectHashes)
        .where(inArray(driveObjectHashes.objectId, objectIds));
    return new Map(rows.map((row) => [row.objectId, row.length]));
}
export async function hashLists(objectIds: string[]) {
    if (!objectIds.length) return new Map<string, Buffer>();
    const rows = await db
        .select()
        .from(driveObjectHashes)
        .where(inArray(driveObjectHashes.objectId, objectIds));
    return new Map(rows.map((row) => [row.objectId, row.hashes]));
}

/* Replica copies whose undo window has passed. */
export async function listReplicaDeletionsDue(limit = 200) {
    return db
        .select()
        .from(driveObjectDeletions)
        .where(
            and(
                isNull(driveObjectDeletions.doneAt),
                sql`${driveObjectDeletions.primaryDeletedAt} is not null`,
                sql`${driveObjectDeletions.deleteReplicaAfter} <= now()`,
                keyOfNoObject,
            ),
        )
        .orderBy(
            failedLast(driveObjectDeletions.failedAt),
            asc(driveObjectDeletions.deleteReplicaAfter),
        )
        .limit(limit);
}

export async function markObjectDeletionDone(objectId: string) {
    await db
        .update(driveObjectDeletions)
        .set({ doneAt: sql`now()` })
        .where(eq(driveObjectDeletions.objectId, objectId));
}

/* A store refused to delete the object, or didn't answer. The row stays open. */
export async function noteDeletionFailed(objectId: string) {
    await db
        .update(driveObjectDeletions)
        .set({ failedAt: sql`now()` })
        .where(eq(driveObjectDeletions.objectId, objectId));
}

/*
 * What `drive.replicate` still owes the replica: live ready objects it does not hold, and outbox rows
 * for published objects that were purged before replication caught up, whose only copy must reach the
 * replica before the primary may go.
 */
const liveCopyOwed = and(
    eq(driveObjects.status, 'ready'),
    isNull(driveObjects.replicatedAt),
    // What isn't the file any more is no copy of it.
    isNull(driveObjects.damagedAt),
);
const retiredCopyOwed = and(primaryStillThere, waitsForCopy);

/*
 * The oldest of them, those that failed before after all the others, and without those in `except`.
 * `sizes` keeps to objects over a size, or up to one.
 * An outbox row from before it said the size (null) is in both, until `noteDeletionSize`.
 */
export async function listUnreplicatedObjects(
    limit = 100,
    sizes: { over?: bigint; upTo?: bigint } = {},
    except: string[] = [],
): Promise<{ objectId: string; objectKey: string; size: bigint | null }[]> {
    // One parameter, however many they are.
    const wanted = (id: AnyPgColumn) => sql`${id} <> all(${sql.param(except)}::uuid[])`;
    const fits = (size: AnyPgColumn) =>
        and(
            sizes.over === undefined ? undefined : gt(size, sizes.over),
            sizes.upTo === undefined ? undefined : lte(size, sizes.upTo),
        );
    const live = await db
        .select({
            objectId: driveObjects.id,
            objectKey: driveObjects.objectKey,
            size: driveObjects.ciphertextSize,
            failedAt: driveObjects.copyFailedAt,
            createdAt: driveObjects.createdAt,
        })
        .from(driveObjects)
        .where(and(liveCopyOwed, fits(driveObjects.ciphertextSize), wanted(driveObjects.id)))
        .orderBy(failedLast(driveObjects.copyFailedAt), asc(driveObjects.createdAt))
        .limit(limit);
    const retired = await db
        .select({
            objectId: driveObjectDeletions.objectId,
            objectKey: driveObjectDeletions.objectKey,
            size: driveObjectDeletions.ciphertextSize,
            failedAt: driveObjectDeletions.failedAt,
            createdAt: driveObjectDeletions.createdAt,
        })
        .from(driveObjectDeletions)
        .where(
            and(
                retiredCopyOwed,
                or(
                    isNull(driveObjectDeletions.ciphertextSize),
                    // Without a range, any: `or` leaves out what is undefined.
                    fits(driveObjectDeletions.ciphertextSize) ?? sql`true`,
                ),
                wanted(driveObjectDeletions.objectId),
            ),
        )
        .orderBy(failedLast(driveObjectDeletions.failedAt), asc(driveObjectDeletions.createdAt))
        .limit(limit);
    const at = (time: Date | null) => time?.getTime() ?? 0;
    return [...live, ...retired]
        .sort((a, b) => at(a.failedAt) - at(b.failedAt) || at(a.createdAt) - at(b.createdAt))
        .slice(0, limit)
        .map(({ objectId, objectKey, size }) => ({ objectId, objectKey, size }));
}

/* A copy failed: the next run comes to this object after those that never did. */
export async function noteCopyFailed(objectId: string) {
    const live = await db
        .update(driveObjects)
        .set({ copyFailedAt: sql`now()` })
        .where(eq(driveObjects.id, objectId))
        .returning({ id: driveObjects.id });
    if (!live.length) await noteDeletionFailed(objectId);
}

/* The size of an object whose outbox row doesn't say it, as the store gave it. */
export async function noteDeletionSize(objectId: string, size: bigint) {
    await db
        .update(driveObjectDeletions)
        .set({ ciphertextSize: size })
        .where(
            and(
                eq(driveObjectDeletions.objectId, objectId),
                isNull(driveObjectDeletions.ciphertextSize),
            ),
        );
}

/*
 * Before a copy's first byte: writes down that the replica may have one from now on. False when none
 * is owed any more, and then none may be made. The object row first: a purge that takes it meanwhile
 * has written the outbox row by the time this looks there.
 */
export async function beginCopy(objectId: string) {
    const live = await db
        .update(driveObjects)
        .set({ copyBegun: true })
        .where(and(eq(driveObjects.id, objectId), liveCopyOwed))
        .returning({ id: driveObjects.id });
    if (live.length) return true;
    const retired = await db
        .update(driveObjectDeletions)
        .set({ copyBegun: true })
        .where(and(eq(driveObjectDeletions.objectId, objectId), retiredCopyOwed))
        .returning({ id: driveObjectDeletions.objectId });
    return retired.length > 0;
}

/*
 * The primary holds nothing to copy of an object that was deleted, or not what it should, so its
 * deletion waits for no copy.
 * False for one that wasn't: the audit says that its file is unavailable.
 */
export async function stopWaitingForCopy(objectId: string) {
    const rows = await db
        .update(driveObjectDeletions)
        .set({ published: false })
        .where(and(eq(driveObjectDeletions.objectId, objectId), retiredCopyOwed))
        .returning({ id: driveObjectDeletions.objectId });
    return rows.length > 0;
}

/* Whether an object may be at the primary: a file has it, or its deletion hasn't got there yet. */
export async function primaryIsWanted(objectId: string) {
    const rows = await db
        .select({ id: driveObjects.id })
        .from(driveObjects)
        .where(eq(driveObjects.id, objectId))
        .union(
            db
                .select({ id: driveObjectDeletions.objectId })
                .from(driveObjectDeletions)
                .where(
                    and(
                        eq(driveObjectDeletions.objectId, objectId),
                        isNull(driveObjectDeletions.primaryDeletedAt),
                    ),
                ),
        );
    return rows.length > 0;
}

/* Which of these objects a copy is still owed for. One statement, so a purge under way can't hide one between two. */
export async function copiesOwed(objectIds: string[]) {
    if (!objectIds.length) return new Set<string>();
    const rows = await db
        .select({ id: driveObjects.id })
        .from(driveObjects)
        .where(and(inArray(driveObjects.id, objectIds), liveCopyOwed))
        .union(
            db
                .select({ id: driveObjectDeletions.objectId })
                .from(driveObjectDeletions)
                .where(and(inArray(driveObjectDeletions.objectId, objectIds), retiredCopyOwed)),
        );
    return new Set(rows.map((row) => row.id));
}

/*
 * The same by key, for what only the store names: an outbox row's id need not be the one in its key,
 * since a migration gave some of them another.
 */
export async function copiesOwedByKey(objectKeys: string[]) {
    if (!objectKeys.length) return new Set<string>();
    const rows = await db
        .select({ key: driveObjects.objectKey })
        .from(driveObjects)
        .where(and(inArray(driveObjects.objectKey, objectKeys), liveCopyOwed))
        .union(
            db
                .select({ key: driveObjectDeletions.objectKey })
                .from(driveObjectDeletions)
                .where(and(inArray(driveObjectDeletions.objectKey, objectKeys), retiredCopyOwed)),
        );
    return new Set(rows.map((row) => row.key));
}

/*
 * The replica holds the object: recorded on the object row, or on its outbox row if purge got there
 * first. False when neither waits for it: its deletion was over before the copy was, and nothing
 * would ever delete that copy. So its outbox row is opened again, with the copy due at once.
 * `compared`: each part was held to its writer's signature.
 */
export async function markObjectReplicated(
    row: { objectId: string; objectKey: string },
    { compared = false } = {},
) {
    const { objectId, objectKey } = row;
    const now = new Date();
    return db.transaction(async (tx) => {
        const live = await tx
            .update(driveObjects)
            .set({ replicatedAt: now, copyFits: compared || null, copyFailedAt: null })
            .where(eq(driveObjects.id, objectId))
            .returning({ id: driveObjects.id });
        const retired = await tx
            .update(driveObjectDeletions)
            .set({ replicated: true, failedAt: null })
            .where(
                and(
                    eq(driveObjectDeletions.objectId, objectId),
                    isNull(driveObjectDeletions.doneAt),
                ),
            )
            .returning({ id: driveObjectDeletions.objectId });
        if (live.length || retired.length) return true;
        const due = { replicated: true, deleteReplicaAfter: now, doneAt: null };
        await tx
            .insert(driveObjectDeletions)
            .values({
                objectId,
                workspaceId: objectKey.split('/')[1]!,
                objectKey,
                published: true,
                primaryDeletedAt: now,
                ...due,
            })
            .onConflictDoUpdate({ target: driveObjectDeletions.objectId, set: due });
        return false;
    });
}

/*
 * The nightly accounting check: `used_bytes` and `present_bytes` against what the rows of a drive say (counted.ts),
 * for a sample of them. A pending version's bytes are the upload's reservation, not usage, so they are left out.
 * Drift is reported, never corrected here; a bug is something to look at, not paper over. Only where versions would
 * be deleted or an upload refused by such a number is a drive counted again (recount).
 */
export async function auditUsage(sample = 50) {
    return driftOf(
        db,
        sql`select workspace_id from workspace_storage order by random() limit ${sample}`,
    );
}

/* ------------------------------------------------------------------------- */
/* Audit, the orphan sweep, and tiering                                       */
/* ------------------------------------------------------------------------- */

/* What is known of an object's two copies. As text: a Date would lose the microseconds. */
export const knownOfCopies = sql<string>`jsonb_build_array(${driveObjects.damagedAt}, ${driveObjects.replicatedAt}, ${driveObjects.copyFits})::text`;

export type AuditTarget = 'primary' | 'replica';

/*
 * Objects for the audit, least recently confirmed first so every object comes
 * around in turn. The replica audit only considers objects the copy job says
 * it holds.
 */
export async function listObjectsForAudit(target: AuditTarget, limit = 200) {
    return db
        .select({
            objectId: driveObjects.id,
            objectKey: driveObjects.objectKey,
            ciphertextSize: driveObjects.ciphertextSize,
            status: driveObjects.status,
            replicatedAt: driveObjects.replicatedAt,
            contentSuite: driveObjects.contentSuite,
            damagedAt: driveObjects.damagedAt,
            copyFits: driveObjects.copyFits,
            known: knownOfCopies,
        })
        .from(driveObjects)
        .where(
            and(
                inArray(driveObjects.status, ['ready', 'missing']),
                target === 'replica' ? sql`${driveObjects.replicatedAt} is not null` : sql`true`,
            ),
        )
        .orderBy(sql`${driveObjects.auditedAt} asc nulls first`, asc(driveObjects.createdAt))
        .limit(limit);
}

export type AuditOutcome =
    | 'present'
    | 'missing'
    | 'recovered'
    | 'replica-present'
    | 'replica-missing';

/*
 * What the audit found. A primary miss marks the object `missing` so the client
 * says the file is unavailable instead of failing to decrypt; an object found
 * again, or recovered from the replica, goes back to `ready`. A replica miss
 * clears `replicated_at`, which re-enqueues the copy; a copy that is there says
 * nothing of the primary's. `copyFits`: what a copy that compared every part on
 * its way back found the replica's to be. One that isn't what was signed is none,
 * and isn't tried again. `known`: a miss or a recovery is written only while this
 * still stands, as a repair may have put the file right since it was listed.
 * False where it doesn't.
 */
export async function recordObjectAudit(
    objectId: string,
    outcome: AuditOutcome,
    { copyFits, known }: { copyFits?: boolean; known?: string } = {},
) {
    const now = new Date();
    if (outcome === 'replica-missing' || outcome === 'replica-present') {
        const gone = outcome === 'replica-missing' && { replicatedAt: null, copyFits: null };
        await db
            .update(driveObjects)
            .set({ ...gone, auditedAt: now })
            .where(eq(driveObjects.id, objectId));
        return true;
    }
    const rows = await db
        .update(driveObjects)
        .set({
            status: outcome === 'missing' ? 'missing' : 'ready',
            auditedAt: now,
            copyFits,
            ...(copyFits === false ? { replicatedAt: null } : {}),
            // Written anew, and so not in the cold class any more.
            ...(outcome === 'recovered' ? { storageClass: 'standard' as const } : {}),
        })
        .where(
            and(
                eq(driveObjects.id, objectId),
                inArray(driveObjects.status, ['ready', 'missing']),
                known === undefined ? undefined : eq(knownOfCopies, known),
            ),
        )
        .returning({ id: driveObjects.id });
    return rows.length > 0;
}

/* The database's time, whole, to compare with times it wrote itself: a worker's clock may be another. */
export async function databaseNow() {
    const { rows } = await db.execute<{ now: string }>(sql`select now()::text as now`);
    return rows[0]!.now;
}

/*
 * The keys among `keys` that a row still names: an object, or a deletion still in the outbox. With
 * `closedSince` (databaseNow) also a deletion that was over only after it, for a listing begun then:
 * the object may be in it, though its bytes are gone.
 */
export async function knownObjectKeys(keys: string[], closedSince?: string) {
    if (!keys.length) return new Set<string>();
    const objects = await db
        .select({ key: driveObjects.objectKey })
        .from(driveObjects)
        .where(inArray(driveObjects.objectKey, keys));
    const deletions = await db
        .select({ key: driveObjectDeletions.objectKey })
        .from(driveObjectDeletions)
        .where(
            and(
                inArray(driveObjectDeletions.objectKey, keys),
                or(
                    isNull(driveObjectDeletions.doneAt),
                    closedSince === undefined
                        ? undefined
                        : sql`${driveObjectDeletions.doneAt} >= ${closedSince}::timestamptz`,
                ),
            ),
        );
    return new Set([...objects, ...deletions].map((row) => row.key));
}

export async function getSweepCursor(name: string) {
    const [row] = await db
        .select({ cursor: driveSweeps.cursor })
        .from(driveSweeps)
        .where(eq(driveSweeps.name, name));
    return row?.cursor ?? null;
}

export async function setSweepCursor(name: string, cursor: string | null) {
    await db
        .insert(driveSweeps)
        .values({ name, cursor, updatedAt: new Date() })
        .onConflictDoUpdate({ target: driveSweeps.name, set: { cursor, updatedAt: new Date() } });
}

/*
 * Tiering candidates: ready objects in the standard class that nobody has read
 * for `idleDays` (or ever, counting from when they became ready), oldest read
 * first. Cold objects read since they went cold come back the other way.
 * Not a damaged one: a store changes the class by writing the object again.
 */
export async function listTierCandidates(idleDays: number, limit = 200) {
    return db
        .select({ objectId: driveObjects.id, objectKey: driveObjects.objectKey })
        .from(driveObjects)
        .where(
            and(
                eq(driveObjects.status, 'ready'),
                eq(driveObjects.storageClass, 'standard'),
                isNull(driveObjects.damagedAt),
                sql`coalesce(${driveObjects.lastReadAt}, ${driveObjects.readyAt}, ${driveObjects.createdAt}) < now() - make_interval(days => ${idleDays})`,
            ),
        )
        .orderBy(sql`coalesce(${driveObjects.lastReadAt}, ${driveObjects.readyAt}) asc`)
        .limit(limit);
}

export async function listWarmCandidates(idleDays: number, limit = 200) {
    return db
        .select({ objectId: driveObjects.id, objectKey: driveObjects.objectKey })
        .from(driveObjects)
        .where(
            and(
                eq(driveObjects.status, 'ready'),
                eq(driveObjects.storageClass, 'cold'),
                isNull(driveObjects.damagedAt),
                sql`${driveObjects.lastReadAt} >= now() - make_interval(days => ${idleDays})`,
            ),
        )
        .orderBy(desc(driveObjects.lastReadAt))
        .limit(limit);
}

export async function setObjectStorageClass(objectId: string, storageClass: 'standard' | 'cold') {
    await db.update(driveObjects).set({ storageClass }).where(eq(driveObjects.id, objectId));
}

/* ------------------------------------------------------------------------- */
/* Shares and authorization                                                   */
/* ------------------------------------------------------------------------- */

export type Role = 'owner' | 'editor' | 'viewer';
export type Access = {
    role: Role;
    /* The share that grants the access, and the node it was granted on; null for a member. */
    shareId: string | null;
    shareRootId: string | null;
};

const RANK: Record<Role, number> = { viewer: 1, editor: 2, owner: 3 };
export function atLeast(role: Role, needed: Role) {
    return RANK[role] >= RANK[needed];
}

/*
 * Authorization is the walk: a member of the workspace (membership.ts) owns everything in it;
 * anyone else needs a live share on the node or an ancestor, and the nearest
 * one sets the role. No access and no node are the same answer. What an operator removed, with
 * all it holds, no share opens.
 */
async function accessFor(tx: Tx, userId: string, chain: Walk): Promise<Access | null> {
    if (await holdsWorkspace(tx, userId, chain.node.workspace_id))
        return { role: 'owner', shareId: null, shareRootId: null };
    if (chain.removed) return null;
    // Nearest first: the node, its parent, and so on up to the root.
    const ids = [chain.node.id, ...chain.ancestors.map((a) => a.id).reverse()];
    const shares = await tx
        .select({ id: driveShares.id, nodeId: driveShares.nodeId, role: driveShares.role })
        .from(driveShares)
        .where(
            and(
                inArray(driveShares.nodeId, ids),
                eq(driveShares.granteeUserId, userId),
                isNull(driveShares.revokedAt),
                servedShare,
            ),
        );
    if (!shares.length) return null;
    const nearest = shares.reduce((best, share) =>
        ids.indexOf(share.nodeId) < ids.indexOf(best.nodeId) ? share : best,
    );
    return { role: nearest.role, shareId: nearest.id, shareRootId: nearest.nodeId };
}

/* Whether a workspace is a family's folder, for the words a refusal carries. */
async function isFamilys(tx: Tx, workspaceId: string) {
    const [row] = await tx
        .select({ groupId: workspaces.groupId })
        .from(workspaces)
        .where(eq(workspaces.id, workspaceId));
    return row?.groupId != null;
}

/* Whether they own the drive, or manage the family it is a folder of (kept.ts isHolder). */
export async function holdsDrive(workspaceId: string, userId: string) {
    return isHolder(db, workspaceId, userId);
}

export async function authorize(userId: string, workspaceId: string, nodeId: string) {
    return db.transaction(async (tx) => {
        const chain = await walk(tx, nodeId);
        if (!chain || chain.node.workspace_id !== workspaceId || chain.purged) return null;
        const access = await accessFor(tx, userId, chain);
        return access ? { ...access, kind: chain.node.kind, trashed: chain.trashed } : null;
    });
}

/* The subset of `versionIds` the caller may read, for batch URL requests. */
export async function authorizeVersions(userId: string, workspaceId: string, versionIds: string[]) {
    if (!versionIds.length) return new Set<string>();
    return db.transaction(async (tx) => {
        const rows = await tx
            .select({ id: fileVersions.id, nodeId: fileVersions.nodeId })
            .from(fileVersions)
            .where(
                and(
                    inArray(fileVersions.id, versionIds),
                    eq(fileVersions.workspaceId, workspaceId),
                ),
            );
        const access = await accessByNode(tx, userId, rows);
        return new Set(rows.flatMap((row) => (access.get(row.nodeId) ? [row.id] : [])));
    });
}
/* What the caller may do with the item each of these rows is of, by the item's id. */
export async function accessByNode(tx: Tx, userId: string, rows: readonly { nodeId: string }[]) {
    const byNode = new Map<string, Access | null>();
    for (const { nodeId } of rows) {
        if (byNode.has(nodeId)) continue;
        const chain = await walk(tx, nodeId);
        byNode.set(nodeId, chain && !chain.purged ? await accessFor(tx, userId, chain) : null);
    }
    return byNode;
}

/* Whether the caller may draw key epochs in a workspace they are not a member of: any live editor share. */
export const hasEditorShare = (userId: string, workspaceId: string) =>
    hasShare(userId, workspaceId, 'editor');
/* Whether anything in the drive is the account's to read: its own or its family's, or shared with it. */
export const canReadIn = async (userId: string, workspaceId: string) =>
    (await isMember(userId, workspaceId)) || (await hasShare(userId, workspaceId));
async function hasShare(userId: string, workspaceId: string, role?: Exclude<Role, 'owner'>) {
    const [row] = await db
        .select({ id: driveShares.id })
        .from(driveShares)
        .where(
            and(
                eq(driveShares.granteeUserId, userId),
                eq(driveShares.workspaceId, workspaceId),
                role && eq(driveShares.role, role),
                isNull(driveShares.revokedAt),
                servedShare,
            ),
        )
        .limit(1);
    return row !== undefined;
}

export async function authorizeVersion(userId: string, workspaceId: string, versionId: string) {
    const [row] = await db
        .select({ nodeId: fileVersions.nodeId })
        .from(fileVersions)
        .where(and(eq(fileVersions.id, versionId), eq(fileVersions.workspaceId, workspaceId)));
    return row ? authorize(userId, workspaceId, row.nodeId) : null;
}

export async function authorizeUpload(userId: string, workspaceId: string, uploadId: string) {
    const [row] = await db
        .select({ nodeId: driveUploads.nodeId })
        .from(driveUploads)
        .where(and(eq(driveUploads.id, uploadId), eq(driveUploads.workspaceId, workspaceId)));
    return row ? authorize(userId, workspaceId, row.nodeId) : null;
}

/*
 * A share envelope of suite 4 (docs/identity-pq-design.md), between two people on version 2 keys,
 * and of suite 5, between two of whom one or both are on version 3 (docs/identity-v3-design.md 3).
 * Nothing else is written or served: a row of suite 1, 2 or 3 left from before grants nothing and
 * is shown to nobody but its granter, whose next upgrade pass re-seals it, or who revokes it.
 */
export const SHARE_ENVELOPE_BYTES = SIZES.share[4];
export const SHARE_ENVELOPE_LENGTHS: readonly number[] = [
    SIZES.share[4],
    ...Object.values(SIZES.shareV5),
];

/*
 * The length a share between these two has to have, by the identity version each is on: the ML-DSA
 * key the granter signs with, and the ML-KEM key the grantee is sealed to. A share made just before
 * one of them upgraded has another, and is made again.
 */
function shareEnvelopeBytes(granterVersion: number, granteeVersion: number) {
    if (granterVersion < 3) return granteeVersion < 3 ? SIZES.share[4] : SIZES.shareV5['65-1024'];
    return SIZES.shareV5[granteeVersion < 3 ? '87-768' : '87-1024'];
}
/* The identity version each of these people is on; whoever has no identity is left out. */
async function identityVersions(tx: Tx, userIds: string[]) {
    const rows = await tx
        .select({ userId: accountIdentities.userId, version: accountIdentities.version })
        .from(accountIdentities)
        .where(inArray(accountIdentities.userId, userIds));
    return new Map(rows.map((row) => [row.userId, row.version]));
}
/*
 * Whether each envelope is of the form its granter's and grantee's present keys ask for, or for the
 * grantee those of `granteeVersion`, where the share is of keys they had before.
 */
export async function shareFormsHold(
    tx: Tx,
    granterUserId: string,
    shares: { granteeUserId: string; shareEnvelope: Buffer; granteeVersion?: number }[],
) {
    if (!shares.length) return true;
    const versions = await identityVersions(tx, [
        granterUserId,
        ...new Set(shares.map((share) => share.granteeUserId)),
    ]);
    const granter = versions.get(granterUserId);
    return shares.every((share) => {
        const grantee = share.granteeVersion ?? versions.get(share.granteeUserId);
        return (
            granter !== undefined &&
            grantee !== undefined &&
            share.shareEnvelope.length === shareEnvelopeBytes(granter, grantee)
        );
    });
}

/*
 * The most shares, and links, not yet ended that one item may have: what a key change
 * carries for one node in one request (the rotation batch's schema takes as
 * many), so an item never holds more than its own key change can seal again.
 * Counted when one is made, under the workspace's lock, which every share,
 * link and rotation batch takes. A family's top folders count together, as one
 * request seals all of theirs again (MAX_TOP_SHARES, MAX_TOP_LINKS in
 * @hushos/drive/protocol are the same numbers); counted under two folders' own
 * locks at once they may pass it by one each, which that request has room for.
 */
export const MAX_SHARES_PER_NODE = 1000;
export const MAX_LINKS_PER_NODE = 1000;
export const ofServedLength = (envelope: AnyPgColumn) =>
    sql`octet_length(${envelope}) ${oneOf(...SHARE_ENVELOPE_LENGTHS)}`;
const servedShare = ofServedLength(driveShares.shareEnvelope);

/*
 * A share's suite, told apart by length: 2 is hybrid, 3 signed, 4 has the hybrid signature, and 5
 * is the three lengths with a version 3 identity on either side.
 */
const shareSuite = sql<number>`case octet_length(${driveShares.shareEnvelope}) when ${bytes(SIZES.share[1])} then 1 when ${bytes(SIZES.share[2])} then 2 when ${bytes(SIZES.share[3])} then 3 when ${bytes(SIZES.share[4])} then 4 else 5 end`;

/*
 * Someone's public identity as a share shows it (docs/identity-pq-design.md):
 * all four public keys and a version 2 identity's keys statement; a version 1
 * identity has no ML-DSA key and no statement, and clients trust it with nothing.
 */
export const publicIdentityColumns = {
    keyVersion: accountIdentities.keyVersion,
    identityVersion: accountIdentities.version,
    encryptionPublicKey: accountIdentities.encryptionPublicKey,
    signingPublicKey: accountIdentities.signingPublicKey,
    mlDsaPublicKey: accountIdentities.mlDsaPublicKey,
    kemPublicKey: accountIdentities.kemPublicKey,
    keysSignature: accountIdentities.keysSignature,
};

export type CreateShare = {
    workspaceId: string;
    nodeId: string;
    granterUserId: string;
    granteeUserId: string;
    role: 'viewer' | 'editor';
    keyEpoch: number;
    shareEnvelope: Buffer;
    /* The item as the person making the grant saw it (asSeen). */
    changeSeq?: number;
    /* Only while this is the node's current version (a cleaned photo's share); null for any. */
    expectedVersionId?: string | null;
    /* In a family folder, the record its maker signed (docs/family-sharing-design.md 2). */
    record?: ShareRecordInput | null;
};

/*
 * A share or link made or changed in a group area: allowed only to someone the
 * family's sharing policy allows on its latest member list
 * (docs/family-sharing-design.md 1), and only with a record that checks
 * (family-shares.ts). That read holds the group's row against a roster write
 * until the share commits, so a roster that narrows the policy either comes
 * first (and the share is refused) or ends the share in its own transaction.
 */
async function inGroupArea(tx: Tx, workspaceId: string) {
    const [row] = await tx
        .select({ ownerKind: workspaces.ownerKind })
        .from(workspaces)
        .where(eq(workspaces.id, workspaceId));
    return row?.ownerKind === 'group';
}
const familySharingRefused = { status: 'family-sharing' as const };

/*
 * A share or link sealed on a node moves the node's own change sequence to the
 * one its write drew: a rotation that read the node before it names the old
 * one and is refused (`stale` on the walk, `root-moved` on a group's roster
 * rotation), instead of revoking the new grant as one it did not re-seal
 * (rotateNodeIn). Devices re-read the node, as for any change to it.
 */
export async function sealedOnNode(tx: Tx, nodeId: string, changeSeq: number) {
    await tx.update(driveNodes).set({ changeSeq }).where(eq(driveNodes.id, nodeId));
}

/*
 * Whether a share or link is of the item its maker saw. A new name, or new contents, under the same
 * key passes the check of the key epoch: the change number the request names says it is the row they
 * looked at. Asked under the workspace's lock, which every change takes. Every grant moves the
 * number itself (sealedOnNode) and answers with the new one, for the next from the same sheet. A
 * client whose copy is behind reads the item again, and sends again only while what it showed
 * still stands. The phone apps up to 1.15.0 name none; required
 * once the released apps all do.
 */
export function asSeen(chain: Walk, changeSeq: number | undefined) {
    return changeSeq === undefined || Number(chain.node.change_seq) === changeSeq;
}

/*
 * A grant made for one version of a file (a photo shared without its location and camera details,
 * docs/editing-design.md "As built: cleaned share copies") goes ahead only while that version is
 * the file's current one and its only readable one: a grantee can open every ready version in the
 * history, so a save landing after the clean and then undone by restoring the cleaned version
 * would still hand over the photo with its location in it. Asked under the workspace's lock
 * (nextChangeSeq), which every published version and every restore takes too, so nothing can land
 * between this check and the grant.
 */
export async function versionMoved(tx: Tx, nodeId: string, expected: string | null | undefined) {
    if (!expected) return null;
    const [row] = await tx
        .select({ currentVersionId: driveNodes.currentVersionId })
        .from(driveNodes)
        .where(eq(driveNodes.id, nodeId));
    const current = row?.currentVersionId ?? null;
    if (current !== expected)
        return { status: 'version-moved' as const, currentVersionId: current };
    const [other] = await tx
        .select({ id: fileVersions.id })
        .from(fileVersions)
        .where(
            and(
                eq(fileVersions.nodeId, nodeId),
                eq(fileVersions.status, 'ready'),
                ne(fileVersions.id, expected),
            ),
        )
        .limit(1);
    if (!other) return null;
    return { status: 'version-moved' as const, currentVersionId: current };
}

/*
 * Shares a node with an account. The envelope must be sealed under the node's
 * current key epoch; a live share to the same person is replaced (a new role
 * or a fresh seal), never duplicated. Refused for a node in the trash.
 */
export async function createShare(input: CreateShare) {
    if (!SHARE_ENVELOPE_LENGTHS.includes(input.shareEnvelope.length))
        return { status: 'unsupported' as const };
    return transactionKeeping(['ok'], async (tx) => {
        const family = await familySharing(tx, input.workspaceId, input.granterUserId);
        if (family.kind === 'refused') return familySharingRefused;
        if (family.kind === 'personal' && input.record) return { status: 'invalid' as const };
        const changeSeq = await nextChangeSeq(tx, input.workspaceId, input.granterUserId);
        const chain = await walk(tx, input.nodeId);
        if (!changeable(chain, input.workspaceId)) return { status: 'not-found' as const };
        if (chain.trashed) return { status: 'trashed' as const };
        if (await inFrozen(tx, input.nodeId)) return { status: 'frozen' as const };
        if (chain.node.key_epoch !== input.keyEpoch || !asSeen(chain, input.changeSeq))
            return { status: 'stale' as const };
        if (input.granteeUserId === input.granterUserId) return { status: 'self' as const };
        // Someone in the family opens its folder by being in it: a share would only outlive their
        // membership, and a key change walked by them could not seal it to themselves.
        if (family.kind === 'family' && (await inFamily(tx, family.groupId, input.granteeUserId)))
            return { status: 'member' as const };
        if (!(await shareFormsHold(tx, input.granterUserId, [input])))
            return { status: 'stale' as const };
        if (
            family.kind === 'family' &&
            (!input.record ||
                !(await checkShareRecord(tx, {
                    groupId: family.groupId,
                    workspaceId: input.workspaceId,
                    nodeId: input.nodeId,
                    grantee: input.granteeUserId,
                    role: input.role,
                    granterUserId: input.granterUserId,
                    record: input.record,
                })))
        )
            return { status: 'invalid' as const };
        const moved = await versionMoved(tx, input.nodeId, input.expectedVersionId);
        if (moved) return moved;
        const [existing] = await tx
            .select({
                id: driveShares.id,
                maker: makerOf(driveShares),
            })
            .from(driveShares)
            .where(
                and(
                    eq(driveShares.nodeId, input.nodeId),
                    eq(driveShares.granteeUserId, input.granteeUserId),
                    isNull(driveShares.revokedAt),
                ),
            )
            .for('update');
        /*
         * In a family folder a live share is its maker's: only they change it by sharing again.
         * Replacing it would make the caller its maker (the record is theirs, and recipients check
         * it under its granter), and take End from the person who shared it; a manager who wants
         * it changed ends it first, as they may.
         */
        if (family.kind === 'family' && existing && existing.maker !== input.granterUserId)
            return { status: 'shared-by-other' as const };
        // A new person past the cap is refused; a new role or seal for someone already there is not.
        if (!existing) {
            const live = await tx.$count(
                driveShares,
                and(
                    family.kind === 'family' && chain.node.parent_id === null
                        ? inArray(driveShares.nodeId, topFolders(tx, family.groupId))
                        : eq(driveShares.nodeId, input.nodeId),
                    isNull(driveShares.revokedAt),
                ),
            );
            if (live >= MAX_SHARES_PER_NODE) return { status: 'too-many-shares' as const };
        }
        await sealedOnNode(tx, input.nodeId, changeSeq);
        const values = {
            workspaceId: input.workspaceId,
            nodeId: input.nodeId,
            granterUserId: input.granterUserId,
            granteeUserId: input.granteeUserId,
            role: input.role,
            formerSealerId: null,
            keyEpoch: input.keyEpoch,
            shareEnvelope: input.shareEnvelope,
            updatedAt: new Date(),
            ...(family.kind === 'family' && input.record
                ? {
                      sharedBy: input.granterUserId,
                      record: input.record.statement,
                      recordSignature: input.record.signature,
                      recordMlDsaKey: input.record.mlDsaKey,
                      // A fresh seal by its maker: no envelope from before it stands.
                      prevShareEnvelope: null,
                      prevKeyEpoch: null,
                  }
                : {}),
        };
        const [row] = existing
            ? await tx
                  .update(driveShares)
                  .set(values)
                  .where(eq(driveShares.id, existing.id))
                  .returning()
            : await tx.insert(driveShares).values(values).returning();
        return { status: 'ok' as const, share: row!, replaced: Boolean(existing), changeSeq };
    });
}

/*
 * Whether a link opens anything now, for a query that joins its item: not turned off, not past its
 * end date, and sealed under the item's present key. One under an older key was left behind by a
 * key change on a device that doesn't know its kind (rotations.ts, knownLinkRoles). It opens for
 * nobody until it is sealed again, or the key change would not have shut its visitors out.
 */
export function linkOpens() {
    return and(
        isNull(driveLinks.revokedAt),
        or(isNull(driveLinks.expiresAt), gt(driveLinks.expiresAt, new Date())),
        eq(driveLinks.keyEpoch, driveNodes.keyEpoch),
    );
}

/*
 * Every live share and link in a workspace, by item: who it is shared with, and each link's end
 * date. What a family folder's Who can open column is drawn from, for any member, who sees the
 * same of each item in its Info (docs/family-sharing-design.md, "Members see outside shares").
 */
export async function listWorkspaceGrants(workspaceId: string) {
    const shares = await db
        .select({
            nodeId: driveShares.nodeId,
            grantee: { id: users.id, name: users.name },
        })
        .from(driveShares)
        .innerJoin(users, eq(users.id, driveShares.granteeUserId))
        .where(and(eq(driveShares.workspaceId, workspaceId), isNull(driveShares.revokedAt)))
        .orderBy(asc(driveShares.createdAt));
    const links = await db
        .select({ nodeId: driveLinks.nodeId, expiresAt: driveLinks.expiresAt })
        .from(driveLinks)
        .innerJoin(driveNodes, eq(driveNodes.id, driveLinks.nodeId))
        .where(and(eq(driveLinks.workspaceId, workspaceId), linkOpens()));
    return { shares, links };
}

/* The live shares on one node, with who holds them. Owner's view. */
export async function listNodeShares(workspaceId: string, nodeId: string) {
    return db
        .select({
            id: driveShares.id,
            role: driveShares.role,
            keyEpoch: driveShares.keyEpoch,
            createdAt: driveShares.createdAt,
            suite: shareSuite,
            grantee: { id: users.id, name: users.name, email: users.email },
            sharedById: makerOf(driveShares),
            record: driveShares.record,
            recordSignature: driveShares.recordSignature,
            recordMlDsaKey: driveShares.recordMlDsaKey,
        })
        .from(driveShares)
        .innerJoin(users, eq(users.id, driveShares.granteeUserId))
        .where(
            and(
                eq(driveShares.workspaceId, workspaceId),
                eq(driveShares.nodeId, nodeId),
                isNull(driveShares.revokedAt),
            ),
        )
        .orderBy(asc(driveShares.createdAt));
}

export const formerSealerColumns = {
    id: driveFormerSealers.userId,
    keyVersion: driveFormerSealers.keyVersion,
    identityVersion: driveFormerSealers.version,
    encryptionPublicKey: driveFormerSealers.encryptionPublicKey,
    signingPublicKey: driveFormerSealers.signingPublicKey,
    mlDsaPublicKey: driveFormerSealers.mlDsaPublicKey,
    kemPublicKey: driveFormerSealers.kemPublicKey,
    keysSignature: driveFormerSealers.keysSignature,
};
/*
 * Whom a received share is shown as sealed by. Every app reads a name and an address there, so of
 * somebody who deleted their account it gets the name the apps give anyone they can't name, and none.
 */
type Sealer = Record<'encryptionPublicKey' | 'signingPublicKey', Buffer> &
    Record<'mlDsaPublicKey' | 'kemPublicKey' | 'keysSignature', Buffer | null> & {
        id: string;
        name: string;
        email: string;
        keyVersion: number;
        identityVersion: number;
    };
function sealerOf(
    granter: { [K in keyof Sealer]: Sealer[K] | null },
    former: Omit<Sealer, 'name' | 'email'> | null,
): Sealer | null {
    // Together from their account and its identity, or not at all: neither is there without the other.
    if (granter.id && granter.keyVersion) return granter as Sealer;
    return former && { ...former, name: 'Someone', email: '' };
}

/*
 * "Shared with me": every live share to the caller whose node still exists
 * and is not in the trash, with the node itself and the granter's identity
 * key, which the client checks against its pin before opening the envelope.
 */
export async function listSharesForGrantee(userId: string) {
    return db.transaction(async (tx) => {
        const rows = await tx
            .select({
                id: driveShares.id,
                workspaceId: driveShares.workspaceId,
                nodeId: driveShares.nodeId,
                role: driveShares.role,
                keyEpoch: driveShares.keyEpoch,
                shareEnvelope: driveShares.shareEnvelope,
                // The envelope a rotation in flight replaced, served only when it is of a suite
                // that opens too: a rotation that re-seals a row left from before keeps its suite
                // 1, 2 or 3 envelope here, which opens on no client now.
                prevShareEnvelope:
                    sql<Buffer | null>`case when ${ofServedLength(driveShares.prevShareEnvelope)} then ${driveShares.prevShareEnvelope} end`.mapWith(
                        driveShares.prevShareEnvelope,
                    ),
                prevKeyEpoch: sql<
                    number | null
                >`case when ${ofServedLength(driveShares.prevShareEnvelope)} then ${driveShares.prevKeyEpoch} end`.mapWith(
                    driveShares.prevKeyEpoch,
                ),
                createdAt: driveShares.createdAt,
                changeSeq: workspaces.changeSeq,
                // A share is signed by the granter: the grantee checks both halves
                // against the pin, and after a succession asks for the chain from the pinned version.
                granter: {
                    id: users.id,
                    name: users.name,
                    email: users.email,
                    ...publicIdentityColumns,
                },
                // Or whose keys it still opens under, once they deleted their account.
                former: formerSealerColumns,
                // A family share (docs/family-sharing-design.md 5): who made it and their record,
                // and the family's name, which is all the recipient learns of the family.
                sharedBy: driveShares.sharedBy,
                record: driveShares.record,
                recordSignature: driveShares.recordSignature,
                recordMlDsaKey: driveShares.recordMlDsaKey,
                familyName: groups.name,
            })
            .from(driveShares)
            .leftJoin(users, eq(users.id, driveShares.granterUserId))
            .leftJoin(accountIdentities, eq(accountIdentities.userId, driveShares.granterUserId))
            .leftJoin(
                driveFormerSealers,
                and(
                    isNull(driveShares.granterUserId),
                    eq(driveFormerSealers.userId, driveShares.formerSealerId),
                ),
            )
            .innerJoin(workspaces, eq(workspaces.id, driveShares.workspaceId))
            .leftJoin(groups, eq(groups.id, workspaces.groupId))
            .where(
                and(
                    eq(driveShares.granteeUserId, userId),
                    isNull(driveShares.revokedAt),
                    servedShare,
                ),
            )
            .orderBy(desc(driveShares.createdAt));
        // The makers of family shares, with the identity the recipient checks their records under.
        const makerIds = [
            ...new Set(rows.flatMap((row) => (row.record && row.sharedBy ? [row.sharedBy] : []))),
        ];
        const makers = makerIds.length
            ? await tx
                  .select({
                      id: users.id,
                      name: users.name,
                      email: users.email,
                      ...publicIdentityColumns,
                  })
                  .from(users)
                  .innerJoin(accountIdentities, eq(accountIdentities.userId, users.id))
                  .where(inArray(users.id, makerIds))
            : [];
        const out: (Omit<(typeof rows)[number], 'nodeId' | 'changeSeq' | 'granter' | 'former'> & {
            granter: NonNullable<ReturnType<typeof sealerOf>>;
            /* Where the share's feed starts: the owner's sequence now, sealed. */
            feedCursor: string;
            node: NodeRow & { currentVersion: VersionRow | null };
            maker: (typeof makers)[number] | null;
        })[] = [];
        for (const row of rows) {
            const chain = await walk(tx, row.nodeId);
            if (!chain || chain.purged || chain.trashed) continue;
            const [node] = await selectNodes(tx, [row.nodeId]);
            if (!node) continue;
            const { nodeId: _nodeId, changeSeq, former, ...rest } = row;
            const granter = sealerOf(row.granter, former);
            // Nobody's keys are there to open it with: the next key change seals it under somebody's.
            if (!granter) continue;
            const maker = row.record ? (makers.find((at) => at.id === row.sharedBy) ?? null) : null;
            out.push({
                ...rest,
                granter,
                feedCursor: sealShareCursor(row.id, changeSeq),
                node,
                maker,
            });
        }
        return out;
    });
}

/*
 * The nodes among `ids` anyone can still reach: not purged, and not in the trash
 * by themselves or by an ancestor. A share or link on anything else is hidden
 * from its owner's list exactly as it is from the other side, until a restore.
 */
export async function reachableNodes(tx: Tx, ids: string[]) {
    const out = new Map<string, NodeRow & { currentVersion: VersionRow | null }>();
    for (const node of await selectNodes(tx, ids)) {
        const chain = await walk(tx, node.id);
        if (chain && !chain.purged && !chain.trashed) out.set(node.id, node);
    }
    return out;
}

/* Everything the caller has shared with accounts, with the nodes, for managing in one place. */
export async function listSharesByGranter(userId: string) {
    return db.transaction(async (tx) => {
        const rows = await tx
            .select({
                id: driveShares.id,
                workspaceId: driveShares.workspaceId,
                nodeId: driveShares.nodeId,
                role: driveShares.role,
                keyEpoch: driveShares.keyEpoch,
                createdAt: driveShares.createdAt,
                suite: shareSuite,
                grantee: { id: users.id, name: users.name, email: users.email },
                // The grantee's served identity, for the owner to check against the pin
                // before re-sealing an older share.
                granteeIdentity: publicIdentityColumns,
                sharedById: makerOf(driveShares),
                record: driveShares.record,
                recordSignature: driveShares.recordSignature,
                recordMlDsaKey: driveShares.recordMlDsaKey,
            })
            .from(driveShares)
            .innerJoin(users, eq(users.id, driveShares.granteeUserId))
            .innerJoin(accountIdentities, eq(accountIdentities.userId, driveShares.granteeUserId))
            .where(
                and(
                    // Who made it: a family share a key change sealed again stays its maker's.
                    eq(makerOf(driveShares), userId),
                    isNull(driveShares.revokedAt),
                    // A family's share outlives a maker who left (decision 3), but it is the
                    // family's then: who it is shared with is no longer theirs to see.
                    grantedByMember(userId, driveShares.workspaceId),
                ),
            )
            .orderBy(desc(driveShares.createdAt));
        const nodes = await reachableNodes(tx, [...new Set(rows.map((row) => row.nodeId))]);
        return rows.flatMap((row) => {
            const node = nodes.get(row.nodeId);
            return node ? [{ ...row, node }] : [];
        });
    });
}

/*
 * Replaces a live share's envelope under the node's current key epoch: how a
 * share is sealed to a grantee's new keys, or a row of suite 1, 2 or 3 left
 * from before is brought back into service. Only the granter,
 * only the current epoch (a rotation in flight re-seals on its own), and
 * never a share that is revoked or on a purged node.
 */
export async function resealShare(input: {
    workspaceId: string;
    shareId: string;
    granterUserId: string;
    keyEpoch: number;
    shareEnvelope: Buffer;
}) {
    if (!SHARE_ENVELOPE_LENGTHS.includes(input.shareEnvelope.length))
        return { status: 'unsupported' as const };
    return transactionKeeping(['ok'], async (tx) => {
        // A family share is sealed again only by a key change, which checks its record.
        if (await inGroupArea(tx, input.workspaceId)) return familySharingRefused;
        const changeSeq = await nextChangeSeq(tx, input.workspaceId, input.granterUserId);
        const [share] = await tx
            .select({
                id: driveShares.id,
                nodeId: driveShares.nodeId,
                granterUserId: driveShares.granterUserId,
                granteeUserId: driveShares.granteeUserId,
            })
            .from(driveShares)
            .where(
                and(
                    eq(driveShares.id, input.shareId),
                    eq(driveShares.workspaceId, input.workspaceId),
                    isNull(driveShares.revokedAt),
                ),
            )
            .for('update');
        if (!share || share.granterUserId !== input.granterUserId)
            return { status: 'not-found' as const };
        const chain = await walk(tx, share.nodeId);
        if (!chain || chain.purged) return { status: 'not-found' as const };
        if (await inFrozen(tx, share.nodeId)) return { status: 'frozen' as const };
        if (chain.node.key_epoch !== input.keyEpoch) return { status: 'stale' as const };
        const sealed = { ...share, shareEnvelope: input.shareEnvelope };
        if (!(await shareFormsHold(tx, input.granterUserId, [sealed])))
            return { status: 'stale' as const };
        await sealedOnNode(tx, share.nodeId, changeSeq);
        await tx
            .update(driveShares)
            .set({
                shareEnvelope: input.shareEnvelope,
                keyEpoch: input.keyEpoch,
                updatedAt: new Date(),
            })
            .where(eq(driveShares.id, share.id));
        return { status: 'ok' as const, changeSeq };
    });
}

/*
 * Stopping a share or link does not take back the node key its recipient
 * already has: only a rotation does. In a group area every revocation marks
 * the area due for rotation, whoever made it, and its holders see it in
 * `due.rotations` (docs/groups-server.md 3): a member without `members` may
 * not rotate at all, and a holder whose device stops before it rotates would
 * otherwise leave no trace of the rotation owed. Only a roster rotation of the
 * area clears the mark. The area's row is locked before the share's, as a
 * departure locks them, so the two cannot wait on each other.
 */
export async function lockForRevocation(tx: Tx, workspaceId: string) {
    const [row] = await tx
        .select({ ownerKind: workspaces.ownerKind })
        .from(workspaces)
        .where(eq(workspaces.id, workspaceId))
        .for('no key update');
    return row ?? null;
}
async function rotationDueAfterRevocation(
    tx: Tx,
    workspace: { ownerKind: string },
    workspaceId: string,
) {
    if (workspace.ownerKind !== 'group') return;
    await tx
        .update(workspaces)
        .set({ rotationDueAt: sql`coalesce(${workspaces.rotationDueAt}, now())` })
        .where(eq(workspaces.id, workspaceId));
}

/*
 * Ends a share. In a family folder only its maker or a manager may
 * (`forbidden` otherwise), and one that carries a record leaves the folder's
 * keys alone, as in My files (docs/family-sharing-design.md 4); a row from
 * before records still marks the area due.
 */
export async function revokeShare(workspaceId: string, shareId: string, userId: string) {
    return db.transaction(async (tx) => {
        const workspace = await lockForRevocation(tx, workspaceId);
        if (!workspace) return null;
        const [share] = await tx
            .select({
                maker: makerOf(driveShares),
                recorded: sql<boolean>`${driveShares.record} is not null`,
                revokedAt: driveShares.revokedAt,
                nodeId: driveShares.nodeId,
                granteeUserId: driveShares.granteeUserId,
            })
            .from(driveShares)
            .where(and(eq(driveShares.id, shareId), eq(driveShares.workspaceId, workspaceId)))
            .for('update');
        if (!share) return null;
        if (!(await mayEnd(tx, workspaceId, userId, share.maker))) return 'forbidden' as const;
        if (share.revokedAt) {
            /*
             * Ended, and since shared with the same person again: ending the old one must not be
             * taken for ending that one, whose entry on a family folder's list is the same item's
             * and person's. The caller is told, and ends it if they mean to.
             */
            const again = await tx.$count(
                driveShares,
                and(
                    eq(driveShares.nodeId, share.nodeId),
                    eq(driveShares.granteeUserId, share.granteeUserId),
                    isNull(driveShares.revokedAt),
                ),
            );
            return again ? ('shared-again' as const) : ('ended' as const);
        }
        const [row] = await tx
            .update(driveShares)
            .set({ revokedAt: new Date(), updatedAt: new Date() })
            .where(
                and(
                    eq(driveShares.id, shareId),
                    eq(driveShares.workspaceId, workspaceId),
                    isNull(driveShares.revokedAt),
                ),
            )
            .returning({ id: driveShares.id, nodeId: driveShares.nodeId });
        if (row && !share.recorded) await rotationDueAfterRevocation(tx, workspace, workspaceId);
        // A family share: its item gets new keys, as Stop sharing does in My files.
        if (row && share.recorded) await rekeyDue(tx, [{ workspaceId, nodeId: row.nodeId }]);
        return row ?? null;
    });
}

/* ------------------------------------------------------------------------- */
/* Links                                                                      */
/* ------------------------------------------------------------------------- */

export type CreateLink = {
    /* Client-generated, because it is sealed into the envelope's context before the row exists. */
    id: string;
    workspaceId: string;
    nodeId: string;
    granterUserId: string;
    tokenHash: Buffer;
    keyEpoch: number;
    linkEnvelope: Buffer;
    linkSalt: Buffer;
    secretEnvelope: Buffer | null;
    hasPassword: boolean;
    expiresAt: Date | null;
    /* The item as the person making the grant saw it (asSeen). */
    changeSeq?: number;
    /* Only while this is the node's current version (a cleaned photo's link); null for any. */
    expectedVersionId?: string | null;
    /* In a family folder, the record its maker signed (docs/family-sharing-design.md 2). */
    record?: ShareRecordInput | null;
};

/* A new link on a live node, sealed under the node's current key epoch. Several links per node are fine. */
export async function createLink(input: CreateLink) {
    const { record, expectedVersionId: _expected, changeSeq: _seen, ...link } = input;
    return transactionKeeping(['ok'], async (tx) => {
        const family = await familySharing(tx, input.workspaceId, input.granterUserId);
        if (family.kind === 'refused') return familySharingRefused;
        if (family.kind === 'personal' && record) return { status: 'invalid' as const };
        if (
            family.kind === 'family' &&
            (!record ||
                !(await checkShareRecord(tx, {
                    groupId: family.groupId,
                    workspaceId: input.workspaceId,
                    nodeId: input.nodeId,
                    grantee: `link:${input.id}`,
                    role: 'viewer',
                    granterUserId: input.granterUserId,
                    record,
                })))
        )
            return { status: 'invalid' as const };
        // The workspace lock a rotation batch takes too: in a personal workspace as well, a link
        // made on one device and a rotation applied on another are ordered, never interleaved.
        const changeSeq = await nextChangeSeq(tx, input.workspaceId, input.granterUserId);
        const chain = await walk(tx, input.nodeId);
        if (!changeable(chain, input.workspaceId)) return { status: 'not-found' as const };
        if (chain.trashed) return { status: 'trashed' as const };
        if (await inFrozen(tx, input.nodeId)) return { status: 'frozen' as const };
        if (chain.node.key_epoch !== input.keyEpoch || !asSeen(chain, input.changeSeq))
            return { status: 'stale' as const };
        const moved = await versionMoved(tx, input.nodeId, input.expectedVersionId);
        if (moved) return moved;
        // Counted under the workspace's lock (nextChangeSeq above): every link not stopped, one past
        // its end date too, since a key change carries it and its end date may still be moved.
        const live = await tx.$count(
            driveLinks,
            and(
                family.kind === 'family' && chain.node.parent_id === null
                    ? inArray(driveLinks.nodeId, topFolders(tx, family.groupId))
                    : eq(driveLinks.nodeId, input.nodeId),
                isNull(driveLinks.revokedAt),
            ),
        );
        if (live >= MAX_LINKS_PER_NODE) return { status: 'too-many-links' as const };
        const [row] = await tx
            .insert(driveLinks)
            .values({
                ...link,
                ...(family.kind === 'family' && record
                    ? {
                          sharedBy: input.granterUserId,
                          record: record.statement,
                          recordSignature: record.signature,
                          recordMlDsaKey: record.mlDsaKey,
                      }
                    : {}),
            })
            .onConflictDoNothing()
            .returning();
        if (!row) return { status: 'conflict' as const };
        await sealedOnNode(tx, input.nodeId, changeSeq);
        return { status: 'ok' as const, link: row, changeSeq };
    });
}

const linkColumns = {
    id: driveLinks.id,
    role: driveLinks.role,
    generation: driveLinks.generation,
    workspaceId: driveLinks.workspaceId,
    nodeId: driveLinks.nodeId,
    keyEpoch: driveLinks.keyEpoch,
    secretEnvelope: driveLinks.secretEnvelope,
    hasPassword: driveLinks.hasPassword,
    kdfVersion: driveLinks.kdfVersion,
    expiresAt: driveLinks.expiresAt,
    useCount: driveLinks.useCount,
    lastUsedAt: driveLinks.lastUsedAt,
    createdAt: driveLinks.createdAt,
    revokedAt: driveLinks.revokedAt,
    record: driveLinks.record,
    recordSignature: driveLinks.recordSignature,
    recordMlDsaKey: driveLinks.recordMlDsaKey,
};
/*
 * The same for whoever may be its maker, with who that is and the maker's private note: the service
 * hands the note to them alone. A visitor's read (resolveLink) takes linkColumns, without it.
 */
export const managedLinkColumns = {
    ...linkColumns,
    sharedById: linkMaker,
    noteEnvelope: driveLinks.noteEnvelope,
    writerRecord: driveLinks.writerRecord,
    writerRecordKeyVersion: driveLinks.writerRecordKeyVersion,
    spaceLimit: driveLinks.spaceLimit,
    choice: driveLinks.choice,
    choiceSince: driveLinks.choiceSince,
};

/* The owner's view of a node's links: live ones, never the token, which was shown once. */
export async function listNodeLinks(workspaceId: string, nodeId: string) {
    return db
        .select(managedLinkColumns)
        .from(driveLinks)
        .where(
            and(
                eq(driveLinks.workspaceId, workspaceId),
                eq(driveLinks.nodeId, nodeId),
                isNull(driveLinks.revokedAt),
            ),
        )
        .orderBy(asc(driveLinks.createdAt));
}

export async function listLinksByGranter(userId: string) {
    return db.transaction(async (tx) => {
        const rows = await tx
            .select(managedLinkColumns)
            .from(driveLinks)
            .where(
                and(
                    eq(linkMaker, userId),
                    isNull(driveLinks.revokedAt),
                    // A family link outlives a maker who left, but its use is no longer theirs to see.
                    grantedByMember(userId, driveLinks.workspaceId),
                ),
            )
            .orderBy(desc(driveLinks.createdAt));
        const nodes = await reachableNodes(tx, [...new Set(rows.map((row) => row.nodeId))]);
        return rows.flatMap((row) => {
            const node = nodes.get(row.nodeId);
            return node ? [{ ...row, node }] : [];
        });
    });
}

/*
 * Changes what a link asks for or how long it lasts, keeping the link itself:
 * a new seal under a new password (the owner re-sealed the same secret), or a
 * new expiry; or its maker's private note, which no one but its maker may write, a manager included.
 * Refused when the node's key epoch moved since the envelope was sealed.
 */
export async function updateLink(input: {
    workspaceId: string;
    linkId: string;
    keyEpoch: number;
    seal?: {
        linkEnvelope: Buffer;
        linkSalt: Buffer;
        hasPassword: boolean;
        secretEnvelope?: Buffer;
    };
    expiresAt?: Date | null;
    /* Null for none; absent, it stays as it is. */
    noteEnvelope?: Buffer | null;
    /* Only an edit link's, in bytes; null for no limit of its own. */
    spaceLimit?: bigint | null;
    /* Who asks: in a family folder, the link's maker or a manager (docs/family-sharing-design.md 4). */
    userId: string;
}) {
    return db.transaction(async (tx) => {
        // In a family folder, the setting as the latest member list has it, read under the lock
        // every roster write takes (family-shares.ts familyOf), and before the workspace's lock,
        // in the order a roster takes them.
        if ((await familySharing(tx, input.workspaceId, input.userId)).kind === 'refused')
            return familySharingRefused;
        /*
         * The workspace lock first, as a revocation and a rotation batch take it, with the writer's
         * standing checked under it as createLink checks it: a member a manager paused (a hold) or
         * who left changes neither a link's password nor its expiry. Ending one stays theirs
         * (revokeLink).
         */
        await lockWorkspace(tx, input.workspaceId, input.userId);
        const [link] = await tx
            .select({
                id: driveLinks.id,
                nodeId: driveLinks.nodeId,
                maker: linkMaker,
                keyEpoch: driveLinks.keyEpoch,
                recorded: sql<boolean>`${driveLinks.record} is not null`,
                role: driveLinks.role,
                expiresAt: driveLinks.expiresAt,
            })
            .from(driveLinks)
            .where(
                and(
                    eq(driveLinks.id, input.linkId),
                    eq(driveLinks.workspaceId, input.workspaceId),
                    isNull(driveLinks.revokedAt),
                ),
            )
            .for('update');
        if (!link) return { status: 'not-found' as const };
        const edits = link.role === 'editor';
        // One that lets people edit ends at its end date, for good (endExpiredEditLinks).
        if (edits && link.expiresAt! <= new Date()) return { status: 'not-found' as const };
        // A family link from before records takes no new seal or expiry; one with a record keeps
        // its password and expiry as a link in My files does, changed by its maker or a manager.
        if ((await inGroupArea(tx, input.workspaceId)) && !link.recorded)
            return familySharingRefused;
        if (!(await mayEnd(tx, input.workspaceId, input.userId, link.maker)))
            return { status: 'forbidden' as const };
        if (input.noteEnvelope !== undefined && link.maker !== input.userId)
            return { status: 'forbidden' as const };
        // Its password goes with keys of its own (changeEditLink), and it always has an end date. An app
        // that knows only view links sends both.
        if (edits ? input.seal || input.expiresAt === null : input.spaceLimit !== undefined)
            return { status: 'other-kind' as const };
        const chain = await walk(tx, link.nodeId);
        if (!chain || chain.purged) return { status: 'not-found' as const };
        // The note is under none of the item's keys, so neither its state nor its epoch holds it up.
        const nothing =
            !input.seal && input.expiresAt === undefined && input.spaceLimit === undefined;
        const noteAlone = nothing && input.noteEnvelope !== undefined;
        if (!noteAlone && (await inFrozen(tx, link.nodeId))) return { status: 'frozen' as const };
        // Every app names the epoch the link is sealed under, as it was served. A link a key change
        // left behind (linkOpens) takes an end date under its own, but no new seal: a password's
        // would stand under the old epoch, which no device could open or seal again.
        if (!noteAlone && link.keyEpoch !== input.keyEpoch) return { status: 'stale' as const };
        if (input.seal && link.keyEpoch !== chain.node.key_epoch)
            return { status: 'stale' as const };
        // Saved as it was: the form sends that too.
        if (nothing && !noteAlone) {
            const [same] = await tx
                .select(managedLinkColumns)
                .from(driveLinks)
                .where(eq(driveLinks.id, link.id));
            return { status: 'ok' as const, link: same!, changeSeq: null };
        }
        const changeSeq = input.seal ? await nextChangeSeq(tx, input.workspaceId) : null;
        if (changeSeq !== null) await sealedOnNode(tx, link.nodeId, changeSeq);
        const [row] = await tx
            .update(driveLinks)
            .set({
                ...input.seal,
                // A fresh seal is made with the derivation every client uses now.
                ...(input.seal ? { kdfVersion: LINK_KDF_VERSION } : {}),
                ...(input.expiresAt !== undefined ? { expiresAt: input.expiresAt } : {}),
                ...(input.noteEnvelope !== undefined ? { noteEnvelope: input.noteEnvelope } : {}),
                ...(input.spaceLimit !== undefined ? { spaceLimit: input.spaceLimit } : {}),
            })
            .where(eq(driveLinks.id, link.id))
            .returning(managedLinkColumns);
        return { status: 'ok' as const, link: row!, changeSeq };
    });
}

/*
 * A link stopped, by whom revokeShare says may; a family link from before records marks the area due. The
 * item of one that let people edit is owed new keys in My files too: whoever wrote through it knows its key.
 */
export async function revokeLink(workspaceId: string, linkId: string, userId: string) {
    return db.transaction(async (tx) => {
        const workspace = await lockForRevocation(tx, workspaceId);
        if (!workspace) return null;
        const [link] = await tx
            .select({
                maker: linkMaker,
                recorded: sql<boolean>`${driveLinks.record} is not null`,
                role: driveLinks.role,
                revokedAt: driveLinks.revokedAt,
            })
            .from(driveLinks)
            .where(and(eq(driveLinks.id, linkId), eq(driveLinks.workspaceId, workspaceId)))
            .for('update');
        if (!link) return null;
        if (!(await mayEnd(tx, workspaceId, userId, link.maker))) return 'forbidden' as const;
        if (link.revokedAt) return 'ended' as const;
        const [row] = await tx
            .update(driveLinks)
            .set({ revokedAt: new Date() })
            .where(
                and(
                    eq(driveLinks.id, linkId),
                    eq(driveLinks.workspaceId, workspaceId),
                    isNull(driveLinks.revokedAt),
                ),
            )
            .returning({ id: driveLinks.id, nodeId: driveLinks.nodeId });
        if (row && !link.recorded) await rotationDueAfterRevocation(tx, workspace, workspaceId);
        if (row && (link.recorded || link.role === 'editor'))
            await rekeyDue(tx, [{ workspaceId, nodeId: row.nodeId }]);
        return row ?? null;
    });
}

/*
 * What a visitor with the token gets: the link and its node, when the link is
 * live, unexpired, and the node still exists outside the trash. Anything else
 * is the same absence, so a token cannot be probed for why it stopped working.
 */
export async function resolveLink(tokenHash: Buffer) {
    return db.transaction(async (tx) => {
        const [link] = await tx
            .select({
                ...linkColumns,
                linkEnvelope: driveLinks.linkEnvelope,
                linkSalt: driveLinks.linkSalt,
            })
            .from(driveLinks)
            .innerJoin(driveNodes, eq(driveNodes.id, driveLinks.nodeId))
            .where(and(eq(driveLinks.tokenHash, tokenHash), linkOpens()));
        if (!link) return null;
        const chain = await walk(tx, link.nodeId);
        if (!chain || chain.purged || chain.trashed) return null;
        const [node] = await selectNodes(tx, [link.nodeId]);
        if (!node) return null;
        return { link, node };
    });
}

/* A visit: counted at most once a minute per link so the owner sees use without a write per request. */
export async function touchLink(linkId: string) {
    await db
        .update(driveLinks)
        .set({ useCount: sql`${driveLinks.useCount} + 1`, lastUsedAt: new Date() })
        .where(
            and(
                eq(driveLinks.id, linkId),
                sql`(${driveLinks.lastUsedAt} is null or ${driveLinks.lastUsedAt} < now() - interval '1 minute')`,
            ),
        );
}

/*
 * Whether a node lies inside a live link's subtree: the walk must pass through
 * the link's node, nothing in the chain may be purged or trashed, and the link
 * must still be live. Returns the link's node id as the listing boundary.
 */
export async function authorizeLink(tokenHash: Buffer, nodeId: string) {
    return db.transaction(async (tx) => {
        // Only these: a page of thumbnails asks once for each item, and a family link's record is
        // several kilobytes.
        const [link] = await tx
            .select({
                id: driveLinks.id,
                nodeId: driveLinks.nodeId,
                workspaceId: driveLinks.workspaceId,
            })
            .from(driveLinks)
            .innerJoin(driveNodes, eq(driveNodes.id, driveLinks.nodeId))
            .where(and(eq(driveLinks.tokenHash, tokenHash), linkOpens()));
        if (!link) return null;
        const chain = await walk(tx, nodeId);
        if (!chain || chain.purged || chain.trashed || chain.node.workspace_id !== link.workspaceId)
            return null;
        const inside =
            chain.node.id === link.nodeId || chain.ancestors.some((a) => a.id === link.nodeId);
        return inside
            ? { linkId: link.id, workspaceId: link.workspaceId, boundary: link.nodeId }
            : null;
    });
}

/* The subset of `versionIds` inside a live link's subtree, and the item the link is on. */
export async function authorizeLinkVersions(tokenHash: Buffer, versionIds: string[]) {
    if (!versionIds.length)
        return { workspaceId: null, linkedId: null, allowed: new Set<string>() };
    const rows = await db
        .select({ id: fileVersions.id, nodeId: fileVersions.nodeId })
        .from(fileVersions)
        .where(inArray(fileVersions.id, versionIds));
    const allowed = new Set<string>();
    let workspaceId: string | null = null;
    let linkedId: string | null = null;
    const byNode = new Map<string, boolean>();
    for (const row of rows) {
        if (!byNode.has(row.nodeId)) {
            const access = await authorizeLink(tokenHash, row.nodeId);
            byNode.set(row.nodeId, access !== null);
            if (access) {
                workspaceId = access.workspaceId;
                linkedId = access.boundary;
            }
        }
        if (byNode.get(row.nodeId)) allowed.add(row.id);
    }
    return { workspaceId, linkedId, allowed };
}

/* ------------------------------------------------------------------------- */
/* Change feeds                                                               */
/* ------------------------------------------------------------------------- */

export type Change =
    | { kind: 'node'; changeSeq: number; node: NodeRow & { currentVersion: VersionRow | null } }
    | { kind: 'tombstone'; changeSeq: number; nodeId: string; parentId: string | null }
    | { kind: 'entered' | 'left'; changeSeq: number; nodeId: string };

/*
 * Nodes changed since a cursor, in order, tombstones included; the cursor is
 * the last sequence examined. On the last page that is the workspace's own: the
 * newest change of all can be a deletion whose tombstone has been dropped, and
 * a device left below it would be told to start over at every sync. A node
 * without a sequence is invisible here. The page ends after any row, which is
 * sound only because no two rows of a workspace share a sequence (every write
 * takes one per node it changes, and drive_nodes_change_idx is unique): a page
 * ending between two that did would have the next one, asking for what follows,
 * skip the other.
 *
 * All of it is read from one snapshot (SNAPSHOT). A tombstone dropped
 * between reading the workspace and its nodes would be in neither: not on the
 * page, and not what `resync` was judged by. Whether `userId` is a member is
 * part of it: asked before the snapshot, someone removed in between would be
 * handed what was changed after they left. Null when they aren't one.
 */
export async function listChanges(input: {
    userId: string;
    workspaceId: string;
    since: number;
    limit?: number;
}) {
    const limit = Math.min(input.limit ?? 200, 500);
    return db.transaction(async (tx) => {
        if (!(await holdsWorkspace(tx, input.userId, input.workspaceId))) return null;
        // A cursor older than the newest dropped tombstone may have missed a deletion:
        // the client must start over. A cursor of zero is starting over already.
        const [workspace] = await tx
            .select({
                changeSeq: workspaces.changeSeq,
                dropped: workspaces.tombstonesDroppedThrough,
            })
            .from(workspaces)
            .where(eq(workspaces.id, input.workspaceId));
        const ids = await tx
            .select({ id: driveNodes.id, changeSeq: driveNodes.changeSeq })
            .from(driveNodes)
            .where(
                and(
                    eq(driveNodes.workspaceId, input.workspaceId),
                    sql`${driveNodes.changeSeq} > ${input.since}`,
                ),
            )
            .orderBy(asc(driveNodes.changeSeq))
            .limit(limit + 1);
        const page = ids.slice(0, limit);
        const nodes = await selectNodes(
            tx,
            page.map((row) => row.id),
        );
        const changes: Change[] = page.map((row) => {
            const node = nodes.find((n) => n.id === row.id)!;
            return node.keyEnvelope
                ? { kind: 'node', changeSeq: row.changeSeq!, node }
                : {
                      kind: 'tombstone',
                      changeSeq: row.changeSeq!,
                      nodeId: node.id,
                      parentId: node.parentId,
                  };
        });
        const hasMore = ids.length > limit;
        const examined = page.at(-1)?.changeSeq ?? input.since;
        return {
            changes,
            nextCursor: hasMore ? examined : Math.max(examined, workspace?.changeSeq ?? 0),
            hasMore,
            resync: input.since > 0 && input.since < (workspace?.dropped ?? 0),
            /*
             * Where the workspace was, and how far its deletions have been dropped, as of this page.
             * A device filling its copy from nothing keeps the first page's `head`: any deletion
             * made since has a higher number, so the fill may carry on, cut off however long, while
             * `droppedThrough` stays at or below it. No clock is asked.
             */
            head: workspace?.changeSeq ?? 0,
            droppedThrough: workspace?.dropped ?? 0,
        };
    }, SNAPSHOT);
}

/* A change as a grantee sees it: in order, but without the owner's sequence numbers. */
export type ShareChange =
    | { kind: 'node'; node: NodeRow & { currentVersion: VersionRow | null } }
    | { kind: 'tombstone'; nodeId: string; parentId: string | null }
    | { kind: 'entered' | 'left'; nodeId: string };

/* How many of the owner's changes one poll of a share feed looks at, at most. */
export const SHARE_FEED_SCAN = 2000;

/*
 * A share's feed: the owner's changes inside the shared subtree, tombstones
 * included, merged with the share's membership events. Only what was inside
 * the share is shown: a live node by its chain, a tombstone by the ancestors
 * recorded when it was purged (older tombstones, which have none, are never
 * shown). What an operator removed, or anything in a removed folder, reads as
 * deleted: nothing of it is handed over, and a device that holds it drops it.
 * The cursor is sealed (see share-cursor.ts), so neither the changes nor the
 * cursor tell a grantee what the owner did elsewhere or how often; a missing
 * cursor starts from the beginning and a tampered one is refused. Each poll
 * looks at a bounded number of the owner's changes and may stop after any of
 * them, sound for the reason listChanges gives. Revoked means there is nothing
 * more to say. The share is read in the page's own snapshot: one that ended
 * since the poll arrived takes the page with it.
 */
export async function listShareChanges(input: {
    shareId: string;
    granteeUserId: string;
    cursor?: string | null;
    limit?: number;
}) {
    return db.transaction(async (tx) => {
        const [share] = await tx
            .select({
                id: driveShares.id,
                workspaceId: driveShares.workspaceId,
                nodeId: driveShares.nodeId,
                revokedAt: driveShares.revokedAt,
                served: sql<boolean>`${servedShare}`,
            })
            .from(driveShares)
            .where(
                and(
                    eq(driveShares.id, input.shareId),
                    eq(driveShares.granteeUserId, input.granteeUserId),
                ),
            );
        // Whether it ended comes first: an ended one needs no envelope to judge its suite by.
        if (share?.revokedAt) return { status: 'revoked' as const };
        if (!share?.served) return { status: 'not-found' as const };
        let since = 0;
        if (input.cursor !== undefined && input.cursor !== null) {
            const opened = openShareCursor(share.id, input.cursor);
            if (opened === null) return { status: 'bad-cursor' as const };
            since = opened;
        }
        const limit = Math.min(input.limit ?? 200, 500);
        // Every change at or below its sequence is in this snapshot (see nextChangeSeq).
        const [workspace] = await tx
            .select({
                changeSeq: workspaces.changeSeq,
                dropped: workspaces.tombstonesDroppedThrough,
            })
            .from(workspaces)
            .where(eq(workspaces.id, share.workspaceId));
        const kept: { seq: number; change: ShareChange | { kind: 'node'; nodeId: string } }[] = [];
        let position = since;
        let examined = 0;
        let exhausted = false;
        while (kept.length < limit && examined < SHARE_FEED_SCAN) {
            const take = Math.min(500, SHARE_FEED_SCAN - examined);
            const rows = await tx
                .select({
                    id: driveNodes.id,
                    parentId: driveNodes.parentId,
                    changeSeq: driveNodes.changeSeq,
                    purgedAt: driveNodes.purgedAt,
                    purgedAncestorIds: driveNodes.purgedAncestorIds,
                })
                .from(driveNodes)
                .where(
                    and(
                        eq(driveNodes.workspaceId, share.workspaceId),
                        sql`${driveNodes.changeSeq} > ${position}`,
                    ),
                )
                .orderBy(asc(driveNodes.changeSeq))
                .limit(take);
            for (const row of rows) {
                examined++;
                position = row.changeSeq!;
                if (row.purgedAt) {
                    if (row.purgedAncestorIds?.includes(share.nodeId))
                        kept.push({
                            seq: position,
                            change: { kind: 'tombstone', nodeId: row.id, parentId: row.parentId },
                        });
                } else {
                    const chain = await walk(tx, row.id);
                    if (
                        chain &&
                        (chain.node.id === share.nodeId ||
                            chain.ancestors.some((a) => a.id === share.nodeId))
                    )
                        kept.push({
                            seq: position,
                            // No share opens what an operator removed, nor anything in it: gone, for
                            // this device, as a deletion is.
                            change: chain.removed
                                ? { kind: 'tombstone', nodeId: row.id, parentId: row.parentId }
                                : { kind: 'node', nodeId: row.id },
                        });
                }
                if (kept.length === limit) break;
            }
            if (rows.length < take && kept.length < limit) {
                exhausted = true;
                break;
            }
        }
        const [more] = exhausted
            ? []
            : await tx
                  .select({ id: driveNodes.id })
                  .from(driveNodes)
                  .where(
                      and(
                          eq(driveNodes.workspaceId, share.workspaceId),
                          sql`${driveNodes.changeSeq} > ${position}`,
                      ),
                  )
                  .limit(1);
        // Everything up to the sequence read first has been seen once nothing is left, also when
        // the page filled on the last change of all (see listChanges).
        if (!more) position = Math.max(position, workspace?.changeSeq ?? 0);
        const nodeIds = kept.flatMap((entry) =>
            entry.change.kind === 'node' && 'nodeId' in entry.change ? [entry.change.nodeId] : [],
        );
        const nodes = new Map((await selectNodes(tx, nodeIds)).map((node) => [node.id, node]));
        const events = await tx
            .select()
            .from(driveShareEvents)
            .where(
                and(
                    eq(driveShareEvents.shareId, share.id),
                    sql`${driveShareEvents.changeSeq} > ${since}`,
                    sql`${driveShareEvents.changeSeq} <= ${position}`,
                ),
            );
        const ordered: { seq: number; change: ShareChange }[] = kept.flatMap((entry) => {
            if (entry.change.kind !== 'node' || !('nodeId' in entry.change))
                return [{ seq: entry.seq, change: entry.change as ShareChange }];
            const node = nodes.get(entry.change.nodeId);
            return node ? [{ seq: entry.seq, change: { kind: 'node' as const, node } }] : [];
        });
        for (const event of events)
            ordered.push({
                seq: event.changeSeq,
                change: { kind: event.kind, nodeId: event.nodeId },
            });
        ordered.sort((a, b) => a.seq - b.seq);
        return {
            status: 'ok' as const,
            changes: ordered.map((entry) => entry.change),
            cursor: sealShareCursor(share.id, position),
            hasMore: more !== undefined,
            resync: since > 0 && since < (workspace?.dropped ?? 0),
        };
    }, SNAPSHOT);
}

/*
 * Sealed workspace documents: one row per kind, replaced whole. The version a
 * client saw is the precondition; 0 means it saw none and expects to create
 * the row. A stale write returns the current row so the client can merge.
 */
/*
 * How every client derives a link key today (@hushos/crypto/links): what a link
 * sealed again, by a password change or a rotation, is recorded as.
 */
export const LINK_KDF_VERSION = 2;

export type DocumentRow = {
    kind: string;
    version: number;
    envelope: Buffer;
    envelopeSuite: number;
    updatedAt: Date;
};
/* With the workspace's key version, which each of its documents is under: a change of that key seals them all again. */
export async function getWorkspaceDocument(workspaceId: string, kind: string) {
    const [row] = await db
        .select({
            kind: workspaceDocuments.kind,
            version: workspaceDocuments.version,
            envelope: workspaceDocuments.envelope,
            envelopeSuite: workspaceDocuments.envelopeSuite,
            updatedAt: workspaceDocuments.updatedAt,
            workspaceKeyVersion: workspaces.workspaceKeyVersion,
        })
        .from(workspaceDocuments)
        .innerJoin(workspaces, eq(workspaces.id, workspaceDocuments.workspaceId))
        .where(
            and(eq(workspaceDocuments.workspaceId, workspaceId), eq(workspaceDocuments.kind, kind)),
        );
    return (row as (DocumentRow & { workspaceKeyVersion: number }) | undefined) ?? null;
}
export type PutDocument = {
    workspaceId: string;
    kind: string;
    version: number; // the version the client saw; 0 for none
    envelope: Buffer;
    /* With the writer named, a group area re-checks under its lock that they may still write. */
    writer?: string;
    /*
     * The area key version the envelope was sealed under. A group area takes a document only under
     * its current key, checked under the lock a key change takes: a first list sealed under a key
     * the change replaced (no document to be stale against) would open for nobody who caught up.
     * Ignored in a personal workspace.
     */
    keyVersion?: number;
    /*
     * The most kinds the workspace may hold, and the most stored envelope bytes between them
     * (WORKSPACE_DOCUMENT_KINDS and WORKSPACE_DOCUMENT_BYTES in @hushos/drive/protocol).
     */
    limits: { kinds: number; bytes: number };
    /* A kind only a personal drive keeps (PERSONAL_DOCUMENT_KINDS): refused in a group area. */
    personalOnly?: boolean;
    /* A kind only a family's folder keeps (FAMILY_DOCUMENT_KINDS): refused in a personal drive. */
    familyOnly?: boolean;
};
export async function putWorkspaceDocument(input: PutDocument) {
    return db.transaction((tx) => putDocumentIn(tx, input));
}
/* The same in the caller's transaction, for a document that goes with something else or not at all (edit-links.ts). */
export async function putDocumentIn(tx: Tx, input: PutDocument) {
    /*
     * The workspace's row first, as every Drive write and a roster's area lock take it:
     * writes to its documents queue here, so two cannot both pass the limits below, and a
     * roster that re-seals them (lockAreas, then the rows) sees each write whole or not.
     */
    const [workspace] = await tx
        .select({
            groupId: workspaces.groupId,
            workspaceKeyVersion: workspaces.workspaceKeyVersion,
        })
        .from(workspaces)
        .where(eq(workspaces.id, input.workspaceId))
        .for('no key update');
    if (!workspace) throw new Error('Workspace not found.');
    if (input.writer)
        await requireStillWriter(tx, input.workspaceId, input.writer, workspace.groupId);
    if (workspace.groupId ? input.personalOnly : input.familyOnly)
        return { status: 'not-kept-here' as const };
    if (workspace.groupId && input.keyVersion !== workspace.workspaceKeyVersion)
        return {
            status: 'key-changed' as const,
            keyVersion: workspace.workspaceKeyVersion,
        };
    const columns = {
        kind: workspaceDocuments.kind,
        version: workspaceDocuments.version,
        envelope: workspaceDocuments.envelope,
        envelopeSuite: workspaceDocuments.envelopeSuite,
        updatedAt: workspaceDocuments.updatedAt,
    };
    const held = await tx
        .select({
            kind: workspaceDocuments.kind,
            version: workspaceDocuments.version,
            bytes: sql<number>`octet_length(${workspaceDocuments.envelope})`.mapWith(Number),
        })
        .from(workspaceDocuments)
        .where(eq(workspaceDocuments.workspaceId, input.workspaceId));
    const mine = held.find((row) => row.kind === input.kind);
    // A stale write is answered stale first: the client merges, and only then meets a limit.
    if ((mine?.version ?? 0) === input.version) {
        if (!mine && held.length >= input.limits.kinds)
            return { status: 'limit' as const, limit: 'kinds' as const };
        const others = held
            .filter((row) => row.kind !== input.kind)
            .reduce((sum, row) => sum + row.bytes, 0);
        if (others + input.envelope.length > input.limits.bytes)
            return { status: 'limit' as const, limit: 'bytes' as const };
    }
    if (input.version === 0) {
        const [inserted] = await tx
            .insert(workspaceDocuments)
            .values({
                workspaceId: input.workspaceId,
                kind: input.kind,
                version: 1,
                envelope: input.envelope,
            })
            .onConflictDoNothing()
            .returning(columns);
        if (inserted) return { status: 'ok' as const, document: inserted as DocumentRow };
    } else {
        const [updated] = await tx
            .update(workspaceDocuments)
            .set({
                version: input.version + 1,
                envelope: input.envelope,
                updatedAt: new Date(),
            })
            .where(
                and(
                    eq(workspaceDocuments.workspaceId, input.workspaceId),
                    eq(workspaceDocuments.kind, input.kind),
                    eq(workspaceDocuments.version, input.version),
                ),
            )
            .returning(columns);
        if (updated) return { status: 'ok' as const, document: updated as DocumentRow };
    }
    const [current] = await tx
        .select(columns)
        .from(workspaceDocuments)
        .where(
            and(
                eq(workspaceDocuments.workspaceId, input.workspaceId),
                eq(workspaceDocuments.kind, input.kind),
            ),
        );
    return { status: 'stale' as const, document: (current as DocumentRow | undefined) ?? null };
}
