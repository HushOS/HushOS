import { decryptKey, encryptKey } from '../primitives/aead';
import { encodeStatement, sameBytes, uuid } from '../primitives/canonical';
import { CryptoError } from '../primitives/errors';
import { copyOf, encode } from '../primitives/keys';
import { proofCopy, sameWriter, verifyBatch, type BatchProof } from '../primitives/signature-batch';
import {
    count,
    digest,
    inVersionOne,
    signStatement,
    verifyStatement,
    type TrustedSigner,
} from '../primitives/signatures';
import { SIZES } from '../primitives/sizes';
import { ENVELOPE_NONCE_BYTES, KEY_BYTES } from './drive';
import type { HeldHalves } from './held-halves';
import { readRecordSignature, type ServedSignature } from './record-signature';
import { bytesParts, writerKeysCopy, type StoredBytes, type WriterKeys } from './signed-records';

/*
 * A file's past keys (docs/version-history-design.md 4). A key change seals the present version again and leaves
 * the earlier ones as they are, under the key of their time. That key goes along sealed under the file's present
 * one: an entry for each past key an earlier version still needs.
 *
 *   key id      the first 16 bytes of sha256("hushos/drive/key-id/v1" || 0x00 || key)
 *   entry       24 || seal(past key || sha256(its list's statement) || sha256(the file's upgrade list's statement)
 *               || 32 reserved bytes), zeros where there is no such list,
 *               for ["hushos/drive/history-key", 1, workspaceId, nodeId, keyId, keyEpoch]
 *   list        32 bytes for each signed version under the key when it was closed, one after another. A version
 *               without a signature isn't on it and isn't counted, and never reads better than unsigned:
 *               sha256(["hushos/drive/listed", 1, versionId, objectId, contentSuite, sha256(contentKeyEnvelope),
 *                       writer, sha256(signature)])
 *               sha256(["hushos/drive/listed", 2, versionId, objectId, contentSuite, sha256(contentKeyEnvelope),
 *                       writer, bytes, sha256(Ed25519 signature)])
 *   statement   ["hushos/drive/sig/history", N, "written", ["account", userId, keyVersion], workspaceId, nodeId,
 *                ["key", keyId], count, sha256(list)]
 *
 * N is the version of a list, its lines and its statement, and follows whoever signs it: 2 from an account on version
 * 3 keys, with both halves as for any record (signed-records.ts), 1 from anybody else, with Ed25519 alone. In both a
 * list closes a key and nothing else, and the entry's third part stays zeros. The reserved bytes are zeros as well,
 * and mean nothing here: whoever seals an entry again copies them as they are, so that a later release can say
 * something there.
 *
 * The list closes a key once, in the key change that ends it, and is of the versions under the key then: one that
 * turns up there later is on no list the entry names. The hushos-core crate is held to the same cases
 * (fixtures/history-cases.json).
 */

export const KEY_ID_BYTES = 16;
export const LISTED_BYTES = 32;
export const HISTORY_ENTRY_BYTES = SIZES.historyEntry;
const KEY_ID_LABEL = new TextEncoder().encode('hushos/drive/key-id/v1');
const NONE = new Uint8Array(LISTED_BYTES);

/* The one place that says which versions of a list and its statement this app makes and reads. */
function known(version: number) {
    if (version !== 1 && version !== 2) throw new CryptoError('Invalid list.');
    return version;
}

const sha256 = async (bytes: Uint8Array) =>
    new Uint8Array(await crypto.subtle.digest('SHA-256', bytes.slice()));

function sized(value: Uint8Array, length: number, what: string) {
    if (value.length !== length) throw new CryptoError(`Invalid ${what}.`);
    return value;
}
function suite(value: number) {
    if (count(value, 'content suite') > 0xffff_ffff)
        throw new CryptoError('Invalid content suite.');
    return value;
}

