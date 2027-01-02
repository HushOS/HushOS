import { sameBytes } from '../primitives/canonical';
import { CryptoError } from '../primitives/errors';
import { copyOf } from '../primitives/keys';
import {
    digestText,
    proofCopy,
    sameWriter,
    verifyBatch,
    writerParts,
    type BatchProof,
    type Writer,
} from '../primitives/signature-batch';
import {
    count,
    digest,
    metadataRekeyedStatement,
    metadataStatements,
    openOriginAs,
    rekeyerIntegrityOf,
    statement,
    text,
    verifyStatement,
    versionRekeyedStatement,
    versionStatements,
    type Integrity,
    type MetadataStatement,
    type TrustedSigner,
    type VersionStatement,
} from '../primitives/signatures';
import { SIZES } from '../primitives/sizes';
import { SIGNED_CONTENT_SUITE, signedVersionContext } from './content-v4';
import {
    contentKeyContext,
    METADATA_ENVELOPE_MAX_BYTES,
    metadataContext,
    versionEnvelopeBytes,
} from './drive';
import type { HeldHalves } from './held-halves';
import { readRecordSignature, rowWriter } from './record-signature';

/*
 * Version 2 of what a writer signs over a file's or a folder's record
 * (docs/identity-v3-design.md 4, "What is signed"), one form for all of them:
 *
 *   [domain, 2, form, writer, workspaceId, nodeId, ...the record's own fields, ...the origin's]
 *
 *   metadata  "hushos/drive/sig/metadata"  kind, metadataVersion, sha256(metadataEnvelope)
 *   version   "hushos/drive/sig/version"   versionId, objectId, contentSuite, sha256(contentKeyEnvelope), bytes
 *   origin    only with "rekeyed": writer, sha256(envelope), sha256(signature), keyEpoch, sha256(wrappedKey), held
 *
 * Version 2 says hybrid: Ed25519 over the statement, and ML-DSA-87 over the
 * batch it is in (primitives/signature-batch.ts). Neither half alone is a
 * signature. Version 1 (primitives/signatures.ts) is Ed25519 alone.
 */

/*
 * written: it is mine. saved: I took it in from a link. resealed: I locked it
 * again and don't vouch for who wrote it. rekeyed: I locked it again, and here
 * is who did.
 */
export type RecordForm = 'written' | 'saved' | 'resealed' | 'rekeyed';
/* What a version says of its stored bytes: their root (content-root.ts), or that they were stored before roots were. */
export type StoredBytes = { root: string } | 'unread';

export type SignedRecord =
    | { record: 'metadata'; statement: MetadataStatement; envelope: Uint8Array }
    | {
          record: 'version';
          statement: VersionStatement;
          envelope: Uint8Array;
          bytes: StoredBytes;
      };

/* A row's record as version 2 signs it. `contentRoot`: what the row says a file in suite 4 is. No other suite has one. */
export function recordOfRow(
    record: 'metadata',
    statement: MetadataStatement,
    envelope: Uint8Array,
): SignedRecord;
export function recordOfRow(
    record: SignedRecord['record'],
    statement: MetadataStatement | VersionStatement,
    envelope: Uint8Array,
    /* Never left out: a file in suite 4 without it can't be signed, and none of its signatures holds. */
    contentRoot: string | null | undefined,
): SignedRecord;
export function recordOfRow(
    record: SignedRecord['record'],
    statement: MetadataStatement | VersionStatement,
    envelope: Uint8Array,
    contentRoot?: string | null,
): SignedRecord {
    if (record === 'metadata')
        return { record, statement: statement as MetadataStatement, envelope };
    const version = statement as VersionStatement;
    const root = version.contentSuite === SIGNED_CONTENT_SUITE ? contentRoot : null;
    // One that is no root, an empty one too, is what the signature is checked over: that isn't a row without one.
    return { record, statement: version, envelope, bytes: root == null ? 'unread' : { root } };
}
/* Whether version 2 signs more of a file than its row brings here: one in suite 4 without its root, or in a later suite. */
export const saysMore = (signed: SignedRecord) =>
    signed.record === 'version' &&
    signed.statement.contentSuite >= SIGNED_CONTENT_SUITE &&
    signed.bytes === 'unread';

