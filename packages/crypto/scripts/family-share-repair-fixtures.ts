import { writeFile } from 'node:fs/promises';
import {
    AREA,
    NODE,
    acceptedTo,
    history,
    mlDsaKeysOf,
    person,
    type Person,
} from '../src/groups/group-testkit';
import type { SignedGroupStatement } from '../src/groups/groups';
import {
    LIST_VERSIONS_AHEAD,
    endsFamilyEntry,
    sameFamilyEnd,
    granteeKeysDigest,
    markAfterRead,
    replaceFamilyShares,
    shareRecordDigest,
    signShareRecord,
    writeFamilyShares,
    type FamilyEnd,
    type FamilyListEntry,
    type FamilySharesList,
    type FamilySharesMark,
    type VerifiedFamilyShares,
} from '../src/groups/family-shares';
import { decode, encode } from '../src/primitives/keys';
import {
    judgeCase,
    listAfter,
    type RepairCase,
    type RepairFixtures,
} from '../src/groups/family-share-repair-testkit';

/*
 * A family folder's list of shares that doesn't follow the one a device saw, and its repair
 * (docs/family-sharing-design.md, "A list written out of turn"), as the web decides it: for the
 * phones' Rust core to match (crates/hushos-core/fixtures/family-share-repair.json). Each case is
 * a check of a served list against a device's mark (what familySharesCheck answers), a repair of
 * it by someone in the family (familySharesRepair), or a list put in place of one that didn't read
 * (replaceFamilyShares). With them, what an end takes off the list, and lists edited one after
 * another by the web and the phones. Every case is judged here before anything is written. The repaired list's
 * statement is deterministic; its signature is not, and isn't compared. Regenerate with
 * `bun run fixtures:groups` at the repository root.
 */

const [manager, member, outsider, leaver] = (await Promise.all(
    [1, 2, 3, 4].map((n) => person(n)),
)) as [Person, Person, Person, Person];
const people = [manager, member, leaver];
const OTHER_NODE = '0f0f0f0f-0f0f-4f0f-8f0f-0f0f0f0f0f0f';
const THIRD_NODE = '0d0d0d0d-0d0d-4d0d-8d0d-0d0d0d0d0d0d';

const wire = (signed: SignedGroupStatement) => ({
    statement: encode(signed.statement),
    signature: { ed25519: encode(signed.signature.ed25519), mlDsa: encode(signed.signature.mlDsa) },
    signerSignature: encode(signed.signerSignature),
});

/* Everyone shares throughout; the manager manages; the leaver is marked left at 3. */
const h = await history('family', { format: 3 });
h.policies = [{ name: 'sharing', value: 'everyone' }];
const entries = (status: 'active' | 'left', since: number) => [
    manager.entry(['billing', 'members']),
    member.entry([]),
    leaver.entry([], since, status),
];
await h.roster(manager, entries('active', 1));
await h.roster(manager, entries('active', 1));
await h.roster(manager, entries('left', 3));
const before = await acceptedTo(h, 2, people);
const head = await acceptedTo(h, 3, people);

