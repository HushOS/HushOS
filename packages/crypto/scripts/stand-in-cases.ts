import { writeFile } from 'node:fs/promises';
import { signedJson } from '../src/groups/family-v3-fixture-testkit';
import {
    acceptedOf,
    AREA,
    groupKeyAt,
    history,
    mlDsaKeysOf,
    person,
    standardAreas,
    succeed,
    type History,
    type Person,
} from '../src/groups/group-testkit';
import { pinAfter, type GroupChainCache } from '../src/groups/group-trust';
import {
    groupTakeoverStatement,
    rosterDigest,
    signGroup,
    signGroupSuccession,
    signRoster,
    type GroupKeyPair,
    type GroupKeySuccession,
    type GroupRole,
    type RosterArea,
    type RosterMember,
    type SignedGroupStatement,
} from '../src/groups/groups';
import type { GroupPin } from '../src/trust/pins';
import type { RosterPolicy } from '../src/groups/policies';
import { encodeStatement } from '../src/primitives/canonical';
import { encode } from '../src/primitives/keys';
import { signHybrid } from '../src/primitives/signatures';

/*
 * What a family's list may say of its stand-in (docs/groups-design.md 3.7), for both twins:
 * `src/groups/stand-in-cases.test.ts` and `crates/hushos-core/src/groups/stand_in_cases_tests.rs`
 * read the same file. Every expected answer is stated here by hand and never taken from the code
 * under test. Signatures use fresh randomness, so a run changes the whole file.
 * `bun run fixtures:stand-in` in packages/crypto writes it, as part of `bun run fixtures`.
 */

const [maya, sam, kim] = [await person(1), await person(2), await person(3)];
const MANAGER: GroupRole[] = ['billing', 'members'];
const NOT_A_STAND_IN = 'The stand-in has to be a member who doesn’t manage the family.';
const BAD_CACHE = 'Invalid member list cache.';
const NOT_HOLDER = 'This was not signed by a member who holds the group key.';
const NOT_GROUP_SIGNED = 'This roster is not signed by the group key.';
const OUT_OF_ORDER = 'This group key succession is out of order.';
const MORE_THAN_ONE = 'The server served more than one group key succession from one key.';
const BAD_POLICY = 'Invalid group policy.';
const UNKNOWN = 'Update HushOS to change these settings.';
/* A policy no app knows, in the place the list's order gives it. */
const NEWER = { name: 'publicLinks', value: 'never' };
const named = (value: string): RosterPolicy => ({ name: 'standIn', value });

/* What the policy may say, and on which kind of list. */
const values = [
    { name: 'nobody', kind: 'family', value: 'none', holds: true },
    { name: 'an account', kind: 'family', value: sam.userId, holds: true },
    {
        name: 'an account in capitals',
        kind: 'family',
        value: sam.userId.toUpperCase(),
        holds: false,
    },
    { name: 'an account and more', kind: 'family', value: `${sam.userId},x`, holds: false },
    { name: 'a name', kind: 'family', value: 'Sam', holds: false },
    { name: 'another policy’s value', kind: 'family', value: 'off', holds: false },
    { name: 'an account, in a company', kind: 'org', value: sam.userId, holds: false },
    { name: 'nobody, in a company', kind: 'org', value: 'none', holds: false },
];

const rosters: Record<string, object> = {};
type ListCase = {
    name: string;
    rosters: string[];
    /* Whom the latest list names, where all of them hold; else why they don't. */
    standIn?: string | null;
    refused?: string;
};
const lists: ListCase[] = [];

type Step = { policies: RosterPolicy[]; people: ReturnType<Person['entry']>[]; by?: Person };
const all = (samRoles: GroupRole[] = [], samIs: 'active' | 'left' = 'active') => [
    maya.entry(MANAGER),
    sam.entry(samRoles, 1, samIs),
    kim.entry([]),
];
/* A family without folders, so that a removal has no folder's key to replace. */
async function family(steps: Step[]): Promise<History> {
    const h = await history('family', { format: 3, areas: [] });
    for (const step of steps) {
        h.policies = step.policies;
        await h.roster(step.by ?? maya, step.people);
    }
    return h;
}
async function list(name: string, steps: Step[], expected: { standIn: string | null } | string) {
    const h = await family(steps);
    const names = h.rosters.map((_, index) => `${name} ${index + 1}`);
    names.forEach((at, index) => (rosters[at] = signedJson(h.rosters[index]!)));
    const answer = typeof expected === 'string' ? { refused: expected } : expected;
    lists.push({ name, rosters: names, ...answer });
}
const first = { policies: [named(sam.userId)], people: all() };
await list('a member', [first], { standIn: sam.userId });
await list('nobody', [{ ...first, policies: [named('none')] }], { standIn: null });
await list('no such policy', [{ ...first, policies: [] }], { standIn: null });
await list(
    'somebody who manages it',
    [{ ...first, policies: [named(maya.userId)] }],
    NOT_A_STAND_IN,
);
await list(
    'a stranger',
    [{ policies: [named(sam.userId)], people: [maya.entry(MANAGER)] }],
    NOT_A_STAND_IN,
);
await list(
    'somebody the list takes off',
    [first, { ...first, people: all([], 'left') }],
    NOT_A_STAND_IN,
);
await list(
    'somebody the list lets manage',
    [first, { ...first, people: all(['members']) }],
    NOT_A_STAND_IN,
);
await list('another role is no matter', [first, { ...first, people: all(['guardian']) }], {
    standIn: sam.userId,
});
await list(
    'removed and let in again',
    [
        first,
        { policies: [named('none')], people: all([], 'left') },
        { policies: [named('none')], people: all() },
    ],
    { standIn: null },
);

