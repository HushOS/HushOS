import { CryptoError } from '../primitives/errors';
import {
    digestOf,
    encodeStatement,
    integer,
    oneOf,
    parseStatement,
    requireCanonical,
    uuid,
} from '../primitives/canonical';
import { copyOf, decode, encode } from '../primitives/keys';
import {
    decodeMlDsaPublicKey,
    isKemPublicKey,
    signIdentity,
    verifyIdentitySignature,
} from '../primitives/identity-signatures';
import {
    digest,
    hybridKeysCopy,
    withSigningKeys,
    type HybridSigningKey,
} from '../primitives/signatures';
import { deepFreeze, requireAccepted } from '../trust/accepted';
import type { AcceptedRosters } from './group-trust';
import { parseRoster, rosterDigest, rosterEntry, type Roster } from './groups';
import { maySharePolicy } from './policies';

/*
 * Sharing from family folders (docs/family-sharing-design.md 2-4).
 *
 * A share or link made in a family folder carries a record its granter
 * signed (hybrid, under their identity), naming the member list under which
 * the family's sharing policy let them share. Each family folder keeps a
 * sealed workspace document, `family-shares`, listing the digest of every
 * live record, each version signed by its writer. A key change carries a
 * share or link forward only when its record verifies and its digest is on
 * the newest list (carryShares): the server alone can add neither. The Rust
 * core (crates/hushos-core/src/groups/family_shares.rs) makes and accepts the
 * same bytes, pinned by the shared fixtures.
 */

export const FAMILY_SHARES_DOCUMENT = 'family-shares';
const RECORD_DOMAIN = 'hushos/group/share';
const LIST_DOMAIN = 'hushos/group/family-shares';
const LINK_GRANTEE = /^link:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;
/*
 * The most records one folder's list may hold: entries of about 140 bytes,
 * about 760 KB as the document's base64url statement, inside a document's 1 MiB.
 */
export const MAX_FAMILY_SHARES = 4096;

export type ShareRole = 'viewer' | 'editor';
const ROLES: readonly ShareRole[] = ['editor', 'viewer'];

/*
 * ["hushos/group/share",1,groupId,workspaceId,nodeId,grantee,granteeKeyDigest,
 *  role,granterUserId,granterKeyVersion,rosterVersion]
 * grantee: the grantee's user id, or `link:<linkId>` for a link. A user's
 * granteeKeyDigest is granteeKeysDigest of the keys the share is sealed to;
 * that of a link with role `editor` is linkKeysDigest (link-writer.ts) of the
 * keys it writes with; and a link with role `viewer` has none, "".
 */
export type ShareRecord = {
    groupId: string;
    workspaceId: string;
    nodeId: string;
    grantee: string;
    granteeKeyDigest: string;
    role: ShareRole;
    granterUserId: string;
    granterKeyVersion: number;
    rosterVersion: number;
};
/* A record as the server stores and serves it beside its share or link, base64url. */
export type SignedShareRecord = {
    statement: string;
    signature: string;
    /* The granter's ML-DSA key when they signed: its digest must be their entry's on the named roster. */
    granterMlDsaPublicKey: string;
};

export function linkGrantee(linkId: string) {
    return `link:${uuid(linkId, 'link id')}`;
}

export function shareRecordStatement(record: ShareRecord) {
    const link = typeof record.grantee === 'string' && LINK_GRANTEE.test(record.grantee);
    if (!link) uuid(record.grantee, 'grantee');
    const role = oneOf(record.role, ROLES, 'share role');
    // A view link has no keys of its own to name; one that edits signs with some, and names them.
    const keyless = link && role === 'viewer';
    if (keyless && record.granteeKeyDigest !== '') throw new CryptoError('Invalid share record.');
    return encodeStatement([
        RECORD_DOMAIN,
        1,
        uuid(record.groupId, 'group id'),
        uuid(record.workspaceId, 'workspace id'),
        uuid(record.nodeId, 'node id'),
        record.grantee,
        keyless ? '' : digestOf(record.granteeKeyDigest, 'grantee key digest'),
        role,
        uuid(record.granterUserId, 'user id'),
        integer(record.granterKeyVersion, 'key version'),
        integer(record.rosterVersion, 'roster version'),
    ]);
}

export function parseShareRecord(statement: Uint8Array): ShareRecord {
    const parts = parseStatement(statement, 'share record');
    if (parts.length !== 11 || parts[0] !== RECORD_DOMAIN || parts[1] !== 1)
        throw new CryptoError('Invalid share record.');
    const record = {
        groupId: parts[2],
        workspaceId: parts[3],
        nodeId: parts[4],
        grantee: parts[5],
        granteeKeyDigest: parts[6],
        role: parts[7],
        granterUserId: parts[8],
        granterKeyVersion: parts[9],
        rosterVersion: parts[10],
    } as ShareRecord;
    requireCanonical(statement, shareRecordStatement(record), 'share record');
    return record;
}

/* The two keys a share is sealed to. */
export type GranteeKeys = { encryptionPublicKey: Uint8Array; kemPublicKey: Uint8Array };
const granteeKeysCopy = (keys: GranteeKeys): GranteeKeys => ({
    encryptionPublicKey: copyOf(keys.encryptionPublicKey),
    kemPublicKey: copyOf(keys.kemPublicKey),
});

/* SHA-256(X25519 key (32) || ML-KEM key), base64url: the keys a share is sealed to, of either identity version. */
export async function granteeKeysDigest(keys: GranteeKeys) {
    if (keys.encryptionPublicKey.length !== 32 || !isKemPublicKey(keys.kemPublicKey))
        throw new CryptoError('Invalid grantee keys.');
    const bytes = new Uint8Array(32 + keys.kemPublicKey.length);
    bytes.set(keys.encryptionPublicKey);
    bytes.set(keys.kemPublicKey, 32);
    return digest(bytes);
}

/* SHA-256 of a record's statement, base64url: what the list holds. */
export async function shareRecordDigest(statement: Uint8Array) {
    return digest(statement);
}

/*
 * A record signed by its granter, checked first as every reader will check
 * it at the chain's head: the granter active there, allowed by the family's
 * sharing policy, signing with the keys and key version their entry names.
 * So a member never signs a record the family would not carry.
 */
