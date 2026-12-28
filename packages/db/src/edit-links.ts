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
    someonePaused,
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
 * 18): making one, giving one new keys, turning one back into a view link, sealing one again, what a
 * manager chooses for one after somebody went, and what a visitor and a reader ask of one. Turning one
 * off, its end date and its note are every link's (drive.ts).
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
        if (named !== (await linkKeysDigest(publicKeys(keys), at))) return null;
        return {
            granterUserId: userId,
            record: record.statement,
            recordSignature: record.signature,
            recordMlDsaKey: record.mlDsaKey,
        };
    }
    if (family) return null;
    const word = await checkedWord(tx, at, userId, keys, voucher.word);
    return word && { granterUserId: userId, ...word };
}
/* `userId`'s word for a generation's keys as its row keeps it, or null if it isn't theirs for just these. */
export async function checkedWord(
    tx: Tx,
    at: LinkGeneration & { nodeId: string; keyEpoch: number },
    userId: string,
    keys: LinkKeys,
    word: Buffer,
) {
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
        publicKeys(keys),
    );
    const said = await verifyHybridV3(statement, new Uint8Array(word), {
        signingPublicKey: new Uint8Array(identity.signingPublicKey),
        mlDsaPublicKey: new Uint8Array(identity.mlDsaPublicKey),
    });
    return said ? { word, wordKeyEpoch: at.keyEpoch, wordKeyVersion: identity.keyVersion } : null;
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
            choice: driveLinks.choice,
            choiceSince: driveLinks.choiceSince,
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
 *
 * It is also the answer to what a departure left owed (oweLinkChoices). Until that is given, a view link
 * can't start to edit at the address somebody took with them.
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
        if (wasView && link.choice && !input.tokenHash)
            return {
                status: 'choice-owed' as const,
                choice: link.choice,
                since: link.choiceSince!,
            };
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
                ...(input.tokenHash
                    ? { tokenHash: input.tokenHash, choice: null, choiceSince: null }
                    : {}),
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
 * A manager keeps a family's link as it is, though somebody who knows its address went: it signs
 * nothing, and the server lets people edit through it again. `since` is the choice they were shown. If
 * somebody else has gone meanwhile, it is another, and they are asked again. A view link can be kept too,
 * before it starts to edit, unless it is an 'old' one: that takes a new address.
 */
export async function keepLink(input: {
    workspaceId: string;
    linkId: string;
    userId: string;
    since: Date;
}) {
    const { workspaceId, linkId, userId, since } = input;
    return db.transaction(async (tx) => {
        await lockWorkspace(tx, workspaceId, userId);
        const [workspace] = await tx
            .select({ groupId: workspaces.groupId })
            .from(workspaces)
            .where(eq(workspaces.id, workspaceId));
        const [link] = await tx
            .select({
                nodeId: driveLinks.nodeId,
                choice: driveLinks.choice,
                since: driveLinks.choiceSince,
                ended: past(),
            })
            .from(driveLinks)
            .where(
                and(
                    eq(driveLinks.id, linkId),
                    eq(driveLinks.workspaceId, workspaceId),
                    isNull(driveLinks.revokedAt),
                ),
            )
            .for('update');
        if (!workspace!.groupId || !link || link.ended) return { status: 'not-found' as const };
        if (!(await isManager(tx, workspace!.groupId, userId)))
            return { status: 'forbidden' as const };
        // It kept the key that whoever went has: nobody is to write under that.
        if (await inFrozen(tx, link.nodeId)) return { status: 'frozen' as const };
        if (link.since?.getTime() !== since.getTime()) return { status: 'stale' as const };
        // Nobody knows who has the address, so there is nothing for a manager to go by.
        if (link.choice === 'old')
            return { status: 'choice-owed' as const, choice: link.choice, since };
        await tx
            .update(driveLinks)
            .set({ choice: null, choiceSince: null })
            .where(eq(driveLinks.id, linkId));
        return { status: 'ok' as const, link: await managed(tx, linkId) };
    });
}

/* What opens a link again, sealed for the present keys, and in My files the maker's word for them. */
export type Resealed = {
    /* The item's present key, sealed for the link: only for one a key change left behind. */
    linkEnvelope: Buffer | null;
    /* In My files. */
    word: Buffer | null;
    /* `keyVersion`: of the folder's key it is under, in a family folder. */
    writerRecord: { envelope: Buffer; keyVersion: number | null } | null;
};
type Reseals = {
    id: string;
    generation: number;
    nodeId: string;
    /* The key of the item the link is to go with, and whether it goes with another now. */
    keyEpoch: number;
    behind: boolean;
};
/*
 * Seals a link again, for the generation it is at and no other: the same link, item and public keys, so
 * whatever it wrote reads as before. Nothing goes in under an older key than the present one: the word is
 * by the maker's present keys for the item's present one, the record under the folder's present one.
 *
 * One a key change left behind (linkOpens) takes both what is sealed for it and, in My files, the word
 * for the item's new key, or neither. One that wasn't takes no new envelope. False if any of it isn't so,
 * with nothing written.
 *
 * The server can't tell whether what is sealed opens. A false record stops nobody from reading what the
 * link wrote. It keeps the link from being carried along, until somebody seals a right one in its place.
 */
