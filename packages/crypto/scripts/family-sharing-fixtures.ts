import { readFile, writeFile } from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import { acceptRosters, nextRoster, type AcceptedRosters } from '../src/groups/group-trust';
import { parseRoster, rosterStatement, type SignedGroupStatement } from '../src/groups/groups';
import {
    AREA,
    NODE,
    acceptedTo,
    history,
    inputOf,
    mlDsaKeysOf,
    person,
    type History,
    type Person,
} from '../src/groups/group-testkit';
import {
    DUPLICATE_GRANT,
    GAP_WRITER_LEFT,
    OLDER_LIST,
    UNLINKED_LIST,
    UNREADABLE_LIST,
    carryShares,
    checkRecordAsGrantee,
    readFamilyShares,
    replaceFamilyShares,
    familySharesStatement,
    granteeKeysDigest,
    linkGrantee,
    parseShareRecord,
    markAfterRead,
    rostersOnChain,
    shareRecordDigest,
    signShareRecord,
    verifyFamilyShares,
    verifyShareRecord,
    writeFamilyShares,
    type CarryItem,
    type FamilyListEntry,
    type FamilySharesMark,
    type SignedShareRecord,
    type VerifiedFamilyShares,
} from '../src/groups/family-shares';
import { GROUP_POLICIES, UNKNOWN_POLICY } from '../src/groups/policies';
import { decode, encode } from '../src/primitives/keys';
import { signHybrid } from '../src/primitives/signatures';

/*
 * Sharing from family folders (docs/family-sharing-design.md) as the web
 * decides it, for the Rust core to match (crates/hushos-core/tests/
 * family_sharing_fixtures.rs): the policy registry (which must equal
 * crates/hushos-core/fixtures/group-policies.json, the shared one), format 3
 * chains, rosters a reader refuses, the next roster a role change signs over
 * a policy this client does not know, share records and lists with their
 * verdicts, and what a key change carries. Every case is checked here against
 * its declaration before anything is written. Keys come from the testkit's
 * seeds (person n); signatures differ on every run. Regenerate with
 * `bun run fixtures:groups` at the repository root.
 */

const fixtures = new URL('../../../crates/hushos-core/fixtures/', import.meta.url);
const registry = JSON.parse(await readFile(new URL('group-policies.json', fixtures), 'utf8'));
if (!isDeepStrictEqual(registry, JSON.parse(JSON.stringify(GROUP_POLICIES))))
    throw new Error('group-policies.json is not the registry in policies.ts');

const [manager, member, outsider, leaver] = (await Promise.all(
    [1, 2, 3, 4].map((n) => person(n)),
)) as [Person, Person, Person, Person];
const people = [manager, member, leaver];
const LINK = 'c1c1c1c1-0000-4000-8000-000000000001';
const EDIT_LINK = 'c1c1c1c1-0000-4000-8000-00000000000e';
const OTHER_NODE = '0f0f0f0f-0f0f-4f0f-8f0f-0f0f0f0f0f0f';

const wire = (signed: SignedGroupStatement) => ({
    statement: encode(signed.statement),
    signature: { ed25519: encode(signed.signature.ed25519), mlDsa: encode(signed.signature.mlDsa) },
    signerSignature: encode(signed.signerSignature),
});
const chainOf = (h: History) => ({
    groupId: h.groupId,
    firstKeys: h.keys[0]!.publicKey,
    rosters: h.rosters.map(wire),
    successions: h.successions.map(wire),
    mlDsaKeys: mlDsaKeysOf(...people),
});

/* off (1), everyone (2), managers (3), managers and the leaver removed (4). */
const narrowing = await history('family', { format: 3 });
const entries = (status: 'active' | 'left', since: number) => [
    manager.entry(['billing', 'members']),
    member.entry([]),
    leaver.entry([], since, status),
];
await narrowing.roster(manager, entries('active', 1));
narrowing.policies = [{ name: 'sharing', value: 'everyone' }];
await narrowing.roster(manager, entries('active', 1));
narrowing.policies = [{ name: 'sharing', value: 'managers' }];
await narrowing.roster(manager, entries('active', 1));
await narrowing.roster(manager, entries('left', 4));
/* everyone throughout; the leaver removed at 3. */
const open = await history('family', { format: 3 });
open.policies = [{ name: 'sharing', value: 'everyone' }];
await open.roster(manager, entries('active', 1));
await open.roster(manager, entries('active', 1));
await open.roster(manager, entries('left', 3));
/* A policy this client does not know, beside sharing. */
const newer = await history('family', { format: 3 });
newer.policies = [
    { name: 'publicLinks', value: 'never' },
    { name: 'sharing', value: 'everyone' },
];
await newer.roster(manager, [manager.entry(['billing', 'members']), member.entry([])]);
/* everyone (1), off (2), everyone again (3): a share ended by the narrowing stays ended. */
const flip = await history('family', { format: 3 });
for (const value of ['everyone', 'off', 'everyone']) {
    flip.policies = [{ name: 'sharing', value }];
    await flip.roster(manager, [manager.entry(['billing', 'members']), member.entry([])]);
}
/* everyone throughout; the leaver active at 1-2, left at 3-4, back at 5, gone again at 6. */
const back = await history('family', { format: 3 });
back.policies = [{ name: 'sharing', value: 'everyone' }];
for (const [status, since] of [
    ['active', 1],
    ['active', 1],
    ['left', 3],
    ['left', 3],
    ['active', 5],
    ['left', 6],
] as const)
    await back.roster(manager, entries(status, since));

const at = (h: History, version: number) => acceptedTo(h, version, people);
const served = (h: History) => h.rosters.map((r) => encode(r.statement));