export async function signShareRecord(
    chain: AcceptedRosters,
    record: Omit<ShareRecord, 'groupId' | 'rosterVersion' | 'granterKeyVersion'>,
    signer: HybridSigningKey,
    signerMlDsaPublicKey: Uint8Array,
): Promise<SignedShareRecord> {
    requireAccepted(chain);
    const entry = rosterEntry(chain.roster, record.granterUserId);
    if (!maySharePolicy(chain.roster, entry, { active: true }))
        throw new CryptoError(SHARING_NOT_ALLOWED);
    const full: ShareRecord = {
        ...record,
        groupId: chain.groupId,
        granterKeyVersion: entry!.keyVersion,
        rosterVersion: chain.roster.rosterVersion,
    };
    const statement = shareRecordStatement(full);
    const granterMlDsaPublicKey = encode(signerMlDsaPublicKey);
    const signed = {
        statement: encode(statement),
        signature: encode(await signIdentity(statement, signer)),
        granterMlDsaPublicKey,
    };
    // Under the very keys the entry names, or nothing is sent.
    if (!(await signedUnder(chain.roster, full.granterUserId, statement, signed)))
        throw new CryptoError('These are not your keys on the family’s member list.');
    return signed;
}

export const SHARING_NOT_ALLOWED = 'Your family’s managers haven’t turned on sharing for you.';

/* Whether `signed` is `userId`'s hybrid signature over `statement` under their entry on `roster`. */
async function signedUnder(
    roster: Roster,
    userId: string,
    statement: Uint8Array,
    signed: { signature: string; mlDsaPublicKey?: string; granterMlDsaPublicKey?: string },
) {
    const entry = rosterEntry(roster, userId);
    if (!entry) return false;
    try {
        const mlDsa = decodeMlDsaPublicKey(
            signed.granterMlDsaPublicKey ?? signed.mlDsaPublicKey ?? '',
        );
        const signature = decode(signed.signature);
        return (
            (await digest(mlDsa)) === entry.mlDsaPublicKeyDigest &&
            (await verifyIdentitySignature(statement, signature, {
                signingPublicKey: decode(entry.signingPublicKey, 32),
                mlDsaPublicKey: mlDsa,
            }))
        );
    } catch {
        return false;
    }
}

/*
 * The rosters a check needs, by version, from statements the server served:
 * each kept only if its digest is the chain's at its version, so the server
 * can serve no member list the family did not sign. Each is frozen, as the
 * chain's own is: what a check reads of one is the same before and after an
 * await.
 */
export async function rostersOnChain(chain: AcceptedRosters, served: readonly string[]) {
    requireAccepted(chain);
    const out = new Map<number, Roster>();
    const statements = [...served];
    for (const bytes of statements) {
        let statement: Uint8Array;
        let roster: Roster;
        try {
            statement = decode(bytes);
            roster = parseRoster(statement);
        } catch {
            continue;
        }
        if (
            roster.groupId === chain.groupId &&
            chain.rosterDigests[roster.rosterVersion - 1] === (await rosterDigest(statement))
        )
            out.set(roster.rosterVersion, deepFreeze(roster));
    }
    // The head is always the chain's own.
    out.set(chain.roster.rosterVersion, chain.roster);
    return out;
}

/* Why a record does not verify, or what it says. */
export type RecordVerdict =
    | { ok: true; record: ShareRecord; digest: string }
    | { ok: false; reason: 'invalid' | 'other-item' | 'no-roster' | 'not-allowed' | 'keys' };

/*
 * Whether a served record vouches for a share or link (design 2): its
 * statement canonical and naming this family, item and grantee; the roster
 * it names on the chain (`rosters`, from rostersOnChain); the granter
 * active and allowed to share on it, at the key version their entry names;
 * the signature theirs under that entry; and, for a user, the keys the share
 * is sealed to the ones it names. A link's record has to be of the kind the
 * link is served as: `linkKeys`, the digest of the keys one that edits writes
 * with (linkKeysDigest in link-writer.ts), and none for a view link.
 */
export async function verifyShareRecord(input: {
    chain: AcceptedRosters;
    rosters: ReadonlyMap<number, Roster>;
    signed: SignedShareRecord;
    expect: {
        workspaceId: string;
        nodeId: string;
        grantee: string;
        granteeKeys: GranteeKeys | null;
        linkKeys?: string | null;
    };
}): Promise<RecordVerdict> {
    requireAccepted(input.chain);
    let statement: Uint8Array;
    let record: ShareRecord;
    try {
        statement = decode(input.signed.statement);
        record = parseShareRecord(statement);
    } catch {
        return { ok: false, reason: 'invalid' };
    }
    // The keys are looked at after an await: as they are now.
    const expect = {
        ...input.expect,
        granteeKeys: input.expect.granteeKeys && granteeKeysCopy(input.expect.granteeKeys),
    };
    if (
        record.groupId !== input.chain.groupId ||
        record.workspaceId !== expect.workspaceId ||
        record.nodeId !== expect.nodeId ||
        record.grantee !== expect.grantee
    )
        return { ok: false, reason: 'other-item' };
    const roster = input.rosters.get(record.rosterVersion);
    if (!roster) return { ok: false, reason: 'no-roster' };
    const entry = rosterEntry(roster, record.granterUserId);
    if (
        !maySharePolicy(roster, entry, { active: true }) ||
        entry!.keyVersion !== record.granterKeyVersion
    )
        return { ok: false, reason: 'not-allowed' };
    if (!(await signedUnder(roster, record.granterUserId, statement, input.signed)))
        return { ok: false, reason: 'invalid' };
    if (!record.grantee.startsWith('link:')) {
        if (!expect.granteeKeys) return { ok: false, reason: 'keys' };
        let named: string;
        try {
            named = await granteeKeysDigest(expect.granteeKeys);
        } catch {
            return { ok: false, reason: 'keys' };
        }
        if (named !== record.granteeKeyDigest) return { ok: false, reason: 'keys' };
    } else if (record.granteeKeyDigest !== (expect.linkKeys ?? ''))
        return { ok: false, reason: 'keys' };
    return { ok: true, record, digest: await shareRecordDigest(statement) };
}

/*
 * The recipient's check of a family share (design 5, as built): someone
 * outside the family holds no member list, so the record is checked against
 * the sharer's identity as the recipient already trusts it (a pin, or one it
 * pins on first sight), not against the family's: its statement canonical,
 * naming this item, this recipient and one of their own identities' keys,
 * made by that sharer, and signed by them. What it vouches for is who shared
 * the item with them and to which keys, whoever sealed it last (a key change
 * seals it again under a manager's keys). It learns nothing more of the
 * family than the record says.
 */
