import { isDeepStrictEqual } from 'node:util';
import sodium from 'libsodium-wrappers';
import { encodeStatement, parseStatement } from '../src/primitives/canonical';
import { deviceSessionStatement } from '../src/account/device-identity';
import { CryptoError, UnknownSuiteError, UnopenedError } from '../src/primitives/errors';
import {
    digestBase64url,
    digestHex,
    fingerprint,
    fingerprintOfKeys,
    sameKeyDigest,
} from '../src/primitives/fingerprint';
import {
    checkPairMark,
    pairCodeOf,
    type GroupAnchor,
    type GroupChainCache,
    type PairMark,
    type ServedIdentity,
} from '../src/groups/group-trust';
import { GROUP, verdictOf, type RecordProbe, type RootProbe } from '../src/groups/group-testkit';
import {
    areaGrantStatement,
    groupFingerprint,
    groupKeyPair,
    groupKeySealStatement,
    groupSuccessionStatement,
    groupTakeoverStatement,
    openAreaGrant,
    openGroupKey,
    parseGroupSuccession,
    parseGroupTakeover,
    parseRoster,
    rosterDigest,
    rosterStatement,
    sameGroupKey,
    type AreaGrantContext,
    type GroupKeySealContext,
    type GroupPublicKey,
    type Roster,
    type RosterFormat,
} from '../src/groups/groups';
import {
    publicIdentity,
    verifyIdentityKeys,
    verifyOwnIdentity,
    verifySuccessionChain,
    verifySuccessionConsent,
    verifySuccessionLink,
    type IdentityEnvelope,
    type PinnedKeys,
    type ServedKeys,
    type SuccessionLink,
} from '../src/account/identity';
import { addFilesKeys, openDrop, readDetails } from '../src/drive/add-files';
import { readAddLinks, writeAddLinks } from '../src/drive/add-links-document';
import { decryptKey, encryptKey } from '../src/primitives/aead';
import { sealAnonymousV3 } from '../src/primitives/sealing-v3';
import { decode, encode } from '../src/primitives/keys';
import { openRecovery } from '../src/account/recovery';
import {
    openPhoto,
    PHOTO_BODY_BYTES,
    photoTaggedBefore,
    photoTagKey,
    refillPhoto,
    sealPhoto,
    UNKNOWN_PHOTO,
} from '../src/drive/photo';
import {
    packPhotoIndex,
    PHOTO_INDEX_STEP,
    photoAt,
    unpackPhotoIndex,
    type PhotoTable,
} from '../src/drive/photo-index';
import { checkGroupPin, keyCommitment, pinVerified, type GroupPin } from '../src/trust/pins';
import { readableLinks } from '../src/account/identity-links';
import { contentLength, decryptChunk, encryptChunk } from '../src/drive/drive';
import { checkedHashes, chunkHash, contentRoot } from '../src/drive/content-root';
import {
    decryptSignedChunk,
    decryptSignedThumbnail,
    encryptSignedChunk,
    encryptSignedThumbnail,
    openSignedVersion,
    signedContentLength,
    signedVersionContext,
} from '../src/drive/content-v4';
import { storedPieces } from '../src/drive/stored-pieces';
import {
    linkTrust,
    linkWordStatement,
    openFamilyLinkRecord,
    verifyLinkTicket,
    vouchedByMaker,
    type LinkRecordPlace,
    type LinkWord,
    type VouchedLink,
} from '../src/drive/link-writer';
import { vouching } from '../src/drive/link-writer-testkit';
import { entryAfterUpgrade, entryBeforeUpgrade, upgradedFrom } from '../src/groups/entry-upgrade';
import {
    checkedHistoryListV2,
    listedVersion,
    listSignature,
    type HistoryList,
} from '../src/drive/history';
import {
    mixedIntegrity,
    recordOfRow,
    type SignedRecord,
    type StoredBytes,
    type TrustedWriter,
} from '../src/drive/signed-records';
import {
    edHalf,
    isLonger,
    proofsIn,
    versionTwoIntegrity,
    type ServedHalves,
} from '../src/drive/row-verdict';
import { halfIdOf } from '../src/drive/half-id';
import type { MemberLink } from '../src/account/identity-v3';
import { keysOfPin, pairsIn, type SignerPin } from '../src/trust/writer-keys';
import type { BatchProof } from '../src/primitives/signature-batch';
import { judgeKept, keptRef, type KeptInput } from '../src/drive/kept';
import { judgeLook, type LookInput } from '../src/drive/look';
import {
    checkedBy,
    judgedCase,
    ringCase,
    versionCase,
    type JudgedCase,
    type RingCase,
    type VersionCase,
} from '../src/drive/past-testkit';
import { judgeReplaced, settleReplaced, type ReplacedInput } from '../src/drive/replaced';
import { openShareKey, type ShareContext } from '../src/drive/shares';
import {
    keysStatement,
    metadataRekeyedStatement,
    metadataStatementAs,
    shareStatement,
    successionConsentStatement,
    successionStatement,
    versionRekeyedStatement,
    versionStatementAs,
    type MetadataStatement,
    type RecordOrigin,
    type RekeyedRecord,
    type VersionStatement,
    verifyStatement,
} from '../src/primitives/signatures';
import {
    contentKeyContext,
    metadataContext,
    openEnvelopeBytes,
    openOriginKey,
    openWithOriginKey,
} from '../src/drive/drive';
import { opensAsMade, readSteps, runSteps } from '../src/groups/area-ledger-testkit';
import {
    ROOT as DEVICE_ROOT,
    family as deviceFamily,
    run as runDeviceCase,
} from '../src/account/device-record-testkit';
import {
    createGroupSession,
    sealDeviceRecord,
    type GroupHost,
    type GroupMessage,
    type GroupResults,
} from '../src/groups/session-groups';
import { createAreaLedger } from '../src/groups/area-ledger';
import type { RosterPolicy } from '../src/groups/policies';
import { linksNeedingConsent } from '../src/account/consent-due';
import { joinCheck } from '../src/groups/join-check';
import {
    CONSENT_ROOT,
    CONSENT_USER,
    family as joinFamily,
    linkBetween,
    runPreview,
    runPreviewFlow,
    runSession,
} from '../src/groups/join-testkit';
import { drawPositions } from '../src/groups/join-session';
import { carriedRekeyed, judgeRekeyed, readRekeyed } from '../src/groups/rekeyed-testkit';
import { readOutboxEntry } from '../src/groups/outbox';
import { readSettingsDocument } from '../src/trust/contacts';
import {
    contactPinOf,
    familyCheckOf,
    settingsMarks,
    settingsPinOf,
} from '../src/trust/settings-marks';
import { runArea } from '../src/trust/settings-areas-testkit';
import {
    JUNK,
    committedSession,
    familyJson,
    family as rosterFamily,
    joinCodeWith,
    pairRunOver,
    run as runRosterCall,
    sessionRun,
    sessionStep as rosterSessionStep,
    verdict as rosterVerdict,
} from '../src/groups/roster-calls-testkit';
import {
    previousEnvelope,
    previousRootRun,
    removalRun,
    removalVerdict,
} from '../src/groups/removal-calls-testkit';
import {
    chain,
    core,
    coreJoin,
    coreLedger,
    coreRosterCalls,
    filesV4Cases,
    groups,
    historyCases,
    linkWriter,
    people,
    photoCases,
    shareGrantee,
    signed,
    versionTwoHalves,
    web,
    type Json,
} from './fixtures';

/*
 * Every target as one function from the input bytes to a verdict, the same
 * verdict crates/hushos-core/fuzz/src/targets.rs gives for the same bytes:
 * {ok: true, out} when this twin accepts (with what it produced), {ok: false}
 * when it refuses with a CryptoError, {skip: true} when the input is not the
 * target's shape (read exactly as shape.rs reads it, so both twins skip the
 * same inputs). Anything else thrown, and every broken invariant, escapes as
 * a finding:
 * - nothing but a CryptoError, whatever the bytes;
 * - what a parser accepts re-encodes to exactly its bytes;
 * - a verify (or an open) that returns true implies its statement parses or builds.
 */

export const TARGETS = [
    'canonical',
    'roster',
    'group_succession',
    'group_takeover',
    'roster_build',
    'statements',
    'identity',
    'succession',
    'share_open',
    'key_seal_open',
    'area_grant_open',
    'key_seal_context',
    'pins',
    'accept',
    'record_integrity',
    'origin_open',
    'area_ledger',
    'kept',
    'recovery_phrase',
    'photo',
    'photo_index',
    'add_links_document',
    'drop_details',
    'sent_box',
    'chunk',
    'look',
    'replaced',
    'ring',
    'past',
    'link_writer',
    'signed_v2',
    'stored_v4',
    'stored_pieces',
] as const;
export type Target = (typeof TARGETS)[number];

export type Verdict = { ok: true; out: unknown } | { ok: false } | { skip: true };

/* A broken invariant: never a refusal, always a finding. */
export class InvariantError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'InvariantError';
    }
}

function invariant(holds: boolean, message: string): asserts holds {
    if (!holds) throw new InvariantError(message);
}

const ok = (out: unknown): Verdict => ({ ok: true, out });
const refused: Verdict = { ok: false };
const skip: Verdict = { skip: true };

/* A refusal is a CryptoError; anything else thrown is a finding and escapes. */
async function either<T>(run: () => T | Promise<T>, out: (value: T) => unknown) {
    let value: T;
    try {
        value = await run();
    } catch (error) {
        if (error instanceof CryptoError) return refused;
        throw error;
    }
    return ok(await out(value));
}

/* Whether a call throws only a CryptoError (false), or returns (true). */
async function holds(run: () => unknown) {
    try {
        await run();
        return true;
    } catch (error) {
        if (error instanceof CryptoError) return false;
        throw error;
    }
}

/* Shapes, as crates/hushos-core/fuzz/src/shape.rs reads them: undefined does not fit. */
type Doc = Record<string, unknown>;
const isObject = (value: unknown): value is Doc =>
    typeof value === 'object' && value !== null && !Array.isArray(value);
const text = (value: Doc, key: string) =>
    typeof value[key] === 'string' ? (value[key] as string) : undefined;
const optionalText = (value: Doc, key: string): string | null | undefined =>
    value[key] === undefined || value[key] === null ? null : text(value, key);
/* A number a u64 holds: a non-negative integer below 2^64 (JSON.parse reads 1.0 and 1e0 as 1). */
const unsigned = (value: unknown) =>
    typeof value === 'number' && Number.isInteger(value) && value >= 0 && value < 2 ** 64
        ? value
        : undefined;
const number = (value: Doc, key: string) => unsigned(value[key]);
const small = (value: Doc, key: string) => {
    const n = number(value, key);
    return n !== undefined && n <= 0xffff_ffff ? n : undefined;
};
const optionalNumber = (value: Doc, key: string): number | null | undefined =>
    value[key] === undefined || value[key] === null ? null : unsigned(value[key]);
function bytesOfText(value: unknown) {
    if (typeof value !== 'string') return undefined;
    if (value === '') return new Uint8Array();
    try {
        return decode(value);
    } catch {
        return undefined;
    }
}
const bytes = (value: Doc, key: string) => bytesOfText(value[key]);
function nullable<T>(value: Doc, key: string, read: (inner: unknown) => T | undefined) {
    if (value[key] === undefined || value[key] === null) return null;
    return read(value[key]);
}
/* Every field read, or undefined when one does not fit. */
function all<T extends Record<string, unknown>>(fields: T) {
    return Object.values(fields).some((field) => field === undefined)
        ? undefined
        : (fields as { [K in keyof T]: Exclude<T[K], undefined> });
}

const KINDS = ['family', 'org'];
const ROLES = ['billing', 'data_admin', 'guardian', 'members', 'recovery'];
const STATUSES = ['active', 'left'];

function rosterOf(value: unknown): Roster | undefined {
    if (!isObject(value) || !KINDS.includes(text(value, 'kind') ?? '')) return undefined;
    if (!Array.isArray(value.members)) return undefined;
    const members = value.members.map((m: unknown) => {
        if (!isObject(m) || !STATUSES.includes(text(m, 'status') ?? '')) return undefined;
        if (!Array.isArray(m.roles) || !m.roles.every((r) => ROLES.includes(r as string)))
            return undefined;
        return all({
            userId: text(m, 'userId'),
            keyVersion: number(m, 'keyVersion'),
            encryptionPublicKey: text(m, 'encryptionPublicKey'),
            signingPublicKey: text(m, 'signingPublicKey'),
            mlDsaPublicKeyDigest: text(m, 'mlDsaPublicKeyDigest'),
            kemPublicKeyDigest: text(m, 'kemPublicKeyDigest'),
            status: text(m, 'status') as 'active' | 'left',
            roles: [...m.roles] as Roster['members'][number]['roles'],
            sinceVersion: number(m, 'sinceVersion'),
        });
    });
    let areas: unknown[] = [];
    if (value.areas !== undefined && value.areas !== null) {
        if (!Array.isArray(value.areas)) return undefined;
        areas = value.areas.map((a: unknown) => {
            if (!isObject(a)) return undefined;
            const row = all({
                workspaceId: text(a, 'workspaceId'),
                workspaceKeyVersion: number(a, 'workspaceKeyVersion'),
                commitment: text(a, 'commitment'),
            });
            // Format 2 (design 2.10): a root commitment on a key row, or a tombstone. Left out
            // when absent (or false), as parseRoster leaves them out; anything else is no input.
            if (!row) return undefined;
            const extra: { rootCommitment?: string; retired?: true } = {};
            if (a.rootCommitment !== undefined && a.rootCommitment !== null) {
                if (typeof a.rootCommitment !== 'string') return undefined;
                extra.rootCommitment = a.rootCommitment;
            }
            if (a.retired !== undefined && a.retired !== null) {
                if (typeof a.retired !== 'boolean') return undefined;
                if (a.retired) extra.retired = true;
            }
            return { ...row, ...extra };
        });
    }
    if (members.includes(undefined) || areas.includes(undefined)) return undefined;
    // The format: absent or 1 is format 1 (left out, as parseRoster leaves it out); any other
    // byte is passed on for the encoder to judge.
    let format: number | undefined;
    if (value.format !== undefined && value.format !== null) {
        if (
            !Number.isInteger(value.format) ||
            (value.format as number) < 0 ||
            (value.format as number) > 255
        )
            return undefined;
        if (value.format !== 1) format = value.format as number;
    }
    // Format 3's policies (docs/family-sharing-design.md 1), left out when the input leaves them out:
    // the encoder is to take that for none. An empty list before format 3 is none too, as the core has it.
    let policies: RosterPolicy[] | undefined;
    if (value.policies !== undefined && value.policies !== null) {
        if (!Array.isArray(value.policies)) return undefined;
        const rows = value.policies.map((p: unknown) =>
            isObject(p) ? all({ name: text(p, 'name'), value: text(p, 'value') }) : undefined,
        );
        if (rows.includes(undefined)) return undefined;
        policies = rows as RosterPolicy[];
    }
    const roster = all({
        groupId: text(value, 'groupId'),
        kind: text(value, 'kind') as Roster['kind'],
        rosterVersion: number(value, 'rosterVersion'),
        previousRosterDigest: text(value, 'previousRosterDigest'),
        groupKeyVersion: number(value, 'groupKeyVersion'),
        signerUserId: text(value, 'signerUserId'),
        members: members as Roster['members'],
        areas: areas as NonNullable<Roster['areas']>,
    });
    return (
        roster && {
            ...roster,
            ...(format === undefined ? {} : { format: format as RosterFormat }),
            ...(policies && (format === 3 || policies.length) ? { policies } : {}),
        }
    );
}

const shareContextOf = (value: unknown): ShareContext | undefined =>
    isObject(value)
        ? all({
              workspaceId: text(value, 'workspaceId'),
              nodeId: text(value, 'nodeId'),
              keyEpoch: number(value, 'keyEpoch'),
              granteeUserId: text(value, 'granteeUserId'),
              granterUserId: text(value, 'granterUserId'),
          })
        : undefined;

const keySealContextOf = (value: unknown): GroupKeySealContext | undefined =>
    isObject(value)
        ? all({
              groupId: text(value, 'groupId'),
              groupKeyVersion: number(value, 'groupKeyVersion'),
              holderUserId: text(value, 'holderUserId'),
              holderKeyVersion: number(value, 'holderKeyVersion'),
              sealerUserId: text(value, 'sealerUserId'),
              rosterVersion: number(value, 'rosterVersion'),
              rosterDigest: text(value, 'rosterDigest'),
          })
        : undefined;

const areaGrantContextOf = (value: unknown): AreaGrantContext | undefined =>
    isObject(value)
        ? all({
              groupId: text(value, 'groupId'),
              workspaceId: text(value, 'workspaceId'),
              workspaceKeyVersion: number(value, 'workspaceKeyVersion'),
              granteeUserId: text(value, 'granteeUserId'),
              granteeKeyVersion: number(value, 'granteeKeyVersion'),
              granterUserId: text(value, 'granterUserId'),
              rosterVersion: number(value, 'rosterVersion'),
              rosterDigest: text(value, 'rosterDigest'),
          })
        : undefined;

function linkOf(value: unknown): SuccessionLink | undefined {
    if (!isObject(value)) return undefined;
    const consent = optionalText(value, 'consent');
    if (consent === undefined) return undefined;
    const link = all({
        oldKeyVersion: number(value, 'oldKeyVersion'),
        newKeyVersion: number(value, 'newKeyVersion'),
        oldEncryptionPublicKey: text(value, 'oldEncryptionPublicKey'),
        oldSigningPublicKey: text(value, 'oldSigningPublicKey'),
        oldMlDsaPublicKey: text(value, 'oldMlDsaPublicKey'),
        newEncryptionPublicKey: text(value, 'newEncryptionPublicKey'),
        newSigningPublicKey: text(value, 'newSigningPublicKey'),
        newMlDsaPublicKey: text(value, 'newMlDsaPublicKey'),
        newKemPublicKey: text(value, 'newKemPublicKey'),
        signature: text(value, 'signature'),
    });
    return link && { ...link, consent };
}

const signerOf = (value: unknown) =>
    isObject(value)
        ? all({
              signingPublicKey: text(value, 'signingPublicKey'),
              mlDsaPublicKey: text(value, 'mlDsaPublicKey'),
          })
        : undefined;

function pinnedOf(value: unknown): PinnedKeys | undefined {
    if (!isObject(value)) return undefined;
    const keyVersion = optionalNumber(value, 'keyVersion');
    if (keyVersion === undefined) return undefined;
    const pinned = all({
        encryptionPublicKey: text(value, 'encryptionPublicKey'),
        signingPublicKey: text(value, 'signingPublicKey'),
        mlDsaPublicKeyHash: text(value, 'mlDsaPublicKeyHash'),
    });
    return pinned && { ...pinned, keyVersion };
}

const servedOf = (value: unknown): ServedKeys | undefined =>
    isObject(value)
        ? all({
              keyVersion: number(value, 'keyVersion'),
              encryptionPublicKey: text(value, 'encryptionPublicKey'),
              signingPublicKey: text(value, 'signingPublicKey'),
              mlDsaPublicKey: text(value, 'mlDsaPublicKey'),
              kemPublicKey: text(value, 'kemPublicKey'),
          })
        : undefined;

const publicIdentityOf = (value: unknown) =>
    isObject(value)
        ? all({
              keyVersion: number(value, 'keyVersion'),
              encryptionPublicKey: text(value, 'encryptionPublicKey'),
              signingPublicKey: text(value, 'signingPublicKey'),
              mlDsaPublicKey: text(value, 'mlDsaPublicKey'),
              kemPublicKey: text(value, 'kemPublicKey'),
              keysSignature: text(value, 'keysSignature'),
          })
        : undefined;

