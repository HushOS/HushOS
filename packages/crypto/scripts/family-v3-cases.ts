import { writeFile } from 'node:fs/promises';
import type { MemberLink } from '../src/account/identity-v3';
import { replaceKeys, upgrade } from '../src/groups/family-v3-testkit';
import { signedJson } from '../src/groups/family-v3-fixture-testkit';
import {
    GROUP,
    NODE,
    groupKeyAt,
    history,
    pattern,
    person,
    signedBy,
    succeed,
    type Person,
} from '../src/groups/group-testkit';
import {
    groupKeyPair,
    rosterDigest,
    rosterStatement,
    type Roster,
    type RosterMember,
} from '../src/groups/groups';
import { invitationEmailDigest, signInvitation } from '../src/groups/invitation';
import { decode, encode } from '../src/primitives/keys';
import { signIdentity } from '../src/primitives/identity-signatures';
import { digest } from '../src/primitives/signatures';
import { digestHex } from '../src/primitives/fingerprint';
import { entryCommitment } from '../src/trust/pins';

/*
 * What a family makes of keys that moved to identity version 3, and what it must refuse
 * (docs/identity-v3-design.md 3), for both twins: `src/groups/family-v3-cases.test.ts` and
 * `crates/hushos-core/src/groups/family_v3_cases_tests.rs` read the same file. Every expected answer is stated
 * here by hand and never taken from the code under test. What the code would refuse to make is put
 * together byte by byte. Seals and signatures use fresh randomness, so a run changes the whole file.
 * `bun run fixtures:family-v3` at the root writes it.
 */

const MANAGER = ['billing', 'members'] as const;
const [maya, sam, kim] = [await person(1), await person(2), await person(3)];
const [toMaya3, toSam3, toKim3] = [await upgrade(maya), await upgrade(sam), await upgrade(kim)];
const [maya3, sam3, kim3] = [toMaya3.next, toSam3.next, toKim3.next];
const toMaya2 = await succeed(maya);
const toMaya4 = await replaceKeys(maya3);
const named = {
    maya,
    sam,
    kim,
    maya3,
    sam3,
    kim3,
    /* Replaced while on version 2, and what that identity is upgraded to. */
    maya2: toMaya2.next,
    maya2Upgraded: (await upgrade(toMaya2.next)).next,
    /* Replaced on version 3, and other keys made for it on another device. */
    maya4: toMaya4.next,
    maya4Other: (await replaceKeys(maya3, maya3.keyVersion, 1)).next,
} satisfies Record<string, Person>;
type Name = keyof typeof named;

/* ------------------------------------------------------------------------- */
/* Links                                                                      */
/* ------------------------------------------------------------------------- */

/* The same link with one bit of its signature, or of its consent, turned at `at`. */
function turned(link: MemberLink, at: number, field: 'signature' | 'consent' = 'signature') {
    const bytes = decode((link as { consent?: string })[field as 'consent'] ?? link.signature);
    bytes[at]! ^= 1;
    return { ...link, [field]: encode(bytes) } as MemberLink;
}
const asKind = (link: object) => ({ kind: 'succession', ...link }) as MemberLink;
const succession = asKind(toMaya2.link);
const { consent: _, ...oneSided } = toMaya2.link;

/* Where each signature of a link starts: Ed25519 is 64 bytes, ML-DSA-65's 3309 and ML-DSA-87's 4627. */
const UPGRADE_HALVES = { ed25519: 0, oldMlDsa: 64, newMlDsa: 64 + 3309 };
const REPLACEMENT_HALVES = {
    oldEd25519: 0,
    oldMlDsa: 64,
    newEd25519: 64 + 4627,
    newMlDsa: 64 + 4627 + 64,
};
const links: Record<string, MemberLink> = {
    upgrade: toMaya3.link,
    /* Made again on another device: the same keys, another signature. */
    upgradeAgain: (await upgrade(maya)).link,
    /* The version it names has risen by two since the keys were pinned. */
    upgradeFromThree: (await upgrade({ ...maya, keyVersion: 3 })).link,
    samsUpgrade: toSam3.link,
    kimsUpgrade: toKim3.link,
    replacement: toMaya4.link,
    otherReplacement: (await replaceKeys(maya3, maya3.keyVersion, 1)).link,
    replacementOfTheVersionAfter: (await replaceKeys(maya3, maya3.keyVersion + 1)).link,
    replacementOfTheVersionBefore: (await replaceKeys(maya3, maya3.keyVersion - 1)).link,
    succession,
    successionWithoutConsent: asKind({ ...oneSided, consent: null }),
    successionWithBadConsent: turned(succession, 3373, 'consent'),
    upgradeAfterSuccession: (await upgrade(toMaya2.next)).link,
    upgradeAfterSuccessionFromLater: (
        await upgrade({ ...toMaya2.next, keyVersion: toMaya2.next.keyVersion + 2 })
    ).link,
    upgradeAfterSuccessionFromBefore: (
        await upgrade({ ...toMaya2.next, keyVersion: toMaya2.next.keyVersion - 1 })
    ).link,
};
for (const [half, at] of Object.entries(UPGRADE_HALVES)) {
    links[`upgrade, ${half} changed`] = turned(links.upgrade!, at);
    links[`kimsUpgrade, ${half} changed`] = turned(links.kimsUpgrade!, at);
}
for (const [half, at] of Object.entries(REPLACEMENT_HALVES))
    links[`replacement, ${half} changed`] = turned(links.replacement!, at);