/* The writer's record a key change kept, as the device that made the change names it. */
export type KeptOrigin = {
    writer: Writer;
    envelope: Uint8Array;
    signature: Uint8Array;
    /* The node key's epoch after the change, under which the origin's opening key is wrapped. */
    keyEpoch: number;
    keyEnvelope: Uint8Array;
    /* Whether that device found the writer's signature good, by its own pins or the member list. */
    held: boolean;
};

export type SignedAs =
    | { form: Exclude<RecordForm, 'rekeyed'>; writer: Writer }
    | { form: 'rekeyed'; writer: Writer; origin: KeptOrigin };

/*
 * What a caller handed over, as it was then. Everything here is checked across awaits, so it is copied
 * before the first: what was checked is what the answer is about, whatever the caller does meanwhile.
 */
export function recordCopy(signed: SignedRecord): SignedRecord {
    const envelope = copyOf(signed.envelope);
    if (signed.record === 'metadata')
        return { ...signed, statement: { ...signed.statement }, envelope };
    const bytes = signed.bytes === 'unread' ? signed.bytes : { ...signed.bytes };
    return { ...signed, statement: { ...signed.statement }, envelope, bytes };
}
const originCopy = (origin: KeptOrigin): KeptOrigin => ({
    ...origin,
    writer: { ...origin.writer },
    envelope: copyOf(origin.envelope),
    signature: copyOf(origin.signature),
    keyEnvelope: copyOf(origin.keyEnvelope),
});
const signedAsCopy = (as: SignedAs): SignedAs =>
    as.form === 'rekeyed'
        ? { ...as, writer: { ...as.writer }, origin: originCopy(as.origin) }
        : { ...as, writer: { ...as.writer } };

/* Suite 4 always names its root, and no older suite has one. */
export function bytesParts(suite: number, bytes: StoredBytes) {
    const signed = count(suite, 'content suite') === SIGNED_CONTENT_SUITE;
    if (suite > SIGNED_CONTENT_SUITE)
        throw new CryptoError('This file was stored in a way this app does not support.');
    if (signed !== (bytes !== 'unread')) throw new CryptoError('Invalid file record.');
    return bytes === 'unread' ? ['unread'] : ['sha256', digestText(bytes.root)];
}

async function recordParts(signed: SignedRecord) {
    const sealed = await digest(signed.envelope);
    if (signed.record === 'metadata') {
        const { kind, metadataVersion } = signed.statement;
        if (kind !== 'folder' && kind !== 'file') throw new CryptoError('Invalid node kind.');
        return [kind, count(metadataVersion, 'metadata version'), sealed];
    }
    const { versionId, objectId, contentSuite } = signed.statement;
    return [
        text(versionId, 'version id'),
        text(objectId, 'object id'),
        contentSuite,
        sealed,
        bytesParts(contentSuite, signed.bytes),
    ];
}

async function originParts(origin: KeptOrigin) {
    if (origin.signature.length !== SIZES.ed25519.signature)
        throw new CryptoError('Invalid signature.');
    return [
        writerParts(origin.writer),
        await digest(origin.envelope),
        await digest(origin.signature),
        count(origin.keyEpoch, 'key epoch'),
        await digest(origin.keyEnvelope),
        origin.held,
    ];
}

