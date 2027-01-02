import { encryptKey } from '../primitives/aead';
import { CryptoError, UnopenedError } from '../primitives/errors';
import {
    CHUNK_TAG_BYTES,
    ENVELOPE_NONCE_BYTES,
    METADATA_PAD_STEP,
    contentKeyContext,
    metadataContext,
    openMetadata,
    openEnvelopeBytes,
    originOpeningKey,
    rekeyEnvelope,
    sealMetadata,
    versionEnvelopeBytes,
    wrapNodeKey,
    wrapOriginKey,
} from '../drive/drive';
import { readName } from '../drive/kept';
import type { ListSigner } from '../drive/history';
import { edHalf } from '../drive/half-id';
import { FORMS, type InVersion2, type SignedAgain } from '../drive/own-signatures';
import { longerSignature } from '../drive/row-verdict';
import { recordOfRow, recordStatement } from '../drive/signed-records';
import { isByLink } from '../drive/record-signature';
import { keptWriter } from './kept-writer';
import type { Vouched } from './group-trust';
import { openPastKey } from '../drive/past-versions';
import { openVersionRecord, sealVersionRecord } from '../drive/stored-content';
import type { PastRepair } from '../drive/replaced-history';
import { rekeyRing, type Ring, type ServedHistory } from '../drive/ring';
import { copyOf, decode, encode } from '../primitives/keys';
import { LINK_KDF_VERSION, openLinkSecret, sealLinkKeyWith, sealLinkSecret } from '../drive/links';
import { decodeKemPublicKey } from '../primitives/identity-signatures';
import { SHARED_IN_FAMILY } from '../protocol';
import { rekeyedFor } from './rekeyed-scope';
import type { RecordJudge } from './session-groups';
import type { DriveVersionEnvelope } from '../session';
import { sealShareTo } from '../drive/share-form';
import {
    carryShares,
    linkGrantee,
    type CarryItem,
    type CarryReport,
    type FamilyListRead,
    type FamilySharesMark,
    type SignedShareRecord,
} from './family-shares';
import type { AcceptedRosters } from './group-trust';
import type { Roster } from './groups';
import {
    carryOrigin,
    metadataRekeyedStatement,
    metadataStatementAs,
    metadataStatements,
    signStatement,
    versionRekeyedStatement,
    versionStatementAs,
    versionStatements,
    type HybridSigningKey,
    type MetadataStatement,
    type NodeKind,
    type RecordOrigin,
    type RekeyedRecord,
    type SignatureForm,
    type VersionStatement,
} from '../primitives/signatures';

/*
 * The record half of a Drive rotation (docs/integrity-design.md, "Re-keyed
 * records"): one node's key envelope, metadata, versions, shares and links
 * sealed again under the fresh key a walk made. Moved out of session.ts
 * unchanged so the Rust core has a twin to be held to
 * (crates/hushos-core/src/groups/rotation_records.rs, which AreaLedger::rotate_node
 * runs): the shared fixtures rotate a node in each twin and read it with the
 * other's verdicts (area-ledger fixtures, `rotations`).
 *
 * Nothing here holds a key or talks to the server: the worker hands it the
 * node as the rotation work serves it, the old and fresh keys (area-ledger.ts,
 * rotateKey) and the open identity that signs.
 */

export type RotateNodeInput = {
    id: string;
    kind: NodeKind;
    parentId: string;
    /* The parent's key epoch to wrap the new key under: the target for a rotated parent, its own for the root's outside parent. */
    parentKeyEpoch: number;
    /* The node as it is now: its key's epoch and the parent epoch its envelope was wrapped under. */
    keyEpoch: number;
    wrappedParentKeyEpoch: number;
    keyEnvelope: string;
    metadataVersion: number;
    metadataEnvelope: string;
    /* Who signed the metadata envelope being replaced, and how, as the rotation work serves it. */
    metadataSigner: string | null;
    metadataSignature: string | null;
    /* The origin an earlier rotation kept of the metadata, which this one carries. */
    metadataRekey?: ServedRekey | null;
    /* An earlier key change carried the metadata as it was, as this one does: no key is tried on it. */
    metadataUnopened?: boolean;
    /* The item's change number, which a look at it was at (session.ts, driveLookNodes). */
    changeSeq?: number;
    /*
     * The epoch its new key takes, where that isn't the change's target: the item has the target's
     * already, or a later one, with an envelope that opens for nobody. It is given here as it was
     * before, by its previous envelope, or, where a look found its key in a kept one, as it is.
     */
    againAt?: number | null;
    /* With `againAt`: the name record the batch that gave the dead key replaced, as it was. */
    nameBefore?: {
        metadataVersion: number;
        metadataEnvelope: string;
        metadataSigner: string | null;
        metadataSignature: string | null;
        metadataRekey?: ServedRekey | null;
    } | null;
    /* How a kept name that goes in its name's place is signed: by what the kept record verified as. */
    putBackAs?: SignatureForm;
    /* The server didn't take what was to go back of it (replaced-session.ts): this time nothing does. */
    nothingBack?: boolean;
    /* Each version with who signed the envelope being replaced, and any origin kept. */
    versions: (DriveVersionEnvelope & {
        signer: string | null;
        signature: string | null;
        rekey?: ServedRekey | null;
    })[];
    /*
     * A file's past, in a change that carries past keys (drive/ring.ts; null where it has none):
     * `versions` is then the present one alone. Absent in any other change, and of a folder.
     */
    history?: ServedHistory | null;
    /* With `againAt`: its envelope, epoch and parent's epoch above are those from before the change. */
    fromBefore?: boolean;
    shares: {
        id: string;
        granteeUserId: string;
        granteePublicKey: string;
        granteeKemPublicKey: string | null;
        /* The version those keys are, which a share to or from version 3 keys names. */
        granteeKeyVersion?: number;
        /* In a family folder: the record its granter signed, as served beside it (family-shares.ts). */
        record?: SignedShareRecord | null;
    }[];
    links: {
        id: string;
        hasPassword: boolean;
        secretEnvelope: string | null;
        kdfVersion?: number;
        record?: SignedShareRecord | null;
    }[];
};

