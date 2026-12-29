import { uuid } from '../primitives/canonical';
import { CryptoError } from '../primitives/errors';
import type { GroupKind, GroupRole, Roster, RosterMember } from './groups';

/*
 * Group policies (docs/family-sharing-design.md 1): settings a group keeps in
 * its signed member list, from roster format 3 on, as `policies =
 * [[name,value],...]` sorted by name, each name once. Every client checks
 * them along the chain, so the server can neither set one nor widen it.
 *
 * GROUP_POLICIES is the one registry: the TS crypto, the server (which reads
 * it from here) and the Rust core (crates/hushos-core/src/groups/policies.rs)
 * hold the same entries, pinned by crates/hushos-core/fixtures/group-policies.json.
 * A name defines, once and for good: the group kinds that may carry it, its
 * values (or that it names a member), its default when absent (every policy of
 * a format 1 or 2 roster), the role that changes it, and what the server
 * enforces of it.
 *
 * A name this client does not know is carried as it stands: the roster still
 * verifies, and a roster this client signs keeps it unchanged. It refuses to
 * change any policy while one is unknown (UNKNOWN_POLICY): the entry may
 * govern something the newer client that wrote it reads the others by.
 */

export type PolicyDefinition = {
    kinds: readonly GroupKind[];
    /* The values it takes, or `member`: `none`, or the account id of one member (a lowercase uuid). */
    values: readonly string[] | 'member';
    default: string;
    /* The role a roster's signer holds, on the roster before, to change it. */
    changedBy: GroupRole;
    /* What the server enforces of it, by route; empty when it can enforce nothing. */
    server: readonly string[];
};

export const GROUP_POLICIES = {
    /*
     * Who may share from a family's folders with people outside the family and by link:
     * nobody, the family's managers (`members`), or every member.
     */
    sharing: {
        kinds: ['family'],
        values: ['off', 'managers', 'everyone'],
        default: 'off',
        changedBy: 'members',
        server: ['drive.share', 'drive.link', 'groups.roster'],
    },
    /*
     * The member who may take over a family nobody manages any more (docs/groups-design.md 3.7):
     * active and without `members` on every list that names them (checkStandIn).
     */
    standIn: {
        kinds: ['family'],
        values: 'member',
        default: 'none',
        changedBy: 'members',
        server: [],
    },
} as const satisfies Record<string, PolicyDefinition>;

export type PolicyName = keyof typeof GROUP_POLICIES;
type Values<V> = V extends readonly string[] ? V[number] : string;
export type PolicyValue<N extends PolicyName> = Values<(typeof GROUP_POLICIES)[N]['values']>;
export type SharingPolicy = PolicyValue<'sharing'>;
/* A roster's policies as its statement lists them, known or not. */
export type RosterPolicy = { name: string; value: string };

/* The most policies one roster may list; names and values as below. */
export const MAX_ROSTER_POLICIES = 64;
const NAME = /^[a-z][a-zA-Z0-9]{0,31}$/;
/* Printable ASCII without `"` or `\`: the statement grammar's strings, at most 1024. */
const VALUE = /^[\x20\x21\x23-\x5b\x5d-\x7e]{1,1024}$/;

export const UNKNOWN_POLICY = 'Update HushOS to change these settings.';
const BAD_POLICY = 'Invalid group policy.';
const NOT_ALLOWED = 'This setting can’t be changed by the person who signed this member list.';
/* A list that names as its stand-in somebody who isn't an active member, or who manages the group. */
export const NOT_A_STAND_IN = 'The stand-in has to be a member who doesn’t manage the family.';

export function knownPolicy(name: string): name is PolicyName {
    return Object.hasOwn(GROUP_POLICIES, name);
}

function allows({ values }: PolicyDefinition, value: string) {
    if (values !== 'member') return values.includes(value);
    if (value === 'none') return true;
    try {
        return uuid(value, 'user id') === value;
    } catch {
        return false;
    }
}

/*
 * A roster's policy list as its statement carries it: sorted by name, each
 * once, at most MAX_ROSTER_POLICIES, every name and value in the grammar, and
 * every known policy one its group's kind may carry, at a value it allows.
 * An unknown name passes with any value the grammar allows.
 */
