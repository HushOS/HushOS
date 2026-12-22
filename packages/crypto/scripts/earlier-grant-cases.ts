import { writeFile } from 'node:fs/promises';
import type { AcceptedRosters } from '../src/groups/group-trust';
import {
    AREA,
    AREA_SEED,
    GROUP,
    OTHER_GROUP,
    SECOND_AREA,
    acceptedOf,
    areaKeyAt,
    history,
    keyRowAt,
    mlDsaKeysOf,
    pattern,
    person,
    succeed,
    tombstoneAt,
    type History,
    type Person,
} from '../src/groups/group-testkit';
import {
    areaGrantContext,
    areaGrantStatement,
    type AreaGrantContext,
    type RosterArea,
} from '../src/groups/groups';
import { decode, encode } from '../src/primitives/keys';
import { sealHybrid } from '../src/primitives/sealing';

/*
 * What a device makes of its own grants of a family folder's earlier keys (openEarlierAreaGrant and
 * its twin area_grant_open_earlier). Every expected answer, the words of a refusal included, is stated
 * here by hand and never taken from the code under test. Seals and signatures use fresh randomness, so
 * a run changes the whole file. `bun run --cwd packages/crypto fixtures:earlier-grants` writes it.
 */

const LISTED = 'This area key is not the one the group’s member list names.';
const NOT_LISTED = 'This area key version is not on the group’s member list.';
const PRESENT = 'This is the area’s present key, not an earlier one.';
const READER = 'This grant is not for this account’s keys.';
const CHAIN = 'This was sealed on a member list this device does not have.';
const FOREIGN = 'This area does not belong to the group.';
const DELETED = 'This family folder was deleted: it cannot be used again.';

const [owner, giver, reader, child] = (await Promise.all([1, 2, 3, 4].map((n) => person(n)))) as [
    Person,
    Person,
    Person,
    Person,
];
const OWNER = owner.entry(['billing', 'guardian', 'members']);
const everyone = [OWNER, giver.entry(['members']), reader.entry(['members']), child.entry([])];
const keyRow = async (version: number, workspaceId = AREA): Promise<RosterArea> => {
    const { rootCommitment: _, ...row } = await keyRowAt(workspaceId, version);
    return row;
};

/* The member lists the cases are read on, each once, by name. */
const chains: Record<string, { rosters: object[]; mlDsaKeys: Record<string, string> }> = {};
async function chainOf(name: string, h: History, people: Person[]): Promise<AcceptedRosters> {
    chains[name] = {
        rosters: h.rosters.map((roster) => ({
            statement: encode(roster.statement),
            signature: {
                ed25519: encode(roster.signature.ed25519),
                mlDsa: encode(roster.signature.mlDsa),
            },
            signerSignature: encode(roster.signerSignature),
        })),
        mlDsaKeys: mlDsaKeysOf(...people),
    };
    return acceptedOf(h, people);
}

/* The folder's key at one version, granted to a person by another who was on the list `at`. */
const contextOf = (
    version: number,
    to: Person,
    by: Person,
    at: AcceptedRosters,
    over: Partial<AreaGrantContext> = {},
): AreaGrantContext => ({
    groupId: GROUP,
    workspaceId: AREA,
    workspaceKeyVersion: version,
    granteeUserId: to.userId,
    granteeKeyVersion: to.keyVersion,
    granterUserId: by.userId,
    rosterVersion: at.roster.rosterVersion,
    rosterDigest: at.rosterDigest,
    ...over,
});
/* Sealed as a grant is, with nothing checked: a refusal has to be the opener's. */
const sealed = (key: Uint8Array, ctx: AreaGrantContext, to: Person, by: Person) =>
    sealHybrid(
        key,
        {
            encryptionPublicKey: decode(to.served.encryptionPublicKey),
            kemPublicKey: to.kemPublicKey,
        },
        by.signer,
        {
            info: 'hushos/group/area-grant/v1',
            associatedData: areaGrantContext(ctx),
            statement: (bytes) => areaGrantStatement(ctx, bytes),
            noun: 'grant',
            invalid: 'x',
            unsigned: 'x',
        },
    );

type Case = {
    name: string;
    chain: string;
    ctx: AreaGrantContext;
    envelope: Uint8Array;
    areaIdSeed?: string;
    /* Whose keys open it, and what the device says it is. */
    reader?: { n: number; keyVersion: number };
    claim?: { userId: string; keyVersion: number };
    /* `unopened`: it doesn't decrypt, which each twin says in words of its own. */
    expected: { key: Uint8Array } | { refused: string } | 'unopened';
};
const cases: object[] = [];
function add({ envelope, expected, ...rest }: Case) {
    const who = rest.reader ?? { n: reader.n, keyVersion: 1 };
    cases.push({
        areaIdSeed: AREA_SEED,
        ...rest,
        reader: who,
        claim: rest.claim ?? { userId: reader.userId, keyVersion: who.keyVersion },
        envelope: encode(envelope),
        expected:
            typeof expected === 'object' && 'key' in expected
                ? { key: encode(expected.key) }
                : expected,
    });
}