async function entryOf(who: Person, nodeId: string): Promise<FamilyListEntry> {
    const record = await signShareRecord(
        before,
        {
            workspaceId: AREA,
            nodeId,
            grantee: outsider.userId,
            granteeKeyDigest: await granteeKeysDigest({
                encryptionPublicKey: decode(outsider.served.encryptionPublicKey, 32),
                kemPublicKey: outsider.kemPublicKey,
            }),
            role: 'viewer',
            granterUserId: who.userId,
        },
        who.signer,
        who.mlDsaPublicKey,
    );
    return {
        digest: await shareRecordDigest(decode(record.statement)),
        nodeId,
        grantee: outsider.userId,
    };
}
/* A list `who` signs at `listVersion` after `previous`, stored as document `at`. */
async function signed(
    who: Person,
    listVersion: number,
    at: number,
    listed: FamilyListEntry[],
    previous: VerifiedFamilyShares | null = null,
) {
    const written = await writeFamilyShares({
        chain: before,
        workspaceId: AREA,
        current:
            listVersion === 1
                ? null
                : {
                      list: {
                          groupId: before.groupId,
                          workspaceId: AREA,
                          previousDigest: '',
                          writerUserId: who.userId,
                          writerKeyVersion: 1,
                          rosterVersion: 2,
                          listVersion: listVersion - 1,
                          entries: [],
                      } as FamilySharesList,
                      digest: previous?.digest ?? encode(new Uint8Array(32).fill(listVersion)),
                  },
        entries: listed,
        writerUserId: who.userId,
        signer: who.signer,
        signerMlDsaPublicKey: who.mlDsaPublicKey,
    });
    return { ...written, verified: { ...written.verified, documentVersion: at } };
}

const kept = await entryOf(member, NODE);
const stopped = await entryOf(member, OTHER_NODE);
const added = await entryOf(member, THIRD_NODE);
const v1 = await signed(member, 1, 1, [kept, stopped]);
const v2 = await signed(member, 2, 2, [kept, stopped], v1.verified);
const sawSecond = markAfterRead(null, head.roster, v2.verified);
const rival = await signed(member, 3, 3, [kept, stopped, added]);
const next = await signed(member, 3, 3, [kept], v2.verified);
const gapByLeaver = await signed(leaver, 4, 4, [kept, stopped], v2.verified);
const oldByLeaver = await signed(leaver, 1, 1, [kept, stopped, added]);
const sameVersionLater = await signed(member, 2, 3, [kept, stopped, added]);
const atLimit = await signed(member, 3 + LIST_VERSIONS_AHEAD, 3, [kept], v2.verified);
const aboveLimit = await signed(member, 4 + LIST_VERSIONS_AHEAD, 3, [kept], v2.verified);
const planted = await signed(member, 2 ** 52 - 1, 3, [kept], v2.verified);
// Every device took a list at the limit (document 3); the server then serves an older envelope, a
// list ahead of its own lower number, which puts that row out of reach and leaves version 2 newest.
const tookAtLimit = markAfterRead(
    markAfterRead(null, before.roster, v2.verified),
    head.roster,
    atLimit.verified,
);
const aheadOlder = await signed(member, 5, 2, [kept, stopped, added]);
// The one list seen at two roster versions, its records kept with the newer row only.
const sawTwice: FamilySharesMark = {
    ...sawSecond,
    seen: [[2, 2, v2.verified.digest, null], ...sawSecond.seen],
};
// The same, an edit having moved the older row with only what was seen by then: a family check saw both since.
const sawMoreSince: FamilySharesMark = {
    ...sawSecond,
    seen: [[2, 2, v2.verified.digest, [kept.digest]], ...sawSecond.seen],
};
const unnumbered = (mark: FamilySharesMark): FamilySharesMark => ({ seen: mark.seen });
const tookPlanted = {
    seen: [[3, 2 ** 52 - 1, planted.verified.digest, [kept.digest]]],
} as FamilySharesMark;
// A server gone back to a backup: this device saw version 8 at document 8; it serves document 5.
const v8 = await signed(member, 8, 8, [kept]);
const sawEighth = markAfterRead(null, head.roster, v8.verified);
const restoredRival = await signed(member, 10, 7, [kept]);
const replaced = await replaceFamilyShares({
    chain: head,
    workspaceId: AREA,
    mark: sawEighth,
    served: { version: 5, envelope: new Uint8Array(8) },
    writerUserId: manager.userId,
    signer: manager.signer,
    signerMlDsaPublicKey: manager.mlDsaPublicKey,
});
const afterRestore = markAfterRead(sawEighth, head.roster, {
    ...replaced.verified,
    documentVersion: 6,
});