/* What both halves are over: Ed25519 signs these bytes, and they are a leaf of the writer's batch. */
export async function recordStatement(record: SignedRecord, by: SignedAs) {
    const [signed, as] = [recordCopy(record), signedAsCopy(by)];
    if (!['written', 'saved', 'resealed', 'rekeyed'].includes(as.form))
        throw new CryptoError('Invalid signature form.');
    // Taking something in and locking it again are what a person's device does.
    if (as.writer.kind === 'link' && as.form !== 'written')
        throw new CryptoError('Invalid signature form.');
    // A link came after suite 4, so what it stores is always covered. A person's older files are not.
    if (as.writer.kind === 'link' && signed.record === 'version' && signed.bytes === 'unread')
        throw new CryptoError('Invalid file record.');
    return statement([
        signed.record === 'metadata' ? 'hushos/drive/sig/metadata' : 'hushos/drive/sig/version',
        2,
        as.form,
        writerParts(as.writer),
        text(signed.statement.workspaceId, 'workspace id'),
        text(signed.statement.nodeId, 'node id'),
        ...(await recordParts(signed)),
        ...(as.form === 'rekeyed' ? await originParts(as.origin) : []),
    ]);
}

/* One pair of a writer's public keys, under the key version (or the generation) it was made for. */
export type WriterKeys = {
    writer: Writer;
    signingPublicKey: Uint8Array;
    mlDsaPublicKey: Uint8Array;
};
/*
 * The keys a reader trusts for one writer: the present ones and those they
 * replaced. `seen`: nobody compared words, as for TrustedSigner. `onlyVersion2`:
 * as there, those of the Ed25519 keys that never signed version 1, under which a
 * kept version 1 signature isn't valid.
 */
export type TrustedWriter = {
    current: WriterKeys;
    retired: readonly WriterKeys[];
    seen?: boolean;
    onlyVersion2?: readonly Uint8Array[];
};

export const writerKeysCopy = (keys: WriterKeys): WriterKeys => ({
    writer: { ...keys.writer },
    signingPublicKey: copyOf(keys.signingPublicKey),
    mlDsaPublicKey: copyOf(keys.mlDsaPublicKey),
});
const trustedCopy = (trusted: TrustedWriter | null): TrustedWriter | null =>
    trusted && {
        ...trusted,
        current: writerKeysCopy(trusted.current),
        retired: trusted.retired.map(writerKeysCopy),
        onlyVersion2: trusted.onlyVersion2?.map(copyOf),
    };

/*
 * The one pair that may have signed as `writer`, and whether it was replaced.
 * The statement names the version, so no other pair is ever tried.
 */
function keysOf(writer: Writer, trusted: TrustedWriter | null) {
    if (!trusted) return null;
    if (sameWriter(writer, trusted.current.writer))
        return { keys: trusted.current, retired: false };
    const old = trusted.retired.find((keys) => sameWriter(writer, keys.writer));
    return old ? { keys: old, retired: true } : null;
}

/*
 * What a record of version 2 reads as: the words of Integrity, and three more.
 * - by-link: it came through a link, whose signature holds. Whoever had the
 *   link wrote it, its maker maybe, and it says no more than that. `trusted`
 *   has the link's keys only where its signature still counts: linkTrust in
 *   link-writer.ts;
 * - rekeyed: whoever locked the record again signed that, with keys the reader
 *   knows. It says nothing of who wrote it: keptIntegrity does;
 * - newer-app: it is in a form that came after this app. Nobody is blamed, and
 *   HushOS has to be updated. The word for a writer of an unknown kind too
 *   (readRecordSignature's `newer`).
 */
export type SignedVerdict = Integrity | 'by-link' | 'rekeyed' | 'newer-app';

/* A file in a suite that came after this app: it can't build the statement, so it can't say that a signature is wrong. */
const isNewer = (signed: SignedRecord) =>
    signed.record === 'version' &&
    Number.isSafeInteger(signed.statement.contentSuite) &&
    signed.statement.contentSuite > SIGNED_CONTENT_SUITE;

/* What a check ends in when it throws: a record that can't be built is wrong, anything else couldn't be checked. */
const failed = (error: unknown) => (error instanceof CryptoError ? 'bad-signature' : 'unchecked');