function envelopeOf(value: unknown): IdentityEnvelope | undefined {
    if (!isObject(value)) return undefined;
    const kem = nullable(value, 'kem', (kem) => {
        if (!isObject(kem)) return undefined;
        const signature = optionalText(kem, 'signature');
        if (signature === undefined) return undefined;
        const fields = all({
            publicKey: text(kem, 'publicKey'),
            seedNonce: text(kem, 'seedNonce'),
            encryptedSeed: text(kem, 'encryptedSeed'),
        });
        return fields && { ...fields, signature };
    });
    const mlDsa = nullable(value, 'mlDsa', (mlDsa) =>
        isObject(mlDsa)
            ? all({
                  publicKey: text(mlDsa, 'publicKey'),
                  seedNonce: text(mlDsa, 'seedNonce'),
                  encryptedSeed: text(mlDsa, 'encryptedSeed'),
              })
            : undefined,
    );
    const keysSignature = optionalText(value, 'keysSignature');
    if (kem === undefined || mlDsa === undefined || keysSignature === undefined) return undefined;
    const common = all({
        version: small(value, 'version'),
        keyVersion: number(value, 'keyVersion'),
        wrappingSalt: text(value, 'wrappingSalt'),
        encryptionPublicKey: text(value, 'encryptionPublicKey'),
        encryptionPrivateKeyNonce: text(value, 'encryptionPrivateKeyNonce'),
        encryptedEncryptionPrivateKey: text(value, 'encryptedEncryptionPrivateKey'),
        signingPublicKey: text(value, 'signingPublicKey'),
        signingSeedNonce: text(value, 'signingSeedNonce'),
        encryptedSigningSeed: text(value, 'encryptedSigningSeed'),
    });
    // An envelope of any version reaches the core as the record it is; its checks decide.
    return common && ({ ...common, kem, mlDsa, keysSignature } as unknown as IdentityEnvelope);
}

function groupPinOf(value: unknown): GroupPin | undefined {
    if (!isObject(value) || !isObject(value.areas)) return undefined;
    const areas: Record<string, number> = {};
    for (const [id, version] of Object.entries(value.areas)) {
        const n = unsigned(version);
        if (n === undefined) return undefined;
        areas[id] = n;
    }
    const pin = all({
        firstEd25519PublicKey: text(value, 'firstEd25519PublicKey'),
        firstMlDsaPublicKeyDigest: text(value, 'firstMlDsaPublicKeyDigest'),
        checkedAt: text(value, 'checkedAt'),
        keyVersion: number(value, 'keyVersion'),
        groupKeyDigest: text(value, 'groupKeyDigest'),
        rosterVersion: number(value, 'rosterVersion'),
        rosterDigest: text(value, 'rosterDigest'),
    });
    return pin && { ...pin, areas };
}

const groupKeyOf = (value: unknown): GroupPublicKey | undefined =>
    isObject(value)
        ? all({
              ed25519PublicKey: text(value, 'ed25519PublicKey'),
              mlDsaPublicKey: text(value, 'mlDsaPublicKey'),
          })
        : undefined;

/*
 * JSON text serde_json refuses and JSON.parse takes: a number past an f64, half of a surrogate pair,
 * more than 127 levels. The core skips such a document whole, whatever it says.
 */
function pastSerde(text: string) {
    let depth = 0;
    for (const [token] of text.matchAll(/"(?:[^"\\]|\\.)*"|-?\d[\d.eE+-]*|[[\]{}]/g)) {
        if (token.startsWith('"')) {
            if (/\p{Surrogate}/u.test(JSON.parse(token) as string)) return true;
        } else if (token === '[' || token === '{') {
            if (++depth > 127) return true;
        } else if (token === ']' || token === '}') depth--;
        else if (!Number.isFinite(Number(token))) return true;
    }
    return false;
}

/* A JSON target: bytes that are not JSON (or not UTF-8), or not its shape, are skipped. */
async function withJson(data: Uint8Array, target: (value: Doc) => Promise<Verdict | undefined>) {
    let value: unknown;
    try {
        // A byte-order mark is kept, so JSON.parse refuses it as serde_json does.
        const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data);
        // `-0` is 0: JSON.stringify never writes one, and the core's integers have none.
        value = JSON.parse(text, (_, read: unknown) => (read === 0 ? 0 : read));
        if (pastSerde(text)) return skip;
    } catch {
        return skip;
    }
    return (isObject(value) && (await target(value))) || skip;
}

const HYBRID_SIGNATURE_BYTES = 3373;
const sameBytes = (a: Uint8Array, b: Uint8Array) =>
    isDeepStrictEqual(Buffer.from(a), Buffer.from(b));

async function canonical(data: Uint8Array) {
    return either(
        () => parseStatement(data, 'statement'),
        (parts) => {
            const again = encodeStatement(parts);
            invariant(sameBytes(again, data), 'an accepted statement re-encodes to its own bytes');
            return null;
        },
    );
}

async function roster(data: Uint8Array) {
    return either(
        () => parseRoster(data),
        async (parsed) => {
            invariant(
                sameBytes(rosterStatement(parsed), data),
                'a roster re-encodes to its own bytes',
            );
            invariant(isDeepStrictEqual(parseRoster(data), parsed), 'a roster parses alike twice');
            await rosterDigest(data);
            return parsed;
        },
    );
}

async function groupSuccession(data: Uint8Array) {
    return either(
        () => parseGroupSuccession(data),
        (parsed) => {
            invariant(
                sameBytes(groupSuccessionStatement(parsed), data),
                'a succession re-encodes to its own bytes',
            );
            invariant(
                parsed.newVersion === parsed.oldVersion + 1,
                'a succession steps one key version',
            );
            return parsed;
        },
    );
}

/* A succession's fields under a name of its own: what reads as one never reads as the other. */
async function groupTakeover(data: Uint8Array) {
    const succession = await groupSuccession(data);
    return either(
        () => parseGroupTakeover(data),
        (parsed) => {
            invariant(
                sameBytes(groupTakeoverStatement(parsed), data),
                'a take-over re-encodes to its own bytes',
            );
            invariant(
                parsed.newVersion === parsed.oldVersion + 1,
                'a take-over steps one key version',
            );
            invariant(succession === refused, 'a take-over never reads as a succession');
            return parsed;
        },
    );
}

async function rosterBuild(value: Doc) {
    const built = rosterOf(value);
    if (!built) return undefined;
    return either(
        () => rosterStatement(built),
        (statement) => {
            // A format 3 roster always reads back with its policies, an empty list for none.
            const expected =
                built.format === 3 ? { ...built, policies: built.policies ?? [] } : built;
            invariant(
                isDeepStrictEqual(parseRoster(statement), expected),
                'a roster parses back to what was encoded',
            );
            return encode(statement);
        },
    );
}

async function statements(value: Doc): Promise<Verdict | undefined> {
    const out = (statement: Uint8Array) => encode(statement);
    switch (text(value, 'kind')) {
        case 'share': {
            const ctx = shareContextOf(value.ctx);
            const sealed = bytes(value, 'sealed');
            if (!ctx || !sealed) return undefined;
            return either(() => shareStatement(ctx, sealed), out);
        }
        case 'keys': {
            const keys = all({
                userId: text(value, 'userId'),
                keyVersion: number(value, 'keyVersion'),
                encryptionPublicKey: text(value, 'encryptionPublicKey'),
                signingPublicKey: text(value, 'signingPublicKey'),
                mlDsaPublicKey: text(value, 'mlDsaPublicKey'),
                kemPublicKey: text(value, 'kemPublicKey'),
            });
            return keys && either(() => keysStatement(keys), out);
        }
        case 'succession': {
            const link = linkOf(value.link);
            const userId = text(value, 'userId');
            if (!link || userId === undefined) return undefined;
            return either(() => successionStatement({ ...link, userId }), out);
        }
        case 'consent': {
            const link = linkOf(value.link);
            const userId = text(value, 'userId');
            const role = text(value, 'role');
            if (!link || userId === undefined || role === undefined) return undefined;
            return either(
                () => successionConsentStatement({ ...link, userId }, role as 'old' | 'new'),
                out,
            );
        }
        case 'device': {
            const fields = all({
                userId: text(value, 'userId'),
                deviceId: text(value, 'deviceId'),
                attemptToken: text(value, 'attemptToken'),
            });
            return fields && either(() => deviceSessionStatement(fields), out);
        }
        case 'keySeal': {
            const ctx = keySealContextOf(value.ctx);
            const sealed = bytes(value, 'sealed');
            if (!ctx || !sealed) return undefined;
            return either(() => groupKeySealStatement(ctx, sealed), out);
        }
        case 'areaGrant': {
            const ctx = areaGrantContextOf(value.ctx);
            const sealed = bytes(value, 'sealed');
            if (!ctx || !sealed) return undefined;
            return either(() => areaGrantStatement(ctx, sealed), out);
        }
        case 'metadata':
        case 'version':
            return recordStatement(text(value, 'kind') as 'metadata' | 'version', value);
        default:
            return undefined;
    }
}

function metadataStatementOf(value: unknown): MetadataStatement | undefined {
    if (!isObject(value)) return undefined;
    const fields = all({
        workspaceId: text(value, 'workspaceId'),
        nodeId: text(value, 'nodeId'),
        metadataVersion: number(value, 'metadataVersion'),
        kind: text(value, 'kind'),
    });
    if (!fields || (fields.kind !== 'folder' && fields.kind !== 'file')) return undefined;
    return fields as MetadataStatement;
}
function versionStatementOf(value: unknown): VersionStatement | undefined {
    if (!isObject(value)) return undefined;
    return all({
        workspaceId: text(value, 'workspaceId'),
        nodeId: text(value, 'nodeId'),
        versionId: text(value, 'versionId'),
        objectId: text(value, 'objectId'),
        contentSuite: small(value, 'contentSuite'),
    });
}
function recordOriginOf(value: unknown): RecordOrigin | undefined {
    if (!isObject(value)) return undefined;
    return all({
        envelope: bytes(value, 'envelope'),
        signerId: text(value, 'signerId'),
        signature: bytes(value, 'signature'),
        keyEnvelope: bytes(value, 'keyEnvelope'),
    });
}

/*
 * A drive record statement in any of its four forms, read as shape.rs reads
 * it: every field before the form is judged, then the rekeyed form's
 * `keyEpoch` and `origin`; an unknown form is refused by name.
 */
async function recordStatement(kind: 'metadata' | 'version', value: Doc) {
    const statement =
        kind === 'metadata'
            ? metadataStatementOf(value.statement)
            : versionStatementOf(value.statement);
    const envelope = bytes(value, 'envelope');
    const form = text(value, 'form');
    if (!statement || !envelope || form === undefined) return undefined;
    const out = (bytes: Uint8Array) => encode(bytes);
    if (form === 'rekeyed') {
        const keyEpoch = number(value, 'keyEpoch');
        const origin = recordOriginOf(value.origin);
        if (keyEpoch === undefined || !origin) return undefined;
        return either(
            () =>
                kind === 'metadata'
                    ? metadataRekeyedStatement(
                          { ...(statement as MetadataStatement), keyEpoch },
                          envelope,
                          origin,
                      )
                    : versionRekeyedStatement(
                          { ...(statement as VersionStatement), keyEpoch },
                          envelope,
                          origin,
                      ),
            out,
        );
    }
    return either(
        () =>
            kind === 'metadata'
                ? metadataStatementAs(form as 'ordinary', statement as MetadataStatement, envelope)
                : versionStatementAs(form as 'ordinary', statement as VersionStatement, envelope),
        out,
    );
}

async function keysHold(
    userId: string,
    identity: NonNullable<ReturnType<typeof publicIdentityOf>>,
) {
    const verified = await verifyIdentityKeys(userId, identity);
    if (verified)
        invariant(
            await holds(() => keysStatement({ ...identity, userId })),
            'a keys statement held that does not build',
        );
    return verified;
}

async function identity(value: Doc): Promise<Verdict | undefined> {
    const userId = text(value, 'userId');
    if (userId === undefined) return undefined;
    if (value.public !== undefined) {
        const served = publicIdentityOf(value.public);
        return served && ok({ keysHold: await keysHold(userId, served) });
    }
    const envelope = envelopeOf(value.envelope);
    const root =
        value.accountKey === undefined || value.accountKey === null
            ? decode(core().identity.accountKey)
            : bytes(value, 'accountKey');
    if (!envelope || !root) return undefined;
    let served: ReturnType<typeof publicIdentity> | null = null;
    try {
        served = publicIdentity(envelope);
    } catch (error) {
        if (!(error instanceof CryptoError)) throw error;
    }
    const verified = served ? await keysHold(userId, served) : false;
    const opened = await holds(() =>
        verifyOwnIdentity(root as Uint8Array<ArrayBuffer>, userId, envelope),
    );
    if (opened && envelope.version === 2)
        invariant(verified, 'a version 2 identity opened whose keys statement does not hold');
    return ok({ public: served, keysHold: verified, opened });
}

async function succession(value: Doc): Promise<Verdict | undefined> {
    if (typeof value.kind === 'string') {
        if (value.kind === 'consent_due') return consentDue(value);
        if (value.kind === 'consent_sign') return consentSign(value);
        return undefined;
    }
    const userId = text(value, 'userId');
    const link = linkOf(value.link);
    const signer = nullable(value, 'signer', signerOf);
    const pinned = nullable(value, 'pinned', pinnedOf);
    const served = nullable(value, 'served', servedOf);
    const links = nullable(value, 'links', (links) => {
        if (!Array.isArray(links)) return undefined;
        const read = links.map(linkOf);
        return read.includes(undefined) ? undefined : (read as SuccessionLink[]);
    });
    if (userId === undefined || !link) return undefined;
    if (signer === undefined || pinned === undefined || served === undefined) return undefined;
    if (links === undefined) return undefined;
    const builds = async (l: SuccessionLink) => holds(() => successionStatement({ ...l, userId }));
    let statement: string | null = null;
    try {
        statement = encode(await successionStatement({ ...link, userId }));
    } catch (error) {
        if (!(error instanceof CryptoError)) throw error;
    }
    const verified = signer ? await verifySuccessionLink(userId, link, signer) : null;
    if (verified) invariant(statement !== null, 'a link verified whose statement does not build');
    const consent = await verifySuccessionConsent(userId, link);
    if (consent)
        for (const role of ['old', 'new'] as const)
            invariant(
                await holds(() => successionConsentStatement({ ...link, userId }, role)),
                'a consent verified whose statement does not build',
            );
    let chainHolds: boolean | null = null;
    if (pinned && served && links) {
        chainHolds = await verifySuccessionChain(userId, pinned, served, links);
        if (chainHolds) {
            invariant(links.length > 0, 'an empty chain held');
            let any = false;
            for (const l of links) any ||= await builds(l);
            invariant(any, 'a chain held with no link whose statement builds');
        }
    }
    return ok({ statement, verified, consent, chain: chainHolds });
}

/* Key versions both twins read exactly: JavaScript's numbers are exact only to 2^53 - 1. */
const exact = (keyVersion: number) => keyVersion <= Number.MAX_SAFE_INTEGER;
/* Whether `text` is base64url of exactly `length` bytes, as the core decodes it. */
const holdsBytes = (text: string, length: number) => {
    try {
        decode(text, length);
        return true;
    } catch (error) {
        if (error instanceof CryptoError) return false;
        throw error;
    }
};

function listOf<T>(value: unknown, read: (item: unknown) => T | undefined) {
    if (!Array.isArray(value)) return undefined;
    const out = value.map(read);
    return out.includes(undefined) ? undefined : (out as T[]);
}

/*
 * The links among `links` that need consent, with `identities` as the
 * account's: each offered link's old key version and the places of its two
 * identities, which the core's links_needing_consent must give. Invariant: an
 * offered link has no consent and joins two version 2 identities at its own
 * key versions.
 */
async function consentDue(value: Doc): Promise<Verdict | undefined> {
    const links = listOf(value.links, linkOf);
    const identities = listOf(value.identities, envelopeOf);
    if (!links || !identities) return undefined;
    if (!links.every((l) => exact(l.oldKeyVersion) && exact(l.newKeyVersion))) return undefined;
    if (!identities.every((e) => exact(e.keyVersion))) return undefined;
    const due = linksNeedingConsent(links, identities);
    for (const d of due) {
        invariant(!d.link.consent, 'a link with consent offered');
        invariant(d.old.version === 2 && d.next.version === 2, 'a version 1 identity offered');
        invariant(d.old.keyVersion === d.link.oldKeyVersion, 'the old identity at its key version');
        invariant(
            d.next.keyVersion === d.link.newKeyVersion,
            'the next identity at its key version',
        );
    }
    return ok(
        due.map((d) => ({
            oldKeyVersion: d.link.oldKeyVersion,
            old: identities.indexOf(d.old),
            next: identities.indexOf(d.next),
        })),
    );
}

/*
 * Consent for `link` from `old` to `next` by the join fixtures' consent
 * account, unlocked with the first of `me` open and the rest its history:
 * signed or refused, as the core's succession_consent_sign decides.
 * Invariant: what is signed holds for the link between the two envelopes,
 * and the link is one the old identity signed.
 */
async function consentSign(value: Doc): Promise<Verdict | undefined> {
    const old = envelopeOf(value.old);
    const next = envelopeOf(value.next);
    const link = linkOf(value.link);
    const me = listOf(value.me, servedOf);
    // An app always holds at least its current identity, the one the account opened.
    if (!old || !next || !link || !me || me.length === 0) return undefined;
    if (
        !exact(old.keyVersion) ||
        !exact(next.keyVersion) ||
        !exact(link.oldKeyVersion) ||
        !exact(link.newKeyVersion) ||
        !me.every((k) => exact(k.keyVersion))
    )
        return undefined;
    // The core's ledger opens only with a 32-byte signing key.
    if (!holdsBytes(me[0]!.signingPublicKey, 32)) return undefined;
    const host = {
        unlocked: () => ({ userId: CONSENT_USER, root: CONSENT_ROOT.slice(), keyVersion: 1 }),
        identity: () => ({ userId: CONSENT_USER, served: me[0], history: me.slice(1) }),
        ledger: createAreaLedger(),
    } as unknown as GroupHost;
    return either(
        async () =>
            (await createGroupSession(host).handle({
                id: 1,
                operation: 'identityConsent',
                input: { userId: CONSENT_USER, link, old, next },
            } as GroupMessage)) as GroupResults['identityConsent'],
        async ({ consent }) => {
            invariant(
                await verifySuccessionConsent(CONSENT_USER, linkBetween(old, next, '', consent)),
                'a consent signed that does not hold',
            );
            invariant(
                await verifySuccessionLink(CONSENT_USER, link, {
                    signingPublicKey: old.signingPublicKey,
                    mlDsaPublicKey: old.mlDsa?.publicKey ?? '',
                }),
                'a consent for a link the account never made',
            );
            return 'signed';
        },
    );
}

async function share(data: Uint8Array) {
    const fixture = core().share;
    const granter = {
        signingPublicKey: decode(fixture.granterSigningPublicKey, 32),
        mlDsaPublicKey: decode(fixture.granterMlDsaPublicKey, 1952),
    };
    const grantee = await shareGrantee();
    return either(
        () => openShareKey(data, granter, grantee, fixture.ctx),
        async (key) => {
            invariant(key.length === 32, 'a node key is 32 bytes');
            invariant(
                await holds(() =>
                    shareStatement(
                        fixture.ctx,
                        data.subarray(0, data.length - HYBRID_SIGNATURE_BYTES),
                    ),
                ),
                'a share opened whose statement does not build',
            );
            return encode(key);
        },
    );
}

async function keySeal(data: Uint8Array) {
    const fixture = groups().seals.keySeal;
    const [organizer] = await people();
    const accepted = await chain();
    return either(
        () =>
            openGroupKey(data, fixture.ctx, {
                chain: accepted,
                sealerMlDsaPublicKey: organizer!.mlDsaPublicKey,
                reader: { userId: organizer!.userId, keyVersion: 1 },
                holder: organizer!.secrets,
            }),
        async (seed) => {
            invariant(
                await holds(() =>
                    groupKeySealStatement(
                        fixture.ctx,
                        data.subarray(0, data.length - HYBRID_SIGNATURE_BYTES),
                    ),
                ),
                'a key seal opened whose statement does not build',
            );
            const key = (await groupKeyPair(seed, 'ml-dsa-65')).publicKey;
            invariant(
                accepted.groupKeys.some((k) => sameGroupKey(k, key)),
                'a key seal opened to a key the chain does not have',
            );
            return encode(seed);
        },
    );
}

/*
 * The key seal in core-groups.json under another context, opened by one of
 * the four fixture people (`reader`, 0 to 3): it opens only under its own
 * context and only for its holder, the organizer.
 */
async function keySealContext(value: Doc): Promise<Verdict | undefined> {
    const ctx = keySealContextOf(value.ctx);
    const reader = small(value, 'reader');
    if (!ctx || reader === undefined || reader > 3) return undefined;
    const fixture = groups().seals.keySeal;
    const all = await people();
    const who = all[reader]!;
    const accepted = await chain();
    return either(
        () =>
            openGroupKey(decode(fixture.envelope), ctx, {
                chain: accepted,
                sealerMlDsaPublicKey: all[0]!.mlDsaPublicKey,
                reader: { userId: who.userId, keyVersion: who.keyVersion },
                holder: who.secrets,
            }),
        (seed) => {
            invariant(
                isDeepStrictEqual(ctx, fixture.ctx),
                'a key seal opened under a context it was not sealed for',
            );
            invariant(reader === 0, 'a key seal opened for someone other than its holder');
            return encode(seed);
        },
    );
}