const live = [kept.digest, stopped.digest, added.digest];
const cases: RepairCase[] = [
    {
        name: 'the very next version, named after the one seen, is taken, and the number moves with it',
        kind: 'check',
        document: next.document,
        documentVersion: 3,
        mark: sawSecond,
        expected: { listVersion: 3, documentVersion: 3 },
    },
    {
        name: 'a next version named after some other one is to repair',
        kind: 'check',
        document: rival.document,
        documentVersion: 3,
        mark: sawSecond,
        expected: { refused: 'unlinked' },
    },
    {
        name: 'a manager’s device repairs it to what it saw, is live and it didn’t end',
        kind: 'repair',
        writer: 1,
        document: rival.document,
        documentVersion: 3,
        mark: sawSecond,
        live: [kept.digest, added.digest],
        ended: [],
        expected: { entries: [kept.digest], listVersion: 4, previous: 'served' },
    },
    {
        name: 'less what this device ended and still owes the list',
        kind: 'repair',
        writer: 1,
        document: rival.document,
        documentVersion: 3,
        mark: sawSecond,
        live,
        ended: [{ nodeId: OTHER_NODE, grantee: outsider.userId }],
        expected: { entries: [kept.digest], listVersion: 4, previous: 'served' },
    },
    {
        name: 'less only what the list held when this device ended it: a share listed since stays',
        kind: 'repair',
        writer: 1,
        document: rival.document,
        documentVersion: 3,
        mark: sawSecond,
        live,
        ended: [
            { nodeId: OTHER_NODE, grantee: outsider.userId, addedAt: 2 },
            { nodeId: NODE, grantee: outsider.userId, addedAt: 3 },
        ],
        expected: { entries: [stopped.digest], listVersion: 4, previous: 'served' },
    },
    {
        name: 'only a manager’s device repairs',
        kind: 'repair',
        writer: 2,
        document: rival.document,
        documentVersion: 3,
        mark: sawSecond,
        live,
        ended: [],
        expected: { refused: 'only-managers' },
    },
    {
        name: 'a list that follows is not repaired',
        kind: 'repair',
        writer: 1,
        document: next.document,
        documentVersion: 3,
        mark: sawSecond,
        live,
        ended: [],
        expected: { none: true },
    },
    {
        name: 'versions nobody saw, last written by someone since marked left',
        kind: 'check',
        document: gapByLeaver.document,
        documentVersion: 4,
        mark: sawSecond,
        expected: { refused: 'gap-writer-left' },
    },
    {
        name: 'repaired past versions nobody saw',
        kind: 'repair',
        writer: 1,
        document: gapByLeaver.document,
        documentVersion: 4,
        mark: sawSecond,
        live,
        ended: [],
        expected: {
            entries: [kept.digest, stopped.digest].sort(),
            listVersion: 5,
            previous: 'served',
        },
    },
    {
        name: 'another list at the version seen, under a later number, was written out of turn',
        kind: 'check',
        document: sameVersionLater.document,
        documentVersion: 3,
        mark: sawSecond,
        expected: { refused: 'unlinked' },
    },
    {
        name: 'and is repaired past the document’s number',
        kind: 'repair',
        writer: 1,
        document: sameVersionLater.document,
        documentVersion: 3,
        mark: sawSecond,
        live,
        ended: [],
        expected: {
            entries: [kept.digest, stopped.digest].sort(),
            listVersion: 4,
            previous: 'served',
        },
    },
    {
        name: 'a mark from before the number was kept can’t tell that from an older copy',
        kind: 'check',
        document: sameVersionLater.document,
        documentVersion: 3,
        mark: unnumbered(sawSecond),
        expected: { refused: 'older' },
    },
    {
        name: 'a mark from before the number was kept refuses an older copy, whatever its own number',
        kind: 'check',
        document: v1.document,
        documentVersion: 1,
        mark: unnumbered(sawSecond),
        expected: { refused: 'older' },
    },
    {
        name: 'and one by someone since marked left, under a lower number',
        kind: 'check',
        document: oldByLeaver.document,
        documentVersion: 1,
        mark: unnumbered(sawSecond),
        expected: { refused: 'older' },
    },
    {
        name: 'a device that took only a planted list takes no list until one is written past it',
        kind: 'check',
        document: next.document,
        documentVersion: 3,
        mark: tookPlanted,
        expected: { refused: 'unlinked' },
    },
    {
        name: 'a list taken at the limit is never dropped to take an older copy whose number puts it out of reach',
        kind: 'check',
        document: aheadOlder.document,
        documentVersion: 2,
        mark: tookAtLimit,
        expected: { refused: 'older' },
    },
    {
        name: 'nor by a mark from before the number was kept, which a manager’s device repairs past',
        kind: 'check',
        document: aheadOlder.document,
        documentVersion: 2,
        mark: unnumbered(tookAtLimit),
        expected: { refused: 'unlinked' },
    },
    {
        name: 'an older copy, under its own number, is refused and never repaired',
        kind: 'repair',
        writer: 1,
        document: v1.document,
        documentVersion: 1,
        mark: sawSecond,
        live,
        ended: [],
        expected: { refused: 'older' },
    },
    {
        name: 'a document stored that opens to nothing doesn’t check',
        kind: 'check',
        document: null,
        documentVersion: 3,
        mark: sawSecond,
        expected: { refused: 'unchecked' },
    },
    {
        name: 'no document at all after one was seen is an older copy',
        kind: 'check',
        document: null,
        documentVersion: null,
        mark: sawSecond,
        expected: { refused: 'older' },
    },
    {
        name: 'a list as far above its document’s number as the limit is taken',
        kind: 'check',
        document: atLimit.document,
        documentVersion: 3,
        mark: sawSecond,
        expected: { listVersion: 3 + LIST_VERSIONS_AHEAD, documentVersion: 3 },
    },
    {
        name: 'one further is to repair, with or without a mark',
        kind: 'check',
        document: aboveLimit.document,
        documentVersion: 3,
        mark: null,
        expected: { refused: 'unlinked' },
    },
    {
        name: 'and repaired within the limit of the document it goes in',
        kind: 'repair',
        writer: 1,
        document: aboveLimit.document,
        documentVersion: 3,
        mark: sawSecond,
        live,
        ended: [],
        expected: { entries: [kept.digest], listVersion: 4, previous: 'served' },
    },
    {
        name: 'a version of 2^52 - 1 the same way',
        kind: 'repair',
        writer: 1,
        document: planted.document,
        documentVersion: 3,
        mark: sawSecond,
        live,
        ended: [],
        expected: { entries: [kept.digest], listVersion: 4, previous: 'served' },
    },
    {
        name: 'from a mark that took the planted list, too',
        kind: 'repair',
        writer: 1,
        document: planted.document,
        documentVersion: 3,
        mark: tookPlanted,
        live,
        ended: [],
        expected: { entries: [kept.digest], listVersion: 4, previous: 'served' },
    },
    {
        name: 'by the records a second row holds for the very list the newest names',
        kind: 'repair',
        writer: 1,
        document: rival.document,
        documentVersion: 3,
        mark: sawTwice,
        live,
        ended: [],
        expected: {
            entries: [kept.digest, stopped.digest].sort(),
            listVersion: 4,
            previous: 'served',
        },
    },
    {
        name: 'by the newest records of that list, where an edit had kept fewer of them',
        kind: 'repair',
        writer: 1,
        document: rival.document,
        documentVersion: 3,
        mark: sawMoreSince,
        live,
        ended: [],
        expected: {
            entries: [kept.digest, stopped.digest].sort(),
            listVersion: 4,
            previous: 'served',
        },
    },
    {
        name: 'a server gone back to a backup: a list in place of one that didn’t read stays in reach',
        kind: 'replace',
        servedVersion: 5,
        mark: sawEighth,
        expected: { listVersion: 9, previous: 'newest', marked: 9 },
    },
    {
        name: 'in place of one that didn’t read, by a device that took a planted list',
        kind: 'replace',
        servedVersion: 4,
        mark: tookPlanted,
        expected: { listVersion: 5, previous: 'other', marked: 5 },
    },
    {
        name: 'and one written out of turn after it is repaired in reach',
        kind: 'repair',
        writer: 1,
        document: restoredRival.document,
        documentVersion: 7,
        mark: afterRestore,
        live,
        ended: [],
        // What the empty list in place held: nothing this device saw since stays on it.
        expected: { entries: [], listVersion: 11, previous: 'served' },
    },
];
/* Whether an end takes an entry off: of `kept`, listed at version 3 unless it says otherwise. */
const pair = { nodeId: kept.nodeId, grantee: kept.grantee };
const again = await entryOf(manager, NODE);
const newRole = await entryOf(leaver, NODE);
const ends: RepairFixtures['ends'] = (
    [
        ['one kept by an earlier release takes whatever its item and person have', {}, {}, true],
        ['nothing of another item', { nodeId: OTHER_NODE }, {}, false],
        ['nothing of another person', { grantee: member.userId }, {}, false],
        ['an entry added at the version it goes back to', { addedAt: 3 }, {}, true],
        ['an entry added before it', { addedAt: 4 }, {}, true],
        ['none added after it', { addedAt: 2 }, {}, false],
        ['none that has no version', { addedAt: 2 }, { addedAt: 0 }, false],
        ['the record it names, with no version', { digest: kept.digest }, { addedAt: 9 }, true],
        ['no other record', { digest: again.digest }, {}, false],
        ['the record it names, up to its version', { digest: kept.digest, addedAt: 3 }, {}, true],
        ['the record it names, listed again since', { digest: kept.digest, addedAt: 2 }, {}, false],
        ['never the record shared in its place', { addedAt: 3, except: kept.digest }, {}, false],
        ['what that record replaced', { addedAt: 3, except: again.digest }, {}, true],
        ['never that record, with no version either', { except: kept.digest }, {}, false],
    ] as const
).map(([name, end, entry, taken]) => ({
    name,
    end: { ...pair, ...end },
    entry: { ...kept, addedAt: 3, ...entry },
    taken,
}));