export async function checkRecordAsGrantee(input: {
    signed: SignedShareRecord;
    sharer: { userId: string; signingPublicKey: Uint8Array; mlDsaPublicKey: Uint8Array };
    workspaceId: string;
    nodeId: string;
    granteeUserId: string;
    /* Every identity of the recipient's that a share may be sealed to. */
    granteeKeys: readonly GranteeKeys[];
}) {
    let statement: Uint8Array;
    let record: ShareRecord;
    let signature: Uint8Array;
    try {
        statement = decode(input.signed.statement);
        record = parseShareRecord(statement);
        signature = decode(input.signed.signature);
    } catch {
        return false;
    }
    if (
        record.workspaceId !== input.workspaceId ||
        record.nodeId !== input.nodeId ||
        record.grantee !== input.granteeUserId ||
        record.granterUserId !== input.sharer.userId
    )
        return false;
    const sharer = hybridKeysCopy(input.sharer);
    let named = false;
    for (const keys of input.granteeKeys.map(granteeKeysCopy)) {
        try {
            if ((await granteeKeysDigest(keys)) === record.granteeKeyDigest) named = true;
        } catch {
            // Keys of another shape name nothing.
        }
    }
    if (!named) return false;
    try {
        return await verifyIdentitySignature(statement, signature, sharer);
    } catch {
        return false;
    }
}

/* The list (design 3) ------------------------------------------------------ */

/*
 * ["hushos/group/family-shares",1,groupId,workspaceId,listVersion,
 *  previousDigest,writerUserId,writerKeyVersion,rosterVersion,entries]
 * entries = [[recordDigest,addedAt,nodeId,grantee],...], sorted by digest,
 * each digest once: each live record, the list version that added it, and the
 * item and recipient (a user id, or `link:<linkId>`) it is for. A key change
 * carries a record only where its own item and recipient are the entry's, so
 * a share is taken off the list by its item and recipient alone, whatever
 * statement the server serves for it. previousDigest is the digest
 * of the version before's statement, "" at version 1 and only then.
 */
export type FamilySharesList = {
    groupId: string;
    workspaceId: string;
    listVersion: number;
    previousDigest: string;
    writerUserId: string;
    writerKeyVersion: number;
    rosterVersion: number;
    entries: FamilyShareEntry[];
};
/* One live share or link on the list. */
export type FamilyShareEntry = { digest: string; addedAt: number; nodeId: string; grantee: string };
/*
 * What a writer asks for: a record and the item and recipient it is for. `addedAt` as read for one
 * that stays; left out (or 0) for one listed now, which gets the version it goes on at.
 */
export type FamilyListEntry = Omit<FamilyShareEntry, 'addedAt'> & { addedAt?: number };
/*
 * What an end, or a share made in place of others, takes off the list: the entries of its item and
 * recipient, only the record `digest` where it names one, and only those added up to the version
 * `addedAt` where it names one, never the record `except`. One listed later stays, whoever listed
 * it, also for the very same record: sharing again lists it at a new version. With no `addedAt` it
 * is closed at the first version read for it, by whoever keeps it. One at version 0 takes nothing
 * off: a look its device still owes the list, `look` its name and `from` the version of the list's
 * document it was owed for, where it was for one being sent (@hushos/drive). `sent`: when the share or
 * end it is for went out, while nobody knows how that ended.
 */
export type FamilyEnd = {
    nodeId: string;
    grantee: string;
    digest?: string;
    addedAt?: number;
    except?: string;
    look?: string;
    from?: number;
    sent?: number;
};
export function endsFamilyEntry(end: FamilyEnd, entry: FamilyListEntry) {
    if (end.nodeId !== entry.nodeId || end.grantee !== entry.grantee) return false;
    if (end.except === entry.digest) return false;
    if (end.digest !== undefined && end.digest !== entry.digest) return false;
    // An entry whose version isn't one stays, unless the end asks for none.
    return (
        end.addedAt === undefined || (isListVersion(entry.addedAt) && entry.addedAt <= end.addedAt)
    );
}
/* Ends or entries by the item and recipient they are for. */
type FamilyPair = { nodeId: string; grantee: string };
export const pairOf = (at: FamilyPair) => `${at.nodeId}|${at.grantee}`;
export function byPair<T extends FamilyPair>(rows: readonly T[]) {
    const pairs = new Map<string, T[]>();
    for (const at of rows) {
        const same = pairs.get(pairOf(at));
        if (same) same.push(at);
        else pairs.set(pairOf(at), [at]);
    }
    return pairs;
}
/* The entries that `ends` take off, each looked for among the ends of its own item and recipient only. */
export function endedEntries<T extends FamilyListEntry>(
    ends: readonly FamilyEnd[],
    entries: readonly T[],
): T[] {
    const owed = byPair(ends);
    return entries.filter((at) => owed.get(pairOf(at))?.some((end) => endsFamilyEntry(end, at)));
}
export const isListVersion = (value: unknown): value is number =>
    Number.isSafeInteger(value) && (value as number) >= 1;

/* A recipient as the list names one: a user id, or `link:<linkId>`. */
function granteeOf(value: unknown) {
    if (typeof value === 'string' && LINK_GRANTEE.test(value)) return value;
    return uuid(value, 'grantee');
}
/* The document as sealed (kind `family-shares`): the statement, its writer's signature and ML-DSA key. */
export type FamilySharesDocument = {
    format: 1;
    statement: string;
    signature: string;
    mlDsaPublicKey: string;
};

export function familySharesStatement(list: FamilySharesList) {
    const version = integer(list.listVersion, 'list version');
    if ((version === 1) !== (list.previousDigest === ''))
        throw new CryptoError('Invalid family share list.');
    if (!Array.isArray(list.entries) || list.entries.length > MAX_FAMILY_SHARES)
        throw new CryptoError('Invalid family share list.');
    const entries = list.entries.map((entry) => {
        const at = integer(entry?.addedAt, 'list version');
        if (at > version) throw new CryptoError('Invalid family share list.');
        return [
            digestOf(entry.digest, 'record digest'),
            at,
            uuid(entry.nodeId, 'node id'),
            granteeOf(entry.grantee),
        ] as const;
    });
    for (let index = 1; index < entries.length; index++)
        if (!(entries[index - 1]![0] < entries[index]![0]))
            throw new CryptoError('Invalid family share list.');
    return encodeStatement([
        LIST_DOMAIN,
        1,
        uuid(list.groupId, 'group id'),
        uuid(list.workspaceId, 'workspace id'),
        version,
        version === 1 ? '' : digestOf(list.previousDigest, 'list digest'),
        uuid(list.writerUserId, 'user id'),
        integer(list.writerKeyVersion, 'key version'),
        integer(list.rosterVersion, 'roster version'),
        entries,
    ]);
}