async function areaGrant(data: Uint8Array) {
    const fixture = groups().seals.areaGrant;
    const [organizer, adult] = await people();
    return either(
        async () =>
            openAreaGrant(data, fixture.ctx, {
                chain: await chain(),
                areaIdSeed: fixture.areaIdSeed,
                granterMlDsaPublicKey: organizer!.mlDsaPublicKey,
                reader: { userId: adult!.userId, keyVersion: 1 },
                grantee: adult!.secrets,
            }),
        async (key) => {
            invariant(
                await holds(() =>
                    areaGrantStatement(
                        fixture.ctx,
                        data.subarray(0, data.length - HYBRID_SIGNATURE_BYTES),
                    ),
                ),
                'a grant opened whose statement does not build',
            );
            return encode(key);
        },
    );
}

/*
 * A member's entry and a contact's pin around the member's own upgrade: what is read of the replaced keys,
 * and whether the entry is the one from before the upgrade the pin holds, or from after it. Refused where a
 * link can't be read (readableLinks, the core's identity_links_read), and then the web makes nothing of them.
 */
async function entryUpgradeKind(value: Doc): Promise<Verdict | undefined> {
    const { entry, pin, links } = value;
    if (!isObject(entry) || !isObject(pin) || !Array.isArray(links)) return undefined;
    const member = all({
        userId: text(entry, 'userId'),
        keyVersion: number(entry, 'keyVersion'),
        encryptionPublicKey: text(entry, 'encryptionPublicKey'),
        signingPublicKey: text(entry, 'signingPublicKey'),
        mlDsaPublicKeyDigest: text(entry, 'mlDsaPublicKeyDigest'),
        kemPublicKeyDigest: text(entry, 'kemPublicKeyDigest'),
    });
    const keys = all({
        encryptionPublicKey: text(pin, 'encryptionPublicKey'),
        signingPublicKey: text(pin, 'signingPublicKey'),
    });
    const mlDsaPublicKeyHash = optionalText(pin, 'mlDsaPublicKeyHash');
    const kemPublicKeyHash = optionalText(pin, 'kemPublicKeyHash');
    if (!member || !keys || mlDsaPublicKeyHash === undefined || kemPublicKeyHash === undefined)
        return undefined;
    const listed = { ...member, status: 'active' as const, roles: [], sinceVersion: 1 };
    const pinned = { ...keys, mlDsaPublicKeyHash, kemPublicKeyHash, fingerprint: '' };
    const from = upgradedFrom(links);
    const before = await entryBeforeUpgrade(listed, await keyCommitment(pinned), links);
    const after = await entryAfterUpgrade(listed, pinned, links);
    invariant(!(before && after), 'an entry from before the upgrade and from after it');
    if (!readableLinks(links)) {
        invariant(!from && !before && !after, 'something made of links that can’t be read');
        return refused;
    }
    return ok({ from: from && [from.kemPublicKey, from.keysSignature], before, after });
}

async function pins(value: Doc): Promise<Verdict | undefined> {
    const kind = text(value, 'kind');
    switch (kind) {
        case 'entry_upgrade':
            return entryUpgradeKind(value);
        case 'pin': {
            const mlDsaPublicKeyHash = optionalText(value, 'mlDsaPublicKeyHash');
            const kemPublicKeyHash = optionalText(value, 'kemPublicKeyHash');
            const fields = all({
                encryptionPublicKey: text(value, 'encryptionPublicKey'),
                signingPublicKey: text(value, 'signingPublicKey'),
                fingerprint: text(value, 'fingerprint'),
            });
            if (!fields || mlDsaPublicKeyHash === undefined || kemPublicKeyHash === undefined)
                return undefined;
            const verified = await pinVerified({ ...fields, mlDsaPublicKeyHash, kemPublicKeyHash });
            if (verified)
                for (const hash of [mlDsaPublicKeyHash, kemPublicKeyHash])
                    invariant(
                        await holds(() => digestBase64url(hash!)),
                        'a pin verified with a digest that is not one',
                    );
            return ok(verified);
        }
        case 'groupPin': {
            const pin = groupPinOf(value.pin);
            const groupId = text(value, 'groupId');
            if (!pin || groupId === undefined) return undefined;
            return either(
                () => checkGroupPin(groupId, pin),
                (checked) => checked,
            );
        }
        case 'digestHex': {
            const base64url = text(value, 'value');
            if (base64url === undefined) return undefined;
            return either(
                () => digestHex(base64url),
                (hex) => {
                    invariant(digestBase64url(hex) === base64url, 'hex round trip');
                    return hex;
                },
            );
        }
        case 'digestBase64url': {
            const hex = text(value, 'value');
            if (hex === undefined) return undefined;
            return either(
                () => digestBase64url(hex),
                (base64url) => {
                    invariant(digestHex(base64url) === hex, 'base64url round trip');
                    return base64url;
                },
            );
        }
        case 'sameKeyDigest': {
            const hex = optionalText(value, 'hex');
            const base64url = text(value, 'base64url');
            if (hex === undefined || base64url === undefined) return undefined;
            const same = sameKeyDigest(hex, base64url);
            if (same) invariant(digestHex(base64url) === hex, 'the same digest, read two ways');
            return ok(same);
        }
        case 'fingerprint':
        case 'fingerprintOfKeys': {
            if (!Array.isArray(value.keys) || value.keys.length !== 4) return undefined;
            const keys = value.keys.map(bytesOfText);
            if (keys.includes(undefined)) return undefined;
            const [a, b, c, d] = keys as Uint8Array[];
            return either(
                () =>
                    kind === 'fingerprint'
                        ? fingerprint(a!, b!, c!, d!)
                        : fingerprintOfKeys(a!, b!, c!, d!),
                (print) => {
                    invariant(print.length === 49, 'ten groups of four hex digits');
                    return print;
                },
            );
        }
        case 'groupFingerprint': {
            const key = groupKeyOf(value.key);
            const groupId = text(value, 'groupId');
            if (!key || groupId === undefined) return undefined;
            return either(
                () => groupFingerprint(groupId, key),
                (print) => print,
            );
        }
        case 'device_record':
            return deviceRecord(value);
        case 'join_check':
            return joinCheckKind(value);
        case 'join_preview':
            return joinPreviewKind(value);
        case 'join_draws':
            return joinDrawsKind(value);
        case 'join_session':
            return joinSessionKind(value);
        case 'outbox_entry':
            return outboxEntryKind(value);
        case 'member_join_code':
            return memberJoinCodeKind(value);
        case 'roster_call':
            return rosterCallKind(value);
        case 'roster_call_session':
            return rosterCallSessionKind(value);
        case 'removal_call':
            return removalCallKind(value);
        case 'previous_root':
            return previousRootKind(value);
        case 'settings':
            return settingsKind(value);
        case 'area_open':
            return areaOpenKind(value);
        case 'pair_code':
            return pairCodeKind(value);
        case 'joins_record':
            return joinsRecordKind(value);
        default:
            return undefined;
    }
}

/* A list of strings; anything else does not fit. */
function stringsOf(value: Doc, key: string) {
    const list = value[key];
    return Array.isArray(list) && list.every((item) => typeof item === 'string')
        ? (list as string[])
        : undefined;
}

/*
 * The typed words of a join code (`code`, `hidden`, `typed`): joinCheck's
 * answer, which the core's join_check must give. Invariant: a match depends
 * on the order of the two words, unless the code has the same word at both
 * positions.
 */
async function joinCheckKind(value: Doc): Promise<Verdict | undefined> {
    const code = stringsOf(value, 'code');
    const typed = stringsOf(value, 'typed');
    const list = value.hidden;
    if (!code || !typed || !Array.isArray(list)) return undefined;
    const hidden = list.map((at) => {
        const n = unsigned(at);
        return n !== undefined && n <= 0xffff_ffff ? n : undefined;
    });
    if (hidden.includes(undefined)) return undefined;
    const at = hidden as number[];
    return either(
        () => joinCheck(code, at, typed),
        (result) => {
            if (result === 'match' && code[at[0]!] !== code[at[1]!])
                invariant(
                    joinCheck(code, at, [typed[1]!, typed[0]!]) === 'no-match',
                    'the order of the two words',
                );
            return result;
        },
    );
}

/* A showing is twelve words at a roster no later than the head served, with two ascending positions in 0..=11. */
function shownWell(outcome: Json, through: number) {
    if (outcome.status !== 'code' && outcome.status !== 'changed') return;
    const code = outcome.code as string[];
    const hidden = outcome.hidden as number[];
    invariant(
        joinCheck(code, [0, 11], [code[0]!, code[11]!]) === 'match',
        'a code is twelve words',
    );
    invariant(
        hidden.length === 2 && hidden[0]! < hidden[1]! && hidden[1]! <= 11,
        'hidden positions',
    );
    invariant(outcome.rosterVersion <= through, 'a code past the head served');
}

/*
 * A join preview by person 2 of the join fixtures over one of the core's
 * histories (`history`, rosters `after` to `through`), with `settings`,
 * `held`, `cut` and `record` (any JSON, sealed as person 2's chain record),
 * positions from the fixtures' draws; with `words` "They match" on the same
 * served chain and record, and with `join` the join: the full outcome, which
 * the core must match. Invariants: every showing is twelve words and two
 * positions at a roster no later than the head served; a join commits only a
 * code the check matched.
 */
async function joinPreviewKind(value: Doc): Promise<Verdict | undefined> {
    const base = coreJoin().joinPreviews;
    const history = text(value, 'history');
    if (history === undefined || !['main', 'other', 'succ', 'madeUp'].includes(history))
        return undefined;
    const length = base.histories[history].rosters.length as number;
    const through = number(value, 'through');
    const after = optionalNumber(value, 'after');
    const settings = text(value, 'settings');
    const held = optionalText(value, 'held');
    const cut = optionalText(value, 'cut');
    const words = optionalText(value, 'words');
    const joinToo =
        value.join === undefined || value.join === null
            ? false
            : typeof value.join === 'boolean'
              ? value.join
              : undefined;
    if (
        through === undefined ||
        after === undefined ||
        settings === undefined ||
        held === undefined ||
        cut === undefined ||
        words === undefined ||
        joinToo === undefined
    )
        return undefined;
    const from = after ?? 0;
    const fits =
        through >= 1 &&
        through <= length &&
        from <= through &&
        ['none', 'pin-main-2', 'not-open'].includes(settings) &&
        (held === null || ['chain', 'fork'].includes(held)) &&
        (cut === null ||
            (cut === 'beside' && from <= 2 && through >= 2) ||
            (cut === 'bad-signature' && through > from)) &&
        (words === null || (['right', 'misheard', 'blank'].includes(words) && held === null)) &&
        (!joinToo || words !== null);
    if (!fits) return undefined;
    const doc = structuredClone(base);
    const f = await joinFamily();
    const record =
        value.record === undefined
            ? null
            : await sealDeviceRecord(
                  DEVICE_ROOT.slice(),
                  f.p2.userId,
                  GROUP,
                  'chains',
                  value.record,
              );
    doc.records.fuzz = record;
    const c = {
        name: 'fuzz',
        settings,
        record: record === null ? null : 'fuzz',
        held,
        served: { history, after: from, through, cut },
        words,
        join: joinToo,
    };
    if (words === null) {
        const outcome = await runPreview(doc, c);
        shownWell(outcome, through);
        return ok(outcome);
    }
    const flow = await runPreviewFlow(doc, c);
    shownWell(flow.preview, through);
    if (flow.check?.status === 'changed') shownWell(flow.check, through);
    // A join commits only a code the check matched, and never below the roster that let them in.
    if (flow.join?.status === 'accepted') {
        invariant(flow.check.status === 'matched', 'a join without a match');
        invariant(flow.join.rosterVersion >= flow.preview.rosterVersion, 'a join below the code');
    }
    return ok(flow);
}

/*
 * Hidden positions from `draws` (up to 64 values a u32 holds), as a session
 * drawing them would take them: the two positions, or null when the draws ran
 * out first. Invariant: two ascending positions in 0..=11, and only draws
 * below the last whole run of twelve count.
 */
async function joinDrawsKind(value: Doc): Promise<Verdict | undefined> {
    const list = value.draws;
    if (!Array.isArray(list) || list.length > 64) return undefined;
    const draws = list.map((draw) => {
        const n = unsigned(draw);
        return n !== undefined && n <= 0xffff_ffff ? n : undefined;
    });
    if (draws.includes(undefined)) return undefined;
    const positions = drawPositions(draws as number[]);
    if (positions) {
        invariant(
            positions[0] < positions[1] && positions[1] <= 11 && positions[0] >= 0,
            'hidden positions',
        );
        const fair = (draws as number[]).filter((draw) => draw < 0xffff_ffff - 3);
        invariant(
            isDeepStrictEqual(drawPositions(fair), positions),
            'a draw past the last whole run counted',
        );
    }
    return ok(positions);
}

const SESSION_HISTORIES = [
    'main',
    'other',
    'succ',
    'madeUp',
    'removal',
    'removalFork',
    'removalBare',
    'succOther',
];
const SESSION_SETTINGS = ['none', 'pin-main-2', 'not-open', 'checked-before', 'checked-malformed'];
const GUARDS = ['none', 'pin-main-2', 'unreadable', 'held'];
const FORGED = ['outbox', 'other-family', 'earlier-version', 'newer-version'];

/* One step of a `join_session` input, with only the fields its op reads; undefined when it does not fit. */
function sessionStep(step: unknown, at: number, lengths: number[]): Doc | undefined {
    if (!isObject(step)) return undefined;
    const served = () => {
        const served = step.served;
        if (!isObject(served)) return undefined;
        const history = text(served, 'history');
        const which = history === undefined ? -1 : SESSION_HISTORIES.indexOf(history);
        const through = number(served, 'through');
        const cut = optionalText(served, 'cut');
        if (which < 0 || through === undefined || cut === undefined) return undefined;
        const fits =
            through >= 1 &&
            through <= lengths[which]! &&
            (cut === null || cut === 'bad-signature' || (cut === 'beside' && through >= 2));
        return fits ? { history, through, cut } : undefined;
    };
    const earlier = (key: string) => {
        const n = number(step, key);
        return n !== undefined && n < at ? n : undefined;
    };
    // The family guard a step hands the worker (none when absent); one of GUARDS, else no fit.
    // `stored: false`: the guard write after this step failed (none kept); a boolean, else no fit.
    const stored = (): Doc | undefined => {
        if (step.stored === undefined || step.stored === true) return {};
        return step.stored === false ? { stored: false } : undefined;
    };
    const guard = (): Doc | undefined => {
        const keeps = stored();
        if (keeps === undefined) return undefined;
        if (step.guard === undefined) return keeps;
        return typeof step.guard === 'string' && GUARDS.includes(step.guard)
            ? { guard: step.guard, ...keeps }
            : undefined;
    };
    const op = text(step, 'op');
    const need = (...parts: unknown[]) => parts.every((part) => part !== undefined);
    switch (op) {
        case 'show': {
            const where = served();
            return need(where) ? { op, served: where } : undefined;
        }
        case 'sync':
        case 'first-use': {
            const where = served();
            const held = guard();
            return need(where, held) ? { op, served: where, ...held } : undefined;
        }
        case 'check': {
            const words = text(step, 'words');
            const where = served();
            const session = earlier('session');
            if (words === undefined || !['right', 'misheard', 'blank'].includes(words))
                return undefined;
            return need(where, session) ? { op, session, words, served: where } : undefined;
        }
        case 'accept': {
            const record = text(step, 'record');
            const where = served();
            const held = guard();
            if (step.matched !== undefined && record === undefined) {
                const matched = earlier('matched');
                return need(where, matched, held)
                    ? { op, matched, served: where, ...held }
                    : undefined;
            }
            if (step.matched !== undefined || record === undefined) return undefined;
            const own = /^own:(0|[1-9][0-9]*)$/.exec(record);
            const fits = own ? Number(own[1]) < at : FORGED.includes(record);
            return fits && need(where, held) ? { op, record, served: where, ...held } : undefined;
        }
        case 'relaunch':
        case 'lock':
            // No `restore` restores nothing, as the shared scenarios write it.
            if (step.restore === undefined) return { op, restore: false };
            return typeof step.restore === 'boolean' ? { op, restore: step.restore } : undefined;
        case 'restore': {
            const from = earlier('from');
            return from === undefined ? undefined : { op, from };
        }
        case 'forget': {
            const held = guard();
            return held === undefined ? undefined : { op, ...held };
        }
        case 'holds':
        case 'guard':
            return { op };
        default:
            return undefined;
    }
}

/*
 * A session of joining as the web drives it: `settings` (SESSION_SETTINGS)
 * and up to sixteen `steps` (the shared session scenarios' ops, first use and
 * the guard op too, a `guard` on each sync, first use and accept) over the
 * core's join histories, positions from the fixtures' draws: every step's
 * outcome, which the core must match. Invariants (sessionRules): held
 * positions never move until a match, after a restore too, which only ever
 * holds more; the first wrong pair is calm and every later one the alarm
 * until a match; a check of a showing from before a lock is refused; the
 * escalation is kept exactly while something is held; nothing joins without
 * a match or a first use, and each joins once per unlock; a first use only
 * with no mark at all; an unreadable guard never accepts; a first use
 * commits only through its record's rosters; the guard handed back never
 * falls below the one held.
 */
async function joinSessionKind(value: Doc): Promise<Verdict | undefined> {
    const base = coreJoin().joinPreviews;
    const settings = text(value, 'settings');
    if (settings === undefined || !SESSION_SETTINGS.includes(settings)) return undefined;
    const lengths = SESSION_HISTORIES.map((h) => base.histories[h].rosters.length as number);
    const list = value.steps;
    if (!Array.isArray(list) || list.length === 0 || list.length > 16) return undefined;
    const steps = list.map((step, at) => sessionStep(step, at, lengths));
    if (steps.includes(undefined)) return undefined;
    const run = await runSession(base, { name: 'fuzz', settings, steps });
    sessionRules(base, settings, steps as Json[], run.outcomes);
    return ok(run.outcomes);
}

/*
 * The group key version a pin at roster `version` of history `history` is
 * under: one above every succession tied at or below that roster (a roster that
 * drops a holder ties its succession to itself, and a pin there records the
 * new key). Worked out from the history, never from what an acceptance said.
 */
export function sessionKeyVersion(history: Json, version: number) {
    const tied = (history.successions as Json[]).filter(
        (succession) =>
            parseGroupSuccession(decode(succession.statement)).lastRosterVersion <= version,
    );
    return 1 + tied.length;
}

/*
 * Whether a chain served (`history`, `through`, `cut`) of the join histories
 * `base` holds a mark (`served` it came from, `version` it reaches): through
 * it, over the same first keys, the same roster statements through its
 * version and the same succession statements into every key up to the one
 * the mark's roster is under (sessionKeyVersion of the mark's own history);
 * later successions are the served chain's to add (a cut chain is not
 * compared). Statements, not signatures: ML-DSA signs at random, so one
 * roster re-signed is the same roster to acceptance. The oracle sessionRules
 * holds every acceptance to; the core's session_holds_mark.
 */
export function sessionHoldsMark(
    base: Json,
    served: Json,
    mark: { served: Json; version: number },
) {
    if (served.cut !== null || mark.served.cut !== null) return true;
    const at = mark.version;
    const key = sessionKeyVersion(base.histories[mark.served.history], at);
    const of = (history: Json) => ({
        firstKeys: history.firstKeys,
        rosters: (history.rosters as Json[]).slice(0, at).map((roster) => roster.statement),
        successions: (history.successions as Json[])
            .map((succession) => succession.statement as string)
            .filter((statement) => parseGroupSuccession(decode(statement)).newVersion <= key)
            .sort(),
    });
    return (
        served.through >= at &&
        isDeepStrictEqual(
            of(base.histories[served.history]),
            of(base.histories[mark.served.history]),
        )
    );
}

/* Whether guard `next` holds at least what `held` holds: roster, group key, every folder's floor. */
function guardCovers(next: Json, held: Json) {
    return (
        next.rosterVersion >= held.rosterVersion &&
        next.keyVersion >= held.keyVersion &&
        Object.entries(held.areas as Record<string, number>).every(
            ([area, floor]) => (next.areas[area] ?? 0) >= floor,
        )
    );
}