/* The lattice half, asked for or not. `null`: the server gave none, which can't be told from it having withheld one. */
type Asked = { proof: BatchProof | null } | 'not asked';

/* Whose word the statement is, and in which form, as far as it was asked. It never says `rekeyed`. */
async function signerVerdict(
    signed: SignedRecord,
    by: SignedAs,
    given: Uint8Array | null,
    asked: Asked,
    known: TrustedWriter | null,
    held?: HeldHalves,
): Promise<Exclude<SignedVerdict, 'rekeyed'>> {
    if (isNewer(signed)) return 'newer-app';
    if (!given) return 'unsigned';
    const [as, signature, trusted] = [signedAsCopy(by), copyOf(given), trustedCopy(known)];
    const proof = asked === 'not asked' ? asked : asked.proof && proofCopy(asked.proof);
    const pair = keysOf(as.writer, trusted);
    if (!pair) return 'unknown-signer';
    try {
        const message = await recordStatement(signed, as);
        if (!(await verifyStatement(message, signature, pair.keys.signingPublicKey)))
            return 'bad-signature';
        if (proof !== 'not asked') {
            // Good once is good for good, whatever the server hands out now.
            const name = await held?.named(message, pair.keys.mlDsaPublicKey);
            if (!name || !held!.has(name)) {
                if (!proof) return 'unchecked';
                if (!(await verifyBatch(message, proof, as.writer, pair.keys.mlDsaPublicKey)))
                    return 'bad-signature';
                if (name) held!.add(name);
            }
        }
    } catch (error) {
        return failed(error);
    }
    if (as.writer.kind === 'link') return 'by-link';
    if (pair.retired) return 'retired-key';
    if (as.form === 'saved') return 'saved-from-link';
    if (as.form === 'resealed') return 'resealed';
    return trusted!.seen ? 'seen' : 'verified';
}

/* A good signature on a record locked again is its signer's word for the locking alone. */
const HOLDS: readonly SignedVerdict[] = ['verified', 'seen', 'retired-key'];
const ofRecord = (form: RecordForm, verdict: SignedVerdict): SignedVerdict =>
    form === 'rekeyed' && HOLDS.includes(verdict) ? 'rekeyed' : verdict;

/*
 * What the Ed25519 half says, which is what a row shows as it is listed. A
 * writer whose keys at that version the reader doesn't hold, or who can't be
 * named, is an unknown signer.
 */
export async function recordIntegrity(
    signed: SignedRecord,
    as: SignedAs,
    signature: Uint8Array | null,
    trusted: TrustedWriter | null,
): Promise<SignedVerdict> {
    return ofRecord(as.form, await signerVerdict(signed, as, signature, 'not asked', trusted));
}

/*
 * What both halves say, for a row on screen and before a file is opened. Each
 * is checked here, so nothing said about the record before counts. `proof`
 * null: the server gave none, and the record is unchecked, but where `held` has it (held-halves.ts).
 */
export async function wholeIntegrity(
    signed: SignedRecord,
    as: SignedAs,
    signature: Uint8Array | null,
    proof: BatchProof | null,
    trusted: TrustedWriter | null,
    held?: HeldHalves,
): Promise<SignedVerdict> {
    return ofRecord(as.form, await signerVerdict(signed, as, signature, { proof }, trusted, held));
}

/* How a kept record's writer signed it: null for a version 1 signature, which says no more than what primitives/signatures.ts makes of it. */
export type KeptForm = Exclude<RecordForm, 'rekeyed'> | null;

/* A record a key change locked again, as it is served: the present record and what its signer said, with the writer's kept beside it. */
export type RekeyedRow = {
    signed: SignedRecord;
    writer: Writer;
    signature: Uint8Array | null;
    origin: KeptOrigin;
    form: KeptForm;
    /*
     * The lattice halves, for a row on screen and before a file is opened:
     * null where the server gave none. A version 1 signature has none to give.
     * `not asked` for a row that is only listed.
     */
    proofs: { rekeyer: BatchProof | null; origin: BatchProof | null } | 'not asked';
};