// The stand-in signs no list on their own, not even one that changes nothing but their name.
await list(
    'nobody any more, signed by the stand-in',
    [first, { ...first, policies: [named('none')], by: sam }],
    NOT_HOLDER,
);
await list(
    'somebody else, signed by the stand-in',
    [first, { ...first, policies: [named(kim.userId)], by: sam }],
    NOT_HOLDER,
);

/*
 * A chain a device kept with an app that didn't know the policy, so it accepted what a list says of a
 * stand-in without asking: the cache of the same lists naming nobody, over the ones that do. One
 * whose last list breaks the rule is refused as a cache, which is never the warning: the app reads the
 * whole chain again, and is told of that list what everybody is told (`whole`).
 */
const caches: {
    name: string;
    rosters: string[];
    cache: GroupChainCache;
    standIn?: string;
    refused?: string;
    whole?: string;
}[] = [];
async function kept(name: string, steps: Step[], expected: { standIn: string } | 'refused') {
    const { rosters: said } = await family(steps);
    const quiet = await family(steps.map((step) => ({ ...step, policies: [named('none')] })));
    const { cache } = await acceptedOf(quiet, [maya, sam, kim]);
    caches.push({
        name,
        rosters: lists.find((at) => at.name === name)!.rosters,
        cache: {
            ...cache,
            statement: encode(said.at(-1)!.statement),
            rosterDigests: await Promise.all(said.map((at) => rosterDigest(at.statement))),
        },
        ...(expected === 'refused' ? { refused: BAD_CACHE, whole: NOT_A_STAND_IN } : expected),
    });
}
await kept('a member', [first], { standIn: sam.userId });
await kept('somebody who manages it', [{ ...first, policies: [named(maya.userId)] }], 'refused');
await kept(
    'somebody the list takes off',
    [first, { ...first, people: all([], 'left') }],
    'refused',
);
await kept(
    'somebody the list lets manage',
    [first, { ...first, people: all(['members']) }],
    'refused',
);

/* The list a manager signs next: what changes, and what it says of the policies. */
type NextCase = {
    name: string;
    after: string[];
    /* The person whose entry changes, and to what. */
    entry?: { userId: string; roles?: GroupRole[]; status?: 'left' };
    asks?: Record<string, string>;
    /* The person comes back under keys nothing vouches for (Continue, over an unverified pin). */
    drop?: true;
    policies?: RosterPolicy[];
    refused?: string;
};
const withName = lists.find((at) => at.name === 'a member')!.rosters;
const nobody = lists.find((at) => at.name === 'nobody')!.rosters;
await list('beside a newer policy', [{ ...first, policies: [NEWER, named(sam.userId)] }], {
    standIn: sam.userId,
});
const newer = lists.at(-1)!.rosters;
const takenOff = { userId: sam.userId, status: 'left' as const };
const manages = { userId: sam.userId, roles: ['members'] as GroupRole[] };
const next: NextCase[] = [
    {
        name: 'somebody else’s role changes',
        after: withName,
        entry: { userId: kim.userId, roles: ['guardian'] },
        policies: [named(sam.userId)],
    },
    {
        name: 'the stand-in is taken off',
        after: withName,
        entry: takenOff,
        policies: [named('none')],
    },
    { name: 'the stand-in may manage', after: withName, entry: manages, policies: [named('none')] },
    {
        name: 'the stand-in is taken off, beside a newer policy',
        after: newer,
        entry: takenOff,
        policies: [NEWER, named('none')],
    },
    {
        name: 'the stand-in may manage, beside a newer policy',
        after: newer,
        entry: manages,
        policies: [NEWER, named('none')],
    },
    {
        name: 'nobody else changes a policy beside a newer one',
        after: newer,
        asks: { sharing: 'everyone' },
        refused: UNKNOWN,
    },
    {
        name: 'nor names another stand-in',
        after: newer,
        asks: { standIn: kim.userId },
        refused: UNKNOWN,
    },
    {
        name: 'somebody else is named',
        after: withName,
        asks: { standIn: kim.userId },
        policies: [named(kim.userId)],
    },
    {
        name: 'the name is cleared',
        after: withName,
        asks: { standIn: 'none' },
        policies: [named('none')],
    },
    {
        name: 'a sharing change leaves the name',
        after: withName,
        asks: { sharing: 'everyone' },
        policies: [{ name: 'sharing', value: 'everyone' }, named(sam.userId)],
    },
    {
        name: 'a manager is named',
        after: withName,
        asks: { standIn: maya.userId },
        refused: NOT_A_STAND_IN,
    },
    {
        name: 'a stranger is named',
        after: withName,
        asks: { standIn: (await person(4)).userId },
        refused: NOT_A_STAND_IN,
    },
    {
        name: 'the one taken off is named again',
        after: withName,
        entry: takenOff,
        asks: { standIn: sam.userId },
        refused: NOT_A_STAND_IN,
    },
    {
        name: 'a name is no account',
        after: withName,
        asks: { standIn: 'Sam' },
        refused: BAD_POLICY,
    },
    {
        name: 'the stand-in is back under keys nothing vouches for',
        after: withName,
        drop: true,
        policies: [named('none')],
    },
    {
        name: 'the same beside a newer policy',
        after: newer,
        drop: true,
        policies: [NEWER, named('none')],
    },
    {
        name: 'the same where nobody is named',
        after: nobody,
        drop: true,
        policies: [named('none')],
    },
];