/*
 * Which of a family-folder node's shares and links a key change carries
 * (carryShares): a share judged against the grantee keys the walk would seal
 * to, which its record must name; a link by its id.
 */
export async function carryNode(input: {
    chain: AcceptedRosters;
    rosters: ReadonlyMap<number, Roster>;
    workspaceId: string;
    list: FamilyListRead;
    mark: FamilySharesMark | null;
    node: Pick<RotateNodeInput, 'id' | 'shares' | 'links'>;
}): Promise<CarryReport> {
    const items: CarryItem[] = [];
    for (const share of input.node.shares) {
        let granteeKeys: CarryItem['granteeKeys'] = null;
        try {
            if (share.granteeKemPublicKey)
                granteeKeys = {
                    encryptionPublicKey: decode(share.granteePublicKey, 32),
                    kemPublicKey: decodeKemPublicKey(share.granteeKemPublicKey),
                };
        } catch {
            granteeKeys = null;
        }
        items.push({
            id: share.id,
            nodeId: input.node.id,
            grantee: share.granteeUserId,
            granteeKeys,
            record: share.record ?? null,
        });
    }
    for (const link of input.node.links)
        items.push({
            id: link.id,
            nodeId: input.node.id,
            grantee: linkGrantee(link.id),
            granteeKeys: null,
            record: link.record ?? null,
        });
    return carryShares({
        chain: input.chain,
        rosters: input.rosters,
        workspaceId: input.workspaceId,
        list: input.list,
        mark: input.mark,
        items,
    });
}
/*
 * A re-keyed record's origin as the server serves it (RekeyView in
 * @hushos/drive/api, the signer by id): the envelope its writer signed, that
 * writer and their signature, the key that opens it alone wrapped under the
 * node key at the node's epoch, and the re-keyer's signature.
 */
export type ServedRekey = {
    origin: { envelope: string; signerId: string | null; signature: string; keyEnvelope: string };
    signature: string;
};
/* A re-keyed record's part of a rotation: the origin's opening key under the new node key, and the rekeyed statement's signature. */
export type RekeyOut = { originKeyEnvelope: string; signature: string };
/*
 * How one record re-sealed by a rotation is signed (docs/integrity-design.md,
 * "Re-keyed records"): re-keyed, with or without the honest legacy signature
 * beside it; or, where there is no writer's record to keep, the legacy
 * signature alone, re-sealed; `dropOrigin` when it drops an origin that did
 * not bind or names nobody.
 */
export type RotatedRecord = {
    signature: string | null;
    rekey: RekeyOut | null;
    dropOrigin?: true;
    /* No key opens it: the envelope beside this is the one it had, and nothing is signed. */
    carried?: true;
};
/*
 * What of an item fails its authentication (UnopenedError), so that no later try opens it either:
 * its key under its parent's, or its key opens and its name (with all sealed beside it) or a
 * version doesn't. Absent for any other failure (a key not held, a format not read), which says
 * nothing of the item.
 */
export type Unopened = 'key' | 'name' | 'version';
/* A name kept when another replaced it, put back in the same change: what it is signed as goes by what it verified as. */
export type PutBackName = {
    metadataVersion: number;
    metadataEnvelope: string;
    signAs: SignatureForm;
};
/*
 * What a look said of an item whose key opens (drive/look.ts): which name goes in its name's place, if
 * that doesn't open, and what may go along as it is. Without one, a part that doesn't open fails it.
 */
export type CarriedParts = {
    name: PutBackName | 'carried' | 'own';
    versions: ReadonlySet<string>;
    /* Something may have been left out of the look: what is kept for the item stays. */
    hold: boolean;
};
/*
 * Records a member's batch replaced, going back in this change of the item (replaced-session.ts): each
 * is sealed again from the kept one, under the key and at the epoch that one had.
 */
export type PutBackRecord = {
    envelope: string;
    keyEpoch: number;
    signer: string | null;
    signature: string | null;
    rekey: ServedRekey | null;
    key: Uint8Array;
};
export type PutBackRecords = {
    /* At the item's own metadata version, or an earlier one, which goes back as a new name. */
    name: (PutBackRecord & { metadataVersion: number; signAs: SignatureForm }) | null;
    versions: ReadonlyMap<string, PutBackRecord>;
    /* Those of them that are earlier ones of a file with past keys, as they are now: sealed under its new key again. */
    earlier?: readonly RotateNodeInput['versions'][number][];
    /* Of its past keys (drive/replaced-history.ts), in a change that carries them. */
    past?: PastRepair | null;
};
export type RotatedNode =
    | {
          id: string;
          keyEnvelope: string;
          metadataEnvelope: string;
          /* As `carried` on a version's record. */
          metadataCarried?: true;
          /* The kept name that went in its place, by its metadata version. */
          metadataFromKept?: number;
          /* The name a member's batch replaced, that did, by its metadata version. */
          metadataFromReplaced?: number;
          /* What was found of its past keys went into `ring` (PutBackRecords `past`). */
          pastFromReplaced?: true;
          hold?: true;
          /* Its key wrapped as it should have been before: kept as its previous envelope (area-ledger). */
          prevKeyEnvelope?: string;
          /* The re-sealed metadata's legacy signature by this account; null when only rewrapped or not sent. */
          metadataSignature: string | null;
          metadataRekey?: RekeyOut | null;
          metadataDropOrigin?: true;
          /* Each re-sealed version and how this account signed it. */
          versions: RotatedVersion[];
          /* Its past keys, where the work served its past. */
          ring?: Ring;
          shares: { id: string; shareEnvelope: string; prevShareEnvelope?: string }[];
          links: (
              | { id: string; linkEnvelope: string; secretEnvelope: string }
              /* `unopened`: its secret is there and opens with no key held here. A kept one may. */
              | { id: string; unsealable: true; unopened?: true }
          )[];
          /* The key was already at the target and was only wrapped under its rotated parent. */
          rewrap?: true;
          error?: undefined;
      }
    | { id: string; error: string; unopened?: Unopened; versionId?: string };