type PathCase = {
    name: string;
    start: Name;
    /* The key version the start is known by, or null when only its keys are. */
    startVersion: number | null;
    served: Name;
    links: string[];
    /* The keys up to which each link needs the consent of both identities. */
    consentUntil: Name | null;
    /* The status, and for a path the links it goes along, in order. */
    expected:
        | { status: 'path'; along: string[] }
        | { status: 'fork' | 'stale' | 'too-many' | 'none' };
};
const paths: PathCase[] = [];
function path(
    name: string,
    [start, startVersion]: [Name, number | null],
    served: Name,
    given: string[],
    expected: string[] | 'fork' | 'stale' | 'too-many' | 'none',
    consentUntil: Name | null = null,
) {
    paths.push({
        name,
        start,
        startVersion,
        served,
        links: given,
        consentUntil,
        expected: Array.isArray(expected)
            ? { status: 'path', along: expected }
            : { status: expected },
    });
}
const M: [Name, number | null] = ['maya', null];
path('an upgrade', M, 'maya3', ['upgrade'], ['upgrade']);
path('an upgrade from the version known', ['maya', 1], 'maya3', ['upgrade'], ['upgrade']);
path(
    'an upgrade from a later version',
    ['maya', 1],
    'maya3',
    ['upgradeFromThree'],
    ['upgradeFromThree'],
);
path('an upgrade from an earlier version', ['maya', 2], 'maya3', ['upgrade'], 'none');
path('made on two devices', M, 'maya3', ['upgradeAgain', 'upgrade'], ['upgradeAgain']);
path('no link', M, 'maya3', [], 'none');
path('somebody else’s upgrade', M, 'maya3', ['samsUpgrade'], 'none');
const M3: [Name, number | null] = ['maya3', 2];
path('a replacement of the version known', M3, 'maya4', ['replacement'], ['replacement']);
path(
    'a replacement when no version is known',
    ['maya3', null],
    'maya4',
    ['replacement'],
    ['replacement'],
);
path('a replacement of the version after', M3, 'maya4', ['replacementOfTheVersionAfter'], 'none');
path('a replacement of the version before', M3, 'maya4', ['replacementOfTheVersionBefore'], 'none');
path(
    'an upgrade, then a replacement, served in no order',
    M,
    'maya4',
    ['replacement', 'upgrade'],
    ['upgrade', 'replacement'],
);
path(
    'an upgrade, then a replacement of the version after',
    M,
    'maya4',
    ['upgrade', 'replacementOfTheVersionAfter'],
    'none',
);
path(
    'an upgrade, then a replacement of the version before',
    M,
    'maya4',
    ['upgrade', 'replacementOfTheVersionBefore'],
    'none',
);
path(
    'a succession, then an upgrade',
    M,
    'maya2Upgraded',
    ['succession', 'upgradeAfterSuccession'],
    ['succession', 'upgradeAfterSuccession'],
);
path(
    'a succession, then an upgrade from a later version',
    M,
    'maya2Upgraded',
    ['succession', 'upgradeAfterSuccessionFromLater'],
    ['succession', 'upgradeAfterSuccessionFromLater'],
);
path(
    'a succession, then an upgrade from an earlier version',
    M,
    'maya2Upgraded',
    ['succession', 'upgradeAfterSuccessionFromBefore'],
    'none',
);
path('the keys before an upgrade served', M, 'maya', ['upgrade'], 'stale');
path('the keys before a replacement served', M, 'maya3', ['upgrade', 'replacement'], 'stale');
path('the start served after it was replaced', M3, 'maya3', ['replacement'], 'stale');
path('never back along an upgrade', M3, 'maya', ['upgrade'], 'none');
path('two replacements of the same keys', M3, 'maya4', ['replacement', 'otherReplacement'], 'fork');
path('an upgrade and a succession of the same keys', M, 'maya3', ['upgrade', 'succession'], 'fork');
path('as many links as there may be', M, 'maya3', Array<string>(64).fill('upgrade'), ['upgrade']);
path('one link more', M, 'maya3', Array<string>(65).fill('upgrade'), 'too-many');
for (const half of Object.keys(UPGRADE_HALVES))
    for (const until of [null, 'maya3'] as const)
        path(
            `an upgrade, ${half} changed${until ? ', consent asked' : ''}`,
            M,
            'maya3',
            [`upgrade, ${half} changed`],
            'none',
            until,
        );
