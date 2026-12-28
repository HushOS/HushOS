import { and, eq, inArray, isNull, lte, notInArray, or, sql } from 'drizzle-orm';
import { parseShareRecord } from '@hushos/crypto/family-shares';
import { linkKeysDigest, linkWordStatement, type LinkGeneration } from '@hushos/crypto/link-writer';
import { verifyHybridV3 } from '@hushos/crypto/signatures-v3';
import { db } from './client';
import {
    BatchBusyError,
    asSeen,
    changeable,
    LINK_KDF_VERSION,
    linkOpens,
    managedLinkColumns,
    MAX_LINKS_PER_NODE,
    nextChangeSeq,
    putDocumentIn,
    inBatch,
    lockForRevocation,
    lockWorkspace,
    sealedOnNode,
    transactionKeeping,
    versionMoved,
    walk,
    type PutDocument,
    type Tx,
} from './drive';
import {
    checkShareRecord,
    familySharing,
    isManager,
    linkMaker,
    mayEnd,
    rekeyDue,
    type FamilySharing,
    type ShareRecordInput,
} from './family-shares';
import { inFrozen } from './kept';
import {
    accountIdentities,
    driveLinkGenerations,
    driveLinks,
    driveNodes,
    users,
    workspaces,
    type LinkRole,
} from './schema';

/*
 * Links that let whoever has them edit what they are on (docs/editable-links-design.md 4 to 6, 11 and
 * 18): making one, giving one new keys, turning one back into a view link, and what a visitor and a
 * reader ask of one. Turning one off, its end date and its note are every link's (drive.ts).
 *
 * The server holds a generation's public keys and what vouches for them, and checks that both are what
 * they say before it keeps them. In a family folder the signed list goes with the link: both land, or
 * neither does.
 */

/* The most of them an item takes, of the links it takes in all. */
export const MAX_EDIT_LINKS_PER_NODE = 100;

export type LinkKeys = { signingPublicKey: Buffer; mlDsaPublicKey: Buffer };
/* A family folder's signed list with the link's record on it, sealed under `keyVersion` of the folder's key. */
export type SignedList = Pick<PutDocument, 'kind' | 'version' | 'envelope' | 'limits'>;
/* Who says that the keys are the link's: the maker's word in My files, the record and the list in a family. */
export type Voucher =
    | { by: 'maker'; word: Buffer }
    | { by: 'family'; record: ShareRecordInput; list: SignedList; keyVersion: number };
/* What every generation brings: its keys, the link sealed to them, and what opens the link again. */
export type GenerationInput = {
    keys: LinkKeys;
    voucher: Voucher;
    writerRecord: Buffer;
    linkEnvelope: Buffer;
    linkSalt: Buffer;
    hasPassword: boolean;
};

type Family = Extract<FamilySharing, { kind: 'family' }>;
const publicKeys = (keys: LinkKeys) => ({
    signingPublicKey: new Uint8Array(keys.signingPublicKey),
    mlDsaPublicKey: new Uint8Array(keys.mlDsaPublicKey),
});

/*
 * What the generation's row says of who vouches for its keys, once that is checked: a word is the
 * caller's own, by their present keys, for the item's present one; a record names the digest of these
 * very keys. Null for anything else.
 */
async function vouched(
    tx: Tx,
    family: Family | null,
    at: LinkGeneration & { nodeId: string; keyEpoch: number },
    userId: string,
    { keys, voucher }: GenerationInput,
) {
    const own = publicKeys(keys);
    if (voucher.by === 'family') {
        if (!family) return null;
        const { record } = voucher;
        const asked = {
            groupId: family.groupId,
            workspaceId: at.workspaceId,
            nodeId: at.nodeId,
            grantee: `link:${at.linkId}`,
            role: 'editor' as const,
            granterUserId: userId,
            record,
        };
        if (!(await checkShareRecord(tx, asked))) return null;
        const named = parseShareRecord(new Uint8Array(record.statement)).granteeKeyDigest;
        if (named !== (await linkKeysDigest(own, at))) return null;
        return {
            granterUserId: userId,
            record: record.statement,
            recordSignature: record.signature,
            recordMlDsaKey: record.mlDsaKey,
        };
    }
    if (family) return null;
    const [identity] = await tx
        .select({
            version: accountIdentities.version,
            keyVersion: accountIdentities.keyVersion,
            signingPublicKey: accountIdentities.signingPublicKey,
            mlDsaPublicKey: accountIdentities.mlDsaPublicKey,
        })
        .from(accountIdentities)
        .where(eq(accountIdentities.userId, userId));
    if (identity?.version !== 3 || !identity.mlDsaPublicKey) return null;
    const statement = await linkWordStatement(
        { ...at, granterUserId: userId, granterKeyVersion: identity.keyVersion },
        own,
    );
    const said = await verifyHybridV3(statement, new Uint8Array(voucher.word), {
        signingPublicKey: new Uint8Array(identity.signingPublicKey),
        mlDsaPublicKey: new Uint8Array(identity.mlDsaPublicKey),
    });
    if (!said) return null;
    return {
        granterUserId: userId,
        word: voucher.word,
        wordKeyEpoch: at.keyEpoch,
        wordKeyVersion: identity.keyVersion,
    };
}
type Vouched = NonNullable<Awaited<ReturnType<typeof vouched>>>;