/*
 * The rules every join session keeps, checked over its steps and their
 * outcomes (joinSessionKind). `book` is what the session holds now, `kept`
 * what the page last stored (each check's escalation), which a lock or a
 * relaunch restores, and `after` what was stored after each step.
 */
export function sessionRules(base: Json, settings: string, steps: Json[], outcomes: Json[]) {
    type Book = { held: Map<string, string>; tried: boolean };
    const empty = (): Book => ({ held: new Map(), tried: false });
    const copy = (b: Book): Book => ({ held: new Map(b.held), tried: b.tried });
    const key = (o: Json) => `${o.rosterVersion}:${JSON.stringify(o.code)}`;
    const showing = (status: unknown) => status === 'code' || status === 'changed';
    let book = empty();
    let kept = empty();
    const after: Book[] = [];
    let pending: Book | null = null;
    let life = 0;
    const shownIn = new Map<number, number>();
    const used = new Set<number>();
    // The marks with keys this device holds, each a history and the roster it reaches: the
    // settings pin, a guard handed (pin-main-2, or the held one from the step that handed it
    // back), the chain committed in this unlock, a first use's joins record.
    type Mark = { served: Json; version: number };
    const main2: Mark = { served: { history: 'main', cut: null }, version: 2 };
    let guard: Json = null;
    let guardFrom: Mark | null = null;
    let committed: Mark | null = null;
    const holdsMark = (served: Json, mark: Mark) => sessionHoldsMark(base, served, mark);
    for (const [at, step] of steps.entries()) {
        const outcome = outcomes[at]!;
        const status = outcome.status;
        const handed =
            step.guard === 'held'
                ? guard
                : step.guard === undefined || step.guard === 'none'
                  ? null
                  : step.guard;
        const from =
            step.op !== 'accept'
                ? undefined
                : typeof step.matched === 'number'
                  ? step.matched
                  : step.record.startsWith('own:')
                    ? Number(step.record.slice(4))
                    : undefined;
        const marks: Mark[] = [];
        if (settings === 'pin-main-2') marks.push(main2);
        if (step.guard === 'pin-main-2') marks.push(main2);
        if (step.guard === 'held' && guardFrom) marks.push(guardFrom);
        // The session's floor, as this step found it: a chain committed earlier in this unlock.
        const floor = committed !== null;
        if (committed) marks.push(committed);
        if (from !== undefined && outcomes[from]!.status === 'first-use')
            marks.push({ served: steps[from]!.served, version: outcomes[from]!.rosterVersion });
        if (step.guard === 'unreadable')
            invariant(
                status !== 'accepted' && status !== 'first-use',
                `step ${at}: an unreadable guard accepted`,
            );
        if (status === 'accepted' || status === 'first-use') {
            for (const mark of marks)
                invariant(holdsMark(step.served, mark), `step ${at}: accepted past a mark`);
        }
        if (step.op === 'first-use' && status === 'first-use') {
            invariant(
                settings !== 'not-open' && settings !== 'checked-malformed',
                `step ${at}: a first use without settings that hold`,
            );
            // A family check fixes no keys: with nothing else, it leaves no first use either.
            if (settings === 'checked-before')
                invariant(marks.length > 0, `step ${at}: a first use over a family check`);
        }
        // A wipe drops nothing while the guard held does not hold what this session accepted:
        // it hands back the guard to store, which does; only once it is held does it forget.
        // (A cut chain is not compared: whether it holds the other is not the oracle's to say.)
        const uncut = (mark: Mark | null) => mark === null || mark.served.cut === null;
        if (step.op === 'forget' && status !== 'refused' && uncut(committed) && uncut(guardFrom)) {
            const blind = step.guard === 'unreadable';
            const covered =
                !blind &&
                committed !== null &&
                guard !== null &&
                guardFrom !== null &&
                sessionHoldsMark(
                    base,
                    { ...guardFrom.served, through: guardFrom.version },
                    committed,
                );
            if (committed === null || covered)
                invariant(status === 'forgotten', `step ${at}: a wipe held up by nothing to store`);
            else {
                invariant(
                    status === 'store-first' &&
                        outcome.unreadable === blind &&
                        outcome.guard.rosterVersion >= committed.version,
                    `step ${at}: a wipe that would lose an acceptance whose guard was not stored`,
                );
            }
        }
        if (outcome.guard) {
            const from = step.op === 'forget' ? committed!.served : step.served;
            // The pin it records is under the key its roster is under, as the history says.
            if (from.cut === null)
                invariant(
                    outcome.guard.keyVersion ===
                        sessionKeyVersion(
                            base.histories[from.history],
                            outcome.guard.rosterVersion,
                        ),
                    `step ${at}: a guard under another key than its roster's`,
                );
            if (
                (step.guard === 'held' || (step.op === 'forget' && step.guard !== 'unreadable')) &&
                guard
            )
                invariant(guardCovers(outcome.guard, guard), `step ${at}: the guard went back`);
            if (step.stored !== false) {
                guard = outcome.guard;
                guardFrom = { served: from, version: outcome.guard.rosterVersion };
            }
        }
        if ((step.op === 'accept' || step.op === 'sync') && status === 'accepted')
            committed = { served: step.served, version: outcome.rosterVersion };
        // A restore folds in only what is not held here: only ever more held.
        if (step.op === 'show' || (step.op === 'check' && status !== 'skipped')) {
            if (pending) {
                for (const [k, positions] of pending.held)
                    if (!book.held.has(k)) book.held.set(k, positions);
                book.tried ||= pending.tried;
                pending = null;
            }
        }
        if (showing(status)) {
            const held = book.held.get(key(outcome));
            if (held !== undefined)
                invariant(
                    JSON.stringify(outcome.hidden) === held,
                    `step ${at}: held positions moved`,
                );
            shownIn.set(at, life);
        }
        if (step.op === 'check' && status !== 'skipped') {
            const shown = outcomes[step.session]!;
            if (shownIn.get(step.session) !== life)
                invariant(
                    status === 'refused',
                    `step ${at}: a showing from before a lock was checked`,
                );
            if (status === 'wrong-words' || status === 'mismatch') {
                const alarm = book.tried || book.held.has(key(shown));
                invariant(
                    (status === 'mismatch') === alarm,
                    `step ${at}: the calm try and the alarm`,
                );
                book.held.set(key(shown), JSON.stringify(shown.hidden));
                book.tried = true;
            } else if (status === 'matched') {
                book.held.delete(key(shown));
                book.tried = false;
            }
            if ('kept' in outcome) {
                invariant(outcome.kept === book.held.size > 0, `step ${at}: kept while held`);
                kept = copy(book);
            }
        } else if (step.op === 'accept' && status === 'accepted') {
            invariant(
                typeof step.matched === 'number' || step.record.startsWith('own:'),
                `step ${at}: a forged joins record joined`,
            );
            const joinedFrom = outcomes[from!]!;
            invariant(
                joinedFrom.status === 'matched' || joinedFrom.status === 'first-use',
                `step ${at}: a join without a match`,
            );
            invariant(!used.has(from!), `step ${at}: a match joined twice in one unlock`);
            used.add(from!);
        } else if (
            step.op === 'sync' &&
            status === 'accepted' &&
            settings !== 'pin-main-2' &&
            handed === null
        ) {
            // Without a settings pin or a guard handed, only the session's floor is a mark: a chain
            // committed earlier in this unlock, by a join or by a sync this rule (or a pin or a
            // guard) let through, so every acceptance still goes back to a join, a pin or a guard.
            // A guard outlives a relaunch, a lock and a wipe (2.8), so a sync it let through after
            // one is a floor as good as a join's.
            invariant(floor, `step ${at}: a family accepted with no mark`);
        } else if (step.op === 'relaunch' || step.op === 'lock') {
            life += 1;
            pending = step.restore === true ? copy(kept) : null;
            book = empty();
            committed = null;
            used.clear();
        } else if (step.op === 'restore' && status !== 'skipped') {
            pending = copy(after[step.from]!);
        } else if (step.op === 'forget' && status === 'forgotten') {
            committed = null;
            used.clear();
        }
        after.push(copy(kept));
    }
}

/*
 * A chain record holding `record` (any JSON; none when absent), sealed for
 * person 1 of the device record fixtures and accepted in the web's order
 * (record-acceptance.ts driving the worker's groupAccept) against the fixture
 * family's served chain, from `start` (0 to 3), with the settings pin at
 * roster 1 when `settings`: the full outcome, which the core's
 * accept_served must match. Invariant: an accepted chain's pin is at its
 * roster version and is a pin.
 */
async function deviceRecord(value: Doc): Promise<Verdict | undefined> {
    const start = number(value, 'start');
    // How far the server serves (1 to 3, all of it when absent) and the chain committed first (0 for none).
    const through = optionalNumber(value, 'through');
    const held = optionalNumber(value, 'held');
    if (
        start === undefined ||
        through === undefined ||
        held === undefined ||
        typeof value.settings !== 'boolean'
    )
        return undefined;
    const upTo = through ?? 3;
    const heldThrough = held ?? 0;
    if (start > upTo || upTo < 1 || upTo > 3 || heldThrough > 3) return undefined;
    const cases = coreLedger().deviceRecords.cases as Json[];
    const named = (name: string) => cases.find((c) => c.name === name);
    const whole = named('continuation-refused-then-from-version-1').served.find(
        (s: Json) => s.after === 0,
    );
    const prefix = (n: number) => ({
        after: 0,
        rosters: whole.rosters.slice(0, n),
        successions: [],
    });
    const full = prefix(upTo);
    const settingsAt1 = named('record-after-a-master-key-rotation').settingsPin;
    const f = await deviceFamily();
    const record =
        value.record === undefined
            ? null
            : await sealDeviceRecord(
                  DEVICE_ROOT.slice(),
                  f.p1.userId,
                  GROUP,
                  'chains',
                  value.record,
              );
    const served = [full];
    if (start > 0)
        served.unshift({ after: start, rosters: full.rosters.slice(start), successions: [] });
    const { outcome } = await runDeviceCase({
        name: 'fuzz',
        record,
        recordVersion: null,
        settingsPin: value.settings ? settingsAt1 : null,
        held: heldThrough > 0 ? prefix(heldThrough) : null,
        heldSettingsPin: settingsAt1,
        start,
        served,
        firstKeys: cases[0].firstKeys,
        signerKeys: cases[0].signerKeys,
        expected: { status: 'refused' },
    });
    if (outcome.status === 'accepted') {
        invariant(
            outcome.pin.rosterVersion === outcome.rosterVersion,
            'the pin is at the chain’s roster',
        );
        invariant(await holds(() => checkGroupPin(GROUP, outcome.pin)), 'an accepted pin is a pin');
        // The record's own pin, whenever it is a pin, is a mark the accepted chain reaches and passes through.
        const record = value.record;
        let marked: ReturnType<typeof checkGroupPin> | null = null;
        try {
            marked = isObject(record) ? checkGroupPin(GROUP, record.pin) : null;
        } catch {
            marked = null;
        }
        // The chain committed first is a floor: never accepted below it.
        invariant(
            outcome.rosterVersion >= heldThrough,
            'accepted below the chain this session committed',
        );
        if (marked) {
            invariant(
                outcome.rosterVersion >= marked.rosterVersion,
                'accepted below the record’s pin',
            );
            const statement = whole.rosters[marked.rosterVersion - 1].statement as string;
            invariant(
                (await rosterDigest(decode(statement))) === marked.rosterDigest,
                'accepted through another roster than the record’s pin',
            );
        }
    }
    return ok(outcome);
}

/* A case's area root probe (design 2.10), when it is one the Rust core can hold too. */
function rootProbeOf(value: unknown): RootProbe | undefined {
    if (!isObject(value)) return undefined;
    const probe = all({
        workspaceId: text(value, 'workspaceId'),
        workspaceKeyVersion: number(value, 'workspaceKeyVersion'),
        rootKey: text(value, 'rootKey'),
    });
    if (!probe) return undefined;
    try {
        decode(probe.rootKey);
    } catch {
        return undefined;
    }
    return probe;
}

/*
 * A served history, as a shared case's `input` carries it (group-fixtures.test.ts
 * reads cases the same way): the full verdict of acceptance, and of the
 * record and next statement when the case asks.
 */
async function accept(input: Json): Promise<Verdict> {
    const verdict = await verdictOf(
        {
            groupId: GROUP,
            firstKeys: input.firstKeys,
            pins: input.pins,
            rosters: input.rosters.map(signed),
            successions: input.successions.map(signed),
            mlDsaKeys: input.mlDsaKeys,
            me: input.me,
            cache: input.cache as GroupChainCache | null,
            anchor: (input.anchor ?? null) as GroupAnchor | null,
            joinMark: input.joinMark ?? null,
            pairMarks: (input.pairMarks ?? []) as PairMark[],
        },
        (input.record as RecordProbe | null) ?? undefined,
        input.next
            ? {
                  roster: input.next.roster ? signed(input.next.roster) : null,
                  succession: input.next.succession ? signed(input.next.succession) : null,
                  identities: input.next.identities as Record<string, ServedIdentity[]> | null,
              }
            : undefined,
        rootProbeOf(input.root),
    );
    if (verdict.status === 'accepted') {
        const cache = verdict.cache as { statement: string };
        const parsed = parseRoster(decode(cache.statement));
        invariant(
            parsed.rosterVersion === verdict.rosterVersion,
            'an accepted chain caches its latest roster',
        );
    }
    return ok(verdict);
}

/* The current key the input names for the re-keyer: personal trust, or the group's (its personal one outside the roster). */
function rekeyerCurrent(input: NonNullable<ReturnType<typeof readRekeyed>>) {
    if (input.trust.kind === 'personal') return input.trust.trust?.rekeyer?.current ?? null;
    const trust = input.trust.rekeyer;
    if (trust.trust === 'roster' || trust.trust === 'former-member') return trust.signer.current;
    if (trust.trust === 'outside') return input.trust.rekeyerPersonal?.current ?? null;
    return null;
}

/* Whether the re-key signature verifies under that key over the record as served. */
async function rekeyAttested(input: NonNullable<ReturnType<typeof readRekeyed>>) {
    const key = rekeyerCurrent(input);
    const r = input.record;
    if (!key || !r.rekeySignature || r.origin.signerId === null || !r.origin.signature)
        return false;
    const origin = {
        envelope: r.origin.envelope,
        signerId: r.origin.signerId,
        signature: r.origin.signature,
        keyEnvelope: r.origin.keyEnvelope,
    };
    let statement: Uint8Array;
    try {
        statement =
            r.record === 'metadata'
                ? await metadataRekeyedStatement(
                      { ...r.statement, keyEpoch: r.keyEpoch },
                      r.envelope,
                      origin,
                  )
                : await versionRekeyedStatement(
                      { ...r.statement, keyEpoch: r.keyEpoch },
                      r.envelope,
                      origin,
                  );
    } catch (error) {
        if (error instanceof CryptoError) return false;
        throw error;
    }
    return verifyStatement(statement, r.rekeySignature, key);
}

/* An origin the shared fixtures sealed, with the record it was sealed for. */
function knownOrigin(envelope: Uint8Array): Doc | undefined {
    const encoded = encode(envelope);
    for (const fixture of [core(), web()])
        for (const origin of (fixture.rekeyed?.origins ?? []) as Doc[])
            if (origin.envelope === encoded) return origin;
    return undefined;
}

function namedRecord(record: RekeyedRecord): Doc {
    const s = record.statement;
    return record.record === 'metadata'
        ? {
              record: 'metadata',
              workspaceId: s.workspaceId,
              nodeId: s.nodeId,
              metadataVersion: (s as MetadataStatement).metadataVersion,
          }
        : {
              record: 'version',
              workspaceId: s.workspaceId,
              nodeId: s.nodeId,
              versionId: (s as VersionStatement).versionId,
          };
}

/* The origin's bytes under its wrapped key and the current envelope's under the node key, when both open. */
async function plaintexts(nodeKey: Uint8Array, record: RekeyedRecord) {
    try {
        const s = record.statement;
        const aad =
            record.record === 'metadata'
                ? metadataContext({
                      workspaceId: s.workspaceId,
                      nodeId: s.nodeId,
                      metadataVersion: record.statement.metadataVersion,
                  })
                : contentKeyContext({
                      workspaceId: s.workspaceId,
                      nodeId: s.nodeId,
                      versionId: record.statement.versionId,
                      objectId: record.statement.objectId,
                      suite: record.statement.contentSuite,
                  });
        const key = await openOriginKey(record.origin.keyEnvelope, nodeKey, {
            workspaceId: s.workspaceId,
            nodeId: s.nodeId,
            keyEpoch: record.keyEpoch,
            record:
                record.record === 'metadata'
                    ? { kind: 'metadata', metadataVersion: record.statement.metadataVersion }
                    : { kind: 'version', versionId: record.statement.versionId },
            originEnvelope: record.origin.envelope,
        });
        return [
            await openWithOriginKey(record.origin.envelope, key, aad),
            await openEnvelopeBytes(record.envelope, nodeKey, aad),
        ] as const;
    } catch (error) {
        if (error instanceof CryptoError) return undefined;
        throw error;
    }
}

/*
 * A re-keyed record's verdict, personal or in a group's area, and whether the
 * next rotation carries its origin, with the invariants of targets.rs:
 * - bound true means the origin holds the current envelope's bytes, and an
 *   origin sealed for another record never gets there;
 * - bound false means the reader opened both envelopes to different bytes,
 *   or the re-key signature verifies under the re-keyer's current key;
 * - the next rotation carries the origin exactly when both open to equal bytes;
 * - verified means the origin's statement builds.
 */
async function recordIntegrity(value: Doc): Promise<Verdict | undefined> {
    const input = readRekeyed(value);
    if (!input) return undefined;
    const verdict = (await judgeRekeyed(input)) as Json;
    const carried = await carriedRekeyed(input);
    const both = input.nodeKey ? await plaintexts(input.nodeKey, input.record) : undefined;
    const equal = both !== undefined && sameBytes(both[0], both[1]);
    if (verdict.bound === true) {
        invariant(equal, 'a bound record holds other bytes than its origin');
        const known = knownOrigin(input.record.origin.envelope);
        if (known) {
            const { envelope: _, ...sealedFor } = known;
            invariant(
                isDeepStrictEqual(sealedFor, namedRecord(input.record)),
                'an origin sealed for another record passed',
            );
        }
    }
    if (verdict.bound === false) {
        // Not bound is the re-keyer's word or the reader's own sight: both envelopes opened to
        // different bytes, or the re-key signature verifies under the re-keyer's current key.
        const differ = both !== undefined && !sameBytes(both[0], both[1]);
        invariant(
            differ || (await rekeyAttested(input)),
            "a record read as not bound with neither different bytes nor the re-keyer's word",
        );
    }
    if (input.nodeKey)
        invariant(
            carried === equal,
            'the next rotation carried an origin it should not, or dropped a bound one',
        );
    else invariant(carried === null, 'a rotation without the node key carried something');
    // A missing or bad re-key signature no longer touches the origin's verdict (it is a mark of its
    // own), so only the origin's statement must build for it to verify.
    const verified = verdict.origin === 'verified' || verdict.origin?.integrity === 'verified';
    if (verified) {
        const r = input.record;
        const built = await holds(() =>
            r.record === 'metadata'
                ? metadataStatementAs('ordinary', r.statement, r.origin.envelope)
                : versionStatementAs('ordinary', r.statement, r.origin.envelope),
        );
        invariant(built, 'a verified re-keyed record whose origin statement does not build');
    }
    return ok({ ...verdict, carried });
}

const KEY_ENVELOPE_BYTES = 72;