/* Whether two ends owed are the same one, by what this edit, or its repair, closed: `open` at version 4. */
const open = { ...pair, except: kept.digest };
const shut = { ...open, addedAt: 4 };
const same: RepairFixtures['same'] = (
    [
        ['an end closed on the way is the one owed before', [[open, shut]], open, shut, true],
        ['and is itself', [[open, shut]], shut, shut, true],
        [
            'one kept open still, where it could not be kept closed',
            [[open, shut]],
            open,
            open,
            true,
        ],
        ['nothing closed: open and closed are two', [], open, shut, false],
        ['one closed at another version', [[open, shut]], open, { ...open, addedAt: 3 }, false],
        ['one given an exception since', [[pair, { ...pair, addedAt: 4 }]], pair, open, false],
        ['one that names a record', [[open, shut]], { ...open, digest: again.digest }, shut, false],
        ['another person’s', [[open, shut]], { ...open, grantee: member.userId }, shut, false],
        [
            'of two closed, each its own',
            [
                [pair, { ...pair, addedAt: 4 }],
                [open, shut],
            ],
            open,
            { ...pair, addedAt: 4 },
            false,
        ],
    ] as [string, [FamilyEnd, FamilyEnd][], FamilyEnd, FamilyEnd, boolean][]
).map(([name, closed, a, b, one]) => ({
    name,
    closed: closed.map(([was, end]) => ({ open: was, end })),
    a,
    b,
    same: one,
}));

