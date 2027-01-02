import { createHash, randomBytes } from 'node:crypto';
import {
    checkNextRoster,
    checkNextSuccession,
    checkNextTakeover,
    type ServedIdentity,
    type StoredChain,
} from '@hushos/crypto/group-trust';
import {
    acceptStoredChain,
    storedRecord,
    type StoredChainCache,
} from '@hushos/crypto/group-trust/server';
import {
    activeWith,
    areaGrantHolds,
    groupKeySealHolds,
    parseGroupSuccession,
    parseGroupTakeover,
    parseSuccessionOrTakeover,
    parseRoster,
    rosterEntry,
    type Roster,
    type RosterMember,
    type GroupKeySuccession,
    type SignedGroupStatement,
} from '@hushos/crypto/groups';
import { encodeLink, type ServedLink } from '@hushos/crypto/identity-v3';
import { checkInvitationForServer, parseInvitation } from '@hushos/crypto/invitation';
import { standInOf } from '@hushos/crypto/policies';
import type { HybridPublicKey } from '@hushos/crypto/signatures';
import { SIZES } from '@hushos/crypto/sizes';
import { UNPAID_GROUP_SEATS } from '@hushos/billing/protocol';
import {
    billingEnabled,
    endLapsedPlansForDeparture,
    ensureGroupSeat,
    familyHasPlan,
    isFamilyPayer,
    LapsedFamilyPlanError,
    lapsedPlansPaidBy,
    lapsedPlanStaysRefusal,
    paysForGroup,
    queueDissolvedCancel,
    queuePlanEnding,
    type SeatResult,
} from '@hushos/billing/server';
import {
    authRepository,
    familySharesRepository,
    groupsRepository,
    madeFor,
    waitingRepository,
} from '@hushos/db';
import {
    choiceView,
    nodeEnvelopesInput,
    nodeView,
    requestHalves,
    rotatedDocumentInput,
    rotatedNodeInput,
    rotationWorkView,
    servedLinkRoles,
} from '@hushos/drive/server';
import { WORKSPACE_DOCUMENT_BYTES, WORKSPACE_DOCUMENT_KINDS } from '@hushos/drive/protocol';
import { sendGroupInvitation } from '@hushos/emails/server';
import { appEnv } from '@hushos/env/app';
import { groupsEnv } from '@hushos/env/groups';
import { identityV3 } from '@hushos/env/identity-v3';
import { storageEnv } from '@hushos/env/storage';
import type {
    AreaWire,
    CreateGroupBody,
    GrantWire,
    GroupRoleWire,
    Head,
    RosterCall,
    RotationWire,
    SealWire,
    SelfGrantWire,
    SignedStatementWire,
} from './api';
import {
    checkGroupName,
    GROUP_NAME_MAX,
    GROUP_WRITE_INVITED_ROLES,
    IDENTITY_PAGE,
    INVITATION_DAYS,
    MAX_GRANTS_PER_CALL,
    MAX_ROTATIONS_PER_CALL,
    MAX_SEALS_PER_CALL,
    ROSTER_PAGE,
    ROSTER_PAGE_BYTES,
    type GroupErrorCode,
    type GroupErrorStatus,
} from './protocol';

/*
 * The group domain (docs/groups-server.md): every roster, succession, seal
 * and grant is checked here, with the crypto core, before the repository
 * stores it under the group's lock. The routes call these functions with the
 * signed-in account's id; nothing here reads a request.
 *
 * The order of every write: membership and role, then the stored chain (the
 * server's own acceptance, continued from its record), then the statement
 * against it (checkNextRoster / checkNextSuccession, F3), the area rows
 * against the call, every seal and grant statement against the sealer's
 * entry at the roster it names, and only then the repository, which checks
 * the route's policy against its own memberships under the lock. A refusal
 * says only which rule; the core's own message never leaves the server.
 */

export class GroupError extends Error {
    constructor(
        readonly code: GroupErrorCode,
        message: string,
        readonly status: GroupErrorStatus = 400,
        readonly data?: unknown,
    ) {
        super(message);
        this.name = 'GroupError';
    }
}

const REFUSED = 'The family changed meanwhile. Reload and try again.';
const invalid = (reason: string) => new GroupError('invalid', REFUSED, 400, { reason });
const notMember = () => new GroupError('not-member', 'This group does not exist.', 404);
const forbidden = (message = 'Only someone who manages the group can do that.') =>
    new GroupError('forbidden', message, 403);
const paused = () => new GroupError('held', 'Another manager paused your changes for now.', 409);
const takeoverNotDue = (readyAt: Date | null) =>
    new GroupError(
        'takeover-not-due',
        readyAt ? 'You can’t take over yet.' : 'Ask to take over first, then wait 30 days.',
        409,
        { readyAt: readyAt?.toISOString() ?? null },
    );
const unavailable = () =>
    new GroupError('unavailable', 'Groups are temporarily unavailable. Please try again.', 503);

/*
 * One family per account (docs/families-shared-pool.md 3.2). The caller's own
 * family is named to the caller; a newcomer's never is, to the family letting
 * them in. `data.reason` tells the web which sentence to show.
 */
const inYourFamily = (family: { groupId: string; name: string }, invitedTo?: string) =>
    new GroupError(
        'in-family',
        invitedTo
            ? `You’re in ${family.name}. To join ${invitedTo}, leave yours first.`
            : `You’re in ${family.name}. Leave it before you create another.`,
        409,
        { reason: 'self', family },
    );
/* Someone waiting to join a family (accepted, not let in) who tries to make one. */
const waitingToJoin = (family: { groupId: string; name: string | null }) =>
    new GroupError(
        'in-family',
        `You’re joining ${family.name || 'a family'} already. Decline that invitation to create your own.`,
        409,
        { reason: 'waiting', family },
    );
const newcomerInFamily = () =>
    new GroupError(
        'in-family',
        'They’ve joined another family since they accepted. They can join yours once they leave it.',
        409,
        { reason: 'newcomer' },
    );

/*
 * Their own files would join the family's pool and don't fit in its free
 * space (docs/families-shared-pool.md 3.2). No figure: the managers learn only
 * "more than what's free", never the newcomer's usage.
 */
const poolFull = () =>
    new GroupError(
        'pool-full',
        'Their files don’t fit in the family’s space. Make room, then let them in.',
        409,
    );

const DAY = 24 * 60 * 60 * 1000;

function b64(bytes: Uint8Array) {
    return Buffer.from(bytes).toString('base64url');
}
function sha(bytes: Uint8Array) {
    return createHash('sha256').update(bytes).digest('base64url');
}
function hashBucket(value: string) {
    return createHash('sha256').update(value).digest();
}
/* Canonical base64url of exactly `length` bytes, or of one of the lengths given, or refused. */
function bytes(value: string, length: number | readonly number[] | null, reason: string) {
    if (typeof value !== 'string') throw invalid(reason);
    const decoded = Buffer.from(value, 'base64url');
    if (
        decoded.toString('base64url') !== value ||
        (length !== null && ![length].flat().includes(decoded.length))
    )
        throw invalid(reason);
    return decoded;
}

async function limit(bucket: string, count: number, windowMs: number) {
    if (!(await authRepository.consumeRateLimit(hashBucket(bucket), count, windowMs)))
        throw new GroupError('rate-limited', 'Too many tries. Try again later.', 429);
}

/* ------------------------------------------------------------------------- */
/* Statements on the wire                                                     */
/* ------------------------------------------------------------------------- */

/* A group key's ML-DSA half and what it signs, and a person's signature: of either set (docs/identity-v3-design.md 3). */
const GROUP_ML_DSA_BYTES = [SIZES.mlDsa[65].publicKey, SIZES.mlDsa[87].publicKey];
const GROUP_ML_DSA_SIGNATURE_BYTES = [SIZES.mlDsa[65].signature, SIZES.mlDsa[87].signature];
const PERSON_SIGNATURE_BYTES = [
    SIZES.identity[2].hybridSignature,
    SIZES.identity[3].hybridSignature,
];

function signedOf(wire: SignedStatementWire): SignedGroupStatement {
    return {
        statement: bytes(wire.statement, null, 'statement'),
        signature: {
            ed25519: bytes(wire.signature.ed25519, SIZES.ed25519.signature, 'signature'),
            mlDsa: bytes(wire.signature.mlDsa, GROUP_ML_DSA_SIGNATURE_BYTES, 'signature'),
        },
        signerSignature: bytes(wire.signerSignature, PERSON_SIGNATURE_BYTES, 'signature'),
    };
}
function statementRow(signed: SignedGroupStatement) {
    return {
        statement: Buffer.from(signed.statement),
        ed25519Signature: Buffer.from(signed.signature.ed25519),
        mlDsaSignature: Buffer.from(signed.signature.mlDsa),
        signerSignature: Buffer.from(signed.signerSignature),
    };
}
function storedSigned(row: {
    statement: Buffer;
    ed25519Signature: Buffer;
    mlDsaSignature: Buffer;
    signerSignature: Buffer;
}): SignedGroupStatement {
    return {
        statement: row.statement,
        signature: { ed25519: row.ed25519Signature, mlDsa: row.mlDsaSignature },
        signerSignature: row.signerSignature,
    };
}
function statementWire(row: {
    statement: Buffer;
    ed25519Signature: Buffer;
    mlDsaSignature: Buffer;
    signerSignature: Buffer;
}): SignedStatementWire {
    return {
        statement: b64(row.statement),
        signature: { ed25519: b64(row.ed25519Signature), mlDsa: b64(row.mlDsaSignature) },
        signerSignature: b64(row.signerSignature),
    };
}
function selfGrantInput(wire: SelfGrantWire, workspaceId: string) {
    if (wire.version !== 1 || wire.workspaceId !== workspaceId) throw invalid('self-grant');
    return {
        keyVersion: wire.keyVersion,
        workspaceKeyVersion: wire.workspaceKeyVersion,
        wrappingSalt: bytes(wire.wrappingSalt, 32, 'self-grant'),
        wrappingNonce: bytes(wire.wrappingNonce, 24, 'self-grant'),
        encryptedKey: bytes(wire.encryptedKey, 48, 'self-grant'),
    };
}

/* ------------------------------------------------------------------------- */
/* Membership                                                                 */
/* ------------------------------------------------------------------------- */

type Need = 'accepted' | 'active' | 'members';
/*
 * The caller's place in the group: accepted (reads the chain), active, or an
 * active `members` holder. Strangers and former members get the same 404
 * (`not-member`), the only answer a client may wipe its copy of the group on.
 */
async function membershipOf(groupId: string, userId: string, need: Need) {
    const found = await groupsRepository.getGroupFor(groupId, userId);
    if (!found) throw notMember();
    // Someone accepted but not admitted is in the group's queue, never told they are not in it.
    if (need !== 'accepted' && found.membership.state !== 'active')
        throw forbidden('You have not been admitted to this group yet.');
    if (need === 'members' && !found.membership.roles.includes('members')) throw forbidden();
    return found;
}

/* ------------------------------------------------------------------------- */
/* Sharing from family folders                                                */
/* ------------------------------------------------------------------------- */

/*
 * Every live share and link made from the family's folders, for its managers
 * (docs/family-sharing-design.md 5): the item by id (the device opens its
 * name), who made it, to whom or by link, and when. Members see an item's own
 * shares from Drive; only managers see the whole list.
 */
export async function familyShares(userId: string, groupId: string) {
    await membershipOf(groupId, userId, 'members');
    const found = await familySharesRepository.listFamilyShares(groupId, userId);
    if (!found) throw forbidden();
    return {
        shares: found.shares.map((share) => ({
            id: share.id,
            workspaceId: share.workspaceId,
            nodeId: share.nodeId,
            role: share.role,
            createdAt: share.createdAt.toISOString(),
            sharedBy: share.sharedBy,
            grantee: share.grantee,
            recordDigest: share.record ? sha(share.record) : null,
            // The record itself: the device ends it by its statement's digest, never this one.
            record:
                share.record && share.recordSignature && share.recordMlDsaKey
                    ? {
                          statement: b64(share.record),
                          signature: b64(share.recordSignature),
                          granterMlDsaPublicKey: b64(share.recordMlDsaKey),
                      }
                    : null,
        })),
        links: found.links.map((link) => ({
            id: link.id,
            workspaceId: link.workspaceId,
            nodeId: link.nodeId,
            createdAt: link.createdAt.toISOString(),
            expiresAt: link.expiresAt?.toISOString() ?? null,
            hasPassword: link.hasPassword,
            sharedBy: link.sharedBy,
            recordDigest: link.record ? sha(link.record) : null,
            // The record itself: the device ends it by its statement's digest, never this one.
            record:
                link.record && link.recordSignature && link.recordMlDsaKey
                    ? {
                          statement: b64(link.record),
                          signature: b64(link.recordSignature),
                          granterMlDsaPublicKey: b64(link.recordMlDsaKey),
                      }
                    : null,
            ...(storageEnv.DRIVE_EDIT_LINKS_ENABLED && link.role === 'editor'
                ? {
                      edit: {
                          generation: link.generation,
                          spaceLimit: link.spaceLimit?.toString() ?? null,
                          ...choiceView(link),
                      },
                  }
                : {}),
        })),
    };
}

/* ------------------------------------------------------------------------- */
/* The stored chain                                                           */
/* ------------------------------------------------------------------------- */

type GroupRow = NonNullable<Awaited<ReturnType<typeof groupsRepository.getGroupRow>>>;
const firstKeysOf = (group: GroupRow) => ({
    ed25519PublicKey: b64(group.firstEd25519PublicKey),
    mlDsaPublicKey: b64(group.firstMlDsaPublicKey),
});

/*
 * The server's acceptance of what it stores, at the group's current
 * revision: continued from its own record, or rebuilt from version 1 when
 * the record is missing, behind, or refused because it does not continue its
 * own chain (a record a bug wrote would otherwise wedge every write). Every
 * signer's ML-DSA key is stored with the statement, so a rebuild needs no
 * account that may since have gone.
 */
/*
 * Whether a chain ends at the group's head: its roster (by version and digest,
 * so another validly signed roster at that version is not it) and its key. A
 * history cut short, or a record a bug stored short, verifies as a shorter
 * chain, which every write would then be refused against as the caller's fault.
 */
function atHead(
    chain: StoredChain,
    head: { rosterVersion: number; rosterDigest: Uint8Array; groupKeyVersion: number },
) {
    return (
        chain.roster.rosterVersion === head.rosterVersion &&
        chain.rosterDigest === b64(head.rosterDigest) &&
        chain.groupKeyVersion === head.groupKeyVersion
    );
}

