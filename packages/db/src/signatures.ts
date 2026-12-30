import { createHash, createPublicKey, verify } from 'node:crypto';
import { readRecordSignature, type ServedSignature } from '@hushos/crypto/record-signature';
import { SIGNED_CONTENT_SUITE } from '@hushos/crypto/content-v4';
import { bytesParts, type StoredBytes } from '@hushos/crypto/signed-records';
import { SIZES } from '@hushos/crypto/sizes';
import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';

/*
 * The statements writers sign, as docs/integrity-design.md fixes them: a UTF-8
 * JSON array in the same canonical form as associated data (lowercase ids, no
 * spaces, numbers as numbers), digests SHA-256 in Base64url without padding.
 * Every client builds the same bytes; the server rebuilds them from what it is
 * about to store and refuses a write whose signature does not verify against
 * the writer's current signing key. Clients check again on read and never rely
 * on this check: it exists so a client bug fails loudly at the write.
 */

export const SIGNATURE_BYTES = SIZES.ed25519.signature;
/*
 * A person's hybrid signature (docs/identity-pq-design.md): Ed25519 then
 * ML-DSA-65 over the same statement, under the identity context; valid only if
 * both halves verify. It signs the keys statement and successions. File and
 * folder signatures stay Ed25519.
 */
export const ML_DSA_PUBLIC_KEY_BYTES = SIZES.mlDsa[65].publicKey;
export const HYBRID_SIGNATURE_BYTES = SIZES.identity[2].hybridSignature;
const IDENTITY_CONTEXT = new TextEncoder().encode('hushos/identity/v1');

/*
 * Which statement a signature makes. `ordinary` vouches for who wrote the
 * record; `saved` says "I saved this from a link" (a trailing "link" names
 * the source), and is what a save from a link signs over everything it
 * creates; `resealed` says only "I re-locked this; I don't vouch for who
 * wrote it", and is what rotation and copy sign over a record they could not
 * check (docs/integrity-design.md, round 3 and "Saved copies"). The server
 * takes the ordinary one for nothing that is made from a saved or a re-sealed
 * record (drive.ts, overclaims), but in a key change, where most are taken and
 * counted (rotations.ts, overclaimed); readers tell them apart.
 */
export type StatementForm = 'ordinary' | 'saved' | 'resealed';
const FORMS: readonly StatementForm[] = ['ordinary', 'saved', 'resealed'];
const SAVED_FROM_LINK = 'link';
const label = (record: 'metadata' | 'version', form: StatementForm) =>
    form === 'ordinary' ? `hushos/drive/sig/${record}` : `hushos/drive/sig/${record}-${form}`;

/* SHA-256, Base64url without padding. */
export function digest(bytes: Uint8Array) {
    return createHash('sha256').update(bytes).digest('base64url');
}

/* One field of a statement: a label or id, a count, or an array of them (nothing else serializes canonically). */
type Part = string | number | readonly Part[];
function statement(parts: readonly Part[]) {
    return Buffer.from(JSON.stringify(parts), 'utf8');
}

export type MetadataStatementInput = {
    workspaceId: string;
    nodeId: string;
    kind: 'folder' | 'file';
    metadataVersion: number;
    metadataEnvelope: Uint8Array;
};
export function metadataStatement(input: MetadataStatementInput, form: StatementForm = 'ordinary') {
    return statement([
        label('metadata', form),
        1,
        input.workspaceId.toLowerCase(),
        input.nodeId.toLowerCase(),
        input.kind,
        input.metadataVersion,
        digest(input.metadataEnvelope),
        ...(form === 'saved' ? [SAVED_FROM_LINK] : []),
    ]);
}

export type VersionStatementInput = {
    workspaceId: string;
    nodeId: string;
    versionId: string;
    objectId: string;
    contentSuite: number;
    contentKeyEnvelope: Uint8Array;
};
export function versionStatement(input: VersionStatementInput, form: StatementForm = 'ordinary') {
    return statement([
        label('version', form),
        1,
        input.workspaceId.toLowerCase(),
        input.nodeId.toLowerCase(),
        input.versionId.toLowerCase(),
        input.objectId.toLowerCase(),
        input.contentSuite,
        digest(input.contentKeyEnvelope),
        ...(form === 'saved' ? [SAVED_FROM_LINK] : []),
    ]);
}

/*
 * A record as its writer signed it, before a rotation re-sealed it, and the
 * wrapped key the rotation hands readers to open it (docs/integrity-design.md,
 * "Re-keyed records"). The server copies the envelope, signer and signature
 * from the row as it stood; only the wrapped key comes from the client.
 */