/* The rekeyed metadata in core.json with its origin key and origin replaced by these bytes (targets.rs). */
async function originOpen(data: Uint8Array): Promise<Verdict> {
    const fixture = core().rekeyed;
    const record = fixture.metadata;
    const s = record.statement;
    const nodeKey = decode(fixture.nodeKey);
    if (data.length < KEY_ENVELOPE_BYTES) return refused;
    const keyEnvelope = data.subarray(0, KEY_ENVELOPE_BYTES);
    const origin = data.subarray(KEY_ENVELOPE_BYTES);
    let key: Uint8Array;
    try {
        key = await openOriginKey(keyEnvelope, nodeKey, {
            workspaceId: s.workspaceId,
            nodeId: s.nodeId,
            keyEpoch: record.keyEpoch,
            record: { kind: 'metadata', metadataVersion: s.metadataVersion },
            originEnvelope: origin,
        });
    } catch (error) {
        if (error instanceof CryptoError) return refused;
        throw error;
    }
    invariant(
        encode(key) === fixture.metadataOriginKey,
        'an origin key opened that was not sealed',
    );
    if (origin.length > 24 + 4096 + 16) return refused;
    const aad = metadataContext({
        workspaceId: s.workspaceId,
        nodeId: s.nodeId,
        metadataVersion: s.metadataVersion,
    });
    return either(
        () => openWithOriginKey(origin, key, aad),
        async (plaintext) => {
            const current = await openEnvelopeBytes(decode(record.envelope), nodeKey, aad);
            invariant(
                sameBytes(plaintext, current),
                'an origin opened to other bytes than the record holds',
            );
            return encode(plaintext);
        },
    );
}

/*
 * Any text as a recovery phrase for core.json's recovery account: refused,
 * that account's key, or a phrase that is another account's. The phones
 * forgive what the web refuses (accents, commas, the kit's numbers), so only
 * plain words are compared. The core's twin also holds its reader (which word
 * is wrong, and whether the phrase is valid) to what opening takes.
 */
async function recoveryPhrase(data: Uint8Array): Promise<Verdict> {
    let typed: string;
    try {
        typed = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data);
    } catch {
        return skip;
    }
    const { userId, envelope } = core().recovery;
    let out: Verdict;
    try {
        const { accountKey } = await openRecovery(typed, userId, envelope);
        out = ok({ accountKey: encode(accountKey) });
    } catch (error) {
        if (!(error instanceof CryptoError)) throw error;
        out = error.message.includes('does not match') ? ok({ accountKey: null }) : refused;
    }
    return /^[A-Za-z \t\n\r]*$/.test(typed) ? out : skip;
}

/* The verdict of `target` on `data`, with every invariant asserted. */
export async function verdict(target: Target, data: Uint8Array): Promise<Verdict> {
    switch (target) {
        case 'canonical':
            return canonical(data);
        case 'roster':
            return roster(data);
        case 'group_succession':
            return groupSuccession(data);
        case 'group_takeover':
            return groupTakeover(data);
        case 'roster_build':
            return withJson(data, rosterBuild);
        case 'statements':
            return withJson(data, statements);
        case 'identity':
            return withJson(data, identity);
        case 'succession':
            return withJson(data, succession);
        case 'share_open':
            return share(data);
        case 'key_seal_open':
            return keySeal(data);
        case 'area_grant_open':
            return areaGrant(data);
        case 'key_seal_context':
            return withJson(data, keySealContext);
        case 'pins':
            return withJson(data, pins);
        case 'accept':
            return withJson(data, accept);
        case 'record_integrity':
            return withJson(data, recordIntegrity);
        case 'origin_open':
            return originOpen(data);
        case 'area_ledger':
            return withJson(data, areaLedger);
        case 'kept':
            return withJson(data, kept);
        case 'recovery_phrase':
            return recoveryPhrase(data);
        case 'photo':
            return photo(data);
        case 'photo_index':
            return photoIndex(data);
        case 'add_links_document':
            return addLinksDocument(data);
        case 'drop_details':
            return dropDetails(data);
        case 'sent_box':
            return sentBox(data);
        case 'link_writer':
            return withJson(data, linkWriterVerdict);
        case 'signed_v2':
            return withJson(data, signedV2);
        case 'chunk':
            return chunk(data);
        case 'stored_v4':
            return storedV4(data);
        case 'stored_pieces':
            return withJson(data, storedPiecesVerdict);
        case 'look':
            return withJson(data, look);
        case 'replaced':
            return withJson(data, replaced);
        case 'ring':
            return withJson(data, ring);
        case 'past':
            return withJson(data, past);
    }
}

/*
 * The sealed `photo` value (src/drive/photo.ts). Starting with a printable byte, or empty: the value's own
 * text, a character a byte. Anything else is a body, cut or filled with zeros to its 131 bytes, sealed as a
 * writer would and opened. Nothing is skipped. Invariants: whatever the body says, it opens;
 * what was read seals and reads the same again; filling in nothing leaves every byte; the owner's key among
 * the ones before knows exactly the owner's own, and two keys what either does; and a content key too short is
 * refused whatever the value says.
 */
async function photo(data: Uint8Array): Promise<Verdict> {
    const cases = photoCases();
    const key = decode(cases.contentKey, 32);
    const ctx = { workspaceId: cases.workspaceId, objectId: cases.objectId };
    const owner = { userId: cases.userId, accountKey: decode(cases.accountKey, 32) };
    const [owners, others] = [await photoTagKey(owner), new Uint8Array(32).fill(7)];
    const open = async (value: string) => {
        const short = key.slice(1);
        const refused = (work: Promise<unknown>) =>
            work.then(
                () => false,
                () => true,
            );
        invariant(await refused(openPhoto(value, short, ctx, owner)), 'a short key is refused');
        invariant(
            await refused(photoTaggedBefore(value, short, ctx, [owners])),
            'a short key is refused',
        );
        const read = await openPhoto(value, key, ctx, owner);
        const byOwner = await photoTaggedBefore(value, key, ctx, [owners]);
        const byOther = await photoTaggedBefore(value, key, ctx, [others]);
        invariant(
            (await photoTaggedBefore(value, key, ctx, [others, owners])) === (byOwner || byOther),
            'two keys know what either does',
        );
        invariant(byOwner === (read.state === 'open' && read.own), 'known by its key');
        return read;
    };
    if (!data.length || data[0]! >= 0x20) {
        const text = Array.from(data, (byte) => String.fromCharCode(byte)).join('');
        const read = await open(text);
        return ok(read.state === 'open' ? { details: read.details, own: read.own } : read.state);
    }
    await sodium.ready;
    const body = new Uint8Array(PHOTO_BODY_BYTES);
    body.set(data.subarray(0, PHOTO_BODY_BYTES));
    const subkey = sodium.crypto_kdf_derive_from_key(32, 3, 'hushphot', key);
    const context = new TextEncoder().encode(
        JSON.stringify(['hushos/drive/photo', 1, ctx.workspaceId, ctx.objectId]),
    );
    const nonce = new Uint8Array(24);
    const sealed = await encryptKey(body, subkey, nonce, context);
    const value = `1.${encode(new Uint8Array([...nonce, ...sealed]))}`;
    const opened = await open(value);
    if (opened.state === 'later') return ok('later');
    invariant(opened.state === 'open', 'a sealed body opens');
    const again = await open(await sealPhoto(opened.details, key, ctx, null));
    invariant(
        isDeepStrictEqual(again, { ...opened, own: false }),
        'what was read seals and reads the same again',
    );
    const refilled = decode((await refillPhoto(value, UNKNOWN_PHOTO, key, ctx, null))!.slice(2));
    const kept = await decryptKey(refilled.subarray(24), subkey, refilled.subarray(0, 24), context);
    invariant(sameBytes(kept, body), 'a refill with nothing known changes nothing');
    return ok({ details: opened.details, own: opened.own });
}

/* A small file's one chunk, changed as the input says (`chunk` in targets.rs, where it is sealed and opened in pieces too). */
async function chunk(data: Uint8Array): Promise<Verdict> {
    if (data.length < 4) return refused;
    const size = (data[1]! | (data[2]! << 8)) % 4097;
    const suite = 2 + (data[0]! % 2);
    const padded = contentLength(suite, size, 0);
    const ctx = {
        suite,
        workspaceId: '11111111-1111-4111-8111-111111111111',
        objectId: '66666666-6666-4666-8666-666666666666',
        index: 0,
        chunkCount: 1,
        plaintextSize: size,
        thumbnailBytes: 0,
    };
    const [key, nonce] = [new Uint8Array(32).fill(7), new Uint8Array(16).fill(9)];
    const plain = new Uint8Array(padded);
    for (let at = 0; at < size; at++) plain[at] = at * 31;
    let sealed = await encryptChunk(plain, key, nonce, ctx);
    const stored = Buffer.from(sealed).toString('hex');
    for (let change = 0; change < 16 && 4 + change * 3 + 3 <= data.length; change++) {
        const [kind, low, high] = data.subarray(4 + change * 3);
        const at = (low! | (high! << 8)) % Math.max(1, sealed.length);
        if (kind! % 3 === 0 && sealed.length) sealed[at]! ^= 1 << (Math.floor(kind! / 3) % 8);
        else if (kind! % 3 === 1) sealed = sealed.slice(0, at);
        else sealed = new Uint8Array([...sealed, low!]);
    }
    let opened: Uint8Array;
    try {
        opened = await decryptChunk(sealed, key, nonce, ctx);
    } catch (error) {
        if (error instanceof CryptoError) return refused;
        throw error;
    }
    return ok({ bytes: Buffer.from(opened.subarray(0, size)).toString('hex'), stored });
}

const V4 = {
    workspaceId: '11111111-1111-4111-8111-111111111111',
    objectId: '66666666-6666-4666-8666-666666666666',
};
const hexOf = (bytes: Uint8Array) => Buffer.from(bytes).toString('hex');
/* What `work` gives, or null for a refusal. */
const orNull = <T>(work: Promise<T>) =>
    work.catch((error: unknown) => {
        if (error instanceof CryptoError) return null;
        throw error;
    });

/* A file of content suite 4, from its version record's bytes or a small one changed (`stored_v4` in targets.rs). */
async function storedV4(data: Uint8Array): Promise<Verdict> {
    if (data.length < 1) return refused;
    if (data[0]! % 2 === 0) {
        await sodium.ready;
        const ctx = {
            ...V4,
            nodeId: '22111111-1111-4111-8111-111111111111',
            versionId: '33111111-1111-4111-8111-111111111111',
        };
        const [key, nonce, body] = [
            new Uint8Array(32).fill(7),
            new Uint8Array(24),
            new Uint8Array(80),
        ];
        body.set(data.subarray(1, 81));
        const sealed = sodium.crypto_aead_xchacha20poly1305_ietf_encrypt(
            body,
            signedVersionContext(ctx),
            null,
            nonce,
            key,
        );
        const envelope = new Uint8Array([...nonce, ...sealed]);
        const record = await orNull(openSignedVersion(envelope, key, ctx));
        if (!record) return refused;
        return ok({
            key: hexOf(record.contentKey),
            size: record.plaintextSize,
            thumbnail: record.thumbnailBytes,
            hash: record.thumbnailHash && hexOf(record.thumbnailHash),
        });
    }
    if (data.length < 5) return refused;
    const plaintextSize = (data[1]! | (data[2]! << 8)) % 4097;
    const thumbnailBytes = data[4]!;
    const ctx = { ...V4, index: 0, chunkCount: 1, plaintextSize, thumbnailBytes };
    const [key, nonce] = [new Uint8Array(32).fill(7), new Uint8Array(16).fill(9)];
    const plain = new Uint8Array(signedContentLength(plaintextSize, thumbnailBytes));
    for (let at = 0; at < plaintextSize; at++) plain[at] = at * 31;
    let sealed = await encryptSignedChunk(plain, key, nonce, ctx);
    let thumbnailHash: Uint8Array | null = null;
    if (thumbnailBytes) {
        const webp = new Uint8Array(thumbnailBytes).fill(5);
        const made = await encryptSignedThumbnail(webp, key, nonce, { ...V4, plaintextSize });
        sealed = new Uint8Array([...sealed, ...made.sealed]);
        thumbnailHash = made.hash;
    }
    const stored = hexOf(sealed);
    const object = { objectId: V4.objectId, contentNonce: nonce, objectBytes: sealed.length };
    const list = await chunkHash(sealed);
    const hashes = await checkedHashes(object, list, await contentRoot(object, list));
    for (let change = 0; change < 16 && 5 + change * 3 + 3 <= data.length; change++) {
        const [kind, low, high] = data.subarray(5 + change * 3);
        const at = (low! | (high! << 8)) % Math.max(1, sealed.length);
        if (kind! % 3 === 0 && sealed.length) sealed[at]! ^= 1 << (Math.floor(kind! / 3) % 8);
        else if (kind! % 3 === 1) sealed = sealed.slice(0, at);
        else sealed = new Uint8Array([...sealed, low!]);
    }
    const opened = await orNull(decryptSignedChunk(sealed, hashes, key, nonce, ctx));
    invariant((opened !== null) === (hexOf(sealed) === stored), 'only the listed chunk opens');
    const version = { contentKey: key, plaintextSize, thumbnailBytes, thumbnailHash };
    const thumbnail = await orNull(decryptSignedThumbnail(sealed, version, nonce, V4));
    return ok({
        bytes: opened && hexOf(opened.subarray(0, plaintextSize)),
        thumbnail: thumbnail && hexOf(thumbnail),
        stored,
    });
}

/* How a server says it cut a stored file, and where bytes of it are (src/drive/stored-pieces.ts). */
async function storedPiecesVerdict(value: Doc): Promise<Verdict | undefined> {
    const whole = (number: unknown) => Number.isSafeInteger(number) && (number as number) >= 0;
    const { suite, plaintextSize, thumbnailBytes, pieces, asks } = value as Record<string, any>;
    if (![suite, plaintextSize, thumbnailBytes].every(whole)) return undefined;
    if (suite > 0xffffffff || thumbnailBytes > 0xffffffff) return undefined;
    if (!Array.isArray(pieces) || !Array.isArray(asks)) return undefined;
    const text = (piece: any) => typeof piece?.from === 'string' && typeof piece.bytes === 'string';
    if (!pieces.every(text)) return undefined;
    const found = <T>(work: () => T) => {
        try {
            return work();
        } catch (error) {
            if (error instanceof CryptoError) return null;
            throw error;
        }
    };
    const stored = found(() => storedPieces({ suite, plaintextSize, thumbnailBytes }, pieces));
    if (!stored) return refused;
    const out: unknown[] = [];
    for (const ask of asks) {
        if (ask?.thumbnail === true) out.push(found(() => stored.thumbnail()));
        else if (ask?.chunk !== undefined && ask?.chunk !== null) {
            if (!whole(ask.chunk)) return undefined;
            out.push(found(() => stored.chunk(ask.chunk)));
        } else {
            if (!whole(ask?.offset) || !whole(ask?.length)) return undefined;
            out.push(found(() => stored.plain(ask.offset, ask.length)));
        }
    }
    return ok(out);
}

/*
 * What a family folder keeps of its links (src/drive/add-links-document.ts), as any member could have
 * written it. Nothing is skipped. Invariant: what was read, written again, reads the same.
 */
function addLinksDocument(data: Uint8Array): Verdict {
    let text: string;
    try {
        text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data);
    } catch {
        return refused;
    }
    const links = readAddLinks(text);
    if (links === null) return refused;
    if (links === 'later') return ok('later');
    const written = JSON.stringify(writeAddLinks(links));
    invariant(isDeepStrictEqual(readAddLinks(written), links), 'written, it reads the same');
    return ok(written);
}

/* What a stranger's device says of a file it sends (src/drive/add-files.ts), whatever it says. Nothing is skipped. */
function dropDetails(data: Uint8Array): Verdict {
    try {
        return ok(readDetails(data));
    } catch {
        return refused;
    }
}

/* A link of the target's own, and one key sealed to it for every box: only what is inside is of interest. */
const DROPS = {
    workspaceId: '11111111-1111-4111-8111-111111111111',
    linkId: '22111111-1111-4111-8111-111111111111',
    dropId: '33111111-1111-4111-8111-111111111111',
    objectId: '44111111-1111-4111-8111-111111111111',
};
let sentTo: Promise<{ keys: AddFilesKeys; keyEnvelope: Uint8Array }> | undefined;
type AddFilesKeys = Awaited<ReturnType<typeof addFilesKeys>>;
const boundTo = (...fields: unknown[]) =>
    new TextEncoder().encode(JSON.stringify([...fields, ...Object.values(DROPS)]));
async function aLink() {
    const keys = await addFilesKeys(new Uint8Array(32).fill(7), DROPS.linkId);
    const recipient = {
        encryptionPublicKey: keys.publicKeys.subarray(0, 32),
        kemPublicKey: keys.publicKeys.subarray(32),
    };
    const keyEnvelope = await sealAnonymousV3(new Uint8Array(32).fill(7), recipient, {
        info: 'hushos/drive/request-drop/v1',
        fields: boundTo('hushos/drive/request-drop', 1, 'ml-kem-1024'),
        invalid: '',
        other: '',
    });
    return { keys, keyEnvelope };
}

/*
 * A sent file's box as whoever made the link opens it (src/drive/add-files.ts), as targets.rs has it: the suite
 * the server says, whether what follows is as long as it is (odd) or filled with spaces to a whole step, and what
 * the box holds, sealed to the link. `later` for what only a later version knows. Nothing is skipped.
 */
async function sentBox(data: Uint8Array): Promise<Verdict> {
    if (data.length < 2) return refused;
    const said = data.subarray(2);
    const length = data[1]! % 2 ? said.length : Math.ceil(said.length / 256) * 256;
    const plain = new Uint8Array(length).fill(0x20);
    plain.set(said);
    const { keys, keyEnvelope } = await (sentTo ??= aLink());
    const nonce = new Uint8Array(24);
    const bound = boundTo('hushos/drive/request-drop/body', 2);
    const sealed = await encryptKey(plain, new Uint8Array(32).fill(7), nonce, bound);
    const drop = { keyEnvelope, bodyEnvelope: new Uint8Array([...nonce, ...sealed]) };
    let opened;
    try {
        opened = await openDrop(drop, keys, DROPS, data[0]!);
    } catch (error) {
        if (error instanceof UnknownSuiteError) return ok('later');
        if (error instanceof UnopenedError) return refused;
        throw error;
    }
    const { file, details } = opened;
    invariant(file.suite === data[0] && length > 0 && length % 256 === 0, 'a box of ours');
    const [hash, root] = file.suite === 4 ? [file.record.thumbnailHash, file.root] : [null, null];
    invariant((hash !== null) === (file.suite === 4 && file.record.thumbnailBytes > 0), 'its hash');
    return ok({
        suite: file.suite,
        key: hexOf(file.record.contentKey),
        size: file.record.plaintextSize,
        thumbnail: file.record.thumbnailBytes,
        hash: hash && hexOf(hash),
        root: root && hexOf(root),
        details,
    });
}

/*
 * What is signed in version 2 around a key change (history.ts, signed-records.ts), as targets.rs has it: a document is
 * a shared case with its `op`. `list`: a list by the pair and the lattice half that come with it, which holds only as a
 * fixture signed it. `stored`: which version of a list a stored signature is over. `line`: a version's place on a list.
 * `mixed`: a version 2 record locked again in version 1, which says nothing of who wrote it unless it is bound.
 * `row`: a row outside a family folder, by a contact's pin, the links served with their keys and the answer about its
 * half.
 */
async function signedV2(value: Doc): Promise<Verdict | undefined> {
    const op = text(value, 'op');
    if (op === 'list') return signedList(value);
    if (op === 'mixed') return mixedRecord(value);
    if (op === 'row') return signedRow(value);
    if (op === 'stored') {
        const [stored, keyVersion] = [bytes(value, 'stored'), number(value, 'keyVersion')];
        if (!stored || keyVersion === undefined) return undefined;
        return either(
            () => listSignature(stored, keyVersion),
            (read) => {
                if (!read) return null;
                const whole = read.version === 1 ? stored.length : stored.length - 12;
                invariant(whole === 64, 'a list’s signature is of another length');
                invariant(
                    sameBytes(read.signature, stored.slice(-64)),
                    'a list’s signature isn’t the stored one',
                );
                return [read.version, encode(read.signature)];
            },
        );
    }
    const [version, listVersion] = [value.version, small(value, 'listVersion')];
    if (op !== 'line' || !isObject(version) || listVersion === undefined) return undefined;
    const line = all({
        versionId: text(version, 'versionId'),
        objectId: text(version, 'objectId'),
        contentSuite: small(version, 'contentSuite'),
        contentKeyEnvelope: bytes(version, 'contentKeyEnvelope'),
        bytes: storedBytes(version),
        signerId: optionalText(version, 'signer'),
        signature: nullable(version, 'signature', bytesOfText),
        rekeySignature: nullable(version, 'rekeySignature', bytesOfText),
    });
    if (!line) return undefined;
    return either(
        () => listedVersion(listVersion, line),
        (place) => {
            invariant(!place || place.length === 32, 'a line is of another length');
            return place && encode(place);
        },
    );
}
function storedBytes(value: Doc): StoredBytes | undefined {
    if (value.bytes === 'unread') return 'unread';
    return isObject(value.bytes) ? all({ root: text(value.bytes, 'root') }) : undefined;
}
/* A lattice half: none, not asked for, or one whose signature `read` finds. */
function halfOf(
    value: Doc,
    read: (proof: Doc) => Uint8Array | undefined,
): BatchProof | null | 'not asked' | undefined {
    const { proof } = value;
    if (proof === null) return null;
    if (proof === 'not asked') return proof;
    if (!isObject(proof)) return undefined;
    return all({
        signature: read(proof),
        count: small(proof, 'count'),
        index: small(proof, 'index'),
        path: bytes(proof, 'path'),
    });
}