/* Rosters a reader refuses, each a statement over the narrowing chain's version 3. */
const third = narrowing.statements[2]!;
const widened = new TextEncoder().encode(
    new TextDecoder()
        .decode(narrowing.rosters[2]!.statement)
        .replace('["sharing","managers"]', '["sharing","everyone"]'),
);
{
    const refused = await acceptRosters(
        inputOf(narrowing, people, {
            rosters: [
                narrowing.rosters[0]!,
                narrowing.rosters[1]!,
                { ...narrowing.rosters[2]!, statement: widened },
            ],
        }),
    ).then(
        () => false,
        () => true,
    );
    if (!refused) throw new Error('a widened roster was accepted');
}
const encodeRaw = (parts: unknown[]) => encode(new TextEncoder().encode(JSON.stringify(parts)));
const thirdParts = JSON.parse(new TextDecoder().decode(rosterStatement(third))) as unknown[];
const statementCases = [
    {
        name: 'a value the registry does not allow',
        statement: encodeRaw([...thirdParts.slice(0, 10), [['sharing', 'all']]]),
        refused: true,
    },
    {
        name: 'sharing in a company',
        statement: encodeRaw([...thirdParts.slice(0, 3), 'org', ...thirdParts.slice(4)]),
        refused: true,
    },
    {
        name: 'one policy twice',
        statement: encodeRaw([
            ...thirdParts.slice(0, 10),
            [
                ['sharing', 'off'],
                ['sharing', 'off'],
            ],
        ]),
        refused: true,
    },
    {
        name: 'policies out of order',
        statement: encodeRaw([
            ...thirdParts.slice(0, 10),
            [
                ['sharing', 'off'],
                ['publicLinks', 'never'],
            ],
        ]),
        refused: true,
    },
    {
        name: 'policies on format 2',
        statement: encodeRaw(['hushos/group/roster', 2, ...thirdParts.slice(2)]),
        refused: true,
    },
    {
        name: 'a format 3 roster without policies',
        statement: encodeRaw(thirdParts.slice(0, 10)),
        refused: true,
    },
    {
        name: 'an unknown policy with any value',
        statement: encodeRaw([
            ...thirdParts.slice(0, 10),
            [
                ['publicLinks', 'only with a password'],
                ['sharing', 'managers'],
            ],
        ]),
        refused: false,
    },
    { name: 'the roster as signed', statement: encode(rosterStatement(third)), refused: false },
];

for (const c of statementCases) {
    const refused = (() => {
        try {
            parseRoster(decode(c.statement));
            return false;
        } catch {
            return true;
        }
    })();
    if (refused !== c.refused) throw new Error(`${c.name}: refused ${refused}`);
}

/* The next roster over the newer chain: a role change carries the unknown policy; a policy change is refused. */
const newerChain = await acceptedTo(newer, 1, [manager, member]);
const roleChange = await nextRoster(
    newerChain,
    [manager.entry(['billing', 'members']), member.entry(['guardian'])],
    { signerUserId: manager.userId },
);
const nextRosterCases = [
    {
        name: 'a role change keeps a policy this client does not know',
        members: roleChange.members,
        signerUserId: manager.userId,
        policies: null,
        expected: { statement: encode(rosterStatement(roleChange)) },
    },
    {
        name: 'no policy changes while one is unknown',
        members: newerChain.roster.members,
        signerUserId: manager.userId,
        policies: { sharing: 'off' },
        expected: {
            refused: await nextRoster(newerChain, newerChain.roster.members, {
                signerUserId: manager.userId,
                policies: { sharing: 'off' },
            }).then(
                () => null,
                (error: Error) => error.message,
            ),
        },
    },
];
if (nextRosterCases[1]!.expected.refused !== UNKNOWN_POLICY)
    throw new Error('policy change was not refused');

/* Records, signed as the worker signs them. */
const keysOf = (who: Person) => ({
    encryptionPublicKey: decode(who.served.encryptionPublicKey, 32),
    kemPublicKey: who.kemPublicKey,
});
async function recordBy(
    who: Person,
    chain: AcceptedRosters,
    nodeId = NODE,
    grantee = outsider.userId,
    to: Person = outsider,
    linkKeys = '',
    role: 'viewer' | 'editor' = linkKeys ? 'editor' : 'viewer',
): Promise<SignedShareRecord> {
    return signShareRecord(
        chain,
        {
            workspaceId: AREA,
            nodeId,
            grantee,
            granteeKeyDigest: grantee.startsWith('link:')
                ? linkKeys
                : await granteeKeysDigest(keysOf(to)),
            role,
            granterUserId: who.userId,
        },
        who.signer,
        who.mlDsaPublicKey,
    );
}
/* A record's entry on the list: its digest, and the item and recipient it names. */
const entryFor = async (record: SignedShareRecord) => {
    const statement = decode(record.statement);
    const parsed = parseShareRecord(statement);
    return {
        digest: await shareRecordDigest(statement),
        nodeId: parsed.nodeId,
        grantee: parsed.grantee,
    };
};
/* The list's next version by `who`, with these entries as written (a writer may name any pair). */
const listEntries = (
    who: Person,
    chain: AcceptedRosters,
    current: VerifiedFamilyShares | null,
    entries: FamilyListEntry[],
) =>
    writeFamilyShares({
        chain,
        workspaceId: AREA,
        current,
        entries,
        writerUserId: who.userId,
        signer: who.signer,
        signerMlDsaPublicKey: who.mlDsaPublicKey,
    });
/* The list's next version by `who`, listing these records under their own items and recipients. */
const listBy = async (
    who: Person,
    chain: AcceptedRosters,
    current: VerifiedFamilyShares | null,
    records: SignedShareRecord[],
) => listEntries(who, chain, current, await Promise.all(records.map(entryFor)));
const digestFor = (record: SignedShareRecord) => shareRecordDigest(decode(record.statement));