export function parseFamilyShares(statement: Uint8Array): FamilySharesList {
    const parts = parseStatement(statement, 'family share list');
    if (
        parts.length !== 10 ||
        parts[0] !== LIST_DOMAIN ||
        parts[1] !== 1 ||
        !Array.isArray(parts[9])
    )
        throw new CryptoError('Invalid family share list.');
    const list = {
        groupId: parts[2],
        workspaceId: parts[3],
        listVersion: parts[4],
        previousDigest: parts[5],
        writerUserId: parts[6],
        writerKeyVersion: parts[7],
        rosterVersion: parts[8],
        entries: (parts[9] as unknown[]).map((row) => {
            if (!Array.isArray(row) || row.length !== 4)
                throw new CryptoError('Invalid family share list.');
            return { digest: row[0], addedAt: row[1], nodeId: row[2], grantee: row[3] };
        }),
    } as FamilySharesList;
    requireCanonical(statement, familySharesStatement(list), 'family share list');
    return list;
}

/*
 * A verified list, with its statement's digest (the next version's previousDigest) and the number
 * of the document it was opened as: what the envelope is sealed to, so nobody without the folder's
 * key gives a list another, and the server adds one at every write of it. Left out only where no
 * document was opened (the key-change rules on their own).
 */
export type VerifiedFamilyShares = {
    list: FamilySharesList;
    digest: string;
    documentVersion?: number;
};

/*
 * The list a sealed document holds, verified: canonical, for this family and
 * folder, written by a member active on the roster it names (on the chain),
 * at their entry's key version, and signed by them under that entry.
 */
export async function verifyFamilyShares(input: {
    chain: AcceptedRosters;
    rosters: ReadonlyMap<number, Roster>;
    workspaceId: string;
    document: unknown;
    /* The number it was opened under, never the one the server names beside it. */
    documentVersion?: number;
}): Promise<VerifiedFamilyShares> {
    requireAccepted(input.chain);
    const bad = () => new CryptoError('This folder’s list of shares could not be checked.');
    const document = input.document as FamilySharesDocument;
    if (
        typeof document !== 'object' ||
        document === null ||
        document.format !== 1 ||
        typeof document.statement !== 'string' ||
        typeof document.signature !== 'string' ||
        typeof document.mlDsaPublicKey !== 'string'
    )
        throw bad();
    let statement: Uint8Array;
    let list: FamilySharesList;
    try {
        statement = decode(document.statement);
        list = parseFamilyShares(statement);
    } catch {
        throw bad();
    }
    if (list.groupId !== input.chain.groupId || list.workspaceId !== input.workspaceId) throw bad();
    const { documentVersion } = input;
    const roster = input.rosters.get(list.rosterVersion);
    const entry = roster ? rosterEntry(roster, list.writerUserId) : undefined;
    if (
        !roster ||
        entry?.status !== 'active' ||
        entry.keyVersion !== list.writerKeyVersion ||
        !(await signedUnder(roster, list.writerUserId, statement, document))
    )
        throw bad();
    return {
        list,
        digest: await digest(statement),
        ...(documentVersion === undefined
            ? {}
            : { documentVersion: integer(documentVersion, 'document version') }),
    };
}

/*
 * The list's next version by `writer`, signed: `entries` as the caller wants
 * them, each digest once (the same one twice for different items or
 * recipients is refused): one that names the version `current` has it at
 * keeps it, and any other is listed now, at this version, following `current` (null for the first). Signed only by a member active
 * at the chain's head, under the keys their entry names.
 */
export async function writeFamilyShares(input: {
    chain: AcceptedRosters;
    workspaceId: string;
    current: VerifiedFamilyShares | null;
    entries: readonly FamilyListEntry[];
    writerUserId: string;
    signer: HybridSigningKey;
    signerMlDsaPublicKey: Uint8Array;
}): Promise<{ document: FamilySharesDocument; verified: VerifiedFamilyShares }> {
    requireAccepted(input.chain);
    const entry = rosterEntry(input.chain.roster, input.writerUserId);
    if (entry?.status !== 'active') throw new CryptoError('Only family members keep this list.');
    const version = (input.current?.list.listVersion ?? 0) + 1;
    const before = new Map(input.current?.list.entries.map((at) => [at.digest, at.addedAt]));
    const list: FamilySharesList = {
        groupId: input.chain.groupId,
        workspaceId: uuid(input.workspaceId, 'workspace id'),
        listVersion: version,
        previousDigest: input.current?.digest ?? '',
        writerUserId: input.writerUserId,
        writerKeyVersion: entry.keyVersion,
        rosterVersion: input.chain.roster.rosterVersion,
        entries: uniqueEntries(input.entries).map((at) => ({
            digest: at.digest,
            addedAt: at.addedAt && before.get(at.digest) === at.addedAt ? at.addedAt : version,
            nodeId: at.nodeId,
            grantee: at.grantee,
        })),
    };
    // Stored over the document `current` was opened as, or as the folder's first.
    const over = input.current ? input.current.documentVersion : 0;
    const statement = familySharesStatement(list);
    const mlDsaPublicKey = encode(input.signerMlDsaPublicKey);
    const { roster } = input.chain;
    const document: FamilySharesDocument = {
        format: 1,
        statement: encode(statement),
        signature: encode(await signIdentity(statement, input.signer)),
        mlDsaPublicKey,
    };
    if (!(await signedUnder(roster, list.writerUserId, statement, document)))
        throw new CryptoError('These are not your keys on the family’s member list.');
    return {
        document,
        verified: {
            list,
            digest: await digest(statement),
            ...(over === undefined ? {} : { documentVersion: over + 1 }),
        },
    };
}

/* Entries each digest once, sorted by it: one digest for two items or recipients is refused. */
function uniqueEntries(entries: readonly FamilyListEntry[]): FamilyListEntry[] {
    const out = new Map<string, FamilyListEntry>();
    for (const at of entries) {
        const seen = out.get(at.digest);
        if (seen && (seen.nodeId !== at.nodeId || seen.grantee !== at.grantee))
            throw new CryptoError('Invalid family share list.');
        out.set(at.digest, { ...at });
    }
    return [...out.values()].sort((a, b) =>
        a.digest < b.digest ? -1 : a.digest > b.digest ? 1 : 0,
    );
}

/*
 * A folder's list as a key change reads it: null when the folder has none,
 * verified (verifyFamilyShares), or `unreadable` when what the server holds
 * does not open or does not verify (damaged, sealed under another key, or
 * naming a member list that was not served). A key change does not stall on
 * that, nor trust it: it carries none of the folder's shares and links
 * (`list-unreadable`) and writes the list again, empty (replaceFamilyShares).
 * Whoever damages it (only the server can) ends shares it could delete anyway.
 */