/*
 * Taking over (docs/groups-design.md 3.7): the statement and the list it comes with, as devices judge
 * them. Every history is written by hand here, never by the code that builds one.
 */
const [sam2, eve] = [(await succeed(sam)).next, await person(4)];
const NOT_A_TAKEOVER =
    'This take-over does not hold: it is not by the stand-in on the last member list.';
const NO_SUCCESSION = 'A group key succession is missing.';
type Takeover = {
    name: string;
    rosters: string[];
    successions: string[];
    /* Served beside them: other copies of the same statements, or others the chain doesn't take. */
    also?: { rosters?: string[]; successions?: string[] };
    /* The chain's take-over and its list hold without what is served beside them. */
    alone?: true;
    pin?: GroupPin;
    /* What the chain comes to, where it holds. */
    managers?: string[];
    organizers?: string[];
    keyVersion?: number;
    standIn?: string | null;
    /* How many keys each folder's rows have named by then. */
    folders?: Record<string, number>;
    refused?: string;
    fork?: { of: 'roster' | 'group-key'; version: number };
};
const takeovers: Takeover[] = [];
const successions: Record<string, object> = {};
type Written = {
    h: History;
    /* What the statement says instead, who signs it, and with which family key. */
    says?: Partial<GroupKeySuccession>;
    by?: Person;
    as?: Person;
    key?: GroupKeyPair;
    groupSigned?: GroupKeyPair;
    /* The list that comes with it: who signs it, and what is different on it. */
    listBy?: Person;
    listAs?: Person;
    members?: (now: RosterMember[]) => RosterMember[];
    policies?: RosterPolicy[];
    areas?: RosterArea[];
    /* Since when it says their entry is as it stands. */
    since?: number;
    without?: 'list' | 'statement';
};
/* Sam's take-over at the end of `h`, or what somebody sends in its place. */
async function takesOver(w: Written) {
    const { h } = w;
    const by = w.by ?? sam;
    const [last, old] = [h.rosters.at(-1)!, h.keys.at(-1)!.publicKey];
    const next = w.key ?? (await groupKeyAt(h.keys.length + 1, h.groupKeySet));
    const statement = groupTakeoverStatement({
        groupId: h.groupId,
        oldVersion: h.keys.length,
        newVersion: h.keys.length + 1,
        oldEd25519PublicKey: old.ed25519PublicKey,
        oldMlDsaPublicKey: old.mlDsaPublicKey,
        newEd25519PublicKey: next.publicKey.ed25519PublicKey,
        newMlDsaPublicKey: next.publicKey.mlDsaPublicKey,
        lastRosterVersion: h.rosters.length,
        lastRosterDigest: await rosterDigest(last.statement),
        signerUserId: by.userId,
        ...w.says,
    });
    if (w.without !== 'statement')
        h.successions.push({
            statement,
            signature: await signGroup(statement, w.groupSigned ?? next),
            signerSignature: await signHybrid(statement, (w.as ?? by).signer),
        });
    h.keys.push(next);
    if (w.without === 'list') return;
    const listBy = w.listBy ?? by;
    const members = h.statements.at(-1)!.members.map((entry) => ({
        ...entry,
        roles: entry.userId === by.userId ? [...entry.roles, 'members' as const] : entry.roles,
    }));
    h.policies = w.policies ?? h.policies.map((at) => (at.name === 'standIn' ? named('none') : at));
    await h.roster(
        { ...listBy, signer: (w.listAs ?? listBy).signer },
        w.members ? w.members(members) : members,
        undefined,
        w.areas,
    );
    if (w.since === undefined) return;
    const list = h.statements.at(-1)!;
    const entries = list.members.map((entry) =>
        entry.userId === by.userId ? { ...entry, sinceVersion: w.since! } : entry,
    );
    h.rosters[h.rosters.length - 1] = await signRoster(
        { ...list, members: entries },
        next,
        listBy.signer,
    );
}
const signedBefore = new Map<string, string>();
async function tookOver(
    name: string,
    h: History,
    expected: Omit<Takeover, 'name' | 'rosters' | 'successions'>,
) {
    const kept = (kind: string, at: number) => `${name} ${kind} ${at + 1}`;
    // Every list before the last is the same in many of them, and signed as it should be: once will do.
    const lists = h.rosters.map((at, index) => {
        const own = kept('list', index);
        const under = h.keys[h.statements[index]!.groupKeyVersion - 1]!.publicKey;
        const same = `${encode(at.statement)} ${under.mlDsaPublicKey}`;
        if (index < h.rosters.length - 1) {
            const known = signedBefore.get(same);
            if (known) return known;
            signedBefore.set(same, own);
        }
        rosters[own] = signedJson(at);
        return own;
    });
    h.successions.forEach((at, index) => (successions[kept('key', index)] = signedJson(at)));
    takeovers.push({
        name,
        rosters: lists,
        successions: h.successions.map((_, index) => kept('key', index)),
        ...expected,
    });
}
const managing = (...people: Person[]) => people.map((who) => who.userId);
const SAMS = {
    managers: managing(maya, sam),
    organizers: managing(maya),
    keyVersion: 2,
    standIn: null,
};