const openBefore = await at(open, 2);

const byMember = await recordBy(member, openBefore);
const byLeaver = await recordBy(leaver, openBefore);
const link = await recordBy(member, openBefore, NODE, linkGrantee(LINK));
/* A link that lets people edit names the keys it writes with (linkKeysDigest in link-writer.ts). */
const LINK_KEYS = encode(new Uint8Array(32).fill(0xe1));
const OTHER_LINK_KEYS = encode(new Uint8Array(32).fill(0xe2));
const editLink = await recordBy(
    member,
    openBefore,
    NODE,
    linkGrantee(EDIT_LINK),
    outsider,
    LINK_KEYS,
);
const leaversLink = await recordBy(
    leaver,
    openBefore,
    NODE,
    linkGrantee(EDIT_LINK),
    outsider,
    LINK_KEYS,
);
const lateLeaver = await recordBy(leaver, openBefore, OTHER_NODE);
const narrowMember = await recordBy(member, await at(narrowing, 2));
const narrowManager = await recordBy(manager, await at(narrowing, 3), OTHER_NODE);

type RecordCase = {
    name: string;
    chain: 'open' | 'narrowing';
    head: number;
    signed: SignedShareRecord;
    expect: {
        workspaceId: string;
        nodeId: string;
        grantee: string;
        granteeKeysOf: number | null;
        linkKeys?: string;
    };
    expected: Awaited<ReturnType<typeof verifyShareRecord>> extends infer V
        ? V extends { ok: true }
            ? { ok: true; digest: string }
            : V
        : never;
};
const editDigest = await digestFor(editLink);
const recordCases: RecordCase[] = [
    {
        name: 'a member’s share under everyone',
        chain: 'open',
        head: 3,
        signed: byMember,
        expect: { workspaceId: AREA, nodeId: NODE, grantee: outsider.userId, granteeKeysOf: 3 },
        expected: { ok: true, digest: await digestFor(byMember) },
    },
    {
        name: 'a link',
        chain: 'open',
        head: 3,
        signed: link,
        expect: {
            workspaceId: AREA,
            nodeId: NODE,
            grantee: linkGrantee(LINK),
            granteeKeysOf: null,
        },
        expected: { ok: true, digest: await digestFor(link) },
    },
    ...(
        [
            ['a link that edits, with the keys it names', editLink, EDIT_LINK, LINK_KEYS, true],
            ['a link that edits, served other keys', editLink, EDIT_LINK, OTHER_LINK_KEYS, false],
            ['a link that edits, served as one that opens', editLink, EDIT_LINK, undefined, false],
            ['a link that opens, served as one that edits', link, LINK, LINK_KEYS, false],
        ] as const
    ).map(([name, signed, id, linkKeys, ok]) => ({
        name,
        chain: 'open' as const,
        head: 3,
        signed,
        expect: {
            workspaceId: AREA,
            nodeId: NODE,
            grantee: linkGrantee(id),
            granteeKeysOf: null,
            linkKeys,
        },
        expected: ok
            ? { ok: true as const, digest: editDigest }
            : { ok: false as const, reason: 'keys' as const },
    })),
    {
        name: 'a link that edits, by somebody who has left since',
        chain: 'open',
        head: 3,
        signed: leaversLink,
        expect: {
            workspaceId: AREA,
            nodeId: NODE,
            grantee: linkGrantee(EDIT_LINK),
            granteeKeysOf: null,
            linkKeys: LINK_KEYS,
        },
        expected: { ok: true, digest: await digestFor(leaversLink) },
    },
    {
        name: 'sealed to other keys than it names',
        chain: 'open',
        head: 3,
        signed: byMember,
        expect: { workspaceId: AREA, nodeId: NODE, grantee: outsider.userId, granteeKeysOf: 2 },
        expected: { ok: false, reason: 'keys' },
    },
    {
        name: 'served beside another item',
        chain: 'open',
        head: 3,
        signed: byMember,
        expect: {
            workspaceId: AREA,
            nodeId: OTHER_NODE,
            grantee: outsider.userId,
            granteeKeysOf: 3,
        },
        expected: { ok: false, reason: 'other-item' },
    },
    {
        name: 'with another member’s ML-DSA key',
        chain: 'open',
        head: 3,
        signed: { ...byMember, granterMlDsaPublicKey: manager.served.mlDsaPublicKey },
        expect: { workspaceId: AREA, nodeId: NODE, grantee: outsider.userId, granteeKeysOf: 3 },
        expected: { ok: false, reason: 'invalid' },
    },
    {
        name: 'a granter the named roster did not allow',
        chain: 'narrowing',
        head: 4,
        signed: await (async () => {
            // The member signs by hand, naming roster 3 (managers only).
            const { shareRecordStatement } = await import('../src/groups/family-shares');
            const { signHybrid } = await import('../src/primitives/signatures');
            const statement = shareRecordStatement({
                groupId: narrowing.groupId,
                workspaceId: AREA,
                nodeId: NODE,
                grantee: outsider.userId,
                granteeKeyDigest: await granteeKeysDigest(keysOf(outsider)),
                role: 'viewer',
                granterUserId: member.userId,
                granterKeyVersion: 1,
                rosterVersion: 3,
            });
            return {
                statement: encode(statement),
                signature: encode(await signHybrid(statement, member.signer)),
                granterMlDsaPublicKey: member.served.mlDsaPublicKey,
            };
        })(),
        expect: { workspaceId: AREA, nodeId: NODE, grantee: outsider.userId, granteeKeysOf: 3 },
        expected: { ok: false, reason: 'not-allowed' },
    },
];
const chains = { open, narrowing, flip, back } as const;
const person3 = { 1: manager, 2: member, 3: outsider, 4: leaver } as Record<number, Person>;
for (const c of recordCases) {
    const chain = await at(chains[c.chain], c.head);
    const verdict = await verifyShareRecord({
        chain,
        rosters: await rostersOnChain(chain, served(chains[c.chain])),
        signed: c.signed,
        expect: {
            ...c.expect,
            granteeKeys: c.expect.granteeKeysOf ? keysOf(person3[c.expect.granteeKeysOf]!) : null,
        },
    });
    const said = verdict.ok ? { ok: true, digest: verdict.digest } : verdict;
    if (!isDeepStrictEqual(said, c.expected)) throw new Error(`${c.name}: ${JSON.stringify(said)}`);
}

