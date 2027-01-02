import { createHash } from 'node:crypto';
import {
    authRepository,
    driveRepository,
    editLinksRepository,
    halvesRepository,
    keyedHash,
    madeFor,
    reportsRepository,
    RequestHalves,
    rotationsRepository,
    uploadPartsRepository,
    type IdKind,
    type NameBefore,
    type NodeRow,
    type PastPage,
    type UploadRow,
    type VersionRow,
} from '@hushos/db';
import {
    familySharesRepository,
    formerWritersRepository,
    keptRepository,
    restoreRepository,
    versionTimeRepository,
    type waitingRepository,
} from '@hushos/db';
import type { PartCheck } from '@hushos/db/schema';
import { log, sanitizeFailure } from '@hushos/logging';
import {
    documentPadStep,
    METADATA_PAD_STEP,
    paddedLength,
    partLength,
    validObjectSize,
} from '@hushos/crypto/drive';
import { base64urlLength, SIZES } from '@hushos/crypto/sizes';
import { SIGNED_CONTENT_SUITE } from '@hushos/crypto/content-v4';
import type {
    RecordWriters,
    HashedPart,
    HistoryPage,
    ResealedLink,
    KeptConfirmation,
    KeptPage,
    LookPage,
    ReplacedPage,
    MadeNode,
    MoveOf,
    NameBeforeView,
    RestoreVersionRefusal,
    ShareRecordView,
    SignatureHalves,
    UploadRefusedView,
    UploadState,
    ShorterTimeView,
    VersionTimeView,
} from './api';
import { addressesOf } from './addresses';
import { objectKey, primaryStore } from './storage';
import { lacksPart, missingParts, wholeParts } from './stored-parts';
import { openedFor, partHeaders } from './part-check';
import { partCheck } from './part-check-watch';
import { groupsEnv } from '@hushos/env/groups';
import { identityV3 } from '@hushos/env/identity-v3';
import { storageEnv } from '@hushos/env/storage';
import { versionsEnv } from '@hushos/env/versions';
import {
    ANCESTOR_WALK_CAP,
    CHUNK_SIZE,
    CHUNK_TAG_BYTES,
    CONTENT_SUITE,
    DOWNLOAD_URL_TTL_SECONDS,
    DRIVE_ENVELOPE_SUITE,
    DRIVE_PROTOCOL_VERSION,
    KEY_ENVELOPE_BYTES,
    MAX_DEPTH,
    KEPT_CONFIRMS_PER_MINUTE,
    KEPT_READS_PER_MINUTE,
    MAX_FOLDER_BATCH,
    MAX_KEPT_CONFIRM,
    MAX_TRASH_BATCH,
    MAX_PART_URLS_PER_REQUEST,
    MAX_PARTS,
    RETIRED_SHARE_ENVELOPE_BYTES,
    MAX_SHARE_ENVELOPE_BYTES,
    SHARE_ENVELOPE_LENGTHS,
    THUMBNAIL_BATCH,
    THUMBNAIL_MAX_BYTES,
    VERSION_ENVELOPE_BYTES,
    DOCUMENT_ENVELOPE_MAX_BYTES,
    METADATA_MAX_BYTES,
    NAME_MAX_CODE_POINTS,
    PART_URL_TTL_SECONDS,
    QUEUED_PART_URL_TTL_SECONDS,
    QUEUED_UPLOAD_TTL_HOURS,
    BATCH_PART_URLS,
    MAX_BATCH_PARTS,
    MAX_UPLOAD_BATCH,
    UPLOAD_BATCHES_PER_MINUTE,
    SHARE_URL_TTL_SECONDS,
    TOMBSTONE_DAYS,
    TRASH_RETENTION_DAYS,
    TRASH_BATCHES_PER_MINUTE,
    UPLOAD_MOST_HOURS,
    UPLOAD_TTL_HOURS,
    DOCUMENT_KINDS,
    WORKSPACE_DOCUMENT_BYTES,
    WORKSPACE_DOCUMENT_KINDS,
    FAMILY_DOCUMENT_KINDS,
    PERSONAL_DOCUMENT_KINDS,
    MAX_COPIES_CHECK,
    COPIES_CHECKS_PER_MINUTE,
    MAX_MOVE_OUT_CHECK,
    MOVE_OUT_CHECKS_PER_MINUTE,
    MAX_WRITER_RECORDS,
    WRITERS_PER_MINUTE,
    FORMER_WRITERS_PER_MINUTE,
    type Capabilities,
    type DriveErrorCode,
    type VersionTime,
} from './protocol';

/*
 * The Drive domain. Functions take a user id and plain values, never a request,
 * and return wire-shaped views; failures are DriveErrors with a code a client can
 * act on and a message a person can read. Authorization is membership of the
 * workspace; the repository refuses a node that lives elsewhere as not found.
 */

export class DriveError extends Error {
    constructor(
        readonly code: DriveErrorCode | 'unavailable',
        message: string,
        readonly status: 400 | 402 | 403 | 404 | 409 | 410 | 413 | 423 | 426 | 429 | 503 = 400,
        readonly data?: unknown,
    ) {
        super(message);
        this.name = 'DriveError';
    }
}

export { ANCESTOR_WALK_CAP };

export function capabilities(): Capabilities {
    return {
        protocolVersion: DRIVE_PROTOCOL_VERSION,
        contentSuites: identityV3.files ? [CONTENT_SUITE, SIGNED_CONTENT_SUITE] : [CONTENT_SUITE],
        envelopeSuites: [DRIVE_ENVELOPE_SUITE],
        chunkSize: CHUNK_SIZE,
        maxFileBytes: storageEnv.DRIVE_MAX_FILE_BYTES.toString(),
        maxDepth: MAX_DEPTH,
        nameMaxCodePoints: NAME_MAX_CODE_POINTS,
        tombstoneDays: TOMBSTONE_DAYS,
        trashRetentionDays: TRASH_RETENTION_DAYS,
        // Whether this server serves groups (GROUPS_ENABLED): a client offers families only then.
        groups: groupsEnv.GROUPS_ENABLED,
        // The larger keys and the signed form of files (docs/identity-v3-design.md 8): said only when on.
        ...(identityV3.identity ? { identityV3: true as const } : {}),
        ...(storageEnv.DRIVE_ADD_LINKS_ENABLED ? { addLinks: true as const } : {}),
        ...(storageEnv.DRIVE_EDIT_LINKS_ENABLED ? { editLinks: true as const } : {}),
        ...(storageEnv.PHOTOS_ENABLED ? { photos: true as const } : {}),
        ...(versionsEnv.DRIVE_KEEP_VERSIONS_ENABLED ? { keepVersions: true as const } : {}),
        ...(identityV3.files && partCheck().known() === 'md5' ? { partMd5: true as const } : {}),
    };
}

/* Wire shapes: envelopes as Base64url, byte counts as decimal strings, dates as ISO. */
/*
 * Who wrote a record: the account id alone. A client names a signer from its
 * own pins or says it has not checked them; the signature is what it checks.
 */
export type Signer = { id: string };
export type VersionView = {
    id: string;
    objectId: string;
    contentKeyEnvelope: string;
    status: 'pending' | 'ready' | 'purged';
    objectStatus: 'pending' | 'ready' | 'missing';
    contentSuite: number;
    /* Suite 4 only: the root over the stored file that its writer signed, as the server says it. */
    contentRoot?: string;
    chunkSize: number;
    chunkCount: number;
    contentNonce: string;
    /* Suite 1 only; null under suite 2, where the envelope carries it. */
    plaintextSize: string | null;
    ciphertextSize: string;
    /*
     * When its upload began: the file's own `createdAt` for the version it was made with. Not in
     * a report's snapshot.
     */
    createdAt?: string;
    readyAt: string | null;
    /* The account that sealed the content-key envelope and its Ed25519 signature; null before signatures. */
    signer: Signer | null;
    signature: string | null;
    /* What a rotation kept of the version's writer, and the re-keyer's signature; null if none did. */
    rekey: RekeyView | null;
    /* A rotation dropped the version's kept origin: who the server says dropped it. */
    originDropped: DroppedView | null;
    /* A key change carried its envelope as it was: it doesn't open, and no reader tries. */
    unopened?: true;
    byLink?: true;
};
/*
 * A rotation dropped the record's kept origin: who the server says dropped it.
 * Unsigned, like every column the server serves: a reader names the dropper
 * only where a signature it checked agrees, and never names the dropped
 * origin's writer, which the server keeps as evidence only.
 */
export type DroppedView = { by: Signer };
/*
 * A re-keyed record (docs/integrity-design.md, "Re-keyed records"): the
 * envelope its writer signed, that writer and their signature, the key that
 * opens that envelope alone (wrapped under the node key at the node's epoch),
 * and the re-keyer's signature over the binding. The re-keyer is the record's
 * signer: whoever sealed the current envelope.
 */
export type RekeyView = {
    origin: { envelope: string; signer: Signer | null; signature: string; keyEnvelope: string };
    signature: string;
};
/* A sealed workspace document as it travels: kind, version, Base64url bytes. */
export type DocumentView = {
    kind: string;
    version: number;
    envelope: string;
    updatedAt: string;
    envelopeSuite: number;
};

export type NodeView = {
    id: string;
    workspaceId: string;
    parentId: string | null;
    kind: 'folder' | 'file';
    keyEpoch: number;
    parentKeyEpoch: number;
    keyEnvelope: string;
    prevKeyEnvelope: string | null;
    prevKeyEpoch: number | null;
    prevParentKeyEpoch: number | null;
    metadataVersion: number;
    metadataEnvelope: string;
    currentVersion: VersionView | null;
    trashedAt: string | null;
    changeSeq: number | null;
    createdAt: string;
    updatedAt: string;
    /* How the key and metadata envelopes are sealed; every row is suite 1 today. */
    envelopeSuite: number;
    /* The account that wrote the metadata envelope and its Ed25519 signature; null before signatures. */
    metadataSigner: Signer | null;
    metadataSignature: string | null;
    /* What a rotation kept of the metadata's writer; null if none did. */
    metadataRekey: RekeyView | null;
    metadataOriginDropped: DroppedView | null;
    /* The same of its name. */
    metadataUnopened?: true;
    /* Nothing opened its key as the keys around it changed (isFrozen). A member's alone to see. */
    frozen?: true;
};
/* There since who dropped it is known. Whose it was isn't always: a link has no account to name. */
function droppedView(by: string | null): DroppedView | null {
    return by ? { by: { id: by } } : null;
}

/* A record's origin columns as served, or null when no rotation kept one. */
function rekeyView(origin: {
    envelope: Buffer | null;
    keyEnvelope: Buffer | null;
    signerId: string | null;
    signature: Buffer | null;
    rekeySignature: Buffer | null;
}): RekeyView | null {
    if (!origin.envelope || !origin.keyEnvelope || !origin.signature || !origin.rekeySignature)
        return null;
    return {
        origin: {
            envelope: b64(origin.envelope),
            signer: signerOf(origin.signerId),
            signature: b64(origin.signature),
            keyEnvelope: b64(origin.keyEnvelope),
        },
        signature: b64(origin.rekeySignature),
    };
}
function versionRekey(version: {
    originEnvelope: Buffer | null;
    originKeyEnvelope: Buffer | null;
    originSignerId: string | null;
    originSignature: Buffer | null;
    rekeySignature: Buffer | null;
}) {
    return rekeyView({
        envelope: version.originEnvelope,
        keyEnvelope: version.originKeyEnvelope,
        signerId: version.originSignerId,
        signature: version.originSignature,
        rekeySignature: version.rekeySignature,
    });
}
function signerOf(id: string | null): Signer | null {
    return id ? { id } : null;
}

export function b64(buffer: Buffer | Uint8Array) {
    return Buffer.from(buffer).toString('base64url');
}
/* Said of a file in suite 4 and of no other: the released apps read the rest as they always were. */
export const rootView = (root: Buffer | null) => (root ? { contentRoot: b64(root) } : {});
function versionView(version: VersionRow | null | undefined): VersionView | null {
    if (!version || !version.contentKeyEnvelope) return null;
    return {
        id: version.id,
        objectId: version.objectId,
        contentKeyEnvelope: b64(version.contentKeyEnvelope),
        status: version.status,
        objectStatus: version.objectStatus,
        contentSuite: version.contentSuite,
        ...rootView(version.contentRoot),
        chunkSize: version.chunkSize,
        chunkCount: version.chunkCount,
        contentNonce: b64(version.contentNonce),
        plaintextSize: version.plaintextSize?.toString() ?? null,
        ciphertextSize: version.ciphertextSize.toString(),
        createdAt: version.createdAt.toISOString(),
        readyAt: version.readyAt?.toISOString() ?? null,
        signer: version.signer,
        signature: version.signature ? b64(version.signature) : null,
        rekey: versionRekey(version),
        originDropped: droppedView(version.originDroppedBy),
        ...(version.unopened ? { unopened: true as const } : {}),
        ...(version.writerLink ? { byLink: true as const } : {}),
    };
}
export function nodeView(node: NodeRow & { currentVersion?: VersionRow | null }): NodeView {
    // Clients compare this whole sentence (iPhone's Files): keep it.
    if (!node.keyEnvelope || !node.metadataEnvelope)
        throw new DriveError('not-found', 'This item no longer exists.', 404);
    return {
        id: node.id,
        workspaceId: node.workspaceId,
        parentId: node.parentId,
        kind: node.kind,
        keyEpoch: node.keyEpoch,
        parentKeyEpoch: node.parentKeyEpoch,
        keyEnvelope: b64(node.keyEnvelope),
        prevKeyEnvelope: node.prevKeyEnvelope ? b64(node.prevKeyEnvelope) : null,
        prevKeyEpoch: node.prevKeyEpoch,
        prevParentKeyEpoch: node.prevParentKeyEpoch,
        metadataVersion: node.metadataVersion,
        metadataEnvelope: b64(node.metadataEnvelope),
        currentVersion: versionView(node.currentVersion),
        trashedAt: node.trashedAt?.toISOString() ?? null,
        changeSeq: node.changeSeq,
        createdAt: node.createdAt.toISOString(),
        updatedAt: node.updatedAt.toISOString(),
        envelopeSuite: node.envelopeSuite,
        metadataSigner: node.metadataSigner,
        metadataSignature: node.metadataSignature ? b64(node.metadataSignature) : null,
        metadataRekey: rekeyView({
            envelope: node.metadataOriginEnvelope,
            keyEnvelope: node.metadataOriginKeyEnvelope,
            signerId: node.metadataOriginSignerId,
            signature: node.metadataOriginSignature,
            rekeySignature: node.metadataRekeySignature,
        }),
        metadataOriginDropped: droppedView(node.metadataOriginDroppedBy),
        ...(node.metadataUnopened ? { metadataUnopened: true as const } : {}),
        ...(node.frozen ? { frozen: true as const } : {}),
    };
}

/*
 * A node as anyone but a member of its workspace sees it: without the owner's
 * change sequence, which would let a grantee count the owner's changes
 * elsewhere in the drive by watching it climb. Nor is it told that an item was set aside as the keys
 * around it changed.
 */
export function granteeView({ frozen: _frozen, ...node }: NodeView): NodeView {
    return { ...node, changeSeq: null };
}

/* Base64url in, Buffer out, with the exact or maximum length the column allows. */
export function decodeEnvelope(value: string, exact?: number, max?: number) {
    if (!/^[A-Za-z0-9_-]+$/.test(value)) throw new DriveError('invalid', 'Invalid envelope.');
    const bytes = Buffer.from(value, 'base64url');
    if (
        bytes.toString('base64url') !== value ||
        (exact !== undefined && bytes.length !== exact) ||
        (max !== undefined && (bytes.length < 42 || bytes.length > max))
    )
        throw new DriveError('invalid', 'Invalid envelope.');
    return bytes;
}
export const keyEnvelope = (value: string) => decodeEnvelope(value, KEY_ENVELOPE_BYTES);
/*
 * An account's signature over a record, in version 1 or 2 (@hushos/crypto/record-signature); the repository
 * checks it against the writer's keys, and that it is of the version those keys sign.
 */
export function signature(value: string) {
    const bytes = decodeEnvelope(value);
    if (bytes.length !== SIZES.writerSignature[1] && bytes.length !== SIZES.writerSignature[2])
        throw new DriveError('invalid', 'Invalid envelope.');
    return bytes;
}
/* A request's lattice halves, read once: all it writes is looked up in the same ones. */
export function requestHalves(sent?: SignatureHalves) {
    if (!sent) return undefined;
    return new RequestHalves({
        batches: sent.batches.map(({ count, signature: over }) => ({
            count,
            signature: decodeEnvelope(over, SIZES.mlDsa[87].signature),
        })),
        records: sent.records.map(({ id, batch, index, path }) => ({
            id: decodeEnvelope(id, 32),
            batch,
            index,
            // None for a record alone in its batch.
            path: path ? decodeEnvelope(path) : Buffer.alloc(0),
        })),
    });
}
/* The halves of records the caller read, by the digests of their signatures. */
export async function signatureHalves(
    userId: string,
    workspaceId: string,
    ids: string[],
): Promise<SignatureHalves> {
    if (!(await driveRepository.canReadIn(userId, workspaceId))) throw noWorkspace();
    if (ids.length < 1 || ids.length > halvesRepository.HALVES_AT_ONCE)
        throw new DriveError('invalid', 'Too many signatures at once.');
    const found = await halvesRepository.signatureHalves(ids.map((id) => decodeEnvelope(id, 32)));
    const batches = [...new Map(found.map((half) => [b64(half.batchId), half] as const))];
    const at = new Map(batches.map(([id], index) => [id, index] as const));
    return {
        batches: batches.map(([, { count, signature: over }]) => ({ count, signature: b64(over) })),
        records: found.map(({ id, batchId, index, path }) => ({
            id: b64(id),
            batch: at.get(b64(batchId))!,
            index,
            path: b64(path),
        })),
    };
}
/*
 * Someone's public identity as a share, a rotation or a report shows it: all
 * four public keys and a version 2 identity's keys statement
 * (docs/identity-pq-design.md). Clients check the statement and the pin; a
 * version 1 identity, with no ML-DSA key, is trusted with nothing.
 */
function publicIdentity(i: {
    keyVersion: number;
    identityVersion: number;
    encryptionPublicKey: Buffer;
    signingPublicKey: Buffer;
    mlDsaPublicKey: Buffer | null;
    kemPublicKey: Buffer | null;
    keysSignature: Buffer | null;
}) {
    return {
        keyVersion: i.keyVersion,
        identityVersion:
            i.identityVersion === 3
                ? (3 as const)
                : i.identityVersion === 2
                  ? (2 as const)
                  : (1 as const),
        encryptionPublicKey: b64(i.encryptionPublicKey),
        signingPublicKey: b64(i.signingPublicKey),
        mlDsaPublicKey: i.mlDsaPublicKey ? b64(i.mlDsaPublicKey) : null,
        kemPublicKey: i.kemPublicKey ? b64(i.kemPublicKey) : null,
        keysSignature: i.keysSignature ? b64(i.keysSignature) : null,
    };
}
/*
 * The keys of whoever is named by records the caller can open (RecordWriters in api.ts): everybody but the caller, or
 * only those who are gone. Never asked by an account's id, which would tell anybody whether that account is still
 * there, and the server whose keys a device already has.
 */
export const recordWriters = (...asked: AskedWriters) =>
    writersOf(asked, `drive:writers:user:${asked[0]}`, WRITERS_PER_MINUTE, (records) =>
        formerWritersRepository.recordWriters(records),
    );
export const formerWriters = (...asked: AskedWriters) =>
    writersOf(
        asked,
        `drive:former-writers:user:${asked[0]}`,
        FORMER_WRITERS_PER_MINUTE,
        (records) => formerWritersRepository.formerWriters(records),
    );
type AskedWriters = [
    userId: string,
    workspaceId: string,
    records: { nodeIds: string[]; versionIds: string[] },
    /* Whether this server keeps past keys: a viewer is told of a file's present version alone then, as in listHistory. */
    pastKeys?: boolean,
];
async function writersOf(
    [userId, workspaceId, { nodeIds, versionIds }, pastKeys = false]: AskedWriters,
    limit: string,
    perMinute: number,
    find: (
        records: Parameters<typeof formerWritersRepository.recordWriters>[0],
    ) => ReturnType<typeof formerWritersRepository.recordWriters>,
): Promise<RecordWriters> {
    const asked = nodeIds.length + versionIds.length;
    if (asked < 1 || asked > MAX_WRITER_RECORDS)
        throw new DriveError(
            'invalid',
            `Ask about between 1 and ${MAX_WRITER_RECORDS} items at a time.`,
        );
    await limited(limit, perMinute, 60_000);
    if (!(await driveRepository.canReadIn(userId, workspaceId))) throw noWorkspace();
    const people = await find({ nodeIds, versionIds, userId, workspaceId, pastKeys });
    return {
        people: people.map(({ id, links, ...keys }) => ({ id, ...publicIdentity(keys), links })),
    };
}
/*
 * A share envelope as written now: suite 4 or 5, with the granter's hybrid signature; the
 * repository holds its form to the two people's keys. An older suite is a client that has not
 * updated, told so with 409; anything else is not a share envelope at all.
 */
function shareEnvelope(value: string) {
    const bytes = decodeEnvelope(value, undefined, MAX_SHARE_ENVELOPE_BYTES);
    if (RETIRED_SHARE_ENVELOPE_BYTES.includes(bytes.length))
        throw new DriveError('unsupported', 'Update HushOS to share.', 409);
    if (!SHARE_ENVELOPE_LENGTHS.includes(bytes.length))
        throw new DriveError('invalid', 'Invalid envelope.');
    return bytes;
}
/* A version envelope for an upload in a suite that is taken: the key sealed with the sizes. */
const versionEnvelope = (value: string, contentSuite = CONTENT_SUITE) =>
    decodeEnvelope(value, driveRepository.envelopeLengthFor(contentSuite));
/* One for an upload that was taken in either suite; the repository holds it to the upload's. */
const sealedVersion = (value: string) =>
    versionEnvelope(
        value,
        value.length === base64urlLength(SIZES.versionEnvelopeV4)
            ? SIGNED_CONTENT_SUITE
            : CONTENT_SUITE,
    );
/* A version envelope for an object of any suite; the repository holds it to the object's. */
const VERSION_ENVELOPE_LENGTHS: readonly number[] = [
    KEY_ENVELOPE_BYTES,
    VERSION_ENVELOPE_BYTES,
    SIZES.versionEnvelopeV4,
];
export function anyVersionEnvelope(value: string) {
    const bytes = decodeEnvelope(value, undefined, SIZES.versionEnvelopeV4);
    if (!VERSION_ENVELOPE_LENGTHS.includes(bytes.length))
        throw new DriveError('invalid', 'Invalid envelope.');
    return bytes;
}
/* The owner's sealed copy of a link's secret: 104 bytes before the password key was kept, 136 since. */
export function linkSecretEnvelope(value: string) {
    const bytes = decodeEnvelope(value, undefined, 136);
    if (bytes.length !== 104 && bytes.length !== 136)
        throw new DriveError('invalid', 'Invalid envelope.');
    return bytes;
}
/*
 * Sealed plaintext must arrive padded, as every client pads it (see
 * @hushos/crypto/drive): metadata to 256-byte steps, a document in steps that
 * grow with it. A client that skipped the padding would hand the server a
 * name's length or a document's exact size, so its write is refused.
 */
function paddedEnvelope(value: string, max: number, step: (length: number) => number) {
    const bytes = decodeEnvelope(value, undefined, max);
    const plaintext = bytes.length - 24 - 16;
    if (plaintext < 1 || plaintext % step(plaintext) !== 0)
        throw new DriveError('invalid', 'Invalid envelope: its contents must be padded.');
    return bytes;
}
const metadataEnvelope = (value: string) =>
    paddedEnvelope(value, 24 + 16 + METADATA_MAX_BYTES, () => METADATA_PAD_STEP);
export const documentEnvelope = (value: string) =>
    paddedEnvelope(value, DOCUMENT_ENVELOPE_MAX_BYTES, documentPadStep);
const DOCUMENT_KIND = /^[a-z][a-z0-9-]{0,31}$/;

/* An input as a request brings it: a seed it left out is refused as a wrong one is, below. */
export type Unproven<T, Seed extends keyof T> = Omit<T, Seed> & { [K in Seed]?: T[K] };

/*
 * Every id a client makes comes with the seed it was derived from, and the
 * server derives it again with the kind and the workspace of the request
 * before anything that could depend on whether the id exists. A missing seed,
 * a wrong one and an id made for another workspace get the one answer, so a
 * create cannot be used to ask whether an id is in use anywhere: nobody can
 * find a seed that derives someone else's id, and a 409 can only follow a
 * client replaying its own seed in its own workspace.
 */
export const ID_NOT_MADE_HERE = 'This id was not made for this workspace.';
export function requireMadeFor(
    workspaceId: string,
    ids: { kind: IdKind; id: string; seed: string | undefined }[],
) {
    for (const { kind, id, seed } of ids)
        if (!madeFor(kind, workspaceId, id, seed))
            throw new DriveError('invalid', ID_NOT_MADE_HERE);
}

const noWorkspace = () => new DriveError('not-found', 'This workspace does not exist.', 404);
export async function requireMember(userId: string, workspaceId: string) {
    if (!(await driveRepository.isMember(userId, workspaceId))) throw noWorkspace();
}

/*
 * Authorization is the walk: a member owns the workspace; anyone else holds
 * the role of the nearest live share above the node, or nothing, which is the
 * same 404 as a node that does not exist. Too low a role is a 403, since the
 * caller can already see the node.
 */
type Access = NonNullable<Awaited<ReturnType<typeof driveRepository.authorize>>>;
export const forbidden = (message = 'You do not have permission to do that here.') =>
    new DriveError('forbidden', message, 403);
export async function requireAccess(
    userId: string,
    workspaceId: string,
    nodeId: string,
    needed: driveRepository.Role,
): Promise<Access> {
    const access = await driveRepository.authorize(userId, workspaceId, nodeId);
    // Clients compare this whole sentence (iPhone's Files): keep it.
    if (!access) throw new DriveError('not-found', 'This item no longer exists.', 404);
    if (!driveRepository.atLeast(access.role, needed)) throw forbidden();
    return access;
}
async function requireVersionAccess(
    userId: string,
    workspaceId: string,
    versionId: string,
    needed: driveRepository.Role,
) {
    const access = await driveRepository.authorizeVersion(userId, workspaceId, versionId);
    if (!access) throw new DriveError('not-found', 'This version no longer exists.', 404);
    if (!driveRepository.atLeast(access.role, needed)) throw forbidden();
    return access;
}
async function requireUploadAccess(userId: string, workspaceId: string, uploadId: string) {
    const access = await driveRepository.authorizeUpload(userId, workspaceId, uploadId);
    if (!access) throw new DriveError('not-found', 'This upload no longer exists.', 404);
    if (!driveRepository.atLeast(access.role, 'editor')) throw forbidden();
    return access;
}
/*
 * Editors of a shared folder need epochs in its owner's workspace for the nodes they create.
 * Whether the caller is a member, or an editor through a share, who is told less.
 */