/*
 * What a reader shows for a record a key change locked again, in the three
 * answers of RekeyedVerdict (primitives/signatures.ts), by its rules:
 * - origin: who wrote it. The kept record's own verdict if it holds the same
 *   bytes as the present one, bad-signature if it holds others, and unchecked
 *   if that couldn't be found out;
 * - rekeyer: whoever locked it again, for the details alone;
 * - bound: whether both hold the same bytes, read with the node's key.
 * The three are joined here and nowhere else. `nodeKey` null: the reader
 * doesn't hold it. `trust` null: what the reader trusts did not load. Either
 * missing is unchecked.
 *
 * A link's record was good when the keys changed, or never: its generation may
 * have ended since, and only whoever made the change looked before that
 * (ofLink). So `trust.origin` has its keys whether or not it still goes on.
 */
export type OriginVerdicts = {
    origin: Exclude<SignedVerdict, 'rekeyed'>;
    rekeyer: Exclude<SignedVerdict, 'rekeyed'>;
    bound: boolean | null;
};
export async function keptIntegrity(
    row: RekeyedRow,
    key: Uint8Array | null,
    known: { rekeyer: TrustedWriter | null; origin: TrustedWriter | null } | null,
    held?: HeldHalves,
): Promise<OriginVerdicts> {
    const { form } = row;
    // Each part is checked after an await, and all go by the same copy of it.
    const [signed, origin, writer] = [
        recordCopy(row.signed),
        originCopy(row.origin),
        { ...row.writer },
    ];
    const signature = row.signature && copyOf(row.signature);
    const proofs =
        row.proofs === 'not asked'
            ? row.proofs
            : {
                  rekeyer: row.proofs.rekeyer && proofCopy(row.proofs.rekeyer),
                  origin: row.proofs.origin && proofCopy(row.proofs.origin),
              };
    if (isNewer(signed)) return { origin: 'newer-app', rekeyer: 'newer-app', bound: null };
    if (!key || !known) return { origin: 'unchecked', rekeyer: 'unchecked', bound: null };
    const nodeKey = copyOf(key);
    const trust = { rekeyer: trustedCopy(known.rekeyer), origin: trustedCopy(known.origin) };
    const asked = (whose: 'rekeyer' | 'origin'): Asked =>
        proofs === 'not asked' ? proofs : { proof: proofs[whose] };
    const as: SignedAs = { form: 'rekeyed', writer, origin };
    const rekeyer = await signerVerdict(
        signed,
        as,
        signature,
        asked('rekeyer'),
        trust.rekeyer,
        held,
    );
    // Only a present key's word blames somebody for a kept record that doesn't open.
    const bound = await originBound(
        signed,
        origin,
        nodeKey,
        rekeyer === 'verified' || rekeyer === 'seen',
    );
    nodeKey.fill(0);
    if (bound === null) return { origin: 'unchecked', rekeyer, bound };
    if (!bound) return { origin: 'bad-signature', rekeyer, bound };
    const kept: SignedRecord = { ...signed, envelope: origin.envelope };
    const own = form
        ? await signerVerdict(
              kept,
              { form, writer: origin.writer },
              origin.signature,
              asked('origin'),
              trust.origin,
              held,
          )
        : await versionOneVerdict(kept, origin, trust.origin);
    return { origin: own === 'by-link' ? ofLink(origin.held, rekeyer) : own, rekeyer, bound };
}

/*
 * A record signed in version 2 that a member still on version 2 keys has locked again, as it is served: their version 1
 * statement (metadataRekeyedStatement) over the origin's signature as it is stored, head included.
 */