/* Lists and carries. */
const openHead = await at(open, 3);
const l1 = await listBy(member, openBefore, null, [byLeaver, byMember, link]);
const l2 = await listBy(member, openBefore, l1.verified, [byMember, link]);
// Version 3 by the leaver, in the removal's window, following the version this device saw.
const l3 = await listBy(leaver, openBefore, l2.verified, [byLeaver, byMember, link]);
const narrowList = await listBy(manager, await at(narrowing, 3), null, [
    narrowMember,
    narrowManager,
]);
const sawFirst = markAfterRead(null, openBefore.roster, l1.verified);
const sawSecond = markAfterRead(sawFirst, openBefore.roster, l2.verified);
/* A list signed by hand, as someone holding the old key could sign any statement. */
async function forgedBy(who: Person, list: Parameters<typeof familySharesStatement>[0]) {
    const statement = familySharesStatement(list);
    return {
        format: 1 as const,
        statement: encode(statement),
        signature: encode(await signHybrid(statement, who.signer)),
        mlDsaPublicKey: encode(who.mlDsaPublicKey),
    };
}
// The leaver's version 3 after the one seen, back-dating every entry to version 1.
const backDated = await forgedBy(leaver, {
    groupId: open.groupId,
    workspaceId: AREA,
    listVersion: 3,
    previousDigest: l2.verified.digest,
    writerUserId: leaver.userId,
    writerKeyVersion: 1,
    rosterVersion: 2,
    entries: (await Promise.all([byLeaver, byMember, link].map(entryFor)))
        .sort((a, b) => (a.digest < b.digest ? -1 : 1))
        .map((entry) => ({ ...entry, addedAt: 1 })),
});
// A rival version 2 and a version 3 on it: not the chain from what this device saw.
const rival2 = await listBy(manager, openBefore, l1.verified, [byLeaver, byMember, link]);
const rival3 = await listBy(manager, openBefore, rival2.verified, [byLeaver, byMember, link]);
// Versions this device never saw: it first looked after the removal, at version 1.
const g1 = await listBy(member, openBefore, null, [byMember, lateLeaver]);
const sawAfter = markAfterRead(null, openHead.roster, g1.verified);
const g2 = await listBy(member, openBefore, g1.verified, [byMember, lateLeaver]);
const g3 = await listBy(member, openBefore, g2.verified, [byLeaver, byMember, lateLeaver]);
const g3ByLeaver = await listBy(leaver, openBefore, g2.verified, [byMember, lateLeaver]);
// Shares to people on the member list: a member, and the leaver.
// Shares to people in the family: a member, the leaver while in, and the leaver after they left.
const backIn = await at(back, 2);
const backOut = await at(back, 3);
const toMember = await recordBy(manager, backIn, NODE, member.userId, member);
const toLeaverIn = await recordBy(member, backIn, NODE, leaver.userId, leaver);
const toLeaverOut = await recordBy(member, backOut, NODE, leaver.userId, leaver);
// Made after their last departure, and listed then.
const backLast = await at(back, 6);
const toLeaverLast = await recordBy(member, backLast, NODE, leaver.userId, leaver);
const lastList = await listBy(member, backLast, null, [toLeaverLast]);
const toFamily = await listBy(member, backOut, null, [toMember, toLeaverIn, toLeaverOut]);
// The member's record listed under another item: a writer's slip, or a hand that would keep it.
const mismatched = await listEntries(member, openBefore, null, [
    { ...(await entryFor(byMember)), nodeId: OTHER_NODE },
]);
// Under everyone (flip 1), listed then.
const flipFirst = await at(flip, 1);
const flipRecord = await recordBy(member, flipFirst);
const flipList = await listBy(member, flipFirst, null, [flipRecord]);
const shareItem = (id: string, record: SignedShareRecord, nodeId = NODE) => ({
    id,
    nodeId,
    grantee: outsider.userId,
    granteeKeysOf: 3,
    record,
});
const linkItem = {
    id: 'link',
    nodeId: NODE,
    grantee: linkGrantee(LINK),
    granteeKeysOf: null,
    record: link,
};

const editList = await listBy(member, openBefore, null, [link, editLink]);
const editItem = (id: string, linkKeys?: string) => ({
    ...linkItem,
    id,
    grantee: linkGrantee(EDIT_LINK),
    linkKeys,
    record: editLink,
});

/*
 * A link that edits, a view link and a share with somebody outside who may edit, by each of two
 * makers, in the family that the leaver leaves and comes back to: made while both were in (2), and by the leaver once back (5).
 */