async function requireEpochs(userId: string, workspaceId: string) {
    if (await driveRepository.isMember(userId, workspaceId)) return 'member' as const;
    if (await driveRepository.hasEditorShare(userId, workspaceId)) return 'editor' as const;
    throw noWorkspace();
}
/*
 * The versions among `ids` the caller may read, and how long their URLs live:
 * all of them for an hour for a member; by the walk, for fifteen minutes, for
 * anyone else, since a revoked grantee must not keep a long-lived URL.
 */
async function readableVersions(userId: string, workspaceId: string, ids: string[]) {
    if (await driveRepository.isMember(userId, workspaceId))
        return { ids, ttl: DOWNLOAD_URL_TTL_SECONDS };
    return {
        ids: [...(await driveRepository.authorizeVersions(userId, workspaceId, ids))],
        ttl: SHARE_URL_TTL_SECONDS,
    };
}

/* How a node goes back to whoever reached it: as a grantee through a share, or as a member. */
const viewFor = (access: { shareId: string | null }) =>
    access.shareId ? (row: NodeRow) => granteeView(nodeView(row)) : nodeView;

/*
 * Nobody but a member is told an item's change number, which counts the owner's changes elsewhere,
 * so nobody else may name one either: refusals would tell them where it stands.
 */
function requireOwnNumber(access: { shareId: string | null }, changeSeq: number | undefined) {
    if (changeSeq !== undefined && access.shareId !== null)
        throw new DriveError('invalid', 'Only the owner can name a change number here.');
}

/* Other people's moves and renames have left as much for the owner's device to check as they may (MAX_KEPT_BY_OTHERS). */
const ownerFirst = () =>
    new DriveError(
        'owner-first',
        'Its owner or a family manager needs to open the latest HushOS before this can move or be renamed.',
        409,
    );
/* In something set aside as a key change went by, since nothing opened its key (isFrozen in packages/db/src/kept.ts). */
export const frozen = () =>
    new DriveError(
        'frozen',
        'Nothing can be changed or added here until its owner or a family manager fixes a problem.',
        409,
    );
// Clients compare this whole sentence (iPhone's Files): keep it.
export const notFound = () => new DriveError('not-found', 'This item no longer exists.', 404);
export const rotating = () =>
    new DriveError('rotating', 'This folder is being updated. Try again in a moment.', 409);
export const folderOwedKeys = () =>
    new DriveError('folder-owed-keys', 'This folder is being updated. Try again in a moment.', 409);
/* Sharing is not offered in family folders (docs/groups-design.md 3.4); the repository refuses it. */
export const familySharing = () =>
    new DriveError(
        'family-sharing',
        'Your family’s managers haven’t turned on sharing for you.',
        409,
    );
export const notYours = () =>
    new DriveError(
        'forbidden',
        'Only whoever shared this, or a family manager, can change it.',
        403,
    );
export const badRecord = () =>
    new DriveError('invalid', 'This item changed. Refresh and try again.', 400);
/* A family share's or link's record as a client sends it (Base64url), or none. */
export function recordInput(record: ShareRecordView | null | undefined) {
    if (!record) return null;
    // The maker's key says which signature it goes with; a pair that doesn't fit is refused by its length.
    const larger =
        record.granterMlDsaPublicKey.length === base64urlLength(SIZES.mlDsa[87].publicKey);
    return {
        statement: decodeEnvelope(record.statement, undefined, 1024),
        signature: decodeEnvelope(record.signature, SIZES.identity[larger ? 3 : 2].hybridSignature),
        mlDsaKey: decodeEnvelope(
            record.granterMlDsaPublicKey,
            SIZES.mlDsa[larger ? 87 : 65].publicKey,
        ),
    };
}
function recordView(
    record: { statement: Buffer; signature: Buffer; mlDsaKey: Buffer } | null,
): ShareRecordView | null {
    return record
        ? {
              statement: b64(record.statement),
              signature: b64(record.signature),
              granterMlDsaPublicKey: b64(record.mlDsaKey),
          }
        : null;
}
export const trashed = () =>
    new DriveError('trashed', 'This item is in the trash. Restore it first.', 409);
const topFolderPurge = () => new DriveError('invalid', 'The top folder cannot be deleted.', 409);
const notTrashedYet = () => new DriveError('conflict', 'Move this item to the trash first.', 409);
const topFolderToTrash = () =>
    new DriveError('invalid', 'The top folder cannot be moved to the trash.', 409);
const notTrashed = () => new DriveError('conflict', 'This item is not in the trash.', 409);
const notManagerToName = () =>
    new DriveError(
        'forbidden',
        'Only someone who manages the family can rename a family folder.',
        403,
    );
const parentTrashedOnRestore = () =>
    new DriveError(
        'parent-trashed',
        'Its folder is still in the Trash. Restore it to the top folder instead.',
        409,
    );
const removedByOperator = () =>
    new DriveError(
        'forbidden',
        'Whoever runs this HushOS removed this item. It can’t be restored.',
        403,
    );
export const parentTrashed = () =>
    new DriveError('parent-trashed', 'The destination folder is in the trash.', 409);
/* More or other people can open the folder than its uploader said yes to (audienceDigest). */
export const audienceChanged = (audience: string[]) =>
    new DriveError(
        'audience-changed',
        'Who can open this folder has changed. Check before adding to it.',
        409,
        { audience },
    );
/* One begun with an audience, finished without, or the other way round: no app of ours sends it. */
const noAudience = () => new DriveError('invalid', 'This upload can’t be finished this way.', 409);
const uploadExpired = () => new DriveError('expired', 'This upload expired. Start it again.', 409);
/* As the API says AccessEndedError's `held` for Drive: here for an upload that was kept. */
const paused = () =>
    new DriveError('held', 'A group manager has paused changes to this folder.', 403);
export const tooDeep = () =>
    new DriveError('too-deep', `Folders cannot be nested more than ${MAX_DEPTH} levels deep.`, 409);
/* The repository verified the writer's signature against their current signing key and it failed. */
export const badSignature = (data?: unknown) =>
    new DriveError('bad-signature', 'This change was not signed by your keys.', 400, data);
/* Signed in version 1 by an account that has moved to version 3 keys since (UpgradedIdentityError). */
export const upgraded = () => badSignature({ identity: 'upgraded' });
/* A file whose bytes are signed, copied, restored or taken in by an account still on version 2 keys (NeedsIdentityV3Error). */
export const needsIdentityV3 = () =>
    new DriveError('needs-identity-v3', 'Update HushOS to do this with this file.');
/* Company → You (docs/families-shared-pool.md 6.4): HushOS won't move it; never "it can't leave". */
const movePolicy = () =>
    new DriveError('policy', 'Your company’s policy doesn’t let HushOS move this out.', 403);
/*
 * A move whose source changed since it was listed (at begin) or before it finished, its copy
 * released: the source is left alone. `data.move` tells a client it isn't the folder it goes to
 * that changed, whose keys it would look up again.
 */
const moveStale = () =>
    new DriveError(
        'stale',
        // Clients read this first sentence whole (iPhone): keep it.
        'This file changed while it was being moved, so it stayed where it was. Nothing was copied.',
        409,
        { move: true },
    );
/* Only another upload of the file was in the way: the same move goes through once that has ended. */
const moveBusy = () =>
    new DriveError(
        'stale',
        'This file is still uploading, so it wasn’t moved. Try again soon.',
        409,
        { move: 'busy' },
    );
/*
 * The mover may not delete the file for good (packages/db/src/deletes.ts), which is what a move does to it.
 * `stale` with a word in `data.move`, as `busy` has: released apps then show this sentence, don't try again and
 * keep the folder it is in. They take no copy out of a family folder, but one made in it is theirs to move.
 */
const moveNotTheirs = () =>
    new DriveError(
        'stale',
        'Only a family manager can move this out. Copy it, then move the copy.',
        409,
        { move: 'manager' },
    );
export const stale = (data?: unknown) =>
    new DriveError('stale', 'This item changed. Refresh and try again.', 409, data);

/* The personal workspace: its id, the member's grant, and the root if it exists. */
export async function getWorkspace(userId: string) {
    const workspace = await driveRepository.getPersonalWorkspace(userId);
    if (!workspace) throw new DriveError('not-found', 'Finish account setup to open Drive.', 404);
    return {
        workspaceId: workspace.workspaceId,
        changeSeq: workspace.changeSeq,
        grant: workspace.grant
            ? {
                  version: 1 as const,
                  workspaceId: workspace.workspaceId,
                  keyVersion: workspace.grant.keyVersion,
                  workspaceKeyVersion: workspace.grant.workspaceKeyVersion,
                  wrappingSalt: b64(workspace.grant.wrappingSalt),
                  wrappingNonce: b64(workspace.grant.wrappingNonce),
                  encryptedKey: b64(workspace.grant.encryptedKey),
              }
            : null,
        root: workspace.root ? nodeView(workspace.root) : null,
        rotation: workspace.rotation
            ? {
                  id: workspace.rotation.id,
                  nodeId: workspace.rotation.nodeId,
                  targetEpoch: workspace.rotation.targetEpoch,
              }
            : null,
    };
}

export async function allocateEpochs(userId: string, workspaceId: string, count: number) {
    const writer = await requireEpochs(userId, workspaceId);
    if (!Number.isInteger(count) || count < 1 || count > 10_000)
        throw new DriveError('invalid', 'Invalid epoch count.');
    // A personal drive's epochs say nothing of its counter, to its owner or an editor alike.
    const range = await driveRepository.allocateKeyEpochs(
        workspaceId,
        count,
        writer === 'member' ? userId : undefined,
    );
    if (!range) throw notFound();
    return range;
}

type WithHalves = { halves?: SignatureHalves };
export type NodeEnvelopesInput = {
    keyEpoch: number;
    parentKeyEpoch: number;
    keyEnvelope: string;
    metadataEnvelope: string;
    /* The writer's signature over the metadata statement (docs/integrity-design.md). */
    metadataSignature: string;
};
export function envelopes(input: NodeEnvelopesInput) {
    return {
        keyEpoch: input.keyEpoch,
        parentKeyEpoch: input.parentKeyEpoch,
        keyEnvelope: keyEnvelope(input.keyEnvelope),
        metadataEnvelope: metadataEnvelope(input.metadataEnvelope),
        metadataSignature: signature(input.metadataSignature),
    };
}

export async function createRoot(
    userId: string,
    workspaceId: string,
    input: { id: string; idSeed?: string } & NodeEnvelopesInput & WithHalves,
) {
    requireMadeFor(workspaceId, [{ kind: 'node', id: input.id, seed: input.idSeed }]);
    await requireMember(userId, workspaceId);
    const result = await driveRepository.createRoot({
        workspaceId,
        userId,
        id: input.id,
        envelopes: envelopes(input),
        halves: requestHalves(input.halves),
    });
    if (result.status === 'stale') throw stale();
    if (result.status === 'bad-signature') throw badSignature();
    return { created: result.status === 'created', root: nodeView(result.root) };
}

export async function listChildren(
    userId: string,
    workspaceId: string,
    parentId: string,
    after?: string,
) {
    const access = await requireAccess(userId, workspaceId, parentId, 'viewer');
    const result = await driveRepository.listChildren({
        workspaceId,
        parentId,
        after,
        boundary: access.shareRootId,
    });
    if (result.status === 'not-found') throw notFound();
    if (result.status === 'trashed') throw trashed();
    const view = viewFor(access);
    return {
        folder: view(result.folder),
        ancestors: result.ancestors.map(view),
        children: result.children.map(view),
        nextCursor: result.nextCursor,
    };
}

export async function createFolders(
    userId: string,
    workspaceId: string,
    folders: ({ id: string; idSeed?: string; parentId: string } & NodeEnvelopesInput)[],
    halves?: SignatureHalves,
) {
    requireMadeFor(
        workspaceId,
        folders.map((folder) => ({ kind: 'node', id: folder.id, seed: folder.idSeed })),
    );
    // Every parent is checked unless the batch made it earlier: the repository looks any other id
    // up as an existing node, so one named later in the batch must not skip the check. Reached
    // through a share at any parent: the folders, and the drive's sequence, go back as a
    // grantee's, without the owner's change count.
    const madeEarlier = new Set<string>();
    const checked = new Set<string>();
    let grantee = false;
    for (const folder of folders) {
        if (!madeEarlier.has(folder.parentId) && !checked.has(folder.parentId)) {
            const access = await requireAccess(userId, workspaceId, folder.parentId, 'editor');
            if (access.shareId !== null) grantee = true;
            checked.add(folder.parentId);
        }
        madeEarlier.add(folder.id);
    }
    if (folders.length < 1 || folders.length > MAX_FOLDER_BATCH)
        throw new DriveError(
            'invalid',
            `Create between 1 and ${MAX_FOLDER_BATCH} folders at a time.`,
        );
    const result = await driveRepository.createFolders({
        workspaceId,
        userId,
        folders: folders.map((folder) => ({
            id: folder.id,
            parentId: folder.parentId,
            envelopes: envelopes(folder),
        })),
        halves: requestHalves(halves),
    });
    switch (result.status) {
        case 'created':
            return grantee
                ? { nodes: result.nodes.map((row) => granteeView(nodeView(row))), changeSeq: null }
                : { nodes: result.nodes.map(nodeView), changeSeq: result.changeSeq };
        case 'not-found':
            throw notFound();
        case 'frozen':
            throw frozen();
        case 'rotating':
            // A family folder's key change has not reached the folder yet: the client waits.
            throw rotating();
        case 'parent-trashed':
            throw parentTrashed();
        case 'too-deep':
            throw tooDeep();
        case 'stale':
            throw stale({ id: result.id });
        case 'bad-signature':
            throw badSignature();
        case 'conflict':
            throw new DriveError('conflict', 'An item with this id already exists.', 409, {
                id: result.id,
            });
    }
}

export async function renameNode(
    userId: string,
    workspaceId: string,
    nodeId: string,
    input: {
        metadataVersion: number;
        keyEpoch: number;
        metadataEnvelope: string;
        /* Over the version the envelope will have: `metadataVersion + 1`. */
        metadataSignature: string;
        /* The item's change number, from a member's device (see api.ts, SeenChange). */
        changeSeq?: number;
        quiet?: boolean;
    } & WithHalves,
) {
    const access = await requireAccess(userId, workspaceId, nodeId, 'editor');
    requireOwnNumber(access, input.changeSeq);
    // The owner's Recent is where a change by someone they shared with shows: never without it.
    if (input.quiet && access.shareId !== null)
        throw new DriveError('invalid', 'Only the owner can change this quietly.');
    const view = viewFor(access);
    const result = await driveRepository.renameNode({
        workspaceId,
        nodeId,
        userId,
        metadataVersion: input.metadataVersion,
        keyEpoch: input.keyEpoch,
        metadataEnvelope: metadataEnvelope(input.metadataEnvelope),
        metadataSignature: signature(input.metadataSignature),
        changeSeq: input.changeSeq,
        quiet: input.quiet,
        halves: requestHalves(input.halves),
    });
    if (result.status === 'too-many-kept') throw ownerFirst();
    if (result.status === 'not-found') throw notFound();
    if (result.status === 'trashed') throw trashed();
    if (result.status === 'not-manager') throw notManagerToName();
    if (result.status === 'frozen') throw frozen();
    if (result.status === 'bad-signature') throw badSignature();
    if (result.status === 'stale') throw stale({ node: view(result.node) });
    return { node: view(result.node) };
}

export async function moveNode(
    userId: string,
    workspaceId: string,
    nodeId: string,
    input: {
        parentId: string;
        parentKeyEpoch: number;
        keyEnvelope: string;
        keyEpoch?: number;
        /* The item's change number, from a member's device (see api.ts, SeenChange). */
        changeSeq?: number;
        sameKey?: boolean;
    },
) {
    const [source, destination] = await Promise.all([
        requireAccess(userId, workspaceId, nodeId, 'editor'),
        requireAccess(userId, workspaceId, input.parentId, 'editor'),
    ]);
    // An editor holds no key outside the share: both ends must lie inside the same one.
    if (source.shareId !== destination.shareId)
        throw forbidden('Move it within the shared folder, or ask its owner.');
    requireOwnNumber(source, input.changeSeq);
    const view = viewFor(source);
    const result = await driveRepository.moveNode({
        workspaceId,
        nodeId,
        writer: userId,
        parentId: input.parentId,
        parentKeyEpoch: input.parentKeyEpoch,
        keyEnvelope: keyEnvelope(input.keyEnvelope),
        keyEpoch: input.keyEpoch,
        changeSeq: input.changeSeq,
        sameKey: input.sameKey,
    });
    switch (result.status) {
        case 'ok':
            return { node: view(result.node) };
        case 'not-found':
            throw notFound();
        case 'root':
            throw new DriveError('invalid', 'The top folder cannot be moved.', 409);
        case 'trashed':
            throw trashed();
        case 'parent-trashed':
            throw parentTrashed();
        case 'cycle':
            throw new DriveError('cycle', 'A folder cannot be moved into itself.', 409);
        case 'too-many-kept':
            throw ownerFirst();
        case 'too-deep':
            throw tooDeep();
        case 'frozen':
            throw frozen();
        case 'rotating':
            throw rotating();
        case 'stale':
            throw stale({ node: view(result.node) });
    }
}

export async function trashNode(userId: string, workspaceId: string, nodeId: string) {
    const view = viewFor(await requireAccess(userId, workspaceId, nodeId, 'editor'));
    const result = await driveRepository.trashNode({ workspaceId, nodeId, writer: userId });
    if (result.status === 'not-found') throw notFound();
    if (result.status === 'root') throw topFolderToTrash();
    if (result.status === 'trashed') throw trashed();
    return { node: view(result.node) };
}

/*
 * Deleting for good is for the owner of a drive or a family's managers, and for others only what is
 * theirs alone (packages/db/src/deletes.ts). Apps from before the rule show these words as they are.
 */
const notYoursToDelete = () => forbidden('Only a family manager can delete this for good.');
const notEveryVersion = () =>
    forbidden('Only a family manager can delete everyone’s earlier versions.');
const notWholeTrash = () => forbidden('Only a family manager can empty this Trash.');
async function requireHolder(userId: string, workspaceId: string, refused: () => DriveError) {
    await requireMember(userId, workspaceId);
    if (!(await driveRepository.holdsDrive(workspaceId, userId))) throw refused();
}

/*
 * The words a refusal in a batch carries: the single route's for the same
 * refusal, so a client shows what it would have shown for one item.
 */
const trashRefusals = {
    'not-found': () => notFound(),
    forbidden: () => forbidden(),
    root: () => topFolderToTrash(),
    trashed: () => trashed(),
} satisfies Record<driveRepository.TrashRefusal, () => DriveError>;
const restoreRefusals = {
    'not-found': () => notFound(),
    'not-trashed': () => notTrashed(),
    removed: () => removedByOperator(),
    'parent-trashed': () => parentTrashedOnRestore(),
} satisfies Record<driveRepository.RestoreRefusal, () => DriveError>;
const purgeRefusals = {
    'not-found': () => notFound(),
    root: () => topFolderPurge(),
    'not-trashed': () => notTrashedYet(),
    // Only a member gets this far, so the drive is a family's.
    forbidden: () => notYoursToDelete(),
    // Not reached in this request's share of the lock: the client sends it again.
    busy: () =>
        new DriveError('conflict', 'There wasn’t time to delete this one yet. Try again.', 409),
    changed: () =>
        new DriveError('conflict', 'This has changed since, so it stays in the Trash.', 409),
} satisfies Record<driveRepository.PurgeRefusal, () => DriveError>;

/*
 * A batch request's ids: between one and MAX_TRASH_BATCH, none twice. One
 * account makes at most TRASH_BATCHES_PER_MINUTE of them; each holds the
 * workspace's lock while it walks its items.
 */
async function requireBatch(userId: string, nodeIds: string[]) {
    if (nodeIds.length < 1 || nodeIds.length > MAX_TRASH_BATCH)
        throw new DriveError('invalid', `Send between 1 and ${MAX_TRASH_BATCH} items at a time.`);
    if (new Set(nodeIds).size !== nodeIds.length)
        throw new DriveError('invalid', 'An item is named twice.');
    if (
        !(await authRepository.consumeRateLimit(
            hashToken(`drive:trash-batch:user:${userId}`),
            TRASH_BATCHES_PER_MINUTE,
            60_000,
        ))
    )
        throw new DriveError('conflict', 'Too many requests. Please try again shortly.', 429);
}

/* A batch that could not get or keep the workspace's lock in time moved nothing: try again. */
async function busyAsConflict<T>(pending: Promise<T>) {
    try {
        return await pending;
    } catch (error) {
        if (error instanceof driveRepository.BatchBusyError)
            throw new DriveError(
                'conflict',
                'Too much is changing here at once. Try again in a moment.',
                409,
            );
        throw error;
    }
}

/*
 * A selection to the trash in one request: each item as trashNode would have
 * it, refused one by one (driveRepository.trashNodes). Someone with nothing to
 * write in the workspace is refused before its lock is taken, as trashNode's
 * access check refuses them first: a member, or an editor of something in it.
 */
export async function trashNodes(userId: string, workspaceId: string, nodeIds: string[]) {
    await requireBatch(userId, nodeIds);
    // An editor through a share is told what moved, never the owner's change count.
    const member = (await requireEpochs(userId, workspaceId)) === 'member';
    const outcomes = await busyAsConflict(
        driveRepository.trashNodes({ workspaceId, nodeIds, writer: userId }),
    );
    return {
        results: outcomes.map((outcome) => {
            switch (outcome.status) {
                case 'trashed':
                    return {
                        id: outcome.id,
                        status: outcome.status,
                        trashedAt: outcome.trashedAt.toISOString(),
                        changeSeq: member ? outcome.changeSeq : null,
                    };
                case 'covered':
                    return { id: outcome.id, status: outcome.status, by: outcome.by };
                case 'refused':
                    return {
                        id: outcome.id,
                        status: outcome.status,
                        reason: outcome.reason,
                        message: trashRefusals[outcome.reason]().message,
                    };
            }
        }),
    };
}

/* Undo for trashNodes: in place only, each as restoreNode would have it, for a member. */
export async function restoreNodes(userId: string, workspaceId: string, nodeIds: string[]) {
    await requireBatch(userId, nodeIds);
    await requireMember(userId, workspaceId);
    const outcomes = await busyAsConflict(
        driveRepository.restoreNodes({ workspaceId, nodeIds, writer: userId }),
    );
    return {
        results: outcomes.map((outcome) =>
            outcome.status === 'restored'
                ? { id: outcome.id, status: outcome.status, changeSeq: outcome.changeSeq }
                : {
                      id: outcome.id,
                      status: outcome.status,
                      reason: outcome.reason,
                      message: restoreRefusals[outcome.reason]().message,
                  },
        ),
    };
}

/*
 * Delete forever for a selection: each item as purgeNode would have it,
 * refused one by one (driveRepository.purgeNodes). A member's, as for one. With `made`, a
 * clean-up's: each only while it is still what the caller made (api.ts). With `frozen`: the one item,
 * only while it is still set aside in a key change, as it was at that change number. `waiting`: what
 * the person was told waits in them, sent through links; with more than that none goes (FilesWaitingError).
 */
export async function purgeNodes(
    userId: string,
    workspaceId: string,
    nodeIds: string[],
    {
        made,
        frozen,
        waiting,
    }: { made?: MadeNode[]; frozen?: number; waiting?: waitingRepository.WaitingTold[] } = {},
) {
    await requireBatch(userId, nodeIds);
    await requireMember(userId, workspaceId);
    const outcomes = await busyAsConflict(
        driveRepository.purgeNodes({
            workspaceId,
            nodeIds,
            made:
                made &&
                new Map(
                    made.map(({ id, trashedAt, ...what }) => [
                        id,
                        { ...what, trashedAt: new Date(trashedAt) },
                    ]),
                ),
            frozen,
            waiting,
            writer: userId,
        }),
    );
    return {
        results: outcomes.map((outcome) => {
            switch (outcome.status) {
                case 'purged':
                    return { id: outcome.id, status: outcome.status, changeSeq: outcome.changeSeq };
                case 'covered':
                    return { id: outcome.id, status: outcome.status, by: outcome.by };
                case 'refused':
                    return {
                        id: outcome.id,
                        status: outcome.status,
                        reason: outcome.reason,
                        message: purgeRefusals[outcome.reason]().message,
                    };
            }
        }),
    };
}

export async function restoreNode(
    userId: string,
    workspaceId: string,
    nodeId: string,
    toRoot?: {
        parentKeyEpoch: number;
        keyEnvelope: string;
        keyEpoch?: number;
        changeSeq?: number;
        sameKey?: boolean;
    },
) {
    await requireMember(userId, workspaceId);
    const result = await driveRepository.restoreNode({
        workspaceId,
        nodeId,
        writer: userId,
        toRoot: toRoot
            ? {
                  parentKeyEpoch: toRoot.parentKeyEpoch,
                  keyEnvelope: keyEnvelope(toRoot.keyEnvelope),
                  keyEpoch: toRoot.keyEpoch,
                  changeSeq: toRoot.changeSeq,
                  sameKey: toRoot.sameKey,
              }
            : undefined,
    });
    switch (result.status) {
        case 'ok':
            return { node: nodeView(result.node) };
        case 'not-found':
            throw notFound();
        case 'not-trashed':
            throw notTrashed();
        case 'parent-trashed':
            throw parentTrashedOnRestore();
        case 'frozen':
            throw frozen();
        case 'rotating':
            // Back to a family folder's top folder that a key change has not re-keyed yet.
            throw rotating();
        case 'too-deep':
            throw tooDeep();
        case 'stale':
            throw stale({ node: nodeView(result.node) });
        case 'too-many-kept':
            throw ownerFirst();
        case 'removed':
            throw removedByOperator();
    }
}

/* Delete forever: purges one trashed node now; its descendants follow in the worker's fan-out. */
export async function purgeNode(
    userId: string,
    workspaceId: string,
    nodeId: string,
    waiting?: waitingRepository.WaitingTold[],
) {
    await requireMember(userId, workspaceId);
    const result = await driveRepository.purgeNode({
        workspaceId,
        nodeId,
        writer: userId,
        waiting,
    });
    switch (result.status) {
        case 'not-found':
            throw notFound();
        case 'root':
            throw topFolderPurge();
        case 'not-trashed':
            throw notTrashedYet();
        case 'forbidden':
            throw notYoursToDelete();
        case 'waits':
        case 'changed':
            throw new Error('Only the clean-up of the Trash and emptying it pass an item over.');
        case 'ok':
            return { purged: true };
    }
}

/*
 * A write refused for space. The bytes left are the workspace's own business:
 * a member is told them, an editor through a share or anyone else only that
 * there is no room, so a refusal does not tell them how full the owner's
 * drive is.
 */