export type RecordOriginInput = {
    envelope: Uint8Array;
    signerId: string;
    signature: Uint8Array;
    keyEnvelope: Uint8Array;
};
function rekeyedTail(keyEpoch: number, envelope: Uint8Array, origin: RecordOriginInput): Part[] {
    return [
        keyEpoch,
        digest(envelope),
        digest(origin.envelope),
        origin.signerId.toLowerCase(),
        digest(origin.signature),
        digest(origin.keyEnvelope),
    ];
}

/*
 * ["hushos/drive/sig/metadata-rekeyed", 1, workspaceId, nodeId, kind, metadataVersion, keyEpoch,
 *  sha256(metadataEnvelope), sha256(originEnvelope), originSignerId, sha256(originSignature),
 *  sha256(originKeyEnvelope)]
 * What the account running a rotation signs over metadata it re-keyed while
 * keeping the writer's record: that it re-sealed that origin under the node
 * key at `keyEpoch`, and nothing about who wrote it.
 */
export function metadataRekeyedStatement(
    input: MetadataStatementInput & { keyEpoch: number },
    origin: RecordOriginInput,
) {
    return statement([
        'hushos/drive/sig/metadata-rekeyed',
        1,
        input.workspaceId.toLowerCase(),
        input.nodeId.toLowerCase(),
        input.kind,
        input.metadataVersion,
        ...rekeyedTail(input.keyEpoch, input.metadataEnvelope, origin),
    ]);
}

/*
 * ["hushos/drive/sig/version-rekeyed", 1, workspaceId, nodeId, versionId, objectId, contentSuite,
 *  keyEpoch, sha256(contentKeyEnvelope), sha256(originEnvelope), originSignerId,
 *  sha256(originSignature), sha256(originKeyEnvelope)]
 * See metadataRekeyedStatement.
 */
export function versionRekeyedStatement(
    input: VersionStatementInput & { keyEpoch: number },
    origin: RecordOriginInput,
) {
    return statement([
        'hushos/drive/sig/version-rekeyed',
        1,
        input.workspaceId.toLowerCase(),
        input.nodeId.toLowerCase(),
        input.versionId.toLowerCase(),
        input.objectId.toLowerCase(),
        input.contentSuite,
        ...rekeyedTail(input.keyEpoch, input.contentKeyEnvelope, origin),
    ]);
}

/*
 * What a version's statement says of its stored bytes, from the object's row: suite 4's root, and that the older
 * suites have none. Anything else is no record at all: a suite 4 version must never pass for one without a root.
 */
export function storedBytes(object: {
    contentSuite: number;
    contentRoot: Uint8Array | null;
}): StoredBytes {
    if ((object.contentSuite === SIGNED_CONTENT_SUITE) !== (object.contentRoot !== null))
        throw new Error('Only a file in suite 4 has a root, and each of them has one.');
    return object.contentRoot
        ? { root: Buffer.from(object.contentRoot).toString('base64url') }
        : 'unread';
}

/*
 * A version's 32 bytes on the list that closes a file's past key (docs/version-history-design.md 4), or null for
 * one that nobody signed, or nobody who can be named. As packages/crypto's listedVersion has it
 * (fixtures/history-cases.json holds both), of the re-keyer's signature where the row has one:
 * sha256(["hushos/drive/listed", 1, versionId, objectId, contentSuite, sha256(contentKeyEnvelope),
 *         ["account", signer], sha256(signature as it is stored)])
 * sha256(["hushos/drive/listed", 2, versionId, objectId, contentSuite, sha256(contentKeyEnvelope),
 *         writer, bytes, sha256(Ed25519 signature)])
 */