export type FamilyListRead = VerifiedFamilyShares | null | 'unreadable';
/* What a caller passes for a list it could not open: anything that does not verify reads the same. */
export const UNREADABLE_LIST = { unreadable: true } as const;

export async function readFamilyShares(input: {
    chain: AcceptedRosters;
    rosters: ReadonlyMap<number, Roster>;
    workspaceId: string;
    document: unknown;
    documentVersion?: number;
}): Promise<FamilyListRead> {
    if (input.document === null || input.document === undefined) return null;
    try {
        return await verifyFamilyShares(input);
    } catch (error) {
        if (error instanceof CryptoError) return 'unreadable';
        throw error;
    }
}

/* A served envelope's bytes (base64url as served; its text when it is not even that). */
export function servedEnvelopeBytes(envelope: string) {
    try {
        return decode(envelope);
    } catch {
        return new TextEncoder().encode(envelope);
    }
}

/*
 * A fresh, empty list in place of one that did not read, signed by `writer`
 * (active at the chain's head). Its version follows everything anyone could
 * have seen: one more than the larger of the served document's version
 * (`served.version`, which moves with every write of the list, so it is never
 * below the list's own version) and the newest list version in this device's
 * mark that a list could have (outOfReach). It names as its previous the newest list in the mark when it is that
 * list's very next version (so this device, and any that saw the same, read
 * it as following on); otherwise the SHA-256 of the served envelope's bytes,
 * naming what it replaced, and every other device reads it across versions it
 * never saw (its writer active at the head, so it is taken). Version 1, after
 * none at all, when there is neither a mark nor a served document. `mark` is
 * this device's once it is stored.
 */
export async function replaceFamilyShares(input: {
    chain: AcceptedRosters;
    workspaceId: string;
    mark: FamilySharesMark | null;
    served: { version: number; envelope: Uint8Array } | null;
    writerUserId: string;
    signer: HybridSigningKey;
    signerMlDsaPublicKey: Uint8Array;
}) {
    const { chain, workspaceId, writerUserId } = input;
    const [mark, over] = [markCopy(input.mark), input.served?.version];
    const signerMlDsaPublicKey = copyOf(input.signerMlDsaPublicKey);
    const newest = newestSeen(mark, over);
    const version = Math.max(over ?? 0, newest?.[1] ?? 0) + 1;
    const follows = version === 1 ? '' : newest && version === newest[1] + 1 ? newest[2] : null;
    const envelope = copyOf(input.served?.envelope ?? new Uint8Array());
    const written = await withSigningKeys(input.signer, async (signer) => {
        const previousDigest = follows ?? (await digest(envelope));
        // The version before, as writeFamilyShares follows it: nothing of it is kept.
        const before: VerifiedFamilyShares | null =
            version === 1
                ? null
                : {
                      list: {
                          groupId: chain.groupId,
                          workspaceId,
                          listVersion: version - 1,
                          previousDigest: '',
                          writerUserId,
                          writerKeyVersion: 1,
                          rosterVersion: chain.roster.rosterVersion,
                          entries: [],
                      },
                      digest: previousDigest,
                      documentVersion: over ?? 0,
                  };
        return writeFamilyShares({
            chain,
            workspaceId,
            current: before,
            entries: [],
            writerUserId,
            signer,
            signerMlDsaPublicKey,
        });
    });
    return {
        ...written,
        mark: markAfterRead(markInReach(mark, over), chain.roster, written.verified),
    };
}

/* The device's mark (design 3) ---------------------------------------------- */

/*
 * What this device has seen of a folder's list, outside a key change: for
 * each roster version it read the list at, the newest list version, its
 * digest, and the record digests it listed (sorted; null once dropped for
 * size, or in a mark from before the sets were kept). A key change refuses a
 * list older than the newest seen (a replay) or one that does not follow it,
 * and, for someone the chain's head marks as left, carries only what this
 * device saw listed before the roster that marked them: the sets are the
 * device's own authenticated snapshot, where the list's `addedAt` is only
 * what its last writer claims.
 */
export type FamilySharesMark = {
    seen: SeenRow[];
    /*
     * The highest document number a list was taken at, written with the rows in one value. What is
     * written later has a higher one, whatever version its writer gives the list: so a list behind
     * the newest seen, under a higher number than this, is no replay but a list someone with the
     * folder's key wrote out of turn (freshness). Missing from a mark kept before it was, which can’t
     * tell the two apart and takes neither.
     */
    documentVersion?: number;
};
type SeenRow = [
    rosterVersion: number,
    listVersion: number,
    digest: string,
    records: string[] | null,
];
/* The most roster versions a mark remembers: the newest 64. */
const MARK_ENTRIES = 64;
/*
 * The most record digests a mark keeps across its rows (one full list, about
 * 370 KB as JSON): past it, the oldest rows' sets are dropped first (the row
 * stays, for freshness), and a row without its set judges nothing, as no mark.
 */
const MARK_RECORDS = MAX_FAMILY_SHARES;
export const OLDER_LIST =
    'The server sent an older list of this folder’s shares than this device has seen.';
export const UNLINKED_LIST =
    'The server sent a list of this folder’s shares that does not follow the one this device saw.';
export const GAP_WRITER_LEFT =
    'This folder’s list of shares was last written by someone no longer in the family, after versions this device never saw.';
/*
 * What a manager's device puts right (repairFamilyShares): a list someone with the folder's key
 * wrote, that doesn't follow what this device saw. Never OLDER_LIST, which a server can bring about
 * on its own by serving an earlier copy.
 */
export const REPAIRABLE_LISTS: ReadonlySet<string> = new Set([UNLINKED_LIST, GAP_WRITER_LEFT]);
export const ONLY_MANAGERS_REPAIR = 'A manager’s device puts this folder’s list of shares right.';
/*
 * How far a list's version may be above its document's number. Both go up by one at each write of
 * the list, and the number alone when a key change seals it again, so a list is above only where a
 * server went back to a backup, by the writes since it. A version from further out is one its
 * writer made up, to leave none for a next list. Measured from the number, the room is never used
 * up: a list at the limit has its next one at the limit of the next number.
 */
export const LIST_VERSIONS_AHEAD = 2 ** 32;
export const DUPLICATE_GRANT = 'The server named one share or link twice on this item.';