/*
 * The columns of the link that say so too, in a family folder. `keyVersion`: of the folder's key the
 * writer's record is under, which is the list's: the list's own write refuses any but the present one.
 */
const recordColumns = (said: Vouched, voucher: Voucher) =>
    voucher.by === 'family' && 'record' in said
        ? {
              sharedBy: said.granterUserId,
              record: said.record,
              recordSignature: said.recordSignature,
              recordMlDsaKey: said.recordMlDsaKey,
              writerRecordKeyVersion: voucher.keyVersion,
          }
        : {};

/* A family's list, in the transaction of what it lists; its refusal undoes both (transactionKeeping). */
async function putList(
    tx: Tx,
    workspaceId: string,
    list: SignedList | undefined,
    keyVersion?: number,
) {
    if (!list) return { refused: null, document: null };
    const put = await putDocumentIn(tx, { ...list, workspaceId, keyVersion });
    return put.status === 'ok'
        ? { refused: null, document: put.document }
        : { refused: { status: 'list' as const, put }, document: null };
}
export type ListRefused = NonNullable<Awaited<ReturnType<typeof putList>>['refused']>['put'];

/* How many live ones the item has. Counted under the workspace's lock. */
const editorsOn = (tx: Tx, nodeId: string) =>
    tx.$count(
        driveLinks,
        and(
            eq(driveLinks.nodeId, nodeId),
            eq(driveLinks.role, 'editor'),
            isNull(driveLinks.revokedAt),
        ),
    );

/*
 * Whether a family's folder is owed new keys, because somebody left or was removed: no generation starts
 * until it has them. What opens the link again, its signing keys with it, is sealed under the folder's
 * key, and whoever went has the one it has now. Those keys go on after the folder's change, and nobody
 * would be asked about the link, since it was made after they went.
 */
async function owedKeys(tx: Tx, workspaceId: string) {
    const [folder] = await tx
        .select({ due: workspaces.rotationDueAt })
        .from(workspaces)
        .where(and(eq(workspaces.id, workspaceId), eq(workspaces.ownerKind, 'group')));
    return Boolean(folder?.due);
}