export function listedVersion(
    listVersion: 1 | 2,
    version: {
        versionId: string;
        objectId: string;
        contentSuite: number;
        contentKeyEnvelope: Uint8Array;
        bytes: StoredBytes;
        signerId: string | null;
        signature: Uint8Array | null;
        rekeySignature: Uint8Array | null;
    },
) {
    const stored = version.rekeySignature ?? version.signature;
    if (!stored) return null;
    let read: ServedSignature;
    try {
        read = readRecordSignature(stored);
    } catch (error) {
        // On a list of version 1 as it is, as it always was. No column takes one (schema/signatures.ts).
        if (listVersion !== 1) throw error;
        read = { is: 'v1', signature: stored };
    }
    if (read.is === 'newer') throw new Error('Not a signature this server knows.');
    const link = read.is === 'v2' ? read.linkId : null;
    if (link && listVersion === 1) throw new Error('A list of version 1 has no links on it.');
    if (!link && !version.signerId) return null;
    const writer: Part[] = link
        ? ['link', link.toLowerCase()]
        : ['account', version.signerId!.toLowerCase()];
    // Version 1 of a signature doesn't say under which key version it was made.
    if (listVersion === 2 && read.is === 'v2') writer.push(read.version);
    return createHash('sha256')
        .update(
            statement([
                'hushos/drive/listed',
                listVersion,
                version.versionId.toLowerCase(),
                version.objectId.toLowerCase(),
                version.contentSuite,
                digest(version.contentKeyEnvelope),
                writer,
                ...(listVersion === 1
                    ? [digest(stored)]
                    : [bytesParts(version.contentSuite, version.bytes), digest(read.signature)]),
            ]),
        )
        .digest();
}

/*
 * ["hushos/drive/sig/history", N, "written", ["account", userId, keyVersion], workspaceId, nodeId,
 *  ["key", keyId], count, sha256(listed)]
 * What the account whose device ends a file's key signs over the versions that stay under it. N is 2 for one on
 * version 3 keys, as its lines are.
 */
export function historyListStatement(
    listVersion: 1 | 2,
    input: {
        workspaceId: string;
        nodeId: string;
        keyId: Uint8Array;
        signerId: string;
        signerKeyVersion: number;
        listed: Uint8Array;
    },
) {
    return statement([
        'hushos/drive/sig/history',
        listVersion,
        'written',
        ['account', input.signerId.toLowerCase(), input.signerKeyVersion],
        input.workspaceId.toLowerCase(),
        input.nodeId.toLowerCase(),
        ['key', Buffer.from(input.keyId).toString('base64url')],
        input.listed.length / 32,
        digest(input.listed),
    ]);
}

/*
 * Version 2, the only one accepted: keys are Base64url here, as the statement
 * names them; the KEM key only by its digest. Signed with the old identity's
 * hybrid signature.
 */
export type SuccessionStatementInput = {
    userId: string;
    oldKeyVersion: number;
    newKeyVersion: number;
    oldEncryptionPublicKey: Uint8Array;
    oldSigningPublicKey: Uint8Array;
    oldMlDsaPublicKey: Uint8Array;
    newEncryptionPublicKey: Uint8Array;
    newSigningPublicKey: Uint8Array;
    newMlDsaPublicKey: Uint8Array;
    newKemPublicKey: Uint8Array;
};
export function successionStatement(input: SuccessionStatementInput) {
    return successionFields(['hushos/identity/succession', 2], input);
}

/*
 * The successor's consent to a succession (docs/identity-pq-design.md,
 * "Successor consent"): its own domain, version 1, the role, then the version
 * 2 statement's fields in the same order. The old identity signs it as "old"
 * and the new identity as "new"; the domain keeps either from standing for the
 * version 2 signature, and the role keeps one half from standing for the other.
 */
export type ConsentRole = 'old' | 'new';
export const SUCCESSION_CONSENT_BYTES = 2 * HYBRID_SIGNATURE_BYTES;
export function successionConsentStatement(input: SuccessionStatementInput, role: ConsentRole) {
    return successionFields(['hushos/identity/succession-consent', 1, role], input);
}

/*
 * Whether `consent` is both halves: the old keys' hybrid signature over the
 * "old" statement, then the new keys' over the "new" one, each under the keys
 * the link itself names.
 */
export function successionConsentHolds(input: SuccessionStatementInput, consent: Uint8Array) {
    return (
        consent.length === SUCCESSION_CONSENT_BYTES &&
        verifyHybrid(
            {
                signingPublicKey: input.oldSigningPublicKey,
                mlDsaPublicKey: input.oldMlDsaPublicKey,
            },
            successionConsentStatement(input, 'old'),
            consent.subarray(0, HYBRID_SIGNATURE_BYTES),
        ) &&
        verifyHybrid(
            {
                signingPublicKey: input.newSigningPublicKey,
                mlDsaPublicKey: input.newMlDsaPublicKey,
            },
            successionConsentStatement(input, 'new'),
            consent.subarray(HYBRID_SIGNATURE_BYTES),
        )
    );
}

function successionFields(head: (string | number)[], input: SuccessionStatementInput) {
    const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64url');
    return statement([
        ...head,
        input.userId.toLowerCase(),
        input.oldKeyVersion,
        input.newKeyVersion,
        b64(input.oldEncryptionPublicKey),
        b64(input.oldSigningPublicKey),
        b64(input.oldMlDsaPublicKey),
        b64(input.newEncryptionPublicKey),
        b64(input.newSigningPublicKey),
        b64(input.newMlDsaPublicKey),
        digest(input.newKemPublicKey),
    ]);
}

