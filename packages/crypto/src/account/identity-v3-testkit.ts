import type { PinnedKeys, ServedKeys } from './identity';
import type { IdentityLink } from './identity-v3';
import { decode, encode } from '../primitives/keys';
import { keyDigest } from '../primitives/fingerprint';

/*
 * What a set of links is worth, stated once for both languages
 * (crates/hushos-core/fixtures/identity-v3-follow-cases.json) and run here over
 * the identities either of them made. A case names a pin, the keys served and
 * the links, and may change them: `set` a value, `copy` one from elsewhere in
 * the fixture, or `flip` a byte of a base64url one. The Rust twin is
 * crates/hushos-core/tests/common/identity_v3.rs.
 */
export type FollowCase = {
    name: string;
    pin: string;
    served: string;
    links: string[];
    userId?: string;
    set?: [string, unknown][];
    copy?: [string, string][];
    flip?: [string, number];
    expect: 'silent' | 'replaced' | null;
};
type Public = ServedKeys & { keysSignature: string };
export type IdentityV3Fixture = {
    userId: string;
    identities: Record<string, Public>;
    links: Record<string, IdentityLink>;
};

type Tree = Record<string, unknown>;
const at = (tree: unknown, path: string) =>
    path.split('.').reduce((node, name) => (node as Tree)[name], tree);
function put(tree: Tree, path: string, value: unknown) {
    const names = path.split('.');
    const last = names.pop()!;
    const parent = (names.length ? at(tree, names.join('.')) : tree) as Tree;
    if (!(last in parent)) throw new Error(`No ${path} in this case.`);
    parent[last] = value;
}

export async function followCase(fixture: IdentityV3Fixture, one: FollowCase) {
    const pinned = fixture.identities[one.pin]!;
    const { keysSignature: _, ...served } = fixture.identities[one.served]!;
    const tree = structuredClone({
        pin: {
            keyVersion: pinned.keyVersion,
            encryptionPublicKey: pinned.encryptionPublicKey,
            signingPublicKey: pinned.signingPublicKey,
            mlDsaPublicKeyHash: await keyDigest(decode(pinned.mlDsaPublicKey)),
        } satisfies PinnedKeys,
        served,
        // Each its own copy: a case may name one link twice and change one of them.
        links: one.links.map((name) => ({ ...fixture.links[name]! })),
    });
    for (const [path, value] of one.set ?? []) put(tree, path, value);
    for (const [path, from] of one.copy ?? []) put(tree, path, at(fixture, from));
    if (one.flip) {
        const bytes = decode(at(tree, one.flip[0]) as string);
        bytes[one.flip[1]]! ^= 1;
        put(tree, one.flip[0], encode(bytes));
    }
    return { userId: one.userId ?? fixture.userId, ...tree };
}