export type CreateEditLink = GenerationInput & {
    /* Made on the maker's device: every seal and every key is bound to it. */
    id: string;
    workspaceId: string;
    nodeId: string;
    granterUserId: string;
    tokenHash: Buffer;
    /* The item's as the maker saw it (createLink). */
    keyEpoch: number;
    changeSeq?: number;
    expectedVersionId?: string | null;
    expiresAt: Date;
    spaceLimit: bigint | null;
};
export async function createEditLink(input: CreateEditLink) {
    const { id, workspaceId, nodeId, granterUserId, keyEpoch, voucher } = input;
    return transactionKeeping(['ok'], async (tx) => {
        const sharing = await familySharing(tx, workspaceId, granterUserId);
        if (sharing.kind === 'refused') return { status: 'family-sharing' as const };
        const at = { workspaceId, linkId: id, generation: 1 };
        const said = await vouched(
            tx,
            sharing.kind === 'family' ? sharing : null,
            { ...at, nodeId, keyEpoch },
            granterUserId,
            input,
        );
        if (!said) return { status: 'invalid' as const };
        const changeSeq = await nextChangeSeq(tx, workspaceId, granterUserId);
        const chain = await walk(tx, nodeId);
        if (!changeable(chain, workspaceId)) return { status: 'not-found' as const };
        if (await owedKeys(tx, workspaceId)) return { status: 'folder-owed-keys' as const };
        // Its keys change only with the family's own, which is too much to need for ending a link.
        if (sharing.kind === 'family' && chain.node.parent_id === null)
            return { status: 'top-folder' as const };
        if (chain.trashed) return { status: 'trashed' as const };
        if (await inFrozen(tx, nodeId)) return { status: 'frozen' as const };
        if (chain.node.key_epoch !== keyEpoch || !asSeen(chain, input.changeSeq))
            return { status: 'stale' as const };
        const moved = await versionMoved(tx, nodeId, input.expectedVersionId);
        if (moved) return moved;
        const links = await tx.$count(
            driveLinks,
            and(eq(driveLinks.nodeId, nodeId), isNull(driveLinks.revokedAt)),
        );
        if (links >= MAX_LINKS_PER_NODE || (await editorsOn(tx, nodeId)) >= MAX_EDIT_LINKS_PER_NODE)
            return { status: 'too-many-links' as const };
        const { refused, document } = await putList(
            tx,
            workspaceId,
            voucher.by === 'family' ? voucher.list : undefined,
            voucher.by === 'family' ? voucher.keyVersion : undefined,
        );
        if (refused) return refused;
        const [row] = await tx
            .insert(driveLinks)
            .values({
                id,
                workspaceId,
                nodeId,
                granterUserId,
                role: 'editor',
                generation: 1,
                tokenHash: input.tokenHash,
                keyEpoch,
                linkEnvelope: input.linkEnvelope,
                linkSalt: input.linkSalt,
                hasPassword: input.hasPassword,
                writerRecord: input.writerRecord,
                spaceLimit: input.spaceLimit,
                expiresAt: input.expiresAt,
                ...recordColumns(said, voucher),
            })
            .onConflictDoNothing()
            .returning({ id: driveLinks.id });
        if (!row) return { status: 'conflict' as const };
        await tx.insert(driveLinkGenerations).values({ ...at, nodeId, ...input.keys, ...said });
        await sealedOnNode(tx, nodeId, changeSeq);
        return { status: 'ok' as const, link: await managed(tx, id), changeSeq, document };
    });
}

/* A link as whoever manages it is shown it. */
async function managed(tx: Tx, linkId: string) {
    const [link] = await tx
        .select(managedLinkColumns)
        .from(driveLinks)
        .where(eq(driveLinks.id, linkId));
    return link!;
}

/*
 * A link and what a change of it goes by, its row locked under the workspace's lock, or why `userId`
 * can't change it: the family's setting, whose link it is, what they saw it let people do, and the
 * generation and the key they saw it at.
 * One past its end date is over for an edit link, whether or not the worker has been by yet.
 */