const madeByMakers = await Promise.all(
    (
        [
            ['here', member, backIn],
            ['gone', leaver, backIn],
            ['again', leaver, await at(back, 5)],
        ] as const
    ).map(async ([name, maker, chain]) => {
        const edits = await recordBy(
            maker,
            chain,
            NODE,
            linkGrantee(EDIT_LINK),
            outsider,
            LINK_KEYS,
        );
        const views = await recordBy(maker, chain, NODE, linkGrantee(LINK));
        const person = await recordBy(maker, chain, NODE, outsider.userId, outsider, '', 'editor');
        return [
            { ...editItem(`${name}-edits`, LINK_KEYS), record: edits },
            { ...linkItem, id: `${name}-views`, record: views },
            shareItem(`${name}-person`, person),
        ];
    }),
);
const [here, gone, again] = madeByMakers;
const madeIn = await listBy(
    member,
    backIn,
    null,
    [...here!, ...gone!].map((item) => item.record),
);
const madeSince = await listBy(
    member,
    await at(back, 5),
    madeIn.verified,
    [...here!, ...gone!, ...again!].map((item) => item.record),
);

/* The leaver's link has a new address: a manager signed for it once the leaver had gone, in the place of theirs. */
const leaversEdits = gone![0]!;
const backGone = await at(back, 4);
const newAddress = await recordBy(
    manager,
    backGone,
    NODE,
    linkGrantee(EDIT_LINK),
    outsider,
    OTHER_LINK_KEYS,
);
const before = await listBy(member, backIn, null, [leaversEdits.record]);
const instead = await listBy(manager, backGone, before.verified, [newAddress]);
/* One the leaver lists in the removal's window, after this device last looked. */
const seenFirst = await listBy(member, openBefore, null, [link]);
const listedLate = await listBy(leaver, openBefore, seenFirst.verified, [link, leaversLink]);
/* One a member made while everyone could share. */
const everyone = await at(narrowing, 2);
const narrowEdits = await recordBy(
    member,
    everyone,
    NODE,
    linkGrantee(EDIT_LINK),
    outsider,
    LINK_KEYS,
);
const narrowEditList = await listBy(member, everyone, null, [narrowEdits]);