/* What holds. */
let h = await family([first]);
await takesOver({ h });
await tookOver('the stand-in takes over', h, SAMS);

await h.roster(sam, [maya.entry(['billing'], 1), sam.entry(['members']), kim.entry([])]);
await h.succession(sam);
await h.roster(sam, [maya.entry(['billing'], 1), sam.entry(['members']), kim.entry(['members'])]);
await tookOver('and manages the family from then on', h, {
    managers: managing(sam, kim),
    organizers: managing(maya),
    keyVersion: 3,
    standIn: null,
});

h = await history('family', { format: 3, areas: [] });
h.policies = [named(sam.userId)];
await h.roster(maya, [maya.entry(MANAGER), sam.entry([]), kim.entry(['members'])]);
await takesOver({ h });
await tookOver('two managers are gone, one of them the organizer', h, {
    ...SAMS,
    managers: managing(maya, sam, kim),
});

h = await family([{ ...first, people: all(['billing']) }]);
await takesOver({ h });
await tookOver('the stand-in pays for the family already', h, {
    ...SAMS,
    organizers: managing(maya, sam),
});

h = await family([{ ...first, policies: [NEWER, named(sam.userId)] }]);
await takesOver({ h });
await tookOver('beside a newer policy', h, SAMS);

const withNewKeys = (now: RosterMember[]) =>
    now.map((entry) => (entry.userId === sam.userId ? sam2.entry(['members']) : entry));
h = await family([first]);
await takesOver({ h, members: withNewKeys });
await tookOver('with their own newer keys, signed with the ones the list names', h, SAMS);

h = await family([first]);
await h.succession(maya);
await takesOver({ h });
await tookOver('after a manager replaced the key at the same list', h, { ...SAMS, keyVersion: 3 });

h = await history('family', { format: 3, areas: [] });
h.policies = [named(sam.userId)];
await h.roster(maya, [maya.entry(MANAGER), sam.entry([]), kim.entry(['members'])]);
await h.roster(maya, [maya.entry(MANAGER), sam.entry([]), kim.entry([])]);
await takesOver({ h });
await tookOver('where a manager who stopped managing left the key to be replaced', h, SAMS);

h = await history('family', { format: 3 });
h.policies = [named(sam.userId)];
await h.roster(maya, [maya.entry(MANAGER), sam.entry([]), kim.entry(['members'])]);
await h.roster(maya, [maya.entry(MANAGER), sam.entry([]), kim.entry([], 1, 'left')]);
await takesOver({ h });
await tookOver('where a manager who left had the folder’s key replaced, but not the family’s', h, {
    ...SAMS,
    folders: { [AREA]: 2 },
});

h = await family([first]);
h.groupKeySet = 'ml-dsa-87';
await takesOver({ h });
await tookOver('with a key of the larger size', h, SAMS);
await h.roster(sam, h.statements.at(-1)!.members);
h.policies = [named(kim.userId)];
await h.roster(sam, h.statements.at(-1)!.members);
await takesOver({ h, by: kim });
await tookOver('and again, from one larger key to the next', h, {
    managers: managing(maya, sam, kim),
    organizers: managing(maya),
    keyVersion: 3,
    standIn: null,
});