async function toChange(
    tx: Tx,
    sharing: FamilySharing,
    input: {
        workspaceId: string;
        linkId: string;
        userId: string;
        from: LinkRole;
        generation: number;
        keyEpoch: number;
    },
) {
    await lockWorkspace(tx, input.workspaceId, input.userId);
    const [link] = await tx
        .select({
            id: driveLinks.id,
            nodeId: driveLinks.nodeId,
            role: driveLinks.role,
            generation: driveLinks.generation,
            keyEpoch: driveLinks.keyEpoch,
            expiresAt: driveLinks.expiresAt,
            maker: linkMaker,
            recorded: sql<boolean>`${driveLinks.record} is not null`,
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
    if (!link || (link.role === 'editor' && link.expiresAt! <= new Date()))
        return { status: 'not-found' as const };
    if (sharing.kind === 'family' && !link.recorded) return { status: 'family-sharing' as const };
    if (!(await mayEnd(tx, input.workspaceId, input.userId, link.maker)))
        return { status: 'forbidden' as const };
    const chain = await walk(tx, link.nodeId);
    if (!chain || chain.purged) return { status: 'not-found' as const };
    if (await inFrozen(tx, link.nodeId)) return { status: 'frozen' as const };
    if (
        // Said of its own: one that only shows again keeps the generation it was at.
        link.role !== input.from ||
        link.generation !== input.generation ||
        link.keyEpoch !== input.keyEpoch ||
        link.keyEpoch !== chain.node.key_epoch
    )
        return { status: 'stale' as const };
    return { status: 'ok' as const, link, top: chain.node.parent_id === null };
}

/* The present generation is over, with the item's key it went with last (as drive_links_end has it). */
async function endGeneration(
    tx: Tx,
    link: { id: string; generation: number; keyEpoch: number },
    endedAt: Date,
) {
    await tx
        .update(driveLinkGenerations)
        .set({ endedAt, lastKeyEpoch: link.keyEpoch })
        .where(
            and(
                eq(driveLinkGenerations.linkId, link.id),
                eq(driveLinkGenerations.generation, link.generation),
                isNull(driveLinkGenerations.endedAt),
            ),
        );
}

export type ChangeEditLink = GenerationInput & {
    workspaceId: string;
    linkId: string;
    userId: string;
    /* What it was when it was changed: another password for one that edits never lets people edit again. */
    from: LinkRole;
    /* The generation it was changed from; of a view link that never let anybody edit, 0. */
    generation: number;
    keyEpoch: number;
    /* A new address. Null keeps the one there is. */
    tokenHash: Buffer | null;
    /* For a view link that is to let people edit: absent, its own end date, if it has one. */
    expiresAt?: Date;
    spaceLimit?: bigint | null;
};
/*
 * The next generation of a link, with keys of its own: an edit link with another password or at a new
 * address, or a view link from which people may edit from now on. What the one before signs counts no
 * more once the item has its new keys, which it is owed from here; a view link's visitors keep theirs.
 *
 * A new address is a family's alone, and its managers' to give: in My files a new link does the same.
 * None of it goes through while the family's folder is owed new keys (owedKeys).
 */
export async function changeEditLink(input: ChangeEditLink) {
    const { workspaceId, linkId, userId, voucher } = input;
    return transactionKeeping(['ok'], async (tx) => {
        const sharing = await familySharing(tx, workspaceId, userId);
        if (sharing.kind === 'refused') return { status: 'family-sharing' as const };
        const family = sharing.kind === 'family' ? sharing : null;
        const found = await toChange(tx, sharing, input);
        if (found.status !== 'ok') return found;
        const { link } = found;
        const wasView = link.role === 'viewer';
        if (family && found.top) return { status: 'top-folder' as const };
        if (input.tokenHash) {
            if (!family) return { status: 'invalid' as const };
            if (!(await isManager(tx, family.groupId, userId)))
                return { status: 'forbidden' as const };
        }
        if (await owedKeys(tx, workspaceId)) return { status: 'folder-owed-keys' as const };
        const expiresAt = input.expiresAt ?? link.expiresAt;
        if (!expiresAt || expiresAt <= new Date()) return { status: 'no-end' as const };
        if (wasView && (await editorsOn(tx, link.nodeId)) >= MAX_EDIT_LINKS_PER_NODE)
            return { status: 'too-many-links' as const };
        const at = { workspaceId, linkId, generation: link.generation + 1 };
        const said = await vouched(
            tx,
            family,
            { ...at, nodeId: link.nodeId, keyEpoch: link.keyEpoch },
            userId,
            input,
        );
        if (!said) return { status: 'invalid' as const };
        const changeSeq = await nextChangeSeq(tx, workspaceId);
        const { refused, document } = await putList(
            tx,
            workspaceId,
            voucher.by === 'family' ? voucher.list : undefined,
            voucher.by === 'family' ? voucher.keyVersion : undefined,
        );
        if (refused) return refused;
        if (!wasView) await endGeneration(tx, link, new Date());
        await tx.insert(driveLinkGenerations).values({
            ...at,
            nodeId: link.nodeId,
            ...input.keys,
            ...said,
        });
        const taken = input.tokenHash
            ? await tx.$count(driveLinks, eq(driveLinks.tokenHash, input.tokenHash))
            : 0;
        if (taken) return { status: 'conflict' as const };
        await tx
            .update(driveLinks)
            .set({
                role: 'editor',
                generation: at.generation,
                secretEnvelope: null,
                linkEnvelope: input.linkEnvelope,
                linkSalt: input.linkSalt,
                hasPassword: input.hasPassword,
                kdfVersion: LINK_KDF_VERSION,
                writerRecord: input.writerRecord,
                expiresAt,
                ...(input.tokenHash ? { tokenHash: input.tokenHash } : {}),
                ...(input.spaceLimit !== undefined ? { spaceLimit: input.spaceLimit } : {}),
                ...recordColumns(said, voucher),
            })
            .where(eq(driveLinks.id, linkId));
        await sealedOnNode(tx, link.nodeId, changeSeq);
        if (!wasView) await rekeyDue(tx, [{ workspaceId, nodeId: link.nodeId }]);
        return { status: 'ok' as const, link: await managed(tx, linkId), changeSeq, document };
    });
}

/*
 * An edit link that only shows from now on, at the same address with the same password. Its secret goes
 * under the item's key, as every view link's, and in a family folder a view link's record takes the place
 * of the one that named its keys. The item is owed new keys, so that what the link signs counts no more.
 */
export async function makeViewLink(input: {
    workspaceId: string;
    linkId: string;
    userId: string;
    generation: number;
    keyEpoch: number;
    secretEnvelope: Buffer;
    family: Omit<Extract<Voucher, { by: 'family' }>, 'by'> | null;
}) {
    const { workspaceId, linkId, userId, family } = input;
    return transactionKeeping(['ok'], async (tx) => {
        const sharing = await familySharing(tx, workspaceId, userId);
        if (sharing.kind === 'refused') return { status: 'family-sharing' as const };
        const found = await toChange(tx, sharing, { ...input, from: 'editor' });
        if (found.status !== 'ok') return found;
        const { link } = found;
        if ((sharing.kind === 'family') !== (family !== null))
            return { status: 'invalid' as const };
        if (
            sharing.kind === 'family' &&
            family &&
            !(await checkShareRecord(tx, {
                groupId: sharing.groupId,
                workspaceId,
                nodeId: link.nodeId,
                grantee: `link:${linkId}`,
                role: 'viewer',
                granterUserId: userId,
                record: family.record,
            }))
        )
            return { status: 'invalid' as const };
        const changeSeq = await nextChangeSeq(tx, workspaceId);
        const { refused, document } = await putList(
            tx,
            workspaceId,
            family?.list,
            family?.keyVersion,
        );
        if (refused) return refused;
        await endGeneration(tx, link, new Date());
        await tx
            .update(driveLinks)
            .set({
                role: 'viewer',
                secretEnvelope: input.secretEnvelope,
                writerRecord: null,
                writerRecordKeyVersion: null,
                spaceLimit: null,
                ...(family
                    ? {
                          sharedBy: userId,
                          record: family.record.statement,
                          recordSignature: family.record.signature,
                          recordMlDsaKey: family.record.mlDsaKey,
                      }
                    : {}),
            })
            .where(eq(driveLinks.id, linkId));
        await sealedOnNode(tx, link.nodeId, changeSeq);
        await rekeyDue(tx, [{ workspaceId, nodeId: link.nodeId }]);
        return { status: 'ok' as const, link: await managed(tx, linkId), changeSeq, document };
    });
}

/*
 * Ends the edit links whose end date has passed, as of that date, and marks their items as owed new
 * keys, for the next device that can change them. Nobody waits for this: one past its date is refused
 * by its date from that moment (linkOpens). A view link past its own stays, as it always has.
 *
 * All there are, `batch` at a time. A workspace that is busy, or fails, is left for the next run, and
 * the others don't wait for it; what failed is thrown once they are done.
 */
export async function endExpiredEditLinks({
    batch = 500,
    signal,
}: { batch?: number; signal?: AbortSignal } = {}) {
    let ended = 0;
    const left = new Map<string, unknown>();
    for (let full = true; full && !signal?.aborted;) {
        const due = await db
            .select({ id: driveLinks.id, workspaceId: driveLinks.workspaceId })
            .from(driveLinks)
            .where(and(past(), notInArray(driveLinks.workspaceId, [...left.keys()])))
            .orderBy(driveLinks.expiresAt)
            .limit(batch);
        full = due.length === batch;
        for (const workspaceId of new Set(due.map((link) => link.workspaceId))) {
            if (signal?.aborted) break;
            const ids = due.filter((l) => l.workspaceId === workspaceId).map((l) => l.id);
            try {
                ended += await endExpiredIn(workspaceId, ids);
            } catch (error) {
                left.set(workspaceId, error);
            }
        }
    }
    const failed = [...left.values()].find((error) => !(error instanceof BatchBusyError));
    if (failed) throw failed;
    return { ended, busy: left.size };
}
const endExpiredIn = (workspaceId: string, ids: string[]) =>
    inBatch(async (tx) => {
        // The workspace before its links, as whoever turns one off takes them.
        if (!(await lockForRevocation(tx, workspaceId))) return 0;
        const rows = await tx
            .update(driveLinks)
            .set({ revokedAt: sql`${driveLinks.expiresAt}` })
            .where(and(inArray(driveLinks.id, ids), past()))
            .returning({ nodeId: driveLinks.nodeId });
        await rekeyDue(
            tx,
            [...new Set(rows.map((row) => row.nodeId))].map((nodeId) => ({ workspaceId, nodeId })),
        );
        return rows.length;
    });
const past = () =>
    and(
        eq(driveLinks.role, 'editor'),
        isNull(driveLinks.revokedAt),
        lte(driveLinks.expiresAt, new Date()),
    );

/* ------------------------------------------------------------------------- */
/* Whoever has the link, and whoever reads what it wrote                      */
/* ------------------------------------------------------------------------- */

/*
 * The edit link a token or a ticket names, while it lets anybody edit: it is live and open (linkOpens),
 * its item is there and outside the Trash, and in My files the owner's account isn't suspended. Null for
 * anything else, and nothing says which.
 *
 * A write asks this again inside its own transaction, with the ticket's generation, after the
 * workspace's lock: a ticket is proof of what was so when it was made.
 */
export async function editLinkOpen(
    tx: Tx,
    which: { tokenHash: Buffer } | { linkId: string; generation: number },
) {
    const [link] = await tx
        .select({
            id: driveLinks.id,
            workspaceId: driveLinks.workspaceId,
            nodeId: driveLinks.nodeId,
            generation: driveLinks.generation,
            keyEpoch: driveLinks.keyEpoch,
            spaceLimit: driveLinks.spaceLimit,
            signingPublicKey: driveLinkGenerations.signingPublicKey,
            mlDsaPublicKey: driveLinkGenerations.mlDsaPublicKey,
        })
        .from(driveLinks)
        .innerJoin(driveNodes, eq(driveNodes.id, driveLinks.nodeId))
        .innerJoin(workspaces, eq(workspaces.id, driveLinks.workspaceId))
        .innerJoin(
            driveLinkGenerations,
            and(
                eq(driveLinkGenerations.linkId, driveLinks.id),
                eq(driveLinkGenerations.generation, driveLinks.generation),
            ),
        )
        .leftJoin(users, eq(users.id, driveLinks.granterUserId))
        .where(
            and(
                'tokenHash' in which
                    ? eq(driveLinks.tokenHash, which.tokenHash)
                    : and(
                          eq(driveLinks.id, which.linkId),
                          eq(driveLinks.generation, which.generation),
                      ),
                eq(driveLinks.role, 'editor'),
                isNull(driveLinkGenerations.endedAt),
                linkOpens(),
                // A family's goes on without its maker.
                or(
                    eq(workspaces.ownerKind, 'group'),
                    and(eq(users.id, driveLinks.granterUserId), isNull(users.suspendedAt)),
                ),
            ),
        );
    if (!link) return null;
    const chain = await walk(tx, link.nodeId);
    return !chain || chain.purged || chain.trashed ? null : link;
}
export const resolveEditLink = (which: Parameters<typeof editLinkOpen>[1]) =>
    db.transaction((tx) => editLinkOpen(tx, which));

/*
 * The public keys of some generations of a workspace's links, and who vouches for them, for whoever
 * reads what they wrote. `lastKeyEpoch`: the last key of the linked item the generation went with, so
 * far for one that goes on. One this workspace has none of is left out.
 */
export async function linkKeysFor(
    workspaceId: string,
    asked: readonly { linkId: string; generation: number }[],
) {
    if (!asked.length) return [];
    return db
        .select({
            linkId: driveLinkGenerations.linkId,
            generation: driveLinkGenerations.generation,
            nodeId: driveLinkGenerations.nodeId,
            signingPublicKey: driveLinkGenerations.signingPublicKey,
            mlDsaPublicKey: driveLinkGenerations.mlDsaPublicKey,
            granterUserId: driveLinkGenerations.granterUserId,
            word: driveLinkGenerations.word,
            wordKeyEpoch: driveLinkGenerations.wordKeyEpoch,
            wordKeyVersion: driveLinkGenerations.wordKeyVersion,
            record: driveLinkGenerations.record,
            recordSignature: driveLinkGenerations.recordSignature,
            recordMlDsaKey: driveLinkGenerations.recordMlDsaKey,
            lastKeyEpoch: sql<
                number | null
            >`coalesce(${driveLinkGenerations.lastKeyEpoch}, ${driveLinks.keyEpoch})`,
        })
        .from(driveLinkGenerations)
        .leftJoin(
            driveLinks,
            and(
                eq(driveLinks.id, driveLinkGenerations.linkId),
                eq(driveLinks.generation, driveLinkGenerations.generation),
            ),
        )
        .where(
            and(
                eq(driveLinkGenerations.workspaceId, workspaceId),
                or(
                    ...asked.map((one) =>
                        and(
                            eq(driveLinkGenerations.linkId, one.linkId),
                            eq(driveLinkGenerations.generation, one.generation),
                        ),
                    ),
                ),
            ),
        );
}
