import {
    ascending,
    digestOf,
    encodeStatement,
    integer,
    oneOf,
    parseStatement,
    requireCanonical,
    uuid,
} from '../primitives/canonical';
import { CryptoError } from '../primitives/errors';
import { decode, encode } from '../primitives/keys';
import { ML_DSA_PUBLIC_KEY_BYTES } from '../primitives/pq';
import {
    HYBRID_SIGNATURE_BYTES,
    digest,
    signHybrid,
    verifyHybrid,
    type HybridSigningKey,
} from '../primitives/signatures';
import { requireAccepted } from '../trust/accepted';
import type { AcceptedRosters } from './group-trust';
import { activeWith, groupRolesOf, rosterEntry, type GroupRole, type Roster } from './groups';

/*
 * The invitation statement (docs/groups-design.md 3.2, "The invitation
 * statement"; docs/optional-verification.md 3.6): what the inviter's device
 * signs when Invite someone is sent, so that the roles it asked for can be
 * applied when any manager lets the person in, with no second question.
 *
 *   ["hushos/group/invite",1,groupId,invitationId,emailDigest,roles,
 *    inviterUserId,inviterKeyVersion,expiresAt]
 *
 * - `invitationId` is chosen by the inviter's device and sent as the
 *   invitation's id (route 11), so the statement names one invitation;
 * - `emailDigest` is SHA-256 of the address as the server normalises it
 *   (trimmed, lowercase), base64url: the statement applies only to an account
 *   the admitting device is shown with that address;
 * - `roles` strictly ascending, each a role some group can have (the
 *   admitting device then holds them to the group's kind);
 * - signed with the inviter's hybrid identity signature (Ed25519 and
 *   ML-DSA-65, context `hushos/identity/v1`), the signature every roster's
 *   signer adds, over these bytes;
 * - `expiresAt` is when the invitation expires, in whole seconds since the
 *   epoch: the server makes the invitation expire then, and refuses a
 *   statement whose expiry is not the invitation's; an admitting device
 *   applies nothing from a statement past it, so an earlier invitation's
 *   statement (a cancelled one's) cannot be served again later.
 *
 * The server's word on an invitation's roles stays only its word: an
 * admission applies the statement's roles only when the admitting device
 * verifies it against the member list it committed (invitedRoles). `hushos-core`
 * (groups/invitation.rs) makes and checks the same bytes; the shared fixtures
 * pin them.
 */

const INVITE_DOMAIN = 'hushos/group/invite';
const ALL_ROLES: readonly GroupRole[] = [
    'billing',
    'data_admin',
    'guardian',
    'members',
    'recovery',
];

export type GroupInvitation = {
    groupId: string;
    invitationId: string;
    emailDigest: string;
    roles: GroupRole[];
    inviterUserId: string;
    inviterKeyVersion: number;
    /* When the invitation expires, whole seconds since the epoch. */
    expiresAt: number;
};

/* A signed invitation as route 11 takes it and route 16 serves it: base64url bytes. */
export type SignedInvitation = { statement: string; signature: string };

/* The address as the server keys invitations: trimmed and lowercase. */
export function normalizedInvitationEmail(email: string) {
    return email.trim().toLowerCase();
}

/* SHA-256 of the normalised address, base64url: the statement's `emailDigest`. */
export async function invitationEmailDigest(email: string) {
    return digest(new TextEncoder().encode(normalizedInvitationEmail(email)));
}

function invitationParts(invitation: GroupInvitation) {
    if (!Array.isArray(invitation.roles)) throw new CryptoError('Invalid invitation roles.');
    return [
        INVITE_DOMAIN,
        1,
        uuid(invitation.groupId, 'group id'),
        uuid(invitation.invitationId, 'invitation id'),
        digestOf(invitation.emailDigest, 'email digest'),
        ascending(
            invitation.roles.map((role) => oneOf(role, ALL_ROLES, 'invitation role')),
            'invitation roles',
        ),
        uuid(invitation.inviterUserId, 'user id'),
        integer(invitation.inviterKeyVersion, 'key version'),
        integer(invitation.expiresAt, 'invitation expiry'),
    ];
}

export function invitationStatement(invitation: GroupInvitation) {
    return encodeStatement(invitationParts(invitation));
}

/* The invitation a statement's bytes hold, refused unless they are its canonical encoding. */
export function parseInvitation(statement: Uint8Array): GroupInvitation {
    const parts = parseStatement(statement, 'invitation');
    if (parts.length !== 9 || parts[0] !== INVITE_DOMAIN || parts[1] !== 1)
        throw new CryptoError('Invalid invitation.');
    const invitation = {
        groupId: parts[2],
        invitationId: parts[3],
        emailDigest: parts[4],
        roles: parts[5],
        inviterUserId: parts[6],
        inviterKeyVersion: parts[7],
        expiresAt: parts[8],
    } as GroupInvitation;
    requireCanonical(statement, invitationStatement(invitation), 'invitation');
    return invitation;
}

/* The statement for `invitation`, with the inviter's hybrid identity signature over it. */
export async function signInvitation(invitation: GroupInvitation, signer: HybridSigningKey) {
    const statement = invitationStatement(invitation);
    return { statement, signature: await signHybrid(statement, signer) };
}