for (const half of Object.keys(REPLACEMENT_HALVES))
    for (const until of [null, 'maya4'] as const)
        path(
            `a replacement, ${half} changed${until ? ', consent asked' : ''}`,
            M3,
            'maya4',
            [`replacement, ${half} changed`],
            'none',
            until,
        );
path('an upgrade is its own consent', M, 'maya3', ['upgrade'], ['upgrade'], 'maya3');
path(
    'a replacement is its own consent',
    M,
    'maya4',
    ['upgrade', 'replacement'],
    ['upgrade', 'replacement'],
    'maya4',
);
path('a succession with consent', M, 'maya2', ['succession'], ['succession'], 'maya2');
path('a succession without consent', M, 'maya2', ['successionWithoutConsent'], 'none', 'maya2');
path('a succession with bad consent', M, 'maya2', ['successionWithBadConsent'], 'none', 'maya2');
path(
    'a succession without consent before an upgrade',
    M,
    'maya2Upgraded',
    ['successionWithoutConsent', 'upgradeAfterSuccession'],
    'none',
    'maya2Upgraded',
);
path(
    'a succession without consent, none asked',
    M,
    'maya2',
    ['successionWithoutConsent'],
    ['successionWithoutConsent'],
);

/* ------------------------------------------------------------------------- */
/* Lists                                                                      */
/* ------------------------------------------------------------------------- */

const rosters: Record<string, object> = {};
const lists: { name: string; rosters: string[]; holds: boolean }[] = [];
const at = (m: Person, s: Person, k: Person) => [
    m.entry([...MANAGER]),
    s.entry(['members']),
    k.entry([]),
];
const h = await history();
await h.roster(maya, at(maya, sam, kim));
await h.roster(maya, at(maya3, sam, kim));
await h.roster(maya3, at(maya3, sam, kim3));
rosters.first = signedJson(h.rosters[0]!);
rosters.second = signedJson(h.rosters[1]!);
rosters.third = signedJson(h.rosters[2]!);
const family = await groupKeyAt(1);
const again = async (index: number, by: Person) =>
    signedJson(await signedBy(h.rosters[index]!.statement, family, by));
rosters.secondByTheNewKey = await again(1, maya3);
rosters.thirdByTheOldKey = await again(2, maya);
rosters.thirdByAStranger = await again(2, sam3);
lists.push(
    { name: 'around an upgrade', rosters: ['first', 'second', 'third'], holds: true },
    {
        name: 'the new key, while the entry has the old one',
        rosters: ['first', 'secondByTheNewKey'],
        holds: false,
    },
    {
        name: 'the old key, once the entry has the new one',
        rosters: ['first', 'second', 'thirdByTheOldKey'],
        holds: false,
    },
    {
        name: 'somebody else’s larger key',
        rosters: ['first', 'second', 'thirdByAStranger'],
        holds: false,
    },
);

/* ------------------------------------------------------------------------- */
/* Invitations                                                                */
/* ------------------------------------------------------------------------- */

const expected = { email: 'kim@example.com', invitationId: NODE, now: 1 };
const invited = async (by: Person, keyVersion = by.keyVersion) => {
    const signed = await signInvitation(
        {
            groupId: GROUP,
            invitationId: NODE,
            emailDigest: await invitationEmailDigest(expected.email),
            roles: ['members'],
            inviterUserId: by.userId,
            inviterKeyVersion: keyVersion,
            expiresAt: 10,
        },
        by.signer,
    );
    return { statement: encode(signed.statement), signature: encode(signed.signature) };
};
/* The second list, with something else in Maya's entry. */
const entryOf = (changes: Partial<RosterMember>): Roster => ({
    ...h.statements[1]!,
    members: h.statements[1]!.members.map((entry) =>
        entry.userId === maya.userId ? { ...entry, ...changes } : entry,
    ),
});
const invitations: object[] = [];
const invitation = (
    name: string,
    roster: Roster,
    signed: Awaited<ReturnType<typeof invited>>,
    served: Name,
    link: string | null,
    roles: string[] | null,
) =>
    invitations.push({
        name,
        roster: encode(rosterStatement(roster)),
        ...signed,
        inviterMlDsaPublicKey: named[served].served.mlDsaPublicKey,
        upgrade: link,
        roles,
    });
