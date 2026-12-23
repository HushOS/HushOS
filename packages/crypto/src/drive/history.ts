import { decryptKey, encryptKey } from '../primitives/aead';
import { encodeStatement, sameBytes, uuid } from '../primitives/canonical';
import { CryptoError } from '../primitives/errors';
import { encode } from '../primitives/keys';
import type { Writer } from '../primitives/signature-batch';
import { count, digest, signStatement, verifyStatement } from '../primitives/signatures';
import { SIZES } from '../primitives/sizes';
import { ENVELOPE_NONCE_BYTES, KEY_BYTES } from './drive';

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
 *   statement   ["hushos/drive/sig/history", 1, "written", ["account", userId, keyVersion], workspaceId, nodeId,
 *                ["key", keyId], count, sha256(list)]
 *
 * 1 is the statement's version, the only one there is. Under it a list closes a key and nothing else, and the entry's
 * third part stays zeros. The reserved bytes are zeros as well, and mean nothing here: whoever seals an entry again
 * copies them as they are, so that a later release can say something there.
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
    if (version !== 1) throw new CryptoError('Invalid list.');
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
 * A version as its row has it. One that a key change sealed again has that change's signature, and `writer` is whose
 * device made it: its statement names the version's origin, so the origin is covered too. An older signature that
 * is still beside it covers no origin and counts for nothing.
 */
export type ListedVersion = {
    versionId: string;
    objectId: string;
    contentSuite: number;
    contentKeyEnvelope: Uint8Array;
    writer: { kind: 'account'; userId: string } | Extract<Writer, { kind: 'link' }>;
    signature: Uint8Array | null;
    rekeySignature: Uint8Array | null;
};

/* A version's 32 bytes on a list; null for one nobody signed, which is on none. */
export async function listedVersion(listVersion: number, version: ListedVersion) {
    known(listVersion);
    const signature = version.rekeySignature ?? version.signature;
    if (signature === null) return null;
    return sha256(
        encodeStatement([
            'hushos/drive/listed',
            listVersion,
            uuid(version.versionId, 'version id'),
            uuid(version.objectId, 'object id'),
            suite(version.contentSuite),
            await digest(version.contentKeyEnvelope),
            listedWriter(version.writer),
            await digest(signature),
        ]),
    );
}

/*
 * The writer in a version 1 entry. A row says which account signed it and not under which of its keys, and neither
 * does the statement that was signed: that is found by checking the signature, as for any version. A link
 * signs none of these.
 */
function listedWriter(writer: ListedVersion['writer']) {
    if (writer.kind !== 'account') throw new CryptoError('Invalid writer.');
    return ['account', uuid(writer.userId, 'user id')];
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

/* The signature over a list, and the digest of what it signs: the entry's second part. */
export async function signHistoryList(
    list: HistoryList,
    versions: number,
    listedDigest: Uint8Array,
    signingKey: Uint8Array,
) {
    const statement = historyStatement(list, versions, listedDigest);
    return {
        signature: await signStatement(statement, signingKey),
        statementDigest: await sha256(statement),
    };
}

/*
 * The digest of a served list's statement when its signature holds under `signingPublicKey`, else null. Whether that
 * person may sign it, and whether the entry names this very list, is for whoever asks.
 */
export async function checkedHistoryList(
    list: HistoryList,
    listed: Uint8Array,
    signature: Uint8Array,
    signingPublicKey: Uint8Array,
) {
    let statement: Uint8Array;
    try {
        statement = historyStatement(list, checkList(listed), await sha256(listed));
    } catch {
        return null;
    }
    return (await verifyStatement(statement, signature, signingPublicKey))
        ? sha256(statement)
        : null;
}

/*
 * Whose keys may have signed a list: all that somebody who may has had. `linksLoaded` false says that one of theirs may
 * be missing. Null for nobody who may; `unchecked` while that can't be told.
 */
export type ListSigner = { keys: readonly Uint8Array[]; linksLoaded: boolean } | 'unchecked' | null;

/* checkedHistoryList by whoever may sign it: the statement's digest, null for a list that doesn't hold. */
export async function historyListBy(
    list: HistoryList,
    listed: Uint8Array,
    signature: Uint8Array,
    signer: ListSigner,
): Promise<Uint8Array | 'unchecked' | null> {
    if (signer === null || signer === 'unchecked') return signer;
    for (const key of signer.keys) {
        const held = await checkedHistoryList(list, listed, signature, key);
        if (held) return held;
    }
    return signer.linksLoaded ? null : 'unchecked';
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