async function overQuota(userId: string, workspaceId: string, free: bigint) {
    const data = (await driveRepository.isMember(userId, workspaceId))
        ? { freeBytes: free.toString() }
        : undefined;
    return new DriveError('over-quota', NOT_ENOUGH, 402, data);
}
// Clients read "Not enough storage" in this sentence (Android): keep it.
const NOT_ENOUGH = 'Not enough storage. Free some up or upgrade your plan.';

/*
 * The drive holds twice its space for now, most of it earlier versions, and the worker is clearing them. Every app
 * asks again by itself after a 503, and after as long as it is told to wait.
 */
const makingRoom = () =>
    new DriveError('unavailable', 'Making room. Try again in a few minutes.', 503, {
        retryInSeconds: 60,
    });

export const unavailable = () =>
    new DriveError('conflict', 'This file’s data couldn’t be found on the server.', 409);

/*
 * The name of the file's key a new version's record is under (@hushos/crypto/history), from an app that gives it.
 * Once files keep more versions every save says so: each that doesn't has to be named by the next key change,
 * whole and on its own. What is taken in from a link (take-in.ts) isn't asked: that is one version of a new file.
 */
type NamesKey = { keyId?: string };
export const givenKeyName = (input: NamesKey) => (input.keyId ? keyName(input.keyId) : null);
const namedKey = (input: NamesKey) => {
    const name = givenKeyName(input);
    if (!name && versionsEnv.DRIVE_KEEP_VERSIONS_ENABLED)
        throw new DriveError('unsupported', 'Update HushOS to save this.', 426);
    return name;
};

export type CopyInput = NamesKey &
    WithHalves & {
        sourceVersionId: string;
        node: { id: string; idSeed?: string; parentId: string } & NodeEnvelopesInput;
        versionId: string;
        versionIdSeed?: string;
        contentKeyEnvelope: string;
        /* Over the copy's node and version and the source's object and suite. */
        versionSignature: string;
    };

/*
 * Copy within the workspace: the client rewrapped the source version's content
 * key under a fresh node key; the server shares the object and charges the
 * copy like any upload.
 */
export async function copyNode(
    userId: string,
    workspaceId: string,
    sourceNodeId: string,
    input: CopyInput,
) {
    requireMadeFor(workspaceId, [
        { kind: 'node', id: input.node.id, seed: input.node.idSeed },
        { kind: 'version', id: input.versionId, seed: input.versionIdSeed },
    ]);
    await requireAccess(userId, workspaceId, sourceNodeId, 'viewer');
    const view = viewFor(await requireAccess(userId, workspaceId, input.node.parentId, 'editor'));
    const result = await driveRepository.copyFile({
        workspaceId,
        userId,
        sourceNodeId,
        sourceVersionId: input.sourceVersionId,
        node: {
            id: input.node.id,
            parentId: input.node.parentId,
            envelopes: envelopes(input.node),
        },
        version: {
            id: input.versionId,
            contentKeyEnvelope: anyVersionEnvelope(input.contentKeyEnvelope),
            signature: signature(input.versionSignature),
            keyId: namedKey(input),
        },
        halves: requestHalves(input.halves),
    });
    switch (result.status) {
        case 'ok':
            return { node: view(result.node) };
        case 'bad-signature':
            throw badSignature();
        case 'invalid':
            throw new DriveError('invalid', 'The envelope does not match how this file is stored.');
        case 'over-quota':
            throw await overQuota(userId, workspaceId, result.free);
        case 'making-room':
            throw makingRoom();
        case 'not-found':
            throw notFound();
        case 'trashed':
            throw trashed();
        case 'frozen':
            throw frozen();
        case 'rotating':
            // A family folder's key change has not reached the folder yet: the client waits.
            throw rotating();
        case 'parent-trashed':
            throw parentTrashed();
        case 'too-deep':
            throw tooDeep();
        case 'stale':
            throw stale();
        case 'unavailable':
            throw unavailable();
        case 'conflict':
            throw new DriveError('conflict', 'An item with this id already exists.', 409);
    }
}

/* A file's versions, current first. */
export async function listVersions(userId: string, workspaceId: string, nodeId: string) {
    await requireAccess(userId, workspaceId, nodeId, 'viewer');
    const result = await driveRepository.listVersions(workspaceId, nodeId, userId);
    if (!result) throw notFound();
    return {
        versions: result.versions.map((version) => ({
            ...versionView(version)!,
            current: version.id === result.currentVersionId,
            supersededAt: version.supersededAt?.toISOString() ?? null,
            createdAt: version.createdAt.toISOString(),
            mayDelete: version.mayDelete,
        })),
    };
}

/* A page of a file's versions and the past keys they are under (HistoryPage in api.ts). */
export async function listHistory(
    userId: string,
    workspaceId: string,
    nodeId: string,
    after?: string,
    /* Whether this server keeps past keys: without them a viewer is told of every version, as listVersions does. */
    pastKeys = false,
    listsOnce = false,
) {
    await requireAccess(userId, workspaceId, nodeId, 'viewer');
    const page = await driveRepository.listHistory({
        workspaceId,
        nodeId,
        userId,
        after: after ?? null,
        pastKeys,
        listsOnce,
    });
    if (!page) throw notFound();
    return {
        versions: page.versions.map((version) => ({
            ...versionView(version)!,
            current: version.id === page.currentVersionId,
            supersededAt: version.supersededAt?.toISOString() ?? null,
            createdAt: version.createdAt.toISOString(),
            mayDelete: version.mayDelete,
            keyId: version.keyId ? b64(version.keyId) : null,
            keyEpoch: version.keyEpoch,
            ...(version.kept && {
                restoredFromAt: version.kept.restoredFromAt?.toISOString() ?? null,
                stays: version.kept.stays && {
                    until: version.kept.stays.until.toISOString(),
                    atLeast: version.kept.stays.atLeast,
                },
            }),
        })),
        pastKeys: page.pastKeys.map((key) => ({
            keyId: b64(key.keyId),
            keyEnvelope: key.keyEnvelope ? b64(key.keyEnvelope) : null,
            keyEpoch: key.keyEpoch,
            listed: key.listed && b64(key.listed),
            signer: { id: key.signerId, keyVersion: key.signerKeyVersion },
            signature: b64(key.signature),
        })),
        nextCursor: page.nextCursor,
        whole: page.whole,
        versionChanges: page.versionChanges,
        ...(page.earlier &&
            page.currentVersionId && {
                earlier: { ...page.earlier, currentVersionId: page.currentVersionId },
            }),
    } satisfies HistoryPage;
}

/* A file to restore (RestoreVersionInput in api.ts). */
export type RestoreVersionWire = NamesKey & {
    nodeId: string;
    keyEnvelope: string;
    fromVersionId: string;
    expectedVersionId: string;
    versionId: string;
    versionIdSeed?: string;
    contentKeyEnvelope: string;
    versionSignature: string;
};
const restoreVersionRefusals = {
    'not-found': () => notFound(),
    gone: () => new DriveError('not-found', 'This version no longer exists.', 404),
    forbidden: () => forbidden(),
    held: () => paused(),
    trashed: () => trashed(),
    frozen: () => frozen(),
    rotating: () => rotatingElsewhere(),
    stale: () => new DriveError('stale', 'This file changed. Try again.', 409),
    'not-superseded': () => new DriveError('conflict', 'This is already the current version.', 409),
    unavailable: () => unavailable(),
    invalid: () =>
        new DriveError('invalid', 'The envelope does not match how this file is stored.'),
    'bad-signature': () => badSignature(),
    conflict: () => new DriveError('conflict', 'This version already exists.', 409),
    'over-quota': () => new DriveError('over-quota', NOT_ENOUGH, 402),
};
type Restored = Awaited<ReturnType<typeof restoreRepository.restoreAsNew>>;
/*
 * Earlier versions as new ones on top, each file for itself: the device sealed the record again under the file's
 * present key, and the server points it at the same stored bytes (packages/db restore.ts).
 */
export async function restoreVersions(
    userId: string,
    workspaceId: string,
    files: RestoreVersionWire[],
    sent?: SignatureHalves,
) {
    if (new Set(files.map((file) => file.nodeId)).size !== files.length)
        throw new DriveError('invalid', 'Name each file once.');
    requireMadeFor(
        workspaceId,
        files.map((file) => ({ kind: 'version', id: file.versionId, seed: file.versionIdSeed })),
    );
    const may = new Map<string, Awaited<ReturnType<typeof driveRepository.authorize>>>();
    for (const { nodeId } of files)
        may.set(nodeId, await driveRepository.authorize(userId, workspaceId, nodeId));
    const halves = requestHalves(sent);
    // All of them read before the first is written: one that can't be read refuses the request, not its rest.
    const asked = files.map((file) => ({
        workspaceId,
        userId,
        nodeId: file.nodeId,
        keyEnvelope: keyEnvelope(file.keyEnvelope),
        fromVersionId: file.fromVersionId,
        expectedVersionId: file.expectedVersionId,
        version: {
            id: file.versionId,
            contentKeyEnvelope: anyVersionEnvelope(file.contentKeyEnvelope),
            signature: signature(file.versionSignature),
            keyId: namedKey(file),
        },
        halves,
    }));
    const results = await inTurn(asked, async (file) => {
        const id = file.nodeId;
        const access = may.get(id);
        const refused = (reason: RestoreVersionRefusal) => ({
            id,
            status: 'refused' as const,
            reason,
        });
        const restoreOne = () =>
            tried(async () =>
                access ? restoreRepository.restoreAsNew(file) : { status: 'not-found' as const },
            );
        let tryOne = await restoreOne();
        // It may be there, with only the answer lost. Asked again, the same version is found, not made twice.
        if (
            'error' in tryOne &&
            driveRepository.mayHaveCommitted<Restored>(
                tryOne.error,
                ({ status }) => status === 'ok',
            )
        )
            tryOne = await restoreOne();
        if ('error' in tryOne) {
            const { error } = tryOne;
            const byIdentity =
                error instanceof driveRepository.UpgradedIdentityError ||
                error instanceof driveRepository.NeedsIdentityV3Error ||
                error instanceof driveRepository.OutdatedIdentityError;
            // A failure of the server's with the only file is the request's, which goes again by itself.
            if (!byIdentity && files.length === 1) throw error;
            // What was restored before it stays, and its answer with it.
            const { code, message, data } = uploadRefused(id, error);
            const reason = code === 'bad-signature' ? code : 'unavailable';
            return { ...refused(reason), code, message, ...(data && { data }) };
        }
        const done = tryOne.value;
        if (done.status === 'ok')
            return { id, status: 'restored' as const, node: viewFor(access!)(done.node) };
        const { code, message } = restoreVersionRefusals[done.status]();
        return { ...refused(done.status), code, message };
    });
    return { results };
}

export async function restoreVersion(userId: string, workspaceId: string, versionId: string) {
    const view = viewFor(await requireVersionAccess(userId, workspaceId, versionId, 'editor'));
    const result = await driveRepository.restoreVersion(workspaceId, versionId, userId);
    switch (result.status) {
        case 'ok':
            return { node: view(result.node) };
        case 'not-found':
            throw new DriveError('not-found', 'This version no longer exists.', 404);
        case 'frozen':
            throw frozen();
        case 'trashed':
            throw trashed();
        case 'not-superseded':
            throw new DriveError('conflict', 'This is already the current version.', 409);
        case 'over-quota':
            throw new DriveError('over-quota', NOT_ENOUGH, 402);
        case 'outdated':
            throw new DriveError('unsupported', 'Update HushOS to restore this version.', 426);
        case 'unavailable':
            throw unavailable();
    }
}

export async function discardVersion(
    userId: string,
    workspaceId: string,
    versionId: string,
    whileCurrent?: string,
) {
    await requireVersionAccess(userId, workspaceId, versionId, 'editor');
    const result = await driveRepository.discardVersion(
        workspaceId,
        versionId,
        userId,
        whileCurrent,
    );
    switch (result.status) {
        case 'moved':
            throw new DriveError(
                'stale',
                'Someone saved a newer version, so the earlier ones were kept.',
                409,
                { currentVersionId: result.currentVersionId },
            );
        case 'forbidden':
            throw forbidden(
                result.family
                    ? 'Only a family manager can delete this version.'
                    : 'Only the owner can delete this version.',
            );
        case 'ok':
            return { discarded: true };
        case 'not-found':
            throw new DriveError('not-found', 'This version no longer exists.', 404);
        case 'current':
            throw new DriveError(
                'conflict',
                'You can’t delete the current version. Move the file to Trash instead.',
                409,
            );
    }
}

/* Every earlier version of a file at once, all or none, only while they are the ones the person looked at. */
export async function discardHistory(
    userId: string,
    workspaceId: string,
    nodeId: string,
    whileCurrent: string,
    versionChanges: number,
    versions?: number,
) {
    await requireAccess(userId, workspaceId, nodeId, 'editor');
    const result = await driveRepository.discardHistory({
        workspaceId,
        nodeId,
        writer: userId,
        whileCurrent,
        versionChanges,
        versions,
    });
    switch (result.status) {
        case 'moved':
            throw new DriveError(
                'stale',
                'This file’s versions changed, so none were deleted.',
                409,
                { currentVersionId: result.currentVersionId },
            );
        case 'not-theirs':
            throw forbidden(
                result.family
                    ? 'Only a family manager can delete versions other people saved.'
                    : 'Only the owner can delete versions other people saved.',
            );
        case 'forbidden':
            throw forbidden();
        case 'held':
            throw paused();
        case 'not-found':
            throw notFound();
        case 'ok':
            return { discarded: result.discarded };
    }
}

/* A copy made to be shared and then not shared, removed only while it is nothing but that (removeUnsharedCopy). */
export async function removeUnsharedCopy(
    userId: string,
    workspaceId: string,
    nodeId: string,
    versionId: string,
    created: { parentId: string; metadataVersion: number },
) {
    await requireAccess(userId, workspaceId, nodeId, 'editor');
    const result = await driveRepository.removeUnsharedCopy({
        workspaceId,
        nodeId,
        versionId,
        ...created,
        writer: userId,
    });
    switch (result.status) {
        case 'not-found':
            throw notFound();
        case 'forbidden':
            throw forbidden();
        case 'changed':
            throw new DriveError(
                'stale',
                'This file changed or was shared meanwhile, so it was kept.',
                409,
            );
        case 'deleted':
        case 'trashed':
            return { removed: result.status };
    }
}

/* ------------------------------------------------------------------------- */
/* Shares                                                                     */
/* ------------------------------------------------------------------------- */

function shareView(row: Awaited<ReturnType<typeof driveRepository.listNodeShares>>[number]) {
    return {
        id: row.id,
        role: row.role,
        keyEpoch: row.keyEpoch,
        createdAt: row.createdAt.toISOString(),
        // Told apart by length in the query. Only the granter sees a row of suite 1, 2 or 3,
        // which grants nothing now, so they can re-seal it or revoke it.
        suite: row.suite as 1 | 2 | 3 | 4 | 5,
        grantee: row.grantee,
        sharedById: row.sharedById,
        // The digest the family folder's list holds for it, and the record itself: a client
        // takes a share off the list by the digest of a statement that names this item and
        // recipient, never by the served digest (docs/family-sharing-design.md 4).
        recordDigest: recordDigestOf(row.record ?? null),
        record: storedRecord(row),
    };
}
/* A share's or link's stored record as served, or null for one from before records. */
export function storedRecord(row: {
    record?: Buffer | null;
    recordSignature?: Buffer | null;
    recordMlDsaKey?: Buffer | null;
}) {
    return row.record && row.recordSignature && row.recordMlDsaKey
        ? recordView({
              statement: row.record,
              signature: row.recordSignature,
              mlDsaKey: row.recordMlDsaKey,
          })
        : null;
}
function recordDigestOf(record: Buffer | null) {
    return record ? createHash('sha256').update(record).digest('base64url') : null;
}

/* Owners alone share: a node's key sealed by the client to a contact's identity, with a role. */
export async function shareNode(
    userId: string,
    workspaceId: string,
    nodeId: string,
    input: {
        granteeUserId: string;
        role: 'viewer' | 'editor';
        keyEpoch: number;
        shareEnvelope: string;
        /* The item's change number as its maker saw it: refused (stale) once it has another. */
        changeSeq?: number;
        /* The version the share is for: refused (stale, naming the current one) once it isn't current. */
        expectedVersionId?: string;
        /* In a family folder, the record its maker signed (docs/family-sharing-design.md 2). */
        record?: ShareRecordView | null;
    },
) {
    await requireMember(userId, workspaceId);
    const result = await driveRepository.createShare({
        expectedVersionId: input.expectedVersionId ?? null,
        workspaceId,
        nodeId,
        granterUserId: userId,
        granteeUserId: input.granteeUserId,
        role: input.role,
        keyEpoch: input.keyEpoch,
        shareEnvelope: shareEnvelope(input.shareEnvelope),
        changeSeq: input.changeSeq,
        record: recordInput(input.record),
    });
    switch (result.status) {
        case 'invalid':
            throw badRecord();
        case 'not-found':
            throw notFound();
        case 'frozen':
            throw frozen();
        case 'trashed':
            throw trashed();
        case 'stale':
            throw stale();
        case 'version-moved':
            throw stale({ currentVersionId: result.currentVersionId, versionMoved: true });
        case 'self':
            throw new DriveError('invalid', 'You already have access to your own files.', 409);
        case 'member':
            throw new DriveError(
                'invalid',
                'They’re in your family, so they can already open this.',
                409,
            );
        case 'too-many-shares':
            throw new DriveError(
                'too-many-shares',
                'It’s shared with as many people as it can be. Stop sharing with someone first.',
                409,
            );
        case 'shared-by-other':
            throw new DriveError(
                'conflict',
                'Someone in your family already shared this with them. Only they can change it. A family manager can end it.',
                409,
            );
        case 'unsupported':
            throw new DriveError('unsupported', 'Update HushOS to share.', 409);
        case 'family-sharing':
            throw familySharing();
        case 'ok': {
            const shares = await driveRepository.listNodeShares(workspaceId, nodeId);
            const share = shares.find((row) => row.id === result.share.id);
            if (!share) throw notFound();
            // The item's change number since: sharing changes the item (sealedOnNode). For its maker, whose
            // next share or link of it names this.
            return { share: shareView(share), changeSeq: result.changeSeq };
        }
    }
}

export async function listNodeShares(userId: string, workspaceId: string, nodeId: string) {
    await requireMember(userId, workspaceId);
    return { shares: (await driveRepository.listNodeShares(workspaceId, nodeId)).map(shareView) };
}

/* The granter re-seals a live share at the current epoch: to a grantee's new keys, or a row left in an older suite. */
export async function resealShare(
    userId: string,
    workspaceId: string,
    shareId: string,
    input: { keyEpoch: number; shareEnvelope: string },
) {
    await requireMember(userId, workspaceId);
    const result = await driveRepository.resealShare({
        workspaceId,
        shareId,
        granterUserId: userId,
        keyEpoch: input.keyEpoch,
        shareEnvelope: shareEnvelope(input.shareEnvelope),
    });
    if (result.status === 'not-found')
        throw new DriveError('not-found', 'This share no longer exists.', 404);
    if (result.status === 'frozen') throw frozen();
    if (result.status === 'stale') throw stale();
    if (result.status === 'unsupported')
        throw new DriveError('unsupported', 'Update HushOS to share.', 409);
    if (result.status === 'family-sharing') throw familySharing();
    return { resealed: true as const, changeSeq: result.changeSeq };
}

export async function revokeShare(userId: string, workspaceId: string, shareId: string) {
    await requireMember(userId, workspaceId);
    const revoked = await driveRepository.revokeShare(workspaceId, shareId, userId);
    if (!revoked) throw new DriveError('not-found', 'This share no longer exists.', 404);
    if (revoked === 'forbidden') throw notYours();
    if (revoked === 'ended') throw new DriveError('ended', 'This share no longer exists.', 404);
    if (revoked === 'shared-again')
        throw new DriveError(
            'conflict',
            'It was shared with them again since. Check who can open it.',
            409,
        );
    return { revoked: true };
}

/* Everything the caller shares out, for the Shared page's "by me" view. */
export async function listSharedByMe(userId: string) {
    const [shares, links] = await Promise.all([
        driveRepository.listSharesByGranter(userId),
        driveRepository.listLinksByGranter(userId),
    ]);
    return {
        shares: shares.map((row) => ({
            ...shareView(row),
            node: nodeView(row.node),
            granteeIdentity: publicIdentity(row.granteeIdentity),
        })),
        links: links.map((row) => ({ ...linkView(row, userId), node: nodeView(row.node) })),
    };
}

/* Everything shared with the caller, each node a root of its own. */
export async function listSharedWithMe(userId: string) {
    const rows = await driveRepository.listSharesForGrantee(userId);
    return {
        shares: rows.map((row) => ({
            id: row.id,
            workspaceId: row.workspaceId,
            role: row.role,
            keyEpoch: row.keyEpoch,
            shareEnvelope: b64(row.shareEnvelope),
            prevShareEnvelope: row.prevShareEnvelope ? b64(row.prevShareEnvelope) : null,
            prevKeyEpoch: row.prevKeyEpoch,
            createdAt: row.createdAt.toISOString(),
            /* Where this share's feed starts: sealed, so it counts nothing of the owner's. */
            cursor: row.feedCursor,
            granter: {
                id: row.granter.id,
                name: row.granter.name,
                email: row.granter.email,
                ...publicIdentity(row.granter),
            },
            node: granteeView(nodeView(row.node)),
            // A family share (docs/family-sharing-design.md 5): the family's name, who made the
            // share with the identity its record is checked under, and the record itself.
            family:
                row.record && row.recordSignature && row.recordMlDsaKey && row.familyName
                    ? {
                          name: row.familyName,
                          sharedBy: row.maker
                              ? {
                                    id: row.maker.id,
                                    name: row.maker.name,
                                    email: row.maker.email,
                                    ...publicIdentity(row.maker),
                                }
                              : null,
                          record: recordView({
                              statement: row.record,
                              signature: row.recordSignature,
                              mlDsaKey: row.recordMlDsaKey,
                          })!,
                      }
                    : null,
        })),
    };
}

/*
 * The same two lists with everybody named once beside the rows, their keys and the link that
 * brought them to those keys with them, and an id in each row (docs/identity-v3-design.md 2): a
 * person's keys are several times the size of what is shared with them. The link is always there,
 * for asking for it would tell the server whose older keys a device still has.
 */
export async function listSharedWithMeByPerson(userId: string) {
    const { shares } = await listSharedWithMe(userId);
    const people = new Map<string, PersonIdentity>();
    const named = (person: PersonIdentity) => {
        people.set(person.id, person);
        return person.id;
    };
    const rows = shares.map(({ granter, family, ...share }) => ({
        ...share,
        granterId: named(granter),
        family: family
            ? {
                  name: family.name,
                  sharedById: family.sharedBy && named(family.sharedBy),
                  record: family.record,
              }
            : null,
    }));
    return { shares: rows, people: await withUpgrades(people) };
}
export async function listSharedByMeByPerson(userId: string) {
    const { shares, links } = await listSharedByMe(userId);
    const people = new Map<string, PersonIdentity>();
    const rows = shares.map(({ grantee, granteeIdentity, ...share }) => {
        people.set(grantee.id, { ...grantee, ...granteeIdentity });
        return { ...share, granteeId: grantee.id };
    });
    return { shares: rows, links, people: await withUpgrades(people) };
}
type PersonIdentity = { id: string; name: string; email: string } & ReturnType<
    typeof publicIdentity
>;
async function withUpgrades(people: Map<string, PersonIdentity>) {
    const links = await authRepository.upgradeLinksOf([...people.keys()]);
    return [...people.values()].map((person) => {
        const link = links.get(person.id);
        // Not once those keys were replaced too: then a contact walks the links instead.
        return link && link.newKeyVersion === person.keyVersion
            ? { ...person, upgrade: link }
            : person;
    });
}

/* Bytes a person could free: the trash, and earlier versions of files. */
export async function storageBreakdown(userId: string, workspaceId: string) {
    await requireMember(userId, workspaceId);
    const breakdown = await driveRepository.getStorageBreakdown(workspaceId);
    return {
        trashBytes: breakdown.trashBytes.toString(),
        trashItems: breakdown.trashItems,
        trashUpTo: breakdown.trashUpTo === null ? null : String(breakdown.trashUpTo),
        supersededBytes: breakdown.supersededBytes.toString(),
        supersededVersions: breakdown.supersededVersions,
        removableBytes: breakdown.removableBytes.toString(),
        removableUpTo: breakdown.removableUpTo,
    };
}

/* How long a drive keeps its earlier versions (docs/version-history-design.md 1), for its members to see. */
export async function versionTime(userId: string, workspaceId: string): Promise<VersionTimeView> {
    await requireMember(userId, workspaceId);
    const time = await versionTimeRepository.readVersionTime(workspaceId, userId);
    if (!time) throw noWorkspace();
    const date = (at: number | null) => (at === null ? null : new Date(at).toISOString());
    return { ...time, changesAt: date(time.changesAt), goesAt: date(time.goesAt) };
}

const notYoursToChoose = () =>
    forbidden('Only a family manager can choose how long versions are kept.');
/* What choosing `keep` there would delete, for whoever is about to. Null where that can't be said in time. */
export async function shorterVersionTime(
    userId: string,
    workspaceId: string,
    keep: VersionTime,
): Promise<ShorterTimeView> {
    await requireHolder(userId, workspaceId, notYoursToChoose);
    await limited(`version-time:${userId}`, 30, 60_000);
    const goes = await versionTimeRepository.goneByShorter(workspaceId, keep);
    return { goes: goes && { versions: goes.versions, bytes: goes.bytes.toString() } };
}
/* `shown`: the time that was chosen as they were asked. Left out by an app from before it, which is held to nothing. */
export async function chooseVersionTime(
    userId: string,
    workspaceId: string,
    keep: VersionTime,
    shown?: VersionTime,
) {
    await requireHolder(userId, workspaceId, notYoursToChoose);
    switch (await versionTimeRepository.chooseVersionTime(workspaceId, userId, keep, shown)) {
        case 'stale':
            throw new DriveError(
                'stale',
                'How long versions are kept has changed. Choose again.',
                409,
            );
        case 'forbidden':
            throw notYoursToChoose();
        case 'no-plan':
            throw new DriveError(
                'conflict',
                'You need a paid plan to choose how long versions are kept.',
                409,
            );
        case 'unknown':
            throw new DriveError(
                'unavailable',
                'The plan couldn’t be checked. Try again later.',
                503,
            );
        case 'ok':
            return versionTime(userId, workspaceId);
    }
}

/*
 * Sealed workspace documents. Members only: a grantee holds node keys, never
 * the workspace key these are sealed under, so there is nothing to show them.
 */