/* Each step as [who, what comes off, what goes on, the entries after it with the version each was added at]. */
type Step = [string, FamilyEnd[], FamilyListEntry | null, [FamilyListEntry, number][]];
const lists: [string, Step[]][] = [
    [
        'ended on the web and shared again on a phone before the web’s removal is written: it stays',
        [
            ['phone', [], kept, [[kept, 1]]],
            ['phone', [{ ...pair, addedAt: 1, except: kept.digest }], kept, [[kept, 2]]],
            // Ended on the web at version 1, its write refused then and tried again now.
            ['web', [{ ...pair, addedAt: 1 }], null, [[kept, 2]]],
        ],
    ],
    [
        'the same record shared again on two devices at once leaves one entry',
        [
            ['web', [], kept, [[kept, 1]]],
            ['phone', [{ ...pair, addedAt: 1, except: kept.digest }], kept, [[kept, 2]]],
            ['web', [{ ...pair, addedAt: 1, except: kept.digest }], kept, [[kept, 3]]],
        ],
    ],
    [
        'a new role takes the old one off, and nothing listed since or of another item',
        [
            ['web', [], stopped, [[stopped, 1]]],
            [
                'web',
                [],
                kept,
                [
                    [stopped, 1],
                    [kept, 2],
                ],
            ],
            [
                'phone',
                [],
                again,
                [
                    [stopped, 1],
                    [kept, 2],
                    [again, 3],
                ],
            ],
            [
                'web',
                [{ ...pair, addedAt: 2, except: newRole.digest }],
                newRole,
                [
                    [stopped, 1],
                    [again, 3],
                    [newRole, 4],
                ],
            ],
        ],
    ],
    [
        'an end that names a record takes it off as it was read, and not once it is listed again',
        [
            ['phone', [], kept, [[kept, 1]]],
            ['phone', [{ ...pair, addedAt: 1, except: kept.digest }], kept, [[kept, 2]]],
            ['web', [{ ...pair, digest: kept.digest, addedAt: 1 }], null, [[kept, 2]]],
            ['web', [{ ...pair, digest: kept.digest, addedAt: 2 }], null, []],
        ],
    ],
];