async function storedChain(group: GroupRow): Promise<{ chain: StoredChain; revision: number }> {
    const record = await groupsRepository.getChainCache(group.id);
    if (record?.cache)
        try {
            const chain = await acceptStoredChain({
                groupId: group.id,
                firstKeys: firstKeysOf(group),
                rosters: [],
                successions: [],
                mlDsaKeys: {},
                cache: record.cache as StoredChainCache,
            });
            // A record at the current revision but short of the head is rebuilt below (and the
            // rebuild's record replaces it), never trusted.
            if (atHead(chain, record.head)) return { chain, revision: record.revision };
        } catch {
            // Rebuilt below.
        }
    const fresh = await groupsRepository.getGroupRow(group.id);
    if (!fresh) throw notMember();
    // Only what the row read above names: a write landing between the reads would otherwise
    // leave a chain at revision R+1 labelled R, and the caller's correct roster refused as invalid.
    const rosters = (
        await groupsRepository.listRosters(group.id, {
            limit: Number.MAX_SAFE_INTEGER,
            maxBytes: Number.MAX_SAFE_INTEGER,
        })
    ).rosters.filter((row) => row.version <= fresh.rosterVersion);
    const successions = (await groupsRepository.listSuccessions(group.id)).filter(
        (row) => row.oldVersion < fresh.groupKeyVersion,
    );
    const mlDsaKeys = Object.fromEntries(
        [...rosters, ...successions].map((row) => [
            sha(row.signerMlDsaPublicKey),
            b64(row.signerMlDsaPublicKey),
        ]),
    );
    let chain: StoredChain;
    try {
        chain = await acceptStoredChain({
            groupId: group.id,
            firstKeys: firstKeysOf(fresh),
            rosters: rosters.map(storedSigned),
            successions: successions.map(storedSigned),
            mlDsaKeys,
            cache: null,
        });
    } catch {
        // A stored history the server's own acceptance refuses is an operator problem, not the caller's.
        throw unavailable();
    }
    // So is one that does not end at the head (cut short, or another roster at its version):
    // kept as the record it would also outlive a repair.
    if (!atHead(chain, fresh)) throw unavailable();
    await groupsRepository.putChainCache(group.id, fresh.chainRevision, storedRecord(chain));
    return { chain, revision: fresh.chainRevision };
}

/* ------------------------------------------------------------------------- */
/* Identities                                                                 */
/* ------------------------------------------------------------------------- */

type IdentityRow = NonNullable<
    ReturnType<Awaited<ReturnType<typeof groupsRepository.identitiesOf>>['get']>
>[number];

function served(identity: IdentityRow): ServedIdentity {
    return {
        keyVersion: identity.keyVersion,
        encryptionPublicKey: b64(identity.encryptionPublicKey),
        signingPublicKey: b64(identity.signingPublicKey),
        mlDsaPublicKey: b64(identity.mlDsaPublicKey),
        kemPublicKey: b64(identity.kemPublicKey),
        keysSignature: b64(identity.keysSignature),
    };
}
/* Whether an entry names exactly this identity's keys (its ML-DSA and ML-KEM keys by digest). */
function names(entry: RosterMember, identity: IdentityRow) {
    return (
        entry.encryptionPublicKey === b64(identity.encryptionPublicKey) &&
        entry.signingPublicKey === b64(identity.signingPublicKey) &&
        entry.mlDsaPublicKeyDigest === sha(identity.mlDsaPublicKey) &&
        entry.kemPublicKeyDigest === sha(identity.kemPublicKey)
    );
}
/*
 * The keys an account has now, or the ones its upgrade to version 3 replaced: a change made just before
 * the upgrade is sent again as the very same bytes, and still names those (docs/identity-v3-design.md 3).
 * Keys replaced by hand are not among them. `identities` is current first, then the newest replaced ones.
 */
function namesPresent(entry: RosterMember, identities: readonly IdentityRow[]) {
    const [current, before] = identities;
    if (!current?.current) return false;
    return (
        names(entry, current) ||
        (before !== undefined && larger(current) && !larger(before) && names(entry, before))
    );
}
function larger(identity: IdentityRow) {
    return identity.mlDsaPublicKey.length === SIZES.mlDsa[87].publicKey;
}
/*
 * A first group key with ML-DSA-87, or one that takes over from a smaller, is made only by a person whose
 * own key is of that size: an app that signs with one knows how to read the other, and no family gets a key
 * its maker's own app can't use. One that takes over from another ML-DSA-87 key is anybody's to make: it is
 * signed with the old one, so their app knows the size, and no app goes back to the smaller
 * (groupSuccessionStatement).
 */
function mayMakeGroupKey(
    mlDsaPublicKeyBytes: number,
    signer: IdentityRow,
    replacedMlDsaPublicKeyBytes: number | null = null,
) {
    const large = SIZES.mlDsa[87].publicKey;
    return mlDsaPublicKeyBytes !== large || replacedMlDsaPublicKeyBytes === large || larger(signer);
}
function sameKeys(a: RosterMember, b: RosterMember) {
    return (
        a.keyVersion === b.keyVersion &&
        a.encryptionPublicKey === b.encryptionPublicKey &&
        a.signingPublicKey === b.signingPublicKey &&
        a.mlDsaPublicKeyDigest === b.mlDsaPublicKeyDigest &&
        a.kemPublicKeyDigest === b.kemPublicKeyDigest
    );
}

/* ------------------------------------------------------------------------- */
/* Checking a roster and a succession                                         */
/* ------------------------------------------------------------------------- */

/* An account's ML-DSA keys by digest, as acceptance looks a signer's up. */
const mlDsaKeysOf = (identities: readonly IdentityRow[]) =>
    Object.fromEntries(
        identities.map((identity) => [sha(identity.mlDsaPublicKey), b64(identity.mlDsaPublicKey)]),
    );

type CheckedRoster = {
    roster: Roster;
    digest: string;
    next: StoredChain;
    parsed: groupsRepository.ParsedRoster;
};

/*
 * A roster checked as every device will check it, continuing the stored
 * chain (checkNextRoster with the identities of every entry whose keys
 * changed, F3), then by the server's own rules: signed by the uploader; no
 * changed entry moved back to an identity older than the one its entry named
 * before (decision Q6). An entry marked left with the keys the head names
 * needs no identity, so a deleted account's departure can always be marked.
 * With `takeover`, the statement it comes with, the two are checked together:
 * neither is taken alone.
 */
async function checkRoster(
    group: GroupRow,
    chain: StoredChain,
    wire: SignedStatementWire,
    uploader: string,
    takeover?: SignedGroupStatement,
): Promise<CheckedRoster> {
    const signed = signedOf(wire);
    let roster: Roster;
    try {
        roster = parseRoster(signed.statement);
    } catch {
        throw invalid('roster');
    }
    if (roster.groupId !== group.id || roster.kind !== group.kind) throw invalid('roster-group');
    if (roster.signerUserId !== uploader) throw forbidden('A roster is uploaded by its signer.');
    const previous = chain.roster;
    checkStandInNamed(roster, previous);
    const changedKeys = roster.members.filter((entry) => {
        const before = rosterEntry(previous, entry.userId);
        return !before || !sameKeys(before, entry);
    });
    const identities = await groupsRepository.identitiesOf([
        ...new Set([...changedKeys.map((entry) => entry.userId), uploader]),
    ]);
    for (const entry of changedKeys) {
        const before = rosterEntry(previous, entry.userId);
        if (!before) continue;
        const own = identities.get(entry.userId) ?? [];
        const now = own.find((identity) => names(entry, identity));
        const was = own.find((identity) => names(before, identity));
        if (now && was && now.keyVersion < was.keyVersion) throw invalid('rollback');
    }
    const signerKeys = identities.get(uploader) ?? [];
    const mlDsaKeys = mlDsaKeysOf(signerKeys);
    const theirs = Object.fromEntries(
        changedKeys.map((entry) => [
            entry.userId,
            (identities.get(entry.userId) ?? []).map(served),
        ]),
    );
    let next: StoredChain;
    try {
        next = takeover
            ? await checkNextTakeover(chain, takeover, signed, mlDsaKeys, theirs)
            : await checkNextRoster(chain, signed, mlDsaKeys, theirs);
    } catch {
        throw invalid('roster-chain');
    }
    // The key the signer's identity signature verified under: their entry's on the roster before.
    const signerEntry = rosterEntry(previous, uploader);
    const signerMlDsa = signerKeys.find(
        (identity) => sha(identity.mlDsaPublicKey) === signerEntry?.mlDsaPublicKeyDigest,
    );
    if (!signerMlDsa) throw invalid('signer-key');
    const parsed = {
        ...statementRow(signed),
        version: roster.rosterVersion,
        previousDigest: Buffer.from(roster.previousRosterDigest, 'base64url'),
        groupKeyVersion: roster.groupKeyVersion,
        signerUserId: roster.signerUserId,
        signerMlDsaPublicKey: signerMlDsa.mlDsaPublicKey,
        changes: roster.members
            .filter((entry) => entry.sinceVersion === roster.rosterVersion)
            .map((entry) => {
                const before = rosterEntry(previous, entry.userId);
                return {
                    userId: entry.userId,
                    status: entry.status,
                    roles: entry.roles,
                    rekeyed: before !== undefined && !sameKeys(before, entry),
                };
            }),
        dropsHolder: next.droppedHolder,
        commitments: commitmentsOf(roster),
    } as groupsRepository.ParsedRoster;
    return { roster, digest: next.rosterDigest, next, parsed };
}

/*
 * A list names a stand-in only once the switch is on (docs/groups-design.md 3.7). Off again, a family that
 * has one goes on changing its list, and nobody else is named. There is room in one call for the seals of
 * everybody who manages the family and the stand-in, or taking over could never be stored.
 */
function checkStandInNamed(roster: Roster, previous: Roster) {
    const named = standInOf(roster);
    if (named === null) return;
    if (!identityV3.identity && named !== standInOf(previous)) throw invalid('stand-in');
    const managers = roster.members.filter((entry) => activeWith(entry, 'members')).length;
    if (managers >= MAX_SEALS_PER_CALL) throw invalid('stand-in-managers');
}

/*
 * Every area key and root commitment a roster's key rows list (design 2.6,
 * 2.10), as bytes: the repository refuses one another group listed already.
 */
function commitmentsOf(roster: Roster) {
    return (roster.areas ?? []).flatMap((row) =>
        row.retired
            ? []
            : [row.commitment, ...(row.rootCommitment ? [row.rootCommitment] : [])].map((at) =>
                  Buffer.from(at, 'base64url'),
              ),
    );
}

/* A succession checked as every device will check it, continuing the chain after the call's roster. */
async function checkSuccession(
    group: GroupRow,
    chain: StoredChain,
    wire: SignedStatementWire,
    uploader: string,
) {
    const signed = signedOf(wire);
    let succession: ReturnType<typeof parseGroupSuccession>;
    try {
        succession = parseGroupSuccession(signed.statement);
    } catch {
        throw invalid('succession');
    }
    if (succession.groupId !== group.id) throw invalid('succession-group');
    if (succession.signerUserId !== uploader)
        throw forbidden('A succession is uploaded by its signer.');
    const signerKeys = (await groupsRepository.identitiesOf([uploader])).get(uploader) ?? [];
    let next: StoredChain;
    try {
        next = await checkNextSuccession(chain, signed, mlDsaKeysOf(signerKeys));
    } catch {
        throw invalid('succession-chain');
    }
    const signerEntry = rosterEntry(chain.roster, uploader);
    const signerMlDsa = signerKeys.find(
        (identity) => sha(identity.mlDsaPublicKey) === signerEntry?.mlDsaPublicKeyDigest,
    );
    if (!signerMlDsa) throw invalid('signer-key');
    return { next, parsed: successionRow(signed, succession, signerMlDsa, signerMlDsa) };
}

/* A checked succession or take-over as it is stored: signed under `signer`'s key, the new one made by `maker`. */
function successionRow(
    signed: SignedGroupStatement,
    succession: GroupKeySuccession,
    signer: IdentityRow,
    maker: IdentityRow,
) {
    const newMlDsaPublicKey = Buffer.from(succession.newMlDsaPublicKey, 'base64url');
    const replaced = Buffer.from(succession.oldMlDsaPublicKey, 'base64url').length;
    if (!mayMakeGroupKey(newMlDsaPublicKey.length, maker, replaced)) throw invalid('group-key');
    return {
        ...statementRow(signed),
        oldVersion: succession.oldVersion,
        newVersion: succession.newVersion,
        lastRosterVersion: succession.lastRosterVersion,
        lastRosterDigest: Buffer.from(succession.lastRosterDigest, 'base64url'),
        newEd25519PublicKey: Buffer.from(succession.newEd25519PublicKey, 'base64url'),
        newMlDsaPublicKey,
        signerUserId: succession.signerUserId,
        signerMlDsaPublicKey: signer.mlDsaPublicKey,
    } as groupsRepository.ParsedSuccession;
}

/*
 * A take-over checked as every device will check it (docs/groups-design.md 3.7): the statement and its list
 * together. The size of the new family key goes by the keys the stand-in's entry names on that list, which
 * may be newer than the ones both are signed with.
 */
async function checkTakeover(
    group: GroupRow,
    chain: StoredChain,
    call: { takeover: SignedStatementWire; roster: SignedStatementWire },
    uploader: string,
) {
    const signed = signedOf(call.takeover);
    let takeover: GroupKeySuccession;
    try {
        takeover = parseGroupTakeover(signed.statement);
    } catch {
        throw invalid('takeover');
    }
    if (takeover.groupId !== group.id) throw invalid('takeover-group');
    if (takeover.signerUserId !== uploader)
        throw forbidden('A take-over is uploaded by its signer.');
    const checked = await checkRoster(group, chain, call.roster, uploader, signed);
    const own = (await groupsRepository.identitiesOf([uploader])).get(uploader) ?? [];
    const before = rosterEntry(chain.roster, uploader);
    const after = rosterEntry(checked.roster, uploader);
    const signer = own.find(
        (identity) => sha(identity.mlDsaPublicKey) === before?.mlDsaPublicKeyDigest,
    );
    const present = own.find((identity) => after && names(after, identity));
    if (!signer || !present) throw invalid('signer-key');
    return {
        ...checked,
        succession: successionRow(signed, takeover, signer, present),
        identities: own,
    };
}

/* ------------------------------------------------------------------------- */
/* Seals and grants                                                           */
/* ------------------------------------------------------------------------- */

/* Rosters by version, parsed once: the call's own (not stored yet) or stored ones. */
function rosterLookup(groupId: string, own: { roster: Roster; digest: string } | null) {
    const seen = new Map<number, { roster: Roster; digest: string } | null>();
    if (own) seen.set(own.roster.rosterVersion, own);
    return async (version: number) => {
        if (!seen.has(version)) {
            const row = await groupsRepository.getRoster(groupId, version);
            seen.set(
                version,
                row ? { roster: parseRoster(row.statement), digest: b64(row.digest) } : null,
            );
        }
        return seen.get(version) ?? null;
    };
}

/*
 * The keys the uploader must have signed a seal or grant with, by their entry
 * on the roster it names: the Ed25519 key from the entry, the ML-DSA key one
 * of their identities whose digest the entry names. Null when they aren't an
 * active member there.
 */