/* What names a file's key: two keys at one epoch, after a move, have two names. */
export async function historyKeyId(key: Uint8Array) {
    const named = new Uint8Array(KEY_ID_LABEL.length + 1 + KEY_BYTES);
    named.set(KEY_ID_LABEL);
    named.set(sized(key, KEY_BYTES, 'key'), KEY_ID_LABEL.length + 1);
    try {
        return (await sha256(named)).slice(0, KEY_ID_BYTES);
    } finally {
        named.fill(0);
    }
}

/*
 * A version as its row has it. One that a key change sealed again has that change's signature, and `signerId` is whose
 * device made it: its statement names the version's origin, so the origin is covered too. An older signature that
 * is still beside it covers no origin and counts for nothing. Signatures are as they are stored (record-signature.ts).
 */
export type ListedVersion = {
    versionId: string;
    objectId: string;
    contentSuite: number;
    contentKeyEnvelope: Uint8Array;
    /* What its record says of the stored bytes. Only a line of version 2 has it. */
    bytes: StoredBytes;
    /* Null for a link's, whose signature names it, and for an account that is gone. */
    signerId: string | null;
    signature: Uint8Array | null;
    rekeySignature: Uint8Array | null;
};

/* A stored signature as a list has it: what is none at all is on one of version 1 as it is, as it always was. */
function signatureOn(listVersion: number, stored: Uint8Array): ServedSignature {
    try {
        return readRecordSignature(stored);
    } catch (error) {
        if (listVersion !== 1 || !(error instanceof CryptoError)) throw error;
        return { is: 'v1', signature: stored };
    }
}

/*
 * A version's 32 bytes on a list; null for one that nobody signed, or nobody who can be named: it is on none.
 *
 * A line of version 1 has the signature's digest as it is stored, a head included. It names the writer by account
 * alone and has no words for a link, so whoever signs lists in version 1 leaves such a version to somebody else's
 * device. A line of version 2 has the digest of the Ed25519 half, by which the other half is kept too, and names the
 * writer as the signed statement does. A version 1 signature says nothing of the key version, and neither does the
 * line then: that is found by checking the signature, as for any version.
 */
export async function listedVersion(listVersion: number, version: ListedVersion) {
    known(listVersion);
    const { signerId, contentSuite } = version;
    const stored = version.rekeySignature ?? version.signature;
    if (stored === null) return null;
    const signed = signatureOn(listVersion, stored);
    if (signed.is === 'newer') throw new CryptoError('Invalid signature.');
    const byLink = signed.is === 'v2' && signed.linkId !== null;
    if (byLink ? listVersion === 1 : signerId === null) {
        if (byLink) throw new CryptoError('Invalid writer.');
        return null;
    }
    const writer: (string | number)[] = byLink
        ? ['link', uuid(signed.linkId, 'link id')]
        : ['account', uuid(signerId, 'user id')];
    if (listVersion === 2 && signed.is === 'v2') writer.push(signed.version);
    const at = [
        'hushos/drive/listed',
        listVersion,
        uuid(version.versionId, 'version id'),
        uuid(version.objectId, 'object id'),
        suite(contentSuite),
    ];
    const bytes = listVersion === 2 ? [bytesParts(contentSuite, version.bytes)] : [];
    const [sealed, over] = await Promise.all([
        digest(version.contentKeyEnvelope),
        digest(listVersion === 2 ? signed.signature : stored),
    ]);
    return sha256(encodeStatement([...at, sealed, writer, ...bytes, over]));
}

/* Whether a version is on a list. */
export function isListed(listed: Uint8Array, entry: Uint8Array) {
    checkList(listed);
    sized(entry, LISTED_BYTES, 'list');
    for (let at = 0; at < listed.length; at += LISTED_BYTES)
        if (sameBytes(listed.subarray(at, at + LISTED_BYTES), entry)) return true;
    return false;
}

function checkList(listed: Uint8Array) {
    if (listed.length % LISTED_BYTES !== 0) throw new CryptoError('Invalid list.');
    return listed.length / LISTED_BYTES;
}