export function checkMark(mark: unknown): FamilySharesMark {
    const bad = () => new CryptoError('Invalid family share mark.');
    if (
        typeof mark !== 'object' ||
        mark === null ||
        !Array.isArray((mark as FamilySharesMark).seen)
    )
        throw bad();
    const { seen, documentVersion } = mark as { seen: unknown[]; documentVersion?: unknown };
    if (seen.length > MARK_ENTRIES) throw bad();
    let total = 0;
    const out: FamilySharesMark['seen'] = [];
    for (const row of seen) {
        // Three fields: a mark kept before the sets were, read as one without them.
        if (!Array.isArray(row) || (row.length !== 3 && row.length !== 4)) throw bad();
        const records: unknown = row.length === 4 ? row[3] : null;
        if (records !== null) {
            if (!Array.isArray(records) || records.length > MAX_FAMILY_SHARES) throw bad();
            for (let index = 0; index < records.length; index++) {
                digestOf(records[index], 'record digest');
                if (index > 0 && !((records[index - 1] as string) < (records[index] as string)))
                    throw bad();
            }
            total += records.length;
        }
        out.push([
            integer(row[0], 'roster version'),
            integer(row[1], 'list version'),
            digestOf(row[2], 'list digest'),
            records === null ? null : [...(records as string[])],
        ]);
    }
    if (total > MARK_RECORDS) throw bad();
    return documentVersion === undefined
        ? { seen: out }
        : { seen: out, documentVersion: integer(documentVersion, 'document version') };
}

const markCopy = (mark: FamilySharesMark | null): FamilySharesMark | null =>
    mark && {
        ...mark,
        seen: mark.seen.map(([r, l, d, records]): SeenRow => [r, l, d, records && [...records]]),
    };

/* Whether a list version is one no list at this document number has (LIST_VERSIONS_AHEAD). */
export function outOfReach(listVersion: number, documentVersion: number | undefined) {
    return documentVersion !== undefined && listVersion > documentVersion + LIST_VERSIONS_AHEAD;
}
const highest = (rows: readonly SeenRow[]) =>
    rows.reduce<SeenRow | null>((best, row) => (!best || row[1] > best[1] ? row : best), null);
/*
 * The rows of a mark that name a list a device could have seen: within reach of the number the mark
 * was kept at, and of the document read now (`documentVersion`). One beyond was taken before such
 * lists were refused. Only reach drops a row: the server chooses which document it serves, and an
 * older one's own lower number must never take away the rows that would refuse it. So a mark kept
 * before the number was judges every list behind its rows as older, as it always did, and a server
 * gone back to a backup stays refused as older until the number passes the mark's.
 */
export function rowsInReach(mark: FamilySharesMark | null, documentVersion: number | undefined) {
    return (mark?.seen ?? []).filter(
        ([, listVersion]) =>
            (mark?.documentVersion === undefined ||
                !outOfReach(listVersion, mark.documentVersion)) &&
            !outOfReach(listVersion, documentVersion),
    );
}
/* The newest list seen, of those a device could have. */
function newestSeen(mark: FamilySharesMark | null, documentVersion: number | undefined) {
    return highest(rowsInReach(mark, documentVersion));
}
/*
 * The mark a list written over the document at `documentVersion` is taken by: its rows in reach.
 * Those beyond would refuse every list this device could write, so they go with the write.
 */
function markInReach(mark: FamilySharesMark | null, documentVersion: number | undefined) {
    return mark && { ...mark, seen: rowsInReach(mark, documentVersion) };
}
/*
 * The records of the list `row` names, from the newest row for that very list that kept any. One list
 * seen at two roster versions has two rows: an edit may have moved the older one with fewer than a
 * family check saw since, and only the newer one's fit a full mark.
 */
function recordsOf(mark: FamilySharesMark | null, row: SeenRow) {
    return (mark?.seen ?? [])
        .filter((at) => at[1] === row[1] && at[2] === row[2] && at[3])
        .reduce<SeenRow | null>((best, at) => (!best || at[0] > best[0] ? at : best), null)?.[3];
}

/*
 * The mark after a read of `verified` with the chain's head at `head`
 * (refused as freshness() refuses it): the row at the head's version takes
 * this list if it is newer, with its records, and the document's number moves
 * with it. Rows at a version out of reach go.
 */
export function markAfterRead(
    mark: FamilySharesMark | null,
    head: Roster,
    verified: VerifiedFamilyShares | null,
): FamilySharesMark {
    freshness(mark, head, verified);
    const seen = (verified ? rowsInReach(mark, verified.documentVersion) : (mark?.seen ?? [])).map(
        ([r, l, d, records]): SeenRow => [r, l, d, records],
    );
    const number = Math.max(mark?.documentVersion ?? 0, verified?.documentVersion ?? 0);
    const numbered = number > 0 ? { documentVersion: number } : {};
    if (!verified) return { seen, ...numbered };
    const at = seen.findIndex(([r]) => r === head.rosterVersion);
    const row: SeenRow = [
        head.rosterVersion,
        verified.list.listVersion,
        verified.digest,
        verified.list.entries.map((entry) => entry.digest),
    ];
    if (at === -1) seen.push(row);
    else if (seen[at]![1] < row[1]) seen[at] = row;
    seen.sort((a, b) => a[0] - b[0]);
    const kept = seen.slice(-MARK_ENTRIES);
    // Newest first, the sets that fit; older ones dropped.
    let total = 0;
    for (let index = kept.length - 1; index >= 0; index--) {
        const records = kept[index]![3];
        if (records === null) continue;
        if (total + records.length > MARK_RECORDS) kept[index]![3] = null;
        else total += records.length;
    }
    return { seen: kept, ...numbered };
}

/*
 * How `verified` stands against the newest list this device has seen
 * (design 3, "Older copies"):
 * - none at all, or older, or another list at that version: refused. As OLDER_LIST, unless its
 *   document's number is above every one this device took a list at: then it was written after
 *   what this device saw, by someone with the folder's key, out of turn (UNLINKED_LIST);
 * - at a version out of reach (LIST_VERSIONS_AHEAD): refused the same two ways;
 * - the very next version: it must name the one seen as its previous
 *   (UNLINKED_LIST), so the chain from what this device saw is unbroken;
 * - further on (versions this device never saw, so no path to check): the
 *   list's writer must be active at the chain's head (GAP_WRITER_LEFT), and
 *   the caller carries no record by someone the head marks as left unless
 *   the newest list seen held it (`gap`, with that list's records).
 * A manager's device repairs what is UNLINKED_LIST or GAP_WRITER_LEFT (repairFamilyShares).
 */