function sealerOn(
    named: { roster: Roster },
    uploader: string,
    uploaderIdentities: readonly IdentityRow[],
): HybridPublicKey | null {
    const entry = rosterEntry(named.roster, uploader);
    if (!activeWith(entry)) return null;
    const mlDsa = uploaderIdentities.find(
        (identity) => sha(identity.mlDsaPublicKey) === entry!.mlDsaPublicKeyDigest,
    );
    if (!mlDsa) return null;
    return {
        signingPublicKey: Buffer.from(entry!.signingPublicKey, 'base64url'),
        mlDsaPublicKey: mlDsa.mlDsaPublicKey,
    };
}

/*
 * The size of the ML-KEM key each member's entry names, which with the
 * sealer's own keys says what form a seal to them has. Keys nobody had never
 * get here: checkNextRoster refuses the list that names them. An account
 * deleted since has no identity left: its seals are taken for version 2 ones,
 * and the repository refuses them (refuseFutureKeys).
 */
async function kemSizes(entries: readonly RosterMember[]) {
    const identities = await groupsRepository.identitiesOf([
        ...new Set(entries.map((entry) => entry.userId)),
    ]);
    return (entry: RosterMember) =>
        identities.get(entry.userId)?.find((identity) => names(entry, identity))?.kemPublicKey
            .length ?? SIZES.mlKem[768].publicKey;
}

const KEY_SEAL_BYTES = [SIZES.group[1].keySeal, ...Object.values(SIZES.groupV2.keySeal)];
const GRANT_BYTES = [SIZES.group[1].areaGrant, ...Object.values(SIZES.groupV2.areaGrant)];

/*
 * Seals of the group seed: to an active `members` holder on the head, at
 * the exact key version their entry names, of the head's group key, naming a
 * roster on the stored chain by version and digest, signed by the uploader
 * under their entry there.
 */
async function checkSeals(
    groupId: string,
    seals: readonly SealWire[],
    head: Roster,
    groupKeyVersion: number,
    rosterAt: ReturnType<typeof rosterLookup>,
    uploader: string,
    uploaderIdentities: readonly IdentityRow[],
): Promise<groupsRepository.SealInput[]> {
    if (seals.length > MAX_SEALS_PER_CALL) throw invalid('too-many-seals');
    const out: groupsRepository.SealInput[] = [];
    const kemSize = await kemSizes(
        seals.flatMap((seal) => rosterEntry(head, seal.holderUserId) ?? []),
    );
    for (const seal of seals) {
        const envelope = bytes(seal.envelope, KEY_SEAL_BYTES, 'seal');
        const holder = rosterEntry(head, seal.holderUserId);
        if (!activeWith(holder, 'members') || holder!.keyVersion !== seal.holderKeyVersion)
            throw new GroupError('members-changed', REFUSED, 409, { reason: 'seal-holder' });
        if (seal.groupKeyVersion !== groupKeyVersion) throw invalid('seal-key-version');
        const named = await rosterAt(seal.rosterVersion);
        if (!named || named.digest !== seal.rosterDigest) throw invalid('seal-roster');
        const ctx = {
            groupId,
            groupKeyVersion: seal.groupKeyVersion,
            holderUserId: seal.holderUserId,
            holderKeyVersion: seal.holderKeyVersion,
            sealerUserId: uploader,
            rosterVersion: seal.rosterVersion,
            rosterDigest: seal.rosterDigest,
        };
        const sealer = sealerOn(named, uploader, uploaderIdentities);
        if (!sealer || !(await groupKeySealHolds(envelope, ctx, sealer, kemSize(holder!))))
            throw invalid('seal-signature');
        out.push({
            ...ctx,
            rosterDigest: bytes(seal.rosterDigest, 32, 'seal'),
            envelope,
        });
    }
    return out;
}

/*
 * Area grants: to an active member on the head at the exact key version
 * their entry names, of an area version the chain lists, naming a roster on
 * the stored chain, signed by the uploader under their entry there.
 */
async function checkGrants(
    groupId: string,
    grants: readonly GrantWire[],
    head: Roster,
    chain: StoredChain,
    rosterAt: ReturnType<typeof rosterLookup>,
    uploader: string,
    uploaderIdentities: readonly IdentityRow[],
): Promise<groupsRepository.GrantInput[]> {
    if (grants.length > MAX_GRANTS_PER_CALL) throw invalid('too-many-grants');
    const out: groupsRepository.GrantInput[] = [];
    const kemSize = await kemSizes(
        grants.flatMap((grant) => rosterEntry(head, grant.granteeUserId) ?? []),
    );
    for (const grant of grants) {
        const envelope = bytes(grant.envelope, GRANT_BYTES, 'grant');
        const grantee = rosterEntry(head, grant.granteeUserId);
        if (!activeWith(grantee) || grantee!.keyVersion !== grant.granteeKeyVersion)
            throw new GroupError('members-changed', REFUSED, 409, { reason: 'grantee' });
        // A deleted family folder is granted no more (docs/groups-design.md 2.10).
        if (chain.retiredAreas.includes(grant.workspaceId)) throw invalid('grant-area-retired');
        if ((chain.areaKeys[grant.workspaceId]?.length ?? 0) < grant.workspaceKeyVersion)
            throw invalid('grant-area-version');
        const named = await rosterAt(grant.rosterVersion);
        if (!named || named.digest !== grant.rosterDigest) throw invalid('grant-roster');
        const ctx = {
            groupId,
            workspaceId: grant.workspaceId,
            workspaceKeyVersion: grant.workspaceKeyVersion,
            granteeUserId: grant.granteeUserId,
            granteeKeyVersion: grant.granteeKeyVersion,
            granterUserId: uploader,
            rosterVersion: grant.rosterVersion,
            rosterDigest: grant.rosterDigest,
        };
        const sealer = sealerOn(named, uploader, uploaderIdentities);
        if (!sealer || !(await areaGrantHolds(envelope, ctx, sealer, kemSize(grantee!))))
            throw invalid('grant-signature');
        out.push({ ...ctx, rosterDigest: bytes(grant.rosterDigest, 32, 'grant'), envelope });
    }
    return out;
}

/*
 * The area rows a roster carries must be exactly what the call writes: a new
 * area at version 1 on the area route, one row per rotation the call
 * carries, at its new version, and a tombstone only for the area the delete
 * route deletes (docs/groups-design.md 2.10). A row with no write behind it
 * (an area the server does not have, a rotation that never happens, a
 * tombstone standing in for a rotation's row) would list a key the group's
 * files are not under, or retire an area the server still serves.
 */
function checkAreaRows(
    roster: Roster,
    expected: readonly { workspaceId: string; version: number; retired?: boolean }[],
) {
    const rows = (roster.areas ?? [])
        .map((row) => `${row.workspaceId}:${row.workspaceKeyVersion}:${row.retired === true}`)
        .sort();
    const want = expected
        .map((row) => `${row.workspaceId}:${row.version}:${row.retired === true}`)
        .sort();
    if (rows.length !== want.length || rows.some((row, i) => row !== want[i]))
        throw invalid('area-rows');
}

function requireArray<T>(value: readonly T[], reason: string) {
    if (!Array.isArray(value)) throw invalid(reason);
    return value;
}

function rotationInputs(rotations: readonly RotationWire[]): groupsRepository.RotationInput[] {
    if (rotations.length > MAX_ROTATIONS_PER_CALL) throw invalid('too-many-rotations');
    return rotations.map((rotation) => {
        if (!rotation.root.rotated) throw invalid('rotation-root');
        return {
            workspaceId: rotation.workspaceId,
            fromVersion: rotation.fromVersion,
            toVersion: rotation.toVersion,
            targetEpoch: rotation.targetEpoch,
            root: rotatedNodeInput(rotation.root),
            halves: requestHalves(rotation.halves),
            // The old root key under the new area key: what opens the unrotated rest (option A).
            previousRootKeyEnvelope: bytes(
                rotation.previousRootKeyEnvelope,
                SIZES.keyEnvelope,
                'rotation-root-previous',
            ),
            selfGrant: selfGrantInput(rotation.selfGrant, rotation.workspaceId),
            documents: rotationDocuments(rotation.documents),
        };
    });
}

/*
 * A rotation's re-sealed documents, each checked as a document write checks it,
 * and all of them within what a workspace may hold (Drive's limits): re-sealing
 * at a larger padding must not carry an area past them, or the next rotation
 * would no longer fit a roster body. Which ones, against the area, the
 * repository checks under its lock.
 */
function rotationDocuments(documents: RotationWire['documents']) {
    const decoded = requireArray(documents, 'rotation-documents').map((document) => {
        try {
            return rotatedDocumentInput(document);
        } catch {
            throw invalid('rotation-documents');
        }
    });
    const bytes = decoded.reduce((sum, document) => sum + document.envelope.length, 0);
    if (decoded.length > WORKSPACE_DOCUMENT_KINDS || bytes > WORKSPACE_DOCUMENT_BYTES)
        throw invalid('rotation-documents');
    return decoded;
}

/* ------------------------------------------------------------------------- */
/* Answers                                                                    */
/* ------------------------------------------------------------------------- */

function headView(head: groupsRepository.Head): Head {
    return {
        version: head.rosterVersion,
        digest: b64(head.rosterDigest),
        revision: head.revision,
        groupKeyVersion: head.groupKeyVersion,
    };
}

/*
 * The family's payer is leaving or being removed while a change to its plan holds the plan's
 * claim (a resume, a raise, the dissolve job): billing's own "in progress" sentence.
 */
function planBusy() {
    return new GroupError('busy', 'This plan is already changing. Try again in a moment.', 409);
}

/* A chain write's answer: the new head, or the refusal as the route's error. */
function chainAnswer(result: groupsRepository.ChainResult): Head & { replayed: boolean } {
    switch (result.status) {
        case 'ok':
        case 'replayed':
            return { ...headView(result), replayed: result.status === 'replayed' };
        case 'stale':
            throw new GroupError(
                'stale',
                'The family changed meanwhile. Reload and try again.',
                409,
                {
                    head: headView(result.head),
                    roster: result.roster
                        ? {
                              version: result.roster.version,
                              digest: b64(result.roster.digest),
                              ...statementWire(result.roster),
                          }
                        : undefined,
                    succession: result.succession ? statementWire(result.succession) : undefined,
                },
            );
        case 'seats':
            throw new GroupError(
                'seats',
                // Without billing a family has a fixed number of places and nobody to buy more.
                billingEnabled()
                    ? 'Every place is taken. Ask whoever pays for the plan to add one.'
                    : 'This family is full.',
                402,
                { used: result.used, limit: result.limit },
            );
        case 'left-due':
            throw new GroupError(
                'left-due',
                'A manager needs to finish an earlier change first. Try again later.',
                409,
                { userIds: result.userIds },
            );
        case 'members-changed':
            throw new GroupError(
                'members-changed',
                'The group’s members changed. Reload and try again.',
                409,
                { reason: result.reason },
            );
        case 'succession-due':
            throw new GroupError(
                'succession-due',
                'The group key must be replaced before the member list changes again.',
                409,
            );
        case 'not-pending':
            throw new GroupError('not-pending', 'This person has not accepted an invitation.', 409);
        case 'in-family':
            throw newcomerInFamily();
        case 'pool-full':
            throw poolFull();
        case 'epoch-stale':
            throw new GroupError(
                'epoch-stale',
                'This folder is being updated. Try again in a moment.',
                409,
            );
        case 'root-moved':
            throw new GroupError(
                'root-moved',
                'This folder is being updated. Try again in a moment.',
                409,
            );
        case 'root-mid-rotation':
            throw new GroupError(
                'root-mid-rotation',
                'This folder is stuck in an update. Contact whoever runs this server.',
                409,
            );
        case 'document-stale':
            throw new GroupError(
                'document-stale',
                'This folder is being updated. Try again in a moment.',
                409,
                { workspaceId: result.workspaceId, kind: result.kind, stale: result.stale },
            );
        case 'rotating':
            throw new GroupError(
                'rotating',
                'A folder is still being updated. Try again in a moment.',
                409,
                {
                    workspaceId: result.workspaceId,
                    rotationId: result.rotationId,
                    nodeId: result.nodeId,
                    targetEpoch: result.targetEpoch,
                },
            );
        case 'takeover-not-due':
            throw takeoverNotDue(result.readyAt);
        case 'held':
            throw paused();
        case 'area-limit':
            throw new GroupError(
                'area-limit',
                `A family can have at most ${result.limit} folders here.`,
                409,
                { limit: result.limit },
            );
        case 'forbidden':
            throw forbidden();
        case 'not-member':
            throw notMember();
        case 'busy':
            throw planBusy();
        // Removing the payer of a plan that renews (asked again under the plan's lock).
        case 'pays':
            throw paysForPlan();
        case 'unavailable':
            throw unavailable();
        case 'invalid':
            throw invalid(result.reason);
    }
}

/* ------------------------------------------------------------------------- */
/* Writing the chain                                                          */
/* ------------------------------------------------------------------------- */

/*
 * Every roster route: the roster (and the succession it carries) checked
 * against the stored chain, the area rows against the call, every seal and
 * grant against the sealer's entry, then the repository under the lock.
 */