// Every case as declared, before anything is written.
const chain = {
    groupId: h.groupId,
    firstKeys: h.keys[0]!.publicKey,
    rosters: h.rosters.map(wire),
    successions: h.successions.map(wire),
    mlDsaKeys: mlDsaKeysOf(...people),
};
const out: RepairFixtures = { area: AREA, chain, head: 3, cases, ends, same, sequences: [] };
for (const each of cases) await judgeCase(out, each);
for (const { name, end, entry, taken } of ends)
    if (endsFamilyEntry(end, entry) !== taken) throw new Error(`${name}: not as declared`);
for (const each of same)
    if (sameFamilyEnd(each.a, each.b, each.closed) !== each.same)
        throw new Error(`${each.name}: not as declared`);
for (const [name, declared] of lists) {
    const steps = declared.map(([by, off, add]) => ({ by, ends: off, add }));
    const after = await listAfter(out, steps);
    for (const [at, [, , , listed]] of declared.entries()) {
        const want = listed
            .map(([entry, version]) => [entry.digest, version] as const)
            .sort(([a], [b]) => (a < b ? -1 : 1));
        if (JSON.stringify(after[at]!.entries) !== JSON.stringify(want))
            throw new Error(`${name}: step ${at + 1} is not as declared`);
    }
    out.sequences.push({
        name,
        steps: steps.map((step, at) => ({ ...step, expected: after[at]! })),
    });
}
await writeFile(
    new URL('../../../crates/hushos-core/fixtures/family-share-repair.json', import.meta.url),
    `${JSON.stringify(out, null, 4)}\n`,
);
console.log(
    `family-share-repair.json: ${cases.length} cases, ${ends.length} ends, ${same.length} same, ${lists.length} sequences`,
);