h = await family([first]);
await takesOver({ h, without: 'list' });
await tookOver('a take-over without its list is not looked at', h, {
    managers: managing(maya),
    organizers: managing(maya),
    keyVersion: 1,
    standIn: sam.userId,
});

/* What doesn't: the statement. */
type Not = Omit<Written, 'h'> & { from?: Step[]; refused?: string };
async function not(name: string, { from = [first], refused = NOT_A_TAKEOVER, ...w }: Not) {
    const at = await family(from);
    await takesOver({ h: at, ...w });
    await tookOver(name, at, { refused });
}
const everyone = { ...first, policies: [named('none')] };
await not('nobody is named', { from: [everyone] });
await not('somebody else is named', { by: kim });
await not('they are no longer named', { from: [first, everyone] });
const two = await family([first, { ...first, people: all([], 'active') }]);
await not('it is tied to the list before the last', {
    from: [first, first],
    says: { lastRosterVersion: 1, lastRosterDigest: await rosterDigest(two.rosters[0]!.statement) },
});
await not('it is tied to another list of the same version', {
    says: { lastRosterDigest: await rosterDigest(two.rosters[1]!.statement) },
});
await not('it is for another family', { says: { groupId: eve.userId } });
const spare = (await groupKeyAt(7)).publicKey;
await not('it replaces another key', {
    says: {
        oldEd25519PublicKey: spare.ed25519PublicKey,
        oldMlDsaPublicKey: spare.mlDsaPublicKey,
    },
});
await not('it brings the key there is', { key: await groupKeyAt(1) });
await not('it brings another key than the list is signed with', {
    says: {
        newEd25519PublicKey: spare.ed25519PublicKey,
        newMlDsaPublicKey: spare.mlDsaPublicKey,
    },
    groupSigned: await groupKeyAt(7),
});
await not('the family’s old key signed it', { groupSigned: await groupKeyAt(1) });
await not('somebody else signed it', { as: kim });
await not('they signed it with keys the list doesn’t name', { as: sam2 });
await not('it is left out', { without: 'statement', refused: NO_SUCCESSION });

h = await family([first]);
await h.succession(maya);
await takesOver({ h, says: { oldVersion: 1, newVersion: 2 } });
await tookOver('a manager’s new key came first', h, { refused: NO_SUCCESSION });
h = await family([first]);
await h.succession(maya);
await takesOver({ h, key: await groupKeyAt(1) });
await tookOver('it brings back a key the family had', h, { refused: NOT_A_TAKEOVER });

await not('it is tied to the last list under another version', {
    from: [first, first],
    says: { lastRosterVersion: 1 },
});

/* What doesn't: signatures that are only good together. Beside them: another copy, signed otherwise. */
const withOther = (at: SignedGroupStatement, over: Partial<SignedGroupStatement>) => ({
    ...at,
    ...over,
});
h = await family([first]);
await takesOver({ h, as: kim });
successions['the same take-over, by the old key and the stand-in'] = signedJson(
    withOther(h.successions[0]!, {
        signature: await signGroup(h.successions[0]!.statement, h.keys[0]!),
        signerSignature: await signHybrid(h.successions[0]!.statement, sam.signer),
    }),
);
await tookOver('each of its signatures is on another copy', h, {
    also: { successions: ['the same take-over, by the old key and the stand-in'] },
    refused: NOT_A_TAKEOVER,
});
h = await family([first]);
await takesOver({
    h,
    listBy: kim,
    members: (now) =>
        now.map((entry) => ({
            ...entry,
            roles:
                entry.userId === kim.userId
                    ? ['members']
                    : entry.userId === sam.userId
                      ? []
                      : entry.roles,
        })),
});
rosters['the same list, by the stand-in'] = signedJson(
    withOther(h.rosters[1]!, {
        signerSignature: await signHybrid(h.rosters[1]!.statement, sam.signer),
    }),
);
await tookOver('its list lets somebody else take over, signed by both', h, {
    also: { rosters: ['the same list, by the stand-in'] },
    refused: NOT_A_TAKEOVER,
});

/* Two take-overs of the same list by the stand-in: only the one whose key signed the next list holds. */
const [spoken, unused] = [await family([first]), await family([first])];
await takesOver({ h: spoken });
const digestOf = (at: History) => rosterDigest(at.successions[0]!.statement);
// Both languages look at them in the order of their digests: this one comes first there.
for (let n = 20; unused.successions.length === 0; n++) {
    await takesOver({ h: unused, key: await groupKeyAt(n), without: 'list' });
    if ((await digestOf(unused)) > (await digestOf(spoken))) {
        unused.successions.pop();
        unused.keys.pop();
    }
}
successions['another take-over of the same list'] = signedJson(unused.successions[0]!);
await tookOver('beside another one of theirs that no list came with', spoken, {
    ...SAMS,
    also: { successions: ['another take-over of the same list'] },
});