async function writeChain(
    groupId: string,
    uploader: string,
    call: RosterCall & { expectedRevision: number },
    route: groupsRepository.ChainRoute,
    options: {
        newArea?: { workspaceId: string };
        admitIdentity?: string;
        /*
         * Runs once every check has passed and before anything is written: an
         * admission's paid place, a removal's lapsed plan. It throws to stop the write.
         */
        beforeAppend?: () => Promise<void>;
        /*
         * The write's own rules run first in a rolled-back transaction (appendChain's
         * `preview`), and beforeAppend only once they pass: a removal never ends a plan the
         * write then refuses (the last `billing` holder, a member list a departure overtook).
         * Only a race between the preview and the write remains.
         */
        previewFirst?: boolean;
        /* The delete route's area: its tombstone, at the version after the chain's latest. */
        retireArea?: string;
    } = {},
) {
    const found = await membershipOf(groupId, uploader, 'members');
    const group = found.group;
    const { chain, revision } = await storedChain(group);
    // A resend is only compared, never written: it answers even when the budget is spent.
    if (revision !== call.expectedRevision) return answerResend(groupId, uploader, call);
    // Rosters are kept forever: their pace is bounded per group, charged only when one is stored.
    const budget = rosterBudget(groupId);
    await budget.check();
    // A roster after one that dropped a holder waits for the succession (the core refuses it too).
    if (chain.successionDue)
        throw new GroupError(
            'succession-due',
            'The group key must be replaced before the member list changes again.',
            409,
        );
    const checked = await checkRoster(group, chain, call.roster, uploader);
    if (options.admitIdentity) {
        // A newcomer's entry names the identity the words check compared: their current one, or the
        // one they upgraded from since.
        const entry = rosterEntry(checked.roster, options.admitIdentity);
        const theirs =
            (await groupsRepository.identitiesOf([options.admitIdentity])).get(
                options.admitIdentity,
            ) ?? [];
        if (!entry || !namesPresent(entry, theirs)) throw invalid('admit-identity');
    }
    const rotations = rotationInputs(call.rotations ?? []);
    checkAreaRows(checked.roster, [
        ...(options.newArea ? [{ workspaceId: options.newArea.workspaceId, version: 1 }] : []),
        ...rotations.map((rotation) => ({
            workspaceId: rotation.workspaceId,
            version: rotation.toVersion,
        })),
        ...(options.retireArea
            ? [
                  {
                      workspaceId: options.retireArea,
                      version: (chain.areaKeys[options.retireArea]?.length ?? 0) + 1,
                      retired: true,
                  },
              ]
            : []),
    ]);
    let after = checked.next;
    let succession: groupsRepository.ParsedSuccession | undefined;
    if (call.succession) {
        const checkedSuccession = await checkSuccession(group, after, call.succession, uploader);
        after = checkedSuccession.next;
        succession = checkedSuccession.parsed;
    }
    const uploaderIdentities =
        (await groupsRepository.identitiesOf([uploader])).get(uploader) ?? [];
    const rosterAt = rosterLookup(groupId, { roster: checked.roster, digest: checked.digest });
    const seals = await checkSeals(
        groupId,
        call.seals ?? [],
        checked.roster,
        after.groupKeyVersion,
        rosterAt,
        uploader,
        uploaderIdentities,
    );
    if (succession)
        await requireSealsCoverHolders(
            groupId,
            checked.roster,
            seals,
            after.groupKeyVersion,
            route.kind === 'admit' ? route.userId : null,
        );
    // Everyone the roster newly gives `members` gets the current group key in the same call:
    // a holder without the seed could never sign, and might be left the last one.
    for (const entry of checked.roster.members)
        if (
            activeWith(entry, 'members') &&
            !activeWith(rosterEntry(chain.roster, entry.userId), 'members') &&
            !seals.some(
                (seal) =>
                    seal.holderUserId === entry.userId &&
                    seal.groupKeyVersion === after.groupKeyVersion,
            )
        )
            throw invalid('holder-seal');
    const grants = await checkGrants(
        groupId,
        call.grants ?? [],
        checked.roster,
        after,
        rosterAt,
        uploader,
        uploaderIdentities,
    );
    await requireGrantsOwed(
        groupId,
        checked.roster,
        [
            ...rotations.map((r) => ({ workspaceId: r.workspaceId, version: r.toVersion })),
            ...(options.newArea ? [{ workspaceId: options.newArea.workspaceId, version: 1 }] : []),
        ],
        grants,
        route.kind === 'admit' ? route.userId : null,
        options.retireArea ?? null,
    );
    const write = {
        groupId,
        uploaderUserId: uploader,
        expectedRevision: call.expectedRevision,
        route,
        roster: checked.parsed,
        succession,
        seals,
        grants,
        rotations,
        cache: storedRecord(after),
    };
    if (options.previewFirst) {
        const would = await groupsRepository.appendChain({ ...write, preview: true });
        if (would.status !== 'ok') return chainAnswer(would);
    }
    await options.beforeAppend?.();
    const result = await groupsRepository.appendChain(write);
    if (result.status === 'ok') await budget.charge();
    return chainAnswer(result);
}

/*
 * A call built on another revision than the chain's, above or below it: a
 * resend of what is already stored (a replay, answered with the head), or a
 * loser (stale, with the winner). Its statements are parsed only for their
 * places, and the repository only compares them (classifyResend): nothing
 * unchecked is ever handed to a write, whatever the revision is by then.
 */
async function answerResend(...resend: Parameters<typeof classifyResend>) {
    return chainAnswer(await classifyResend(...resend));
}
async function classifyResend(
    groupId: string,
    uploader: string,
    call: { roster?: SignedStatementWire; succession?: SignedStatementWire },
    { takeover = false }: { takeover?: boolean } = {},
) {
    let roster: { version: number; statement: Buffer } | undefined;
    let succession: { oldVersion: number; statement: Buffer } | undefined;
    try {
        if (call.roster) {
            const statement = bytes(call.roster.statement, null, 'statement');
            roster = { version: parseRoster(statement).rosterVersion, statement };
        }
        if (call.succession) {
            const statement = bytes(call.succession.statement, null, 'statement');
            const parse = takeover ? parseGroupTakeover : parseGroupSuccession;
            succession = { oldVersion: parse(statement).oldVersion, statement };
        }
    } catch {
        throw invalid('statement');
    }
    return groupsRepository.classifyResend({
        groupId,
        uploaderUserId: uploader,
        roster,
        succession,
        takeover,
    });
}

/*
 * The group's roster budget (60 an hour, 500 a day): checked before the work,
 * charged only for a roster actually stored, so refused, stale and replayed
 * calls cost nothing and one holder's junk cannot lock everyone else out.
 */
function rosterBudget(groupId: string) {
    const buckets = [
        { name: `groups:roster:hour:${groupId}`, count: 60, windowMs: 60 * 60 * 1000 },
        { name: `groups:roster:day:${groupId}`, count: 500, windowMs: DAY },
    ];
    return {
        async check() {
            for (const bucket of buckets)
                if (!(await authRepository.rateLimitHasRoom(hashBucket(bucket.name), bucket.count)))
                    throw new GroupError('rate-limited', 'Too many tries. Try again later.', 429);
        },
        async charge() {
            for (const bucket of buckets)
                await authRepository.consumeRateLimit(
                    hashBucket(bucket.name),
                    bucket.count,
                    bucket.windowMs,
                );
        },
    };
}

/*
 * Grants owed in a family, where every member opens every area. A rotation
 * carries the new key's grant to every remaining active member (as many as a
 * call holds; the rest go through route 22), and no roster lands while an
 * active member lacks a grant of an area's current key, unless this call
 * carries it. Otherwise a remover whose device dies after the call leaves the
 * others unable to read, or to finish the rotation's walk, for good.
 */
async function requireGrantsOwed(
    groupId: string,
    head: Roster,
    keyed: readonly { workspaceId: string; version: number }[],
    grants: readonly groupsRepository.GrantInput[],
    admitted: string | null,
    /* The area this call deletes: nobody is owed its key any more. */
    retiring: string | null = null,
) {
    const granted = new Set(
        grants.map((g) => `${g.workspaceId}:${g.workspaceKeyVersion}:${g.granteeUserId}`),
    );
    const grantedTo = new Set(grants.map((g) => `${g.workspaceId}:${g.granteeUserId}`));
    const active = new Set(await groupsRepository.listActiveMemberIds(groupId, null, 100_000));
    // The newcomer too: a rotation in their admission is owed to them like everyone else.
    const remaining = head.members.filter(
        (entry) => activeWith(entry) && (active.has(entry.userId) || entry.userId === admitted),
    );
    // A newcomer is owed every area's current key; a new or rotated area's key is owed to all.
    const areas = admitted ? await groupsRepository.listAreas(groupId) : [];
    const owed = [
        ...keyed.flatMap((area) =>
            remaining.map((entry) => `${area.workspaceId}:${area.version}:${entry.userId}`),
        ),
        ...areas
            .filter((area) => !keyed.some((k) => k.workspaceId === area.workspaceId))
            .map((area) => `${area.workspaceId}:${area.workspaceKeyVersion}:${admitted}`),
    ];
    const missing = owed.filter((key) => !granted.has(key));
    // All of them when they fit in one call; otherwise a full call, and route 22 for the rest.
    if (
        missing.length > 0 &&
        (owed.length <= MAX_GRANTS_PER_CALL || grants.length < MAX_GRANTS_PER_CALL)
    )
        throw invalid('rotation-grants');
    const rotated = new Set(keyed.map((area) => area.workspaceId));
    const unpaid = (await groupsRepository.missingGrants(groupId)).filter(
        (gap) =>
            gap.workspaceId !== retiring &&
            !rotated.has(gap.workspaceId) &&
            !grantedTo.has(`${gap.workspaceId}:${gap.userId}`),
    );
    if (unpaid.length > 0)
        throw new GroupError(
            'grants-due',
            'Some members still need the key to a shared folder. Send their grants first.',
            409,
            { missing: unpaid },
        );
}

/*
 * A new group key's seals go to exactly the `members` holders of the roster
 * as it leaves the group: its active `members` entries who are active members
 * (whatever roles the database still has for them, so a promotion in the same
 * roster counts) or the person the call admits. Someone the roster still lists
 * who has left, or whose account is gone, is due to be marked left, not sealed
 * to (a seal to them could never be stored, and the succession would wedge).
 */
async function requireSealsCoverHolders(
    groupId: string,
    head: Roster,
    seals: readonly Pick<groupsRepository.SealInput, 'groupKeyVersion' | 'holderUserId'>[],
    groupKeyVersion: number,
    admitted: string | null,
    refusal: () => GroupError = () => invalid('succession-seals'),
) {
    const active = new Set(await groupsRepository.listActiveMemberIds(groupId, null, 100_000));
    if (admitted) active.add(admitted);
    const holders = head.members
        .filter((entry) => activeWith(entry, 'members') && active.has(entry.userId))
        .map((entry) => entry.userId)
        .sort();
    const sealed = seals
        .filter((seal) => seal.groupKeyVersion === groupKeyVersion)
        .map((seal) => seal.holderUserId)
        .sort();
    if (holders.length !== sealed.length || holders.some((holder, i) => holder !== sealed[i]))
        throw refusal();
}

/* ------------------------------------------------------------------------- */
/* Routes                                                                     */
/* ------------------------------------------------------------------------- */

function groupView(group: GroupRow) {
    return {
        id: group.id,
        kind: group.kind,
        name: group.name,
        rosterVersion: group.rosterVersion,
        groupKeyVersion: group.groupKeyVersion,
        revision: group.chainRevision,
    };
}

function groupName(name: string) {
    const checked = checkGroupName(name);
    if (checked === null)
        throw new GroupError('invalid', `Use a name between 1 and ${GROUP_NAME_MAX} characters.`);
    return checked;
}

/* JSON with every object's keys sorted: the same call always gives the same text. */
function canonicalJson(value: unknown): string {
    if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
    if (value !== null && typeof value === 'object')
        // An undefined value is left out, as JSON.stringify leaves it out: absent, not null.
        return `{${Object.keys(value)
            .filter((key) => (value as Record<string, unknown>)[key] !== undefined)
            .sort()
            .map(
                (key) =>
                    `${JSON.stringify(key)}:${canonicalJson((value as Record<string, unknown>)[key])}`,
            )
            .join(',')}}`;
    return JSON.stringify(value) ?? 'null';
}

/*
 * F7 on route 1: a resend of a creation that landed (the very call stored,
 * byte for byte, from its creator, still an active member) is a replay,
 * answered before anything that can change after it landed is checked: the
 * creator's current identity (replaced on another device), their seals' key
 * versions, the rate limits. It was checked when it was stored, and nothing is
 * written now. Anything else, a different call for a stored id or the same
 * call from someone else, takes the full path and its refusals.
 */
async function storedCreation(userId: string, groupId: string, digest: Buffer) {
    const found = await groupsRepository.getGroupFor(groupId, userId);
    if (!found || found.group.creatorUserId !== userId || found.membership.state !== 'active')
        return null;
    return found.group.creationDigest?.equals(digest) ? found.group : null;
}

/* Route 1: a new family, its first roster, the creator's seal, and its first area with its root. */
export async function createGroup(userId: string, body: CreateGroupBody) {
    if (body.kind !== 'family')
        throw new GroupError(
            'unsupported',
            'Company groups are not available on this server yet.',
            409,
        );
    const creationDigest = createHash('sha256').update(canonicalJson(body)).digest();
    const stored = await storedCreation(userId, body.id, creationDigest);
    if (stored) return { group: groupView(stored), replayed: true };
    // Before anything is spent or checked: the repository asks again under the creator's lock.
    // This very family, landed since storedCreation looked, is the repository's replay to answer.
    const family = await groupsRepository.familyOf(userId);
    if (family && family.groupId !== body.id) throw inYourFamily(family);
    // Nor while waiting to join one: once let in it would be theirs, and this one refused then.
    const waiting = await groupsRepository.waitingFamilyOf(userId);
    if (waiting) throw waitingToJoin(waiting);
    await limit(`groups:create:user:${userId}`, 5, DAY);
    await limit('groups:create:global', 1000, 60 * 60 * 1000);
    const name = groupName(body.name);
    const firstKeys = {
        ed25519PublicKey: b64(bytes(body.groupKey.ed25519PublicKey, 32, 'group-key')),
        mlDsaPublicKey: b64(bytes(body.groupKey.mlDsaPublicKey, GROUP_ML_DSA_BYTES, 'group-key')),
    };
    const signed = signedOf(body.roster);
    let roster: Roster;
    try {
        roster = parseRoster(signed.statement);
    } catch {
        throw invalid('roster');
    }
    if (roster.groupId !== body.id || roster.kind !== 'family' || roster.signerUserId !== userId)
        throw invalid('roster-group');
    const identities = (await groupsRepository.identitiesOf([userId])).get(userId) ?? [];
    let chain: StoredChain;
    try {
        chain = await acceptStoredChain({
            groupId: body.id,
            firstKeys,
            rosters: [signed],
            successions: [],
            mlDsaKeys: Object.fromEntries(
                identities.map((identity) => [
                    sha(identity.mlDsaPublicKey),
                    b64(identity.mlDsaPublicKey),
                ]),
            ),
            cache: null,
        });
    } catch {
        throw invalid('roster-chain');
    }
    // The creator's entry is their current identity, or the one they upgraded from since.
    const entry = rosterEntry(roster, userId);
    if (!entry || !namesPresent(entry, identities)) throw invalid('creator-identity');
    const area = body.area;
    checkAreaRows(roster, [{ workspaceId: area.workspaceId, version: 1 }]);
    if (!madeFor('node', area.workspaceId, area.root.id, area.root.idSeed))
        throw invalid('area-root-id');
    const digest = chain.rosterDigest;
    const rosterAt = rosterLookup(body.id, { roster, digest });
    const [keySeal] = await checkSeals(
        body.id,
        [
            {
                groupKeyVersion: 1,
                holderUserId: userId,
                holderKeyVersion: entry.keyVersion,
                rosterVersion: 1,
                rosterDigest: digest,
                envelope: body.keySeal.envelope,
            },
        ],
        roster,
        1,
        rosterAt,
        userId,
        identities,
    );
    const grants = await checkGrants(
        body.id,
        [
            {
                workspaceId: area.workspaceId,
                workspaceKeyVersion: 1,
                granteeUserId: userId,
                granteeKeyVersion: entry.keyVersion,
                rosterVersion: 1,
                rosterDigest: digest,
                envelope: area.grant.envelope,
            },
        ],
        roster,
        chain,
        rosterAt,
        userId,
        identities,
    );
    const signerMlDsa = identities.find(
        (identity) => sha(identity.mlDsaPublicKey) === entry.mlDsaPublicKeyDigest,
    )!;
    const firstMlDsaPublicKey = Buffer.from(firstKeys.mlDsaPublicKey, 'base64url');
    if (!mayMakeGroupKey(firstMlDsaPublicKey.length, signerMlDsa)) throw invalid('group-key');
    const result = await groupsRepository.createGroup({
        id: body.id,
        idSeed: body.idSeed,
        kind: 'family',
        name,
        creatorUserId: userId,
        firstEd25519PublicKey: bytes(firstKeys.ed25519PublicKey, 32, 'group-key'),
        firstMlDsaPublicKey,
        roster: {
            ...statementRow(signed),
            version: 1,
            previousDigest: null,
            groupKeyVersion: 1,
            signerUserId: userId,
            signerMlDsaPublicKey: signerMlDsa.mlDsaPublicKey,
            changes: roster.members.map((member) => ({
                userId: member.userId,
                status: member.status,
                roles: member.roles,
            })),
            dropsHolder: false,
            commitments: commitmentsOf(roster),
        } as groupsRepository.ParsedRoster,
        keySeal: keySeal!,
        area: areaInput(area),
        grants,
        cache: storedRecord(chain),
        ownedLimit: groupsEnv.GROUP_OWNED_LIMIT,
        creationDigest,
        pooled: billingEnabled(),
    });
    switch (result.status) {
        case 'group-limit':
            throw new GroupError(
                'group-limit',
                `You can create at most ${result.limit} groups on this server.`,
                409,
                { limit: result.limit },
            );
        case 'area-limit':
            throw new GroupError('area-limit', 'This group has no room for another folder.', 409);
        case 'waiting-to-join':
            throw waitingToJoin(result.family);
        case 'in-family': {
            // Admitted elsewhere between the check above and the write. The index's answer
            // names no family: read it, and if they've already left it too, let them retry.
            const now = result.family ?? (await groupsRepository.familyOf(userId));
            if (now) throw inYourFamily(now);
            throw unavailable();
        }
        case 'created':
        case 'replayed': {
            const group = await groupsRepository.getGroupRow(body.id);
            return { group: groupView(group!), replayed: result.status === 'replayed' };
        }
        case 'taken':
            throw new GroupError('exists', 'This group id is already in use.', 409);
        case 'forbidden':
            throw forbidden();
        case 'unavailable':
            throw unavailable();
        case 'invalid':
            throw invalid(result.reason);
    }
}