/*
 * The open identity a rotation signs with, as the session holds it at each
 * signature: its user id, its Ed25519 secret key (libsodium's 64 bytes), its
 * key version, which a list of versions names, and its hybrid keys, which seal
 * shares. Throws when no identity is open.
 */
export type RotationSigner = () => {
    userId: string;
    signingKey: Uint8Array;
    keyVersion: number;
    hybridKeys(): HybridSigningKey;
    /* On version 3 keys, which sign version 2 and nothing else (docs/identity-v3-design.md 4). */
    inVersion2?: InVersion2 | null;
};

/* A statement signed by the rotation's identity, base64url. */
async function sign(signer: RotationSigner, statement: Uint8Array) {
    return encode(await signStatement(statement, signer().signingKey));
}
/* The same of a statement of version 2, which its batch is made of later. */
async function signInVersion2(
    { signingKey, inVersion2 }: ReturnType<RotationSigner>,
    statement: Uint8Array,
    as: SignedAgain,
) {
    return inVersion2!.kept(await signStatement(statement, signingKey), statement, as);
}
const writerOf = ({ userId, keyVersion }: ReturnType<RotationSigner>) => ({
    kind: 'account' as const,
    userId: userId.toLowerCase(),
    keyVersion,
});
/* Whether its writer can be named in what `by` signs. A link is named by its own signature alone, for version 2 to say. */
const isNamed = (by: RotationSigner, signerId: string | null, signature: string) =>
    !!signerId || (!!by().inVersion2 && isByLink(decode(signature)));
/* The statement of `form` (see SignatureForm) over a record, signed by the rotation's identity. */
async function signMetadata(
    signer: RotationSigner,
    ctx: MetadataStatement,
    envelope: Uint8Array,
    form: SignatureForm = 'ordinary',
) {
    const by = signer();
    if (!by.inVersion2) return sign(signer, await metadataStatementAs(form, ctx, envelope));
    const as = { form: FORMS[form], writer: writerOf(by) };
    return signInVersion2(
        by,
        await recordStatement(recordOfRow('metadata', ctx, envelope), as),
        as,
    );
}
async function signVersion(
    signer: RotationSigner,
    ctx: VersionStatement,
    envelope: Uint8Array,
    /* As its row has it: a key change leaves the stored bytes as they are. */
    contentRoot: string | null | undefined,
    form: SignatureForm = 'ordinary',
) {
    const by = signer();
    if (!by.inVersion2) return sign(signer, await versionStatementAs(form, ctx, envelope));
    const as = { form: FORMS[form], writer: writerOf(by) };
    const record = recordOfRow('version', ctx, envelope, contentRoot);
    return signInVersion2(by, await recordStatement(record, as), as);
}

/*
 * Opens a version's envelope under an open node key, or the past key it is
 * served with (past-versions.ts): the content key, the plaintext size (from
 * the row under suite 1, from the envelope under every other) and the trailer's
 * length, with its hash in suite 4. The caller owns the key it gets back.
 */
export async function openVersionUnder(
    nodeKey: Uint8Array,
    workspaceId: string,
    nodeId: string,
    version: DriveVersionEnvelope,
) {
    const suite = version.contentSuite;
    // A key change found that no key opened it: none is tried, whatever the file's is by now.
    if (version.unopened)
        throw new UnopenedError('This item could not be opened. It may be damaged.', version.id);
    const open = (key: Uint8Array) =>
        openVersionRecord(decode(version.contentKeyEnvelope, versionEnvelopeBytes(suite)), key, {
            workspaceId,
            nodeId,
            versionId: version.id,
            objectId: version.objectId,
            suite,
        });
    const opened = await open(nodeKey).catch(async (error: unknown) => {
        if (!version.pastKey || !(error instanceof CryptoError)) throw error;
        const past = await openPastKey({ workspaceId, nodeId }, nodeKey, version.pastKey);
        if (!past) throw error;
        return open(past.key).finally(() => past.key.fill(0));
    });
    const plaintextSize = opened.plaintextSize ?? version.plaintextSize;
    if (plaintextSize === null || !Number.isSafeInteger(plaintextSize) || plaintextSize < 0) {
        opened.contentKey.fill(0);
        throw new CryptoError('This file has no size on record.');
    }
    return {
        contentKey: opened.contentKey as Uint8Array<ArrayBuffer>,
        plaintextSize,
        thumbnailBytes: opened.thumbnailBytes,
        thumbnailHash: opened.thumbnailHash,
        suite,
    };
}

type ResealInput = {
    record: RekeyedRecord['record'];
    statement: MetadataStatement | VersionStatement;
    aad: Uint8Array;
    envelope: Uint8Array;
    signer: string | null;
    signature: string | null;
    rekey: ServedRekey | null | undefined;
    keyEpoch: number;
    targetEpoch: number;
    old: Uint8Array;
    fresh: Uint8Array;
    judge: RecordJudge;
    /* The identity that signs what the rotation writes. */
    by: RotationSigner;
    /* What is known here of somebody who wrote a record: version 2 names them by their key version. */
    writers: (userId: string) => Promise<Vouched | null>;
    /* Suite 1 versions only: the size the row carries, which the legacy path re-seals. */
    plaintextSize?: number | null;
    /* The root a version in suite 4 has in its row (content-root.ts). None for anything else. */
    contentRoot: string | null;
};