const FIRST = areaKeyAt(AREA, 1);
const SECOND = areaKeyAt(AREA, 2);

// The giver granted the first key, and leaves: the folder's key is replaced.
const left = await history();
await left.roster(owner, everyone);
const one = await acceptedOf(left, [owner]);
const ctx = contextOf(1, reader, giver, one);
const grant = await sealed(FIRST, ctx, reader, giver);
await chainOf('first list', left, [owner, giver, reader, child]);
await left.roster(owner, [
    OWNER,
    giver.entry(['members'], 2, 'left'),
    reader.entry(['members']),
    child.entry([]),
]);
const gone = await chainOf('giver left', left, [owner, giver, reader, child]);
const base = { chain: 'giver left', ctx, envelope: grant };
const changed = (at: number) => {
    const bytes = grant.slice();
    bytes[at]! ^= 1;
    return bytes;
};
/* Where the parts of a grant are: the one-time key, the KEM's part, the nonce, the sealed key, the signature. */
const SIGNATURE = grant.length - 3373;
const BODY = SIGNATURE - 48;

add({ ...base, name: 'whoever gave it has left', expected: { key: FIRST } });

// Nobody left: the key was replaced by itself.
const stayed = await history();
await stayed.roster(owner, everyone);
const before = await acceptedOf(stayed, [owner]);
await stayed.roster(owner, everyone, 1, [await keyRow(2)]);
await chainOf('giver stayed', stayed, [owner, giver, reader, child]);
const stayedCtx = contextOf(1, reader, giver, before);
add({
    name: 'whoever gave it is still there',
    chain: 'giver stayed',
    ctx: stayedCtx,
    envelope: await sealed(FIRST, stayedCtx, reader, giver),
    expected: { key: FIRST },
});

// The giver's keys were replaced since, and nobody serves the old ones.
const { next: giver2 } = await succeed(giver);
const renewed = await history();
await renewed.roster(owner, everyone);
const earlier = await acceptedOf(renewed, [owner]);
await renewed.roster(
    owner,
    [OWNER, giver2.entry(['members']), reader.entry(['members']), child.entry([])],
    1,
    [await keyRow(2)],
);
await chainOf('giver has new keys', renewed, [owner, giver, giver2, reader, child]);
const renewedCtx = contextOf(1, reader, giver, earlier);
add({
    name: 'whoever gave it has other keys now',
    chain: 'giver has new keys',
    ctx: renewedCtx,
    envelope: await sealed(FIRST, renewedCtx, reader, giver),
    expected: { key: FIRST },
});

// The reader's own keys were replaced since: the grant is to the earlier ones, which they still have.
const { next: reader2 } = await succeed(reader);
const own = await history();
await own.roster(owner, everyone);
const ownBefore = await acceptedOf(own, [owner]);
await own.roster(
    owner,
    [OWNER, giver.entry(['members']), reader2.entry(['members']), child.entry([])],
    1,
    [await keyRow(2)],
);
await chainOf('reader has new keys', own, [owner, giver, reader, reader2, child]);
const ownCtx = contextOf(1, reader, giver, ownBefore);
const toEarlier = {
    chain: 'reader has new keys',
    ctx: ownCtx,
    envelope: await sealed(FIRST, ownCtx, reader, giver),
};
add({ ...toEarlier, name: 'given to the reader’s earlier keys', expected: { key: FIRST } });
add({
    ...toEarlier,
    name: 'given to the reader’s earlier keys, read as their present ones',
    reader: { n: reader.n, keyVersion: 2 },
    expected: { refused: READER },
});

// Two changes on: each earlier key by its own grant, and the present one by neither.
const twice = await history();
await twice.roster(owner, everyone);
await twice.roster(owner, everyone, 1, [await keyRow(2)]);
const middle = await acceptedOf(twice, [owner]);
await twice.roster(owner, everyone, 1, [await keyRow(3), await keyRow(1, SECOND_AREA)]);
const third = await chainOf('two changes on', twice, [owner, giver, reader, child]);
for (const [name, version, key, expected] of [
    ['the key between', 2, SECOND, { key: SECOND }],
    ['another key of the folder than the one named', 1, SECOND, { refused: LISTED }],
    ['a key nobody listed', 2, pattern(32, 90), { refused: LISTED }],
    ['a key of another folder', 2, areaKeyAt(SECOND_AREA, 1), { refused: LISTED }],
    ['the present key', 3, areaKeyAt(AREA, 3), { refused: PRESENT }],
    ['a version nobody listed', 4, SECOND, { refused: NOT_LISTED }],
] as const) {
    // By somebody on the list, with a signature that holds: only the member list refuses it.
    const at = contextOf(version, reader, giver, version === 2 ? middle : third);
    add({
        name,
        chain: 'two changes on',
        ctx: at,
        envelope: await sealed(key, at, reader, giver),
        expected,
    });
}
add({
    ...base,
    name: 'the first key while it is the present one',
    chain: 'first list',
    expected: { refused: PRESENT },
});