function areaInput(area: AreaWire, limit?: number): groupsRepository.AreaInput {
    return {
        limit,
        workspaceId: area.workspaceId,
        idSeed: area.idSeed,
        // With billing on the group's pool is the allowance (group_storage): an area has none of its own.
        quotaBytes: billingEnabled() ? 0n : groupsEnv.GROUP_AREA_QUOTA_BYTES,
        selfGrant: selfGrantInput(area.selfGrant, area.workspaceId),
        root: {
            id: area.root.id,
            envelopes: nodeEnvelopesInput({
                keyEpoch: area.root.keyEpoch,
                parentKeyEpoch: area.root.parentKeyEpoch,
                keyEnvelope: area.root.keyEnvelope,
                metadataEnvelope: area.root.metadataEnvelope,
                metadataSignature: area.root.metadataSignature,
            }),
            halves: requestHalves(area.halves),
        },
    };
}

/* Route 2: the account's groups. */
export async function listGroups(userId: string) {
    return {
        groups: (await groupsRepository.listGroupsFor(userId)).map((group) => ({
            id: group.id,
            kind: group.kind,
            name: group.name,
            roles: group.roles,
            state: group.state,
            rosterVersion: group.rosterVersion,
            groupKeyVersion: group.groupKeyVersion,
            ...(group.state === 'active' && group.standInUserId && group.readyAt
                ? takeoverView({ userId: group.standInUserId, readyAt: group.readyAt })
                : {}),
        })),
    };
}

/* A stand-in taking over, as every member of the family sees it: left out while none runs. */
const takeoverView = (running: { userId: string; readyAt: Date }) => ({
    takeover: { userId: running.userId, readyAt: running.readyAt.toISOString() },
});

/* Route 3's `due`: `grants` for every active member, the rest for `members` holders only. */
export type GroupDue = {
    grants: { workspaceId: string; userId: string }[];
    markLeft?: string[];
    foldIn?: string[];
    succession?: boolean;
    rotations?: string[];
    holds?: { userId: string; heldBy: string | null; expiresAt: string }[];
};

/*
 * Route 3: the group, its members and seats, and what is due. For every
 * active member, the grants they could fill (route 22): members owed an
 * area's current key where the caller holds it, so a gap is closed by whoever
 * sees it first instead of only surfacing when a holder's roster is refused.
 * For `members` holders also: departures to mark left, members whose identity
 * moved on from their entry (to fold in), a succession, areas to rotate and
 * live holds.
 */
export async function getGroup(userId: string, groupId: string) {
    const found = await membershipOf(groupId, userId, 'accepted');
    const group = found.group;
    const members = await groupsRepository.listMembers(groupId);
    const seats = {
        used: await groupsRepository.seatsUsed(groupId),
        limit: group.seatLimit ?? seatLimitDefault(),
    };
    const running =
        found.membership.state === 'active' ? await groupsRepository.takeoverOf(groupId) : null;
    let due: GroupDue | undefined;
    if (found.membership.state === 'active')
        due = { grants: await groupsRepository.fillableGrants(groupId, userId) };
    if (due && found.membership.roles.includes('members')) {
        const head = await groupsRepository.getRoster(groupId, group.rosterVersion);
        const roster = head ? parseRoster(head.statement) : null;
        const active = members.filter((member) => member.state === 'active');
        const identities = await groupsRepository.identitiesOf(active.map((m) => m.userId));
        const foldIn = active
            .filter((member) => {
                const entry = roster ? rosterEntry(roster, member.userId) : undefined;
                const current = (identities.get(member.userId) ?? []).find((i) => i.current);
                return entry && current && !names(entry, current);
            })
            .map((member) => member.userId);
        due = {
            ...due,
            markLeft: (await groupsRepository.listDepartures(groupId)).map((d) => d.userId),
            foldIn,
            succession: group.successionDue,
            rotations: await groupsRepository.listRotationsDue(groupId),
            // Holds are unsigned: every holder sees who holds whom, so one cannot be silent.
            holds: (await groupsRepository.listHolds(groupId)).map((h) => ({
                userId: h.userId,
                heldBy: h.heldBy,
                expiresAt: h.expiresAt.toISOString(),
            })),
        };
    }
    return {
        group: groupView(group),
        head: headView(found.head),
        // Names are the server's word (rosters carry none): the address goes beside them (D10),
        // for active members only. Someone who only accepted (they proved an inbox, nothing else)
        // sees who manages the family, whom they compare words with; a member who doesn't manage
        // it sees who is in it or waiting, never who left or was turned down.
        members: members
            .filter((member) =>
                found.membership.state !== 'active'
                    ? member.state === 'active' && member.roles.includes('members')
                    : found.membership.roles.includes('members') ||
                      member.state === 'active' ||
                      member.state === 'accepted',
            )
            .map((member) => ({
                userId: member.userId,
                name: member.name,
                email: member.state === 'active' ? member.email : null,
                state: member.state,
                roles: member.roles,
            })),
        seats,
        ...(running ? takeoverView(running) : {}),
        ...(due ? { due } : {}),
    };
}

/* Route 4. */
export async function renameGroup(userId: string, groupId: string, input: { name: string }) {
    await membershipOf(groupId, userId, 'members');
    const group = await groupsRepository.renameGroup(groupId, groupName(input.name));
    if (!group) throw notMember();
    return { group: groupView(group) };
}

/*
 * Route 5: rosters after `after`, a page at a time, every succession from key
 * version 1, the version 1 keys, and every ML-DSA key a signer in the page or
 * a succession used, by digest (stored with the statements, so a deleted
 * signer's history still verifies).
 */
export async function getRosters(
    userId: string,
    groupId: string,
    query: { after?: number; limit?: number },
    /*
     * Whether the client reads a take-over (GROUP_WRITE_TAKEOVER): one that doesn't would refuse the
     * whole list and say it couldn't check the family, so it is told to update instead.
     */
    { readsTakeovers = true }: { readsTakeovers?: boolean } = {},
) {
    const found = await membershipOf(groupId, userId, 'accepted');
    const page = await groupsRepository.listRosters(groupId, {
        after: query.after,
        limit: Math.min(query.limit ?? ROSTER_PAGE, ROSTER_PAGE),
        maxBytes: ROSTER_PAGE_BYTES,
    });
    const successions = await groupsRepository.listSuccessions(groupId);
    if (
        !readsTakeovers &&
        successions.some((row) => parseSuccessionOrTakeover(row.statement).takeover)
    )
        throw new GroupError('unsupported', 'Reload the page to update HushOS.', 426);
    const signerKeys = Object.fromEntries(
        [...page.rosters, ...successions].map((row) => [
            sha(row.signerMlDsaPublicKey),
            b64(row.signerMlDsaPublicKey),
        ]),
    );
    return {
        rosters: page.rosters.map((row) => ({ version: row.version, ...statementWire(row) })),
        successions: successions.map(statementWire),
        firstKeys: firstKeysOf(found.group),
        signerKeys,
        head: headView(found.head),
        next: page.next,
    };
}

/*
 * What an upgrade's link doesn't name of the keys it replaced: their ML-KEM key, and the statement they
 * were published with, which says it was theirs. A member list may name them until a manager puts it right.
 */
function withReplaced(
    served: ServedLink,
    { oldKemPublicKey, oldKeysSignature }: authRepository.IdentityLinkRow,
) {
    if (!('kind' in served) || served.kind !== 'upgrade' || !oldKemPublicKey || !oldKeysSignature)
        return served;
    const replaced = { kemPublicKey: b64(oldKemPublicKey), keysSignature: b64(oldKeysSignature) };
    return { ...served, replaced };
}

/*
 * The ML-KEM key an entry names, when it isn't the account's present one. Every identity an account had is
 * kept (moveIdentityOn), and a list never names another, so it is there as long as the account is. Whoever
 * seals to it checks it against the entry's digest.
 */
function listedKem(entry: RosterMember, identities: readonly IdentityRow[]) {
    const listed = identities.find((identity) => names(entry, identity));
    return !listed || listed.current ? {} : { listedKemPublicKey: b64(listed.kemPublicKey) };
}

/*
 * Route 6: the identity and succession links (consent included) of every
 * entry on the head roster, those marked left among them, in user id order a
 * page of accounts at a time: what verdicts and seal openers need, which the
 * contacts routes serve only one at a time. A former member's records still
 * need their links to tell a retired key from a stranger's; an account that is
 * gone has no identity and no links (null and []). Where the head still names
 * earlier keys of theirs, `listedKemPublicKey` is the ML-KEM key it names: what
 * is sealed to them goes to that one until a list names their present keys.
 */
export async function getIdentities(userId: string, groupId: string, after: string | null) {
    const found = await membershipOf(groupId, userId, 'active');
    const head = await groupsRepository.getRoster(groupId, found.group.rosterVersion);
    if (!head) throw unavailable();
    const entries = new Map(
        parseRoster(head.statement).members.map((entry) => [entry.userId, entry]),
    );
    const ids = [...entries.keys()]
        .sort()
        .filter((memberId) => after === null || memberId > after.toLowerCase());
    const page = ids.slice(0, IDENTITY_PAGE);
    const identities = await groupsRepository.identitiesOf(page);
    const memberships = await groupsRepository.membershipsOf(groupId, page);
    const out = [];
    for (const memberId of page) {
        const current = (identities.get(memberId) ?? []).find((identity) => identity.current);
        const links = (await authRepository.successionChain(memberId, 1)) ?? [];
        // A former member's links stop where their membership did: keys they made since are
        // none of the group's business. No departure time on record (they accepted a new
        // invitation since, or the account is gone): none at all.
        const membership = memberships.get(memberId);
        const until = membership?.state === 'active' ? null : (membership?.leftAt ?? new Date(0));
        out.push({
            userId: memberId,
            identity: current ? served(current) : null,
            ...listedKem(entries.get(memberId)!, identities.get(memberId) ?? []),
            links: links
                .filter((link) => until === null || link.replacedAt <= until)
                .flatMap((link) => encodeLink(link).map((served) => withReplaced(served, link))),
        });
    }
    return { identities: out, next: ids.length > page.length ? page.at(-1)! : null };
}

/* Route 7: fold-ins and marking departures left (with the rotations and succession that brings). */
export async function postRoster(userId: string, groupId: string, call: RosterCall) {
    return writeChain(groupId, userId, call, { kind: 'roster' });
}

/* Route 8: the caller's seal of the current group key. */
export async function getKeySeal(userId: string, groupId: string) {
    await membershipOf(groupId, userId, 'members');
    const seal = await groupsRepository.keySealFor(groupId, userId);
    if (!seal)
        throw new GroupError('no-seal', 'Nobody has sealed the current group key to you yet.', 409);
    return {
        groupKeyVersion: seal.groupKeyVersion,
        holderKeyVersion: seal.holderKeyVersion,
        sealerUserId: seal.sealerUserId,
        rosterVersion: seal.rosterVersion,
        rosterDigest: b64(seal.rosterDigest),
        envelope: b64(seal.envelope),
    };
}

/*
 * Grants and seals outside a roster (routes 9 and 22): checked against the
 * head and the stored chain as a roster's are, then stored under the lock on
 * the repository's overwrite rules.
 */
async function storeOutsideChain(
    userId: string,
    groupId: string,
    input: { seals?: SealWire[]; grants?: GrantWire[] },
    need: Need,
) {
    const found = await membershipOf(groupId, userId, need);
    const { chain } = await storedChain(found.group);
    const identities = (await groupsRepository.identitiesOf([userId])).get(userId) ?? [];
    const rosterAt = rosterLookup(groupId, null);
    const seals = await checkSeals(
        groupId,
        input.seals ?? [],
        chain.roster,
        chain.groupKeyVersion,
        rosterAt,
        userId,
        identities,
    );
    const grants = await checkGrants(
        groupId,
        input.grants ?? [],
        chain.roster,
        chain,
        rosterAt,
        userId,
        identities,
    );
    const result = await groupsRepository.storeGrants({
        groupId,
        uploaderUserId: userId,
        seals,
        grants,
    });
    switch (result.status) {
        case 'ok':
            return { stored: result.stored };
        case 'not-member':
            throw notMember();
        case 'forbidden':
            throw forbidden();
        case 'unavailable':
            throw unavailable();
        case 'members-changed':
            throw new GroupError('members-changed', REFUSED, 409, { reason: result.reason });
        case 'invalid':
            throw invalid(result.reason);
    }
}

/* Route 9: re-sealing the group seed to holders whose identity was folded in. */
export async function putKeySeals(userId: string, groupId: string, input: { seals: SealWire[] }) {
    return storeOutsideChain(userId, groupId, { seals: input.seals }, 'members');
}