async function sealRaw(plaintext: Uint8Array, key: Uint8Array, aad: Uint8Array) {
    const nonce = crypto.getRandomValues(new Uint8Array(ENVELOPE_NONCE_BYTES));
    const body = await encryptKey(plaintext, key, nonce, aad);
    return Uint8Array.of(...nonce, ...body);
}
/*
 * A record's plaintext where it isn't what this app would write itself from reading it: attributes of a
 * later app's, a field it doesn't know, sizes that can't be. Null where it is, which is sealed again as
 * ever. A name from before names were padded, and is all there, is such a one.
 */
async function rawRecord({ record, statement, envelope, old, aad, plaintextSize }: ResealInput) {
    const raw = await openEnvelopeBytes(envelope, old, aad);
    const keep = () => raw.slice();
    try {
        if (record === 'version') {
            const { workspaceId, nodeId, versionId, objectId, contentSuite } =
                statement as VersionStatement;
            try {
                const { contentKey } = await openVersionUnder(old, workspaceId, nodeId, {
                    id: versionId,
                    objectId,
                    contentKeyEnvelope: encode(envelope),
                    contentSuite,
                    plaintextSize: plaintextSize ?? null,
                });
                contentKey.fill(0);
                return null;
            } catch (error) {
                if (error instanceof CryptoError) return keep();
                throw error;
            }
        }
        const at = statement as MetadataStatement;
        const words = (bytes: Uint8Array) => new TextDecoder().decode(bytes).trimEnd();
        try {
            const written = await sealMetadata(await openMetadata(envelope, old, at), old, at);
            if (words(await openEnvelopeBytes(written, old, aad)) === words(raw)) return null;
        } catch (error) {
            if (!(error instanceof CryptoError)) throw error;
        }
        return paddedName(raw);
    } finally {
        raw.fill(0);
    }
}
/* To the step the server asks of every name. */
function paddedName(raw: Uint8Array) {
    const padded = new Uint8Array(Math.ceil(raw.length / METADATA_PAD_STEP) * METADATA_PAD_STEP);
    padded.fill(0x20);
    padded.set(raw);
    return padded;
}
async function padName(given: Pick<ResealInput, 'envelope' | 'aad' | 'old' | 'fresh'>) {
    const [envelope, aad] = [copyOf(given.envelope), copyOf(given.aad)];
    const [old, fresh] = [copyOf(given.old), copyOf(given.fresh)];
    const secret = [old, fresh];
    try {
        secret.push(await openEnvelopeBytes(envelope, old, aad));
        const padded = paddedName(secret.at(-1)!);
        secret.push(padded);
        return await sealRaw(padded, fresh, aad);
    } finally {
        for (const each of secret) each.fill(0);
    }
}
const isPaddedName = (envelope: Uint8Array) =>
    (envelope.length - ENVELOPE_NONCE_BYTES - CHUNK_TAG_BYTES) % METADATA_PAD_STEP === 0;

/*
 * One record re-sealed the way rotations wrote it before re-keyed records,
 * where rekeyedFor does not reach (personal workspaces, until the shipped
 * apps read origins): the plaintext opened and sealed again under `fresh`,
 * and signed by this account in the form `judge` gives on the record as
 * served (ordinary for a verified record, re-sealed otherwise; an
 * unchecked one is not re-signed at all). No origin is kept or carried,
 * whatever the server serves. What this app can't read whole goes over as
 * it is (rawRecord).
 */
export async function legacyRecord(
    input: ResealInput,
): Promise<{ envelope: Uint8Array } & RotatedRecord> {
    const { record, statement, envelope, old, fresh, by } = input;
    const form =
        (await input.judge({
            statements: async () =>
                record === 'metadata'
                    ? metadataStatements(statement as MetadataStatement, envelope)
                    : versionStatements(statement as VersionStatement, envelope),
            signed: () => recordOfRow(record, statement, envelope, input.contentRoot),
            signer: input.signer,
            signature: input.signature,
        })) ?? 'resealed';
    const raw = await rawRecord(input);
    if (raw) {
        // More than this app reads of it, so it is sealed again as it is. It claims what the record
        // was verified as only where that is this account's own word.
        const own = input.signer?.toLowerCase() === by().userId.toLowerCase();
        const next = await sealRaw(raw, fresh, input.aad);
        raw.fill(0);
        const signAs = own ? form : 'resealed';
        const signature =
            record === 'metadata'
                ? await signMetadata(by, statement as MetadataStatement, next, signAs)
                : await signVersion(
                      by,
                      statement as VersionStatement,
                      next,
                      input.contentRoot,
                      signAs,
                  );
        return { envelope: next, signature, rekey: null };
    }
    if (record === 'metadata') {
        const m = statement as MetadataStatement;
        const ctx = {
            workspaceId: m.workspaceId,
            nodeId: m.nodeId,
            metadataVersion: m.metadataVersion,
        };
        const next = await sealMetadata(await openMetadata(envelope, old, ctx), fresh, ctx);
        return { envelope: next, signature: await signMetadata(by, m, next, form), rekey: null };
    }
    const v = statement as VersionStatement;
    const opened = await openVersionUnder(old, v.workspaceId, v.nodeId, {
        id: v.versionId,
        objectId: v.objectId,
        contentKeyEnvelope: encode(envelope),
        contentSuite: v.contentSuite,
        plaintextSize: input.plaintextSize ?? null,
    });
    try {
        // The same record, sealed under the fresh key in the object's own suite.
        const next = await sealVersionRecord(opened, fresh, v);
        return {
            envelope: next,
            signature: await signVersion(
                by,
                { ...v, contentSuite: opened.suite },
                next,
                input.contentRoot,
                form,
            ),
            rekey: null,
        };
    } finally {
        opened.contentKey.fill(0);
    }
}

/*
 * One record re-sealed by a rotation and how it is signed
 * (docs/integrity-design.md, "Re-keyed records"). The new envelope is the
 * old one's plaintext sealed again raw under `fresh`, nothing parsed. A
 * record that already carries an origin carries it on, after the same
 * bound check a reader makes (carryOrigin), or drops it, re-sealed, when it
 * does not bind or names nobody; a signed record with a named writer
 * becomes its own origin; anything else is re-sealed (decision D6). `judge`
 * says what legacy signature goes beside a re-key, judged on the writer's
 * record: none in a family folder.
 *
 * A name from before names were padded is padded, as the server takes no other, and is then not what
 * anybody signed: re-sealed, whoever's it is. None of those has a writer's signature to lose, as the server took
 * padded names alone before it took the first signature.
 */