type CarryCase = {
    name: string;
    chain: 'open' | 'narrowing' | 'flip' | 'back';
    head: number;
    /* The roster versions served, when not all of them. */
    served?: number[];
    document: unknown;
    mark: FamilySharesMark | null;
    items: (Omit<CarryItem, 'granteeKeys'> & { granteeKeysOf: number | null })[];
    expected:
        | { carried: string[]; ended: { id: string; reason: string }[]; fromRemoved: number }
        | { refused: string };
};
const carryCases: CarryCase[] = [
    {
        name: 'listed and verified shares and links are carried; the rest end',
        chain: 'open',
        head: 3,
        document: l1.document,
        mark: sawFirst,
        items: [
            shareItem('member', byMember),
            linkItem,
            { ...shareItem('unrecorded', byMember), record: null },
            shareItem('late', lateLeaver, OTHER_NODE),
            shareItem('leaver', byLeaver),
        ],
        expected: {
            carried: ['leaver', 'link', 'member'],
            ended: [
                { id: 'unrecorded', reason: 'no-record' },
                { id: 'late', reason: 'not-listed' },
            ],
            fromRemoved: 0,
        },
    },
    {
        name: 'a link that edits is carried with the keys its record names, and with no others',
        chain: 'open',
        head: 3,
        document: editList.document,
        mark: null,
        items: [
            linkItem,
            editItem('edit', LINK_KEYS),
            editItem('swapped', OTHER_LINK_KEYS),
            editItem('unnamed'),
            { ...linkItem, id: 'widened', linkKeys: LINK_KEYS },
        ],
        expected: {
            carried: ['edit', 'link'],
            ended: [
                { id: 'swapped', reason: 'record' },
                { id: 'unnamed', reason: 'record' },
                { id: 'widened', reason: 'record' },
            ],
            fromRemoved: 0,
        },
    },
    {
        name: 'a link that edits is carried while its maker is in the family, as a view link and a share are',
        chain: 'back',
        head: 2,
        document: madeIn.document,
        mark: null,
        items: [...here!, ...gone!],
        expected: {
            carried: [
                'gone-edits',
                'gone-person',
                'gone-views',
                'here-edits',
                'here-person',
                'here-views',
            ],
            ended: [],
            fromRemoved: 0,
        },
    },
    {
        name: 'a link that edits outlives its maker in the family, as their view link and their share with somebody who may edit do',
        chain: 'back',
        head: 4,
        document: madeIn.document,
        mark: markAfterRead(null, backIn.roster, madeIn.verified),
        items: [...here!, ...gone!],
        expected: {
            carried: [
                'gone-edits',
                'gone-person',
                'gone-views',
                'here-edits',
                'here-person',
                'here-views',
            ],
            ended: [],
            fromRemoved: 0,
        },
    },
    {
        name: 'a maker who left and came back changes nothing for what they made before',
        chain: 'back',
        head: 5,
        document: madeSince.document,
        mark: null,
        items: [...here!, ...gone!, ...again!],
        expected: {
            carried: [
                'again-edits',
                'again-person',
                'again-views',
                'gone-edits',
                'gone-person',
                'gone-views',
                'here-edits',
                'here-person',
                'here-views',
            ],
            ended: [],
            fromRemoved: 0,
        },
    },
    {
        name: 'a manager’s record for a new address takes the place of the maker’s, who has left: the old address ends, and neither record vouches for the other’s keys',
        chain: 'back',
        head: 4,
        document: instead.document,
        mark: markAfterRead(null, backIn.roster, before.verified),
        items: [
            { ...editItem('new', OTHER_LINK_KEYS), record: newAddress },
            leaversEdits,
            { ...editItem('new-record-old-keys', LINK_KEYS), record: newAddress },
            { ...leaversEdits, id: 'old-record-new-keys', linkKeys: OTHER_LINK_KEYS },
        ],
        expected: {
            carried: ['new'],
            ended: [
                { id: 'gone-edits', reason: 'not-listed' },
                { id: 'new-record-old-keys', reason: 'record' },
                { id: 'old-record-new-keys', reason: 'record' },
            ],
            fromRemoved: 0,
        },
    },
    {
        name: 'the old address, served with the list from before the new one, is refused',
        chain: 'back',
        head: 4,
        document: before.document,
        mark: markAfterRead(
            markAfterRead(null, backIn.roster, before.verified),
            backGone.roster,
            instead.verified,
        ),
        items: [leaversEdits],
        expected: { refused: OLDER_LIST },
    },
    {
        name: 'a removed maker’s link that edits, listed only after this device last looked, ends',
        chain: 'open',
        head: 3,
        document: listedLate.document,
        mark: markAfterRead(null, openBefore.roster, seenFirst.verified),
        items: [linkItem, { ...editItem('late', LINK_KEYS), record: leaversLink }],
        expected: {
            carried: ['link'],
            ended: [{ id: 'late', reason: 'added-after-removal' }],
            fromRemoved: 0,
        },
    },
    {
        name: 'a narrower setting ends a link that edits whose maker may no longer share',
        chain: 'narrowing',
        head: 3,
        document: narrowEditList.document,
        mark: null,
        items: [{ ...editItem('member', LINK_KEYS), record: narrowEdits }],
        expected: {
            carried: [],
            ended: [{ id: 'member', reason: 'not-allowed' }],
            fromRemoved: 0,
        },
    },
    {
        name: 'a removed sharer’s share listed only after this device last looked ends',
        chain: 'open',
        head: 3,
        document: l3.document,
        mark: sawSecond,
        items: [shareItem('leaver', byLeaver), shareItem('member', byMember)],
        expected: {
            carried: ['member'],
            ended: [{ id: 'leaver', reason: 'added-after-removal' }],
            fromRemoved: 0,
        },
    },
    {
        name: 'a back-dated addedAt is not believed: only the records this device saw count',
        chain: 'open',
        head: 3,
        document: backDated,
        mark: sawSecond,
        items: [shareItem('leaver', byLeaver), shareItem('member', byMember), linkItem],
        expected: {
            carried: ['link', 'member'],
            ended: [{ id: 'leaver', reason: 'added-after-removal' }],
            fromRemoved: 0,
        },
    },
    {
        name: 'with no mark from before the removal it is carried and reported',
        chain: 'open',
        head: 3,
        document: l3.document,
        mark: null,
        items: [shareItem('leaver', byLeaver)],
        expected: { carried: ['leaver'], ended: [], fromRemoved: 1 },
    },
    {
        name: 'an older list than this device has seen is refused',
        chain: 'open',
        head: 3,
        document: l1.document,
        mark: markAfterRead(null, openBefore.roster, l3.verified),
        items: [],
        expected: { refused: OLDER_LIST },
    },
    {
        name: 'no list at all after this device saw one is refused',
        chain: 'open',
        head: 3,
        document: null,
        mark: sawFirst,
        items: [],
        expected: { refused: OLDER_LIST },
    },
    {
        name: 'a next version that does not follow the one this device saw is refused',
        chain: 'open',
        head: 3,
        document: rival3.document,
        mark: sawSecond,
        items: [shareItem('member', byMember)],
        expected: { refused: UNLINKED_LIST },
    },
    {
        name: 'across versions this device never saw, a removed sharer’s record it did not see ends',
        chain: 'open',
        head: 3,
        document: g3.document,
        mark: sawAfter,
        items: [
            shareItem('leaver', byLeaver),
            shareItem('member', byMember),
            shareItem('late', lateLeaver, OTHER_NODE),
        ],
        expected: {
            carried: ['late', 'member'],
            ended: [{ id: 'leaver', reason: 'added-after-removal' }],
            fromRemoved: 1,
        },
    },
    {
        name: 'across versions this device never saw, a list someone now gone wrote is refused',
        chain: 'open',
        head: 3,
        document: g3ByLeaver.document,
        mark: sawAfter,
        items: [shareItem('member', byMember)],
        expected: { refused: GAP_WRITER_LEFT },
    },
    {
        name: 'one id named twice refuses the node',
        chain: 'open',
        head: 3,
        document: l1.document,
        mark: sawFirst,
        items: [shareItem('member', byMember), { ...linkItem, id: 'member' }],
        expected: { refused: DUPLICATE_GRANT },
    },
    {
        name: 'a share made to a member ends, whether they are still in or left since',
        chain: 'back',
        head: 4,
        document: toFamily.document,
        mark: null,
        items: [
            {
                id: 'member',
                nodeId: NODE,
                grantee: member.userId,
                granteeKeysOf: 2,
                record: toMember,
            },
            {
                id: 'while-in',
                nodeId: NODE,
                grantee: leaver.userId,
                granteeKeysOf: 4,
                record: toLeaverIn,
            },
        ],
        expected: {
            carried: [],
            ended: [
                { id: 'member', reason: 'grantee-member' },
                { id: 'while-in', reason: 'grantee-member' },
            ],
            fromRemoved: 0,
        },
    },
    {
        name: 'a share made to someone after they left is an outsider’s, and carried',
        chain: 'back',
        head: 4,
        document: toFamily.document,
        mark: null,
        items: [
            {
                id: 'after',
                nodeId: NODE,
                grantee: leaver.userId,
                granteeKeysOf: 4,
                record: toLeaverOut,
            },
        ],
        expected: { carried: ['after'], ended: [], fromRemoved: 0 },
    },
    {
        name: 'a share made to someone after they left ends once they are back',
        chain: 'back',
        head: 5,
        document: toFamily.document,
        mark: null,
        items: [
            {
                id: 'after',
                nodeId: NODE,
                grantee: leaver.userId,
                granteeKeysOf: 4,
                record: toLeaverOut,
            },
        ],
        expected: {
            carried: [],
            ended: [{ id: 'after', reason: 'grantee-member' }],
            fromRemoved: 0,
        },
    },
    {
        name: 'a share made to an outsider who joined since and left again before this key change ends',
        chain: 'back',
        head: 6,
        document: toFamily.document,
        mark: null,
        items: [
            {
                id: 'after',
                nodeId: NODE,
                grantee: leaver.userId,
                granteeKeysOf: 4,
                record: toLeaverOut,
            },
        ],
        expected: {
            carried: [],
            ended: [{ id: 'after', reason: 'grantee-member' }],
            fromRemoved: 0,
        },
    },
    {
        name: 'a member list in between that the server withholds ends a share to someone who left',
        chain: 'back',
        head: 6,
        served: [1, 2, 3, 4, 6],
        document: toFamily.document,
        mark: null,
        items: [
            {
                id: 'after',
                nodeId: NODE,
                grantee: leaver.userId,
                granteeKeysOf: 4,
                record: toLeaverOut,
            },
        ],
        expected: { carried: [], ended: [{ id: 'after', reason: 'no-roster' }], fromRemoved: 0 },
    },
    {
        name: 'a share made after their last departure is an outsider’s, and carried',
        chain: 'back',
        head: 6,
        document: lastList.document,
        mark: null,
        items: [
            {
                id: 'last',
                nodeId: NODE,
                grantee: leaver.userId,
                granteeKeysOf: 4,
                record: toLeaverLast,
            },
        ],
        expected: { carried: ['last'], ended: [], fromRemoved: 0 },
    },
    {
        name: 'a list that does not verify ends every share and link, whatever the mark says',
        chain: 'open',
        head: 3,
        document: { ...l1.document, mlDsaPublicKey: manager.served.mlDsaPublicKey },
        mark: sawSecond,
        items: [shareItem('member', byMember), linkItem],
        expected: {
            carried: [],
            ended: [
                { id: 'member', reason: 'list-unreadable' },
                { id: 'link', reason: 'list-unreadable' },
            ],
            fromRemoved: 0,
        },
    },
    {
        name: 'a record listed under another item than its own ends',
        chain: 'open',
        head: 3,
        document: mismatched.document,
        mark: null,
        items: [shareItem('member', byMember)],
        expected: {
            carried: [],
            ended: [{ id: 'member', reason: 'list-mismatch' }],
            fromRemoved: 0,
        },
    },
    {
        name: 'a list that did not open reads the same',
        chain: 'open',
        head: 3,
        document: UNREADABLE_LIST,
        mark: null,
        items: [shareItem('member', byMember)],
        expected: {
            carried: [],
            ended: [{ id: 'member', reason: 'list-unreadable' }],
            fromRemoved: 0,
        },
    },
    {
        name: 'a narrower setting ends what it no longer allows',
        chain: 'narrowing',
        head: 4,
        document: narrowList.document,
        mark: null,
        items: [shareItem('member', narrowMember), shareItem('manager', narrowManager, OTHER_NODE)],
        expected: {
            carried: ['manager'],
            ended: [{ id: 'member', reason: 'not-allowed' }],
            fromRemoved: 0,
        },
    },
    {
        name: 'a share a narrower setting ended stays ended when a later one widens again',
        chain: 'flip',
        head: 3,
        document: flipList.document,
        mark: null,
        items: [shareItem('member', flipRecord)],
        expected: { carried: [], ended: [{ id: 'member', reason: 'not-allowed' }], fromRemoved: 0 },
    },
    {
        name: 'a member list in between that the server withholds ends it',
        chain: 'flip',
        head: 3,
        served: [1, 3],
        document: flipList.document,
        mark: null,
        items: [shareItem('member', flipRecord)],
        expected: { carried: [], ended: [{ id: 'member', reason: 'no-roster' }], fromRemoved: 0 },
    },
];
for (const c of carryCases) {
    const chain = await at(chains[c.chain], c.head);
    const all = served(chains[c.chain]);
    const rosters = await rostersOnChain(
        chain,
        c.served ? c.served.map((version) => all[version - 1]!) : all,
    );
    const outcome = await (async () => {
        const list = await readFamilyShares({
            chain,
            rosters,
            workspaceId: AREA,
            document: c.document,
        });
        const report = await carryShares({
            chain,
            rosters,
            workspaceId: AREA,
            list,
            mark: c.mark,
            items: c.items.map((item) => ({
                ...item,
                granteeKeys: item.granteeKeysOf ? keysOf(person3[item.granteeKeysOf]!) : null,
            })),
        });
        return {
            carried: [...report.carried].sort(),
            ended: report.ended,
            fromRemoved: report.fromRemoved,
        };
    })().catch((error: Error) => ({ refused: error.message }));
    if (!isDeepStrictEqual(outcome, c.expected))
        throw new Error(`${c.name}: ${JSON.stringify(outcome)}`);
}