async function signedRow(value: Doc): Promise<Verdict | undefined> {
    const { signed, answer, person, seen } = value;
    if (!isObject(signed) || (answer !== null && !isObject(answer))) return undefined;
    const kind = text(signed, 'record');
    if (kind !== 'metadata' && kind !== 'version') return undefined;
    const statement = { metadata: metadataStatementOf, version: versionStatementOf }[kind](
        signed.statement,
    );
    const [envelope, signature] = [bytes(signed, 'envelope'), bytes(value, 'signature')];
    const signer = optionalText(value, 'signer');
    const contentRoot = kind === 'version' ? optionalText(value, 'contentRoot') : null;
    // Version 1 is `record_integrity`'s.
    if (!statement || !envelope || !signature || !isLonger(signature) || signer === undefined)
        return undefined;
    if (contentRoot === undefined) return undefined;
    let halves: ServedHalves | null = null;
    if (answer) {
        const said = all({
            count: small(answer, 'count'),
            signature: versionTwoHalves()[number(answer, 'signature') ?? -1],
            index: small(answer, 'index'),
            path: text(answer, 'path'),
        });
        if (!said) return undefined;
        const { count, signature: over, index, path } = said;
        const id = halfIdOf(edHalf(signature));
        halves = {
            batches: [{ count, signature: over }],
            records: [{ id, batch: 0, index, path }],
        };
    }
    let known: Parameters<typeof versionTwoIntegrity>[1] = null;
    if (person !== null) {
        const of = isObject(person) && typeof seen === 'boolean' ? personKnown(person) : undefined;
        if (!of) return undefined;
        const keys = await keysOfPin(of.userId, of.pin, of);
        // Somebody else's pin says nothing of who signed it.
        if (signer?.toLowerCase() === of.userId)
            known = { writer: keys && pairsIn(of.userId, keys, seen as boolean) };
    }
    if (signer?.toLowerCase() === 'no account') return undefined;
    const row = {
        signed: recordOfRow(kind, statement, envelope, contentRoot),
        signerId: signer && signer.toLowerCase(),
        signature,
        proof: proofsIn(halves)(edHalf(signature)),
    };
    const said = await versionTwoIntegrity(row, known);
    if (!known || !answer)
        invariant(
            ['unchecked', 'newer-app', 'unknown-signer', 'bad-signature'].includes(said),
            'a writer is named without their keys or the half',
        );
    return ok(said);
}
/* Somebody this account has a pin of, with what is served of their keys. */
function personKnown(person: Doc) {
    const { pin, links } = person;
    if (!isObject(pin) || !Array.isArray(pin.replacedKeys) || !Array.isArray(links))
        return undefined;
    const replacedKeys = pin.replacedKeys.map((one) =>
        isObject(one)
            ? all({
                  keyVersion: number(one, 'keyVersion'),
                  signingPublicKey: text(one, 'signingPublicKey'),
                  mlDsaPublicKeyHash: text(one, 'mlDsaPublicKeyHash'),
              })
            : undefined,
    );
    const pinned = all({
        encryptionPublicKey: text(pin, 'encryptionPublicKey'),
        signingPublicKey: text(pin, 'signingPublicKey'),
        mlDsaPublicKeyHash: optionalText(pin, 'mlDsaPublicKeyHash'),
        kemPublicKeyHash: optionalText(pin, 'kemPublicKeyHash'),
        fingerprint: text(pin, 'fingerprint'),
    });
    const [keyVersion, userId] = [optionalNumber(pin, 'keyVersion'), text(person, 'userId')];
    const mlDsaPublicKey = optionalText(person, 'mlDsaPublicKey');
    if (!pinned || keyVersion === undefined || userId === undefined) return undefined;
    if (mlDsaPublicKey === undefined || replacedKeys.includes(undefined)) return undefined;
    return {
        userId: userId.toLowerCase(),
        pin: { ...pinned, keyVersion: keyVersion ?? undefined, replacedKeys } as SignerPin,
        mlDsaPublicKey,
        links: links as MemberLink[],
    };
}

async function signedList(value: Doc): Promise<Verdict | undefined> {
    const { list, keys: by } = value;
    if (!isObject(list) || !isObject(by)) return undefined;
    const { closes, signer: named } = list;
    if (!Array.isArray(closes) || !isObject(named)) return undefined;
    const key = closes[0] === 'key' ? bytesOfText(closes[1]) : undefined;
    const signer = all({ userId: text(named, 'userId'), keyVersion: number(named, 'keyVersion') });
    const writer = all({ userId: text(by, 'userId'), keyVersion: number(by, 'keyVersion') });
    const said = all({
        version: small(list, 'version'),
        workspaceId: text(list, 'workspaceId'),
        nodeId: text(list, 'nodeId'),
        closes: closes[0] === 'upgrade' ? ('upgrade' as const) : key && { key },
        signer,
    }) satisfies HistoryList | undefined;
    const pair = all({
        writer: writer && { kind: 'account' as const, ...writer },
        signingPublicKey: bytes(by, 'signingPublicKey'),
        mlDsaPublicKey: bytes(by, 'mlDsaPublicKey'),
    });
    const [listed, signature] = [bytes(value, 'listed'), bytes(value, 'signature')];
    const half = halfOf(value, (proof) => bytes(proof, 'signature'));
    if (!said || !pair || !listed || !signature || half === undefined) return undefined;
    const held = async (asked: typeof half) => {
        const found = await checkedHistoryListV2(said, listed, signature, asked, pair);
        return found instanceof Uint8Array ? encode(found) : found;
    };
    const [whole, byOne] = [await held(half), await held('not asked')];
    if (whole === 'unchecked') {
        invariant(half === null, 'a list is unchecked with all there was to ask');
        invariant(byOne !== null, 'a list is unchecked that nobody signed');
    } else if (whole !== null) {
        const signed = historyCases().listsV2.some((each: Json) => each.expected === whole);
        invariant(signed, 'a list held that nobody signed');
        invariant(whole === byOne, 'a list held by its lattice half alone');
    } else invariant(half !== null || byOne === null, 'a list without its half was refused');
    return ok(whole);
}

async function mixedRecord(value: Doc): Promise<Verdict | undefined> {
    const cases = filesV4Cases();
    const { row, trust } = value;
    if (!isObject(row) || !isObject(row.signed) || !isObject(row.origin)) return undefined;
    const { signed, origin } = row;
    // Null where it says so, and no case where it isn't there.
    const said = (of: Doc, name: string) =>
        of[name] === undefined ? undefined : nullable(of, name, bytesOfText);
    const envelope = bytes(signed, 'envelope');
    const parts = { metadata: metadataStatementOf, version: versionStatementOf };
    const record = text(signed, 'record');
    if (!envelope || (record !== 'metadata' && record !== 'version')) return undefined;
    const statement = parts[record](signed.statement);
    const stored = record === 'version' ? storedBytes(signed) : 'unread';
    if (!statement || !stored) return undefined;
    const half = halfOf(row, (proof) => {
        const at = cases.latticeSignatures[number(proof, 'signature') ?? -1];
        return at && decode(at);
    });
    const served = all({
        keyEpoch: number(row, 'keyEpoch'),
        signature: said(row, 'signature'),
        origin: all({
            envelope: bytes(origin, 'envelope'),
            signerId: optionalText(origin, 'signerId'),
            signature: bytes(origin, 'signature'),
            keyEnvelope: bytes(origin, 'keyEnvelope'),
        }),
        proof: half,
    });
    const nodeKey = said(value, 'nodeKey');
    if (!served || nodeKey === undefined) return undefined;
    const keys = (name: unknown) => {
        if (typeof name !== 'string' || !Object.hasOwn(cases.keys, name)) return undefined;
        const { writer, signingPublicKey, mlDsaPublicKey } = cases.keys[name];
        return {
            writer,
            signingPublicKey: decode(signingPublicKey),
            mlDsaPublicKey: decode(mlDsaPublicKey),
        };
    };
    const trusted = (of: unknown): TrustedWriter | null | undefined => {
        if (of === null) return null;
        if (!isObject(of) || !Array.isArray(of.retired) || typeof of.seen !== 'boolean')
            return undefined;
        const [current, retired] = [keys(of.current), of.retired.map(keys)];
        if (!current || retired.includes(undefined)) return undefined;
        return { current, retired: retired as TrustedWriter['retired'], seen: of.seen };
    };
    let by: Parameters<typeof mixedIntegrity>[2] = null;
    if (trust !== null) {
        if (!isObject(trust)) return undefined;
        const [rekeyer, writer] = [trusted(trust.rekeyer), trusted(trust.origin)];
        if (rekeyer === undefined || writer === undefined) return undefined;
        by = {
            rekeyer: rekeyer && {
                current: rekeyer.current.signingPublicKey,
                retired: rekeyer.retired.map((each) => each.signingPublicKey),
                seen: rekeyer.seen,
            },
            origin: writer,
        };
    }
    const locked = { record, statement, envelope, bytes: stored } as SignedRecord;
    const found = await mixedIntegrity({ ...served, signed: locked }, nodeKey, by);
    if (found.bound !== true)
        invariant(
            ['unchecked', 'newer-app', 'bad-signature'].includes(found.origin),
            'a writer is named for a record that isn’t bound to theirs',
        );
    if (!nodeKey || !by)
        invariant(
            ['unchecked', 'newer-app'].includes(found.rekeyer) && found.origin === found.rekeyer,
            'a verdict on nothing',
        );
    invariant(found.origin !== 'by-link', 'a link’s record is vouched for by nobody');
    return ok(found);
}

/*
 * The keys of a link that lets people edit (link-writer.ts), as targets.rs has it: the statement its maker
 * signs, a fixture's word served with other fields, a ticket checked by a fixture's keys, a family's record
 * opened in another place or with another entry on the list, and whether a signature counts.
 */
function linkWordOf(value: unknown): LinkWord | undefined {
    if (!isObject(value)) return undefined;
    return all({
        workspaceId: text(value, 'workspaceId'),
        linkId: text(value, 'linkId'),
        generation: number(value, 'generation'),
        nodeId: text(value, 'nodeId'),
        keyEpoch: number(value, 'keyEpoch'),
        granterUserId: text(value, 'granterUserId'),
        granterKeyVersion: number(value, 'granterKeyVersion'),
    });
}
async function linkWriterVerdict(value: Doc): Promise<Verdict | undefined> {
    const op = text(value, 'op');
    if (op === 'word') {
        const word = linkWordOf(value.word);
        const keys = all({
            signingPublicKey: bytes(value, 'signingPublicKey'),
            mlDsaPublicKey: bytes(value, 'mlDsaPublicKey'),
        });
        if (!word || !keys) return undefined;
        return either(() => linkWordStatement(word, keys), encode);
    }
    if (op === 'vouch') {
        const by = text(value, 'by');
        const word = linkWordOf(value.word);
        if ((by !== 'web' && by !== 'core') || !word) return undefined;
        const { at, word: said, ...link } = linkWriter(by);
        const keyVersion = said.granterKeyVersion;
        const served = {
            word,
            keys: {
                signingPublicKey: decode(link.signingPublicKey),
                mlDsaPublicKey: decode(link.mlDsaPublicKey),
            },
            signature: decode(said.signature),
        };
        const maker = {
            writer: { kind: 'account' as const, userId: at.userId.toLowerCase(), keyVersion },
            signingPublicKey: decode(said.signingPublicKey),
            mlDsaPublicKey: decode(said.mlDsaPublicKey),
        };
        const vouched = await vouchedByMaker(served, { current: maker, retired: [] });
        if (vouched) {
            const signedFor = { ...at, ...said };
            for (const [key, of] of Object.entries(word))
                invariant(
                    String(of).toLowerCase() ===
                        String(signedFor[key as keyof LinkWord]).toLowerCase(),
                    `a word vouched for another ${key} than it was signed for`,
                );
        }
        return ok(vouched !== null);
    }
    if (op === 'ticket') {
        const by = text(value, 'by');
        const at = all({
            workspaceId: text(value, 'workspaceId'),
            linkId: text(value, 'linkId'),
            generation: number(value, 'generation'),
        });
        const [challenge, ticket] = [bytes(value, 'challenge'), bytes(value, 'ticket')];
        if ((by !== 'web' && by !== 'core') || !at || !challenge || !ticket) return undefined;
        const link = linkWriter(by);
        const keys = {
            signingPublicKey: decode(link.signingPublicKey),
            mlDsaPublicKey: decode(link.mlDsaPublicKey),
        };
        return either(
            () => verifyLinkTicket(keys, at, challenge, ticket),
            (held) => {
                if (held) {
                    invariant(
                        encode(challenge) === link.challenge,
                        'a ticket held for another challenge',
                    );
                    for (const [key, of] of Object.entries(at))
                        invariant(
                            String(of).toLowerCase() ===
                                String(link.at[key as keyof typeof at]).toLowerCase(),
                            `a ticket held for another ${key} than it was signed for`,
                        );
                }
                return held;
            },
        );
    }
    if (op === 'family') {
        const by = text(value, 'by');
        const ctx = all({
            workspaceId: text(value, 'workspaceId'),
            linkId: text(value, 'linkId'),
            generation: number(value, 'generation'),
            groupId: text(value, 'groupId'),
            areaKeyVersion: number(value, 'areaKeyVersion'),
            nodeId: text(value, 'nodeId'),
        });
        const served = isObject(value.entry) ? value.entry : {};
        const entry = all({
            digest: text(served, 'digest'),
            nodeId: text(served, 'nodeId'),
            grantee: text(served, 'grantee'),
        });
        const envelope = bytes(value, 'record');
        if ((by !== 'web' && by !== 'core') || !ctx || !entry || !envelope) return undefined;
        const { at, family } = linkWriter(by);
        const said = await vouching(family.signed, entry);
        return either(
            () => openFamilyLinkRecord(envelope, decode(family.areaKey), ctx, said),
            (opened) => {
                invariant(encode(envelope) === family.record, 'another record than was sealed');
                const own = { ...at, ...family };
                for (const [key, of] of Object.entries(ctx))
                    invariant(
                        String(of).toLowerCase() ===
                            String(own[key as keyof typeof ctx]).toLowerCase(),
                        `a family’s record opened for another ${key} than it was sealed for`,
                    );
                const { nodeId, grantee } = family.signed;
                invariant(
                    isDeepStrictEqual(entry, { digest: family.signedDigest, nodeId, grantee }),
                    'a family’s record opened by an entry that isn’t its own',
                );
                return encode(opened.secret);
            },
        );
    }
    if (op !== 'trust' || !isObject(value.standing) || !isObject(value.place)) return undefined;
    const { standing, place } = value as { standing: Doc; place: Doc };
    const linked = isObject(place.linked) ? place.linked : null;
    const present =
        linked &&
        all({
            keyEpoch: number(linked, 'keyEpoch'),
            heldByEpoch: number(linked, 'heldByEpoch'),
        });
    const keyEpoch = number(standing, 'keyEpoch');
    const lastKeyEpoch = optionalNumber(standing, 'lastKeyEpoch');
    const epochs = [
        keyEpoch,
        lastKeyEpoch,
        linked && number(linked, 'keyEpoch'),
        linked && number(linked, 'heldByEpoch'),
    ];
    if (epochs.some((n) => n != null && !Number.isSafeInteger(n))) return undefined;
    const { listed } = standing;
    const isPast = typeof place.onClosedList === 'boolean';
    if (listed !== true && (listed === false ? lastKeyEpoch : keyEpoch) === undefined)
        return undefined;
    if (!isPast && !present && place.linked !== null) return undefined;
    const vouched = {
        keys: {
            writer: { kind: 'link', linkId: '', generation: 1 },
            signingPublicKey: new Uint8Array(0),
            mlDsaPublicKey: new Uint8Array(0),
        },
        standing:
            typeof listed !== 'boolean'
                ? { by: 'maker', keyEpoch }
                : { by: 'family', listed, lastKeyEpoch },
    } as VouchedLink;
    const at = isPast
        ? { under: 'past', onClosedList: place.onClosedList }
        : { under: 'present', linked: present };
    return ok(linkTrust(vouched, at as LinkRecordPlace) !== null);
}

/*
 * A photo index's bytes, before they are sealed (src/drive/photo-index.ts). An even first byte: what follows
 * is filled with zeros up to the next whole step, as an index is; an odd one: it is all there is. Nothing is
 * skipped. Invariant: what was read packs, and reads the same again.
 */
function photoIndex(data: Uint8Array): Verdict {
    if (!data.length) return refused;
    let body = data.slice(1);
    if (data[0]! % 2 === 0) {
        body = new Uint8Array(Math.ceil(body.length / PHOTO_INDEX_STEP) * PHOTO_INDEX_STEP);
        body.set(data.subarray(1));
    }
    const read = unpackPhotoIndex(body);
    if (!read) return refused;
    const all = (table: PhotoTable) =>
        Array.from({ length: table.count }, (_, slot) => photoAt(table, slot));
    const photos = all(read);
    const again = unpackPhotoIndex(packPhotoIndex(read, read.earlierKeys));
    invariant(
        again !== null &&
            again.earlierKeys === read.earlierKeys &&
            isDeepStrictEqual(all(again), photos),
        'packed, it reads the same',
    );
    const roles = ['live-still', 'live-video', 'raw', 'raw-jpeg'];
    return ok({
        earlierKeys: read.earlierKeys,
        photos: photos.map(
            ({ id, versionId, detailsVersion, kind, marks, taken, lengthMs, pair }) => ({
                id,
                versionId,
                detailsVersion,
                marks,
                lengthMs,
                video: kind === 'video',
                local: taken.state === 'local' || taken.state === 'local-no-offset',
                dated: taken.state !== 'unknown' && taken.state !== 'none',
                at: taken.at,
                pair:
                    'id' in pair
                        ? [
                              roles.indexOf(pair.state) + 2,
                              pair.id.replace(/^(.{8})(.{4})(.{4})(.{4})/, '$1-$2-$3-$4-'),
                          ]
                        : null,
            }),
        ),
    });
}

/*
 * The family write rules on any sequence of steps (area-ledger-testkit.ts):
 * every step's outcome, which the core's AreaLedger must match. Invariant:
 * every key envelope the ledger made opens, under the key its parent holds,
 * to the key the ledger handed back.
 */
async function areaLedger(value: Doc): Promise<Verdict | undefined> {
    const steps = readSteps(value.steps);
    if (!steps) return undefined;
    const { outcomes, made, violations } = await runSteps(steps);
    invariant(violations.length === 0, violations.join('; '));
    for (const envelope of made)
        if (envelope.parentKey)
            invariant(
                await opensAsMade(envelope),
                'a key envelope the ledger made opens to its key',
            );
    return { ok: true, out: { outcomes } };
}

/* A page as the core reads one (kept.rs): every field the judge uses, of its kind; others are passed over. */
const whole = (value: unknown) => Number.isSafeInteger(value) && (value as number) >= 0;
/* What the core's reader takes for a number it makes no rule of: the judge's own checks come after. */
const u64 = (value: unknown) =>
    Number.isInteger(value) && (value as number) >= 0 && (value as number) < 2 ** 64;
const isText = (value: unknown) => typeof value === 'string';
const maybe = (is: (value: unknown) => boolean) => (value: unknown) => value == null || is(value);
const every = (is: (value: unknown) => boolean) => (value: unknown) =>
    Array.isArray(value) && value.every(is);
const fields = (shape: Record<string, (value: unknown) => boolean>) => (value: unknown) =>
    isObject(value) && Object.entries(shape).every(([name, is]) => is(value[name]));