export type MixedRow = {
    signed: SignedRecord;
    /* The epoch of the node key it is under. */
    keyEpoch: number;
    signature: Uint8Array | null;
    origin: {
        envelope: Uint8Array;
        /* Null for a link's, and once the account is gone and nobody keeps its id. */
        signerId: string | null;
        /* As it is stored (record-signature.ts). */
        signature: Uint8Array;
        keyEnvelope: Uint8Array;
    };
    /* The origin's lattice half; the change has none. `not asked` for a row that is only listed. */
    proof: BatchProof | null | 'not asked';
};
/*
 * keptIntegrity for such a record (docs/identity-v3-design.md 4, "A version 1 statement over a version 2 record"). The
 * three answers are found each by itself. `rekeyer` rests on Ed25519 alone, so whoever shows the record never says "both
 * halves" of it. And version 1 has no `held`: nobody says that a link's signature still counted when the keys changed,
 * so a link's record is `unchecked`. An origin in version 1 belongs to rekeyedIntegrityOf, and is `unchecked` here.
 */
export async function mixedIntegrity(
    row: MixedRow,
    key: Uint8Array | null,
    known: { rekeyer: TrustedSigner | null; origin: TrustedWriter | null } | null,
    held?: HeldHalves,
): Promise<OriginVerdicts> {
    const [signed, { keyEpoch }] = [recordCopy(row.signed), row];
    const { signerId } = row.origin;
    const named = {
        envelope: copyOf(row.origin.envelope),
        signature: copyOf(row.origin.signature),
        keyEnvelope: copyOf(row.origin.keyEnvelope),
    };
    const proof =
        row.proof === null || row.proof === 'not asked' ? row.proof : proofCopy(row.proof);
    if (isNewer(signed)) return { origin: 'newer-app', rekeyer: 'newer-app', bound: null };
    if (!key || !known) return { origin: 'unchecked', rekeyer: 'unchecked', bound: null };
    const nodeKey = copyOf(key);
    const trusted = trustedCopy(known.origin);
    const { envelope } = signed;
    const rekeyer = await rekeyerIntegrityOf(
        () => {
            const origin = { ...named, signerId: signerId! };
            return signed.record === 'metadata'
                ? metadataRekeyedStatement({ ...signed.statement, keyEpoch }, envelope, origin)
                : versionRekeyedStatement({ ...signed.statement, keyEpoch }, envelope, origin);
        },
        row.signature,
        known.rekeyer,
        signerId === null,
    );
    const bound = await originBound(
        signed,
        { ...named, keyEpoch },
        nodeKey,
        rekeyer === 'verified' || rekeyer === 'seen',
    );
    nodeKey.fill(0);
    if (bound === null) return { origin: 'unchecked', rekeyer, bound };
    if (!bound) return { origin: 'bad-signature', rekeyer, bound };
    const asked = proof === 'not asked' ? proof : { proof };
    const kept: SignedRecord = { ...signed, envelope: named.envelope };
    return {
        origin: await originVerdict(kept, named.signature, signerId, asked, trusted, held),
        rekeyer,
        bound,
    };
}
async function originVerdict(
    kept: SignedRecord,
    stored: Uint8Array,
    signerId: string | null,
    asked: Asked,
    trusted: TrustedWriter | null,
    held?: HeldHalves,
): Promise<OriginVerdicts['origin']> {
    try {
        const by = readRecordSignature(stored);
        if (by.is === 'newer') return 'newer-app';
        if (by.is === 'v1') return 'unchecked';
        // An origin is what its writer signed, and never a change of keys.
        if (by.form === 'rekeyed') return 'bad-signature';
        const writer = rowWriter(by, signerId);
        if (!writer) return 'unknown-signer';
        const as = { form: by.form, writer };
        const own = await signerVerdict(kept, as, by.signature, asked, trusted, held);
        return own === 'by-link' ? 'unchecked' : own;
    } catch (error) {
        return failed(error);
    }
}