export function documentView(row: driveRepository.DocumentRow): DocumentView {
    return {
        kind: row.kind,
        version: row.version,
        envelope: row.envelope.toString('base64url'),
        updatedAt: row.updatedAt.toISOString(),
        envelopeSuite: row.envelopeSuite,
    };
}
function documentKind(kind: string) {
    if (!DOCUMENT_KIND.test(kind)) throw new DriveError('invalid', 'Invalid document kind.');
    return kind;
}
const unknownDocumentKind = () =>
    new DriveError('invalid', 'This server does not keep that kind of document.');
/*
 * A kind some workspace may hold: one a shipped client writes (DOCUMENT_KINDS), in a personal drive
 * PERSONAL_DOCUMENT_KINDS too, and in a family's folder FAMILY_DOCUMENT_KINDS, while this server has what
 * they are for.
 */
function writableDocumentKind(kind: string) {
    const familyOnly = FAMILY_DOCUMENT_KINDS.includes(documentKind(kind));
    const personalOnly = PERSONAL_DOCUMENT_KINDS.includes(kind);
    const kept = familyOnly
        ? storageEnv.DRIVE_ADD_LINKS_ENABLED
        : personalOnly || DOCUMENT_KINDS.includes(kind);
    if (!kept) throw unknownDocumentKind();
    return { kind, familyOnly, personalOnly };
}
export async function workspaceDocument(userId: string, workspaceId: string, kind: string) {
    await requireMember(userId, workspaceId);
    const row = await driveRepository.getWorkspaceDocument(workspaceId, documentKind(kind));
    if (!row) return { document: null };
    const { workspaceKeyVersion } = row;
    // Said of these alone: a device that is behind the folder's key must not take one for damaged.
    const under = FAMILY_DOCUMENT_KINDS.includes(kind) ? { workspaceKeyVersion } : {};
    return { document: { ...documentView(row), ...under } };
}
export async function putWorkspaceDocument(
    userId: string,
    workspaceId: string,
    kind: string,
    /* `keyVersion`: the area key version it was sealed under; required in a family folder. */
    input: { version: number; envelope: string; keyVersion?: number },
) {
    await requireMember(userId, workspaceId);
    const result = await driveRepository.putWorkspaceDocument({
        workspaceId,
        ...writableDocumentKind(kind),
        version: input.version,
        envelope: documentEnvelope(input.envelope),
        writer: userId,
        keyVersion: input.keyVersion,
        limits: DOCUMENT_LIMITS,
    });
    if (result.status !== 'ok') throw documentRefused(result);
    return { document: documentView(result.document) };
}
export const DOCUMENT_LIMITS = { kinds: WORKSPACE_DOCUMENT_KINDS, bytes: WORKSPACE_DOCUMENT_BYTES };
export function documentRefused(
    result: Exclude<
        Awaited<ReturnType<typeof driveRepository.putWorkspaceDocument>>,
        { status: 'ok' }
    >,
) {
    if (result.status === 'not-kept-here') return unknownDocumentKind();
    if (result.status === 'key-changed')
        return new DriveError(
            'key-changed',
            'This folder’s keys changed. Check the family again, then try again.',
            409,
            { keyVersion: result.keyVersion },
        );
    if (result.status === 'stale')
        return stale({ document: result.document ? documentView(result.document) : null });
    return new DriveError(
        'document-limit',
        result.limit === 'kinds'
            ? `A workspace keeps at most ${WORKSPACE_DOCUMENT_KINDS} kinds of settings.`
            : 'This workspace’s settings are too large to save.',
        409,
        { limit: result.limit, ...DOCUMENT_LIMITS },
    );
}

/* Whether it is a moment as getStorageBreakdown writes one, and one there is: no 30 February. */
const isMoment = (text: string) => {
    const [, second] = /^(2\d{3}-\d\d-\d\dT\d\d:\d\d:\d\d)\.\d{6}Z$/.exec(text) ?? [];
    const at = new Date(`${second}Z`);
    return !Number.isNaN(at.getTime()) && at.toISOString() === `${second}.000Z`;
};

/*
 * Removes every file's earlier version now, a batch at a time; current versions are never touched.
 * Refused part of the way too, once the person no longer manages the family: the rest stay.
 * What `remaining` and `removable` count: DriveApi. With `upTo`, the `removableUpTo` of the storage somebody was shown,
 * both the removal and what it says is left are about those alone.
 */
export async function discardSupersededVersions(
    userId: string,
    workspaceId: string,
    { batch, upTo }: { batch?: number; upTo?: string } = {},
) {
    if (upTo !== undefined && !isMoment(upTo))
        throw new DriveError('invalid', 'That is not a time.', 400);
    await requireHolder(userId, workspaceId, notEveryVersion);
    const { status, purged } = await driveRepository.discardSupersededVersions(
        workspaceId,
        userId,
        { limit: batch, upTo },
    );
    if (status === 'forbidden') throw notEveryVersion();
    const left = await driveRepository.countSupersededVersions(workspaceId, upTo);
    return { purged, remaining: left.superseded, removable: left.removable };
}

/* A `trashUpTo` as it comes back from an app. Every number of 15 digits is a number to JavaScript too. */
export function changeNumber(upTo: string | undefined) {
    if (upTo === undefined) return undefined;
    if (!/^\d{1,15}$/.test(upTo))
        throw new DriveError('invalid', 'That is not what the storage said.', 400);
    return Number(upTo);
}

/*
 * Empties the trash a batch of roots at a time; the client calls until nothing remains. Refused part
 * of the way too, as discardSupersededVersions. With `upTo`, the `trashUpTo` of the storage somebody was
 * shown, both the emptying and what it says remains are about what was in it then and hasn't changed.
 * `waiting` as purgeNodes'.
 */
export async function emptyTrash(
    userId: string,
    workspaceId: string,
    { upTo, waiting }: { upTo?: string; waiting?: waitingRepository.WaitingTold[] } = {},
) {
    const counted = changeNumber(upTo);
    await requireHolder(userId, workspaceId, notWholeTrash);
    const result = await driveRepository.emptyTrash(workspaceId, {
        writer: userId,
        upTo: counted,
        waiting,
    });
    if (result.status === 'forbidden') throw notWholeTrash();
    return { purged: result.purged, remaining: result.remaining };
}

export async function listTrash(userId: string, workspaceId: string, after?: string) {
    await requireMember(userId, workspaceId);
    const result = await driveRepository.listTrash({ workspaceId, asking: userId, after });
    return {
        items: result.items.map((item) => ({
            node: nodeView(item.node),
            ancestors: item.ancestors.map(nodeView),
            parentTrashed: item.parentTrashed,
            mayDelete: item.mayDelete,
        })),
        nextCursor: result.nextCursor,
    };
}

/* ------------------------------------------------------------------------- */
/* Uploads                                                                    */
/* ------------------------------------------------------------------------- */

export type UploadBeginInput = {
    node:
        | ({ existing: false; id: string; idSeed?: string; parentId: string } & NodeEnvelopesInput)
        | {
              existing: true;
              id: string;
              keyEpoch: number;
              expectedVersionId: string | null;
              expectedParentId?: string | null;
              /*
               * A save from an editing session (docs/editing-design.md sections 3 and 6): the
               * session's random id, and the session's own version this save amends (it must be
               * `expectedVersionId`, current, this account's, made in this session within the hour).
               */
              editSessionId?: string | null;
              amends?: string | null;
          };
    versionId: string;
    versionIdSeed?: string;
    objectId: string;
    objectIdSeed?: string;
    contentKeyEnvelope: string;
    /* The name of the key it is sealed under. */
    keyId?: string;
    /* The writer's signature over the version statement: in suite 4 only with the hashes of all its parts. */
    versionSignature?: string;
    /* In suite 4: the parts whose addresses are wanted first. */
    parts?: HashedPart[];
    contentNonce: string;
    contentSuite: number;
    chunkCount: number;
    halves?: SignatureHalves;
    /* The whole object, trailer included: what is reserved and what the store must confirm. */
    ciphertextSize: string;
    /*
     * The file this new one moves here from another of the mover's workspaces, at the
     * version read (docs/families-shared-pool.md 3.8): completing the upload deletes
     * that file in the same transaction. Within one pool it reserves only what it
     * takes beyond what that file frees; across two, all of it. `changeSeq`: the file as the
     * mover's listing had it, so one renamed or moved since is refused (absent: not asked).
     */
    moveOf?: MoveOf;
};

export type UploadView = {
    id: string;
    nodeId: string;
    versionId: string;
    objectId: string | null;
    status: UploadRow['status'];
    chunkCount: number;
    ciphertextSize: string;
    expiresAt: string;
};

/* An upload whose object row is still there: the framing is known. */
type LiveUploadRow = UploadRow & {
    objectId: string;
    chunkSize: number;
    chunkCount: number;
    ciphertextSize: bigint;
};
function live(row: UploadRow): LiveUploadRow {
    if (
        row.objectId === null ||
        row.chunkCount === null ||
        row.ciphertextSize === null ||
        row.chunkSize === null
    )
        throw new DriveError('conflict', `This upload is ${row.status}.`, 409, {
            status: row.status,
        });
    return row as LiveUploadRow;
}

function uploadView(row: UploadRow): UploadView {
    return {
        id: row.id,
        nodeId: row.nodeId,
        versionId: row.versionId,
        objectId: row.objectId,
        status: row.status,
        chunkCount: row.chunkCount ?? 0,
        ciphertextSize: row.ciphertextSize?.toString() ?? '0',
        expiresAt: row.expiresAt.toISOString(),
        ...(row.partCheck === 'md5' && { partMd5: true as const }),
    };
}

/*
 * What the server can check about a declared object: that a last part of the
 * declared size can hold a chunk and a trailer, and that what it bounds (the
 * object less its tags) is no larger than the largest file allowed would be
 * once its thumbnail trailer is added and the whole is padded to its bucket.
 * The plaintext size itself is sealed in the envelope and never seen here.
 */
let maxPadded: bigint | undefined;
const MAX_PADDED_BYTES = () =>
    (maxPadded ??= BigInt(
        paddedLength(
            Number(storageEnv.DRIVE_MAX_FILE_BYTES) + THUMBNAIL_MAX_BYTES + CHUNK_TAG_BYTES,
        ),
    ));
/* The limit as it is said, in the units the apps use: rounded down, so a file of that size fits. */
export function sizeLimit(bytes: bigint) {
    const [unit, name] = bytes >= 1024n ** 3n ? [1024n ** 3n, 'GB'] : [1024n ** 2n, 'MB'];
    const tenths = (bytes * 10n) / unit;
    return `${tenths / 10n}${tenths % 10n ? `.${tenths % 10n}` : ''} ${name}`;
}
const tooLarge = () =>
    new DriveError(
        'too-large',
        `Files can be at most ${sizeLimit(storageEnv.DRIVE_MAX_FILE_BYTES)} on this server.`,
        413,
    );
export function parseCiphertextSize(value: string, chunkCount: number) {
    if (!Number.isInteger(chunkCount) || chunkCount < 1)
        throw new DriveError('invalid', 'Invalid chunk count.');
    if (chunkCount > MAX_PARTS) throw tooLarge();
    if (!/^[0-9]{1,16}$/.test(value)) throw new DriveError('invalid', 'Invalid object size.');
    const size = BigInt(value);
    if (!validObjectSize(Number(size), chunkCount))
        throw new DriveError('invalid', 'The object size does not fit its chunk count.');
    if (size - BigInt(CHUNK_TAG_BYTES * chunkCount) > MAX_PADDED_BYTES()) throw tooLarge();
    return size;
}

function presignParts(upload: UploadRow, from: number, count: number) {
    const row = live(upload);
    const ttl = row.audience ? QUEUED_PART_URL_TTL_SECONDS : PART_URL_TTL_SECONDS;
    return partUrls(row, from, count, ttl);
}
/* Where the parts of an open upload go, `count` of them `from` one on. */
export async function partUrls(
    row: { objectKey: string; multipartId: string; chunkCount: number; ciphertextSize: bigint },
    from: number,
    count: number,
    ttl = PART_URL_TTL_SECONDS,
) {
    const store = primaryStore();
    const total = row.chunkCount;
    const size = Number(row.ciphertextSize);
    const to = Math.min(total, from + count - 1);
    const parts = [];
    for (let partNumber = from; partNumber <= to; partNumber++) {
        const length = partLength(size, total, partNumber);
        parts.push({
            partNumber,
            length,
            url: await store.presignPart(row.objectKey, row.multipartId, partNumber, length, ttl),
        });
    }
    return {
        parts,
        urlExpiresAt: new Date(Date.now() + ttl * 1000).toISOString(),
    };
}

/* Whether this begins an upload whose stored bytes are signed: while the switch is on. */
const startsSigned = ({ contentSuite }: { contentSuite: number }) =>
    identityV3.files && contentSuite === SIGNED_CONTENT_SUITE;
/*
 * How the store checks the parts of an upload that begins: as it was opened, where this is a begin sent again
 * (`before`), and else as was found to work. Before the store has answered that once, nothing begins: a failure that
 * passes, with no word of when. A 503 that has `retryInSeconds` is what the apps call "Making room" (making-room.ts).
 */
async function checkFor(before: UploadRow | undefined, found: () => Promise<PartCheck | null>) {
    const check = before?.partCheck ?? (await found());
    if (check) return check;
    throw new DriveError('unavailable', 'This didn’t go through. Try again in a moment.', 503);
}
const updateToUpload = (data?: unknown) =>
    new DriveError('unsupported', 'Update HushOS to upload.', 409, data);

/* What one begin asks of the repository, once everything that needs no database has been checked. */
function uploadToBegin(workspaceId: string, input: UploadBeginInput, check?: PartCheck) {
    requireMadeFor(workspaceId, [
        ...(input.node.existing
            ? []
            : [{ kind: 'node' as const, id: input.node.id, seed: input.node.idSeed }]),
        { kind: 'version', id: input.versionId, seed: input.versionIdSeed },
        { kind: 'object', id: input.objectId, seed: input.objectIdSeed },
    ]);
    if (input.node.existing && input.node.amends && !input.node.editSessionId)
        throw new DriveError('invalid', 'Only a save in an editing session amends a version.');
    // An older suite than 3 would hand the server the file's exact size.
    const signed = startsSigned(input);
    if (input.contentSuite !== CONTENT_SUITE && !signed) throw updateToUpload();
    if (!signed && input.versionSignature === undefined)
        throw new DriveError('invalid', 'Invalid envelope.');
    return {
        workspaceId,
        node: input.node.existing
            ? {
                  existing: true as const,
                  id: input.node.id,
                  keyEpoch: input.node.keyEpoch,
                  expectedVersionId: input.node.expectedVersionId,
                  ...(input.node.expectedParentId && {
                      expectedParentId: input.node.expectedParentId,
                  }),
                  ...(input.node.editSessionId && {
                      editSession: {
                          id: input.node.editSessionId,
                          amends: input.node.amends ?? null,
                      },
                  }),
              }
            : {
                  existing: false as const,
                  id: input.node.id,
                  parentId: input.node.parentId,
                  envelopes: envelopes(input.node),
              },
        version: {
            id: input.versionId,
            contentKeyEnvelope: versionEnvelope(input.contentKeyEnvelope, input.contentSuite),
            signature:
                input.versionSignature === undefined ? null : signature(input.versionSignature),
            keyId: namedKey(input),
        },
        ...(signed && check && { bytes: { parts: hashedParts(input.parts ?? [], check), check } }),
        object: {
            id: input.objectId,
            objectKey: objectKey(workspaceId, input.objectId),
            contentSuite: input.contentSuite,
            chunkSize: CHUNK_SIZE,
            chunkCount: input.chunkCount,
            contentNonce: decodeEnvelope(input.contentNonce, 16),
            ciphertextSize: parseCiphertextSize(input.ciphertextSize, input.chunkCount),
        },
    };
}

/*
 * Begin: the store's multipart upload is opened first (an abandoned one costs
 * nothing until parts arrive and is swept), then the reservation and pending rows
 * are written in one transaction; where nothing came of that, the multipart upload is let go of again.
 */
export async function beginUpload(userId: string, workspaceId: string, input: UploadBeginInput) {
    const check = startsSigned(input)
        ? await checkFor(
              (await driveRepository.uploadsOfVersions(workspaceId, userId, [input.versionId]))[0],
              () => partCheck().now(),
          )
        : undefined;
    const asked = uploadToBegin(workspaceId, input, check);
    if (input.node.existing) await requireAccess(userId, workspaceId, input.node.id, 'editor');
    else await requireAccess(userId, workspaceId, input.node.parentId, 'editor');
    // A move is between the mover's own workspaces (their files, their family's folders), never
    // into or out of something shared with them; the repository asks again under the locks.
    if (input.moveOf) {
        if (input.node.existing || input.moveOf.workspaceId === workspaceId)
            throw new DriveError('invalid', 'A move makes a new file in another workspace.');
        await requireMember(userId, workspaceId);
        await requireMember(userId, input.moveOf.workspaceId);
    }
    const row = await reserveUpload({
        ...asked,
        userId,
        halves: requestHalves(input.halves),
        multipartId: await primaryStore().createMultipart(
            asked.object.objectKey,
            undefined,
            check && openedFor(check),
        ),
        expiresAt: new Date(Date.now() + UPLOAD_TTL_HOURS * 3600 * 1000),
        ...(input.moveOf && { moveOf: input.moveOf }),
    });
    const parts = asked.bytes
        ? // As the upload was opened, which the same begin may have done just before this one.
          await partAddresses(row, hashedParts(input.parts ?? [], row.partCheck ?? 'off'))
        : await presignParts(row, 1, MAX_PART_URLS_PER_REQUEST);
    return { upload: uploadView(row), ...parts };
}

/* Parts in suite 4 as a request has them, read once, with what the PUT of each has to say. */
const hashedParts = (parts: readonly HashedPart[], check: PartCheck) =>
    parts.map(({ partNumber, sha256, md5 }) => {
        const hash = decodeEnvelope(sha256, 32);
        const its = { hash, md5: md5 === undefined ? undefined : decodeEnvelope(md5, 16) };
        const headers = partHeaders(check, its);
        // Before anything of the request is taken.
        if (!headers) throw needsMd5();
        return { partNumber, ...its, headers };
    });
/* Where these parts go: only for hashes that were written down (takeParts), and good for no other bytes. */
async function partAddresses(upload: UploadRow, parts: ReturnType<typeof hashedParts>) {
    const { objectKey: key, multipartId, chunkCount, ciphertextSize, audience } = live(upload);
    const ttl = audience ? QUEUED_PART_URL_TTL_SECONDS : PART_URL_TTL_SECONDS;
    const store = primaryStore();
    const urlExpiresAt = new Date(Date.now() + ttl * 1000).toISOString();
    const each = parts.map(async ({ partNumber, headers }) => {
        const length = partLength(Number(ciphertextSize), chunkCount, partNumber);
        const url = await store.presignPart(key, multipartId, partNumber, length, ttl, { headers });
        return { partNumber, length, url, headers };
    });
    return { parts: await Promise.all(each), urlExpiresAt };
}
/* What came of an upload's hashes and signature, where they weren't taken. */
type PartsRefused = Exclude<uploadPartsRepository.TakenParts, { status: 'ok' }>;
function partsRefused(refused: PartsRefused): DriveError {
    switch (refused.status) {
        case 'hash-changed':
            return new DriveError(
                'hash-changed',
                'This file changed while it was uploading. Upload it again.',
                409,
                { parts: refused.parts },
            );
        case 'needs-md5':
            return needsMd5();
        case 'signature-due':
            return signatureDue();
        case 'parts-due':
            return partsDue(refused.parts, refused.count);
        case 'bad-signature':
            return badSignature({ contentRoot: refused.root });
        case 'no-such-part':
            return new DriveError('invalid', 'Invalid part number.');
    }
}
const NOT_WHOLE = 'This didn’t upload whole. Upload it again.';
const needsMd5 = () => new DriveError('needs-md5', 'This didn’t go through. Try again.', 409);
/* What was sent of an upload in suite 4 is lost, and the upload let go of. */
const startOver = () => new DriveError('start-over', NOT_WHOLE, 409);
const signatureDue = () =>
    new DriveError('signature-due', 'This upload isn’t signed yet. Try again.', 409);
/* `parts`: the first of the `count` that aren't there. */
const partsDue = (parts: number[], count: number) =>
    new DriveError('parts-due', 'Some of this file hasn’t arrived yet.', 409, { parts, count });

/* Closes an upload at the store. Left open by a failure here, the store drops it by itself. */
export const closeUpload = (at: { objectKey: string; multipartId: string }) =>
    primaryStore()
        .abortMultipart(at.objectKey, at.multipartId)
        .catch(() => {});
/*
 * Writes down an upload that was just opened at the store, which is closed there again when nothing came of
 * it: an answer that `keeps` says no to, or a failure. Not where the database may have committed one that it
 * says yes to, and only the answer was lost: the row then names the upload, and the same begin sent again goes
 * on with it.
 */
export async function noteUpload<T>(
    at: { objectKey: string; multipartId: string },
    write: () => Promise<T>,
    keeps: (result: T) => boolean,
) {
    let result;
    try {
        result = await write();
    } catch (error) {
        if (!driveRepository.mayHaveCommitted(error, keeps)) await closeUpload(at);
        throw error;
    }
    if (!keeps(result)) await closeUpload(at);
    return result;
}

/* Begin's second half, its multipart upload open at the store. */
async function reserveUpload(input: driveRepository.UploadBegin) {
    const { userId, workspaceId } = input;
    const result = await noteUpload(
        { objectKey: input.object.objectKey, multipartId: input.multipartId },
        () => driveRepository.beginUpload(input),
        // Begun before and its answer lost: that one is gone on with, not what was opened just now.
        (begun) => begun.status === 'ok' && !begun.again,
    );
    if (result.status !== 'ok') {
        switch (result.status) {
            case 'over-quota':
                throw await overQuota(userId, workspaceId, result.free);
            case 'making-room':
                throw makingRoom();
            case 'not-found':
                throw notFound();
            case 'forbidden':
                throw forbidden();
            case 'audience-changed':
                throw audienceChanged(result.audience);
            case 'held':
                throw new driveRepository.AccessEndedError('held');
            case 'trashed':
                throw trashed();
            case 'frozen':
                throw frozen();
            case 'rotating':
                // A family folder's key change has not reached the folder yet: the client waits.
                throw rotating();
            case 'parent-trashed':
                throw parentTrashed();
            case 'too-deep':
                throw tooDeep();
            case 'stale':
                // A new version names the one current now ({ currentVersionId }, null for a file
                // gone from the folder its save was held to): someone else's, or still the one the
                // save started from (a key that moved, an amend refused).
                throw stale(
                    'currentVersionId' in result
                        ? {
                              currentVersionId: result.currentVersionId,
                              // An amend the session's version no longer takes (not a key that moved).
                              ...('amendRefused' in result && { amendRefused: true }),
                          }
                        : undefined,
                );
            case 'bad-signature':
                throw 'root' in result ? partsRefused(result) : badSignature();
            case 'conflict':
                throw new DriveError('conflict', 'An item with this id already exists.', 409);
            case 'invalid':
                throw new DriveError('invalid', 'A move makes a new file in another workspace.');
            case 'policy':
                throw movePolicy();
            case 'move-stale':
                throw moveStale();
            case 'move-not-theirs':
                throw moveNotTheirs();
            case 'moving':
                throw new DriveError('conflict', 'This file is already being moved.', 409);
            case 'expired':
                throw uploadExpired();
            case 'unsupported':
                // The form before version 3 keys, from an account that has them: an app that was open before
                // it got them reads the identity again, as for `upgraded`.
                throw updateToUpload({ identity: 'upgraded' });
            default:
                throw partsRefused(result);
        }
    }
    const row = await driveRepository.getUpload(workspaceId, result.uploadId);
    if (!row) throw notFound();
    return row;
}

async function openUpload(userId: string, workspaceId: string, uploadId: string) {
    await requireUploadAccess(userId, workspaceId, uploadId);
    const row = await driveRepository.getUpload(workspaceId, uploadId);
    if (!row) throw uploadGone();
    return row;
}

const uploadGone = () => new DriveError('not-found', 'This upload no longer exists.', 404);

/* Refuses one that takes no more parts, and says which it is: finished or let go of, or out of time. */
function requireOpen({ status, expiresAt }: { status: string; expiresAt: Date }) {
    if (status !== 'open')
        throw new DriveError('conflict', `This upload is ${status}.`, 409, { status });
    if (expiresAt.getTime() <= Date.now()) throw uploadExpired();
}

/*
 * More presigned part URLs; they expire (presignParts) and can always be reissued. Whoever began the
 * upload has its time again from then on: a large file takes longer than a day on a slow line.
 */
export async function uploadPartUrls(
    userId: string,
    workspaceId: string,
    uploadId: string,
    from: number,
    count: number,
) {
    const row = await openUpload(userId, workspaceId, uploadId);
    requireOpen(row);
    // In suite 4 an address is given for a hash (uploadParts).
    if (row.contentSuite === SIGNED_CONTENT_SUITE)
        throw new DriveError('invalid', 'The addresses of these parts are given for their hashes.');
    if (!Number.isInteger(from) || from < 1 || from > (row.chunkCount ?? 0))
        throw new DriveError('invalid', 'Invalid part number.');
    const now = await driveRepository.extendUpload(workspaceId, uploadId, userId, {
        hours: row.audience ? QUEUED_UPLOAD_TTL_HOURS : UPLOAD_TTL_HOURS,
        most: UPLOAD_MOST_HOURS,
    });
    if (!now) throw uploadGone();
    // It may have been finished, or have ended, since it was read.
    requireOpen(now);
    const { expiresAt } = now;
    return {
        ...(await presignParts(row, from, Math.min(Math.max(1, count), MAX_PART_URLS_PER_REQUEST))),
        uploadExpiresAt: expiresAt.toISOString(),
    };
}

/*
 * Addresses for more parts of an upload in suite 4, by the hashes of what will be sent to them: each hash is written
 * down first, and an address for it can be asked for again. The version's signature comes with the last ones and is
 * checked before any of them is answered. The upload's time runs on as uploadPartUrls has it.
 */
export async function uploadParts(
    userId: string,
    workspaceId: string,
    uploadId: string,
    input: { parts: HashedPart[]; versionSignature?: string } & WithHalves,
) {
    const row = await openUpload(userId, workspaceId, uploadId);
    const parts = hashedParts(input.parts, row.partCheck ?? 'off');
    const taken = await uploadPartsRepository.addParts(
        { workspaceId, id: uploadId },
        userId,
        {
            parts,
            signature:
                input.versionSignature === undefined ? null : signature(input.versionSignature),
            halves: requestHalves(input.halves),
        },
        {
            hours: row.audience ? QUEUED_UPLOAD_TTL_HOURS : UPLOAD_TTL_HOURS,
            most: UPLOAD_MOST_HOURS,
        },
    );
    switch (taken.status) {
        case 'ok':
            return {
                ...(await partAddresses(taken.upload, parts)),
                uploadExpiresAt: taken.expiresAt.toISOString(),
                signed: taken.signed,
            };
        case 'not-found':
            throw uploadGone();
        case 'forbidden':
            throw forbidden();
        case 'held':
            throw new driveRepository.AccessEndedError('held');
        case 'ended':
            throw new DriveError('conflict', `This upload is ${taken.uploadStatus}.`, 409, {
                status: taken.uploadStatus,
            });
        case 'expired':
            throw uploadExpired();
        case 'unsigned-suite':
            throw new DriveError('invalid', 'The parts of this upload have no hashes.');
        default:
            throw partsRefused(taken);
    }
}