/* What doesn't: the list that comes with it. */
const change = (who: Person, to: (entry: RosterMember) => RosterMember) => (now: RosterMember[]) =>
    now.map((entry) => (entry.userId === who.userId ? to(entry) : entry));
await not('its list is signed by somebody else', { listBy: maya });
await not('its list is signed with keys the list before doesn’t name', { listAs: sam2 });
await not('its list lets somebody in', { members: (now) => [...now, eve.entry([])] });
await not('its list takes a manager off', {
    members: change(maya, (entry) => ({ ...entry, status: 'left' })),
});
await not('its list takes a role from a manager', {
    members: change(maya, (entry) => ({ ...entry, roles: ['members'] })),
});
await not('its list lets somebody else manage', {
    members: change(kim, (entry) => ({ ...entry, roles: ['members'] })),
});
await not('its list gives them another role too', {
    members: change(sam, (entry) => ({ ...entry, roles: ['billing', 'members'] })),
});
await not('its list doesn’t let them manage', {
    members: change(sam, (e) => ({ ...e, roles: [] })),
});
await not('its list takes a role of theirs away', {
    from: [{ ...first, people: all(['billing']) }],
    members: change(sam, (entry) => ({ ...entry, roles: ['members'] })),
});
await not('its list says they left', {
    members: change(sam, () => sam.entry(['members'], 1, 'left')),
    areas: [],
});
await not('its list says they have managed since before', { since: 1 });
await not('its list puts other keys on somebody else’s entry', {
    members: change(kim, () => eve.entry([])),
});
const kim2 = (await succeed(kim)).next;
await not('its list takes in somebody else’s newer keys', {
    members: change(kim, () => kim2.entry([])),
});
await not('its list leaves the name in', { policies: [named(sam.userId)] });
await not('its list names the next stand-in', { policies: [named(kim.userId)] });
await not('its list drops the policy', { policies: [] });
await not('its list changes who may share', {
    policies: [{ name: 'sharing', value: 'everyone' }, named('none')],
});
await not('its list changes a newer policy', {
    from: [{ ...first, policies: [NEWER, named(sam.userId)] }],
    policies: [{ ...NEWER, value: 'always' }, named('none')],
});
await not('its list brings a folder', { areas: await standardAreas(3) });

/* The check of the next take-over, given something else than a take-over and its list. */
const checks: {
    name: string;
    after: string[];
    takeover: string;
    roster: string;
    refused: string;
}[] = [];
h = await family([first]);
await h.succession(maya);
await h.roster(maya, h.statements.at(-1)!.members);
successions['a manager’s new key'] = signedJson(h.successions[0]!);
rosters['a manager’s list under it'] = signedJson(h.rosters[1]!);
checks.push({
    name: 'a manager’s new key and their list',
    after: withName,
    takeover: 'a manager’s new key',
    roster: 'a manager’s list under it',
    refused: 'Invalid take-over.',
});
h = await family([first, first]);
rosters['a manager’s next list'] = signedJson(h.rosters[1]!);
checks.push({
    name: 'a take-over and a manager’s list',
    after: withName,
    takeover: 'the stand-in takes over key 1',
    roster: 'a manager’s next list',
    refused: NOT_A_TAKEOVER,
});

/* A person whose device knows another list, or another family key, there: the warning. */
const lists2 = await family([first, { ...first, people: all(['guardian']) }]);
const keys2 = await family([first]);
await keys2.succession(maya);
/* Another key than the stand-in's, which is groupKeyAt(2). */
const other = await groupKeyAt(8);
const pinOf = async (at: History) =>
    pinAfter([], await acceptedOf(at, [maya, sam]), '2026-12-01T00:00:00.000Z');
h = await family([first]);
await takesOver({ h });
await tookOver('this device saw another list there', h, {
    pin: await pinOf(lists2),
    fork: { of: 'roster', version: 2 },
});
h = await family([first]);
await takesOver({ h, key: other });
await tookOver('this device saw another family key there', h, {
    pin: await pinOf(keys2),
    fork: { of: 'group-key', version: 2 },
});

/*
 * A list names the version of its key and not the key, so the stand-in can sign one list under two
 * new ones. Both take-overs hold then, and a mark of this device decides between them, never an order.
 */
const [one, another] = [await family([first]), await family([first])];
await takesOver({ h: one });
await takesOver({ h: another, key: other });
if (encode(one.rosters[1]!.statement) !== encode(another.rosters[1]!.statement))
    throw new Error('these are two lists');