/* Route 10: a succession on its own, with its seals to every remaining holder. */
export async function postSuccession(
    userId: string,
    groupId: string,
    input: { expectedRevision: number; succession: SignedStatementWire; seals: SealWire[] },
) {
    const found = await membershipOf(groupId, userId, 'members');
    const { chain, revision } = await storedChain(found.group);
    if (revision !== input.expectedRevision)
        return answerResend(groupId, userId, { succession: input.succession });
    const { next, parsed } = await checkSuccession(found.group, chain, input.succession, userId);
    const identities = (await groupsRepository.identitiesOf([userId])).get(userId) ?? [];
    const seals = await checkSeals(
        groupId,
        input.seals,
        chain.roster,
        next.groupKeyVersion,
        rosterLookup(groupId, null),
        userId,
        identities,
    );
    await requireSealsCoverHolders(groupId, chain.roster, seals, next.groupKeyVersion, null);
    return chainAnswer(
        await groupsRepository.appendChain({
            groupId,
            uploaderUserId: userId,
            expectedRevision: input.expectedRevision,
            route: { kind: 'succession' },
            succession: parsed,
            seals,
            cache: storedRecord(next),
        }),
    );
}

/* ------------------------------------------------------------------------- */
/* The stand-in taking over (docs/groups-design.md 3.7)                       */
/* ------------------------------------------------------------------------- */

/* Asking and taking over wait for the switch. Stopping doesn't: what began while it was on can be stopped. */
function requireTakeovers() {
    if (!identityV3.identity)
        throw new GroupError('unsupported', 'This server does not offer this yet.', 409);
}

/* Route 31: the stand-in asks, and may take over 30 days later. */
export async function askTakeover(userId: string, groupId: string) {
    await membershipOf(groupId, userId, 'active');
    requireTakeovers();
    const result = await groupsRepository.askTakeover(groupId, userId);
    switch (result.status) {
        case 'running':
            return { userId, readyAt: result.readyAt.toISOString() };
        case 'wait':
            throw new GroupError(
                'takeover-wait',
                'Somebody asked less than 30 days ago. Try again later.',
                409,
                { readyAt: result.readyAt.toISOString() },
            );
        case 'held':
            throw paused();
        case 'forbidden':
            throw forbidden('Only the family’s stand-in can do that.');
        case 'not-member':
            throw notMember();
        case 'unavailable':
            throw unavailable();
    }
}

/* Route 32: somebody who manages the family stops it, or the stand-in takes it back. */
export async function stopTakeover(userId: string, groupId: string) {
    await membershipOf(groupId, userId, 'active');
    const result = await groupsRepository.stopTakeover(groupId, userId);
    switch (result.status) {
        case 'ok':
            return { stopped: result.stopped };
        case 'forbidden':
            throw forbidden();
        case 'not-member':
            throw notMember();
        case 'unavailable':
            throw unavailable();
    }
}

/*
 * Route 33: the stand-in takes over. The statement and its list are checked together, the new family key's
 * seals go to exactly those who manage the family on that list and are still in it, and all of it is stored
 * in one step. Neither departures nor folder keys that somebody is owed hold it up, and it needs no plan.
 */
export async function finishTakeover(
    userId: string,
    groupId: string,
    call: {
        expectedRevision: number;
        takeover: SignedStatementWire;
        roster: SignedStatementWire;
        seals: SealWire[];
    },
) {
    const { group } = await membershipOf(groupId, userId, 'active');
    requireTakeovers();
    const { chain, revision } = await storedChain(group);
    if (revision !== call.expectedRevision)
        return answerResend(
            groupId,
            userId,
            { roster: call.roster, succession: call.takeover },
            { takeover: true },
        );
    const refused = await takeoverRefused(groupId, userId);
    if (refused) {
        // The same call, sent twice, may have landed since this one read the family.
        const landed = await classifyResend(
            groupId,
            userId,
            { roster: call.roster, succession: call.takeover },
            { takeover: true },
        );
        if (landed.status === 'replayed') return chainAnswer(landed);
        throw refused;
    }
    const budget = rosterBudget(groupId);
    await budget.check();
    const checked = await checkTakeover(group, chain, call, userId);
    checkAreaRows(checked.roster, []);
    const { groupKeyVersion } = checked.next;
    if (call.seals.some((seal) => seal.groupKeyVersion !== groupKeyVersion))
        throw invalid('seal-key-version');
    // A manager who left since the stand-in's device read the family, or whose account is gone: it makes the
    // call again. Asked before the seals are checked, which takes the keys an account has.
    const covered = () =>
        requireSealsCoverHolders(
            groupId,
            checked.roster,
            call.seals,
            groupKeyVersion,
            null,
            () => new GroupError('members-changed', REFUSED, 409, { reason: 'takeover-seals' }),
        );
    await covered();
    const seals = await checkSeals(
        groupId,
        call.seals,
        checked.roster,
        groupKeyVersion,
        rosterLookup(groupId, { roster: checked.roster, digest: checked.digest }),
        userId,
        checked.identities,
    ).catch(async (error: unknown) => {
        // An account that went just now took its keys with it: that is the answer then.
        await covered();
        throw error;
    });
    const result = await groupsRepository.appendChain({
        groupId,
        uploaderUserId: userId,
        expectedRevision: call.expectedRevision,
        route: { kind: 'takeover' },
        roster: checked.parsed,
        succession: checked.succession,
        seals,
        cache: storedRecord(checked.next),
    });
    if (result.status === 'ok') await budget.charge();
    return chainAnswer(result);
}

/*
 * Null once the caller's own runs and its 30 days are over, else what to answer. Asked again under the
 * family's lock (appendChain).
 */
async function takeoverRefused(groupId: string, userId: string) {
    const running = await groupsRepository.takeoverOf(groupId);
    if (running?.userId !== userId) return takeoverNotDue(null);
    return running.due ? null : takeoverNotDue(running.readyAt);
}

/*
 * A request from an app too old to know a take-over (docs/groups-design.md 3.7). It counts as somebody who
 * manages the family being here, once: their phone may ask by itself while nobody uses it.
 */
export async function endTakeoversByOldApp(userId: string) {
    await groupsRepository.endTakeoversByOldApp(userId);
}

/*
 * With billing on, a family without a live plan invites nobody, makes no
 * family folders and takes no acceptances (docs/groups-design.md 3.5):
 * nobody could be let in, and the pool is empty. An invitation sent while a
 * plan ran stays open, so it works again once the plan is renewed. Asked
 * after the caller's own checks, so only a manager learns whether the family
 * has a plan.
 */
async function requirePlan(groupId: string, name?: string) {
    if (await familyHasPlan(groupId)) return;
    const family = name ?? (await groupsRepository.getGroupRow(groupId))?.name ?? 'this family';
    throw new GroupError(
        'no-plan',
        `Choose a plan for ${family} first, to invite people and make family folders.`,
        402,
    );
}

/* Route 11: an invitation by email, mailed with its one-time link. */
export async function invite(
    userId: string,
    groupId: string,
    input: {
        email: string;
        roles: GroupRoleWire[];
        /*
         * The inviter's signed invitation statement (docs/groups-design.md 3.2) and the id it was
         * signed for, which the invitation takes. All three or none: an older client sends none,
         * and its roles then stay only the server's word, which no admission applies.
         */
        id?: string;
        statement?: string;
        signature?: string;
    },
) {
    const found = await membershipOf(groupId, userId, 'members');
    await requirePlan(groupId, found.group.name);
    const email = input.email.trim();
    const normalizedEmail = email.toLowerCase();
    if (normalizedEmail.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedEmail))
        throw new GroupError('invalid', 'Enter a valid email address.');
    const roles = [...new Set(input.roles)].sort();
    // A family invitation asks for managing the family or nothing: the only role Let them in
    // says it gives. Organizer and guardian are given afterwards, by a manager who chose them.
    if (roles.some((role) => role !== 'members'))
        throw new GroupError('invalid', 'Choose roles a family member can have.');
    await limit(`groups:invite:group:${groupId}`, 30, DAY);
    await limit(`groups:invite:user:${userId}`, 20, 60 * 60 * 1000);
    // Per group and address: one group's invitations never use up another's for that address.
    await limit(`groups:invite:group-email:${groupId}:${normalizedEmail}`, 3, DAY);
    // Only after the attempt is counted: loading identities and checking a hybrid signature is
    // the costly part, so a caller can't make the server do it without limit.
    const signed = await signedInvitation(userId, groupId, normalizedEmail, roles, input);
    // Across groups, an address receives at most so many invitation mails: charged only per mail.
    const mailBucket = hashBucket(`groups:invite:email:${normalizedEmail}`);
    if (!(await authRepository.rateLimitHasRoom(mailBucket, 10)))
        throw new GroupError(
            'rate-limited',
            'That address has had several invitations today. Please try again tomorrow.',
            429,
        );
    const token = randomBytes(32).toString('base64url');
    const { expiresAt: signedExpiry, ...signedRow } = signed ?? {};
    const created = await groupsRepository.createInvitation({
        ...signedRow,
        groupId,
        email,
        normalizedEmail,
        tokenHash: createHash('sha256').update(token).digest(),
        roles,
        invitedBy: userId,
        // A signed invitation expires exactly when its statement says (checked above).
        expiresAt: signedExpiry ?? new Date(Date.now() + INVITATION_DAYS * DAY),
    });
    switch (created.status) {
        case 'created':
            break;
        case 'exists':
            throw new GroupError('exists', 'That address already has an open invitation.', 409);
        case 'already-member':
            throw new GroupError('already-member', 'That person is already in the group.', 409);
        case 'not-member':
            throw notMember();
        case 'unavailable':
            throw unavailable();
    }
    const inviter = await authRepository.getUserById(userId);
    try {
        await sendGroupInvitation(email, {
            inviterName: inviter?.name ?? 'A HushOS member',
            inviterEmail: inviter?.email ?? '',
            groupName: found.group.name,
            joinUrl: `${new URL('/join', appEnv.APP_ORIGIN).href}#invite=${token}`,
        });
    } catch {
        // Nobody can use an invitation whose link never left: withdraw it and say so.
        await groupsRepository.revokeInvitation(groupId, created.id);
        throw unavailable();
    }
    await authRepository.consumeRateLimit(mailBucket, 10, DAY);
    return { id: created.id, expiresAt: created.expiresAt.toISOString() };
}

/*
 * Route 11's signed invitation, checked before anything is stored: an id, its statement and
 * signature come together or not at all, and the statement must be the canonical encoding of
 * exactly this invitation (this group, that id, the address and roles it is sent with, the caller
 * as inviter, the expiry it is created with) signed by the caller's current identity
 * (checkInvitationForServer). The invitation lasts INVITATION_DAYS: a statement whose expiry is
 * not that, within SIGNED_EXPIRY_SKEW of this server's clock, is refused, and one that is sets
 * the row's expiry to the very second it names, so an admitting device that refuses a statement
 * past its expiry refuses it when the invitation ends. A statement that
 * names other roles than the invitation is refused, so the roles a manager's device applies at
 * admission are never other than the ones the invitation lists. Null when none is sent.
 */
async function signedInvitation(
    userId: string,
    groupId: string,
    email: string,
    roles: readonly string[],
    input: { id?: string; statement?: string; signature?: string },
) {
    const given = [input.id, input.statement, input.signature].filter((v) => v !== undefined);
    if (given.length === 0) return null;
    const refused = () =>
        new GroupError('invalid', 'This invitation could not be checked. Reload and try again.');
    if (given.length !== 3) throw refused();
    const current = ((await groupsRepository.identitiesOf([userId])).get(userId) ?? []).filter(
        (identity) => identity.current,
    );
    let expiresAt: number;
    try {
        expiresAt = parseInvitation(Buffer.from(input.statement!, 'base64url')).expiresAt;
    } catch {
        throw refused();
    }
    const due = (Date.now() + INVITATION_DAYS * DAY) / 1000;
    if (Math.abs(expiresAt - due) > SIGNED_EXPIRY_SKEW / 1000) throw refused();
    try {
        await checkInvitationForServer(
            { statement: input.statement!, signature: input.signature! },
            { groupId, invitationId: input.id!, email, roles, inviterUserId: userId, expiresAt },
            current.map((identity) => ({
                keyVersion: identity.keyVersion,
                signingPublicKey: b64(identity.signingPublicKey),
                mlDsaPublicKey: b64(identity.mlDsaPublicKey),
            })),
        );
    } catch {
        throw refused();
    }
    return {
        id: input.id!,
        statement: Buffer.from(input.statement!, 'base64url'),
        signature: Buffer.from(input.signature!, 'base64url'),
        expiresAt: new Date(expiresAt * 1000),
    };
}

/* How far a signed invitation's expiry may be from INVITATION_DAYS on this server's clock: the inviter's clock and the time the request takes. */
const SIGNED_EXPIRY_SKEW = 5 * 60 * 1000;

/* Route 12. */
export async function listInvitations(userId: string, groupId: string) {
    await membershipOf(groupId, userId, 'members');
    return {
        invitations: (await groupsRepository.listOpenInvitations(groupId)).map((row) => ({
            id: row.id,
            email: row.email,
            roles: row.roles,
            invitedBy: row.invitedBy,
            expiresAt: row.expiresAt.toISOString(),
        })),
    };
}

/* Route 13. */
export async function revokeInvitation(userId: string, groupId: string, invitationId: string) {
    await membershipOf(groupId, userId, 'members');
    if ((await groupsRepository.revokeInvitation(groupId, invitationId)) !== 'revoked')
        throw new GroupError('gone', 'This invitation is no longer open.', 410);
    return { revoked: true as const };
}

const invitationHash = (token: string) => {
    if (!/^[A-Za-z0-9_-]{43}$/.test(token))
        throw new GroupError('gone', 'This invitation is no longer open.', 410);
    return createHash('sha256').update(token).digest();
};

/* Route 14: what an invitation is, for a signed-in account. No chain and no member list. */
export async function openInvitation(userId: string, token: string, address: string) {
    await limit(`invitations:open:address:${address}`, 30, 15 * 60 * 1000);
    await limit(`invitations:open:user:${userId}`, 30, 15 * 60 * 1000);
    const found = await groupsRepository.openInvitation(invitationHash(token), userId);
    if (!found) throw new GroupError('gone', 'This invitation is no longer open.', 410);
    // Someone else's invitation, forwarded or seen over a shoulder: nothing about the family.
    if (!found.forAccount)
        throw new GroupError(
            'email-mismatch',
            'This invitation is for another email address. Sign in with that one.',
            403,
        );
    // The caller's own family, so the join page can say to leave it first; never this one.
    const family = found.group.kind === 'family' ? await groupsRepository.familyOf(userId) : null;
    return {
        inFamily: family && family.groupId !== found.group.id ? family : null,
        invitationId: found.invitation.id,
        groupId: found.group.id,
        kind: found.group.kind,
        name: found.group.name,
        // The inviter's address is in the invitation email already; names are the server's word.
        inviter: found.inviter?.id
            ? { id: found.inviter.id, name: found.inviter.name, email: found.inviter.email }
            : null,
        roles: found.invitation.roles,
        expiresAt: found.invitation.expiresAt.toISOString(),
    };
}

/*
 * Route 14b: the open invitations to this account's own address, for Account
 * → Family. Each is accepted from its emailed link, never from here.
 */