/* What binds a version 2 identity's four public keys to the account, signed with both signing keys. */
export function keysStatement(input: {
    userId: string;
    keyVersion: number;
    encryptionPublicKey: Uint8Array;
    signingPublicKey: Uint8Array;
    mlDsaPublicKey: Uint8Array;
    kemPublicKey: Uint8Array;
}) {
    const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64url');
    return statement([
        'hushos/identity/keys',
        1,
        input.userId.toLowerCase(),
        input.keyVersion,
        b64(input.encryptionPublicKey),
        b64(input.signingPublicKey),
        b64(input.mlDsaPublicKey),
        digest(input.kemPublicKey),
    ]);
}

/*
 * What a device signs to come back to its own row at sign-in
 * (docs/devices-design.md, step 1): the account, the device, and the digest of
 * the sign-in attempt's token, the SHA-256 of its UTF-8 bytes (which is the
 * attempt's stored token hash). The attempt is consumed before anything is
 * checked, so a signature is good for exactly one sign-in. Signed with the
 * device's own Ed25519 key, never the identity's.
 */
export function deviceSessionStatement(input: {
    userId: string;
    deviceId: string;
    attemptDigest: Uint8Array;
}) {
    return statement([
        'hushos/device/session',
        1,
        input.userId.toLowerCase(),
        input.deviceId.toLowerCase(),
        Buffer.from(input.attemptDigest).toString('base64url'),
    ]);
}

/*
 * Approving on another device, as the second step (docs/two-step-design.md 12). The step token
 * is named by its stored hash, the SHA-256 of its UTF-8 bytes; ids are lowercase. The three are
 * built identically in `packages/crypto/src/account/device-approval.ts` and
 * `crates/hushos-core/src/account/device_approval.rs`, held together by the fixtures.
 *
 * - The commitment the asking device makes before it sees the approving device's key:
 *   SHA-256("hushos/two-step/device/commit/v1" || purpose || sha256(stepToken) || deviceSigningKey || nonce).
 * - The digest the code both devices show is read from:
 *   SHA-256("hushos/two-step/device/v1" || userId || requestId || purpose || sha256(stepToken) || deviceSigningKey || approverEphemeralKey || nonce).
 * - The statement the approving device signs with its device key:
 *   ["hushos/two-step/device",1,userId,requestId,purpose,sha256(stepToken),deviceSigningKey].
 * Purposes are ASCII from a fixed list and every other field has a fixed length, so the plain
 * concatenation reads one way only.
 */
export type DeviceStepInput = {
    userId: string;
    requestId: string;
    purpose: string;
    tokenDigest: Uint8Array;
    deviceSigningKey: Uint8Array;
};
const sized = (bytes: Uint8Array, what: string) => {
    if (bytes.length !== 32) throw new Error(`A device approval's ${what} is 32 bytes.`);
    return bytes;
};
export function deviceStepCommitment(input: {
    purpose: string;
    tokenDigest: Uint8Array;
    deviceSigningKey: Uint8Array;
    nonce: Uint8Array;
}) {
    return createHash('sha256')
        .update('hushos/two-step/device/commit/v1', 'utf8')
        .update(input.purpose, 'utf8')
        .update(sized(input.tokenDigest, 'token digest'))
        .update(sized(input.deviceSigningKey, 'device key'))
        .update(sized(input.nonce, 'nonce'))
        .digest();
}
export function deviceStepCodeDigest(
    input: DeviceStepInput & { approverKey: Uint8Array; nonce: Uint8Array },
) {
    return createHash('sha256')
        .update('hushos/two-step/device/v1', 'utf8')
        .update(input.userId.toLowerCase(), 'utf8')
        .update(input.requestId.toLowerCase(), 'utf8')
        .update(input.purpose, 'utf8')
        .update(sized(input.tokenDigest, 'token digest'))
        .update(sized(input.deviceSigningKey, 'device key'))
        .update(sized(input.approverKey, 'approver key'))
        .update(sized(input.nonce, 'nonce'))
        .digest();
}
export function deviceStepStatement(input: DeviceStepInput) {
    return statement([
        'hushos/two-step/device',
        1,
        input.userId.toLowerCase(),
        input.requestId.toLowerCase(),
        input.purpose,
        Buffer.from(sized(input.tokenDigest, 'token digest')).toString('base64url'),
        Buffer.from(sized(input.deviceSigningKey, 'device key')).toString('base64url'),
    ]);
}