rosters['the same list under another key of theirs'] = signedJson(another.rosters[1]!);
successions['their take-over with another key'] = signedJson(another.successions[0]!);
const both = {
    rosters: ['the same list under another key of theirs'],
    successions: ['their take-over with another key'],
};
await tookOver('one list under two new keys', one, {
    also: both,
    alone: true,
    refused: MORE_THAN_ONE,
});
for (const [name, seen] of [
    ['one of two new keys, which this device saw', one],
    ['the other of two new keys, which this device saw', another],
] as const)
    await tookOver(name, one, { ...SAMS, also: both, pin: await pinOf(seen) });
const seen9 = await family([first]);
await takesOver({ h: seen9, key: await groupKeyAt(9) });
await tookOver('two new keys, neither of which this device saw', one, {
    also: both,
    pin: await pinOf(seen9),
    fork: { of: 'group-key', version: 2 },
});

/* A manager's new key tied to the same list, and the next list signed under both keys, both times by the stand-in. */
h = await family([first]);
await h.succession(maya);
const managers = h.successions[0]!;
const theirs = await family([first]);
await takesOver({ h: theirs, key: other });
rosters['the stand-in’s list under the manager’s new key'] = signedJson({
    ...theirs.rosters[1]!,
    signature: await signGroup(theirs.rosters[1]!.statement, h.keys[1]!),
});
successions['the manager’s new key, tied to the same list'] = signedJson(managers);
const beside = {
    rosters: ['the stand-in’s list under the manager’s new key'],
    successions: ['the manager’s new key, tied to the same list'],
};
await tookOver('beside a manager’s new key, with the list under both', theirs, {
    also: beside,
    alone: true,
    refused: NOT_HOLDER,
});
await tookOver('beside a manager’s new key this device saw', theirs, {
    also: beside,
    pin: await pinOf(h),
    alone: true,
    refused: NOT_HOLDER,
});
await tookOver('beside a manager’s new key, by a device that saw the take-over', theirs, {
    ...SAMS,
    also: beside,
    pin: await pinOf(theirs),
});

/*
 * What may come after one: the key it brought always signed its list, so a new key out of it is tied
 * to that list or a later one, never to the list before.
 */
async function newKeyTiedTo(at: History, version: number, from: number, next: GroupKeyPair) {
    const old = at.keys[from - 1]!;
    return signGroupSuccession(
        {
            groupId: at.groupId,
            oldVersion: from,
            newVersion: from + 1,
            oldEd25519PublicKey: old.publicKey.ed25519PublicKey,
            oldMlDsaPublicKey: old.publicKey.mlDsaPublicKey,
            newEd25519PublicKey: next.publicKey.ed25519PublicKey,
            newMlDsaPublicKey: next.publicKey.mlDsaPublicKey,
            lastRosterVersion: version,
            lastRosterDigest: await rosterDigest(at.rosters[version - 1]!.statement),
            signerUserId: maya.userId,
        },
        old,
        maya.signer,
    );
}
h = await family([first]);
await takesOver({ h });
h.successions.push(await newKeyTiedTo(h, 1, 2, other));
await tookOver('a new key after it, tied to the list before it, changes nothing', h, SAMS);
await h.roster(maya, h.statements.at(-1)!.members);
await tookOver('nor where the family’s next list is under the key the take-over brought', h, SAMS);

h = await family([first]);
await takesOver({ h });
h.successions.push(await newKeyTiedTo(h, 1, 2, other));
h.keys.push(other);
await h.roster(maya, h.statements.at(-1)!.members);
await tookOver('nor does it bring a list under that new key', h, { refused: OUT_OF_ORDER });

h = await family([first]);
await takesOver({ h });
h.successions.push(await newKeyTiedTo(h, 1, 2, await groupKeyAt(9)));
h.successions.push(await newKeyTiedTo(h, 2, 2, other));
h.keys.push(other);
await h.roster(maya, h.statements.at(-1)!.members);
await tookOver('beside it, one tied to the take-over’s own list is taken', h, {
    ...SAMS,
    keyVersion: 3,
});

/*
 * The warning of another family key is given as soon as one list holds under that key: somebody who
 * may sign the family's lists made both, whatever follows. So a later list that is broken changes
 * nothing about it, after a manager's new key and after a take-over alike. Without a mark it is that
 * later list that is refused.
 */