export async function rekeyRecord(
    input: ResealInput,
): Promise<{ envelope: Uint8Array } & RotatedRecord> {
    const { record, statement, envelope, old, fresh, targetEpoch, by } = input;
    const asItIs = record === 'version' || isPaddedName(envelope);
    const next = asItIs
        ? await rekeyEnvelope(envelope, old, fresh, input.aad)
        : await padName(input);
    const statementsOver = (bytes: Uint8Array) => async () =>
        record === 'metadata'
            ? metadataStatements(statement as MetadataStatement, bytes)
            : versionStatements(statement as VersionStatement, bytes);
    const legacyOver = async (form: SignatureForm) =>
        record === 'metadata'
            ? signMetadata(by, statement as MetadataStatement, next, form)
            : signVersion(by, statement as VersionStatement, next, input.contentRoot, form);
    const resealed = async (
        dropOrigin: boolean,
    ): Promise<{ envelope: Uint8Array } & RotatedRecord> => ({
        envelope: next,
        signature: await legacyOver('resealed'),
        rekey: null,
        ...(dropOrigin ? { dropOrigin: true as const } : {}),
    });
    const position =
        record === 'metadata'
            ? {
                  kind: 'metadata' as const,
                  metadataVersion: (statement as MetadataStatement).metadataVersion,
              }
            : {
                  kind: 'version' as const,
                  versionId: (statement as VersionStatement).versionId,
              };
    let origin: Omit<RecordOrigin, 'signerId'> & { signerId: string | null };
    if (!asItIs) return resealed(!!input.rekey);
    if (input.rekey) {
        const served = input.rekey.origin;
        // The rekeyed statement names the writer: an origin whose writer is gone, or that names a
        // writer with no signature (no state an honest server serves), is dropped.
        if (!served.signature || !isNamed(by, served.signerId, served.signature))
            return resealed(true);
        const carried: RekeyedRecord = {
            record,
            statement,
            keyEpoch: input.keyEpoch,
            envelope,
            origin: {
                envelope: decode(served.envelope),
                signerId: served.signerId,
                signature: decode(served.signature),
                keyEnvelope: decode(served.keyEnvelope),
            },
            rekeySignature: decode(input.rekey.signature),
        } as RekeyedRecord;
        const wrapped = await carryOrigin(carried, old, fresh, targetEpoch);
        // Not bound: an honest rotation never signs its name under someone else's mismatch.
        if (!wrapped) return resealed(true);
        origin = {
            envelope: carried.origin.envelope,
            signerId: served.signerId,
            signature: carried.origin.signature!,
            keyEnvelope: wrapped,
        };
    } else if (input.signature && isNamed(by, input.signer, input.signature)) {
        const opening = originOpeningKey(envelope, old);
        try {
            origin = {
                envelope,
                signerId: input.signer ?? null,
                signature: decode(input.signature),
                keyEnvelope: await wrapOriginKey(opening, fresh, {
                    workspaceId: statement.workspaceId,
                    nodeId: statement.nodeId,
                    keyEpoch: targetEpoch,
                    record: position,
                    originEnvelope: envelope,
                }),
            };
        } finally {
            opening.fill(0);
        }
    } else return resealed(false);
    const me = by();
    if (me.inVersion2) {
        const kept = await keptWriter(
            recordOfRow(record, statement, origin.envelope, input.contentRoot),
            { signerId: origin.signerId, signature: origin.signature },
            input.writers,
        );
        // Nobody who can be named in words that are signed: it says that it was locked again, and no more.
        if (!kept) return resealed(!!input.rekey);
        const { writer, version: originVersion, held } = kept;
        const as = {
            form: 'rekeyed' as const,
            writer: writerOf(me),
            origin: {
                writer,
                envelope: origin.envelope,
                signature: edHalf(origin.signature),
                keyEpoch: targetEpoch,
                keyEnvelope: origin.keyEnvelope,
                held,
            },
        };
        const again = await recordStatement(
            recordOfRow(record, statement, next, input.contentRoot),
            as,
        );
        return {
            envelope: next,
            signature: null,
            rekey: {
                originKeyEnvelope: encode(origin.keyEnvelope),
                signature: await signInVersion2(me, again, {
                    form: 'rekeyed',
                    originVersion,
                    held,
                }),
            },
        };
    }
    const named = { ...origin, signerId: origin.signerId! };
    const bytes =
        record === 'metadata'
            ? await metadataRekeyedStatement(
                  { ...(statement as MetadataStatement), keyEpoch: targetEpoch },
                  next,
                  named,
              )
            : await versionRekeyedStatement(
                  { ...(statement as VersionStatement), keyEpoch: targetEpoch },
                  next,
                  named,
              );
    // Judged on the writer's record, the origin, never on what a previous re-keyer signed.
    const legacy = await input.judge({
        statements: statementsOver(origin.envelope),
        signed: () => recordOfRow(record, statement, origin.envelope, input.contentRoot),
        signer: origin.signerId,
        signature: encode(origin.signature),
    });
    return {
        envelope: next,
        signature: legacy ? await legacyOver(legacy) : null,
        rekey: { originKeyEnvelope: encode(origin.keyEnvelope), signature: await sign(by, bytes) },
    };
}