const [before, after] = [h.statements[0]!, h.statements[1]!];
const old = await invited(maya);
invitation('by the key on the list', before, old, 'maya', null, ['members']);
invitation('by the larger key on the list', after, await invited(maya3), 'maya3', null, [
    'members',
]);
invitation('by the key an upgrade replaced', after, old, 'maya3', 'upgrade', ['members']);
invitation('by the key an upgrade replaced, no link served', after, old, 'maya3', null, null);
invitation('with somebody else’s link', after, old, 'maya3', 'samsUpgrade', null);
for (const half of Object.keys(UPGRADE_HALVES))
    invitation(
        `with a link whose ${half} is changed`,
        after,
        old,
        'maya3',
        `upgrade, ${half} changed`,
        null,
    );
const other = sam3.entry([]);
for (const field of [
    'encryptionPublicKey',
    'signingPublicKey',
    'mlDsaPublicKeyDigest',
    'kemPublicKeyDigest',
] as const)
    invitation(
        `the entry has another ${field} than the link`,
        entryOf({ [field]: other[field] }),
        old,
        'maya3',
        'upgrade',
        null,
    );
invitation(
    'the entry has a later version than the link',
    entryOf({ keyVersion: 3 }),
    old,
    'maya3',
    'upgrade',
    null,
);
invitation(
    'signed at another version than the link’s',
    after,
    await invited(maya, 5),
    'maya3',
    'upgrade',
    null,
);
invitation(
    'signed by somebody else at the old version',
    after,
    await invited({ ...maya, signer: sam.signer }),
    'maya3',
    'upgrade',
    null,
);
invitation(
    'by a key replaced on purpose',
    entryOf({ ...maya4Entry(), sinceVersion: 2 }),
    await invited(maya3),
    'maya4',
    'upgrade',
    null,
);
invitation(
    'by the key before an upgrade and a replacement',
    entryOf({ ...maya4Entry(), sinceVersion: 2 }),
    old,
    'maya4',
    'upgrade',
    null,
);
function maya4Entry() {
    return named.maya4.entry([...MANAGER]);
}

/* ------------------------------------------------------------------------- */
/* Admissions waiting to go out                                               */
/* ------------------------------------------------------------------------- */

const pinOf = async (who: Person) => ({
    keyVersion: who.keyVersion,
    encryptionPublicKey: who.served.encryptionPublicKey,
    signingPublicKey: who.served.signingPublicKey,
    mlDsaPublicKeyHash: digestHex(await digest(who.mlDsaPublicKey)),
    kemPublicKeyHash: digestHex(await digest(who.kemPublicKey)),
});
const admissions: object[] = [];
async function admission(
    name: string,
    pinned: Person,
    link: string,
    goes: boolean,
    changes: { admitted?: Partial<RosterMember>; inBody?: Partial<RosterMember> } = {},
) {
    const said = { ...kim.entry([]), ...changes.admitted };
    const members = before.members.map((entry) =>
        entry.userId === kim.userId ? { ...said, ...changes.inBody } : entry,
    );
    admissions.push({
        name,
        userId: kim.userId,
        admits: { userId: kim.userId, keys: await entryCommitment(said) },
        body: { roster: { statement: encode(rosterStatement({ ...before, members })) } },
        pin: await pinOf(pinned),
        upgrade: link,
        goes,
    });
}
await admission('somebody who upgraded meanwhile', kim3, 'kimsUpgrade', true);
await admission('the pin moved on once more', (await replaceKeys(kim3)).next, 'kimsUpgrade', false);
await admission('another change of keys', (await succeed(kim)).next, 'kimsUpgrade', false);
await admission('somebody else’s link', kim3, 'samsUpgrade', false);
for (const half of Object.keys(UPGRADE_HALVES))
    await admission(`a link whose ${half} is changed`, kim3, `kimsUpgrade, ${half} changed`, false);