export function policyParts(policies: readonly RosterPolicy[] | undefined, kind: GroupKind) {
    const list = policies ?? [];
    if (!Array.isArray(list) || list.length > MAX_ROSTER_POLICIES)
        throw new CryptoError(BAD_POLICY);
    const rows = list.map((policy) => {
        if (
            typeof policy !== 'object' ||
            policy === null ||
            typeof policy.name !== 'string' ||
            typeof policy.value !== 'string' ||
            !NAME.test(policy.name) ||
            !VALUE.test(policy.value)
        )
            throw new CryptoError(BAD_POLICY);
        const name: string = policy.name;
        if (knownPolicy(name)) {
            const definition: PolicyDefinition = GROUP_POLICIES[name];
            if (!definition.kinds.includes(kind) || !allows(definition, policy.value))
                throw new CryptoError(BAD_POLICY);
        }
        return [policy.name, policy.value];
    });
    for (let index = 1; index < rows.length; index++)
        if (!(rows[index - 1]![0]! < rows[index]![0]!)) throw new CryptoError(BAD_POLICY);
    return rows;
}

/* A policy's value on `roster`: as listed, else the registry's default (every format 1 or 2 roster). */
export function policyOf<N extends PolicyName>(
    roster: Pick<Roster, 'policies'>,
    name: N,
): PolicyValue<N> {
    const listed = roster.policies?.find((policy) => policy.name === name);
    return (listed?.value ?? GROUP_POLICIES[name].default) as PolicyValue<N>;
}

/* The account id of the stand-in `roster` names, or null for none. */
export function standInOf(roster: Pick<Roster, 'policies'>) {
    const named = policyOf(roster, 'standIn');
    return named === 'none' ? null : named;
}

/* Whether the person `userId` may be named the stand-in on a list with `members`. */
function mayStandIn(members: readonly RosterMember[], userId: string) {
    const entry = members.find((member) => member.userId === userId);
    return entry?.status === 'active' && !entry.roles.includes('members');
}

/*
 * The rule every list that names a stand-in keeps: they are active on that same list and don't
 * hold `members`. So a list that takes them off, or lets them manage, names nobody, and somebody
 * let in again later isn't the stand-in unasked.
 */
export function checkStandIn(roster: Pick<Roster, 'policies' | 'members'>) {
    const named = standInOf(roster);
    if (named !== null && !mayStandIn(roster.members, named)) throw new CryptoError(NOT_A_STAND_IN);
}

/*
 * The one list a stand-in may sign (docs/groups-design.md 3.7): `last` as it stands, one version on
 * and under the key they bring, with `members` on their own entry beside the roles it had, the name
 * cleared, and no folder's row. Their entry's keys are the ones `signed` gives them, a claim like
 * any entry's. The caller compares the bytes, so nothing else can differ.
 */
export function takeoverRoster(
    last: Roster,
    lastDigest: string,
    groupKeyVersion: number,
    signed: Pick<Roster, 'signerUserId' | 'members'>,
): Roster {
    const version = last.rosterVersion + 1;
    return {
        ...last,
        rosterVersion: version,
        previousRosterDigest: lastDigest,
        groupKeyVersion,
        signerUserId: signed.signerUserId,
        members: last.members.map((entry) => {
            if (entry.userId !== signed.signerUserId) return entry;
            const theirs = signed.members.find((one) => one.userId === entry.userId) ?? entry;
            return {
                ...entry,
                keyVersion: theirs.keyVersion,
                encryptionPublicKey: theirs.encryptionPublicKey,
                signingPublicKey: theirs.signingPublicKey,
                mlDsaPublicKeyDigest: theirs.mlDsaPublicKeyDigest,
                kemPublicKeyDigest: theirs.kemPublicKeyDigest,
                roles: [...new Set<GroupRole>([...entry.roles, 'members'])].sort(),
                sinceVersion: version,
            };
        }),
        areas: [],
        policies: withoutLostStandIn(last.policies ?? [], last.members, true),
    };
}