function freshness(
    mark: FamilySharesMark | null,
    head: Roster,
    verified: VerifiedFamilyShares | null,
): { gap: false } | { gap: true; seen: ReadonlySet<string> } {
    const at = verified?.documentVersion;
    const newest = newestSeen(mark, at);
    if (!verified) {
        if (newest) throw new CryptoError(OLDER_LIST);
        return { gap: false };
    }
    const later =
        at !== undefined && mark?.documentVersion !== undefined && at > mark.documentVersion;
    if (outOfReach(verified.list.listVersion, at))
        throw new CryptoError(
            later || mark?.documentVersion === undefined ? UNLINKED_LIST : OLDER_LIST,
        );
    // A row out of reach is never what lets a list in. The server chooses the document, and with it
    // the number rows are measured from: an older one's lower number puts a row taken at the limit
    // out of reach, and the rows left would take the older list as further on. So with any row
    // dropped, nothing is taken: refused as older, unless the list was written after everything
    // this device took (or its mark can't tell), when a manager's device writes one past it.
    const top = highest(mark?.seen ?? []);
    if (top !== newest)
        throw new CryptoError(
            later || mark?.documentVersion === undefined ? UNLINKED_LIST : OLDER_LIST,
        );
    if (!newest) return { gap: false };
    const ahead = verified.list.listVersion - newest[1];
    if (ahead < 0 || (ahead === 0 && verified.digest !== newest[2]))
        throw new CryptoError(later ? UNLINKED_LIST : OLDER_LIST);
    if (ahead === 0) return { gap: false };
    if (ahead === 1) {
        if (verified.list.previousDigest !== newest[2]) throw new CryptoError(UNLINKED_LIST);
        return { gap: false };
    }
    if (rosterEntry(head, verified.list.writerUserId)?.status !== 'active')
        throw new CryptoError(GAP_WRITER_LEFT);
    return { gap: true, seen: new Set(recordsOf(mark, newest) ?? []) };
}

/* The repair ----------------------------------------------------------------- */

/*
 * The next version of a list that was refused, written by a manager's device so everyone's goes on
 * (docs/family-sharing-design.md, "A list that doesn't follow"). An entry stays on it only when all
 * three say so:
 * - the served list holds it;
 * - the newest list this device saw held it, by the mark's own record digests (a device that never
 *   saw one has nothing to hold it to, and takes the served list's, as it always did);
 * - the family's live shares and links do (`live`, their records' digests): a share the server has
 *   ended is left out, though the mark may be older than its end and someone listed it again.
 * Less what this device ended and still owes the list (`ended`, by endsFamilyEntry). So it carries
 * nothing that serving this device the list it last saw would not.
 *
 * Its version is one past the largest of the document's number, the newest version seen and the
 * served list's, the last two only where in reach of that number: so it is in reach of its own. It
 * names the served list as its previous (the newest seen, where it is that one's very next), so a
 * device that took the refused list reads it as the next, and any other, released ones too, as
 * further on, by a writer who is here. Null when the list is fine as it is, or the mark kept no
 * record digests (nothing to judge by); one that an older copy would explain is refused still.
 */
export async function repairFamilyShares(input: {
    chain: AcceptedRosters;
    workspaceId: string;
    served: VerifiedFamilyShares;
    mark: FamilySharesMark | null;
    live: ReadonlySet<string>;
    ended?: readonly FamilyEnd[];
    writerUserId: string;
    signer: HybridSigningKey;
    signerMlDsaPublicKey: Uint8Array;
}): Promise<{
    document: FamilySharesDocument;
    verified: VerifiedFamilyShares;
    mark: FamilySharesMark;
    /* The served list's entries that `ended` takes off. */
    ended: FamilyShareEntry[];
} | null> {
    requireAccepted(input.chain);
    const [served, mark] = [input.served, markCopy(input.mark)];
    const head = input.chain.roster;
    const me = rosterEntry(head, input.writerUserId);
    if (me?.status !== 'active' || !me.roles.includes('members'))
        throw new CryptoError(ONLY_MANAGERS_REPAIR);
    try {
        freshness(mark, head, served);
        return null;
    } catch (error) {
        if (!(error instanceof CryptoError) || !REPAIRABLE_LISTS.has(error.message)) throw error;
    }
    // The newest row, one out of reach included: what a device that took a planted list saw then.
    // It can hold nothing the live check doesn't also let through.
    const seen = highest(mark?.seen ?? []);
    const records = seen && recordsOf(mark, seen);
    if (seen && !records) return null;
    const held = records && new Set(records);
    // Copied before anything is awaited: what the caller does with its list meanwhile changes neither.
    const ended = endedEntries(input.ended ?? [], served.list.entries).map((at) => ({ ...at }));
    const off = new Set(ended.map((at) => at.digest));
    const entries = served.list.entries.filter(
        (at) => (!held || held.has(at.digest)) && input.live.has(at.digest) && !off.has(at.digest),
    );
    const at = served.documentVersion;
    const newest = newestSeen(mark, at);
    const before = Math.max(
        at ?? 0,
        newest?.[1] ?? 0,
        outOfReach(served.list.listVersion, at) ? 0 : served.list.listVersion,
    );
    const { document, verified } = await writeFamilyShares({
        chain: input.chain,
        workspaceId: input.workspaceId,
        current: {
            list: { ...served.list, listVersion: before, entries: [] },
            digest: newest?.[1] === before ? newest[2] : served.digest,
            ...(at === undefined ? {} : { documentVersion: at }),
        },
        entries,
        writerUserId: input.writerUserId,
        signer: input.signer,
        signerMlDsaPublicKey: input.signerMlDsaPublicKey,
    });
    // Taken over the mark's rows in reach: those beyond it go, as they would for any list it takes.
    return {
        document,
        verified,
        mark: markAfterRead(markInReach(mark, at), head, verified),
        ended,
    };
}

/* The key change (design 3, 4) ---------------------------------------------- */

export type CarryItem = {
    /* The share's or link's id. */
    id: string;
    nodeId: string;
    /* A user id, or linkGrantee(linkId). */
    grantee: string;
    /* A share's grantee keys, as this device trusts them (null for a link, or none trusted). */
    granteeKeys: GranteeKeys | null;
    /* The digest of the keys a link that edits writes with (linkKeysDigest); none for a view link. */
    linkKeys?: string | null;
    record: SignedShareRecord | null;
};
const itemCopy = (item: CarryItem): CarryItem => ({
    ...item,
    granteeKeys: item.granteeKeys && granteeKeysCopy(item.granteeKeys),
    record: item.record && { ...item.record },
});
export type CarryReason =
    | 'no-record'
    | 'grantee-member'
    | 'record'
    | 'not-listed'
    | 'no-roster'
    | 'not-allowed'
    | 'added-after-removal'
    | 'list-unreadable'
    | 'list-mismatch';