/* The upload's state and the parts the store already holds, for a resume. */
export async function getUploadState(
    userId: string,
    workspaceId: string,
    uploadId: string,
): Promise<UploadState> {
    const row = await openUpload(userId, workspaceId, uploadId);
    // By the form as well: the suite goes with the object, once an upload was let go of.
    if (row.contentSuite === SIGNED_CONTENT_SUITE || row.partCheck) return signedState(userId, row);
    if (row.status !== 'open') return { upload: uploadView(row), parts: [] };
    const parts = await primaryStore().listParts(row.objectKey, row.multipartId);
    return { upload: uploadView(row), parts: parts ?? [] };
}
/* The same in suite 4 (UploadState): what the store has first, and then how the upload stands. */
async function signedState(userId: string, before: UploadRow): Promise<UploadState> {
    const { workspaceId, id } = before;
    const contentSuite = SIGNED_CONTENT_SUITE;
    const stored = before.status === 'open' ? await listedParts(userId, before) : [];
    const now = await uploadPartsRepository.uploadNow({ workspaceId, id });
    if (!now) throw uploadGone();
    const upload = uploadView(now.row);
    if (!now.going) return { upload, parts: [], contentSuite };
    const { signed, runs } = now.going;
    return {
        upload,
        // Null: it is one object there already, and nothing of it is missing.
        parts: stored ? wholeParts(live(now.row), stored) : allParts(live(now.row)),
        contentSuite,
        signed,
        hashes: runs.map(({ from, hashes }) => ({ from, hashes: hashes.toString('base64url') })),
    };
}
const allParts = ({ chunkCount, ciphertextSize }: LiveUploadRow) =>
    Array.from({ length: chunkCount }, (_, at) => ({
        partNumber: at + 1,
        etag: '',
        size: partLength(Number(ciphertextSize), chunkCount, at + 1),
    }));

/*
 * A file's name record sealed again as its upload ends, by whoever began it: renameNode's fields.
 * It lands with the file, or not at all when the name or the keys changed meanwhile: the node
 * answered says which, by its version.
 */
export type CompletedNameInput = {
    metadataVersion: number;
    keyEpoch: number;
    metadataEnvelope: string;
    /* Over the version the envelope will have: `metadataVersion + 1`. */
    metadataSignature: string;
    /* A replaced file's change number, from a member's device; a new file has none. */
    changeSeq?: number;
};

/* A finished upload, seen as whoever asks stands when it was settled, not when they asked. */
const completed = (result: {
    status: 'published' | 'completed';
    node: NodeRow | null;
    shareId: string | null;
}) => ({
    status: 'completed' as const,
    // Not for one that was completed before: what it answers with may be someone else's change.
    published: result.status === 'published',
    node: result.node ? viewFor(result)(result.node) : null,
});
/* `error`, for an upload that was kept (an audience's): until when it may still be finished. */
const keeping = (error: DriveError, { keptUntil }: { keptUntil?: Date }) =>
    keptUntil
        ? new DriveError(error.code, error.message, error.status, {
              ...(error.data as object | undefined),
              keptUntil: keptUntil.toISOString(),
          })
        : error;

/* `size`, `checksum`: where the store listed it. */
type Part = { partNumber: number; etag: string; size?: number; checksum?: string };
type Completion = {
    userId: string;
    workspaceId: string;
    uploadId: string;
    /* Left out in suite 4, and only there: the server asks the store for them (partsAtStore). */
    parts?: Part[];
    name?: CompletedNameInput;
    audience?: Buffer;
    halves?: RequestHalves;
};

/*
 * Complete, in the design's three steps. Between one and three the store does the
 * work; a failure there leaves the upload `completing`, which expiry resolves.
 */
export async function completeUpload(
    userId: string,
    workspaceId: string,
    uploadId: string,
    parts?: Part[],
    name?: CompletedNameInput,
    halves?: SignatureHalves,
) {
    const access = await requireUploadAccess(userId, workspaceId, uploadId);
    requireOwnNumber(access, name?.changeSeq);
    const asked = {
        userId,
        workspaceId,
        uploadId,
        parts,
        name,
        halves: requestHalves(halves),
    };
    const before = parts ? null : await driveRepository.getUpload(workspaceId, uploadId);
    const started = await startCompletion(asked, await partsToFinish(asked, before));
    if (!('row' in started)) return started;
    return settleUpload(asked, started.row, await storeUpload(started));
}

/*
 * What the store lists of an upload in suite 4, or null once it is one object there, or over. Where the store says that
 * it knows no such upload, nobody has finished it since, and there is no object either, whatever was sent is lost: the
 * upload is let go of, and its app starts over. Only in the store's own words (`listParts`, `head`): any other answer,
 * or none, is an error and changes nothing.
 */
async function listedParts(userId: string, { workspaceId, id, objectKey, multipartId }: UploadRow) {
    const store = primaryStore();
    const stored = await store.listParts(objectKey, multipartId);
    if (stored) return stored;
    if (await store.head(objectKey)) return null;
    const over = await driveRepository.abortUpload(workspaceId, id, { by: userId });
    // Finishing or over by now, as its row says under its lock, or not theirs to let go of: the caller hears which.
    if (over.status !== 'ok' || over.alreadyAborted) return null;
    throw startOver();
}

/*
 * The parts of an upload in suite 4 to finish it with; null once the store has made them one object. Asked before
 * anything is changed: one that isn't all there stays open, and its app sends what is missing. To one that is finishing
 * nothing more can be sent: what becomes of it is storeUpload's.
 */
async function partsAtStore(userId: string, row: LiveUploadRow): Promise<Part[] | null> {
    const stored = await listedParts(userId, row);
    if (!stored) return null;
    const due = missingParts(row, stored);
    if (due.length && row.status === 'open')
        throw partsDue(due.slice(0, MAX_PART_URLS_PER_REQUEST), due.length);
    return stored;
}

/*
 * Before step one: the parts to finish it with, as the request lists them or, in suite 4, the store. Whether a list
 * that was sent fits the upload is asked as its row is read under its lock, so `before` is only for one without.
 */
async function partsToFinish({ userId, parts }: Completion, before: UploadRow | null | undefined) {
    if (parts) return parts;
    const signed = before?.contentSuite === SIGNED_CONTENT_SUITE;
    // The suite of one that ended may be gone with its object: it is told what it came to, below.
    if (before?.contentSuite && !signed)
        throw new DriveError('invalid', 'Every part must be listed exactly once.');
    const waits = before && signed && ['open', 'completing'].includes(before.status);
    return waits ? partsAtStore(userId, live(before)) : null;
}

/* Step one: what it came to when it was completed before, or the upload to finish. */
async function startCompletion(
    { userId, workspaceId, uploadId, parts, name, audience, halves }: Completion,
    stored: Part[] | null,
) {
    const started = await driveRepository.startCompleting(
        workspaceId,
        uploadId,
        userId,
        name && {
            ...name,
            metadataEnvelope: metadataEnvelope(name.metadataEnvelope),
            metadataSignature: signature(name.metadataSignature),
        },
        audience,
        halves,
        parts?.length,
    );
    switch (started.status) {
        case 'not-found':
            throw new DriveError('not-found', 'This upload no longer exists.', 404);
        case 'forbidden':
            throw forbidden();
        case 'held':
            throw new driveRepository.AccessEndedError('held');
        case 'bad-signature':
            throw badSignature();
        case 'no-audience':
            throw noAudience();
        case 'signature-due':
            throw signatureDue();
        case 'aborted':
            throw new DriveError('conflict', 'This upload was cancelled.', 409);
        case 'expired':
            throw uploadExpired();
        case 'parts-missing':
            throw new DriveError('invalid', 'Every part must be listed exactly once.');
        case 'completed':
            return completed(started);
        case 'conflicted':
            throw new DriveError('conflict', 'This file changed while it was uploading.', 409, {
                conflicted: true,
            });
    }
    return { row: live(started.upload), parts: stored };
}

/* Step two, at the store: the object whole, also when an earlier request made it so. Null where there is none. */
async function storeUpload({ row, parts }: { row: LiveUploadRow; parts: Part[] | null }) {
    const store = primaryStore();
    const { objectKey, multipartId } = row;
    if (!parts) return store.head(objectKey);
    const finish = (those: Part[]) =>
        store.completeMultipart(
            objectKey,
            multipartId,
            [...those].sort((a, b) => a.partNumber - b.partNumber),
        );
    if (row.contentSuite !== SIGNED_CONTENT_SUITE) return finish(parts);
    // In suite 4 with what the store lists, and twice, since a part may have come after the first list.
    for (const list of [async () => parts, () => store.listParts(objectKey, multipartId)]) {
        const those = await list();
        if (!those) return store.head(objectKey);
        if (missingParts(row, those).length) continue;
        try {
            return await finish(those);
        } catch (error) {
            // Garage goes on listing a part once a repeat of it broke off, and finishes no upload with it. Its app,
            // which goes by the same list, would never send that part again.
            if (!lacksPart(error)) throw error;
        }
    }
    // It isn't whole, by the store's own word, and nothing more can be sent to it: it is let go of (settleUpload), unless
    // another request has made the object since, or has begun to finish it since and may have a newer list.
    return store.head(objectKey);
}

/* Step three: published, or why not. */
async function settleUpload(
    { userId, workspaceId, uploadId }: Completion,
    row: LiveUploadRow,
    stored: { size: number } | null,
) {
    const finished = await driveRepository.finishCompleting(
        workspaceId,
        uploadId,
        stored ? BigInt(stored.size) : null,
        userId,
        stored || row.contentSuite !== SIGNED_CONTENT_SUITE ? undefined : row.completingAt,
    );
    const kept = 'keptUntil' in finished ? { keptUntil: finished.keptUntil } : {};
    switch (finished.status) {
        case 'published':
        case 'completed':
            return completed(finished);
        case 'conflicted':
            throw keeping(
                new DriveError('conflict', 'This file changed while it was uploading.', 409, {
                    conflicted: true,
                    currentVersionId: finished.currentVersionId,
                }),
                kept,
            );
        case 'audience-changed':
            throw keeping(audienceChanged(finished.audience), kept);
        case 'size-mismatch':
            await primaryStore()
                .abortMultipart(row.objectKey, row.multipartId)
                .catch(() => {});
            if (row.contentSuite === SIGNED_CONTENT_SUITE) throw startOver();
            throw new DriveError('invalid', NOT_WHOLE, 409);
        case 'signature-due':
            throw signatureDue();
        case 'purged':
            throw new DriveError(
                'not-found',
                'The folder this was going to no longer exists.',
                404,
            );
        case 'move-stale':
            throw moveStale();
        case 'move-not-theirs':
            throw moveNotTheirs();
        case 'move-busy':
            throw moveBusy();
        case 'frozen':
            throw frozen();
        case 'parent-trashed':
            throw keeping(parentTrashed(), kept);
        case 'forbidden':
            throw forbidden();
        case 'held':
            if ('keptUntil' in finished) throw keeping(paused(), kept);
            throw new driveRepository.AccessEndedError('held');
        case 'not-found':
            throw new DriveError('not-found', 'This upload no longer exists.', 404);
        case 'not-completing':
            throw new DriveError('conflict', `This upload is ${finished.uploadStatus}.`, 409);
    }
}

/* A fresh content-key envelope either way, so a fresh signature over the version where it lands. */
export type UploadAttachInput = NamesKey &
    (
        | {
              mode: 'same-node';
              keyEpoch: number;
              contentKeyEnvelope: string;
              versionSignature: string;
          }
        | {
              mode: 'sibling';
              node: { id: string; idSeed?: string; parentId: string } & NodeEnvelopesInput;
              contentKeyEnvelope: string;
              versionSignature: string;
          }
    );

/*
 * Attach publishes a conflicted upload's finished object under fresh keys: the
 * same node when only the key epoch moved, or a new sibling when the version did.
 * The repository checks every epoch against the tree as it is now.
 */
export async function attachUpload(
    userId: string,
    workspaceId: string,
    uploadId: string,
    input: UploadAttachInput,
    halves?: SignatureHalves,
) {
    // Before the upload is looked up (attachOne asks too late for that): the answer to a wrong id
    // says nothing about whether the upload exists.
    if (input.mode === 'sibling')
        requireMadeFor(workspaceId, [{ kind: 'node', id: input.node.id, seed: input.node.idSeed }]);
    await requireUploadAccess(userId, workspaceId, uploadId);
    return attachOne(userId, workspaceId, uploadId, input, requestHalves(halves));
}

/* One upload's new keys: the repository asks for access too, under its lock. */
async function attachOne(
    userId: string,
    workspaceId: string,
    uploadId: string,
    input: UploadAttachInput,
    halves?: RequestHalves,
    audience?: Buffer,
) {
    if (input.mode === 'sibling')
        requireMadeFor(workspaceId, [{ kind: 'node', id: input.node.id, seed: input.node.idSeed }]);
    const result = await driveRepository.attachUpload(
        workspaceId,
        uploadId,
        input.mode === 'same-node'
            ? {
                  mode: 'same-node',
                  audience,
                  userId,
                  halves,
                  keyEpoch: input.keyEpoch,
                  contentKeyEnvelope: sealedVersion(input.contentKeyEnvelope),
                  versionSignature: signature(input.versionSignature),
                  keyId: namedKey(input),
              }
            : {
                  mode: 'sibling',
                  audience,
                  userId,
                  halves,
                  node: {
                      id: input.node.id,
                      parentId: input.node.parentId,
                      ...envelopes(input.node),
                  },
                  contentKeyEnvelope: sealedVersion(input.contentKeyEnvelope),
                  versionSignature: signature(input.versionSignature),
                  keyId: namedKey(input),
              },
        userId,
    );
    switch (result.status) {
        case 'published':
        case 'completed':
            return completed(result);
        case 'not-found':
            throw new DriveError('not-found', 'This upload no longer exists.', 404);
        case 'no-audience':
            throw noAudience();
        case 'audience-changed':
            throw audienceChanged(result.audience);
        case 'expired':
            throw uploadExpired();
        case 'not-conflicted':
            throw new DriveError('conflict', `This upload is ${result.uploadStatus}.`, 409, {
                status: result.uploadStatus,
            });
        case 'conflicted':
            throw new DriveError(
                'conflict',
                'This file changed again while it was being attached.',
                409,
                { conflicted: true, currentVersionId: result.currentVersionId },
            );
        case 'purged':
            throw new DriveError(
                'not-found',
                'The folder this was going to no longer exists.',
                404,
            );
        case 'frozen':
            throw frozen();
        case 'rotating':
            // A family folder's key change has not reached the folder yet: the client waits.
            throw rotating();
        case 'forbidden':
            throw forbidden();
        case 'held':
            throw new driveRepository.AccessEndedError('held');
        case 'parent-trashed':
            throw parentTrashed();
        case 'too-deep':
            throw tooDeep();
        case 'stale':
            throw stale();
        case 'move-stale':
            throw moveStale();
        case 'move-not-theirs':
            throw moveNotTheirs();
        case 'move-busy':
            throw moveBusy();
        case 'bad-signature':
            throw badSignature();
        case 'bad-envelope':
            throw new DriveError('invalid', 'Invalid envelope.');
        case 'conflict':
            throw new DriveError('conflict', 'An item with this id already exists.', 409);
    }
}

/*
 * Uploads in batches, for a phone's backup, which finishes with nobody watching
 * (docs/photos-design.md 3.3 and 3.9). Each file goes through the same steps as one alone, in a
 * transaction of its own, and is answered for itself, in the order asked: one bad file stops none of
 * the others, and what was answered is saved. Sending a batch again is safe, its answer lost.
 *
 * Every file says who the person agreed may open the folder it lands in (`audience`), which single
 * uploads are never asked. Only for members of the drive: someone who writes through a share isn't
 * told who else can open the folder.
 */
type Tried<T> = { value: T } | { error: unknown };
export async function tried<T>(work: () => Promise<T>): Promise<Tried<T>> {
    try {
        return { value: await work() };
    } catch (error) {
        return { error };
    }
}
/* What an earlier step came to, taken one step further unless it failed. */
const next = <T, U>(before: Tried<T>, step: (value: T) => Promise<U>): Promise<Tried<U>> =>
    'error' in before ? Promise.resolve(before) : tried(() => step(before.value));

/* How many of a batch's calls to the store run at once. */
const STORE_CALLS = 8;
async function eachAtStore<T, U>(items: readonly T[], work: (item: T, at: number) => Promise<U>) {
    const results = Array.from<U>({ length: items.length });
    const rest = items.entries();
    const lane = async () => {
        for (const [at, item] of rest) results[at] = await work(item, at);
    };
    await Promise.all(Array.from({ length: STORE_CALLS }, lane));
    return results;
}
/* One after another: they would only queue on the workspace's lock, a database connection each. */
export async function inTurn<T, U>(items: readonly T[], work: (item: T, at: number) => Promise<U>) {
    const results: U[] = [];
    for (const [at, item] of items.entries()) results.push(await work(item, at));
    return results;
}

export function uploadRefused(id: string, error: unknown): UploadRefusedView {
    const refused = (code: UploadRefusedView['code'], message: string, data?: unknown) => ({
        id,
        status: 'refused' as const,
        code,
        message,
        ...(data !== undefined && { data: data as UploadRefusedView['data'] }),
    });
    if (error instanceof DriveError) return refused(error.code, error.message, error.data);
    if (error instanceof driveRepository.AccessEndedError) {
        const { code, message } = error.reason === 'held' ? paused() : notFound();
        return refused(code, message);
    }
    if (error instanceof driveRepository.OutdatedIdentityError)
        return refused('unsupported', 'Update HushOS to save changes.');
    if (error instanceof driveRepository.UpgradedIdentityError)
        return uploadRefused(id, upgraded());
    if (error instanceof driveRepository.NeedsIdentityV3Error)
        return uploadRefused(id, needsIdentityV3());
    // The store or the database failed for this one. The others go on; it can be sent again.
    log.error({ message: 'An upload in a batch failed', failure: sanitizeFailure(error) });
    return refused('unavailable', 'This didn’t go through. Try again in a moment.');
}

export async function requireUploadBatch(
    kind: 'begin' | 'complete' | 'attach' | 'take-in',
    userId: string,
    workspaceId: string,
    ids: string[],
) {
    if (ids.length < 1 || ids.length > MAX_UPLOAD_BATCH)
        throw new DriveError('invalid', `Send between 1 and ${MAX_UPLOAD_BATCH} files at a time.`);
    if (new Set(ids).size !== ids.length) throw new DriveError('invalid', 'A file is named twice.');
    const key = hashToken(`drive:upload-batch:${kind}:user:${userId}`);
    if (!(await authRepository.consumeRateLimit(key, UPLOAD_BATCHES_PER_MINUTE, 60_000)))
        throw new DriveError('conflict', 'Too many requests. Please try again shortly.', 429);
    await requireMember(userId, workspaceId);
}

type BatchFile = Omit<UploadBeginInput, 'node' | 'moveOf'> & {
    node:
        | ({ existing: false; id: string; idSeed?: string } & NodeEnvelopesInput)
        | { existing: true; id: string; keyEpoch: number; expectedVersionId: string };
};
/*
 * Begins up to MAX_UPLOAD_BATCH files in one folder: new ones, and new versions of files in it. Its
 * uploads last longer than one alone, and so do their part addresses. A file with shares or links of
 * its own has an audience of its own: a batch of its own too.
 */
export async function beginUploads(
    userId: string,
    workspaceId: string,
    input: { parentId: string; audience: string; files: BatchFile[] } & WithHalves,
) {
    const { parentId, files } = input;
    const ids = files.map((file) => file.versionId);
    await requireUploadBatch('begin', userId, workspaceId, ids);
    const audience = decodeEnvelope(input.audience, 32);
    const open = await driveRepository.audienceOf(workspaceId, parentId);
    if (!open) throw notFound();
    // Asked again of each as it is begun; here so that nothing is opened at the store in vain.
    const changed = !audience.equals(driveRepository.audienceDigest(open));
    const halves = requestHalves(input.halves);
    const begun = await driveRepository.uploadsOfVersions(workspaceId, userId, ids);
    // Waited for once, however many files need it.
    let form: Promise<PartCheck | null> | undefined;
    const found = () => (form ??= partCheck().now());
    const opened = await eachAtStore(files, (file) =>
        tried(async () => {
            const { node, ...rest } = file;
            const signed = startsSigned(file);
            const check = signed
                ? await checkFor(
                      begun.find((row) => row.versionId === file.versionId),
                      found,
                  )
                : undefined;
            const asked = uploadToBegin(
                workspaceId,
                {
                    ...rest,
                    node: node.existing
                        ? { ...node, expectedParentId: parentId }
                        : { ...node, parentId },
                },
                check,
            );
            const { objectKey: key } = asked.object;
            // Of another suite it isn't this one: refused as its ids are taken. The suite goes with the object.
            const before = begun.find(
                (row) =>
                    row.versionId === file.versionId &&
                    row.objectKey === key &&
                    [null, file.contentSuite].includes(row.contentSuite),
            );
            // One in suite 4 that is still open is compared under its lock, and only what is taken there gets an address.
            if (before && !(signed && before.status === 'open')) return { row: before };
            // Only a new file: a new version is asked of the file as well as the folder, and one
            // shared by itself always differs from `open`. beginUploadOnce asks that.
            if (changed && !node.existing && !before) throw audienceChanged(open);
            const multipartId = await primaryStore().createMultipart(
                key,
                undefined,
                check && openedFor(check),
            );
            return { asked, multipartId, parts: file.parts };
        }),
    );
    const results = await inTurn(opened, (step) =>
        next(step, async (file) => {
            const row =
                file.row ??
                (await reserveUpload({
                    ...file.asked,
                    userId,
                    audience,
                    halves,
                    multipartId: file.multipartId,
                    expiresAt: new Date(Date.now() + QUEUED_UPLOAD_TTL_HOURS * 3600 * 1000),
                }));
            // Sent already, or let go of since: nothing more to send.
            if (row.status !== 'open')
                return { parts: [], urlExpiresAt: row.expiresAt.toISOString(), row };
            if (row.expiresAt.getTime() <= Date.now()) throw uploadExpired();
            const addresses =
                row.contentSuite === SIGNED_CONTENT_SUITE
                    ? partAddresses(
                          row,
                          hashedParts(
                              ('parts' in file && file.parts) || [],
                              row.partCheck ?? 'off',
                          ),
                      )
                    : presignParts(row, 1, BATCH_PART_URLS);
            return { ...(await addresses), row };
        }),
    );
    return {
        results: results.map((result, at) => {
            if ('error' in result) return uploadRefused(ids[at]!, result.error);
            const { row, ...parts } = result.value;
            return { id: ids[at]!, status: 'begun' as const, upload: uploadView(row), ...parts };
        }),
    };
}

/* Each upload's answer once it is a file, or why it isn't. */
type Landed = ReturnType<typeof completed>;
const landings = (ids: string[], results: Tried<Landed>[]) => ({
    results: results.map((result, at) =>
        'error' in result
            ? uploadRefused(ids[at]!, result.error)
            : { ...result.value, id: ids[at]! },
    ),
});

/* Completes uploads begun in batches; also ones refused before, by a new yes (startCompleting). */
export async function completeUploads(
    userId: string,
    workspaceId: string,
    uploads: { id: string; audience: string; parts?: Part[]; name?: CompletedNameInput }[],
    sent?: SignatureHalves,
) {
    const ids = uploads.map((upload) => upload.id);
    const holdTo = (parts: number[]) => {
        if (parts.reduce((sum, count) => sum + count, 0) > MAX_BATCH_PARTS)
            throw new DriveError('invalid', `Send at most ${MAX_BATCH_PARTS} parts at a time.`);
    };
    holdTo(uploads.map(({ parts }) => parts?.length ?? 0));
    await requireUploadBatch('complete', userId, workspaceId, ids);
    // Before the store is asked for any: the parts it would list count as those that are sent.
    const listless = uploads.filter(({ parts }) => !parts).map(({ id }) => id);
    const rows = new Map(
        listless.length
            ? (await driveRepository.getUploads(workspaceId, listless)).map((row) => [row.id, row])
            : [],
    );
    holdTo(uploads.map(({ id, parts }) => parts?.length ?? rows.get(id)?.chunkCount ?? 0));
    const halves = requestHalves(sent);
    const listed = await eachAtStore(uploads, ({ id: uploadId, audience, parts, name }) =>
        tried(async () => {
            const asked = {
                userId,
                workspaceId,
                uploadId,
                parts,
                name,
                audience: decodeEnvelope(audience, 32),
                halves,
            };
            const before = rows.get(uploadId);
            // What the store has of it is for whoever may write there. Of one that ended nothing is asked at the store,
            // and what it came to is told as it is read under its lock (startCompleting): a file that landed and was
            // deleted since isn't "not found", or its phone would send it again.
            if (before && ['open', 'completing'].includes(before.status))
                await requireUploadAccess(userId, workspaceId, uploadId);
            return { asked, parts: await partsToFinish(asked, before) };
        }),
    );
    const started = await inTurn(listed, (one) =>
        next(one, async ({ asked, parts }) => ({
            asked,
            step: await startCompletion(asked, parts),
        })),
    );
    const stored = await eachAtStore(started, (one) =>
        next(one, async ({ asked, step }) =>
            'row' in step ? { asked, row: step.row, object: await storeUpload(step) } : step,
        ),
    );
    const settled = await inTurn(stored, (one) =>
        next(one, async (step) =>
            'row' in step ? settleUpload(step.asked, step.row, step.object) : step,
        ),
    );
    return landings(ids, settled);
}

/*
 * New keys for uploads whose folder or file got new ones while they were on their way, nothing of them
 * sent again: a new file goes in as a new item (`sibling`), a new version as itself (`same-node`).
 */
export async function attachUploads(
    userId: string,
    workspaceId: string,
    uploads: { id: string; audience: string; attach: UploadAttachInput }[],
    sent?: SignatureHalves,
) {
    const ids = uploads.map((upload) => upload.id);
    await requireUploadBatch('attach', userId, workspaceId, ids);
    const halves = requestHalves(sent);
    return landings(
        ids,
        await inTurn(uploads, ({ id, audience, attach }) =>
            tried(() =>
                attachOne(userId, workspaceId, id, attach, halves, decodeEnvelope(audience, 32)),
            ),
        ),
    );
}

/*
 * Whoever began an upload may cancel it, also once their access ended or dropped to viewer: the
 * bytes it reserves are the folder owner's. Anyone else needs an editor's access, and so does
 * hearing what became of one (the repository settles both under its lock).
 */
