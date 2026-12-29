import { beforeAll, describe, expect, test } from 'vitest';
import {
    createIdentity,
    openIdentityMlDsaKey,
    openIdentitySigningKey,
    publicIdentity,
    type IdentityEnvelopeV2,
} from '../account/identity';
import {
    createIdentityV3,
    publicIdentityV3,
    replaceIdentityV3,
    upgradeToV3,
    type MemberLink,
} from '../account/identity-v3';
import { encode } from '../primitives/keys';
import { mlDsa87Keypair } from '../primitives/pq-v3';
import { signUpgrade, upgradeStatement } from '../primitives/signatures-v3';
import { pinKeysOfServed } from './pins';
import { onlyVersion2, pairsOf, writerOf, type SignerPin } from './writer-keys';

/*
 * Maya as another person's device knows her. She began on version 2, upgraded (`second`), and replaced her keys
 * twice since. Oskar began on version 3 and replaced his keys once.
 */
const MAYA = 'a1a1a1a1-0000-4000-8000-000000000001';
const OSKAR = 'b2b2b2b2-0000-4000-8000-000000000002';

type Keys = Parameters<typeof pinKeysOfServed>[0];
let [first, second, third, fourth, oskar, oskarNow]: Keys[] = [];
let [upgrade, replaced, replacedAgain, oskars]: MemberLink[] = [];
let stranger: { keys: Keys; upgrade: MemberLink };
/* Her first keys' word for other larger keys than the ones they became. */
let another: MemberLink;

const pairOf = ({ keyVersion, signingPublicKey, mlDsaPublicKey }: Keys) => ({
    keyVersion,
    signingPublicKey,
    mlDsaPublicKey,
});
/* A pin of `keys`, which followed on from `earlier`. */
async function pinOf(keys: Keys, ...earlier: Keys[]): Promise<SignerPin> {
    const noted = await Promise.all(earlier.map((one) => pinKeysOfServed(one, 'seen')));
    return {
        ...(await pinKeysOfServed(keys, 'verified')),
        replacedKeys: noted.map(({ keyVersion, signingPublicKey, mlDsaPublicKeyHash }) => ({
            keyVersion,
            signingPublicKey,
            mlDsaPublicKeyHash,
        })),
    };
}
const served = (keys: Keys, ...links: MemberLink[]) => ({
    id: MAYA,
    mlDsaPublicKey: keys.mlDsaPublicKey,
    links,
});

beforeAll(async () => {
    const root = crypto.getRandomValues(new Uint8Array(32));
    const upgraded = async (userId: string) => {
        const old = (await createIdentity(root, userId)) as IdentityEnvelopeV2;
        const { identity, link } = await upgradeToV3(root, userId, old);
        return { old, identity, link: { kind: 'upgrade' as const, ...link } };
    };
    const maya = await upgraded(MAYA);
    const next = await replaceIdentityV3(root, MAYA, maya.identity);
    const last = await replaceIdentityV3(root, MAYA, next.identity);
    first = publicIdentity(maya.old) as Keys;
    second = publicIdentityV3(maya.identity);
    third = publicIdentityV3(next.identity);
    fourth = publicIdentityV3(last.identity);
    upgrade = maya.link;
    replaced = { kind: 'replacement', ...next.link };
    replacedAgain = { kind: 'replacement', ...last.link };
    const his = await createIdentityV3(root, OSKAR);
    const hisNext = await replaceIdentityV3(root, OSKAR, his);
    oskar = publicIdentityV3(his);
    oskarNow = publicIdentityV3(hisNext.identity);
    oskars = { kind: 'replacement', ...hisNext.link };
    const lattice = mlDsa87Keypair(crypto.getRandomValues(new Uint8Array(32)));
    const other87 = { ...maya.link, newMlDsaPublicKey: encode(lattice.publicKey) };
    another = {
        ...other87,
        signature: encode(
            await signUpgrade(await upgradeStatement({ ...other87, userId: MAYA }), {
                signingKey: await openIdentitySigningKey(root, MAYA, maya.old),
                oldMlDsaSecretKey: (await openIdentityMlDsaKey(root, MAYA, maya.old))!.secretKey,
                newMlDsaSecretKey: lattice.secretKey,
            }),
        ),
    };
    // Somebody else's own upgrade, which the server hands out as Maya's.
    const other = await upgraded(MAYA);
    stranger = { keys: publicIdentityV3(other.identity), upgrade: other.link };
});

