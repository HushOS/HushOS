import { decode, encode } from '../primitives/keys';
import {
    AREA,
    AREA_SEED,
    GROUP,
    acceptedTo,
    areaKeyAt,
    atRoster,
    groupKeyAt,
    history,
    pattern,
    person,
    type History,
    type Person,
} from './group-testkit';
import { upgrade } from './family-v3-testkit';
import {
    groupKeyPair,
    openAreaGrant,
    openGroupKey,
    rosterDigest,
    signGroupSuccession,
    type AreaGrantContext,
    type GroupKeySealContext,
    type SignedGroupStatement,
} from './groups';
import type { AcceptedRosters } from './group-trust';

/*
 * One family half on identity version 3, as each language signs and seals it
 * for the other (crates/hushos-core/fixtures/web-family-v3.json and
 * src/__fixtures__/core-family-v3.json, docs/identity-v3-design.md 3): the
 * rosters around Maya's upgrade, the family key's step to ML-DSA-87, and every
 * pair of seals that isn't between two people on version 2. The people are
 * group-testkit.ts's, so both sign the very same lists.
 */

type Name = 'maya' | 'sam' | 'maya3' | 'sam3';
export type SignedJson = {
    statement: string;
    signature: { ed25519: string; mlDsa: string };
    signerSignature: string;
};
export type FamilyV3Fixture = {
    rosters: SignedJson[];
    successions: SignedJson[];
    /* `list`: how many of the rosters there were when it was sealed. */
    seals: { kind: 'key' | 'grant'; list: number; from: Name; to: Name; envelope: string }[];
};

/* The seals both make: the kinds, the list and the two people. */
export const SEALS = (['key', 'grant'] as const).flatMap((kind) =>
    (
        [
            [3, 'maya3', 'sam'],
            [3, 'sam', 'maya3'],
            [4, 'maya3', 'sam3'],
        ] as const
    ).map(([list, from, to]) => ({ kind, list, from, to })),
);

export async function fixturePeople() {
    const [maya, sam] = [await person(1), await person(2)];
    const [{ next: maya3 }, { next: sam3 }] = [await upgrade(maya), await upgrade(sam)];
    return { maya, sam, maya3, sam3 };
}

/* The family's four lists, its key replaced by a larger one after the third. */
export async function fixtureHistory(people: Record<Name, Person>) {
    const { maya, sam, maya3, sam3 } = people;
    const h = await history();
    const at = (m: Person, s: Person) => [m.entry(['billing', 'members']), s.entry(['members'])];
    await h.roster(maya, at(maya, sam));
    await h.roster(maya, at(maya3, sam));
    await h.roster(maya3, at(maya3, sam));
    const [old, next] = [h.keys[0]!, await groupKeyPair(pattern(64, 92), 'ml-dsa-87')];
    const succession = {
        groupId: GROUP,
        oldVersion: 1,
        newVersion: 2,
        oldEd25519PublicKey: old.publicKey.ed25519PublicKey,
        oldMlDsaPublicKey: old.publicKey.mlDsaPublicKey,
        newEd25519PublicKey: next.publicKey.ed25519PublicKey,
        newMlDsaPublicKey: next.publicKey.mlDsaPublicKey,
        lastRosterVersion: 3,
        lastRosterDigest: await rosterDigest(h.rosters[2]!.statement),
        signerUserId: maya.userId,
    };
    h.successions.push(await signGroupSuccession(succession, old, maya3.signer));
    h.keys.push(next);
    await h.roster(sam, at(maya3, sam3));
    return h;
}

export const signedJson = ({ statement, signature, signerSignature }: SignedGroupStatement) => ({
    statement: encode(statement),
    signature: { ed25519: encode(signature.ed25519), mlDsa: encode(signature.mlDsa) },
    signerSignature: encode(signerSignature),
});
export const signedOf = ({
    statement,
    signature,
    signerSignature,
}: SignedJson): SignedGroupStatement => ({
    statement: decode(statement),
    signature: { ed25519: decode(signature.ed25519), mlDsa: decode(signature.mlDsa) },
    signerSignature: decode(signerSignature),
});

export const keyContext = (
    chain: AcceptedRosters,
    from: Person,
    to: Person,
): GroupKeySealContext => ({
    groupId: GROUP,
    groupKeyVersion: chain.groupKeyVersion,
    holderUserId: to.userId,
    holderKeyVersion: to.keyVersion,
    sealerUserId: from.userId,
    ...atRoster(chain),
});
export const grantContext = (
    chain: AcceptedRosters,
    from: Person,
    to: Person,
): AreaGrantContext => ({
    groupId: GROUP,
    workspaceId: AREA,
    workspaceKeyVersion: 1,
    granteeUserId: to.userId,
    granteeKeyVersion: to.keyVersion,
    granterUserId: from.userId,
    ...atRoster(chain),
});

/* What each of a fixture's seals opens to, on the lists of the same fixture. */
export async function openFixture(fixture: FamilyV3Fixture, people: Record<Name, Person>) {
    const h = {
        groupId: GROUP,
        keys: [await groupKeyAt(1)],
        rosters: fixture.rosters.map(signedOf),
        successions: fixture.successions.map(signedOf),
    } as unknown as History;
    const opened: Uint8Array[] = [];
    for (const { kind, list, from, to, envelope } of fixture.seals) {
        const chain = await acceptedTo(h, list, Object.values(people));
        const [by, reader] = [people[from], people[to]];
        opened.push(
            kind === 'key'
                ? await openGroupKey(decode(envelope), keyContext(chain, by, reader), {
                      chain,
                      sealerMlDsaPublicKey: by.mlDsaPublicKey,
                      reader,
                      holder: reader.secrets,
                  })
                : await openAreaGrant(decode(envelope), grantContext(chain, by, reader), {
                      chain,
                      areaIdSeed: AREA_SEED,
                      granterMlDsaPublicKey: by.mlDsaPublicKey,
                      reader,
                      grantee: reader.secrets,
                  }),
        );
    }
    return opened;
}

/* What they should open to: the family key's seed at the list's key version, and the folder's key. */
export const EXPECTED = SEALS.map(({ kind, list }) =>
    kind === 'grant' ? areaKeyAt(AREA, 1) : pattern(64, list === 4 ? 92 : 91),
);