export async function abortUpload(userId: string, workspaceId: string, uploadId: string) {
    const result = await driveRepository.abortUpload(workspaceId, uploadId, { by: userId });
    switch (result.status) {
        case 'not-found':
            throw new DriveError('not-found', 'This upload no longer exists.', 404);
        case 'forbidden':
            throw forbidden();
        case 'held':
            throw new driveRepository.AccessEndedError('held');
        // `data.upload` says which, for a client cleaning up after itself (the save path): a
        // finishing upload is asked about again, a finished one is a file (or version) that landed.
        case 'completing':
            throw new DriveError(
                'conflict',
                'This upload is finishing and cannot be cancelled.',
                409,
                { upload: 'completing' },
            );
        case 'completed':
            throw new DriveError('conflict', 'This upload already finished.', 409, {
                upload: 'completed',
            });
        case 'ok':
            if (!result.alreadyAborted)
                await primaryStore()
                    .abortMultipart(result.upload.objectKey, result.upload.multipartId)
                    .catch(() => {});
            return { aborted: true };
    }
}

/* ------------------------------------------------------------------------- */
/* Thumbnails                                                                 */
/* ------------------------------------------------------------------------- */

/*
 * A thumbnail is the trailer of its version's object, and only the envelope
 * says whether there is one, so this is a presigned GET for each ready version's
 * object, for up to 100 at once, without the read that opening the file records.
 * The client fetches the trailer's range and decrypts it in the worker. Of suite 4 without the list of hashes: the
 * envelope has the thumbnail's own.
 */
export async function thumbnailUrls(userId: string, workspaceId: string, versionIds: string[]) {
    const { ids, ttl } = await readableVersions(
        userId,
        workspaceId,
        [...new Set(versionIds)].slice(0, THUMBNAIL_BATCH),
    );
    const { urls, urlExpiresAt } = await presignObjects(workspaceId, ids, ttl);
    return { urls, urlExpiresAt };
}

/* The rows come back too, for callers that record the read; they hold bigints and never go on the wire. */
async function presignObjects(workspaceId: string, ids: string[], ttl: number, hashes = false) {
    const rows = await driveRepository.getVersionsForDownload(workspaceId, ids);
    const files = rows.map(({ version, objectKey }) => ({ ...version, objectKey }));
    const { addresses, urlExpiresAt } = await addressesOf(files, ttl, { hashes });
    const urls = rows.map((row, at) => ({ versionId: row.version.id, ...addresses[at]! }));
    return { rows, urls, urlExpiresAt };
}

/* ------------------------------------------------------------------------- */
/* Downloads                                                                  */
/* ------------------------------------------------------------------------- */

/* Presigned GETs for up to 100 versions at once, for a zip; versions not ready are left out. */
export async function downloadUrls(
    userId: string,
    workspaceId: string,
    versionIds: string[],
    hashes = false,
) {
    const { ids, ttl } = await readableVersions(
        userId,
        workspaceId,
        [...new Set(versionIds)].slice(0, THUMBNAIL_BATCH),
    );
    return presignDownloads(workspaceId, ids, ttl, hashes);
}

async function presignDownloads(workspaceId: string, ids: string[], ttl: number, hashes: boolean) {
    const { rows, urls, urlExpiresAt } = await presignObjects(workspaceId, ids, ttl, hashes);
    for (const row of rows)
        void driveRepository.touchObjectRead(row.version.objectId).catch(() => {});
    return { urls, urlExpiresAt };
}

/*
 * A presigned GET for a version's object, good for an hour and reissued on
 * demand. The client fetches chunk-aligned ranges from it and decrypts each
 * chunk as it arrives; the response carries the framing it needs to do so.
 */
export async function downloadUrl(
    userId: string,
    workspaceId: string,
    versionId: string,
    hashes = false,
) {
    const access = await requireVersionAccess(userId, workspaceId, versionId, 'viewer');
    if (access.role === 'owner')
        return presignDownload(workspaceId, versionId, DOWNLOAD_URL_TTL_SECONDS, hashes);
    const presigned = await presignDownload(workspaceId, versionId, SHARE_URL_TTL_SECONDS, hashes);
    return { ...presigned, node: granteeView(presigned.node) };
}

async function presignDownload(
    workspaceId: string,
    versionId: string,
    ttl: number,
    hashes: boolean,
) {
    const result = await driveRepository.getVersionForDownload(workspaceId, versionId);
    if (result.status === 'not-found') throw notFound();
    if (result.status === 'not-ready')
        throw new DriveError(
            'conflict',
            result.objectStatus === 'missing'
                ? 'This file’s data couldn’t be found on the server.'
                : 'This file is still being uploaded.',
            409,
        );
    const { addresses, urlExpiresAt } = await addressesOf(
        [{ ...result.version, objectKey: result.objectKey }],
        ttl,
        { hashes },
    );
    void driveRepository.touchObjectRead(result.version.objectId).catch(() => {});
    return {
        ...addresses[0]!,
        urlExpiresAt,
        node: nodeView(result.node),
        version: versionView(result.version)!,
    };
}

/* ------------------------------------------------------------------------- */
/* Links                                                                      */
/* ------------------------------------------------------------------------- */

export const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;
export const hashToken = (token: string | Buffer) => createHash('sha256').update(token).digest();

/*
 * `viewerId`: whom it is served to. Only the link's maker is served its private note, or null for none.
 * What opens an edit link again is a member's to see, as the list is: in My files, its maker's alone.
 */
export function linkView(
    row: Awaited<ReturnType<typeof driveRepository.listNodeLinks>>[number],
    viewerId: string,
) {
    return {
        id: row.id,
        keyEpoch: row.keyEpoch,
        secretEnvelope: row.secretEnvelope ? b64(row.secretEnvelope) : null,
        hasPassword: row.hasPassword,
        kdfVersion: row.kdfVersion,
        expiresAt: row.expiresAt?.toISOString() ?? null,
        // By the rule and the clock `openedTo` counts it out (packages/db/src/drive.ts).
        ...(row.expiresAt && row.expiresAt <= new Date() ? { ended: true as const } : {}),
        useCount: row.useCount,
        lastUsedAt: row.lastUsedAt?.toISOString() ?? null,
        createdAt: row.createdAt.toISOString(),
        ...(row.sharedById === viewerId
            ? { noteEnvelope: row.noteEnvelope && b64(row.noteEnvelope) }
            : {}),
        sharedById: row.sharedById,
        recordDigest: recordDigestOf(row.record ?? null),
        record: storedRecord(row),
        ...generationView(row),
    };
}
/* What a family's managers have to choose for a link since somebody went, and since when (keepLink). */
export const choiceView = (row: { choice: string | null; choiceSince: Date | null }) =>
    row.choice && row.choiceSince
        ? {
              choice: {
                  after: row.choice as 'left' | 'removed',
                  since: row.choiceSince.toISOString(),
              },
          }
        : {};
/*
 * What more there is to say of a link that lets people edit, and of one that did: the number its next
 * keys go on from. Nothing of any other link, nor of any while DRIVE_EDIT_LINKS_ENABLED is off.
 */
function generationView(row: Awaited<ReturnType<typeof driveRepository.listNodeLinks>>[number]) {
    if (!storageEnv.DRIVE_EDIT_LINKS_ENABLED || row.generation === 0) return {};
    return {
        generation: row.generation,
        ...(row.role === 'editor'
            ? {
                  edit: {
                      writerRecord: b64(row.writerRecord!),
                      writerRecordKeyVersion: row.writerRecordKeyVersion,
                      spaceLimit: row.spaceLimit?.toString() ?? null,
                      ...choiceView(row),
                  },
              }
            : {}),
    };
}

/*
 * Owners alone make links. The token is minted here, stored only as a hash,
 * and returned once; the fragment secret was never sent. Expiry is capped so a
 * forgotten link does not outlive the year.
 */
export async function createLink(
    userId: string,
    workspaceId: string,
    nodeId: string,
    input: {
        linkId: string;
        linkIdSeed?: string;
        token: string;
        keyEpoch: number;
        linkEnvelope: string;
        linkSalt: string;
        secretEnvelope: string;
        hasPassword: boolean;
        expiresAt: string | null;
        /* The item's change number as its maker saw it: refused (stale) once it has another. */
        changeSeq?: number;
        /* The version the link is for: refused (stale, naming the current one) once it isn't current. */
        expectedVersionId?: string;
        /* In a family folder, the record its maker signed (docs/family-sharing-design.md 2). */
        record?: ShareRecordView | null;
    },
) {
    requireMadeFor(workspaceId, [{ kind: 'link', id: input.linkId, seed: input.linkIdSeed }]);
    await requireMember(userId, workspaceId);
    if (!TOKEN_PATTERN.test(input.token)) throw new DriveError('invalid', 'Invalid link token.');
    const result = await driveRepository.createLink({
        id: input.linkId,
        workspaceId,
        nodeId,
        granterUserId: userId,
        tokenHash: hashToken(input.token),
        keyEpoch: input.keyEpoch,
        linkEnvelope: decodeEnvelope(input.linkEnvelope, SIZES.keyEnvelope),
        linkSalt: decodeEnvelope(input.linkSalt, 16),
        secretEnvelope: linkSecretEnvelope(input.secretEnvelope),
        hasPassword: input.hasPassword,
        expiresAt: linkExpiry(input.expiresAt) ?? null,
        changeSeq: input.changeSeq,
        expectedVersionId: input.expectedVersionId ?? null,
        record: recordInput(input.record),
    });
    switch (result.status) {
        case 'invalid':
            throw badRecord();
        case 'not-found':
            throw notFound();
        case 'frozen':
            throw frozen();
        case 'trashed':
            throw trashed();
        case 'stale':
            throw stale();
        case 'version-moved':
            throw stale({ currentVersionId: result.currentVersionId, versionMoved: true });
        case 'conflict':
            throw new DriveError('conflict', 'A link with this id already exists.', 409);
        case 'too-many-links':
            throw new DriveError(
                'too-many-links',
                'This has as many links as it can have. Turn one off first.',
                409,
            );
        case 'family-sharing':
            throw familySharing();
        case 'ok': {
            const made = { ...result.link, sharedById: userId };
            return { link: linkView(made, userId), changeSeq: result.changeSeq };
        }
    }
}

/* An expiry, if any, must lie ahead and within a year, so a forgotten link does not outlive it. */
export function linkExpiry(value: string | null | undefined) {
    if (value === null || value === undefined) return value;
    const expiresAt = new Date(value);
    const max = Date.now() + 366 * 24 * 3600 * 1000;
    if (Number.isNaN(expiresAt.getTime()) || expiresAt.getTime() <= Date.now())
        throw new DriveError('invalid', 'Choose an expiry in the future.');
    if (expiresAt.getTime() > max)
        throw new DriveError('invalid', 'A link can last at most a year.');
    return expiresAt;
}

/* An end date that must be there: of a link through which something comes in. */
export function linkEndDate(value: string) {
    const at = linkExpiry(value);
    if (!at) throw noEndDate();
    return at;
}
export const noEndDate = () => new DriveError('invalid', 'Choose an end date.');

/* The least such a link may be given to use. There is no most: no link gets past the storage there is. */
export const MIN_LINK_SPACE = 100n * 1024n * 1024n;
export function linkSpace(value: string | null) {
    if (value === null) return null;
    const bytes = /^[0-9]{1,16}$/.test(value) ? BigInt(value) : 0n;
    if (bytes < MIN_LINK_SPACE) throw new DriveError('invalid', 'Choose at least 100 MB.');
    return bytes;
}

/*
 * Owners change a link's password (a fresh seal of the same secret) or expiry, and its maker what they
 * noted about it; the link stays the same.
 */
export async function updateLink(
    userId: string,
    workspaceId: string,
    linkId: string,
    input: {
        keyEpoch: number;
        seal?: {
            linkEnvelope: string;
            linkSalt: string;
            hasPassword: boolean;
            secretEnvelope?: string;
        };
        expiresAt?: string | null;
        noteEnvelope?: string | null;
        spaceLimit?: string | null;
    },
) {
    await requireMember(userId, workspaceId);
    const result = await driveRepository.updateLink({
        userId,
        workspaceId,
        linkId,
        keyEpoch: input.keyEpoch,
        seal: input.seal
            ? {
                  linkEnvelope: decodeEnvelope(input.seal.linkEnvelope, SIZES.keyEnvelope),
                  linkSalt: decodeEnvelope(input.seal.linkSalt, 16),
                  hasPassword: input.seal.hasPassword,
                  ...(input.seal.secretEnvelope
                      ? { secretEnvelope: linkSecretEnvelope(input.seal.secretEnvelope) }
                      : {}),
              }
            : undefined,
        expiresAt: input.expiresAt === undefined ? undefined : linkExpiry(input.expiresAt),
        noteEnvelope:
            typeof input.noteEnvelope === 'string'
                ? decodeEnvelope(input.noteEnvelope, SIZES.linkNote)
                : input.noteEnvelope,
        spaceLimit:
            input.spaceLimit === undefined || !storageEnv.DRIVE_EDIT_LINKS_ENABLED
                ? undefined
                : linkSpace(input.spaceLimit),
    });
    switch (result.status) {
        // An app from before them, which would leave it a view link's password, or none of the end dates.
        case 'other-kind':
            throw new DriveError('unsupported', 'Update HushOS to change this link.', 426);
        case 'not-found':
            throw new DriveError('not-found', 'This link no longer exists.', 404);
        case 'frozen':
            throw frozen();
        case 'stale':
            throw stale();
        case 'family-sharing':
            throw familySharing();
        case 'forbidden':
            throw notYours();
        case 'ok':
            return { link: linkView(result.link, userId), changeSeq: result.changeSeq };
    }
}

export async function listNodeLinks(userId: string, workspaceId: string, nodeId: string) {
    await requireMember(userId, workspaceId);
    const links = await driveRepository.listNodeLinks(workspaceId, nodeId);
    return { links: links.map((row) => linkView(row, userId)) };
}

export async function revokeLink(userId: string, workspaceId: string, linkId: string) {
    await requireMember(userId, workspaceId);
    const revoked = await driveRepository.revokeLink(workspaceId, linkId, userId);
    if (!revoked) throw new DriveError('not-found', 'This link no longer exists.', 404);
    if (revoked === 'forbidden') throw notYours();
    if (revoked === 'ended') throw new DriveError('ended', 'This link no longer exists.', 404);
    return { revoked: true };
}

export const linkGone = () => new DriveError('not-found', 'This link no longer works.', 404);

/*
 * The visitor routes once took the token in their path, where reverse proxies
 * log it. Those paths now refuse with 410 and say what to do, rather than 404,
 * which an old client would show as a dead link.
 */
export function linkPathRetired(): never {
    throw new DriveError('unsupported', 'Update HushOS to open links.', 410);
}

/*
 * Every visit is bounded per address and per token: the token is the only
 * secret the server ever sees, and a token cannot be guessed at any useful
 * rate under these limits.
 */
export async function limitLink(token: string, address: string) {
    if (!TOKEN_PATTERN.test(token)) throw linkGone();
    await addressLimit(address);
    await limited(`link:token:${token}`, 120, 60_000);
}
/* What one address may ask of links in a minute, of either kind. */
export const addressLimit = (address: string) => limited(`link:address:${address}`, 300, 60_000);
export async function limited(what: string, most: number, during: number) {
    if (!(await authRepository.consumeRateLimit(hashToken(what), most, during)))
        throw new DriveError('conflict', 'Too many requests. Please try again shortly.', 429);
}

/*
 * What a link's visitor sees of a node and its versions: no signer and no
 * signature (absent, not null), and not the owner's change sequence. A visitor
 * has no account and no pins, so a signature buys them nothing they could
 * check, while testing it against keys from contact lookup would tell an
 * anonymous holder of the URL who wrote the files. `workspaceId` stays: it is
 * bound into every envelope.
 *
 * Of the linked item itself, also nothing of the folder it lies in (visitorView).
 */
export type VisitorVersionView = Omit<
    VersionView,
    'createdAt' | 'signer' | 'signature' | 'rekey' | 'originDropped' | 'byLink'
>;
export type VisitorNodeView = Omit<
    NodeView,
    | 'metadataSigner'
    | 'metadataSignature'
    | 'metadataRekey'
    | 'metadataOriginDropped'
    | 'currentVersion'
> & { currentVersion: VisitorVersionView | null };
/* A re-keyed record's origin names its writer and carries a signature too: dropped with the rest. */
function visitorVersion(version: VersionView): VisitorVersionView {
    const {
        createdAt: _createdAt,
        signer: _signer,
        signature: _signature,
        rekey: _rekey,
        originDropped: _dropped,
        byLink: _byLink,
        ...rest
    } = version;
    return rest;
}
/*
 * What stands for the linked item's folder, for its key as sealed in that folder and for the epoch
 * it was sealed at. A visitor opens the linked item with the link's own envelope and never asks for
 * what is above it, so none of the three is used; but every app reads them as a node's, so they stay
 * and keep their form. An id no folder has, rather than null, which means the top of a drive.
 */
const NO_FOLDER = '00000000-0000-4000-8000-000000000000';
const NO_KEY_ENVELOPE = b64(Buffer.alloc(SIZES.keyEnvelope));
/* `linkedId`: the item the link is on, which is told apart from what lies in it. */
function visitorView(node: NodeView, linkedId: string): VisitorNodeView {
    const {
        metadataSigner: _signer,
        metadataSignature: _signature,
        metadataRekey: _rekey,
        metadataOriginDropped: _dropped,
        frozen: _frozen,
        currentVersion,
        ...rest
    } = node;
    return {
        ...rest,
        ...(node.id === linkedId
            ? {
                  parentId: NO_FOLDER,
                  parentKeyEpoch: 1,
                  keyEnvelope: NO_KEY_ENVELOPE,
                  prevKeyEnvelope: null,
                  prevKeyEpoch: null,
                  prevParentKeyEpoch: null,
              }
            : {}),
        changeSeq: null,
        currentVersion: currentVersion ? visitorVersion(currentVersion) : null,
    };
}

export async function openLink(token: string, address: string) {
    await limitLink(token, address);
    const resolved = await driveRepository.resolveLink(hashToken(token));
    if (!resolved) throw linkGone();
    const edited =
        storageEnv.DRIVE_EDIT_LINKS_ENABLED && resolved.link.role === 'editor'
            ? await editLinksRepository.resolveEditLink({
                  linkId: resolved.link.id,
                  generation: resolved.link.generation,
              })
            : undefined;
    // It ended, or went to the Trash, since the line above.
    if (edited === null) throw linkGone();
    void driveRepository.touchLink(resolved.link.id).catch(() => {});
    return {
        link: {
            id: resolved.link.id,
            workspaceId: resolved.link.workspaceId,
            keyEpoch: resolved.link.keyEpoch,
            hasPassword: resolved.link.hasPassword,
            kdfVersion: resolved.link.kdfVersion,
            linkSalt: b64(resolved.link.linkSalt),
            linkEnvelope: b64(resolved.link.linkEnvelope),
            expiresAt: resolved.link.expiresAt?.toISOString() ?? null,
            // Which keys the page makes, where it lets people edit, and whether it only shows for now.
            ...(edited
                ? {
                      edit: {
                          generation: resolved.link.generation,
                          ...(edited.edits ? {} : { paused: true as const }),
                      },
                  }
                : {}),
        },
        node: visitorView(nodeView(resolved.node), resolved.node.id),
    };
}

export async function linkChildren(
    token: string,
    address: string,
    parentId: string,
    after?: string,
) {
    await limitLink(token, address);
    const access = await driveRepository.authorizeLink(hashToken(token), parentId);
    if (!access) throw linkGone();
    const result = await driveRepository.listChildren({
        workspaceId: access.workspaceId,
        parentId,
        after,
        boundary: access.boundary,
    });
    if (result.status !== 'ok') throw linkGone();
    const view = (row: Parameters<typeof nodeView>[0]) =>
        visitorView(nodeView(row), access.boundary);
    return {
        folder: view(result.folder),
        ancestors: result.ancestors.map(view),
        children: result.children.map(view),
        nextCursor: result.nextCursor,
    };
}

export async function linkDownloadUrl(
    token: string,
    address: string,
    versionId: string,
    hashes = false,
) {
    await limitLink(token, address);
    const { workspaceId, linkedId, allowed } = await driveRepository.authorizeLinkVersions(
        hashToken(token),
        [versionId],
    );
    if (!workspaceId || !linkedId || !allowed.has(versionId)) throw linkGone();
    const presigned = await presignDownload(workspaceId, versionId, SHARE_URL_TTL_SECONDS, hashes);
    return {
        ...presigned,
        node: visitorView(presigned.node, linkedId),
        version: visitorVersion(presigned.version),
    };
}

export async function linkDownloadUrls(
    token: string,
    address: string,
    versionIds: string[],
    hashes = false,
) {
    await limitLink(token, address);
    const { workspaceId, allowed } = await driveRepository.authorizeLinkVersions(
        hashToken(token),
        [...new Set(versionIds)].slice(0, THUMBNAIL_BATCH),
    );
    if (!workspaceId) return { urls: [], urlExpiresAt: new Date().toISOString() };
    return presignDownloads(workspaceId, [...allowed], SHARE_URL_TTL_SECONDS, hashes);
}

export async function linkThumbnailUrls(token: string, address: string, versionIds: string[]) {
    await limitLink(token, address);
    const { workspaceId, allowed } = await driveRepository.authorizeLinkVersions(
        hashToken(token),
        [...new Set(versionIds)].slice(0, THUMBNAIL_BATCH),
    );
    if (!workspaceId) return { urls: [], urlExpiresAt: new Date().toISOString() };
    const { urls, urlExpiresAt } = await presignObjects(
        workspaceId,
        [...allowed],
        SHARE_URL_TTL_SECONDS,
    );
    return { urls, urlExpiresAt };
}

/* ------------------------------------------------------------------------- */
/* Reports                                                                    */
/* ------------------------------------------------------------------------- */

/*
 * Anyone who can see a node through a link or a share can report it. The
 * reporter's device seals the node key to every operator; the server checks
 * that the reporter really can see the node, bounds how often anyone files,
 * and freezes the subtree. Operators triage from the snapshot, so nothing the
 * owner does afterwards empties a report.
 */

export const REPORT_CATEGORIES = [
    'csam',
    'terrorism',
    'ncii',
    'malware',
    'copyright',
    'harassment',
    'other',
] as const;
export type ReportCategory = (typeof REPORT_CATEGORIES)[number];
const RETIRED_REPORT_ENVELOPE_BYTES = SIZES.report[1];
const REPORT_ENVELOPE_BYTES: readonly number[] = [SIZES.report[2], SIZES.reportV3];
const REPORTS_PER_HOUR = 20;

type ReportRow =
    Awaited<ReturnType<typeof reportsRepository.getReport>> extends infer R
        ? R extends { report: infer T }
            ? T
            : never
        : never;

/* How the reporter could see it. Neither a link nor a share: it is in their own Drive. */
function viaOf(report: ReportRow) {
    if (report.linkId) return 'link' as const;
    if (report.shareId) return 'share' as const;
    // A release clears the share: which of the two it was can't be told any more.
    return report.releasedAt ? null : ('drive' as const);
}
function reportView(report: ReportRow, uploaderSuspended = false) {
    return {
        id: report.id,
        workspaceId: report.workspaceId,
        nodeId: report.nodeId,
        nodeKind: report.nodeKind ?? ('page' as const),
        keyEpoch: report.keyEpoch,
        via: viaOf(report),
        category: report.category,
        reason: report.reason,
        reporter: { userId: report.reporterUserId, email: report.reporterEmail },
        uploader: {
            userId: report.uploaderUserId,
            email: report.uploaderEmail,
            suspended: uploaderSuspended,
        },
        status: report.status,
        heldAt: report.heldAt?.toISOString() ?? null,
        releasedAt: report.releasedAt?.toISOString() ?? null,
        evidenceStatus: report.evidenceStatus,
        itemCount: report.itemCount,
        itemsTruncated: report.itemsTruncated,
        filedWith: report.filedWith,
        filedReference: report.filedReference,
        resolvedAt: report.resolvedAt?.toISOString() ?? null,
        createdAt: report.createdAt.toISOString(),
        updatedAt: report.updatedAt.toISOString(),
    };
}
function reportEventView(event: reportsRepository.ReportEventRow) {
    return {
        id: event.id,
        actorUserId: event.actorUserId,
        action: event.action,
        note: event.note,
        createdAt: event.createdAt.toISOString(),
    };
}
function evidenceRequestView(row: reportsRepository.EvidenceRequestRow) {
    return {
        id: row.id,
        status: row.status,
        urls: row.urls ?? null,
        urlExpiresAt: row.urlExpiresAt?.toISOString() ?? null,
        error: row.error,
        createdAt: row.createdAt.toISOString(),
    };
}
/* A snapshot row as the node the client already knows how to open. */
function reportItemView(item: reportsRepository.ReportItemRow, workspaceId: string): NodeView {
    // A released report's snapshot keeps no envelopes; the routes refuse it before this.
    if (!item.keyEnvelope || !item.metadataEnvelope) throw reportReleased();
    const version: VersionView | null =
        item.versionId && item.objectId && item.contentKeyEnvelope && item.contentNonce
            ? {
                  id: item.versionId,
                  objectId: item.objectId,
                  contentKeyEnvelope: b64(item.contentKeyEnvelope),
                  status: 'ready',
                  objectStatus: 'ready',
                  contentSuite: item.contentSuite ?? CONTENT_SUITE,
                  ...rootView(item.contentRoot),
                  chunkSize: item.chunkSize ?? CHUNK_SIZE,
                  chunkCount: item.chunkCount ?? 1,
                  contentNonce: b64(item.contentNonce),
                  plaintextSize: item.plaintextSize?.toString() ?? null,
                  ciphertextSize: (item.ciphertextSize ?? 0n).toString(),
                  readyAt: null,
                  signer: item.versionSigner,
                  signature: item.versionSignature ? b64(item.versionSignature) : null,
                  // Snapshots keep only the origin's signer (in the row), not the origin (D10).
                  rekey: null,
                  originDropped: null,
                  ...(item.versionUnopened ? { unopened: true as const } : {}),
              }
            : null;
    return {
        id: item.nodeId,
        workspaceId,
        parentId: item.parentId,
        kind: item.kind,
        keyEpoch: item.keyEpoch,
        parentKeyEpoch: item.parentKeyEpoch,
        keyEnvelope: b64(item.keyEnvelope),
        prevKeyEnvelope: null,
        prevKeyEpoch: null,
        prevParentKeyEpoch: null,
        metadataVersion: item.metadataVersion,
        metadataEnvelope: b64(item.metadataEnvelope),
        currentVersion: version,
        trashedAt: null,
        changeSeq: null,
        createdAt: item.createdAt.toISOString(),
        updatedAt: item.createdAt.toISOString(),
        envelopeSuite: DRIVE_ENVELOPE_SUITE,
        metadataSigner: item.metadataSigner,
        metadataSignature: item.metadataSignature ? b64(item.metadataSignature) : null,
        metadataRekey: null,
        metadataOriginDropped: null,
        ...(item.metadataUnopened ? { metadataUnopened: true as const } : {}),
    };
}
const reportGone = () => new DriveError('not-found', 'This report does not exist.', 404);