/*
 * The request that turns the method on (docs/two-step-design.md 12): the digest of the code the
 * approving device drew, which is what the server keeps, and the statement that device signs
 * with the digest in it. `code` is the code as written ("47 river"): the caller normalised it.
 * The server never works such a code out: it has only this digest of it, from the approving
 * device, and compares what the person typed on the other device against it.
 */
const TURN_ON_PURPOSE = 'device-approval';
export function deviceTurnOnCodeDigest(requestId: string, code: string) {
    return createHash('sha256')
        .update('hushos/two-step/device/turn-on/code/v1', 'utf8')
        .update(requestId.toLowerCase(), 'utf8')
        .update(code, 'utf8')
        .digest();
}
export function deviceTurnOnStatement(input: DeviceStepInput & { codeDigest: Uint8Array }) {
    if (input.purpose !== TURN_ON_PURPOSE)
        throw new Error('Not a request that turns the method on.');
    return statement([
        'hushos/two-step/device/turn-on',
        1,
        input.userId.toLowerCase(),
        input.requestId.toLowerCase(),
        TURN_ON_PURPOSE,
        Buffer.from(sized(input.tokenDigest, 'token digest')).toString('base64url'),
        Buffer.from(sized(input.deviceSigningKey, 'device key')).toString('base64url'),
        Buffer.from(sized(input.codeDigest, 'code digest')).toString('base64url'),
    ]);
}

/*
 * Whether `signature` is both halves of a hybrid signature by `keys` over
 * `message`: Ed25519 under the signing key, then ML-DSA-65 under the
 * identity context. The caller knows from context that the statement is a
 * hybrid one; any other length is false, never a classical fallback.
 */
export function verifyHybrid(
    keys: { signingPublicKey: Uint8Array; mlDsaPublicKey: Uint8Array },
    message: Uint8Array,
    signature: Uint8Array,
) {
    if (
        signature.length !== HYBRID_SIGNATURE_BYTES ||
        keys.mlDsaPublicKey.length !== ML_DSA_PUBLIC_KEY_BYTES
    )
        return false;
    if (!verifySignature(keys.signingPublicKey, message, signature.subarray(0, SIGNATURE_BYTES)))
        return false;
    try {
        return ml_dsa65.verify(signature.subarray(SIGNATURE_BYTES), message, keys.mlDsaPublicKey, {
            context: IDENTITY_CONTEXT,
        });
    } catch {
        return false;
    }
}

/* Ed25519 over `message` by the raw 32-byte `publicKey`; false for anything malformed. */
export function verifySignature(publicKey: Uint8Array, message: Uint8Array, signature: Uint8Array) {
    if (publicKey.length !== 32 || signature.length !== SIGNATURE_BYTES) return false;
    try {
        const key = createPublicKey({
            key: { kty: 'OKP', crv: 'Ed25519', x: Buffer.from(publicKey).toString('base64url') },
            format: 'jwk',
        });
        return verify(null, message, key, signature);
    } catch {
        return false;
    }
}

/*
 * A signature and the statements it may be over: the ordinary one first, then
 * the saved one, then the re-sealed one. It holds when it verifies over any of them.
 */
export type SignedStatement = { messages: Buffer[]; signature: Uint8Array };

export function metadataSigned(
    input: MetadataStatementInput,
    signature: Uint8Array,
): SignedStatement {
    return {
        messages: FORMS.map((form) => metadataStatement(input, form)),
        signature,
    };
}

export function versionSigned(
    input: VersionStatementInput,
    signature: Uint8Array,
): SignedStatement {
    return {
        messages: FORMS.map((form) => versionStatement(input, form)),
        signature,
    };
}

/* Whether `signed` holds under the raw Ed25519 `publicKey`, in any form. */
export function verifySigned(publicKey: Uint8Array, signed: SignedStatement) {
    return signedForm(publicKey, signed) !== null;
}

/*
 * Which form a writer signature holds in under `publicKey`, or null when it
 * holds in none: a rotation in a group's area may sign only the re-sealed one
 * (docs/integrity-design.md, "What the server enforces"). Only statements
 * built by metadataSigned and versionSigned carry the three forms in order.
 */
export function signedForm(publicKey: Uint8Array, signed: SignedStatement): StatementForm | null {
    for (const [index, message] of signed.messages.entries())
        if (verifySignature(publicKey, message, signed.signature)) return FORMS[index] ?? null;
    return null;
}