await admission('the list lets in other keys than it says', kim3, 'kimsUpgrade', false, {
    inBody: { kemPublicKeyDigest: other.kemPublicKeyDigest },
});
const sams = sam.entry([]);
for (const field of ['encryptionPublicKey', 'signingPublicKey', 'mlDsaPublicKeyDigest'] as const)
    await admission(`let in with another ${field}`, kim3, 'kimsUpgrade', false, {
        admitted: { [field]: sams[field] },
    });

/* ------------------------------------------------------------------------- */
/* Statements                                                                 */
/* ------------------------------------------------------------------------- */

/* A statement as its bytes are, whatever it says. */
const bytesOf = (parts: unknown[]) => new TextEncoder().encode(JSON.stringify(parts));

const identities: object[] = [];
const identity = (name: string, who: Person, keysSignature: string, holds: boolean) =>
    identities.push({ name, userId: who.userId, served: { ...who.served, keysSignature }, holds });
const keyParts = async (who: Person) => [
    who.userId,
    who.keyVersion,
    who.served.encryptionPublicKey,
    who.served.signingPublicKey,
    who.served.mlDsaPublicKey,
    await digest(who.kemPublicKey),
];
const SMALL = ['hushos/identity/keys', 1];
const LARGE = ['hushos/identity/keys', 2, 'ml-dsa-87', 'ml-kem-1024'];
const saying = async (head: unknown[], who: Person) =>
    encode(await signIdentity(bytesOf([...head, ...(await keyParts(who))]), who.signer));
identity('version 2 under its own statement', maya, await saying(SMALL, maya), true);
identity('version 3 under its own statement', maya3, await saying(LARGE, maya3), true);
identity('version 3 under version 2’s statement', maya3, await saying(SMALL, maya3), false);
identity('version 2 under version 3’s statement', maya, await saying(LARGE, maya), false);
identity('version 3 under version 2’s signature', maya3, maya.served.keysSignature, false);
identity('version 2 under version 3’s signature', maya, maya3.served.keysSignature, false);

const successions: object[] = [];
const [small, small2, large, large2] = [
    family,
    await groupKeyPair(pattern(64, 92), 'ml-dsa-65'),
    await groupKeyPair(pattern(64, 93), 'ml-dsa-87'),
    await groupKeyPair(pattern(64, 94), 'ml-dsa-87'),
];
type Pair = typeof family;
const tie = [3, await rosterDigest(h.rosters[2]!.statement), maya.userId];
function succeeded(
    name: string,
    head: unknown[],
    [from, to]: [Pair, Pair],
    holds: boolean,
    versions: [number, number] = [1, 2],
) {
    const [version, ...sets] = head;
    const statement = bytesOf([
        'hushos/group/key-succession',
        version,
        GROUP,
        ...versions,
        ...sets,
        from.publicKey.ed25519PublicKey,
        from.publicKey.mlDsaPublicKey,
        to.publicKey.ed25519PublicKey,
        to.publicKey.mlDsaPublicKey,
        ...tie,
    ]);
    successions.push({ name, statement: encode(statement), holds });
}
const [S, L] = ['ml-dsa-65', 'ml-dsa-87'];
succeeded('65 to 65', [1], [small, small2], true);
succeeded('65 to 87', [2, S, L], [small, large], true);
succeeded('87 to 87', [2, L, L], [large, large2], true);
succeeded('87 to 65, as version 1', [1], [large, small], false);
succeeded('87 to 65, as version 2', [2, L, S], [large, small], false);
succeeded('87 to 65, said to be 87 to 87', [2, L, L], [large, small], false);
succeeded('65 to 65, as version 2', [2, S, S], [small, small2], false);
succeeded('65 to 87, as version 1', [1], [small, large], false);
succeeded('65 to 87, said to be 87 to 87', [2, L, L], [small, large], false);
succeeded('65 to 87, said to be 65 to 65', [2, S, S], [small, large], false);
succeeded('87 to 87, said to be 65 to 87', [2, S, L], [large, large2], false);
succeeded('65 to 87, as version 3', [3, S, L], [small, large], false);
succeeded('65 to 87, two versions on', [2, S, L], [small, large], false, [1, 3]);

const fixture = {
    people: Object.fromEntries(
        Object.entries(named).map(([name, { userId, served }]) => [name, { userId, served }]),
    ),
    links,
    paths,
    firstKeys: family.publicKey,
    rosters,
    lists,
    invitationExpected: expected,
    invitations,
    admissions,
    identities,
    successions,
};
await writeFile(
    new URL('../../../crates/hushos-core/fixtures/family-v3-cases.json', import.meta.url),
    `${JSON.stringify(fixture, null, 4)}\n`,
);
console.log('Wrote crates/hushos-core/fixtures/family-v3-cases.json');