describe('the pairs a contact signs with', () => {
    test('are the pin’s own, each under the version the pin has it by', async () => {
        const pin = await pinOf(third!, second!, first!);
        expect(await pairsOf(MAYA, pin, served(third!, upgrade!, replaced!))).toEqual({
            current: pairOf(third!),
            // The first signed version 1 alone: it has no pair.
            retired: [pairOf(second!)],
        });
    });

    test('never hold an ML-DSA key whose digest isn’t the pin’s', async () => {
        const pin = await pinOf(second!);
        expect(await pairsOf(MAYA, pin, served(stranger.keys))).toEqual({
            current: null,
            retired: [],
        });
        // Nor one of a smaller identity, which signs no version 2.
        expect(await pairsOf(MAYA, await pinOf(first!), served(first!))).toEqual({
            current: null,
            retired: [],
        });
    });

    test('are the upgraded ones before the pin has followed, under the version the link signs', async () => {
        const pin = await pinOf(first!);
        const { current } = await pairsOf(MAYA, pin, served(second!, upgrade!));
        expect(current).toEqual(pairOf(second!));
        // Without the link, or with one that says another version, nobody knows whose they are.
        for (const links of [[], [{ ...upgrade!, newKeyVersion: 9 }], [stranger.upgrade]])
            expect((await pairsOf(MAYA, pin, served(second!, ...links))).current).toBeNull();
        // An upgrade makes the same keys on every device, so two of them say nothing of which are hers.
        const forked = await pairsOf(MAYA, pin, served(second!, another));
        expect(forked.current?.mlDsaPublicKey).toBe(another.newMlDsaPublicKey);
        expect((await pairsOf(MAYA, pin, served(second!, upgrade!, another))).current).toBeNull();
        expect((await pairsOf(MAYA, pin, served(second!, upgrade!, upgrade!))).current).toEqual(
            pairOf(second!),
        );
        // Another account's link proves nothing here.
        expect((await pairsOf(OSKAR, pin, served(second!, upgrade!))).current).toBeNull();
    });

    test('are the earlier ones too, which the pin never knew, along links that end in it', async () => {
        const links = [upgrade!, replaced!, replacedAgain!];
        const pin = await pinOf(fourth!);
        expect((await pairsOf(MAYA, pin, served(fourth!, ...links))).retired).toEqual([
            pairOf(third!),
            pairOf(second!),
        ]);
        // A link nobody signed, or a gap before it, leads nowhere.
        const forged = { ...replacedAgain!, signature: replaced!.signature };
        for (const broken of [[replaced!, forged], [replaced!]])
            expect((await pairsOf(MAYA, pin, served(fourth!, ...broken))).retired).toEqual([]);
    });

    test('stay the pin’s where the links lead past it: reading never moves a pin, up or down', async () => {
        const links = [upgrade!, replaced!, replacedAgain!];
        const pin = await pinOf(third!, second!);
        expect(await pairsOf(MAYA, pin, served(fourth!, ...links))).toEqual({
            current: pairOf(third!),
            retired: [pairOf(second!)],
        });
        // The server serves the keys from before: the pin's own are still the present ones.
        const { current } = await pairsOf(MAYA, pin, served(second!, upgrade!, replaced!));
        expect(current).toEqual(pairOf(third!));
    });

    test('are left out where the server doesn’t bring the key of a version the pin knows', async () => {
        const pin = await pinOf(third!, second!);
        expect(await pairsOf(MAYA, pin, served(third!))).toEqual({
            current: pairOf(third!),
            retired: [],
        });
    });

    test('are the pin’s under a version it has, whatever a link says was there', async () => {
        const noted = { ...(await pinOf(third!, second!)) };
        noted.replacedKeys = [
            { ...noted.replacedKeys![0]!, signingPublicKey: oskar!.signingPublicKey },
        ];
        const { retired } = await pairsOf(MAYA, noted, served(third!, upgrade!, replaced!));
        expect(retired.map((pair) => pair.signingPublicKey)).toEqual([oskar!.signingPublicKey]);
    });

    test('come from no link where one of them can’t be read', async () => {
        const pin = await pinOf(first!);
        const odd = { kind: 'later' } as unknown as MemberLink;
        expect((await pairsOf(MAYA, pin, served(second!, upgrade!, odd))).current).toBeNull();
    });
});

describe('keys that never signed version 1', () => {
    test('are those made for a version 3 identity, first ones and replacements alike', async () => {
        const his = await pairsOf(OSKAR, await pinOf(oskarNow!), served(oskarNow!, oskars!));
        expect(onlyVersion2(his).sort()).toEqual(
            [oskar!.signingPublicKey, oskarNow!.signingPublicKey].sort(),
        );
        const hers = await pairsOf(MAYA, await pinOf(third!), served(third!, upgrade!, replaced!));
        expect(onlyVersion2(hers)).toEqual([third!.signingPublicKey]);
    });

    test('are never the one an upgrade kept, nor any where the keys before aren’t known', async () => {
        for (const [pin, links] of [
            [await pinOf(second!), [upgrade!]],
            [await pinOf(second!), []],
            [await pinOf(third!), []],
        ] as const) {
            const keys = pin.keyVersion === 2 ? second! : third!;
            const pairs = await pairsOf(MAYA, pin, served(keys, ...links));
            expect(pairs.current).toEqual(pairOf(keys));
            expect(onlyVersion2(pairs)).toEqual([]);
        }
    });
});

test('a first-seen contact’s pairs say so, and without a present pair there are none', async () => {
    const pairs = await pairsOf(MAYA, await pinOf(second!), served(second!));
    expect(writerOf(MAYA, pairs, true)).toMatchObject({
        current: { writer: { kind: 'account', userId: MAYA, keyVersion: 2 } },
        seen: true,
    });
    expect(writerOf(MAYA, pairs)).not.toHaveProperty('seen');
    expect(writerOf(MAYA, { current: null, retired: [pairOf(second!)] })).toBeNull();
});