/* What the admitting device knows apart from the statement: who waits, and the invitation they accepted. */
export type InvitationExpectation = {
    /* The waiting person's address, as this device was shown it. */
    email: string;
    /* The invitation the server says they accepted. */
    invitationId: string;
    /* The admitting device's clock, whole seconds since the epoch. */
    now: number;
};

/*
 * The roles a signed invitation gives, checked on `roster` (the member list
 * the admitting device committed), or null when it gives none: the statement
 * must parse, be for this group, this invitation and this address, name only
 * only `members` in a family (a company's roles in a company), not be past its expiry, and carry the hybrid
 * signature of an inviter
 * the roster lists active with `members` at the key version it names, under
 * their entry's Ed25519 key and the served ML-DSA key only if the entry names
 * it by digest. An inviter who has since left, lost the role or moved to other
 * keys gives nothing. Never throws: anything that does not hold is null, and
 * the person is let in as a plain member.
 */
export async function invitedRolesOn(
    roster: Roster,
    signed: { statement: Uint8Array; signature: Uint8Array },
    inviterMlDsaPublicKey: Uint8Array,
    expected: InvitationExpectation,
): Promise<GroupRole[] | null> {
    try {
        const invitation = parseInvitation(signed.statement);
        if (invitation.groupId !== roster.groupId) return null;
        if (invitation.invitationId !== expected.invitationId.toLowerCase()) return null;
        if (invitation.emailDigest !== (await invitationEmailDigest(expected.email))) return null;
        if (!(expected.now < invitation.expiresAt)) return null;
        // A family invitation gives managing the family or nothing: the only role Let them in
        // says it gives (route 11 takes no other). A company's roles are its kind's.
        const allowed: readonly GroupRole[] =
            roster.kind === 'family' ? ['members'] : groupRolesOf(roster.kind);
        if (invitation.roles.some((role) => !allowed.includes(role))) return null;
        const inviter = rosterEntry(roster, invitation.inviterUserId);
        if (!activeWith(inviter, 'members')) return null;
        if (inviter!.keyVersion !== invitation.inviterKeyVersion) return null;
        if (
            signed.signature.length !== HYBRID_SIGNATURE_BYTES ||
            inviterMlDsaPublicKey.length !== ML_DSA_PUBLIC_KEY_BYTES ||
            (await digest(inviterMlDsaPublicKey)) !== inviter!.mlDsaPublicKeyDigest
        )
            return null;
        const holds = await verifyHybrid(signed.statement, signed.signature, {
            signingPublicKey: decode(inviter!.signingPublicKey, 32),
            mlDsaPublicKey: inviterMlDsaPublicKey,
        });
        return holds ? invitation.roles : null;
    } catch {
        return null;
    }
}

/* invitedRolesOn over the head of the chain this device accepted. */
export async function invitedRoles(
    chain: AcceptedRosters,
    signed: { statement: Uint8Array; signature: Uint8Array },
    inviterMlDsaPublicKey: Uint8Array,
    expected: InvitationExpectation,
) {
    requireAccepted(chain);
    return invitedRolesOn(chain.roster, signed, inviterMlDsaPublicKey, expected);
}

/*
 * The server's check of an invitation route 11 is given (docs/groups-server.md
 * 4, route 11): the statement is the canonical encoding of exactly this
 * invitation (its group, its id, the address and roles it is sent with, the
 * caller as inviter at the key version of the identity it was signed with,
 * the expiry the invitation is created with), and the signature holds under
 * that identity. The server cannot tell whether
 * the inviter manages the family as their devices see it; every admitting
 * device checks that again (invitedRoles). Throws on anything that does not hold.
 */
export async function checkInvitationForServer(
    signed: SignedInvitation,
    expected: {
        groupId: string;
        invitationId: string;
        email: string;
        roles: readonly string[];
        inviterUserId: string;
        /* The invitation row's expiry, whole seconds since the epoch. */
        expiresAt: number;
    },
    identities: readonly { keyVersion: number; signingPublicKey: string; mlDsaPublicKey: string }[],
) {
    const statement = decode(signed.statement);
    const signature = decode(signed.signature);
    const invitation = parseInvitation(statement);
    const refused = () => new CryptoError('Invalid invitation.');
    if (
        invitation.groupId !== expected.groupId ||
        invitation.invitationId !== expected.invitationId ||
        invitation.inviterUserId !== expected.inviterUserId ||
        invitation.expiresAt !== expected.expiresAt ||
        invitation.emailDigest !== (await invitationEmailDigest(expected.email)) ||
        invitation.roles.join() !== [...new Set(expected.roles)].sort().join()
    )
        throw refused();
    const identity = identities.find((at) => at.keyVersion === invitation.inviterKeyVersion);
    if (!identity) throw refused();
    const holds = await verifyHybrid(statement, signature, {
        signingPublicKey: decode(identity.signingPublicKey, 32),
        mlDsaPublicKey: decode(identity.mlDsaPublicKey, ML_DSA_PUBLIC_KEY_BYTES),
    });
    if (!holds) throw refused();
    return invitation;
}

/* A signed invitation as wire strings. */
export function invitationWire(signed: { statement: Uint8Array; signature: Uint8Array }) {
    return { statement: encode(signed.statement), signature: encode(signed.signature) };
}