/* Who a report is sealed to. Empty means this instance takes no reports yet. */
function servedOperator(o: Parameters<typeof publicIdentity>[0] & { userId: string }) {
    return { ...publicIdentity(o), userId: o.userId };
}

/*
 * A report key envelope as sealed now: suite 2, 1224 bytes, X25519 and ML-KEM-768 together, or
 * suite 3, 1704 bytes, to an operator on version 3 keys; the repository holds it to theirs.
 * Suite 1, 112 bytes under X25519 alone, is a client that has not updated, told so with 409.
 * Those stored before are still served to the operators they were sealed to.
 */
function reportEnvelope(value: string) {
    const bytes = decodeEnvelope(value, undefined, SIZES.reportV3);
    if (bytes.length === RETIRED_REPORT_ENVELOPE_BYTES)
        throw new DriveError('unsupported', 'Update HushOS to report this.', 409);
    if (!REPORT_ENVELOPE_BYTES.includes(bytes.length))
        throw new DriveError('invalid', 'Invalid report envelope.');
    return bytes;
}

const operatorsChanged = () =>
    new DriveError('stale', 'Something changed while you were writing. Try again.', 409);

export async function reportOperators() {
    const operators = await reportsRepository.listOperators();
    return { operators: operators.map(servedOperator) };
}

/* `network` is what the hourly limit counts; `address` is exactly where the report came from. */
export type Reporter = { userId: string | null; address: string; network: string };
/* What every report says, whatever it is about. */
export type ReportInput = {
    id: string;
    reportIdSeed?: string;
    category: ReportCategory;
    reason: string;
    reporterEmail: string | null;
    keys: { operatorUserId: string; keyEnvelope: string }[];
};

export async function limitReports(actor: Reporter) {
    const limits = [hashToken(`report:address:${actor.network}`)];
    if (actor.userId) limits.push(hashToken(`report:user:${actor.userId}`));
    for (const key of limits)
        if (!(await authRepository.consumeRateLimit(key, REPORTS_PER_HOUR, 3600_000)))
            throw new DriveError('conflict', 'Too many reports. Please try again later.', 429);
}

export function reportFiling(actor: Reporter, input: ReportInput): reportsRepository.ReportFiling {
    const reason = input.reason.trim();
    if (!reason) throw new DriveError('invalid', 'Say what is wrong with it.');
    return {
        id: input.id,
        category: input.category,
        reason,
        reporterUserId: actor.userId,
        reporterEmail: actor.userId ? null : input.reporterEmail?.trim() || null,
        // For one open report per address and thing: keyed under the server hash key, never in
        // the database, since a plain hash of an IPv4 address is undone in seconds. Released with the report.
        reporterAddressHash: actor.userId ? null : keyedHash(`report:reporter:${actor.address}`),
        keys: input.keys.map((key) => ({
            operatorUserId: key.operatorUserId,
            keyEnvelope: reportEnvelope(key.keyEnvelope),
        })),
    };
}

/* What a reporter is told, whatever they reported. */
export function reportFiled(
    result:
        | { status: 'stale' | 'operators-changed' | 'conflict' }
        | { status: 'duplicate'; reportId: string }
        | { status: 'ok'; report: { id: string } },
) {
    switch (result.status) {
        case 'stale':
            throw stale();
        case 'operators-changed':
            throw operatorsChanged();
        case 'conflict':
            throw new DriveError('conflict', 'A report with this id already exists.', 409);
        case 'duplicate':
            return { report: { id: result.reportId }, duplicate: true };
        case 'ok':
            return { report: { id: result.report.id }, duplicate: false };
    }
}

export async function fileReport(
    actor: Reporter,
    input: ReportInput & {
        workspaceId: string;
        nodeId: string;
        keyEpoch: number;
        via: { link: string } | { share: true };
    },
) {
    // Derived in the reported item's workspace, which the access checks below hold the request to.
    requireMadeFor(input.workspaceId, [{ kind: 'report', id: input.id, seed: input.reportIdSeed }]);
    await limitReports(actor);

    let linkId: string | null = null;
    let shareId: string | null = null;
    if ('link' in input.via) {
        if (!TOKEN_PATTERN.test(input.via.link)) throw linkGone();
        const access = await driveRepository.authorizeLink(hashToken(input.via.link), input.nodeId);
        if (!access || access.workspaceId !== input.workspaceId) throw linkGone();
        linkId = access.linkId;
    } else {
        if (!actor.userId) throw new DriveError('forbidden', 'Sign in to report this.', 403);
        const access = await driveRepository.authorize(
            actor.userId,
            input.workspaceId,
            input.nodeId,
        );
        if (!access) throw notFound();
        // But for what somebody sent them through a link.
        if (access.role === 'owner' && !(await reportsRepository.cameThroughLink(input.nodeId)))
            throw new DriveError('invalid', 'You cannot report your own files.', 409);
        shareId = access.shareId;
    }
    const result = await reportsRepository.createReport({
        ...reportFiling(actor, input),
        workspaceId: input.workspaceId,
        nodeId: input.nodeId,
        keyEpoch: input.keyEpoch,
        linkId,
        shareId,
    });
    if (result.status === 'not-found') throw notFound();
    return reportFiled(result);
}

/* The operator's side. Every function takes an operator the caller has already checked. */

export async function listReports(filter: {
    status?: 'open' | 'dismissed' | 'removed' | 'filed' | 'all' | 'held';
    category?: ReportCategory;
}) {
    const [reports, counts] = await Promise.all([
        // A query with the field absent can arrive as an empty string: both mean the default.
        reportsRepository.listReports({
            status: filter.status || 'open',
            category: filter.category || undefined,
        }),
        reportsRepository.countReports(),
    ]);
    return { reports: reports.map((row) => reportView(row)), counts };
}

async function loadReport(reportId: string) {
    const found = await reportsRepository.getReport(reportId);
    if (!found) throw reportGone();
    return found;
}
/*
 * A report closed without a hold has released what it held: its operator keys
 * are deleted (see reportsRepository.resolveReport), and every route that
 * reads its content is shut, so dismissing a report ends the operators' view of
 * the owner's files rather than leaving it open for good. Release is final: the
 * repository refuses every later resolve, hold, reopen and re-seal under the
 * report's row lock, so the checks here only spare a request the work.
 */
const reportReleased = () =>
    new DriveError(
        'conflict',
        'This report was closed without a hold, so its content was released and can no longer be opened.',
        410,
    );
const reportClosed = () =>
    new DriveError('conflict', 'This report is already closed. Reopen it first.', 409);
async function loadHeldReport(reportId: string) {
    const found = await loadReport(reportId);
    if (reportsRepository.isReleased(found.report)) throw reportReleased();
    return found;
}

export async function getReport(reportId: string) {
    const found = await loadReport(reportId);
    return {
        report: reportView(found.report, Boolean(found.uploader?.suspendedAt)),
        events: found.events.map(reportEventView),
        items: found.marked.map(({ nodeId, linkWrote, linkAlone, removedAt }) => ({
            nodeId,
            fromLink: linkWrote,
            changedSince: linkWrote && !linkAlone,
            removed: removedAt !== null,
        })),
    };
}

/* What would go, if these items of the report were removed. */
export async function reportRemoval(reportId: string, nodeIds: string[]) {
    await loadHeldReport(reportId);
    const removal = await reportsRepository.countRemoval(reportId, nodeIds);
    if (!removal) throw notInReport();
    return removal;
}
const notInReport = () =>
    new DriveError('not-found', 'This report has no such item. Refresh and try again.', 404);

/* Hands the operator their sealed key and what was reported, an item or a page; every open is on the record. */
export async function openReport(operatorUserId: string, reportId: string) {
    const found = await loadHeldReport(reportId);
    const { nodeId, linkId, pageTitle } = found.report;
    const item = nodeId && (await reportsRepository.getReportItem(reportId, nodeId));
    const page = linkId && pageTitle ? { linkId, title: b64(pageTitle) } : null;
    if (!item && !page) throw reportGone();
    const keyEnvelope = await reportsRepository.getReportKey(reportId, operatorUserId);
    await reportsRepository.addReportEvent(reportId, operatorUserId, 'viewed');
    return {
        report: reportView(found.report, Boolean(found.uploader?.suspendedAt)),
        node: item ? reportItemView(item, found.report.workspaceId) : null,
        page,
        keyEnvelope: keyEnvelope ? b64(keyEnvelope) : null,
    };
}

export async function reportChildren(reportId: string, parentId: string) {
    const found = await loadHeldReport(reportId);
    const listing = await reportsRepository.listReportChildren(reportId, parentId);
    if (!listing) throw notFound();
    const ws = found.report.workspaceId;
    return {
        folder: reportItemView(listing.folder, ws),
        ancestors: listing.ancestors.map((row) => reportItemView(row, ws)),
        children: listing.children.map((row) => reportItemView(row, ws)),
        nextCursor: null,
    };
}

/*
 * URLs for reported bytes, from the primary store, where the hold keeps them
 * while the report is open or held. Once released and drained there is nothing
 * to show; the evidence copy, when one was made, is the worker's to reach.
 */
export async function reportDownloadUrls(reportId: string, versionIds: string[], hashes = false) {
    await loadHeldReport(reportId);
    const items = await reportsRepository.getReportVersions(
        reportId,
        [...new Set(versionIds)].slice(0, THUMBNAIL_BATCH),
    );
    const { addresses, urlExpiresAt } = await addressesOf(
        items.map(storedItem),
        SHARE_URL_TTL_SECONDS,
        { hashes },
    );
    return {
        urls: items.map((item, at) => ({ versionId: item.versionId!, ...addresses[at]! })),
        urlExpiresAt,
    };
}
/* The stored file of an item with a version, as the snapshot names it: the object's own row may be gone. */
const storedItem = (item: reportsRepository.ReportItemRow) => ({
    objectId: item.objectId!,
    objectKey: item.objectKey!,
    contentSuite: item.contentSuite ?? CONTENT_SUITE,
    ciphertextSize: item.ciphertextSize ?? 0n,
    contentRoot: item.contentRoot,
    contentNonce: item.contentNonce,
});

export async function reportDownloadUrl(reportId: string, versionId: string, hashes = false) {
    const found = await loadHeldReport(reportId);
    const [item] = await reportsRepository.getReportVersions(reportId, [versionId]);
    if (!item) throw notFound();
    // Presigned whether or not the primary copy is still there: once a released hold has
    // drained it, the page reads the evidence copy through a worker-answered request instead.
    const node = reportItemView(item, found.report.workspaceId);
    const { addresses, urlExpiresAt } = await addressesOf(
        [storedItem(item)],
        SHARE_URL_TTL_SECONDS,
        { hashes },
    );
    return {
        ...addresses[0]!,
        urlExpiresAt,
        node,
        version: node.currentVersion!,
    };
}

/* The same presigned objects as a download: the trailer, when there is one, is inside. */
export async function reportThumbnailUrls(reportId: string, versionIds: string[]) {
    return reportDownloadUrls(reportId, versionIds);
}

/*
 * The evidence copy, through the worker: the web service holds no credentials
 * for that bucket, so it records the request and the worker answers it with
 * presigned URLs the page then reads directly.
 */
export async function requestEvidence(operatorUserId: string, reportId: string) {
    await loadHeldReport(reportId);
    const result = await reportsRepository.createEvidenceRequest(reportId, operatorUserId);
    switch (result.status) {
        case 'not-found':
            throw reportGone();
        case 'released':
            throw reportReleased();
        case 'no-evidence':
            throw new DriveError(
                'conflict',
                result.evidenceStatus === 'skipped'
                    ? 'No copy was made: this instance has no evidence store, or a page was reported.'
                    : result.evidenceStatus === 'purged'
                      ? 'The evidence copy was deleted when this report was released.'
                      : 'The evidence copy is not complete yet. Try again in a few minutes.',
                409,
            );
        case 'ok':
            return { request: evidenceRequestView(result.request) };
    }
}
export async function getEvidenceRequest(reportId: string, requestId: string) {
    // A release deletes its requests; the URLs of one answered before it are not served either.
    await loadHeldReport(reportId);
    const row = await reportsRepository.getEvidenceRequest(reportId, requestId);
    if (!row) throw notFound();
    return { request: evidenceRequestView(row) };
}

export async function reportKeyHolders(reportId: string) {
    await loadReport(reportId);
    const holders = await reportsRepository.listReportKeyHolders(reportId);
    return { operators: holders.map((o) => ({ ...servedOperator(o), sealed: o.sealed })) };
}

/* An operator who opened the report seals its key to the operators who cannot open it yet. */
export async function resealReport(
    operatorUserId: string,
    reportId: string,
    keys: { operatorUserId: string; keyEnvelope: string }[],
) {
    const result = await reportsRepository.addReportKeys(
        reportId,
        operatorUserId,
        keys.map((key) => ({
            operatorUserId: key.operatorUserId,
            keyEnvelope: reportEnvelope(key.keyEnvelope),
        })),
    );
    if (result.status === 'released') throw reportReleased();
    if (result.status === 'operators-changed') throw operatorsChanged();
    if (result.status !== 'ok') throw reportGone();
    return { added: result.added };
}

export async function recordPacket(operatorUserId: string, reportId: string) {
    await loadReport(reportId);
    const event = await reportsRepository.addReportEvent(reportId, operatorUserId, 'packet');
    return { event: reportEventView(event) };
}

export type ReportResolution =
    | { status: 'dismissed'; hold: boolean }
    | { status: 'removed'; hold: boolean; nodeIds: string[]; peoples: number; latest: number }
    | { status: 'link-ended'; hold: boolean }
    | { status: 'filed'; filedWith: string; filedReference: string | null };

/*
 * Closes an open report. Removal takes the items named down with it: trashed, unrestorable, every
 * share and link on them revoked. Refused when something came or changed since the operator was told.
 * Of a page, only the link ends.
 */
export async function resolveReport(
    operatorUserId: string,
    reportId: string,
    resolution: ReportResolution,
) {
    const found = await loadHeldReport(reportId);
    const result = await reportsRepository.resolveReport(reportId, operatorUserId, resolution);
    if (result.status === 'released') throw reportReleased();
    if (result.status === 'closed') throw reportClosed();
    if (result.status === 'not-in-report') throw notInReport();
    if (result.status === 'other-kind')
        throw new DriveError('invalid', 'This can’t be done with this report.');
    if (result.status === 'changed')
        throw new DriveError(
            'stale',
            'Something in it has changed since. Look at what would go, and try again.',
            409,
        );
    if (result.status !== 'ok') throw reportGone();
    return { report: reportView(result.report, Boolean(found.uploader?.suspendedAt)) };
}

export async function holdReport(operatorUserId: string, reportId: string, held: boolean) {
    // A released report has no keys left to hold the content for, and nothing to let go of.
    const found = await loadHeldReport(reportId);
    const result = await reportsRepository.setReportHold(reportId, operatorUserId, held);
    if (result.status === 'released') throw reportReleased();
    if (result.status !== 'ok') throw reportGone();
    return { report: reportView(result.report, Boolean(found.uploader?.suspendedAt)) };
}

export async function reopenReport(operatorUserId: string, reportId: string) {
    // Its keys went when it was released: a report about the same thing must be filed again.
    const found = await loadHeldReport(reportId);
    const result = await reportsRepository.reopenReport(reportId, operatorUserId);
    if (result.status === 'released') throw reportReleased();
    if (result.status !== 'ok') throw reportGone();
    return { report: reportView(result.report, Boolean(found.uploader?.suspendedAt)) };
}

/* Suspends or reinstates whoever owns the reported workspace; their sessions end at once. */
export async function suspendUploader(
    operatorUserId: string,
    reportId: string,
    suspended: boolean,
) {
    const found = await loadReport(reportId);
    if (!found.report.uploaderUserId)
        throw new DriveError('conflict', 'This report has no uploader on record.', 409);
    if (found.report.uploaderUserId === operatorUserId)
        throw new DriveError('invalid', 'You cannot suspend yourself.', 409);
    const result = await authRepository.setUserSuspended(found.report.uploaderUserId, suspended);
    if (!result) throw new DriveError('conflict', 'The uploader’s account no longer exists.', 409);
    await reportsRepository.addReportEvent(
        reportId,
        operatorUserId,
        suspended ? 'uploader-suspended' : 'uploader-reinstated',
    );
    return { report: reportView(found.report, suspended) };
}

export async function noteReport(operatorUserId: string, reportId: string, note: string) {
    await loadReport(reportId);
    const trimmed = note.trim();
    if (!trimmed) throw new DriveError('invalid', 'Write something first.');
    const event = await reportsRepository.addReportEvent(reportId, operatorUserId, 'note', trimmed);
    return { event: reportEventView(event) };
}

/* ------------------------------------------------------------------------- */
/* Rotation                                                                   */
/* ------------------------------------------------------------------------- */

/*
 * A member rotates a subtree's keys after a revocation. The server allocates
 * the target epoch, hands out work in parent-first batches, applies what the
 * device sealed, and closes the rotation when nothing is left; the device
 * does every bit of cryptography. Anyone else in the workspace's tree sees
 * only the usual staleness refusals until it is over.
 */

type RotationWorkRow = rotationsRepository.RotationWorkNode;

/* A node as the rotation work route serves it; a group area's root route serves its root the same way. */
/* NameBeforeView, of what the server keeps for a running key change. */
function nameBeforeView(before: NameBefore | null | undefined): NameBeforeView | undefined {
    if (!before) return undefined;
    return {
        metadataVersion: before.metadataVersion,
        metadataEnvelope: b64(before.envelope),
        metadataSigner: signerOf(before.signerId),
        metadataSignature: before.signature ? b64(before.signature) : null,
        metadataRekey: rekeyView({
            envelope: before.originEnvelope,
            keyEnvelope: before.originKeyEnvelope,
            signerId: before.originSignerId,
            signature: before.originSignature,
            rekeySignature: before.rekeySignature,
        }),
    };
}
export function rotationWorkView(row: RotationWorkRow) {
    const before = nameBeforeView(row.nameBefore);
    return {
        ...nodeView(row),
        depth: row.depth,
        ...(before ? { nameBefore: before } : {}),
        versions: row.versions.map((v) => ({
            id: v.id,
            objectId: v.objectId,
            contentKeyEnvelope: b64(v.contentKeyEnvelope),
            contentSuite: v.contentSuite,
            ...rootView(v.contentRoot),
            plaintextSize: v.plaintextSize?.toString() ?? null,
            signer: v.signer,
            signature: v.signature ? b64(v.signature) : null,
            // The origin an earlier rotation kept: the client carries it, never sends it.
            rekey: versionRekey(v),
            ...(v.unopened ? { unopened: true as const } : {}),
        })),
        ...(row.history ? { history: historyWorkView(row.history) } : {}),
        shares: row.shares.map((share) => ({
            id: share.id,
            granteeUserId: share.granteeUserId,
            grantee: publicIdentity({
                keyVersion: share.granteeKeyVersion,
                identityVersion: share.granteeIdentityVersion,
                encryptionPublicKey: share.granteePublicKey,
                signingPublicKey: share.granteeSigningPublicKey,
                mlDsaPublicKey: share.granteeMlDsaPublicKey,
                kemPublicKey: share.granteeKemPublicKey,
                keysSignature: share.granteeKeysSignature,
            }),
            record: recordView(share.record),
        })),
        links: row.links.map((link) => ({
            id: link.id,
            hasPassword: link.hasPassword,
            secretEnvelope: link.secretEnvelope ? b64(link.secretEnvelope) : null,
            // Which derivation sealed it: a client ends a link of an older one (its secret no longer
            // opens, and every reader refuses it) instead of failing the rotation on it.
            kdfVersion: link.kdfVersion,
            record: recordView(link.record),
        })),
        ...(row.editLinks
            ? {
                  editLinks: row.editLinks.map((link) => ({
                      id: link.id,
                      kdfVersion: link.kdfVersion,
                      generation: link.generation,
                      writerRecord: b64(link.writerRecord),
                      writerRecordKeyVersion: link.writerRecordKeyVersion,
                      signingPublicKey: b64(link.signingPublicKey),
                      mlDsaPublicKey: b64(link.mlDsaPublicKey),
                      record: recordView(link.record),
                  })),
              }
            : {}),
    };
}
/* A file's past keys, and the lists its key change closes (packages/db history.ts). */
type HistoryWork = NonNullable<RotationWorkRow['history']>;
const historyWorkView = (history: HistoryWork) => ({
    ...(history.list ? { list: history.list } : {}),
    ...pastWorkView(history),
    unnamed: history.unnamed,
    ...(history.before
        ? { before: { ...pastWorkView(history.before), keyEpoch: history.before.keyEpoch } }
        : {}),
});
const pastWorkView = (history: Pick<HistoryWork, 'entries' | 'open'>) => ({
    entries: history.entries.map((entry) => ({
        keyId: b64(entry.keyId),
        keyEnvelope: entry.keyEnvelope ? b64(entry.keyEnvelope) : null,
        keyEpoch: entry.keyEpoch,
        ofEpoch: entry.ofEpoch,
        closed: entry.closed && {
            ...entry.closed,
            listed: b64(entry.closed.listed),
            signature: b64(entry.closed.signature),
        },
    })),
    open: history.open.map((key) => ({
        keyId: b64(key.keyId),
        count: key.count,
        digest: key.digest,
        listed: key.listed ? b64(key.listed) : null,
    })),
});
/*
 * Which files' past keys a key change here carries, for an app that says it knows them. One that
 * doesn't is refused as soon as they are on: a change half in each form would be neither. Turned off
 * again, the files that have some go on with them, and only they are refused to an app that doesn't.
 */
const carried = () => (storageEnv.DRIVE_PAST_KEYS_ENABLED ? 'every' : 'held');
function pastKeysFor(known: boolean) {
    const pastKeys = carried();
    if (known) return pastKeys;
    if (pastKeys === 'every')
        throw new DriveError('unsupported', 'Update HushOS to finish this.', 426);
    return undefined;
}
const noRotation = () => new DriveError('not-found', 'No rotation is running here.', 404);

/*
 * A family folder's items whose share or link ended and that still need new keys
 * (docs/family-sharing-design.md 4): what any manager's device takes up.
 */
export async function rekeysDue(userId: string, workspaceId: string) {
    await requireMember(userId, workspaceId);
    return { nodes: await familySharesRepository.listRekeysDue(workspaceId) };
}

/*
 * Who can open each item of a workspace beyond its members: the live shares (to whom) and the
 * links that still open, by item. A family folder's Who can open column; any member may ask.
 */
export async function workspaceGrants(userId: string, workspaceId: string) {
    await requireMember(userId, workspaceId);
    const { shares, links } = await driveRepository.listWorkspaceGrants(workspaceId);
    return {
        shares,
        links: links.map((link) => ({
            nodeId: link.nodeId,
            expiresAt: link.expiresAt?.toISOString() ?? null,
        })),
    };
}

export async function startRotation(
    userId: string,
    workspaceId: string,
    nodeId: string,
    /* The owner's or a manager's device alone says so, and what it means is with StartRotationInput. */
    { frozen: thaw, repair }: { frozen?: boolean; repair?: boolean } = {},
) {
    await requireMember(userId, workspaceId);
    // A group's area keys move through its rosters: only a `members` holder starts a rotation
    // there, or any member for an item whose family share ended (its new keys are owed).
    if (!(await driveRepository.mayStartRotation(userId, workspaceId, nodeId)))
        throw forbidden('Only someone who manages the family can do that.');
    // A family folder's top folder is re-keyed only with its area key, on the roster that commits
    // to its new key (groups design 2.10): a Drive rotation there would leave the roster naming
    // a key the folder no longer has.
    if (await driveRepository.isGroupAreaRoot(workspaceId, nodeId))
        throw forbidden('Replace this family folder’s keys from the family page instead.');
    const result = await rotationsRepository.startRotation({
        workspaceId,
        nodeId,
        startedBy: userId,
        frozen: thaw,
        repair,
    });
    switch (result.status) {
        case 'not-found':
            throw notFound();
        // Only a caller-drawn target (a group area's rotation) can be stale; none is passed here.
        case 'stale':
            throw stale();
        case 'forbidden':
            throw forbidden('Only someone who manages the family can do that.');
        case 'active':
            if (result.rotation.nodeId === nodeId)
                return {
                    rotation: {
                        id: result.rotation.id,
                        nodeId: result.rotation.nodeId,
                        targetEpoch: result.rotation.targetEpoch,
                    },
                };
            throw rotatingElsewhere();
        case 'ok':
            return {
                rotation: {
                    id: result.rotation.id,
                    nodeId: result.rotation.nodeId,
                    targetEpoch: result.rotation.targetEpoch,
                },
            };
    }
}

function rotatingElsewhere(data?: { results: { id: string; status: string }[] }) {
    return new DriveError(
        'rotating',
        'This drive is being updated. Try again in a moment.',
        409,
        data,
    );
}

const CURSOR = /^(\d{1,3}):([0-9a-f-]{36})$/;

/*
 * The kinds of link a device names (packages/db rotations.ts, knownLinkRoles) that this server serves.
 * While DRIVE_EDIT_LINKS_ENABLED is off an edit link is a kind it doesn't know: handed to nobody, and no
 * device's batch seals or ends one.
 */
export function servedLinkRoles(named?: readonly string[]) {
    return storageEnv.DRIVE_EDIT_LINKS_ENABLED ? named : named?.filter((role) => role !== 'editor');
}

export async function rotationWork(
    userId: string,
    workspaceId: string,
    nodeId: string,
    after?: string | null,
    linkRoles?: readonly string[],
    knowsPastKeys = false,
) {
    await requireMember(userId, workspaceId);
    const pastKeys = pastKeysFor(knowsPastKeys);
    const rotation = await rotationsRepository.getRotation(workspaceId, nodeId);
    if (!rotation) throw noRotation();
    const cursor = after ? CURSOR.exec(after) : null;
    if (after && !cursor) throw new DriveError('invalid', 'Invalid cursor.');
    const view = { nodeId: rotation.nodeId, targetEpoch: rotation.targetEpoch };
    const work = await rotationsRepository.listRotationWork({
        workspaceId,
        rootId: nodeId,
        targetEpoch: rotation.targetEpoch,
        after: cursor ? { depth: Number(cursor[1]), id: cursor[2]! } : null,
        linkRoles: servedLinkRoles(linkRoles),
        pastKeys,
        askedBy: userId,
    });
    if (!work.nodes.length && !after) {
        const finished = await rotationsRepository.finishRotation({
            workspaceId,
            rootId: nodeId,
            targetEpoch: rotation.targetEpoch,
        });
        return { rotation: view, nodes: [], nextCursor: null, done: finished };
    }
    return {
        rotation: view,
        nodes: work.nodes.map(rotationWorkView),
        nextCursor: work.nextCursor ? `${work.nextCursor.depth}:${work.nextCursor.id}` : null,
        done: false,
    };
}