/* `fromReplaced`: from the record a member's batch replaced, in place of the one it has. */
export type RotatedVersion = {
    id: string;
    contentKeyEnvelope: string;
    fromReplaced?: true;
} & RotatedRecord;
/* What rekeyNode gives: a rotated node, without the rewrap and error branches. */
export type RekeyedNode = {
    id: string;
    keyEnvelope: string;
    metadataEnvelope: string;
    /* As on RotatedNode. */
    prevKeyEnvelope?: string;
    metadataCarried?: true;
    metadataFromKept?: number;
    metadataFromReplaced?: number;
    hold?: true;
    metadataSignature: string | null;
    metadataRekey?: RekeyOut | null;
    metadataDropOrigin?: true;
    versions: RotatedVersion[];
    ring?: Ring;
    shares: { id: string; shareEnvelope: string; prevShareEnvelope?: string }[];
    links: Extract<RotatedNode, { links: unknown }>['links'];
};

/*
 * One node re-keyed from `old` to `fresh` at `targetEpoch`, wrapped under
 * `parentKey` at the node's parentKeyEpoch: metadata, every version's
 * content key, every share and every link sealed again under the fresh key,
 * each record kept re-keyed where it can be (resealRecord). Nothing is
 * cached and neither key is zeroed: the caller owns both. `ownerKind` is
 * whose workspace the node is in (rekeyedFor, the one switch); `signer` the
 * open identity.
 */