/*
 * Lists written in place of one that did not read (replaceFamilyShares): the
 * version and previous digest each twin works out from the same mark and
 * served document, and a document the other twin must read as verified.
 */
const junkEnvelope = encode(new Uint8Array(96).fill(7));
const replacementCases = [
    { name: 'nothing seen, nothing served', mark: null, served: null },
    {
        name: 'the very next version after the newest seen',
        mark: sawSecond,
        served: { version: 2 },
    },
    {
        name: 'past a served version beyond the newest seen',
        mark: sawSecond,
        served: { version: 5 },
    },
    { name: 'no mark, a document served', mark: null, served: { version: 4 } },
];
const replacements = [];
for (const c of replacementCases) {
    const document0 = c.served ? { version: c.served.version, envelope: junkEnvelope } : null;
    const { document, verified } = await replaceFamilyShares({
        chain: openHead,
        workspaceId: AREA,
        mark: c.mark,
        served: document0
            ? { version: document0.version, envelope: decode(document0.envelope) }
            : null,
        writerUserId: manager.userId,
        signer: manager.signer,
        signerMlDsaPublicKey: manager.mlDsaPublicKey,
    });
    const read = await readFamilyShares({
        chain: openHead,
        rosters: await rostersOnChain(openHead, served(open)),
        workspaceId: AREA,
        document,
    });
    if (read === null || read === 'unreadable' || read.list.entries.length)
        throw new Error(`${c.name}: the replacement does not read`);
    replacements.push({
        name: c.name,
        chain: 'open',
        head: 3,
        mark: c.mark,
        served: document0,
        document,
        expected: {
            listVersion: verified.list.listVersion,
            previousDigest: verified.list.previousDigest,
        },
    });
}
if (
    replacements.map((r) => r.expected.listVersion).join() !== '1,3,6,5' ||
    replacements[1]!.expected.previousDigest !== l2.verified.digest
)
    throw new Error('replacement versions are not as declared');