/* Whether `roster` lists a policy this client does not know. */
export function unknownPolicies(roster: Pick<Roster, 'policies'>) {
    return (roster.policies ?? []).filter((policy) => !knownPolicy(policy.name));
}

/*
 * The names whose value differs between two rosters, an absent entry read as
 * its default for a known name and as no value for an unknown one.
 */
export function changedPolicies(
    before: Pick<Roster, 'policies'> | undefined,
    after: Pick<Roster, 'policies'>,
) {
    const value = (roster: Pick<Roster, 'policies'> | undefined, name: string) => {
        const listed = roster?.policies?.find((policy) => policy.name === name)?.value;
        if (listed !== undefined) return listed;
        return knownPolicy(name) ? GROUP_POLICIES[name].default : undefined;
    };
    const names = new Set([
        ...(before?.policies ?? []).map((policy) => policy.name),
        ...(after.policies ?? []).map((policy) => policy.name),
    ]);
    return [...names].filter((name) => value(before, name) !== value(after, name)).sort();
}

/*
 * The chain's rule for a roster's policies: each one that changed from the
 * roster before is changed by a signer active on that roster with the role
 * the registry names. An unknown name's change is the newer client's to
 * judge; every roster's signer holds `members` already.
 */
export function checkPolicyChange(previous: Roster | undefined, next: Roster) {
    if (!previous) return;
    const signer = previous.members.find((member) => member.userId === next.signerUserId);
    for (const name of changedPolicies(previous, next)) {
        if (!knownPolicy(name)) continue;
        const role = GROUP_POLICIES[name].changedBy;
        if (!signer || signer.status !== 'active' || !signer.roles.includes(role))
            throw new CryptoError(NOT_ALLOWED);
    }
}

/*
 * The policy list a signer's next roster carries: the chain's own, unchanged,
 * when nothing is asked; otherwise `changes` over it, refused when the chain
 * lists a policy this client does not know or a change names one. Sorted by name.
 */
export function nextPolicies(
    current: Pick<Roster, 'policies'>,
    changes: Readonly<Record<string, string>> | undefined,
): RosterPolicy[] {
    const listed = (current.policies ?? []).map((policy) => ({ ...policy }));
    if (!changes || Object.keys(changes).length === 0) return listed;
    if (unknownPolicies(current).length > 0) throw new CryptoError(UNKNOWN_POLICY);
    const next = new Map(listed.map((policy) => [policy.name, policy.value]));
    for (const [name, value] of Object.entries(changes)) {
        if (!knownPolicy(name)) throw new CryptoError(UNKNOWN_POLICY);
        next.set(name, value);
    }
    return [...next]
        .map(([name, value]) => ({ name, value }))
        .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

/*
 * `policies`, a next roster's, with `none` where they name a stand-in its `members` no longer allow
 * (checkStandIn), or one the caller says to `drop`. Not a change anybody asks for: it is done beside a
 * policy this client does not know too, since a removal never waits for an update.
 */
export function withoutLostStandIn(
    policies: readonly RosterPolicy[],
    members: readonly RosterMember[],
    drop: boolean,
): RosterPolicy[] {
    const named = standInOf({ policies: [...policies] });
    if (named === null || (!drop && mayStandIn(members, named))) return [...policies];
    return policies.map((policy) =>
        policy.name === 'standIn' ? { ...policy, value: GROUP_POLICIES.standIn.default } : policy,
    );
}

/*
 * Whether `entry` may share from the group's folders under `roster`'s sharing
 * policy, by their roles there. `active` asks that they are active too: a new
 * share, and a record judged at the roster it names. Without it a former
 * member is judged by the roles their entry kept, as a key change and the
 * server judge shares made before (decision 3: a share outlives the sharer,
 * unless the setting no longer allows what they were).
 */
export function maySharePolicy(
    roster: Pick<Roster, 'policies'>,
    entry: RosterMember | undefined,
    options: { active: boolean },
) {
    if (!entry || (options.active && entry.status !== 'active')) return false;
    switch (policyOf(roster, 'sharing')) {
        case 'everyone':
            return true;
        case 'managers':
            return entry.roles.includes('members');
        default:
            return false;
    }
}
