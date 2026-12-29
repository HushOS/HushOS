import { writeFile } from 'node:fs/promises';
import { signedJson } from '../src/groups/family-v3-fixture-testkit';
import {
    acceptedOf,
    groupKeyAt,
    history,
    mlDsaKeysOf,
    person,
    type History,
    type Person,
} from '../src/groups/group-testkit';
import type { GroupChainCache } from '../src/groups/group-trust';
import { rosterDigest, type GroupRole } from '../src/groups/groups';
import type { RosterPolicy } from '../src/groups/policies';
import { encode } from '../src/primitives/keys';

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

await writeFile(
    new URL('../../../crates/hushos-core/fixtures/stand-in-cases.json', import.meta.url),
    `${JSON.stringify(
        {
            signer: maya.userId,
            firstKeys: (await groupKeyAt(1)).publicKey,
            mlDsaKeys: mlDsaKeysOf(maya, sam),
            values,
            rosters,
            lists,
            caches,
            next,
        },
        null,
        4,
    )}\n`,
);
console.log('Wrote crates/hushos-core/fixtures/stand-in-cases.json');