/* What a list closes, and who signs it. */
export type HistoryList = {
    version: number;
    workspaceId: string;
    nodeId: string;
    /* One of the file's keys, or everything there was before the upgrade, which no list of version 1 may say. */
    closes: { key: Uint8Array } | 'upgrade';
    signer: { userId: string; keyVersion: number };
};

/*
 * What the device that ends a key signs. It is given `listed`'s digest and how many versions are on it, never the
 * versions: which they were is the server's word (docs/version-history-design.md 4). None is a list too: a version
 * that turns up under the key later is not on it.
 */
export function historyStatement(list: HistoryList, versions: number, listedDigest: Uint8Array) {
    const version = known(list.version);
    if (!Number.isSafeInteger(versions) || versions < 0) throw new CryptoError('Invalid list.');
    if (list.closes === 'upgrade') throw new CryptoError('Invalid list.');
    return encodeStatement([
        'hushos/drive/sig/history',
        version,
        'written',
        [
            'account',
            uuid(list.signer.userId, 'user id'),
            count(list.signer.keyVersion, 'key version'),
        ],
        uuid(list.workspaceId, 'workspace id'),
        uuid(list.nodeId, 'node id'),
        ['key', encode(sized(list.closes.key, KEY_ID_BYTES, 'key id'))],
        versions,
        encode(sized(listedDigest, LISTED_BYTES, 'list')),
    ]);
}

/*
 * The Ed25519 signature over a list, and the digest of what it signs: the entry's second part. In version 2 `statement`
 * goes into the signer's batch as well (signBatch), and the row takes the signature with its head
 * (packRecordSignature, as `written`).
 */
export async function signHistoryList(
    list: HistoryList,
    versions: number,
    listedDigest: Uint8Array,
    signingKey: Uint8Array,
) {
    const statement = historyStatement(list, versions, listedDigest);
    const [signature, statementDigest] = await Promise.all([
        signStatement(statement, signingKey),
        sha256(statement),
    ]);
    return { signature, statementDigest, statement };
}

/*
 * Which version of a list a stored signature is over, and its Ed25519 half. Null for a head that isn't of the account
 * and key version the row names, and for a form no list is signed in: neither is a list's signature.
 */
export function listSignature(stored: Uint8Array, signerKeyVersion: number) {
    const signed = readRecordSignature(stored);
    if (signed.is === 'v1') return { version: 1, signature: signed.signature } as const;
    if (signed.is === 'newer' || signed.form !== 'written' || signed.writer !== 'account')
        return null;
    return signed.version === signerKeyVersion
        ? ({ version: 2, signature: signed.signature } as const)
        : null;
}

/* The same where a later app's is none of these, and bytes that are no signature at all are left to version 1. */
function signedAs(stored: Uint8Array, signerKeyVersion: number) {
    try {
        if (readRecordSignature(stored).is === 'newer') return 'newer';
        return listSignature(stored, signerKeyVersion);
    } catch (error) {
        if (!(error instanceof CryptoError)) throw error;
        return null;
    }
}
/* Which version a list is, and its lines with it, as its signature says. */
export function listVersionOf(stored: Uint8Array): 1 | 2 {
    return stored.length > SIZES.writerSignature[1] ? 2 : 1;
}

/* A list as it was asked about: whoever handed it may change theirs while a digest is awaited. */
const listCopy = (list: HistoryList): HistoryList => ({
    ...list,
    closes: list.closes === 'upgrade' ? list.closes : { key: copyOf(list.closes.key) },
    signer: { ...list.signer },
});

/*
 * The digest of a served version 1 list's statement when its signature holds under `signingPublicKey`, else null.
 * Whether that person may sign it, and whether the entry names this very list, is for whoever asks.
 */
export async function checkedHistoryList(
    list: HistoryList,
    listed: Uint8Array,
    signature: Uint8Array,
    signingPublicKey: Uint8Array,
) {
    // Version 2 needs both halves: Ed25519 alone is no signature there.
    if (list.version !== 1) return null;
    const named = listCopy(list);
    const [given, key] = [copyOf(signature), copyOf(signingPublicKey)];
    let statement: Uint8Array;
    try {
        statement = historyStatement(named, checkList(listed), await sha256(listed));
    } catch {
        return null;
    }
    return (await verifyStatement(statement, given, key)) ? sha256(statement) : null;
}