/* Items of the running change, in the shape of its work, for ones that are no work (rotationItems). */
export async function rotationItems(
    userId: string,
    workspaceId: string,
    nodeId: string,
    items: string[],
    knowsPastKeys = false,
    linkRoles?: readonly string[],
) {
    await requireMember(userId, workspaceId);
    const pastKeys = pastKeysFor(knowsPastKeys);
    if (items.length < 1 || items.length > 200)
        throw new DriveError('invalid', 'Ask for between 1 and 200 items at a time.');
    const rotation = await rotationsRepository.getRotation(workspaceId, nodeId);
    if (!rotation) throw noRotation();
    const nodes = await rotationsRepository.rotationItems({
        workspaceId,
        rootId: nodeId,
        itemIds: items,
        linkRoles: servedLinkRoles(linkRoles),
        pastKeys,
        askedBy: userId,
    });
    return { nodes: nodes.map(rotationWorkView) };
}

/* A node of a rotation batch as a client sends it. */
export type RotatedNodeWire = {
    id: string;
    changeSeq: number;
    parentKeyEpoch: number;
    keyEnvelope: string;
    rotated: {
        /* Null or absent: carried as it is (RotatedNodeInput in packages/db/src/rotations.ts). */
        metadataEnvelope?: string | null;
        /* The kept name that goes in its place, by its metadata version: sealed at the next one. */
        metadataFromKept?: number | null;
        /* The name a member's batch replaced that goes in its place, by its metadata version. */
        metadataFromReplaced?: number | null;
        /*
         * The rotating account's legacy signature over the node's unchanged metadata
         * version: optional beside a re-key, required without one.
         */
        metadataSignature?: string | null;
        /* The re-keyed form: the origin's wrapped opening key and the rekeyed statement's signature. */
        metadataRekey?: RekeyWire | null;
        /* A legacy re-seal that drops the origin the row carries (unbound, or its writer gone). */
        metadataDropOrigin?: boolean;
        versions: {
            id: string;
            /* Null or absent: carried as it is. */
            contentKeyEnvelope?: string | null;
            signature?: string | null;
            rekey?: RekeyWire | null;
            dropOrigin?: boolean;
            fromReplaced?: boolean;
        }[];
        shares: { id: string; shareEnvelope: string; prevShareEnvelope?: string }[];
        links: { id: string; linkEnvelope: string; secretEnvelope: string }[];
        /* The edit links it sealed again, which have no secret under the item's key. */
        editLinks?: (ResealedLink & { id: string; generation: number; linkEnvelope: string })[];
        unsealableLinks: string[];
        /* Something carried may open with a kept key that was out of reach: what is kept stays. */
        hold?: boolean;
        /* A fresh epoch, for an item whose key at the target opens for nobody. */
        againAt?: number | null;
        /* Its key wrapped under its folder's key at the epoch it named: a mislabelled child put right. */
        prevKeyEnvelope?: string;
        /* The kinds of link the device knows; a client that names none knows view links only. */
        linkRoles?: string[];
        /* A file's past keys, where the work says `ring`: packages/db history.ts, RingInput. */
        ring?: RingWire | null;
    } | null;
};
/* An edit link sealed again (Resealed in packages/db edit-links.ts). */
export const resealedInput = ({ linkEnvelope, word, writerRecord }: ResealedLink) => ({
    linkEnvelope:
        linkEnvelope === undefined ? null : decodeEnvelope(linkEnvelope, SIZES.keyEnvelope),
    word: word === undefined ? null : decodeEnvelope(word, SIZES.linkWriter.word),
    writerRecord: writerRecord
        ? {
              envelope: decodeEnvelope(writerRecord.envelope, SIZES.linkWriter.record),
              keyVersion: writerRecord.keyVersion,
          }
        : null,
});
export type RingWire = {
    keyId: string;
    entries: { keyId: string; keyEnvelope: string | null }[];
    closes: { keyId: string; signature: string }[];
    named: { versionId: string; key: { id: string; epoch: number } | null }[];
    fromBefore?: true;
};
const keyName = (value: string) => decodeEnvelope(value, 16);
const ringInput = (ring: RingWire) => ({
    keyId: keyName(ring.keyId),
    entries: ring.entries.map((entry) => ({
        keyId: keyName(entry.keyId),
        keyEnvelope: entry.keyEnvelope
            ? decodeEnvelope(entry.keyEnvelope, SIZES.historyEntry)
            : null,
    })),
    closes: ring.closes.map((close) => ({
        keyId: keyName(close.keyId),
        signature: signature(close.signature),
    })),
    named: ring.named.map(({ versionId, key }) => ({
        versionId,
        key: key && { id: keyName(key.id), epoch: key.epoch },
    })),
    fromBefore: ring.fromBefore === true,
});
export type RekeyWire = { originKeyEnvelope: string; signature: string };
function rekeyInput(rekey: RekeyWire | null | undefined) {
    return rekey
        ? {
              originKeyEnvelope: keyEnvelope(rekey.originKeyEnvelope),
              signature: signature(rekey.signature),
          }
        : null;
}

/*
 * A workspace document sealed again under a group area's new key, decoded as
 * a document write decodes it (a kind the server keeps, and its envelope
 * padded and within the document cap): what a roster's area rotation carries
 * per document. Every kind a family's folder may hold, whatever this server has
 * switched off since: one it holds and a key change couldn't bring would stop it.
 */
export function rotatedDocumentInput(document: {
    kind: string;
    version: number;
    envelope: string;
}) {
    if (!Number.isSafeInteger(document.version) || document.version < 1)
        throw new DriveError('invalid', 'Invalid document version.');
    if (![...DOCUMENT_KINDS, ...FAMILY_DOCUMENT_KINDS].includes(documentKind(document.kind)))
        throw unknownDocumentKind();
    return {
        kind: document.kind,
        version: document.version,
        envelope: documentEnvelope(document.envelope),
    };
}

/* A rotated node decoded: what a rotation batch, and a group area's rotation of its root, take. */
export function rotatedNodeInput(node: RotatedNodeWire): rotationsRepository.RotatedNodeInput {
    return {
        id: node.id,
        changeSeq: node.changeSeq,
        parentKeyEpoch: node.parentKeyEpoch,
        keyEnvelope: keyEnvelope(node.keyEnvelope),
        rotated: node.rotated
            ? {
                  metadataEnvelope: node.rotated.metadataEnvelope
                      ? metadataEnvelope(node.rotated.metadataEnvelope)
                      : null,
                  metadataFromKept: node.rotated.metadataFromKept ?? null,
                  metadataFromReplaced: node.rotated.metadataFromReplaced ?? null,
                  hold: node.rotated.hold === true,
                  againAt: node.rotated.againAt ?? null,
                  ...(node.rotated.prevKeyEnvelope
                      ? { prevKeyEnvelope: keyEnvelope(node.rotated.prevKeyEnvelope) }
                      : {}),
                  metadataSignature: node.rotated.metadataSignature
                      ? signature(node.rotated.metadataSignature)
                      : null,
                  metadataRekey: rekeyInput(node.rotated.metadataRekey),
                  metadataDropOrigin: node.rotated.metadataDropOrigin === true,
                  versions: node.rotated.versions.map((v) => ({
                      id: v.id,
                      // Resealed in the object's own suite: 72 bytes for suite 1, 84 for 2 and 3, 120 for 4.
                      contentKeyEnvelope: v.contentKeyEnvelope
                          ? anyVersionEnvelope(v.contentKeyEnvelope)
                          : null,
                      signature: v.signature ? signature(v.signature) : null,
                      rekey: rekeyInput(v.rekey),
                      dropOrigin: v.dropOrigin === true,
                      fromReplaced: v.fromReplaced === true,
                  })),
                  shares: node.rotated.shares.map((share) => ({
                      id: share.id,
                      shareEnvelope: shareEnvelope(share.shareEnvelope),
                      ...(share.prevShareEnvelope
                          ? { prevShareEnvelope: shareEnvelope(share.prevShareEnvelope) }
                          : {}),
                  })),
                  links: node.rotated.links.map((link) => ({
                      id: link.id,
                      linkEnvelope: decodeEnvelope(link.linkEnvelope, SIZES.keyEnvelope),
                      secretEnvelope: linkSecretEnvelope(link.secretEnvelope),
                  })),
                  editLinks: node.rotated.editLinks?.map((link) => ({
                      ...resealedInput(link),
                      id: link.id,
                      generation: link.generation,
                      linkEnvelope: decodeEnvelope(link.linkEnvelope, SIZES.keyEnvelope),
                  })),
                  unsealableLinks: node.rotated.unsealableLinks,
                  linkRoles: servedLinkRoles(node.rotated.linkRoles),
                  ring: node.rotated.ring ? ringInput(node.rotated.ring) : null,
              }
            : null,
    };
}

/* A new node's envelopes decoded: what a root takes, a group area's included. */
export function nodeEnvelopesInput(input: NodeEnvelopesInput) {
    return envelopes(input);
}

export async function rotateNodes(
    userId: string,
    workspaceId: string,
    nodeId: string,
    nodes: RotatedNodeWire[],
    knowsPastKeys = false,
    halves?: SignatureHalves,
) {
    await requireMember(userId, workspaceId);
    const pastKeys = pastKeysFor(knowsPastKeys);
    const rotation = await rotationsRepository.getRotation(workspaceId, nodeId);
    if (!rotation) throw noRotation();
    const landed = await rotationsRepository.rotateNodes({
        workspaceId,
        rootId: nodeId,
        targetEpoch: rotation.targetEpoch,
        userId,
        pastKeys,
        halves: requestHalves(halves),
        nodes: nodes.map(rotatedNodeInput),
    });
    const newer = { identity: 'upgraded' as const };
    const results = landed.map(({ id, status, upgraded: v3 }) => ({
        id,
        status,
        ...(v3 ? newer : {}),
    }));
    // Each node is its own transaction: the ones before a refused one stand, and say so.
    const some = (status: string) => results.some((result) => result.status === status);
    // Never answered for the one node: on this error the web and Android open the account's keys again,
    // which may have been replaced on another device, and the next try is signed by those. A 200 with it
    // on the node would leave them signing with the old ones, and every node of theirs refused. Looked
    // at first: a device told to wait would sign with the same keys when it comes back.
    // `identity` on the nodes that were signed in version 1 by an account with version 3 keys, and beside them, where
    // every other write has it (upgraded, above).
    if (some('bad-signature'))
        throw badSignature({ results, ...(landed.some((each) => each.upgraded) ? newer : {}) });
    // A manager's device is putting something back in this change: anybody's again when it is done, or
    // left it.
    if (some('repair')) throw rotatingElsewhere({ results });
    // A record signed in a form this server does not take there (a legacy re-seal of a re-keyed
    // record, or a family folder's record re-signed as the walker's): an older client. The node keeps
    // the key it had and says so for itself, the change stays open for it, and the client goes on with
    // the others. One that has its new key and was sent another (`againAt`) is an error: released
    // clients count on it there.
    // By place, as a batch may hold a node twice: the results are in the order of `nodes`.
    const again = (at: number) => nodes[at]?.rotated?.againAt != null;
    if (results.some(({ status }, at) => status === 'unsupported' && again(at)))
        throw new DriveError('unsupported', 'Update HushOS to replace these keys.', 409, {
            results,
        });
    return { results };
}

/*
 * Sets aside items of a running change whose key opens under nothing (freezeNodes in
 * packages/db/src/rotations.ts), on the word of the owner's device or a manager's.
 */
export async function freezeNodes(
    userId: string,
    workspaceId: string,
    nodeId: string,
    nodes: readonly { id: string; changeSeq: number }[],
) {
    await requireMember(userId, workspaceId);
    const rotation = await rotationsRepository.getRotation(workspaceId, nodeId);
    if (!rotation) throw noRotation();
    const results = await rotationsRepository.freezeNodes({
        workspaceId,
        rootId: nodeId,
        targetEpoch: rotation.targetEpoch,
        userId,
        nodes,
    });
    // Each answered for itself: one refused says nothing of those frozen before it.
    return { results };
}

/* ------------------------------------------------------------------------- */
/* Change feeds                                                               */
/* ------------------------------------------------------------------------- */

type ChangeRow = NonNullable<
    Awaited<ReturnType<typeof driveRepository.listChanges>>
>['changes'][number];
function changeView(change: ChangeRow) {
    switch (change.kind) {
        case 'node':
            return {
                kind: 'node' as const,
                changeSeq: change.changeSeq,
                node: nodeView(change.node),
            };
        case 'tombstone':
            return {
                kind: 'tombstone' as const,
                changeSeq: change.changeSeq,
                nodeId: change.nodeId,
                parentId: change.parentId,
            };
        default:
            return { kind: change.kind, changeSeq: change.changeSeq, nodeId: change.nodeId };
    }
}

export async function changes(userId: string, workspaceId: string, since: number, limit?: number) {
    const page = await driveRepository.listChanges({ userId, workspaceId, since, limit });
    if (!page) throw noWorkspace();
    return {
        changes: page.changes.map(changeView),
        resync: page.resync,
        nextCursor: page.nextCursor,
        hasMore: page.hasMore,
        head: page.head,
        droppedThrough: page.droppedThrough,
        // Read after the page: whatever a change on it left kept is in this answer.
        kept: await keptRepository.anyKept(workspaceId, userId),
        replaced: await keptRepository.anyReplaced(workspaceId, userId),
    };
}

/* ------------------------------------------------------------------------- */
/* Envelopes kept after a move or a rename                                    */
/* ------------------------------------------------------------------------- */

/*
 * What is kept is for the owner of a personal drive, or whoever manages the family: another member
 * is refused, and anyone else is told, as everywhere, that the workspace does not exist.
 */
const notKeptHolder = () => forbidden('Only someone who manages the family can check these items.');

async function limitKept(
    what: 'read' | 'confirm' | 'look' | 'replaced',
    userId: string,
    most: number,
) {
    const key = hashToken(`drive:kept-${what}:user:${userId}`);
    if (!(await authRepository.consumeRateLimit(key, most, 60_000)))
        throw new DriveError('conflict', 'Too many requests. Please try again shortly.', 429);
}

/* A page of what moves and renames replaced, for the owner's device to check (KeptPage in api.ts). */
export async function kept(
    userId: string,
    workspaceId: string,
    ask: { after?: string; item?: string } = {},
) {
    await requireMember(userId, workspaceId);
    await limitKept('read', userId, KEPT_READS_PER_MINUTE);
    const page = await keptRepository.listKept({ workspaceId, userId, ...ask });
    if (page.status === 'not-holder') throw notKeptHolder();
    return { ...keptPageView(page), nextCursor: page.nextCursor } satisfies KeptPage;
}
type KeptRows = Extract<Awaited<ReturnType<typeof keptRepository.listKept>>, { status: 'ok' }>;
function keptItemView(item: KeptRows['items'][number]) {
    return {
        node: nodeView(item.node),
        needsNewKeys: item.needsNewKeys,
        keys: item.keys.map((key) => ({
            keyEpoch: key.key_epoch,
            keyEnvelope: b64(key.key_envelope),
            parentId: key.parent_id,
            parentKeyEpoch: key.parent_key_epoch,
            replacedBy: signerOf(key.replaced_by),
        })),
        names: item.names.map((name) => ({
            keyEpoch: name.key_epoch,
            metadataVersion: name.metadata_version,
            metadataEnvelope: b64(name.metadata_envelope),
            metadataSigner: signerOf(name.metadata_signer),
            metadataSignature: name.metadata_signature ? b64(name.metadata_signature) : null,
            metadataRekey: rekeyView({
                envelope: name.metadata_origin_envelope,
                keyEnvelope: name.metadata_origin_key_envelope,
                signerId: name.metadata_origin_signer,
                signature: name.metadata_origin_signature,
                rekeySignature: name.metadata_rekey_signature,
            }),
            ...(name.unopened ? { unopened: true as const } : {}),
        })),
    };
}
function keptStepView(step: KeptRows['steps'][number]) {
    return {
        nodeId: step.node_id,
        keyEpoch: step.key_epoch,
        keyEnvelope: b64(step.key_envelope),
        parentId: step.parent_id,
        parentKeyEpoch: step.parent_key_epoch,
        previous: step.previous,
    };
}
function keptPageView(page: Pick<KeptRows, 'items' | 'above' | 'cut' | 'steps'>) {
    return {
        items: page.items.map(keptItemView),
        above: page.above.map(keptItemView),
        cut: page.cut,
        steps: page.steps.map(keptStepView),
    };
}

/*
 * A look at items a key change could not re-key, for the owner's device or a manager's to decide about
 * (LookPage in api.ts; lookAt in packages/db/src/kept-repair.ts).
 */
export type HadPathWire = keptRepository.HadPath;
export async function lookAt(
    userId: string,
    workspaceId: string,
    ask: { items: string[]; had?: HadPathWire[] },
) {
    await requireMember(userId, workspaceId);
    await limitKept('look', userId, KEPT_READS_PER_MINUTE);
    const page = await keptRepository.lookAt({
        workspaceId,
        userId,
        items: ask.items,
        had: ask.had ?? [],
        pastKeys: carried(),
    });
    if (page.status === 'not-holder') throw notKeptHolder();
    const view = keptPageView(page);
    return {
        ...view,
        items: view.items.map((item, at) => ({
            ...item,
            versions: page.items[at]!.versions.map((version) => ({
                id: version.id,
                objectId: version.object_id,
                contentSuite: version.content_suite,
                ...rootView(version.content_root),
                contentKeyEnvelope: b64(version.content_key_envelope),
                origin: version.origin_envelope ? b64(version.origin_envelope) : null,
                ...(version.unopened ? { unopened: true as const } : {}),
            })),
            ...(page.items[at]!.nameBefore
                ? { nameBefore: nameBeforeView(page.items[at]!.nameBefore)! }
                : {}),
        })),
        left: page.left,
    } satisfies LookPage;
}

/*
 * Whether files a device matched, or sent long ago, are really here (driveRepository.checkCopies): for
 * a member of the workspace, or, in a folder they name, someone who may add to it through a share. It
 * reads and changes nothing.
 */
export type CopyAnswer = driveRepository.CopyAnswer;
export async function checkCopies(
    userId: string,
    workspaceId: string,
    input: { within?: string; items: { id: string; versionId: string }[] },
) {
    const { within, items } = input;
    if (items.length < 1 || items.length > MAX_COPIES_CHECK)
        throw new DriveError('invalid', `Send between 1 and ${MAX_COPIES_CHECK} files at a time.`);
    if (new Set(items.map((item) => item.id)).size !== items.length)
        throw new DriveError('invalid', 'An item is named twice.');
    const key = hashToken(`drive:copies-check:user:${userId}`);
    if (!(await authRepository.consumeRateLimit(key, COPIES_CHECKS_PER_MINUTE, 60_000)))
        throw new DriveError('conflict', 'Too many requests. Please try again shortly.', 429);
    const asked = { workspaceId, userId, within: within ?? null, items };
    const results = await driveRepository.checkCopies(asked);
    // As requireMember says it.
    if (!results) throw noWorkspace();
    return { results };
}

/*
 * Which of these files the person asking may not move out of this drive (driveRepository.staysOnMove),
 * asked before any is read. A hint: begin and completion ask for themselves.
 */
export async function checkMoveOut(userId: string, workspaceId: string, nodeIds: string[]) {
    if (nodeIds.length < 1 || nodeIds.length > MAX_MOVE_OUT_CHECK)
        throw new DriveError(
            'invalid',
            `Send between 1 and ${MAX_MOVE_OUT_CHECK} files at a time.`,
        );
    const key = hashToken(`drive:move-out-check:user:${userId}`);
    if (!(await authRepository.consumeRateLimit(key, MOVE_OUT_CHECKS_PER_MINUTE, 60_000)))
        throw new DriveError('conflict', 'Too many requests. Please try again shortly.', 429);
    const stays = await driveRepository.staysOnMove({ workspaceId, userId, nodeIds });
    if (!stays) throw noWorkspace();
    return { stays };
}

/* The owner's device checked these items and nothing is lost: what was kept for them goes. */
export async function confirmKept(userId: string, workspaceId: string, items: KeptConfirmation[]) {
    if (items.length < 1 || items.length > MAX_KEPT_CONFIRM)
        throw new DriveError('invalid', `Send between 1 and ${MAX_KEPT_CONFIRM} items at a time.`);
    if (new Set(items.map((item) => item.id)).size !== items.length)
        throw new DriveError('invalid', 'An item is named twice.');
    // Said by the device, as nothing here can tell: see KeptConfirmation.
    if (items.some((item) => item.everyKeptKeyIsThePresentOne !== true))
        throw new DriveError('invalid', 'Check every kept key first.');
    await requireMember(userId, workspaceId);
    await limitKept('confirm', userId, KEPT_CONFIRMS_PER_MINUTE);
    const done = await busyAsConflict(keptRepository.confirmKept({ workspaceId, userId, items }));
    if (done.status === 'not-holder') throw notKeptHolder();
    return { results: done.results };
}

const pastView = ({ entries, kept, versions }: PastPage) => ({
    entries: entries.map((entry) => ({
        keyId: b64(entry.key_id),
        keyEnvelope: entry.key_envelope && b64(entry.key_envelope),
        keyEpoch: entry.key_epoch,
        ofEpoch: entry.ofEpoch,
        waits: entry.waits,
        listed: b64(entry.listed),
        signerId: entry.signer_id,
        signerKeyVersion: entry.signer_key_version,
        signature: b64(entry.signature),
        rest: entry.rest && b64(entry.rest),
    })),
    kept: kept.map((entry) => ({
        keyId: b64(entry.key_id),
        keyEnvelope: b64(entry.key_envelope),
        keyEpoch: entry.key_epoch,
        ...(entry.since ? { since: true as const } : {}),
    })),
    versions: versions.map(({ id, keyId }) => ({ id, keyId: keyId && b64(keyId) })),
});

/* What a batch of a key change replaced in a family folder, for a manager's device to compare (ReplacedPage in api.ts). */
export async function replaced(
    userId: string,
    workspaceId: string,
    ask: { after?: string; items?: string[] } = {},
) {
    await requireMember(userId, workspaceId);
    await limitKept('replaced', userId, KEPT_READS_PER_MINUTE);
    const page = await keptRepository.listReplaced({ workspaceId, userId, ...ask });
    if (page.status === 'not-holder') throw notKeptHolder();
    const signed = (record: keptRepository.RecordRow) => ({
        signer: signerOf(record.signer),
        signature: record.signature ? b64(record.signature) : null,
        rekey: rekeyView({
            envelope: record.origin_envelope,
            keyEnvelope: record.origin_key_envelope,
            signerId: record.origin_signer,
            signature: record.origin_signature,
            rekeySignature: record.rekey_signature,
        }),
    });
    const view = keptPageView(page);
    return {
        ...view,
        items: view.items.map((item, at) => {
            const { versions, replaced: was, past } = page.items[at]!;
            return {
                ...item,
                versions: versions.map((version) => ({
                    id: version.id,
                    objectId: version.object_id,
                    contentSuite: version.content_suite,
                    ...rootView(version.content_root),
                    contentKeyEnvelope: b64(version.envelope),
                    plaintextSize: version.plaintext_size,
                    contentNonce: b64(version.content_nonce),
                    ...signed(version),
                    ...(version.earlier ? { earlier: true as const } : {}),
                    ...(version.unopened ? { unopened: true as const } : {}),
                })),
                replaced: {
                    keys: was.keys.map((key) => ({
                        keyEpoch: key.key_epoch,
                        keyEnvelope: b64(key.key_envelope),
                        parentId: key.parent_id,
                        parentKeyEpoch: key.parent_key_epoch,
                    })),
                    parts: was.parts.map((part) => ({
                        metadataVersion: part.metadata_version,
                        versionId: part.version_id,
                        keyEpoch: part.key_epoch,
                        envelope: b64(part.envelope),
                        replacedBy: part.replaced_by.map((id) => ({ id })),
                        ...signed(part),
                    })),
                },
                ...(past ? { past: pastView(past) } : {}),
            };
        }),
        replacedSteps: page.replacedSteps.map(keptStepView),
        grants: page.grants.map((grant) => ({
            workspaceKeyVersion: grant.workspace_key_version,
            granteeKeyVersion: grant.grantee_key_version,
            granterUserId: grant.granter_user_id,
            rosterVersion: grant.roster_version,
            rosterDigest: b64(grant.roster_digest),
            envelope: b64(grant.envelope),
        })),
        nextCursor: page.nextCursor,
    } satisfies ReplacedPage;
}

/* A manager's device compared these items, and nothing of them is lost: what was kept goes. */
export async function confirmReplaced(
    userId: string,
    workspaceId: string,
    items: { id: string; changeSeq: number }[],
    pastKeys = false,
) {
    if (items.length < 1 || items.length > MAX_KEPT_CONFIRM)
        throw new DriveError('invalid', `Send between 1 and ${MAX_KEPT_CONFIRM} items at a time.`);
    if (new Set(items.map((item) => item.id)).size !== items.length)
        throw new DriveError('invalid', 'An item is named twice.');
    await requireMember(userId, workspaceId);
    await limitKept('confirm', userId, KEPT_CONFIRMS_PER_MINUTE);
    const done = await busyAsConflict(
        keptRepository.confirmReplaced({ workspaceId, userId, items, pastKeys }),
    );
    if (done.status === 'not-holder') throw notKeptHolder();
    return { results: done.results };
}

/*
 * A grantee follows a share: the changes inside it, in order, with a sealed
 * cursor and nothing that counts the owner's changes (no sequence numbers on
 * the changes or their nodes). Once the share is revoked the feed is gone, and
 * says so with 410; a cursor the server did not seal for this share is a 400.
 */
type ShareChangeRow = Extract<
    Awaited<ReturnType<typeof driveRepository.listShareChanges>>,
    { status: 'ok' }
>['changes'][number];
function shareChangeView(change: ShareChangeRow) {
    switch (change.kind) {
        case 'node':
            return { kind: 'node' as const, node: granteeView(nodeView(change.node)) };
        case 'tombstone':
            return {
                kind: 'tombstone' as const,
                nodeId: change.nodeId,
                parentId: change.parentId,
            };
        default:
            return { kind: change.kind, nodeId: change.nodeId };
    }
}

export async function shareChanges(userId: string, shareId: string, cursor?: string) {
    const page = await driveRepository.listShareChanges({
        shareId,
        granteeUserId: userId,
        cursor,
    });
    switch (page.status) {
        case 'not-found':
            throw new DriveError('not-found', 'This share no longer exists.', 404);
        case 'revoked':
            throw new DriveError('expired', 'This share has ended.', 410);
        case 'bad-cursor':
            throw new DriveError(
                'invalid',
                'This feed position is not valid here. Start the feed again.',
            );
        case 'ok':
            return {
                changes: page.changes.map(shareChangeView),
                cursor: page.cursor,
                hasMore: page.hasMore,
                resync: page.resync,
            };
    }
}