export async function listMyInvitations(userId: string) {
    return {
        invitations: (await groupsRepository.openInvitationsFor(userId)).map((row) => ({
            id: row.id,
            name: row.name,
            inviterName: row.inviterName,
            expiresAt: row.expiresAt.toISOString(),
        })),
    };
}

/* Route 15: binds the invitation to the signed-in account, which must hold the invited address. */
export async function acceptInvitation(userId: string, token: string, address: string) {
    await limit(`invitations:accept:address:${address}`, 30, 15 * 60 * 1000);
    await limit(`invitations:accept:user:${userId}`, 10, 15 * 60 * 1000);
    const opened = await groupsRepository.openInvitation(invitationHash(token), userId);
    // Someone else's invitation: refused before anything below names the family.
    if (opened && !opened.forAccount)
        throw new GroupError(
            'email-mismatch',
            'This invitation is for another email address. Sign in with that one.',
            403,
        );
    // One family per account, before the plan: leaving theirs is the first thing they must do.
    if (opened?.group.kind === 'family') {
        const family = await groupsRepository.familyOf(userId);
        if (family && family.groupId !== opened.group.id)
            throw inYourFamily(family, opened.group.name);
    }
    // A family whose plan lapsed takes nobody new: accepting would only wait for a place.
    if (opened && !(await familyHasPlan(opened.group.id)))
        throw new GroupError(
            'no-plan',
            `Nobody can join ${opened.group.name} until it has a plan. Then this invitation works again.`,
            402,
            { invitee: true },
        );
    const result = await groupsRepository.acceptInvitation({
        tokenHash: invitationHash(token),
        userId,
    });
    switch (result.status) {
        case 'accepted':
            return { groupId: result.groupId, state: 'accepted' as const };
        case 'gone':
            throw new GroupError('gone', 'This invitation is no longer open.', 410);
        case 'email-mismatch':
            throw new GroupError(
                'email-mismatch',
                'This invitation is for another email address. Sign in with that one.',
                403,
            );
        case 'already-member':
            throw new GroupError('already-member', 'You are already in this group.', 409);
        case 'in-family':
            throw inYourFamily(result.family, opened?.group.name ?? 'this family');
        case 'unavailable':
            throw unavailable();
    }
}

/* Route 16: who accepted and waits, with the identity the words check compares. */
export async function listPending(userId: string, groupId: string) {
    await membershipOf(groupId, userId, 'members');
    const rows = await groupsRepository.listPending(groupId);
    const identities = await groupsRepository.identitiesOf(rows.map((row) => row.userId));
    return {
        pending: rows.map((row) => {
            const current = (identities.get(row.userId) ?? []).find((i) => i.current);
            return {
                userId: row.userId,
                name: row.name,
                email: row.email,
                roles: row.invitationRoles ?? [],
                acceptedAt: row.acceptedAt?.toISOString() ?? null,
                identity: current ? served(current) : null,
                inFamily: row.inFamily,
                // The inviter's signed statement, for the admitting device to check and apply.
                invitation:
                    row.invitationId && row.statement && row.signature
                        ? {
                              id: row.invitationId,
                              invitedBy: row.invitedBy,
                              statement: b64(row.statement),
                              signature: b64(row.signature),
                          }
                        : null,
            };
        }),
    };
}

/*
 * The seats a group has when billing has written none: the instance default,
 * or with billing on, the organizer alone until a plan pays for more.
 */
function seatLimitDefault() {
    return billingEnabled() ? UNPAID_GROUP_SEATS : groupsEnv.GROUP_SEAT_LIMIT_DEFAULT;
}

/* An admission that billing could not give a place to: 402 `seats`, with why. */
function seatRefusal(result: Exclude<SeatResult, { status: 'ok' }>) {
    if (result.status === 'unavailable') return unavailable();
    const messages: Record<Exclude<SeatResult['status'], 'ok' | 'unavailable'>, string> = {
        'no-plan': 'Choose a family plan before letting anyone in.',
        payer: 'Every place is taken. Ask whoever pays for the plan to add one.',
        full: 'Every place in the family is taken.',
        cap: 'The family has as many members as its plan allows.',
        canceling: 'The plan is set to end. Resume it first.',
        declined: 'Your bank declined the charge. Nothing was charged and nobody was let in.',
        confirm: 'Confirm the charge with your bank, in Card and invoices, then let them in again.',
        payment: 'The payment didn’t go through. Nobody was let in.',
        unconfirmed:
            'Polar didn’t answer, so nobody was let in and a place may have been bought. Check your plan before trying again.',
        busy: 'This plan is already changing. Try again in a moment.',
        'upgrade-waiting': 'Confirm the plan change with your bank first.',
        changed:
            'The charge went through but the plan changed at the same time. Refresh to see your places.',
    };
    return new GroupError('seats', messages[result.status], 402, {
        reason: result.status,
        ...(result.status === 'confirm' || result.status === 'upgrade-waiting'
            ? { url: result.url }
            : {}),
        ...(result.status === 'cap' ? { limit: result.max } : {}),
    });
}

/*
 * Whether an admission from this client may buy a place for the payer: only
 * the web's, which says what it will cost before Let them in is pressed. The
 * phone apps keep billing read only (store payment rules), and a client this
 * server doesn't know sells nothing either. Decided from the request's
 * `HushOS-Client`, which every send of a kept call carries again.
 */
export function mayBuySeatFrom(clientName: string | null | undefined) {
    return clientName === 'web';
}

/*
 * Route 17: the admitting roster, the newcomer's grants and, with `members`,
 * their seal. With billing on, the place is paid for after every check and
 * before the write: Polar's 200 or no admission (a 402 there changed nothing).
 * `mayBuy` false (mayBuySeatFrom) never pays for one: a full plan is 402
 * `seats` with reason `full`.
 */
export async function admit(
    userId: string,
    groupId: string,
    targetId: string,
    call: RosterCall & { keySeal?: SealWire },
    {
        mayBuy = true,
        groupWrites = null,
    }: {
        mayBuy?: boolean;
        /*
         * The family-write number the client sent (GROUP_WRITE_HEADER), on every client here:
         * a newcomer whose signed invitation gives roles is let in only by a client that applies
         * them (3 and up), so an older app never lets an invited manager in as a plain member.
         */
        groupWrites?: number | null;
    } = {},
) {
    /*
     * One family per account, then whether the newcomer's own files fit in the pool's free
     * space, before the chain is checked and before a place is paid for; asked only once the
     * caller is known to manage this family, so nobody else learns whether someone is in a
     * family or how much they store. The repository asks both again under the locks.
     */
    await membershipOf(groupId, userId, 'members');
    if (
        (groupWrites ?? 0) < GROUP_WRITE_INVITED_ROLES &&
        (await groupsRepository.signedInvitationRoles(groupId, targetId)).length > 0
    )
        throw new GroupError('unsupported', 'Update HushOS to let them in.', 426);
    if (await groupsRepository.waitingButInFamily(groupId, targetId)) throw newcomerInFamily();
    if (!(await groupsRepository.admissionFitsNow(groupId, targetId))) throw poolFull();
    const answer = await writeChain(
        groupId,
        userId,
        { ...call, seals: call.keySeal ? [call.keySeal, ...(call.seals ?? [])] : call.seals },
        { kind: 'admit', userId: targetId, seatLimitDefault: seatLimitDefault() },
        {
            admitIdentity: targetId,
            beforeAppend: async () => {
                // Again after the chain checks, right before the charge: what remains is the
                // Polar call itself, which an admission elsewhere can still overtake.
                if (await groupsRepository.waitingButInFamily(groupId, targetId))
                    throw newcomerInFamily();
                if (!(await groupsRepository.admissionFitsNow(groupId, targetId))) throw poolFull();
                if (!billingEnabled()) return;
                const seat = await ensureGroupSeat(groupId, userId, { mayBuy });
                if (seat.status !== 'ok') throw seatRefusal(seat);
            },
        },
    );
    // Once committed: a newcomer pooled with a personal plan of their own has it ended, the
    // unused days refunded (docs/families-shared-pool.md 5.1). Queued only; never fails the
    // admission, and the daily reconcile catches one that couldn't be queued.
    if (billingEnabled()) await queuePlanEnding(targetId);
    return answer;
}

/* Route 18: a member's roles; taking `members` carries the succession, seals and rotations. */
export async function patchMember(
    userId: string,
    groupId: string,
    targetId: string,
    call: RosterCall & { keySeal?: SealWire },
) {
    return writeChain(
        groupId,
        userId,
        { ...call, seals: call.keySeal ? [call.keySeal, ...(call.seals ?? [])] : call.seals },
        { kind: 'member', userId: targetId },
    );
}

/*
 * Route 19: a removal, with everything it makes due in one call: the
 * succession when the roster drops a holder, and in a family a rotation of
 * every area with the new keys' grants to those who remain.
 */
export async function removeMember(
    userId: string,
    groupId: string,
    targetId: string,
    call: RosterCall & {
        /*
         * The plans the person pays for that give nothing (their subscription ids, as route 19's
         * `ends-lapsed` or the removal preview named them) that the remover confirmed end.
         */
        endsLapsed?: string[];
        /*
         * What becomes of the links that let people add files which this person made (their ids): those kept
         * go on, those stopped end, and any other takes nothing until a manager has decided.
         */
        addLinks?: { keep?: string[]; stop?: string[] };
    },
) {
    // The payer of a live plan stays until they cancel it: their card would go on being charged.
    if (await paysForGroup(groupId, targetId)) throw paysForPlan();
    // One that gives nothing (unpaid, incomplete, paused) is ended once the removal is certain:
    // after every check of the call and every rule of the write (run first and rolled back), right
    // before it is written, and only once the remover has confirmed every such plan. A removal
    // the write refuses (the family's only `billing` holder, a member list a departure overtook)
    // ends nothing. A race between that preview and the write can still refuse it after the
    // revoke; the client's retry then removes them.
    const { endsLapsed, addLinks, ...roster } = call;
    return writeChain(
        groupId,
        userId,
        roster,
        { kind: 'remove', userId: targetId, addLinks },
        {
            // Only where a plan could be ended: the write's own answer is enough otherwise.
            previewFirst: billingEnabled() && (await isFamilyPayer(groupId, targetId)),
            beforeAppend: async () => {
                await endPayersLapsedPlan(groupId, targetId, 'They', endsLapsed);
            },
        },
    );
}

/*
 * Route 19's question before a removal starts (before a demotion, a hold or a walk): the plans
 * the person pays for that give nothing, which removing them ends, for the dialog to confirm
 * first. Refused, with words, when they can't be ended (a checkout waiting on the bank, a plan
 * paid again just now); empty when there is none. For someone who holds `members`.
 */
export async function removalPreview(userId: string, groupId: string, targetId: string) {
    await membershipOf(groupId, userId, 'members');
    // Each asks Polar about the person's plans: paced per manager and family.
    await limit(`groups:lapsed-read:${groupId}:${userId}`, LAPSED_READ.count, LAPSED_READ.windowMs);
    // A live plan stops the removal before anything starts (a demotion, a hold, a walk).
    if (await paysForGroup(groupId, targetId)) throw paysForPlan();
    try {
        return lapsedAnswer((await lapsedPlansPaidBy(groupId, targetId)).plans);
    } catch (error) {
        if (!(error instanceof LapsedFamilyPlanError)) throw error;
        throw new GroupError('payer', lapsedPlanStaysRefusal(error, 'remover'), 409);
    }
}

const paysForPlan = () =>
    new GroupError('payer', 'They pay for the family’s plan. They need to cancel it first.', 409);

/*
 * Reading a person's lapsed plans asks Polar for the family's subscriptions and each of them (the
 * removal preview, and every leave or removal of a payer that answers `ends-lapsed`): twenty a
 * person per family every ten minutes.
 */
const LAPSED_READ = { count: 20, windowMs: 10 * 60 * 1000 };

/* The lapsed plans someone pays for, as an `ends-lapsed` answer names them for the dialog. */
function lapsedAnswer(plans: { id: string; name: string; status: string }[]) {
    return {
        plans: plans.map((plan) => ({
            id: plan.id,
            name: plan.name,
            standing: plan.status === 'paused' ? ('paused' as const) : ('payment-failed' as const),
        })),
    };
}

/*
 * A family plan this person pays for that gives nothing (unpaid, incomplete, paused) is
 * revoked before they leave or are removed (billing's endLapsedPlansPaidBy: its ending
 * first, a payment taken afterwards refunded whole), so it can't resume or be paid on the
 * card of someone no longer in the family. One that can't be ended stops the change.
 */
async function endPayersLapsedPlan(
    groupId: string,
    payerId: string,
    who: 'You' | 'They',
    confirmed: string[] | undefined,
    options: { dissolving?: boolean } = {},
) {
    try {
        // The reader's own pace, whoever asks: the person leaving, or the manager removing.
        if (await isFamilyPayer(groupId, payerId))
            await limit(
                `groups:lapsed-read:${groupId}:${who === 'You' ? payerId : 'removal'}`,
                LAPSED_READ.count,
                LAPSED_READ.windowMs,
            );
        const { plans, charging } = await lapsedPlansPaidBy(groupId, payerId, options);
        // Every one must be among those the person confirmed (by id): nothing ends unseen, and
        // one found since the dialog was shown is asked about again.
        const seen = new Set(confirmed ?? []);
        if (plans.some((plan) => !seen.has(plan.id))) {
            const names = plans.map((plan) => plan.name).join(' and ');
            const paused = plans.filter((plan) => plan.status === 'paused').length;
            // Paused by choice isn't unpaid: with some of each, neither is said.
            const standing = paused === 0 ? 'unpaid ' : paused === plans.length ? 'paused ' : '';
            throw new GroupError(
                'ends-lapsed',
                who === 'You'
                    ? `Your ${standing}${names} plan for the family ends at once when you leave.`
                    : `Their ${standing}${names} plan for the family ends at once when they’re removed.`,
                409,
                lapsedAnswer(plans),
            );
        }
        const ended = await endLapsedPlansForDeparture(groupId, payerId, plans, options);
        // A plan already running before the lookup (not among those to end) counts as one that
        // came back: only a leave that dissolves the family may leave it running.
        return { live: ended.live || charging, revoked: ended.revoked };
    } catch (error) {
        if (!(error instanceof LapsedFamilyPlanError)) throw error;
        throw new GroupError(
            'payer',
            lapsedPlanStaysRefusal(error, who === 'You' ? 'payer' : 'remover'),
            409,
        );
    }
}

const youPay = () =>
    new GroupError(
        'payer',
        'You pay for the family’s plan. Cancel it on the family’s page at hushos.com first; the family keeps it until the period ends.',
        409,
    );

/*
 * Route 20: leaving at once. The payer of the family's live plan is refused,
 * even when someone else holds `billing` and even as its last member, which
 * would dissolve it: their card would go on being charged for a family they
 * are not in. They hand billing over or cancel the plan first.
 */
