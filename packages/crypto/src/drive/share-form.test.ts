import { beforeAll, describe, expect, it } from 'vitest';
import {
    createIdentity,
    openIdentityEncryptionKey,
    openIdentityKemKey,
    openIdentityMlDsaKey,
    openIdentitySigningKey,
    publicIdentity,
} from '../account/identity';
import {
    openIdentityV3,
    publicIdentityV3,
    replaceIdentityV3,
    upgradeToV3,
    type UpgradeLink,
} from '../account/identity-v3';
import { decode } from '../primitives/keys';
import {
    granterKeysFor,
    openShareWithAny,
    sealShareTo,
    type ServedGranter,
    type ShareOpener,
} from './share-form';

const random = (n: number) => crypto.getRandomValues(new Uint8Array(n));
const ctx = {
    workspaceId: 'ws',
    nodeId: 'node',
    keyEpoch: 2,
    granteeUserId: 'maya',
    granterUserId: 'jamie',
};
const unsigned = 'This share is not signed by the person who shared it.';
let nodeKey: Uint8Array;
let jamie: Person;
let maya: Person;
type Person = Awaited<ReturnType<typeof person>>;

/* What sealing to an identity, signing with it, being served and opening each take. */
function sides(
    {
        keyVersion,
        ...served
    }: Omit<ServedGranter, 'upgrade'> & {
        encryptionPublicKey: string;
        kemPublicKey: string;
    },
    own: Awaited<ReturnType<typeof openIdentityV3>>,
) {
    return {
        to: {
            keyVersion,
            encryptionPublicKey: decode(served.encryptionPublicKey, 32),
            kemPublicKey: decode(served.kemPublicKey),
        },
        signer: { keyVersion, signingKey: own.signingKey, mlDsaSecretKey: own.mlDsaSecretKey },
        served: { keyVersion, ...served } as ServedGranter,
        opener: {
            keyVersion,
            privateKey: own.encryptionPrivateKey,
            kemSecretKey: own.kemSecretKey,
        } satisfies ShareOpener,
    };
}

/* An account before its upgrade, after it, and once more after replacing its keys. */
async function person(userId: string) {
    const root = random(32);
    const old = await createIdentity(root, userId);
    if (old.version !== 2) throw new Error('A version 2 identity.');
    const { identity, link } = await upgradeToV3(root, userId, old);
    const replaced = await replaceIdentityV3(root, userId, identity);
    return {
        two: sides(publicIdentity(old), {
            encryptionPrivateKey: await openIdentityEncryptionKey(root, userId, old),
            kemSecretKey: (await openIdentityKemKey(root, userId, old))!.secretKey,
            signingKey: await openIdentitySigningKey(root, userId, old),
            mlDsaSecretKey: (await openIdentityMlDsaKey(root, userId, old))!.secretKey,
        }),
        three: sides(publicIdentityV3(identity), await openIdentityV3(root, userId, identity)),
        later: sides(
            publicIdentityV3(replaced.identity),
            await openIdentityV3(root, userId, replaced.identity),
        ),
        link,
    };
}

beforeAll(async () => {
    [jamie, maya] = await Promise.all([person('jamie'), person('maya')]);
    nodeKey = random(32);
});

const open = async (envelope: Uint8Array, granter: ServedGranter, ...openers: ShareOpener[]) =>
    openShareWithAny(envelope, await granterKeysFor('jamie', granter), openers, ctx);