export type CarryReport = {
    carried: Set<string>;
    ended: { id: string; reason: CarryReason }[];
    /* Carried records by people the chain's head marks as left, which this device could not check against a list it saw before. */
    fromRemoved: number;
};

/*
 * Which of a folder's shares and links a key change carries (design 3),
 * each judged in this order, the first failure ending it:
 * - a record (`no-record`);
 * - the record verifies (verifyShareRecord, `record`);
 * - a grantee active on no member list from the record's through the head
 *   (`grantee-member`, granteeWasMember; `no-roster` when one was not
 *   served): a share made to a member, or to an outsider who has joined
 *   since, ends; one made to someone after they left, who has not been back,
 *   is an outsider's and is judged as any other;
 * - its digest is on the newest list, checked against this device's mark by
 *   freshness() (`not-listed`), under its own item and recipient
 *   (`list-mismatch`);
 * - every member list from the one it names through the head was served
 *   (`no-roster`) and let its granter share, by the roles their entry had on
 *   each (`not-allowed`): narrowing and widening again does not revive it;
 * - for a granter the head marks as left: on the newest list this device saw
 *   before the roster that marked them, by the record digests the mark
 *   kept (`added-after-removal`); with no such set, carried and counted in
 *   `fromRemoved` for the manager to look over. When the list skipped
 *   versions this device never saw, it must also be on the newest list seen.
 * Two items with one id refuse the whole node (DUPLICATE_GRANT): a carried
 * id must name one share or link only. Everything not carried is ended and
 * reported, never kept silently.
 */
export async function carryShares(input: {
    chain: AcceptedRosters;
    rosters: ReadonlyMap<number, Roster>;
    workspaceId: string;
    /* As readFamilyShares read it: a list that did not open or verify ends every item. */
    list: FamilyListRead;
    mark: FamilySharesMark | null;
    items: readonly CarryItem[];
}): Promise<CarryReport> {
    requireAccepted(input.chain);
    const { chain, workspaceId } = input;
    const head = chain.roster;
    // Every item is judged after an await: all of them by what was handed over, as it was then.
    const [items, rosters] = [input.items.map(itemCopy), new Map(input.rosters)];
    const mark = markCopy(input.mark);
    const ids = new Set(items.map((item) => item.id));
    if (input.list === 'unreadable') {
        if (ids.size !== items.length) throw new CryptoError(DUPLICATE_GRANT);
        return {
            carried: new Set(),
            ended: items.map((item) => ({ id: item.id, reason: 'list-unreadable' })),
            fromRemoved: 0,
        };
    }
    const fresh = freshness(mark, head, input.list);
    if (ids.size !== items.length) throw new CryptoError(DUPLICATE_GRANT);
    const listed = new Map(input.list?.list.entries.map((entry) => [entry.digest, { ...entry }]));
    const report: CarryReport = { carried: new Set(), ended: [], fromRemoved: 0 };
    for (const item of items) {
        const end = (reason: CarryReason) => report.ended.push({ id: item.id, reason });
        if (!item.record) {
            end('no-record');
            continue;
        }
        const verdict = await verifyShareRecord({
            chain,
            rosters,
            signed: item.record,
            expect: {
                workspaceId,
                nodeId: item.nodeId,
                grantee: item.grantee,
                granteeKeys: item.granteeKeys,
                linkKeys: item.linkKeys,
            },
        });
        if (!verdict.ok) {
            end('record');
            continue;
        }
        const member = granteeWasMember(rosters, verdict.record, head.rosterVersion);
        if (member) {
            end(member);
            continue;
        }
        const entry0 = listed.get(verdict.digest);
        if (!entry0) {
            end('not-listed');
            continue;
        }
        // Listed for another item or recipient than its record's: the list is how it is ended, by
        // item and recipient, so a record listed under another pair is never carried.
        if (entry0.nodeId !== verdict.record.nodeId || entry0.grantee !== verdict.record.grantee) {
            end('list-mismatch');
            continue;
        }
        const allowed = allowedThroughout(rosters, verdict.record, head.rosterVersion);
        if (allowed !== true) {
            end(allowed);
            continue;
        }
        const entry = rosterEntry(head, verdict.record.granterUserId)!;
        if (entry.status !== 'active') {
            if (fresh.gap && !fresh.seen.has(verdict.digest)) {
                end('added-after-removal');
                continue;
            }
            // The newest list this device saw before the roster that marked them left.
            const before = (mark?.seen ?? [])
                .filter(([rosterVersion]) => rosterVersion < entry.sinceVersion)
                .reduce<FamilySharesMark['seen'][number] | null>(
                    (best, row) => (!best || row[0] > best[0] ? row : best),
                    null,
                );
            if (!before?.[3]) report.fromRemoved++;
            else if (!before[3].includes(verdict.digest)) {
                end('added-after-removal');
                continue;
            }
        }
        report.carried.add(item.id);
    }
    return report;
}

/*
 * Whether a share's grantee is or was in the family since the share was made
 * (`grantee-member`): active on any member list from the one the record
 * names through the head. A share made to a member would only outlive their
 * membership; one made to an outsider who joined since (and maybe left again
 * before this key change) must not hand them the new key either; and a
 * member opens the folder as one. Someone who left before the share was made,
 * and has not been active since, is an outsider like any other and keeps it.
 * A member list in that range that was not served judges nothing (`no-roster`).
 */
function granteeWasMember(
    rosters: ReadonlyMap<number, Roster>,
    record: ShareRecord,
    headVersion: number,
): false | 'no-roster' | 'grantee-member' {
    for (let version = record.rosterVersion; version <= headVersion; version++) {
        const roster = rosters.get(version);
        if (!roster) return 'no-roster';
        if (rosterEntry(roster, record.grantee)?.status === 'active') return 'grantee-member';
    }
    return false;
}

/* Whether every roster from the record's through `headVersion` let its granter share. */
function allowedThroughout(
    rosters: ReadonlyMap<number, Roster>,
    record: ShareRecord,
    headVersion: number,
): true | 'no-roster' | 'not-allowed' {
    for (let version = record.rosterVersion; version <= headVersion; version++) {
        const roster = rosters.get(version);
        if (!roster) return 'no-roster';
        if (!maySharePolicy(roster, rosterEntry(roster, record.granterUserId), { active: false }))
            return 'not-allowed';
    }
    return true;
}

/* What a reader shows of a folder's shares: whether a list entry names a record the item carries. */
export function onList(list: VerifiedFamilyShares | null, recordDigest: string) {
    return !!list?.list.entries.some((entry) => entry.digest === recordDigest);
}