export async function resealIn(
    tx: Tx,
    workspaceId: string,
    userId: string,
    link: Reseals,
    { linkEnvelope, word, writerRecord }: Resealed,
) {
    if (link.behind !== (linkEnvelope !== null)) return false;
    if (!linkEnvelope && !word && !writerRecord) return false;
    const [folder] = await tx
        .select({ groupId: workspaces.groupId, keyVersion: workspaces.workspaceKeyVersion })
        .from(workspaces)
        .where(eq(workspaces.id, workspaceId));
    const personal = folder!.groupId === null;
    if (personal ? link.behind && !word : word) return false;
    if (writerRecord && writerRecord.keyVersion !== (personal ? null : folder!.keyVersion))
        return false;
    const generation = and(
        eq(driveLinkGenerations.linkId, link.id),
        eq(driveLinkGenerations.generation, link.generation),
        isNull(driveLinkGenerations.endedAt),
    );
    if (word) {
        const [keys] = await tx
            .select({
                signingPublicKey: driveLinkGenerations.signingPublicKey,
                mlDsaPublicKey: driveLinkGenerations.mlDsaPublicKey,
                granterUserId: driveLinkGenerations.granterUserId,
            })
            .from(driveLinkGenerations)
            .where(generation);
        if (keys?.granterUserId !== userId) return false;
        const { nodeId, keyEpoch } = link;
        const at = { workspaceId, linkId: link.id, generation: link.generation, nodeId, keyEpoch };
        const said = await checkedWord(tx, at, userId, keys, word);
        if (!said) return false;
        await tx.update(driveLinkGenerations).set(said).where(generation);
    }
    // The word alone is all on the generation's row.
    if (linkEnvelope || writerRecord)
        await tx
            .update(driveLinks)
            .set({
                ...(linkEnvelope
                    ? {
                          linkEnvelope,
                          secretEnvelope: null,
                          keyEpoch: link.keyEpoch,
                          kdfVersion: LINK_KDF_VERSION,
                      }
                    : {}),
                ...(writerRecord
                    ? {
                          writerRecord: writerRecord.envelope,
                          writerRecordKeyVersion: writerRecord.keyVersion,
                      }
                    : {}),
            })
            .where(eq(driveLinks.id, link.id));
    return true;
}

/*
 * The same outside a key change: resuming a link one left behind, sealing its record under the folder's
 * present key, or saying the maker's word again. In a family folder any active member's device does it,
 * whoever made the link and whatever the sharing setting: it shares nothing that wasn't.
 */
export async function sealEditLink(
    input: Resealed & {
        workspaceId: string;
        linkId: string;
        userId: string;
        generation: number;
        /* The item's present one, for which all of it was made. */
        keyEpoch: number;
    },
) {
    const { workspaceId, linkId, userId } = input;
    return transactionKeeping(['ok'], async (tx) => {
        const changeSeq = await nextChangeSeq(tx, workspaceId, userId);
        const [link] = await tx
            .select({
                id: driveLinks.id,
                nodeId: driveLinks.nodeId,
                generation: driveLinks.generation,
                keyEpoch: driveLinks.keyEpoch,
                ended: past(),
            })
            .from(driveLinks)
            .where(
                and(
                    eq(driveLinks.id, linkId),
                    eq(driveLinks.workspaceId, workspaceId),
                    eq(driveLinks.role, 'editor'),
                    isNull(driveLinks.revokedAt),
                ),
            )
            .for('update');
        const chain = link && !link.ended ? await walk(tx, link.nodeId) : null;
        if (!link || !chain || chain.purged) return { status: 'not-found' as const };
        if (await inFrozen(tx, link.nodeId)) return { status: 'frozen' as const };
        const behind = link.keyEpoch !== input.keyEpoch;
        if (
            link.generation !== input.generation ||
            chain.node.key_epoch !== input.keyEpoch ||
            // Somebody else has resumed it since.
            (!behind && input.linkEnvelope)
        )
            return { status: 'stale' as const };
        const at = { ...link, keyEpoch: input.keyEpoch, behind };
        if (!(await resealIn(tx, workspaceId, userId, at, input)))
            return { status: 'invalid' as const };
        await sealedOnNode(tx, link.nodeId, changeSeq);
        return {
            status: 'ok' as const,
            link: await managed(tx, linkId),
            changeSeq,
            document: null,
        };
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
    sql<boolean>`${and(
        eq(driveLinks.role, 'editor'),
        isNull(driveLinks.revokedAt),
        lte(driveLinks.expiresAt, new Date()),
    )}`;

/* ------------------------------------------------------------------------- */
/* Whoever has the link, and whoever reads what it wrote                      */
/* ------------------------------------------------------------------------- */

/*
 * The edit link a token or a ticket names, and whether it lets anybody edit now. Null where a view link
 * would open nothing either: it has ended or is under an old key (linkOpens), its item is in the Trash or
 * gone, or in My files the owner's account is suspended.
 *
 * One that only shows for now: in a family, while somebody is paused, or until a manager has chosen for it
 * after a removal. In My files, until its maker's word is for the item's present key and by their own
 * present keys, since what it wrote would read as nobody's: their device says it again (sealEditLink).
 */
export async function findEditLink(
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
            edits: sql<boolean>`case when ${workspaces.ownerKind} = 'group'
                then ${driveLinks.choice} is distinct from 'removed' and not ${someonePaused(driveLinks.workspaceId)}
                else ${driveLinkGenerations.wordKeyEpoch} is not distinct from ${driveLinks.keyEpoch}
                    and ${driveLinkGenerations.wordKeyVersion} is not distinct from ${accountIdentities.keyVersion} end`,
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
        .leftJoin(accountIdentities, eq(accountIdentities.userId, driveLinks.granterUserId))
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
/*
 * The link, while it lets people edit. A write asks this again inside its own transaction, with the
 * ticket's generation, after the workspace's lock: a ticket is proof of what was so when it was made.
 */
export async function editLinkOpen(tx: Tx, which: Parameters<typeof findEditLink>[1]) {
    const link = await findEditLink(tx, which);
    return link?.edits ? link : null;
}
export const resolveEditLink = (which: Parameters<typeof findEditLink>[1]) =>
    db.transaction((tx) => findEditLink(tx, which));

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