export async function rekeyNode(input: {
    workspaceId: string;
    targetEpoch: number;
    granterUserId: string | null;
    node: RotateNodeInput;
    judge: RecordJudge;
    old: Uint8Array;
    /*
     * Other keys the node has had at its epoch (drive/kept.ts): a device that had one sealed some of
     * this under it. Each envelope is opened with the first that opens it, `old` before them.
     */
    others?: readonly Uint8Array[];
    /* And at epochs before, for a file's past keys alone. */
    earlier?: readonly { key: Uint8Array; epoch: number }[];
    /* What may go along as it is, and what goes in a name's place: from a look at the item as it is. */
    parts?: CarriedParts | null;
    /* What goes back of what a member's batch replaced: tried before anything the item has now. */
    replaced?: PutBackRecords | null;
    fresh: Uint8Array;
    parentKey: Uint8Array;
    ownerKind: 'group' | 'personal';
    signer: RotationSigner;
    /* As in ResealInput. */
    writers: (userId: string) => Promise<Vouched | null>;
    /* Whose signature may close a past key here (ring.ts). */
    closer: (userId: string) => ListSigner | Promise<ListSigner>;
    /* `old` is a key it had before the one it has now, going back in this change. */
    goesBack?: boolean;
    /*
     * In a family folder, the shares and links a key change carries
     * (family-shares.ts, carryShares): each one's record verified and its
     * digest on the folder's list. Any other share or link there is one only
     * the server vouches for, and re-sealing it would hand the fresh key to
     * whoever it names: the node is refused (SHARED_IN_FAMILY), as the core
     * refuses it. Callers leave out what carryShares ended.
     */
    carried?: ReadonlySet<string>;
}): Promise<RekeyedNode> {
    const { workspaceId, targetEpoch, granterUserId, node, judge, old, fresh, parentKey } = input;
    const nodeId = node.id;
    const by = input.signer;
    by();
    if (
        input.ownerKind === 'group' &&
        [...node.shares, ...node.links].some((grant) => !input.carried?.has(grant.id))
    )
        throw new CryptoError(SHARED_IN_FAMILY);
    const keyEnvelope = await wrapNodeKey(fresh, parentKey, {
        workspaceId,
        nodeId,
        parentId: node.parentId,
        parentKeyEpoch: node.parentKeyEpoch,
        keyEpoch: targetEpoch,
    });
    const keys = [old, ...(input.others ?? [])];
    const parts = input.parts ?? null;
    /* Which key opens a version's record, if any. */
    const keyOf = async (envelope: Uint8Array, aad: Uint8Array) => {
        for (const key of keys)
            try {
                (await openEnvelopeBytes(envelope, key, aad)).fill(0);
                return key;
            } catch (error) {
                if (!(error instanceof CryptoError)) throw error;
            }
        return null;
    };
    /* And a name, if it is one: junk sealed under the item's key is none (drive/kept.ts, readName). */
    const keyOfName = async (envelope: string, metadataVersion: number) => {
        for (const key of keys)
            if (await readName({ workspaceId, nodeId, metadataVersion }, envelope, key)) return key;
        return null;
    };
    /*
     * Beside the dead key a batch gave the item, what its writers sealed under the one before it: the
     * record is made of that again (`againAt`), as if that batch had never been.
     */
    const before = (rekey: ServedRekey | null | undefined) =>
        node.againAt &&
        rekey?.origin.signature &&
        isNamed(by, rekey.origin.signerId, rekey.origin.signature)
            ? rekey.origin
            : null;
    // The one switch (rekeyedFor): outside it, exactly what rotations wrote before.
    const inScope = rekeyedFor({ ownerKind: input.ownerKind });
    /*
     * And in every scope what version 2 has signed, or signs now: who wrote it rests on what they signed, which is
     * carried along, and the change is signed by itself with nothing beside it that could be tried instead.
     */
    const resealRecord = (record: Omit<ResealInput, 'writers'>) => {
        const { writers } = input;
        if (inScope) return rekeyRecord({ ...record, writers });
        const signatures = [
            record.signature,
            record.rekey?.signature,
            record.rekey?.origin.signature,
        ];
        return by().inVersion2 || signatures.some((each) => each && longerSignature(each))
            ? rekeyRecord({ ...record, judge: async () => null, writers })
            : legacyRecord({ ...record, writers });
    };
    const metadataAad = metadataContext({
        workspaceId,
        nodeId,
        metadataVersion: node.metadataVersion,
    });
    /* As the rename that puts an earlier name back would: the same words, at the version after this one. */
    async function asNewName(
        kept: string,
        metadataVersion: number,
        under: Uint8Array,
        signAs: SignatureForm,
    ) {
        const from = { workspaceId, nodeId, metadataVersion };
        const next = {
            workspaceId,
            nodeId,
            kind: node.kind,
            metadataVersion: node.metadataVersion + 1,
        };
        const words = await openEnvelopeBytes(decode(kept), under, metadataContext(from));
        const envelope = await sealRaw(words, fresh, metadataContext(next)).finally(() =>
            words.fill(0),
        );
        const signature = await signMetadata(by, next, envelope, signAs);
        return { envelope, signature, rekey: null };
    }
    async function rekeyName(): Promise<
        { envelope: Uint8Array; fromKept?: number; fromReplaced?: number } & RotatedRecord
    > {
        const statement = {
            workspaceId,
            nodeId,
            kind: node.kind,
            metadataVersion: node.metadataVersion,
        };
        const reseal = {
            record: 'metadata' as const,
            contentRoot: null,
            aad: metadataAad,
            fresh,
            judge,
            by,
        };
        const at = { keyEpoch: node.keyEpoch, targetEpoch };
        const { metadataEnvelope: served, metadataRekey: rekey } = node;
        const kept = input.replaced?.name;
        if (kept?.metadataVersion === node.metadataVersion)
            return {
                ...(await resealRecord({
                    ...reseal,
                    statement,
                    targetEpoch,
                    keyEpoch: kept.keyEpoch,
                    envelope: decode(kept.envelope),
                    signer: kept.signer,
                    signature: kept.signature,
                    rekey: kept.rekey,
                    old: kept.key,
                })),
                fromReplaced: kept.metadataVersion,
            };
        if (kept)
            return {
                ...(await asNewName(kept.envelope, kept.metadataVersion, kept.key, kept.signAs)),
                fromReplaced: kept.metadataVersion,
            };
        if (!node.metadataUnopened) {
            const opens = await keyOfName(served, node.metadataVersion);
            if (opens)
                return resealRecord({
                    ...reseal,
                    ...at,
                    statement,
                    envelope: decode(served),
                    signer: node.metadataSigner,
                    signature: node.metadataSignature,
                    rekey,
                    old: opens,
                });
            const origin = before(rekey);
            const under = origin && (await keyOfName(origin.envelope, node.metadataVersion));
            if (origin && under)
                return resealRecord({
                    ...reseal,
                    ...at,
                    statement,
                    envelope: decode(origin.envelope),
                    signer: origin.signerId,
                    signature: origin.signature,
                    rekey: null,
                    old: under,
                });
            // Or the record that batch replaced, where the origin is older than the key before it.
            const saved =
                node.againAt && node.nameBefore?.metadataVersion === node.metadataVersion
                    ? node.nameBefore
                    : null;
            const savedUnder =
                saved && (await keyOfName(saved.metadataEnvelope, node.metadataVersion));
            if (saved && savedUnder)
                return resealRecord({
                    ...reseal,
                    ...at,
                    statement,
                    envelope: decode(saved.metadataEnvelope),
                    signer: saved.metadataSigner,
                    signature: saved.metadataSignature,
                    rekey: saved.metadataRekey ?? null,
                    old: savedUnder,
                });
        }
        const back = typeof parts?.name === 'object' ? parts.name : null;
        const under = back && (await keyOfName(back.metadataEnvelope, back.metadataVersion));
        if (back && under)
            return {
                ...(await asNewName(
                    back.metadataEnvelope,
                    back.metadataVersion,
                    under,
                    back.signAs,
                )),
                fromKept: back.metadataVersion,
            };
        // Marked by an earlier change, or a look found that nothing opens it.
        if (node.metadataUnopened || parts?.name === 'carried')
            return { envelope: decode(served), signature: null, rekey: null, carried: true };
        throw new UnopenedError('This item could not be opened. It may be damaged.');
    }
    const metadata = await rekeyName();
    const versions: RotatedVersion[] = [];
    const earlier = node.history === undefined ? [] : (input.replaced?.earlier ?? []);
    for (const version of [...node.versions, ...earlier]) {
        const suite = version.contentSuite;
        const { id, contentKeyEnvelope } = version;
        const nothing = { signature: null, rekey: null, carried: true as const };
        const carried = { id, contentKeyEnvelope, ...nothing };
        const kept = input.replaced?.versions.get(id);
        if (version.unopened && !kept) {
            versions.push(carried);
            continue;
        }
        // The same record in the object's own suite: its length is the suite's.
        const length = versionEnvelopeBytes(suite);
        const aad = contentKeyContext({
            workspaceId,
            nodeId,
            versionId: version.id,
            objectId: version.objectId,
            suite,
        });
        const origin = before(version.rekey);
        let from: { envelope: Uint8Array; key: Uint8Array; writer: typeof origin } | null = kept
            ? { envelope: decode(kept.envelope), key: kept.key, writer: null }
            : null;
        for (const writer of kept ? [] : [null, ...(origin ? [origin] : [])]) {
            const envelope = decode(writer?.envelope ?? version.contentKeyEnvelope);
            const key = envelope.length === length ? await keyOf(envelope, aad) : null;
            if (key) from ??= { envelope, key, writer };
        }
        if (!from) {
            if (!parts?.versions.has(version.id))
                throw new UnopenedError(
                    'This item could not be opened. It may be damaged.',
                    version.id,
                );
            versions.push(carried);
            continue;
        }
        const resealedVersion = await resealRecord({
            record: 'version',
            statement: {
                workspaceId,
                nodeId,
                versionId: version.id,
                objectId: version.objectId,
                contentSuite: suite,
            },
            aad,
            envelope: from.envelope,
            signer: from.writer ? from.writer.signerId : (kept ?? version).signer,
            signature: from.writer ? from.writer.signature : (kept ?? version).signature,
            rekey: from.writer ? null : (kept ?? version).rekey,
            plaintextSize: version.plaintextSize,
            contentRoot: version.contentRoot ?? null,
            keyEpoch: (kept ?? node).keyEpoch,
            targetEpoch,
            old: from.key,
            fresh,
            judge,
            by,
        }).catch((error: unknown) => {
            throw error instanceof UnopenedError
                ? new UnopenedError(error.message, version.id)
                : error;
        });
        versions.push({
            id: version.id,
            contentKeyEnvelope: encode(resealedVersion.envelope),
            signature: resealedVersion.signature,
            rekey: resealedVersion.rekey,
            ...(resealedVersion.dropOrigin ? { dropOrigin: true as const } : {}),
            ...(kept ? { fromReplaced: true as const } : {}),
        });
    }
    // A key from before the running change goes with what the file had then: whatever a batch made since was undone.
    const had = node.fromBefore || input.goesBack ? node.history?.before : undefined;
    const hadEpoch = had?.keyEpoch ?? node.keyEpoch;
    // But for what a manager's device puts right, which it found in the entries as they are. Not with a key from a
    // look: a comparison that left the key to it wasn't through, and is asked for again.
    const back = node.fromBefore ? null : (input.replaced?.past ?? null);
    const undone = back ? undefined : had;
    const ring =
        node.history === undefined
            ? null
            : await rekeyRing({
                  workspaceId,
                  nodeId,
                  kind: node.kind,
                  history: node.history && { ...node.history, ...undone },
                  keys: [
                      { key: old, epoch: hadEpoch },
                      ...(input.others ?? []).map((key) => ({ key, epoch: node.keyEpoch })),
                      ...(input.earlier ?? []),
                  ],
                  keyEpoch: hadEpoch,
                  fresh,
                  targetEpoch,
                  back,
                  leave: earlier,
                  signer: by(),
                  closer: input.closer,
                  goesBack: input.goesBack,
              });
    if (ring && undone) ring.fromBefore = true;
    const shares: { id: string; shareEnvelope: string; prevShareEnvelope?: string }[] = [];
    for (const share of node.shares) {
        if (!granterUserId || by().userId !== granterUserId)
            throw new CryptoError('Open your identity first.');
        const grantee = {
            encryptionPublicKey: decode(share.granteePublicKey, 32),
            kemPublicKey: share.granteeKemPublicKey
                ? decodeKemPublicKey(share.granteeKemPublicKey)
                : null,
            // A seal that names it refuses 0.
            keyVersion: share.granteeKeyVersion ?? 0,
        };
        const sealAt = async (key: Uint8Array, keyEpoch: number) => {
            const granter = { ...by().hybridKeys(), keyVersion: by().keyVersion };
            return encode(
                await sealShareTo(key, grantee, granter, {
                    workspaceId,
                    nodeId,
                    keyEpoch,
                    granteeUserId: share.granteeUserId,
                    granterUserId,
                }),
            );
        };
        shares.push({
            id: share.id,
            shareEnvelope: await sealAt(fresh, targetEpoch),
            // In a family folder the walker becomes every share's granter, so the grantee can no
            // longer open the previous envelope another member sealed under the granter the share
            // now names. The node's current key sealed again by the walker, at its current epoch,
            // keeps what is still under it (children not walked yet) open to them until the key
            // change finishes. The server keeps it only where the walker is not the granter.
            ...(input.ownerKind === 'group'
                ? { prevShareEnvelope: await sealAt(old, node.keyEpoch) }
                : {}),
        });
    }
    const links: Extract<RotatedNode, { links: unknown }>['links'] = [];
    for (const link of node.links) {
        // No sealed secret, or one made under an older derivation (its secret no longer opens, and
        // every reader refuses such a link): the link is ended, as the phones do. A server from
        // before it sent the version: the secret below decides.
        if (
            !link.secretEnvelope ||
            (link.kdfVersion !== undefined && link.kdfVersion !== LINK_KDF_VERSION)
        ) {
            links.push({ id: link.id, unsealable: true });
            continue;
        }
        const oldCtx = { workspaceId, nodeId, keyEpoch: node.keyEpoch, linkId: link.id };
        const newCtx = { workspaceId, nodeId, keyEpoch: targetEpoch, linkId: link.id };
        // A secret that no longer opens (an older derivation, a damaged row) is a link to end, not a
        // rotation to fail on every retry: as the phones do. The walk looks for more of the item's
        // keys first (`unopened`).
        let opened: Awaited<ReturnType<typeof openLinkSecret>> | undefined;
        for (const key of [old, ...(input.others ?? [])])
            opened ??= await openLinkSecret(decode(link.secretEnvelope), key, oldCtx).catch(
                () => undefined,
            );
        if (!opened) {
            links.push({ id: link.id, unsealable: true, unopened: true });
            continue;
        }
        const { secret, token, fromPassword } = opened;
        try {
            // A password link sealed before the password key was kept cannot be re-sealed without the password.
            if (link.hasPassword && !fromPassword) {
                links.push({ id: link.id, unsealable: true });
                continue;
            }
            const stretched = fromPassword ?? new Uint8Array(32);
            links.push({
                id: link.id,
                linkEnvelope: encode(await sealLinkKeyWith(fresh, secret, stretched, newCtx)),
                secretEnvelope: encode(
                    await sealLinkSecret(secret, token, stretched, fresh, newCtx),
                ),
            });
        } finally {
            secret.fill(0);
            fromPassword?.fill(0);
        }
    }
    return {
        id: nodeId,
        keyEnvelope: encode(keyEnvelope),
        metadataEnvelope: encode(metadata.envelope),
        ...(metadata.carried ? { metadataCarried: true as const } : {}),
        ...(metadata.fromKept ? { metadataFromKept: metadata.fromKept } : {}),
        ...(metadata.fromReplaced ? { metadataFromReplaced: metadata.fromReplaced } : {}),
        ...(parts?.hold ? { hold: true as const } : {}),
        metadataSignature: metadata.signature,
        metadataRekey: metadata.rekey,
        ...(ring ? { ring } : {}),
        ...(ring && back ? { pastFromReplaced: true as const } : {}),
        ...(metadata.dropOrigin ? { metadataDropOrigin: true as const } : {}),
        versions,
        shares,
        links,
    };
}