// The signature says nothing here: broken in either half, and by somebody who was never a member.
add({
    ...base,
    name: 'a signature that doesn’t hold',
    envelope: changed(SIGNATURE + 7),
    expected: { key: FIRST },
});
add({
    ...base,
    name: 'signed by a stranger, with the right key',
    envelope: await sealed(FIRST, ctx, reader, await person(9)),
    expected: { key: FIRST },
});
add({
    ...base,
    name: 'signed by a stranger, with a key of their own',
    envelope: await sealed(pattern(32, 90), ctx, reader, await person(9)),
    expected: { refused: LISTED },
});

// Changed anywhere before the signature, it opens nothing.
for (const [name, at] of [
    ['its one-time key changed', 3],
    ['its post-quantum part changed', 40],
    ['its nonce changed', BODY - 5],
    ['its sealed key changed', BODY + 5],
    ['its tag changed', SIGNATURE - 1],
] as const)
    add({ ...base, name, envelope: changed(at), expected: 'unopened' });
add({
    ...base,
    name: 'a one-time key of all zeros',
    envelope: grant.slice().fill(0, 0, 32),
    expected: { refused: 'Invalid identity key.' },
});
add({
    ...base,
    name: 'a byte short',
    envelope: grant.slice(0, -1),
    expected: { refused: 'Invalid area grant.' },
});

// It opens as what it was sealed for and as nothing else.
add({
    ...base,
    name: 'named as given by somebody else',
    ctx: { ...ctx, granterUserId: owner.userId },
    expected: 'unopened',
});
add({
    ...base,
    name: 'named as given on a later list',
    ctx: contextOf(1, reader, giver, gone),
    expected: 'unopened',
});
add({
    ...base,
    name: 'somebody else’s, read with their name',
    ctx: { ...ctx, granteeUserId: child.userId },
    claim: { userId: child.userId, keyVersion: 1 },
    expected: 'unopened',
});
add({
    ...base,
    name: 'somebody else’s, read as the reader',
    ctx: { ...ctx, granteeUserId: child.userId },
    expected: { refused: READER },
});
add({
    ...base,
    name: 'opened with somebody else’s keys',
    reader: { n: child.n, keyVersion: 1 },
    expected: 'unopened',
});

// Another family, a folder that isn't this one's, a list this device never accepted, a deleted folder.
add({
    ...base,
    name: 'of another family',
    ctx: { ...ctx, groupId: OTHER_GROUP },
    expected: { refused: 'This is for another group.' },
});
add({
    ...base,
    name: 'of a folder that isn’t the family’s',
    ctx: { ...ctx, workspaceId: SECOND_AREA },
    expected: { refused: FOREIGN },
});
add({
    ...base,
    name: 'under another folder’s seed',
    areaIdSeed: encode(pattern(16, 3)),
    expected: { refused: FOREIGN },
});
const branch = await history();
await branch.roster(owner, everyone);
await branch.roster(giver, [...everyone.slice(0, 3), child.entry(['guardian'])]);
const onBranch = contextOf(1, reader, giver, await acceptedOf(branch, [owner, giver]));
add({
    ...base,
    name: 'given on a list that isn’t this device’s',
    ctx: onBranch,
    envelope: await sealed(FIRST, onBranch, reader, giver),
    expected: { refused: CHAIN },
});
const later = contextOf(1, reader, giver, gone, { rosterVersion: 3 });
add({
    ...base,
    name: 'given on a list this device hasn’t reached',
    ctx: later,
    envelope: await sealed(FIRST, later, reader, giver),
    expected: { refused: CHAIN },
});
// Only the second format of the list says that a folder was deleted.
const deleted = await history('family', { format: 2 });
await deleted.roster(owner, everyone);
const live = await acceptedOf(deleted, [owner]);
await deleted.roster(owner, everyone, 1, [tombstoneAt(AREA, 2)]);
await chainOf('folder deleted', deleted, [owner, giver, reader, child]);
const deletedCtx = contextOf(1, reader, giver, live);
add({
    name: 'of a folder deleted since',
    chain: 'folder deleted',
    ctx: deletedCtx,
    envelope: await sealed(FIRST, deletedCtx, reader, giver),
    expected: { refused: DELETED },
});

await writeFile(
    new URL('../../../crates/hushos-core/fixtures/earlier-grant-cases.json', import.meta.url),
    `${JSON.stringify(
        {
            about: 'A person’s own grants of a family folder’s earlier keys, opened without asking who gave them (openEarlierAreaGrant in packages/crypto/src/groups/groups.ts and area_grant_open_earlier in this crate). Written by packages/crypto/scripts/earlier-grant-cases.ts; every expected answer is stated there by hand.',
            chains,
            cases,
        },
        null,
        4,
    )}\n`,
);