const isFlag = (value: unknown) => typeof value === 'boolean';
/* A mark a server from before it leaves out, and none sends as null. */
const isMark = (value: unknown) => value === undefined || isFlag(value);
const isPerson = fields({ id: isText });
const isKeptItem = fields({
    node: fields({
        id: isText,
        parentId: (value) => value === null || isText(value),
        keyEpoch: u64,
        parentKeyEpoch: u64,
        keyEnvelope: isText,
        prevKeyEnvelope: maybe(isText),
        prevKeyEpoch: maybe(u64),
        prevParentKeyEpoch: maybe(u64),
        metadataVersion: u64,
        metadataEnvelope: isText,
        metadataUnopened: isMark,
        metadataSigner: maybe(isPerson),
        trashedAt: maybe(isText),
        changeSeq: u64,
        envelopeSuite: (value) => whole(value) && (value as number) < 2 ** 32,
    }),
    needsNewKeys: isFlag,
    keys: every(
        fields({
            keyEpoch: u64,
            keyEnvelope: isText,
            parentId: isText,
            parentKeyEpoch: u64,
            replacedBy: maybe(isPerson),
        }),
    ),
    names: every(
        fields({
            keyEpoch: u64,
            metadataVersion: u64,
            metadataEnvelope: isText,
            unopened: isMark,
        }),
    ),
});
const isSteps = every(
    fields({
        nodeId: isText,
        keyEpoch: u64,
        keyEnvelope: isText,
        parentId: (value) => value === null || isText(value),
        parentKeyEpoch: u64,
        previous: isFlag,
    }),
);
const isKeptPage = fields({
    items: every(isKeptItem),
    above: every(isKeptItem),
    steps: isSteps,
    cut: isFlag,
});

const keyOf = (text: unknown) => {
    try {
        return typeof text === 'string' ? decode(text, 32) : undefined;
    } catch {
        return undefined;
    }
};

/* What a judge has beside the page, or nothing when it isn't in the cases' shape at all. */
function judgeInput(value: Doc): Omit<KeptInput, 'page'> | undefined {
    if (!Array.isArray(value.workspaceKeys) || !isText(value.workspaceId)) return undefined;
    const workspaceKeys: { version: number; key: Uint8Array }[] = [];
    for (const held of value.workspaceKeys) {
        const opened = isObject(held) ? keyOf(held.key) : undefined;
        if (!opened || !whole(held.version)) return undefined;
        workspaceKeys.push({ version: held.version, key: opened });
    }
    let family: KeptInput['family'] = null;
    if (value.family != null) {
        const topKey = isObject(value.family) ? keyOf(value.family.topKey) : undefined;
        if (!topKey || !whole((value.family as Doc).version)) return undefined;
        family = { version: (value.family as Doc).version as number, topKey };
    }
    if (value.tries != null && !(whole(value.tries) && (value.tries as number) < 2 ** 32))
        return undefined;
    return {
        workspaceId: value.workspaceId as string,
        workspaceKeys,
        family,
        ...(value.tries == null ? {} : { tries: value.tries as number }),
    };
}

/*
 * A page of kept keys and names (crates/hushos-core/fixtures/kept-cases.md), judged: the verdicts with
 * every key each item had, and what a repair would write with. Invariants as the core's target states.
 */
async function kept(value: Doc): Promise<Verdict | undefined> {
    const input = judgeInput(value);
    if (!input) return undefined;
    if (!isKeptPage(value.page)) return refused;
    const page = value.page as KeptInput['page'];
    return either(
        () => judgeKept({ ...input, page }),
        ({ verdicts, right, names, keys }) => {
            // An item named twice is read at the later one's epoch, as the core's `keys_had`.
            const epochs = new Map(page.items.map(({ node }) => [node.id, node.keyEpoch]));
            return verdicts.map((verdict, at) => {
                const had = (keys.get(keptRef(verdict.id, epochs.get(verdict.id)!)) ?? [])
                    .map((held) => encode(held.key))
                    .sort();
                if (verdict.do === 'confirm')
                    invariant(
                        had.length === 1 && !page.cut && !page.items[at]!.needsNewKeys,
                        'confirmed while another key may be needed',
                    );
                const put = right.get(verdict.id);
                invariant(!put || had.includes(encode(put.key)), 'put back a key it never had');
                return {
                    ...verdict,
                    keys: had,
                    right: put ? encode(put.key) : null,
                    named: names.get(verdict.id)?.name ?? null,
                };
            });
        },
    );
}

const isLookPage = (value: unknown) =>
    isKeptPage(value) &&
    fields({
        items: every(
            fields({
                node: fields({ origin: maybe(isText) }),
                versions: every(
                    fields({
                        id: isText,
                        objectId: isText,
                        contentSuite: (suite) => whole(suite) && (suite as number) < 2 ** 32,
                        contentKeyEnvelope: isText,
                        unopened: isMark,
                        origin: maybe(isText),
                    }),
                ),
                nameBefore: maybe(fields({ metadataVersion: u64, metadataEnvelope: isText })),
            }),
        ),
    })(value);

/*
 * What a key change does with items that failed in it (crates/hushos-core/fixtures/look-cases.md), and what
 * the next look may leave out. Invariants as the core's target states.
 */
async function look(value: Doc): Promise<Verdict | undefined> {
    const input = judgeInput(value);
    if (!input || !(value.known == null || Array.isArray(value.known))) return undefined;
    const known: NonNullable<LookInput['known']>[number][] = [];
    for (const folder of (value.known ?? []) as unknown[]) {
        if (!isObject(folder) || !Array.isArray(folder.keys)) return undefined;
        const keys = folder.keys.map(keyOf);
        const { nodeId, keyEpoch } = folder;
        if (!isText(nodeId) || !whole(keyEpoch) || !isFlag(folder.whole)) return undefined;
        if (keys.some((key) => !key)) return undefined;
        known.push({
            nodeId: nodeId as string,
            keyEpoch: keyEpoch as number,
            keys: keys as Uint8Array[],
            whole: folder.whole as boolean,
        });
    }
    if (!isLookPage(value.page)) return refused;
    const page = value.page as LookInput['page'];
    return either(
        () => judgeLook({ ...input, page, known }),
        ({ looks, folders }) => {
            for (const verdict of looks)
                invariant(
                    verdict.do !== 'freeze' || !verdict.sure || !page.cut,
                    'certain of what a page that was cut short left out',
                );
            return {
                looks,
                folders: folders.map(({ nodeId, keyEpoch, keys, whole: all }) => ({
                    nodeId,
                    keyEpoch,
                    whole: all,
                    keys: keys.length,
                })),
            };
        },
    );
}

const isBytes = (value: unknown) => {
    try {
        return value === '' || (isText(value) && decode(value as string).length > 0);
    } catch {
        return false;
    }
};
const isKeyId = (value: unknown) =>
    !!value && isBytes(value) && decode(value as string).length === 16;
const isU32 = (value: unknown) => whole(value) && (value as number) < 2 ** 32;
const isRow = fields({
    objectId: isText,
    contentSuite: isU32,
    contentKeyEnvelope: isText,
    signer: maybe((by) => isText(by) || isPerson(by)),
    signature: maybe(isText),
    rekey: maybe(fields({ signature: isText })),
});
/* Its bytes in our letters, none of them left out. */
const isReadable = (value: unknown) => {
    const row = value as Doc;
    const { signature } = (row.rekey ?? {}) as Doc;
    return (
        !!row.contentKeyEnvelope &&
        isBytes(row.contentKeyEnvelope) &&
        (row.signature == null || (!!row.signature && isBytes(row.signature))) &&
        (row.rekey == null || (!!signature && isBytes(signature)))
    );
};
const isVersion = (value: unknown) =>
    fields({ id: isText })(value) && isRow(value) && isReadable(value);
const isPastPage = fields({
    entries: every(
        fields({
            keyId: isText,
            keyEnvelope: maybe(isText),
            keyEpoch: u64,
            ofEpoch: maybe(u64),
            waits: isFlag,
            listed: isText,
            signerId: isText,
            signerKeyVersion: u64,
            signature: isText,
            rest: maybe(isText),
        }),
    ),
    kept: every(fields({ keyId: isText, keyEnvelope: isText, keyEpoch: u64, since: isMark })),
    versions: every(fields({ id: isText, keyId: maybe(isText) })),
});
/* A page the core refuses whole for what is in it, where this twin's validator would (the server's own answers). */
function isPastRead(past: JudgedCase['past']) {
    const said = (value: unknown) => !!value && isBytes(value);
    return (
        past.entries.every(
            (entry) =>
                isKeyId(entry.keyId) &&
                (!entry.keyEnvelope || isBytes(entry.keyEnvelope)) &&
                whole(entry.keyEpoch) &&
                (entry.ofEpoch == null || whole(entry.ofEpoch)) &&
                whole(entry.signerKeyVersion) &&
                isBytes(entry.listed) &&
                said(entry.signature) &&
                isBytes(entry.rest ?? ''),
        ) &&
        past.kept.every(
            (each) => isKeyId(each.keyId) && said(each.keyEnvelope) && whole(each.keyEpoch),
        ) &&
        past.versions.every(
            (version) => isReadable(version) && (version.keyId == null || isKeyId(version.keyId)),
        )
    );
}
/* As the case test and the core's reader have it: what the server leaves out is null. */
const pastOf = (past: JudgedCase['past']): JudgedCase['past'] => ({
    entries: past.entries.map((entry) => ({
        ...entry,
        keyEnvelope: entry.keyEnvelope || null,
        ofEpoch: entry.ofEpoch ?? null,
        rest: entry.rest ?? null,
    })),
    kept: past.kept,
    versions: past.versions.map((version) => ({
        ...versionOf(version),
        keyId: version.keyId ?? null,
    })),
});
/*
 * The same for an item of a page, whose past keys are read only once nothing is waited for before them (`judge` in
 * replaced.ts and in the core): what isn't readable refuses the page there, and counts until then.
 */
function readWhenAsked(past: JudgedCase['past']): JudgedCase['past'] {
    const read = pastOf(past);
    if (isPastRead(past)) return read;
    const refuse = () => {
        throw new CryptoError('Invalid past keys.');
    };
    return { ...read, entries: Object.assign(read.entries, { [Symbol.iterator]: refuse }) };
}
function versionOf<T extends { signer: string | null; signature: string | null }>(version: T): T {
    const by: unknown = version.signer;
    const signer = isObject(by) ? (by.id as string) : version.signer;
    return { ...version, signer: signer ?? null, signature: version.signature ?? null };
}
const isAt = fields({ workspaceId: isText, nodeId: isText });
const isHeld = fields({ key: (key) => !!keyOf(key), epoch: whole });
const isSigners = every(
    (each) =>
        fields({ userId: isText })(each) &&
        ((each as Doc).unchecked === true ||
            fields({ keys: every((key) => !!keyOf(key)), linksLoaded: isFlag })(each)),
);
const isNamed = maybe(fields({ id: isBytes, epoch: whole }));
/* An object whose keys are the names of keys. */
const byName = (is: (value: unknown) => boolean) => (value: unknown) =>
    isObject(value) && Object.entries(value).every(([id, each]) => isKeyId(id) && is(each));

const isRingCase = (value: Doc) => {
    const { history, back } = value as { history: Doc | null; back: Doc | null };
    const entry = fields({
        keyId: isBytes,
        keyEnvelope: maybe(isBytes),
        keyEpoch: whole,
        ofEpoch: maybe(whole),
        closed: maybe(
            fields({
                listed: isBytes,
                signerId: isText,
                signerKeyVersion: whole,
                signature: (signature) => !!signature && isBytes(signature),
            }),
        ),
    });
    const open = fields({ keyId: isBytes, count: whole, digest: isBytes, listed: maybe(isBytes) });
    return (
        isAt(value) &&
        (history == null ||
            fields({ entries: every(entry), open: every(open), unnamed: every(isVersion) })(
                history,
            )) &&
        fields({
            kind: (kind) => kind === 'file' || kind === 'folder',
            leave: every(isVersion),
            keys: every(isHeld),
            keyEpoch: whole,
            fresh: (key) => !!keyOf(key),
            targetEpoch: whole,
            signer: fields({
                userId: isText,
                keyVersion: whole,
                signingSeed: (seed) => !!keyOf(seed),
            }),
            signers: isSigners,
            goesBack: isFlag,
        })(value) &&
        (back == null ||
            (fields({
                versions: every(isVersion),
                keys: byName(isHeld),
                entries: byName(
                    fields({
                        key: (key) => !!keyOf(key),
                        list: maybe(isBytes),
                        upgrade: maybe(isBytes),
                        reserved: maybe(isBytes),
                    }),
                ),
                sign: byName(fields({ count: whole, digest: isBytes })),
                names: (names) => isObject(names) && Object.values(names).every(isNamed),
            })(back) &&
                Object.keys(back.names as Doc).every((id) =>
                    (back.versions as Doc[]).some((version) => version.id === id),
                )))
    );
};
/* As the core reads an object: by name. */
const inNameOrder = <T>(of: Record<string, T>) =>
    Object.fromEntries(
        Object.entries(of).sort(([a], [b]) => Buffer.compare(Buffer.from(a), Buffer.from(b))),
    );

/*
 * A file's past keys in its key change (crates/hushos-core/fixtures/past-cases.md, `rings`). Invariants as the core's
 * target states.
 */
async function ring(value: Doc): Promise<Verdict | undefined> {
    if (!isRingCase(value)) return undefined;
    const input = value as unknown as RingCase;
    if (!input.keys.length) return refused;
    const isThere = (envelope: string | null) =>
        envelope ? { keyEnvelope: envelope } : { keyEnvelope: null };
    const history = input.history && {
        entries: input.history.entries.map((entry) => ({
            ...entry,
            ...isThere(entry.keyEnvelope),
            ofEpoch: entry.ofEpoch ?? null,
            closed: entry.closed ?? null,
        })),
        open: input.history.open.map((open) => ({ ...open, listed: open.listed ?? null })),
        unnamed: input.history.unnamed.map(versionOf),
    };
    const back = input.back && {
        versions: input.back.versions.map(versionOf),
        keys: inNameOrder(input.back.keys),
        entries: inNameOrder(input.back.entries),
        sign: inNameOrder(input.back.sign),
        names: inNameOrder(input.back.names),
    };
    return either(
        () => ringCase({ ...input, history, back, leave: input.leave.map(versionOf) }),
        (made) => {
            const ids = made.entries.map(({ keyId }) => keyId);
            invariant(new Set(ids).size === ids.length, 'a past key twice');
            invariant(
                (history?.entries ?? []).every(({ keyId }) => ids.includes(keyId)),
                'a past key left out',
            );
            return made;
        },
    );
}

/*
 * What a manager's device puts right of a file's past keys (past-cases.md, `judged`), and with a `version`, what a
 * reader finds that one under (`versions`). Invariants as the core's target states.
 */
async function past(value: Doc): Promise<Verdict | undefined> {
    if (!isAt(value) || !isSigners(value.signers)) return undefined;
    if (value.version != null) {
        const served = isObject(value.version) ? value.version.pastKey : null;
        const isServed = fields({
            keyId: isBytes,
            keyEnvelope: maybe(isBytes),
            keyEpoch: whole,
            ofEpoch: maybe(whole),
            listed: isBytes,
            signerId: isText,
            signerKeyVersion: whole,
            signature: isBytes,
        });
        if (!isServed(served) || !isVersion(value.version)) return undefined;
        if (value.presentKey != null && !keyOf(value.presentKey)) return undefined;
        const input = value as unknown as VersionCase;
        const { pastKey } = input.version;
        const version = {
            ...versionOf(input.version),
            pastKey: {
                ...pastKey,
                keyEnvelope: pastKey.keyEnvelope || null,
                ofEpoch: pastKey.ofEpoch ?? null,
            },
        };
        return either(
            () => versionCase({ ...input, presentKey: input.presentKey ?? null, version }),
            (found) => {
                invariant(
                    !found || found.listed === 'unchecked' || !!found.key,
                    'told without a key',
                );
                return found;
            },
        );
    }
    if (!isPastPage(value.past) || !every(isText)(value.here)) return undefined;
    if (!(value.past as JudgedCase['past']).versions.every((version) => isRow(version)))
        return undefined;
    if (!every((key) => !!keyOf(key))(value.present) || !every(isHeld)(value.had)) return undefined;
    if (!isFlag(value.missing)) return undefined;
    const input = value as unknown as JudgedCase;
    if (!isPastRead(input.past)) return refused;
    return either(
        () => judgedCase({ ...input, past: pastOf(input.past) }),
        (found) => {
            invariant(
                !found.repair || found.wait === null || found.wait === 'unnamed',
                'written from half a view',
            );
            const ids = input.past.entries.map(({ keyId }) => keyId);
            invariant(
                Object.keys({ ...found.repair?.entries, ...found.repair?.sign }).every((id) =>
                    ids.includes(id),
                ),
                'put right a key it doesn’t have',
            );
            return found;
        },
    );
}

const isReplacedPage = (value: unknown) =>
    isKeptPage(value) &&
    fields({
        replacedSteps: isSteps,
        items: every(
            fields({
                versions: every(
                    (version) =>
                        isRow(version) &&
                        fields({ id: isText, unopened: isMark, earlier: isMark })(version),
                ),
                past: maybe(isPastPage),
                replaced: fields({
                    keys: every(
                        fields({
                            keyEpoch: u64,
                            keyEnvelope: isText,
                            parentId: isText,
                            parentKeyEpoch: u64,
                        }),
                    ),
                    parts: every(
                        fields({
                            metadataVersion: maybe(u64),
                            versionId: maybe(isText),
                            keyEpoch: u64,
                            envelope: isText,
                            // As the cases have them, or as the server does.
                            replacedBy: every((by) => isText(by) || isPerson(by)),
                        }),
                    ),
                }),
            }),
        ),
    })(value);

/*
 * What a manager's device makes of what a key change's batch replaced
 * (crates/hushos-core/fixtures/replaced-cases.md): the verdicts, what is asked with the keys of what is
 * held, and what follows from every answer. Invariants as the core's target states.
 */
async function replaced(value: Doc): Promise<Verdict | undefined> {
    const input = judgeInput(value);
    if (!input || !(value.changing == null || isFlag(value.changing))) return undefined;
    if (!(value.signers == null || isSigners(value.signers))) return undefined;
    if (!isReplacedPage(value.page)) return refused;
    const signers = (value.signers ?? []) as JudgedCase['signers'];
    const here = Array.isArray(value.here) ? value.here : [];
    const sent = value.page as ReplacedInput['page'];
    /* The versions the server only names, from beside them. */
    const pasts = sent.items.map(({ past, versions }) => {
        const rows = past?.versions.flatMap((version) => {
            const row = versions.find(({ id }) => id === version.id);
            return row ? [{ ...row, id: version.id, keyId: version.keyId }] : [];
        });
        return past ? { ...past, versions: rows! as JudgedCase['past']['versions'] } : null;
    });
    const page: ReplacedInput['page'] = {
        ...sent,
        items: sent.items.map((item, index) => ({
            ...item,
            past: pasts[index] && readWhenAsked(pasts[index]),
            replaced: {
                ...item.replaced,
                parts: item.replaced.parts.map((part) => ({
                    ...part,
                    metadataVersion: part.metadataVersion ?? null,
                    versionId: part.versionId ?? null,
                    replacedBy: part.replacedBy.map((by: string | { id: string }) =>
                        typeof by === 'string' ? by : by.id,
                    ),
                })),
            },
        })),
    };
    const files = ['present', 'kept', 'neither', 'unreachable', 'signed'] as const;
    const names = [
        [false, false, false],
        [false, true, false],
        [true, false, false],
        [true, true, false],
        [false, true, true],
    ] as const;
    return either(
        () =>
            judgeReplaced({
                ...input,
                page,
                changing: value.changing === true,
                checked: (nodeId, entry) =>
                    checkedBy({ workspaceId: input.workspaceId, nodeId }, signers)(entry),
                here: (userId) => here.includes(userId),
            }),
        ({ verdicts, asks, held }) => ({
            verdicts,
            asks: asks.map((ask) => {
                const had = held.get(ask.id)!;
                const settled = files.flatMap((file) =>
                    names.map(([attested, holds, unsure]) => {
                        const verdict = settleReplaced(ask, {
                            name: { attested, holds, unsure },
                            versions: Object.fromEntries(ask.versions.map(({ id }) => [id, file])),
                        });
                        invariant(
                            verdict.do === 'wait' || !ask.versions.length || file !== 'unreachable',
                            'decided of a file that wasn’t asked',
                        );
                        if (verdict.do === 'put-back') {
                            invariant(
                                verdict.versions.every((id) =>
                                    ask.versions.some((version) => version.id === id),
                                ),
                                'put back a record nothing was asked of',
                            );
                            invariant(
                                verdict.name === null || !attested,
                                'put back a name over its writer’s own',
                            );
                            invariant(
                                verdict.name === null || !unsure,
                                'put back a name nobody can tell of',
                            );
                        }
                        return verdict;
                    }),
                );
                return {
                    ask,
                    keys: {
                        key: had.key && encode(had.key),
                        name: had.name && encode(had.name.key),
                        versions: Object.fromEntries(
                            [...had.versions].map(([id, { key }]) => [id, encode(key)]),
                        ),
                    },
                    settled,
                };
            }),
        }),
    );
}