/* The recipient's check (checkRecordAsGrantee): the sharer as the recipient trusts them. */
const granteeCases = [
    {
        name: 'the record its sharer signed, for this item and these keys',
        signed: byMember,
        sharer: 2,
        nodeId: NODE,
        grantee: outsider.userId,
        keysOf: [3],
        expected: true,
    },
    {
        name: 'checked under someone else’s keys',
        signed: byMember,
        sharer: 1,
        nodeId: NODE,
        grantee: outsider.userId,
        keysOf: [3],
        expected: false,
    },
    {
        name: 'for another item',
        signed: byMember,
        sharer: 2,
        nodeId: OTHER_NODE,
        grantee: outsider.userId,
        keysOf: [3],
        expected: false,
    },
    {
        name: 'naming keys the recipient never had',
        signed: byMember,
        sharer: 2,
        nodeId: NODE,
        grantee: outsider.userId,
        keysOf: [2],
        expected: false,
    },
    {
        name: 'for another recipient',
        signed: byMember,
        sharer: 2,
        nodeId: NODE,
        grantee: member.userId,
        keysOf: [3],
        expected: false,
    },
    {
        name: 'a link’s record is no person’s',
        signed: link,
        sharer: 2,
        nodeId: NODE,
        grantee: outsider.userId,
        keysOf: [3],
        expected: false,
    },
];
const peopleByN = { 1: manager, 2: member, 3: outsider, 4: leaver } as Record<number, Person>;
for (const c of granteeCases) {
    const sharer = peopleByN[c.sharer]!;
    const said = await checkRecordAsGrantee({
        signed: c.signed,
        sharer: {
            userId: member.userId,
            signingPublicKey: decode(sharer.served.signingPublicKey, 32),
            mlDsaPublicKey: sharer.mlDsaPublicKey,
        },
        workspaceId: AREA,
        nodeId: c.nodeId,
        granteeUserId: c.grantee,
        granteeKeys: c.keysOf.map((n) => keysOf(peopleByN[n]!)),
    });
    if (said !== c.expected) throw new Error(`${c.name}: ${said}`);
}

/* Lists a reader refuses. */
const listCases = [
    {
        name: 'as its writer signed it',
        chain: 'open',
        head: 3,
        document: l1.document,
        workspaceId: AREA,
        expected: { listVersion: 1, digest: l1.verified.digest },
    },
    {
        name: 'another folder’s',
        chain: 'open',
        head: 3,
        document: l1.document,
        workspaceId: OTHER_NODE,
        expected: { refused: 'This folder’s list of shares could not be checked.' },
    },
    {
        name: 'another member’s key beside it',
        chain: 'open',
        head: 3,
        document: { ...l1.document, mlDsaPublicKey: manager.served.mlDsaPublicKey },
        workspaceId: AREA,
        expected: { refused: 'This folder’s list of shares could not be checked.' },
    },
    {
        name: 'an entry dropped',
        chain: 'open',
        head: 3,
        document: { ...l2.document, statement: l1.document.statement },
        workspaceId: AREA,
        expected: { refused: 'This folder’s list of shares could not be checked.' },
    },
];
for (const c of listCases) {
    const chain = await at(chains[c.chain as 'open'], c.head);
    const outcome = await verifyFamilyShares({
        chain,
        rosters: await rostersOnChain(chain, served(chains[c.chain as 'open'])),
        workspaceId: c.workspaceId,
        document: c.document,
    }).then(
        (v) => ({ listVersion: v.list.listVersion, digest: v.digest }),
        (error: Error) => ({ refused: error.message }),
    );
    if (!isDeepStrictEqual(outcome, c.expected))
        throw new Error(`${c.name}: ${JSON.stringify(outcome)}`);
}

await writeFile(
    new URL('web-family-sharing.json', fixtures),
    `${JSON.stringify(
        {
            generatedBy: 'packages/crypto/scripts/family-sharing-fixtures.ts',
            registry,
            area: AREA,
            people: Object.fromEntries(
                [manager, member, outsider, leaver].map((who) => [
                    who.n,
                    { userId: who.userId, served: who.served },
                ]),
            ),
            chains: {
                open: chainOf(open),
                narrowing: chainOf(narrowing),
                newer: chainOf(newer),
                flip: chainOf(flip),
                back: chainOf(back),
            },
            widened: { chain: 'narrowing', version: 3, statement: encode(widened) },
            statementCases,
            nextRosterCases,
            recordCases,
            listCases,
            carryCases,
            // The sharer is always person 2's user id; `sharer` names whose keys it is checked under.
            granteeCases,
            replacements,
        },
        null,
        2,
    )}\n`,
);