/*
 * The same for a list of version 2, by the one pair of its signer's keys that the statement names; null where `keys`
 * are another's, or of another version. `proof` null: the server gave no lattice half, which is `unchecked`. `not
 * asked` goes by the Ed25519 half alone, as a row that is only listed does. `held`: the halves that were good before
 * in this session, which take the place of one that isn't here (held-halves.ts).
 */
export async function checkedHistoryListV2(
    list: HistoryList,
    listed: Uint8Array,
    signature: Uint8Array,
    proof: BatchProof | null | 'not asked',
    keys: WriterKeys,
    held?: HeldHalves,
): Promise<Uint8Array | 'unchecked' | null> {
    const by = { kind: 'account', ...list.signer } as const;
    if (list.version !== 2 || !sameWriter(by, keys.writer)) return null;
    const named = listCopy(list);
    const [given, own] = [copyOf(signature), writerKeysCopy(keys)];
    const half = proof === null || proof === 'not asked' ? proof : proofCopy(proof);
    let statement: Uint8Array;
    try {
        statement = historyStatement(named, checkList(listed), await sha256(listed));
    } catch {
        return null;
    }
    if (!(await verifyStatement(statement, given, own.signingPublicKey))) return null;
    if (half === 'not asked') return sha256(statement);
    const name = await held?.named(statement, own.mlDsaPublicKey);
    if (!name || !held!.has(name)) {
        if (half === null) return 'unchecked';
        if (!(await verifyBatch(statement, half, by, own.mlDsaPublicKey))) return null;
        if (name) held!.add(name);
    }
    return sha256(statement);
}

/*
 * What a version 2 list's statement hashes to where its Ed25519 half and what goes with it hold, as its signer's pairs
 * have it (list-signers.ts).
 */
export type ListCheck = (
    list: HistoryList,
    listed: Uint8Array,
    signature: Uint8Array,
) => Promise<Uint8Array | 'unchecked' | null>;
/*
 * Whose keys may have signed a list: all that somebody who may has had. `linksLoaded` false says that one of theirs may
 * be missing. Null for nobody who may; `unchecked` while that can't be told. `inVersion2` checks a list of that version;
 * without it there is nothing to check one with.
 */
export type ListSigner =
    | { keys: readonly Uint8Array[]; linksLoaded: boolean; inVersion2?: ListCheck }
    | 'unchecked'
    | null;

/*
 * Somebody who may, by the keys known of them, but for those that never signed version 1: only a list of that version
 * is held to these (historyListBy).
 */
export function listSignerOf(
    known: TrustedSigner,
    linksLoaded: boolean,
    inVersion2?: ListCheck,
): ListSigner {
    const { current, retired } = inVersionOne(known);
    const keys = [...(current ? [current] : []), ...retired];
    return { keys, linksLoaded, ...(inVersion2 ? { inVersion2 } : {}) };
}

/*
 * The statement's digest of a list by whoever may sign it, null for a list that doesn't hold. Its version is the one
 * its signature is in, whatever `list` says. One that came after this app is `unchecked`, as one of version 2 is for
 * somebody of whom no pair is known: nothing may be said against a list for that.
 */
export async function historyListBy(
    list: HistoryList,
    listed: Uint8Array,
    signature: Uint8Array,
    signer: ListSigner,
): Promise<Uint8Array | 'unchecked' | null> {
    if (signer === null || signer === 'unchecked') return signer;
    const signed = signedAs(signature, list.signer.keyVersion);
    if (signed === 'newer') return 'unchecked';
    if (signed && signed.version === 2) {
        const named = { ...listCopy(list), version: 2 };
        return signer.inVersion2?.(named, copyOf(listed), copyOf(signed.signature)) ?? 'unchecked';
    }
    const named = { ...listCopy(list), version: 1 };
    const [bytes, given] = [copyOf(listed), copyOf(signature)];
    const { linksLoaded } = signer;
    for (const key of signer.keys.map(copyOf)) {
        const held = await checkedHistoryList(named, bytes, given, key);
        if (held) return held;
    }
    return linksLoaded ? null : 'unchecked';
}