export async function leave(
    userId: string,
    groupId: string,
    /*
     * The lapsed plans they pay for that they confirmed end (ids, as `ends-lapsed` names them);
     * `expect: 'accepted'` for declining an invitation, which withdraws only a membership still
     * waiting: one let in meanwhile is refused (`stale`, reason `admitted`) and nothing leaves.
     */
    body: {
        endsLapsed?: string[];
        expect?: 'accepted';
        /* What they were told waits in its folders, where leaving ends the family (waitingRepository). */
        waiting?: waitingRepository.WaitingTold[];
        /* Asked again: its links go off first, so that no sender can put this off for ever. */
        endLinks?: boolean;
    } = {},
) {
    const onlyAccepted = body.expect === 'accepted';
    if (!onlyAccepted && (await paysForGroup(groupId, userId))) throw youPay();
    // The leave's own rule first (its refusals end nothing), then the payer's lapsed plan, once
    // confirmed, then the leave.
    const { waiting } = body;
    if (body.endLinks) {
        const would = await groupsRepository.previewLeave(groupId, userId, {
            onlyAccepted,
            waiting: null,
        });
        if (would.status === 'dissolved') await groupsRepository.endLinksIfAlone(groupId, userId);
    }
    const preview = await groupsRepository.previewLeave(groupId, userId, { onlyAccepted, waiting });
    if (preview.status !== 'left' && preview.status !== 'dissolved') return leaveAnswer(preview);
    const ended = await endPayersLapsedPlan(groupId, userId, 'You', body.endsLapsed, {
        dissolving: preview.status === 'dissolved',
    });
    // A plan let run only because this leave dissolves the family: the write must dissolve it
    // (someone admitted meanwhile makes it an ordinary leave), or nothing is left.
    let left;
    try {
        left = await groupsRepository.leaveGroup(groupId, userId, {
            mustDissolve: ended.live,
            onlyAccepted,
            waiting,
        });
    } catch (error) {
        // More came since the preview: they stay, and the plan has gone.
        if (error instanceof waitingRepository.FilesWaitingError && ended.revoked)
            error.planStopped = 'leave';
        throw error;
    }
    return leaveAnswer(left, groupId);
}

async function leaveAnswer(result: groupsRepository.LeaveResult, groupId?: string) {
    switch (result.status) {
        case 'left':
            return { state: 'left' as const };
        case 'dissolved':
            // A plan that can still charge is set to end at its period's end, by the worker.
            if (groupId) await queueDissolvedCancel(groupId);
            return { state: 'left' as const, dissolved: true };
        case 'not-member':
            throw notMember();
        // A decline of someone let in meanwhile: they're a member now, and nothing left.
        case 'admitted':
            throw new GroupError(
                'stale',
                'The family changed meanwhile. Reload and try again.',
                409,
                {
                    reason: 'admitted',
                },
            );
        case 'organizer':
            throw new GroupError(
                'organizer',
                'Hand the group’s billing to another member before you leave.',
                409,
            );
        // The last member of a family whose plan is still paid for: leaving would dissolve it.
        case 'billed':
            throw youPay();
        case 'last-holder':
            throw new GroupError(
                'last-holder',
                'Let another member manage the group before you leave.',
                409,
            );
        case 'not-last':
            throw new GroupError(
                'payer',
                'You pay for the family’s plan. Cancel it on the family’s page at hushos.com first, or contact support.',
                409,
            );
        case 'busy':
            throw planBusy();
        // The leaver pays for a plan that renews (the route's precheck, asked again under the lock).
        case 'pays':
            throw youPay();
        case 'unavailable':
            throw unavailable();
    }
}

/* How long a hold lasts unless its target is removed or departs first. */
const HOLD_MINUTES = 15;

/*
 * Route 27: a holder pauses a member's Drive writes in the group's areas
 * ahead of removing them, so the removal's rotation cannot be overtaken.
 */
export async function hold(userId: string, groupId: string, targetId: string) {
    await membershipOf(groupId, userId, 'members');
    const result = await groupsRepository.placeHold({
        groupId,
        holderUserId: userId,
        userId: targetId,
        minutes: HOLD_MINUTES,
    });
    switch (result.status) {
        case 'placed':
            return { heldUntil: result.expiresAt.toISOString() };
        case 'held':
            throw paused();
        case 'not-member':
            throw notMember();
        case 'forbidden':
            throw forbidden();
        case 'members-changed':
            throw new GroupError('members-changed', REFUSED, 409, { reason: result.reason });
        case 'invalid':
            throw invalid(result.reason);
        case 'unavailable':
            throw unavailable();
    }
}

/* Route 26: turning down someone who accepted but was not admitted. */
export async function declinePending(userId: string, groupId: string, targetId: string) {
    const result = await groupsRepository.declinePending({
        groupId,
        holderUserId: userId,
        userId: targetId,
    });
    switch (result.status) {
        case 'declined':
            return { declined: true as const };
        case 'not-member':
            throw notMember();
        case 'forbidden':
            throw forbidden();
        case 'not-pending':
            throw new GroupError('not-pending', 'This person is not waiting to join.', 409);
        case 'unavailable':
            throw unavailable();
    }
}

/* Route 21: a new area, its roster row at version 1, its root, and grants of its key. */
export async function createArea(
    userId: string,
    groupId: string,
    call: RosterCall & { area: AreaWire },
) {
    if (!madeFor('workspace', groupId, call.area.workspaceId, call.area.idSeed))
        throw invalid('area-id');
    if (!madeFor('node', call.area.workspaceId, call.area.root.id, call.area.root.idSeed))
        throw invalid('area-root-id');
    return writeChain(
        groupId,
        userId,
        call,
        { kind: 'area', area: areaInput(call.area, groupsEnv.GROUP_AREA_LIMIT) },
        // After every check of the call, before anything is written: a plan, where plans are sold.
        {
            newArea: { workspaceId: call.area.workspaceId },
            beforeAppend: () => requirePlan(groupId),
        },
    );
}

/*
 * Deleting a family folder (docs/groups-design.md 2.10): a roster whose only
 * area row is the folder's tombstone, signed by a `members` holder like every
 * roster, and nothing else in the call. The repository marks the area deleted
 * in the same transaction; its files stay for Drive's trash retention, then
 * the purge job takes them. `waiting`: what the manager was told waits there,
 * sent through links, which goes at once (waitingRepository).
 */
export async function deleteArea(
    userId: string,
    groupId: string,
    workspaceId: string,
    { waiting, ...call }: RosterCall & { waiting?: waitingRepository.WaitingTold[] },
) {
    if (
        (call.rotations?.length ?? 0) > 0 ||
        (call.grants?.length ?? 0) > 0 ||
        (call.seals?.length ?? 0) > 0 ||
        call.succession
    )
        throw invalid('area-delete');
    return writeChain(
        groupId,
        userId,
        call,
        { kind: 'retire', workspaceId, waiting },
        { retireArea: workspaceId },
    );
}

/* Route 22: grants of an area's key, from any active member. */
export async function postGrants(
    userId: string,
    groupId: string,
    workspaceId: string,
    input: { grants: GrantWire[] },
) {
    if (input.grants.some((grant) => grant.workspaceId !== workspaceId))
        throw invalid('grant-area');
    // A grant is someone handing a member the key: never to oneself, so the table keeps that meaning.
    if (input.grants.some((grant) => grant.granteeUserId === userId)) throw invalid('self-grant');
    return storeOutsideChain(userId, groupId, { grants: input.grants }, 'active');
}

/* Route 23: the caller's own wrap of an area key, at its current version. */
export async function putSelfGrant(
    userId: string,
    groupId: string,
    workspaceId: string,
    input: { grant: SelfGrantWire },
) {
    const result = await groupsRepository.putSelfGrant({
        groupId,
        workspaceId,
        userId,
        grant: selfGrantInput(input.grant, workspaceId),
    });
    switch (result.status) {
        case 'ok':
            return { ok: true as const };
        case 'not-member':
            throw notMember();
        case 'area':
            throw invalid('area');
        case 'no-grant':
            throw new GroupError('forbidden', 'You have not been given this area’s key yet.', 403);
        case 'stale':
            throw new GroupError(
                'area-moved',
                'This folder was just updated. Reload and try again.',
                409,
            );
        case 'unavailable':
            throw unavailable();
    }
}

/*
 * Route 28: a holder replaces the area root's previous envelope (the old root
 * key under the current area key) while the roster's Drive rotation still
 * runs, when the one the rotation stored does not open.
 */
export async function putPreviousRoot(
    userId: string,
    groupId: string,
    workspaceId: string,
    input: { rotationId: string; previousRootKeyEnvelope: string },
) {
    const result = await groupsRepository.replacePreviousRoot({
        groupId,
        workspaceId,
        userId,
        rotationId: input.rotationId,
        envelope: bytes(input.previousRootKeyEnvelope, SIZES.keyEnvelope, 'rotation-root-previous'),
    });
    switch (result.status) {
        case 'ok':
            return { changeSeq: result.changeSeq };
        case 'not-member':
            throw notMember();
        case 'forbidden':
            throw forbidden();
        case 'held':
            throw paused();
        case 'area':
            throw invalid('area');
        case 'not-rotating':
            throw new GroupError(
                'not-rotating',
                'This folder was just updated. Reload and try again.',
                409,
            );
        case 'unavailable':
            throw unavailable();
    }
}

/*
 * Route 29: an area's root as a roster rotation re-keys it (route 24, or the
 * rotations a family removal carries), in the shape of Drive's rotation work:
 * the node, its versions, its live shares with their grantees' identities and
 * its live links, leaving out what a departed member granted, as the walk
 * does, and any link of a kind the device doesn't name. Only `members` holders rotate, so only they read it, and only while
 * they hold the area's current key (a grant at it from a granter still active,
 * or their own wrap of it): without it they could not open the root to re-key
 * it. A hold does not stop a roster's rotation, so it does not stop this read.
 */
export async function areaRoot(
    userId: string,
    groupId: string,
    workspaceId: string,
    linkRoles?: readonly string[],
) {
    await membershipOf(groupId, userId, 'members');
    const result = await groupsRepository.areaRootWork({
        groupId,
        workspaceId,
        userId,
        linkRoles: servedLinkRoles(linkRoles),
    });
    switch (result.status) {
        case 'ok':
            return rotationWorkView(result.root);
        // An area of another group, or none; or (never expected) an area whose root is missing,
        // which no rotation could re-key either. The caller is a holder here, so not `not-member`.
        case 'area':
            throw invalid('area');
        // As route 23 answers a member with no grant: a holder waits for one (route 22) or its
        // own wrap of the current key, then reads again.
        case 'no-key':
            throw new GroupError('forbidden', 'You have not been given this area’s key yet.', 403);
    }
}

/* Route 24: an area's key rotation, listed on a roster, with the root re-keyed in the same call. */
export async function rotateArea(
    userId: string,
    groupId: string,
    workspaceId: string,
    call: RosterCall & { rotation: RotationWire },
) {
    if (call.rotation.workspaceId !== workspaceId) throw invalid('rotation-area');
    return writeChain(
        groupId,
        userId,
        { ...call, rotations: [call.rotation, ...(call.rotations ?? [])] },
        { kind: 'rotation' },
    );
}

/*
 * Route 25's group half: every group the account is active in, with its
 * areas: their seeds, key versions and change sequences, their roots (the
 * node as Drive serves it, whose previous envelope during a rotation is the
 * old root key under the current area key), the Drive rotation running in
 * each, and the account's newest grant and self-grant to each. What
 * /drive/workspace gives for the personal space, so a client opens an area
 * the same way.
 */
export async function spaces(userId: string) {
    return (await groupsRepository.spacesFor(userId)).map((space) => ({
        space: { kind: 'group' as const, groupId: space.groupId, name: space.name },
        areas: space.areas.map((area) => ({
            workspaceId: area.workspaceId,
            idSeed: area.idSeed,
            workspaceKeyVersion: area.workspaceKeyVersion,
            changeSeq: area.changeSeq,
            root: area.root ? nodeView(area.root) : null,
            rotation: area.rotation
                ? {
                      id: area.rotation.id,
                      nodeId: area.rotation.nodeId,
                      targetEpoch: area.rotation.targetEpoch,
                      // Who started it (null: a roster's own): their device, or a manager's,
                      // walks an item's key change that stopped (lib/groups/walks.ts).
                      startedBy: area.rotation.startedBy,
                      // A manager's device started it to put something back, and has left it: anybody's.
                      ...(area.rotation.repairUntil && area.rotation.repairUntil <= new Date()
                          ? { left: true }
                          : {}),
                  }
                : null,
            grant: area.grant
                ? {
                      workspaceKeyVersion: area.grant.workspaceKeyVersion,
                      granteeKeyVersion: area.grant.granteeKeyVersion,
                      granterUserId: area.grant.granterUserId,
                      rosterVersion: area.grant.rosterVersion,
                      rosterDigest: b64(area.grant.rosterDigest),
                      envelope: b64(area.grant.envelope),
                  }
                : null,
            selfGrant: area.selfGrant
                ? {
                      version: 1 as const,
                      workspaceId: area.workspaceId,
                      keyVersion: area.selfGrant.keyVersion,
                      workspaceKeyVersion: area.selfGrant.workspaceKeyVersion,
                      wrappingSalt: b64(area.selfGrant.wrappingSalt),
                      wrappingNonce: b64(area.selfGrant.wrappingNonce),
                      encryptedKey: b64(area.selfGrant.encryptedKey),
                  }
                : null,
        })),
    }));
}

/* Whether groups are served at all: GROUPS_ENABLED. */
export function groupsEnabled() {
    return groupsEnv.GROUPS_ENABLED;
}

/*
 * The head statement's size and the group's area count, for the wrapper's per-group body cap. With
 * `takeover`, also for the stand-in whose take-over is due; for anybody else it is refused here, before
 * the body is read.
 */
export async function rosterBodyContext(
    userId: string,
    groupId: string,
    { takeover = false }: { takeover?: boolean } = {},
): Promise<
    | { status: 'not-member' | 'not-holder' }
    | { status: 'ok'; headStatementBytes: number; areas: number }
> {
    let found = await groupsRepository.getGroupFor(groupId, userId);
    // A stranger or a former member: the wipe answer. Anyone else in the group is only refused.
    if (!found) return { status: 'not-member' };
    if (found.membership.state !== 'active') return { status: 'not-holder' };
    // Somebody who manages the family already, on this route, sends again what has landed.
    if (!found.membership.roles.includes('members')) {
        if (!takeover) return { status: 'not-holder' };
        requireTakeovers();
        const refused = await takeoverRefused(groupId, userId);
        if (refused) {
            // Theirs may have landed since they were read: they manage the family now.
            const now = await groupsRepository.getGroupFor(groupId, userId);
            if (!now?.membership.roles.includes('members')) throw refused;
            found = now;
        }
    }
    const head = await groupsRepository.getRoster(groupId, found.group.rosterVersion);
    return {
        status: 'ok',
        headStatementBytes: head?.statement.length ?? 0,
        areas: (await groupsRepository.listAreas(groupId)).length,
    };
}