async function thenBroken(at: History, by: Person) {
    await at.roster(by, at.statements.at(-1)!.members);
    const last = at.rosters.at(-1)!;
    const ed25519 = Uint8Array.from(last.signature.ed25519);
    ed25519[0]! ^= 1;
    at.rosters[at.rosters.length - 1] = {
        ...last,
        signature: { ...last.signature, ed25519 },
    };
}
const seenKey = await family([first]);
seenKey.successions.push(await newKeyTiedTo(seenKey, 1, 1, await groupKeyAt(9)));
const pinned = { pin: await pinOf(seenKey), fork: { of: 'group-key', version: 2 } } as const;
h = await family([first]);
await h.succession(maya);
await h.roster(maya, h.statements.at(-1)!.members);
await tookOver('a manager’s new key, where this device saw another', h, pinned);
await thenBroken(h, maya);
await tookOver('the same, and a later list is broken', h, pinned);
await tookOver('a manager’s new key, and a later list is broken', h, { refused: NOT_GROUP_SIGNED });
h = await family([first]);
await takesOver({ h });
await tookOver('a take-over, where this device saw another key', h, pinned);
await thenBroken(h, sam);
await tookOver('the same take-over, and a later list is broken', h, pinned);
await tookOver('a take-over, and a later list is broken', h, { refused: NOT_GROUP_SIGNED });

/* The check of a manager's next new key, on the family as the stand-in's take-over left it. */
const nextKeys = [
    {
        name: 'tied to the list before the take-over',
        succession: 'a new key after it, tied to the list before it, changes nothing key 2',
        refused: 'This group key succession is not tied to a roster on the member list.',
    },
    {
        name: 'tied to the list that came with it',
        succession: 'beside it, one tied to the take-over’s own list is taken key 3',
    },
];

h = await family([first]);
await h.succession(maya);
await h.succession(maya);
await h.roster(maya, h.statements.at(-1)!.members);
await tookOver('a manager’s two new keys tied to one list are both taken', h, {
    managers: managing(maya),
    organizers: managing(maya),
    keyVersion: 3,
    standIn: sam.userId,
});

/* The statement's bytes, and which of the two readers takes them. */
const key = async (n: number, set?: 'ml-dsa-87') => {
    const { ed25519PublicKey, mlDsaPublicKey } = (await groupKeyAt(n, set)).publicKey;
    return [ed25519PublicKey, mlDsaPublicKey];
};
const [k1, k2, large1, large2] = [
    await key(1),
    await key(2),
    await key(1, 'ml-dsa-87'),
    await key(2, 'ml-dsa-87'),
];
const TAKEOVER = 'hushos/group/key-takeover';
const [S, L] = ['ml-dsa-65', 'ml-dsa-87'];
const digestAt = await rosterDigest(two.rosters[0]!.statement);
const bytes = (name: string, head: unknown[], keys: unknown[], versions = [1, 2]) =>
    encode(
        encodeStatement([
            name,
            head[0],
            two.groupId,
            ...versions,
            ...head.slice(1),
            ...keys,
            1,
            digestAt,
            sam.userId,
        ]),
    );
const statements = [
    { name: 'a take-over', bytes: bytes(TAKEOVER, [1], [...k1, ...k2]), as: 'takeover' },
    {
        name: 'to a larger key',
        bytes: bytes(TAKEOVER, [2, S, L], [...k1, ...large2]),
        as: 'takeover',
    },
    {
        name: 'between larger keys',
        bytes: bytes(TAKEOVER, [2, L, L], [...large1, ...large2]),
        as: 'takeover',
    },
    {
        name: 'a succession',
        bytes: bytes('hushos/group/key-succession', [1], [...k1, ...k2]),
        as: 'succession',
    },
    { name: 'to a smaller key', bytes: bytes(TAKEOVER, [2, L, S], [...large1, ...k2]), as: null },
    {
        name: 'to a smaller key, as version 1',
        bytes: bytes(TAKEOVER, [1], [...large1, ...k2]),
        as: null,
    },
    {
        name: 'to a larger key, as version 1',
        bytes: bytes(TAKEOVER, [1], [...k1, ...large2]),
        as: null,
    },
    {
        name: 'sizes it doesn’t have',
        bytes: bytes(TAKEOVER, [2, L, L], [...k1, ...large2]),
        as: null,
    },
    { name: 'version 2 for nothing', bytes: bytes(TAKEOVER, [2, S, S], [...k1, ...k2]), as: null },
    { name: 'version 3', bytes: bytes(TAKEOVER, [3, S, L], [...k1, ...large2]), as: null },
    { name: 'two keys on', bytes: bytes(TAKEOVER, [1], [...k1, ...k2], [1, 3]), as: null },
    {
        name: 'another name',
        bytes: bytes('hushos/group/key-handover', [1], [...k1, ...k2]),
        as: null,
    },
];

await writeFile(
    new URL('../../../crates/hushos-core/fixtures/stand-in-cases.json', import.meta.url),
    `${JSON.stringify(
        {
            signer: maya.userId,
            firstKeys: (await groupKeyAt(1)).publicKey,
            mlDsaKeys: mlDsaKeysOf(maya, sam, sam2, kim),
            values,
            rosters,
            lists,
            caches,
            next,
            successions,
            takeovers,
            checks,
            nextKeys,
            statements,
        },
        null,
        4,
    )}\n`,
);
console.log('Wrote crates/hushos-core/fixtures/stand-in-cases.json');