/*
 * An outbox entry's JSON (`entry`, any value) read for the roster-call
 * family, kept under `id`, with the admin's pin of an admission's person and
 * the committed head's roster digests (the core's outbox_entry kind).
 */
function outboxEntryKind(value: Doc): Verdict | undefined {
    if (value.entry === undefined) return undefined;
    // The pin by its key commitment (`keys`); seeds from before name it `fingerprint`.
    let pin: { userId: string; keys: string } | null = null;
    if (value.pin !== undefined && value.pin !== null) {
        if (!isObject(value.pin)) return undefined;
        const userId = text(value.pin, 'userId');
        const keys = text(value.pin, 'keys') ?? text(value.pin, 'fingerprint');
        if (userId === undefined || keys === undefined) return undefined;
        pin = { userId, keys };
    }
    const id = optionalText(value, 'id');
    if (id === undefined) return undefined;
    let head: string[] | null = null;
    if (value.head !== undefined && value.head !== null) {
        if (!Array.isArray(value.head) || !value.head.every((at) => typeof at === 'string'))
            return undefined;
        head = value.head as string[];
    }
    const read = readOutboxEntry(value.entry, coreRosterCalls().family.groupId, pin, {
        ...(id === null ? {} : { id }),
        head,
    });
    if (read === null) return ok({ status: 'lost' });
    if (read.status === 'hold')
        return ok({ status: 'hold', route: read.route, reason: read.reason });
    if (read.status === 'landed' || read.status === 'superseded')
        return ok({ status: read.status, route: read.route });
    const kept = (value.entry as Doc).body;
    if (typeof kept === 'string')
        invariant(read.body === kept, 'a resend of other bytes than the ones kept');
    return ok({ status: 'send', route: read.route });
}

/* The admin's join code over the core's roster-call family (the core's member_join_code kind). */
async function memberJoinCodeKind(value: Doc): Promise<Verdict | undefined> {
    const doc = coreRosterCalls();
    const who = number(value, 'who');
    if (who === undefined || who < 1 || who > 6) return undefined;
    let keys: number | null = null;
    if (value.keys !== undefined && value.keys !== null) {
        const at = unsigned(value.keys);
        if (at === undefined || at < 1 || at > 5) return undefined;
        keys = at;
    }
    const picks = value.rosters;
    if (!Array.isArray(picks) || picks.length > 16) return undefined;
    const rosters = [];
    for (const pick of picks) {
        const at = unsigned(pick);
        if (at === undefined || at > 7) return undefined;
        rosters.push(at === 7 ? JUNK : doc.family.rosters[at]);
    }
    const filed: [number, number][] = who <= 5 && keys !== null ? [[who, keys]] : [];
    const outcome = (await joinCodeWith(
        await committedSession(doc, filed),
        doc,
        who,
        rosters,
    )) as Json;
    if (outcome.status === 'code') {
        invariant(outcome.rosterVersion >= 1 && outcome.rosterVersion <= 7, 'a code past the head');
        invariant(keys === who, 'a code for keys someone else pinned');
    }
    if (outcome.status === 'refused') return refused;
    return ok(outcome);
}

const ROSTER_CALL_KINDS = ['admit', 'grant', 'take', 'handover', 'stepDown'];
const SERVED_FIELDS = [
    'encryptionPublicKey',
    'signingPublicKey',
    'mlDsaPublicKey',
    'kemPublicKey',
    'keysSignature',
];

/* One roster call by person 1 of the roster-call family (the core's roster_call kind). */
async function rosterCallKind(value: Doc): Promise<Verdict | undefined> {
    const op = value.op;
    if (!isObject(op)) return undefined;
    const kind = text(op, 'kind');
    if (kind === undefined || !ROSTER_CALL_KINDS.includes(kind)) return undefined;
    const person = (key: string) => {
        const n = number(op, key);
        return n !== undefined && n >= 1 && n <= 5 ? n : undefined;
    };
    const clean: Json = { kind };
    if (kind !== 'stepDown') {
        const who = person('who');
        if (who === undefined) return undefined;
        clean.who = who;
    }
    if (kind === 'admit') {
        const roles = op.roles;
        if (!Array.isArray(roles) || roles.length > 3) return undefined;
        if (!roles.every((role) => ['members', 'billing', 'guardian'].includes(role as string)))
            return undefined;
        clean.roles = roles;
        if (op.served !== undefined && op.served !== null) {
            if (!isObject(op.served)) return undefined;
            for (const [key, field] of Object.entries(op.served)) {
                const fits =
                    key === 'keyVersion'
                        ? unsigned(field) !== undefined
                        : SERVED_FIELDS.includes(key) && typeof field === 'string';
                if (!fits) return undefined;
            }
            clean.served = op.served;
        }
    }
    const result = await runRosterCall(clean);
    if ('refused' in result) return refused;
    const doc = { family: familyJson(await rosterFamily()) };
    return ok(await rosterVerdict(doc, result.route, result.body));
}

/* One removal, key replacement or folder deletion by person 1 (the core's removal_call kind). */
async function removalCallKind(value: Doc): Promise<Verdict | undefined> {
    const op = value.op;
    if (!isObject(op)) return undefined;
    const kind = text(op, 'kind');
    const person = (n: unknown) => {
        const at = unsigned(n);
        return at !== undefined && at >= 1 && at <= 5 ? at : undefined;
    };
    const area = (n: unknown) => {
        const at = unsigned(n);
        return at !== undefined && at <= 2 ? at : undefined;
    };
    const clean: Json = { kind };
    switch (kind) {
        case 'remove': {
            const who = person(op.who);
            if (who === undefined) return undefined;
            clean.who = who;
            break;
        }
        case 'markLeft': {
            if (!Array.isArray(op.who) || op.who.length === 0 || op.who.length > 3)
                return undefined;
            const who = op.who.map(person);
            if (who.some((n) => n === undefined)) return undefined;
            clean.who = who;
            break;
        }
        case 'rotate':
        case 'retire': {
            const at = area(op.area);
            if (at === undefined) return undefined;
            clean.area = at;
            break;
        }
        // A new folder (route 21) under a plain name: letters, digits and inner spaces, 1 to 40.
        // Its folders are always open (no `noArea`): what the fixtures prove of it.
        case 'create': {
            const folder = text(op, 'folder');
            if (
                folder === undefined ||
                !/^[A-Za-z0-9 ]{1,40}$/.test(folder) ||
                folder.trim() !== folder ||
                (op.noArea !== undefined && op.noArea !== null)
            )
                return undefined;
            clean.folder = folder;
            break;
        }
        default:
            return undefined;
    }
    if (op.rotate !== undefined && op.rotate !== null) {
        if (!Array.isArray(op.rotate) || op.rotate.length > 4) return undefined;
        if (kind !== 'remove' && kind !== 'markLeft') return undefined;
        const rotate = op.rotate.map(area);
        if (rotate.some((n) => n === undefined)) return undefined;
        clean.rotate = rotate;
    }
    if (op.noArea !== undefined && op.noArea !== null) {
        if (typeof op.noArea !== 'boolean') return undefined;
        clean.noArea = op.noArea;
    }
    const result = await removalRun(clean);
    if ('refused' in result) return refused;
    const doc = { family: familyJson(await rosterFamily()) };
    return ok({
        verdict: await removalVerdict(doc, result.route, result.body),
        replaced: result.replaced,
    });
}

/* Route 25's previous envelope of a family folder's root (the core's previous_root kind). */
async function previousRootKind(value: Doc): Promise<Verdict | undefined> {
    const area = unsigned(value.area);
    if (area === undefined || area > 2) return undefined;
    const envelope = text(value, 'envelope');
    if (envelope === undefined || !['none', 'previous', 'node', 'junk'].includes(envelope))
        return undefined;
    const spec: Json = { area, envelope };
    if (value.prevParentKeyEpoch !== undefined && value.prevParentKeyEpoch !== null) {
        const at = unsigned(value.prevParentKeyEpoch);
        if (at === undefined || at > 1000) return undefined;
        spec.prevParentKeyEpoch = at;
    }
    const outcome = await previousRootRun(spec, await previousEnvelope(spec));
    return outcome.status === 'refused' ? refused : ok(outcome);
}

/* A manager's device over time (the core's roster_call_session kind). */
async function rosterCallSessionKind(value: Doc): Promise<Verdict | undefined> {
    const steps = value.steps;
    if (!Array.isArray(steps) || steps.length > 12) return undefined;
    const clean = steps.map((step) => rosterSessionStep(step as Json));
    if (clean.some((step) => step === null)) return undefined;
    return ok(await sessionRun(clean as Json[]));
}

/*
 * Text both JSON parsers read alike (the core's settings_fits): numbers of at
 * most 200 digits with an exponent of at most two, at most 64 brackets
 * (escaped lone surrogates are repaired alike before parsing).
 */
export function settingsFits(text: string) {
    const numberOk = (token: string) => {
        const at = token.search(/[eE]/);
        const mantissa = at < 0 ? token : token.slice(0, at);
        const exponent = at < 0 ? '' : token.slice(at + 1);
        return (
            (mantissa.match(/[0-9]/g) ?? []).length <= 200 &&
            (exponent.match(/[0-9]/g) ?? []).length <= 2
        );
    };
    let [inString, escape, brackets, token] = [false, false, 0, ''];
    for (const c of text) {
        if (inString) {
            if (escape) escape = false;
            else if (c === '\\') escape = true;
            else if (c === '"') inString = false;
            continue;
        }
        if (/[0-9]/.test(c) || '+-.eE'.includes(c)) {
            token += c;
            continue;
        }
        if (!numberOk(token)) return false;
        token = '';
        if (c === '"') inString = true;
        else if (c === '{' || c === '[') brackets++;
    }
    return numberOk(token) && brackets <= 64;
}

const PROBE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/* A settings document's plaintext read as the worker reads it, probed for contact pins, group pins and family check records (the core's settings kind). */
async function settingsKind(value: Doc): Promise<Verdict | undefined> {
    const text = value.text;
    const users = stringsOf(value, 'users');
    const groups = stringsOf(value, 'groups');
    if (typeof text !== 'string' || !users || !groups) return undefined;
    if (users.length > 8 || groups.length > 8 || new TextEncoder().encode(text).length > 65_536)
        return undefined;
    // Probes are account and family ids as the apps hold them: canonical lowercase UUIDs.
    if (![...users, ...groups].every((id) => PROBE_ID.test(id))) return undefined;
    if (!settingsFits(text)) return undefined;
    let settings;
    try {
        settings = readSettingsDocument(new TextEncoder().encode(text));
    } catch (error) {
        if (error instanceof CryptoError) return refused;
        throw error;
    }
    const account = '00000000-0000-4000-8000-000000000000';
    const marks = settingsMarks(null, account, settings);
    const contacts: Json = {};
    for (const user of users) {
        const pin: Json = contactPinOf(marks, account, user);
        if (!pin) {
            contacts[user] = null;
            continue;
        }
        const str = (v: unknown) => (typeof v === 'string' ? v : null);
        const keys = [
            str(pin.encryptionPublicKey),
            str(pin.signingPublicKey),
            str(pin.mlDsaPublicKeyHash),
            str(pin.kemPublicKeyHash),
        ];
        const wordsChecked = pin.trustedVia === undefined || pin.trustedVia === null;
        const checked =
            wordsChecked &&
            keys.every((key) => key !== null) &&
            typeof pin.fingerprint === 'string' &&
            (await pinVerified(pin));
        invariant(
            pin.userId.toLowerCase() === user.toLowerCase(),
            'a pin found under another person',
        );
        contacts[user] = { userId: pin.userId, keys, fingerprint: str(pin.fingerprint), checked };
    }
    const groupVerdicts: Json = {};
    for (const group of groups) {
        const raw = settingsPinOf(marks, group);
        if (raw === null) {
            groupVerdicts[group] = null;
            continue;
        }
        try {
            groupVerdicts[group] = { pin: checkGroupPin(group, raw) };
        } catch (error) {
            if (!(error instanceof CryptoError)) throw error;
            groupVerdicts[group] = { refused: true };
        }
    }
    // Each family's check record as acceptance would hold it: none, a mark, a pair mark, or refused.
    const checks: Json = {};
    for (const group of groups) {
        const check = familyCheckOf(marks, group);
        if (!check.checked) checks[group] = null;
        else if (check.pairMarks.length === 0) checks[group] = { pairMark: null };
        else
            try {
                checks[group] = { pairMark: checkPairMark(check.pairMarks[0]!) };
            } catch (error) {
                if (!(error instanceof CryptoError)) throw error;
                checks[group] = { refused: true };
            }
    }
    return ok({ status: 'read', contacts, groups: groupVerdicts, checks });
}

/* A family folder of the roster-call family opened by person 2 (the core's area_open kind). */
async function areaOpenKind(value: Doc): Promise<Verdict | undefined> {
    const area = text(value, 'area');
    if (area === undefined || !['A1', 'A2', 'A3', 'foreign'].includes(area)) return undefined;
    const served = number(value, 'served');
    if (served === undefined || served < 1 || served > 4) return undefined;
    let grant: Json = null;
    if (value.grant !== undefined && value.grant !== null) {
        if (!isObject(value.grant) || !Array.isArray(value.grant.key)) return undefined;
        const key = value.grant.key as unknown[];
        const index = unsigned(key[0]);
        const version = unsigned(key[1]);
        if (key.length !== 2 || (index !== 0 && index !== 2) || version === undefined)
            return undefined;
        if (version < 1 || version > 2 || (index === 0 && version !== 1)) return undefined;
        const granterKey = value.grant.granterKey;
        if (granterKey !== undefined && granterKey !== null && typeof granterKey !== 'boolean')
            return undefined;
        grant = { key: [index, version], granterKey: granterKey ?? true };
    }
    let selfGrant: Json = null;
    if (value.selfGrant !== undefined && value.selfGrant !== null) {
        const own = value.selfGrant;
        if (!isObject(own)) return undefined;
        const fields = {
            version: small(own, 'version'),
            workspaceId: text(own, 'workspaceId'),
            keyVersion: number(own, 'keyVersion'),
            workspaceKeyVersion: number(own, 'workspaceKeyVersion'),
            wrappingSalt: text(own, 'wrappingSalt'),
            wrappingNonce: text(own, 'wrappingNonce'),
            encryptedKey: text(own, 'encryptedKey'),
        };
        if (Object.values(fields).some((field) => field === undefined)) return undefined;
        selfGrant = fields;
    }
    const { outcome, stored } = await runArea({ area, served, grant }, selfGrant);
    if ('refused' in outcome) return refused;
    const latest = area === 'A3' ? 2 : 1;
    if (outcome.from === 'self-grant') {
        const v = selfGrant.workspaceKeyVersion as number;
        invariant(
            v >= latest && v >= served && v <= latest,
            'a self-grant taken off the latest version',
        );
    }
    if (stored) {
        invariant(outcome.from === 'grant', 'a self-grant made from a self-grant');
        invariant(
            stored.workspaceKeyVersion === latest && served === latest,
            'a self-grant of a key not current',
        );
    }
    return ok(outcome);
}

/*
 * A pair code (docs/optional-verification.md 3.4): with `rosterDigest`, as
 * pairCodeOf works it out over any `rosterDigest`, `groupKey`,
 * `groupKeyVersion`, `userId` and `otherUserId`; else as person `me` (1 to 5)
 * of the roster-call family works it out with person `other` over the
 * family's chain, holding the keys of person `as` (`me` when absent).
 * Invariants: two equal ids are refused; the code is the same with the ids
 * swapped (over the chain: the same code and roster when the other person
 * works it out); a device holding keys other than its own entry's gets no
 * code.
 */
async function pairCodeKind(value: Doc): Promise<Verdict | undefined> {
    if (value.rosterDigest !== undefined) {
        const rosterDigest = text(value, 'rosterDigest');
        const groupKey = groupKeyOf(value.groupKey);
        const groupKeyVersion = number(value, 'groupKeyVersion');
        const userId = text(value, 'userId');
        const otherUserId = text(value, 'otherUserId');
        if (
            rosterDigest === undefined ||
            !groupKey ||
            groupKeyVersion === undefined ||
            userId === undefined ||
            otherUserId === undefined
        )
            return undefined;
        return either(
            () => pairCodeOf(rosterDigest, groupKey, groupKeyVersion, userId, otherUserId),
            async (code) => {
                invariant(userId !== otherUserId, 'a pair code of one member with themselves');
                const swapped = await pairCodeOf(
                    rosterDigest,
                    groupKey,
                    groupKeyVersion,
                    otherUserId,
                    userId,
                );
                invariant(isDeepStrictEqual(code, swapped), 'a pair code that hangs on the order');
                return code;
            },
        );
    }
    const person = (key: string) => {
        const n = unsigned(key === 'as' && value.as === undefined ? value.me : value[key]);
        return n !== undefined && n >= 1 && n <= 5 ? n : undefined;
    };
    const spec = { me: person('me'), other: person('other'), as: person('as') };
    if (Object.values(spec).includes(undefined)) return undefined;
    const doc = coreRosterCalls();
    const outcome = await pairRunOver(doc, spec);
    if (outcome.status === 'refused') return refused;
    invariant(spec.me !== spec.other, 'a pair code of one member with themselves');
    if (spec.as !== spec.me)
        invariant(outcome.status !== 'code', 'a pair code over keys this device does not hold');
    if (outcome.status === 'code' && spec.as === spec.me) {
        const theirs = await pairRunOver(doc, { me: spec.other, other: spec.me, as: spec.other });
        invariant(
            theirs.status === 'code' &&
                theirs.rosterVersion === outcome.rosterVersion &&
                isDeepStrictEqual(theirs.code, outcome.code),
            'two members shown different pair codes',
        );
    }
    return ok(outcome);
}

/*
 * Any JSON `record`, sealed as person 2's joins record of the join family
 * through the fixtures-only sealer and read back by an acceptance joining
 * over `served` (`history`, `through`), settings none, no guard: the
 * outcome, which the core must match. Invariants: only a record of this
 * family at version 3 or 4 joins, with a join mark or (at 4) a first-use pin;
 * a first use joins only over the roster and first keys its pin names, at or
 * above its roster, and is never reported checked; a join mark always is.
 */
async function joinsRecordKind(value: Doc): Promise<Verdict | undefined> {
    const base = coreJoin().joinPreviews;
    const record = value.record;
    const served = value.served;
    if (record === undefined || !isObject(served)) return undefined;
    const history = text(served, 'history');
    const through = number(served, 'through');
    if (history === undefined || !SESSION_HISTORIES.includes(history) || through === undefined)
        return undefined;
    const rosters = base.histories[history].rosters as Json[];
    if (through < 1 || through > rosters.length) return undefined;
    const where = { history, through, cut: null };
    const run = await runSession(base, {
        name: 'fuzz',
        settings: 'none',
        steps: [{ op: 'accept', record: 'value', value: record, served: where }],
    });
    const outcome = run.outcomes[0]!;
    if (outcome.status === 'refused') return refused;
    if (outcome.status === 'accepted') {
        invariant(
            isObject(record) && (record.v === 3 || record.v === 4) && record.groupId === GROUP,
            'a joins record of no version or family joined',
        );
        const first = record.v === 4 && isObject(record.firstUse) ? record.firstUse : null;
        if (first) {
            invariant(!('joinMark' in record), 'a record with a join mark and a first use joined');
            invariant(outcome.checked === null, 'a first use reported checked');
            const at = first.rosterVersion as number;
            invariant(outcome.rosterVersion >= at, 'a first use joined short of its pin');
            invariant(
                first.keyVersion === sessionKeyVersion(base.histories[history], at),
                'a first use joined under another key than its pin’s roster is under',
            );
            invariant(
                (await rosterDigest(decode(rosters[at - 1]!.statement))) === first.rosterDigest &&
                    base.histories[history].firstKeys.ed25519PublicKey ===
                        first.firstEd25519PublicKey,
                'a first use joined over another history than its pin’s',
            );
        } else invariant(outcome.checked !== null, 'a join mark joined unchecked');
    }
    return ok(outcome);
}