/* A link's good signature on a kept record, by the word of whoever made the key change that they looked at it. */
function ofLink(held: boolean, rekeyer: SignedVerdict) {
    if (!held || !HOLDS.includes(rekeyer)) return 'unchecked';
    return rekeyer === 'retired-key' ? 'retired-key' : 'by-link';
}

/*
 * Whether the kept record holds the same bytes as the present one, read with
 * the node's key: true, false, or null where that couldn't be found out.
 * `attested`: the device that made the change signed for it, and that holds.
 */
async function originBound(
    signed: SignedRecord,
    origin: Pick<KeptOrigin, 'envelope' | 'keyEpoch' | 'keyEnvelope'>,
    nodeKey: Uint8Array,
    attested: boolean,
): Promise<boolean | null> {
    const { workspaceId, nodeId } = signed.statement;
    try {
        const at =
            signed.record === 'metadata'
                ? {
                      aad: metadataContext(signed.statement),
                      fits: (envelope: Uint8Array) =>
                          envelope.length <= METADATA_ENVELOPE_MAX_BYTES,
                      record: {
                          kind: 'metadata' as const,
                          metadataVersion: signed.statement.metadataVersion,
                      },
                  }
                : versionPosition(signed.statement);
        const opened = await openOriginAs(nodeKey, signed.envelope, origin, {
            workspaceId,
            nodeId,
            keyEpoch: origin.keyEpoch,
            ...at,
        });
        if ('key' in opened) {
            opened.key.fill(0);
            return true;
        }
        if (opened.unbound === 'differ') return false;
        return opened.unbound === 'origin' && attested ? false : null;
    } catch {
        return null;
    }
}
function versionPosition(version: VersionStatement) {
    const signed = version.contentSuite === SIGNED_CONTENT_SUITE;
    const bytes = signed ? SIZES.versionEnvelopeV4 : versionEnvelopeBytes(version.contentSuite);
    return {
        aad: signed
            ? signedVersionContext(version)
            : contentKeyContext({ ...version, suite: version.contentSuite }),
        fits: (envelope: Uint8Array) => envelope.length === bytes,
        record: { kind: 'version' as const, versionId: version.versionId },
    };
}

/*
 * The kept record's verdict by a version 1 signature, tried as each of its
 * three forms under the one pair of keys the statement of the key change
 * names. It says nothing of a file's bytes, so it is none for a file in suite 4,
 * and no link ever signed in it, nor anybody under a key that came after it.
 */
async function versionOneVerdict(
    kept: SignedRecord,
    origin: KeptOrigin,
    trusted: TrustedWriter | null,
): Promise<Integrity> {
    const pair = keysOf(origin.writer, trusted);
    if (!pair) return 'unknown-signer';
    if (origin.writer.kind === 'link') return 'bad-signature';
    const { signingPublicKey } = pair.keys;
    if (trusted!.onlyVersion2?.some((never) => sameBytes(never, signingPublicKey)))
        return 'bad-signature';
    if (kept.record === 'version' && kept.statement.contentSuite === SIGNED_CONTENT_SUITE)
        return 'bad-signature';
    try {
        const forms =
            kept.record === 'metadata'
                ? await metadataStatements(kept.statement, kept.envelope)
                : await versionStatements(kept.statement, kept.envelope);
        const by = (message: Uint8Array) =>
            verifyStatement(message, origin.signature, signingPublicKey);
        const written = await by(forms.ordinary);
        const saved = !written && (await by(forms.saved));
        const resealed = !written && !saved && (await by(forms.resealed));
        if (!written && !saved && !resealed) return 'bad-signature';
        if (pair.retired) return 'retired-key';
        if (saved) return 'saved-from-link';
        if (resealed) return 'resealed';
        return trusted!.seen ? 'seen' : 'verified';
    } catch (error) {
        return failed(error);
    }
}