/* The lengths are the server's: it refuses any other between two people of these versions. */
describe.each([
    ['2 and 2', 'two', 'two', 4565],
    ['2 and 3', 'two', 'three', 5045],
    ['3 and 2', 'three', 'two', 5883],
    ['3 and 3', 'three', 'three', 6363],
] as const)('between versions %s', (_, by, to, length) => {
    it('a share has the one form the server takes, and opens', async () => {
        const envelope = await sealShareTo(nodeKey, maya[to].to, jamie[by].signer, ctx);
        expect(envelope).toHaveLength(length);
        expect(await open(envelope, jamie[by].served, maya[to].opener)).toEqual(nodeKey);
    });

    it('it still opens once either of them has upgraded', async () => {
        const envelope = await sealShareTo(nodeKey, maya[to].to, jamie[by].signer, ctx);
        // The reader's present identity first, then the one it was sealed to.
        const openers = [maya.three.opener, maya.two.opener];
        const now = { ...jamie.three.served, upgrade: jamie.link };
        expect(await open(envelope, now, ...openers)).toEqual(nodeKey);
    });

    it('it opens for nobody else, and under nobody else’s signature', async () => {
        const envelope = await sealShareTo(nodeKey, maya[to].to, jamie[by].signer, ctx);
        await expect(open(envelope, jamie[by].served, maya.later.opener)).rejects.toThrow();
        await expect(
            open(envelope, { ...maya[by].served, upgrade: maya.link }, maya[to].opener),
        ).rejects.toThrow(unsigned);
    });
});

describe('what the granter signed before their own upgrade', () => {
    let envelope: Uint8Array;
    const three = () => jamie.three.served;
    beforeAll(async () => {
        envelope = await sealShareTo(nodeKey, maya.two.to, jamie.two.signer, ctx);
    });

    it('needs the link that says so', async () => {
        await expect(open(envelope, three(), maya.two.opener)).rejects.toThrow(unsigned);
        await expect(
            open(envelope, { ...three(), upgrade: null }, maya.two.opener),
        ).rejects.toThrow(unsigned);
    });

    it('is not opened by a link that was changed, or is somebody else’s', async () => {
        const changed: [string, UpgradeLink][] = [
            ['old ML-DSA key', { ...jamie.link, oldMlDsaPublicKey: maya.link.oldMlDsaPublicKey }],
            ['old version', { ...jamie.link, oldKeyVersion: 7 }],
            ['signature', { ...jamie.link, signature: maya.link.signature }],
            ['person', maya.link],
        ];
        for (const [what, upgrade] of changed)
            await expect(
                open(envelope, { ...three(), upgrade }, maya.two.opener),
                what,
            ).rejects.toThrow(unsigned);
    });

    it('stops counting once they replaced their keys', async () => {
        await expect(
            open(envelope, { ...jamie.later.served, upgrade: jamie.link }, maya.two.opener),
        ).rejects.toThrow(unsigned);
    });

    // A link is worth nothing by itself: it has to lead to the very keys the reader's pin vouches for.
    it('is not opened by a link to other keys than the present ones', async () => {
        for (const field of ['signingPublicKey', 'mlDsaPublicKey'] as const)
            await expect(
                open(
                    envelope,
                    { ...three(), [field]: jamie.later.served[field], upgrade: jamie.link },
                    maya.two.opener,
                ),
                field,
            ).rejects.toThrow(unsigned);
    });
});

describe('opening', () => {
    it('tries every identity on suite 5, whose signature holds for one alone', async () => {
        const envelope = await sealShareTo(nodeKey, maya.two.to, jamie.three.signer, ctx);
        expect(
            await open(envelope, jamie.three.served, maya.three.opener, maya.two.opener),
        ).toEqual(nodeKey);
    });

    it('says a share nobody signed so, not that the reader lacks a key', async () => {
        for (const by of ['two', 'three'] as const) {
            const envelope = await sealShareTo(nodeKey, maya.two.to, jamie[by].signer, ctx);
            envelope[envelope.length - 1]! ^= 1;
            await expect(open(envelope, jamie[by].served, maya.two.opener)).rejects.toThrow(
                unsigned,
            );
        }
    });

    it('refuses a length no share has', async () => {
        for (const length of [0, 1256, 4564, 6364])
            await expect(
                open(new Uint8Array(length), jamie.two.served, maya.two.opener),
            ).rejects.toThrow('Invalid share envelope.');
    });
});