export type HistoryEntryContext = {
    workspaceId: string;
    nodeId: string;
    /* The past key's name, and the present key's epoch. */
    keyId: Uint8Array;
    keyEpoch: number;
};
/*
 * What an entry holds: the past key, the digests of the statements of its two lists, and what is reserved. Null
 * where there are zeros.
 */
export type HistoryEntry = {
    key: Uint8Array;
    list: Uint8Array | null;
    upgrade: Uint8Array | null;
    reserved: Uint8Array | null;
};

function entryContext(ctx: HistoryEntryContext) {
    return encodeStatement([
        'hushos/drive/history-key',
        1,
        uuid(ctx.workspaceId, 'workspace id'),
        uuid(ctx.nodeId, 'node id'),
        encode(sized(ctx.keyId, KEY_ID_BYTES, 'key id')),
        count(ctx.keyEpoch, 'key epoch'),
    ]);
}

/* A past key and its lists under the file's present key. Refused for a key that isn't the one named. */
export async function sealHistoryEntry(
    ctx: HistoryEntryContext,
    presentKey: Uint8Array,
    entry: HistoryEntry,
) {
    const aad = entryContext(ctx);
    if (!sameBytes(await historyKeyId(entry.key), ctx.keyId))
        throw new CryptoError('Invalid key id.');
    const inside = new Uint8Array(KEY_BYTES + 3 * LISTED_BYTES);
    inside.set(entry.key);
    for (const [index, part] of [entry.list, entry.upgrade, entry.reserved].entries()) {
        if (part === null) continue;
        // Zeros say that there is no list: no digest may be read as that.
        if (sameBytes(sized(part, LISTED_BYTES, 'list'), NONE))
            throw new CryptoError('Invalid list.');
        inside.set(part, KEY_BYTES + index * LISTED_BYTES);
    }
    const nonce = crypto.getRandomValues(new Uint8Array(ENVELOPE_NONCE_BYTES));
    try {
        const body = await encryptKey(inside, sized(presentKey, KEY_BYTES, 'key'), nonce, aad);
        const envelope = new Uint8Array(HISTORY_ENTRY_BYTES);
        envelope.set(nonce);
        envelope.set(body, nonce.length);
        return envelope;
    } finally {
        inside.fill(0);
    }
}

/* An entry opened. It proves itself: the key inside has to have the name it is served under. */
export async function openHistoryEntry(
    ctx: HistoryEntryContext,
    presentKey: Uint8Array,
    envelope: Uint8Array,
): Promise<HistoryEntry> {
    const aad = entryContext(ctx);
    if (envelope.length !== HISTORY_ENTRY_BYTES)
        throw new CryptoError('This encrypted envelope is damaged.');
    const inside = await decryptKey(
        envelope.subarray(ENVELOPE_NONCE_BYTES),
        sized(presentKey, KEY_BYTES, 'key'),
        envelope.subarray(0, ENVELOPE_NONCE_BYTES),
        aad,
    );
    try {
        const key = inside.slice(0, KEY_BYTES);
        if (!sameBytes(await historyKeyId(key), ctx.keyId)) {
            key.fill(0);
            throw new CryptoError('This encrypted envelope is damaged.');
        }
        const part = (index: number) => {
            const at = KEY_BYTES + index * LISTED_BYTES;
            const digested = inside.slice(at, at + LISTED_BYTES);
            return sameBytes(digested, NONE) ? null : digested;
        };
        return { key, list: part(0), upgrade: part(1), reserved: part(2) };
    } finally {
        inside.fill(0);
    }
}
