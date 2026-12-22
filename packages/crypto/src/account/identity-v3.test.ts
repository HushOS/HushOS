import { readFileSync } from 'node:fs';
import sodium from 'libsodium-wrappers';
import { beforeAll, describe, expect, test } from 'vitest';
import seeds from '../../../../crates/hushos-core/fixtures/identity-v3-seeds.json';
import followCases from '../../../../crates/hushos-core/fixtures/identity-v3-follow-cases.json';
import { encryptKey } from '../primitives/aead';
import { keyDigest } from '../primitives/fingerprint';
import { decode, encode } from '../primitives/keys';
import { mlDsaKeypair, mlDsaSign } from '../primitives/pq';
import { mlDsa87Keypair, mlDsa87Sign } from '../primitives/pq-v3';
import { signHybrid, signStatement } from '../primitives/signatures';
import {
    keysStatementV3,
    replacementStatement,
    signUpgrade,
    upgradeStatement,
} from '../primitives/signatures-v3';
import {
    createIdentity,
    openIdentityMlDsaKey,
    openIdentitySigningKey,
    publicIdentity,
    rewrapIdentity,
    upgradeIdentity,
    verifyOwnIdentity,
    type IdentityEnvelope,
    type IdentityEnvelopeV1,
    type IdentityEnvelopeV2,
} from './identity';
import {
    completeIdentity,
    createIdentityV3,
    followIdentityLinks,
    missingSeeds,
    openIdentityV3,
    publicIdentityV3,
    replaceIdentityV3,
    rewrapIdentityV3,
    sameUpgrade,
    upgradeSeeds,
    upgradeToV3,
    verifyIdentityKeysV3,
    verifyReplacementLink,
    verifyUpgradeLink,
    type IdentityEnvelopeV3,
    type UpgradeLink,
} from './identity-v3';
import { openHalf } from './identity-halves';
import { identityContext, identityWrappingKey } from './identity-wrap';
import { followCase, type FollowCase, type IdentityV3Fixture } from './identity-v3-testkit';

type Fixture = IdentityV3Fixture & {
    accountKey: string;
    envelopes: {
        first: IdentityEnvelopeV2;
        second: IdentityEnvelopeV2;
        third: IdentityEnvelopeV3;
        fourth: IdentityEnvelopeV3;
    };
    versionOne: { envelope: IdentityEnvelopeV1; completed: IdentityEnvelopeV2 }[];
};
const read = (path: string): Fixture =>
    JSON.parse(readFileSync(new URL(path, import.meta.url), 'utf8'));
const FIXTURES = {
    web: '../../../../crates/hushos-core/fixtures/web-identity-v3.json',
    core: '../__fixtures__/core-identity-v3.json',
};

const USER = '7a1c3e5f-0b2d-4c6e-8f10-abcdef123456';
const random = (bytes: number) => crypto.getRandomValues(new Uint8Array(bytes));
const unhex = (text: string) => Uint8Array.from(Buffer.from(text, 'hex'));
const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString('hex');
const root = random(32);
let old: IdentityEnvelopeV2;
let made: { identity: IdentityEnvelopeV3; link: UpgradeLink };

beforeAll(async () => {
    await sodium.ready;
    old = await createIdentity(root, USER, 3);
    made = await upgradeToV3(root, USER, old);
});

describe('the seeds of an upgrade', () => {
    test.each(seeds.upgrade)('are the ones a third implementation makes, $userId', async (one) => {
        const next = await upgradeSeeds(one.userId, {
            encryption: unhex(one.x25519),
            signing: unhex(one.ed25519),
            kem: unhex(one.mlKem768),
            mlDsa: unhex(one.mlDsa65),
        });
        expect({
            x25519: hex(next.encryption),
            mlKem1024: hex(next.kem),
            mlDsa87: hex(next.mlDsa),
        }).toEqual(one.made);
        expect(hex(next.signing)).toBe(one.ed25519);
    });

    test.each(seeds.missing)('that version 1 lacks, with ML-KEM $mlKem768', async (one) => {
        const next = await missingSeeds(one.userId, {
            encryption: unhex(one.x25519),
            signing: unhex(one.ed25519),
            kem: one.mlKem768 ? unhex(one.mlKem768) : undefined,
        });
        expect(hex(next.mlDsa)).toBe(one.made.mlDsa65);
        expect(hex(next.kem)).toBe(one.mlKem768 ?? one.made.mlKem768);
    });

    test('rest on each of the four old ones', async () => {
        const four = {
            encryption: random(32),
            signing: random(32),
            kem: random(64),
            mlDsa: random(32),
        };
        const base = await upgradeSeeds(USER, four);
        for (const name of ['encryption', 'signing', 'kem', 'mlDsa'] as const) {
            const changed = four[name].slice();
            changed[changed.length - 1]! ^= 1;
            const other = await upgradeSeeds(USER, { ...four, [name]: changed });
            for (const each of ['encryption', 'kem', 'mlDsa'] as const)
                expect(hex(other[each])).not.toBe(hex(base[each]));
        }
        // Halves of another length would shift one seed into the next.
        await expect(upgradeSeeds(USER, { ...four, kem: random(63) })).rejects.toThrow('seed');
        await expect(upgradeSeeds('', four)).rejects.toThrow('user id');
    });
});

describe('a version 3 identity', () => {
    test('opens under its root alone, for its account alone', async () => {
        const keys = await openIdentityV3(root, USER, made.identity);
        expect(encode(sodium.crypto_scalarmult_base(keys.encryptionPrivateKey))).toBe(
            made.identity.encryptionPublicKey,
        );
        expect(encode(keys.signingKey.subarray(32))).toBe(old.signingPublicKey);
        await expect(openIdentityV3(random(32), USER, made.identity)).rejects.toThrow('opened');
        await expect(
            openIdentityV3(root, '00000000-0000-4000-8000-000000000001', made.identity),
        ).rejects.toThrow('do not match');
    });

    test('is no version 2 identity, and version 2 is none of version 3', async () => {
        const three = made.identity as unknown as IdentityEnvelope;
        await expect(verifyOwnIdentity(root, USER, three)).rejects.toThrow('Unsupported');
        await expect(
            verifyOwnIdentity(root, USER, { ...three, version: 2 } as IdentityEnvelope),
        ).rejects.toThrow();
        const two = old as unknown as IdentityEnvelopeV3;
        await expect(openIdentityV3(root, USER, two)).rejects.toThrow('Unsupported');
        await expect(openIdentityV3(root, USER, { ...two, version: 3 })).rejects.toThrow();
        await expect(upgradeToV3(root, USER, made.identity as never)).rejects.toThrow(
            'Unsupported',
        );
    });

    test('is refused with one half another identity’s, whoever wrapped it', async () => {
        const other = await createIdentityV3(root, USER, made.identity.keyVersion);
        for (const changed of [
            {
                encryptionPublicKey: other.encryptionPublicKey,
                encryptionPrivateKeyNonce: other.encryptionPrivateKeyNonce,
                encryptedEncryptionPrivateKey: other.encryptedEncryptionPrivateKey,
            },
            {
                signingPublicKey: other.signingPublicKey,
                signingSeedNonce: other.signingSeedNonce,
                encryptedSigningSeed: other.encryptedSigningSeed,
            },
            { kem: other.kem },
            { mlDsa: other.mlDsa },
            { keyVersion: made.identity.keyVersion + 1 },
            { keysSignature: other.keysSignature },
            { keysSignature: '' },
        ])
            await expect(
                openIdentityV3(root, USER, { ...made.identity, ...changed }),
            ).rejects.toThrow();
        // The keys are the ones signed for, but a private half is not theirs.
        await expect(
            openIdentityV3(root, USER, {
                ...made.identity,
                kem: {
                    ...made.identity.kem,
                    encryptedSeed: other.kem.encryptedSeed,
                    seedNonce: other.kem.seedNonce,
                },
            }),
        ).rejects.toThrow('opened');
    });

    test('refuses a half that makes another key than it is kept for', async () => {
        const [salt, nonce] = [random(32), random(24)];
        const purpose = 'ml-dsa-87-seed-wrap';
        const named = encode(mlDsa87Keypair(random(32)).publicKey);
        const wrapped = {
            publicKey: named,
            nonce: encode(nonce),
            encrypted: encode(
                await encryptKey(
                    random(32),
                    await identityWrappingKey(root, salt, purpose),
                    nonce,
                    identityContext(USER, 1, purpose, named),
                ),
            ),
        };
        await expect(openHalf(root, salt, USER, 1, purpose, wrapped)).rejects.toThrow(
            'do not match',
        );
    });

    test('keeps its keys, version and signature under a new root', async () => {
        const next = random(32);
        const moved = await rewrapIdentityV3(root, next, USER, made.identity);
        expect(publicIdentityV3(moved)).toEqual(publicIdentityV3(made.identity));
        expect(moved.wrappingSalt).not.toBe(made.identity.wrappingSalt);
        await openIdentityV3(next, USER, moved);
        await expect(openIdentityV3(root, USER, moved)).rejects.toThrow('opened');
    });

    test('is vouched for by both its signing keys, under version 3’s context', async () => {
        const identity = publicIdentityV3(made.identity);
        expect(await verifyIdentityKeysV3(USER.toUpperCase(), identity)).toBe(true);
        const keys = await openIdentityV3(root, USER, made.identity);
        const message = await keysStatementV3({ ...identity, userId: USER });
        const signed = async (classical: Uint8Array, lattice: Uint8Array) =>
            verifyIdentityKeysV3(USER, {
                ...identity,
                keysSignature: encode(new Uint8Array([...classical, ...lattice])),
            });
        const classical = await signStatement(message, keys.signingKey);
        const lattice = mlDsa87Sign(message, keys.mlDsaSecretKey, 'hushos/identity/v3');
        expect(await signed(classical, lattice)).toBe(true);
        expect(await signed(random(64), lattice)).toBe(false);
        expect(
            await signed(
                classical,
                mlDsa87Sign(message, mlDsa87Keypair(random(32)).secretKey, 'hushos/identity/v3'),
            ),
        ).toBe(false);
        expect(
            await signed(
                classical,
                mlDsa87Sign(message, keys.mlDsaSecretKey, 'hushos/identity/v1'),
            ),
        ).toBe(false);
        expect(await signed(classical, new Uint8Array())).toBe(false);
    });
});

describe('an upgrade', () => {
    test('makes the same keys on every device, and one link', async () => {
        const phone = await upgradeToV3(root, USER.toUpperCase(), old);
        const { keysSignature: _a, ...one } = publicIdentityV3(made.identity);
        const { keysSignature: _b, ...two } = publicIdentityV3(phone.identity);
        expect(two).toEqual(one);
        expect(sameUpgrade(phone.link, made.link)).toBe(true);
        expect(phone.link.signature).not.toBe(made.link.signature);
        for (const name of [
            'newEncryptionPublicKey',
            'newMlDsaPublicKey',
            'newKemPublicKey',
            'signingPublicKey',
            'oldMlDsaPublicKey',
            'oldEncryptionPublicKey',
        ] as const)
            expect(sameUpgrade({ ...phone.link, [name]: 'AA' }, made.link)).toBe(false);
        expect(sameUpgrade({ ...phone.link, newKeyVersion: 9 }, made.link)).toBe(false);
        expect(sameUpgrade({ ...phone.link, oldKeyVersion: 9 }, made.link)).toBe(false);
    });

    test('makes them again after a recovery wrapped the old identity under a new root', async () => {
        const next = random(32);
        const moved = (await rewrapIdentity(root, next, USER, old)) as IdentityEnvelopeV2;
        expect(sameUpgrade((await upgradeToV3(next, USER, moved)).link, made.link)).toBe(true);
    });

    test('raises the key version by one, keeps the Ed25519 key and changes the rest', () => {
        const [was, is] = [publicIdentity(old), publicIdentityV3(made.identity)];
        expect(is.keyVersion).toBe(was.keyVersion + 1);
        expect(is.signingPublicKey).toBe(was.signingPublicKey);
        expect(is.encryptionPublicKey).not.toBe(was.encryptionPublicKey);
    });

    test('is not made from an identity whose keys don’t open or aren’t signed for', async () => {
        const other = await createIdentity(root, USER, 3);
        await expect(upgradeToV3(root, USER, { ...old, kem: other.kem })).rejects.toThrow(
            'do not match',
        );
        await expect(upgradeToV3(random(32), USER, old)).rejects.toThrow('opened');
    });

    /* What each broken scheme or stolen key would buy: a link holds only with all three signatures. */
    test('needs the old Ed25519 key, the old ML-DSA key and the new one', async () => {
        const signer = publicIdentity(old);
        const mine = {
            signingKey: await openIdentitySigningKey(root, USER, old),
            before: (await openIdentityMlDsaKey(root, USER, old))!.secretKey,
        };
        const attacker = await createIdentityV3(root, USER, 4);
        const attackerKeys = await openIdentityV3(root, USER, attacker);
        // The attacker's own X25519 and lattice keys, beside the pinned Ed25519 key.
        const link = {
            ...made.link,
            newEncryptionPublicKey: attacker.encryptionPublicKey,
            newMlDsaPublicKey: attacker.mlDsa.publicKey,
            newKemPublicKey: attacker.kem.publicKey,
        };
        const message = await upgradeStatement({ ...link, userId: USER });
        const [v1, v3] = ['hushos/identity/v1', 'hushos/identity/v3'];
        const good = {
            ed: await signStatement(message, mine.signingKey),
            before: mlDsaSign(message, mine.before, v1),
            after: mlDsa87Sign(message, attackerKeys.mlDsaSecretKey, v3),
        };
        const holds = (parts: Partial<typeof good>) => {
            const all = { ...good, ...parts };
            const signature = encode(new Uint8Array([...all.ed, ...all.before, ...all.after]));
            return verifyUpgradeLink(USER, { ...link, signature }, signer);
        };
        // Only with both of the person's old secret keys: as with any key replacement today.
        expect(await holds({})).toBe(true);
        expect(await holds({ ed: await signStatement(message, attackerKeys.signingKey) })).toBe(
            false,
        );
        expect(
            await holds({ before: mlDsaSign(message, mlDsaKeypair(random(32)).secretKey, v1) }),
        ).toBe(false);
        expect(await holds({ before: mlDsaSign(message, mine.before, v3) })).toBe(false);
        expect(
            await holds({ after: mlDsa87Sign(message, mlDsa87Keypair(random(32)).secretKey, v3) }),
        ).toBe(false);
        expect(await holds({ after: mlDsa87Sign(message, attackerKeys.mlDsaSecretKey, v1) })).toBe(
            false,
        );
        expect(await holds({ after: good.after.subarray(1) })).toBe(false);
        // Never under keys only the link names.
        expect(
            await verifyUpgradeLink(USER, made.link, {
                ...signer,
                mlDsaPublicKey: publicIdentity(await createIdentity(root, USER)).mlDsaPublicKey,
            }),
        ).toBe(false);
    });

    /* Links the person's own keys sign, but which name somebody else's as the old ones. */
    test('names the keys it starts from', async () => {
        const [was, other] = [
            publicIdentity(old),
            publicIdentity(await createIdentity(root, USER, 3)),
        ];
        const keys = {
            signingKey: await openIdentitySigningKey(root, USER, old),
            oldMlDsaSecretKey: (await openIdentityMlDsaKey(root, USER, old))!.secretKey,
            newMlDsaSecretKey: (await openIdentityV3(root, USER, made.identity)).mlDsaSecretKey,
        };
        const signed = async (changed: Partial<UpgradeLink>) => {
            const link = { ...made.link, ...changed };
            const message = await upgradeStatement({ ...link, userId: USER });
            return { ...link, signature: encode(await signUpgrade(message, keys)) };
        };
        expect(await verifyUpgradeLink(USER, await signed({}), was)).toBe(true);
        for (const changed of [
            { signingPublicKey: other.signingPublicKey },
            { oldMlDsaPublicKey: other.mlDsaPublicKey },
        ])
            expect(await verifyUpgradeLink(USER, await signed(changed), was)).toBe(false);

        // The X25519 key signs nothing, so the walk itself holds a link to the one before it.
        const next = await replaceIdentityV3(root, USER, made.identity);
        const pin = {
            ...was,
            mlDsaPublicKeyHash: await keyDigest(decode(was.mlDsaPublicKey)),
        };
        const follow = (upgrade: UpgradeLink) =>
            followIdentityLinks(USER, pin, publicIdentityV3(next.identity), [
                { kind: 'upgrade', ...upgrade },
                { kind: 'replacement', ...next.link },
            ]);
        expect(await follow(made.link)).toEqual({ replaced: true });
        const elsewhere = await signed({ newEncryptionPublicKey: other.encryptionPublicKey });
        expect(await follow(elsewhere)).toBeNull();
    });

    test('is refused a key version that isn’t the next one', async () => {
        for (const versions of [
            { newKeyVersion: 3 },
            { newKeyVersion: 5 },
            { oldKeyVersion: 0, newKeyVersion: 1 },
        ])
            await expect(
                upgradeStatement({ ...made.link, ...versions, userId: USER }),
            ).rejects.toThrow('version');
    });
});

describe('replacing a version 3 identity', () => {
    test('makes new keys that both identities sign for', async () => {
        const next = await replaceIdentityV3(root, USER, made.identity);
        const signer = publicIdentityV3(made.identity);
        expect(next.identity.keyVersion).toBe(made.identity.keyVersion + 1);
        expect(next.identity.signingPublicKey).not.toBe(made.identity.signingPublicKey);
        await openIdentityV3(root, USER, next.identity);
        expect(await verifyReplacementLink(USER, next.link, signer)).toBe(true);
        expect(await verifyReplacementLink('someone-else', next.link, signer)).toBe(false);
        // Fresh every time: whoever holds the old seeds can't make them.
        const again = await replaceIdentityV3(root, USER, made.identity);
        expect(again.identity.encryptionPublicKey).not.toBe(next.identity.encryptionPublicKey);

        // The old identity's signature twice is no consent of the new one, nor the new one's the old one's.
        const bytes = decode(next.link.signature);
        const [first, second] = [bytes.subarray(0, 4691), bytes.subarray(4691)];
        for (const parts of [[first, first], [second, second], [second, first], [first]])
            expect(
                await verifyReplacementLink(
                    USER,
                    {
                        ...next.link,
                        signature: encode(new Uint8Array(parts.flatMap((part) => [...part]))),
                    },
                    signer,
                ),
            ).toBe(false);
        // Nor does version 2's hybrid signature, over this very statement, stand for it.
        const keys = await openIdentityV3(root, USER, made.identity);
        const message = await replacementStatement({ ...next.link, userId: USER });
        const oldMlDsa = (await openIdentityMlDsaKey(root, USER, old))!.secretKey;
        const versionTwo = await signHybrid(message, {
            signingKey: keys.signingKey,
            mlDsaSecretKey: oldMlDsa,
        });
        expect(
            await verifyReplacementLink(
                USER,
                { ...next.link, signature: encode(new Uint8Array([...versionTwo, ...second])) },
                signer,
            ),
        ).toBe(false);
    });
});

describe('a version 1 identity', () => {
    const before = (
        { mlDsa: _m, keysSignature: _k, ...rest }: IdentityEnvelopeV2,
        kem: boolean,
    ): IdentityEnvelopeV1 => ({
        ...rest,
        version: 1,
        kem: kem ? rest.kem : null,
    });

    test.each([true, false])(
        'is completed the same on every device, with ML-KEM: %s',
        async (kem) => {
            const one = await completeIdentity(root, USER, before(old, kem));
            const two = await completeIdentity(root, USER, before(old, kem));
            await verifyOwnIdentity(root, USER, one);
            const keys = ({ keysSignature: _k, ...rest }: ReturnType<typeof publicIdentity>) =>
                rest;
            expect(keys(publicIdentity(two))).toEqual(keys(publicIdentity(one)));
            expect(one.keyVersion).toBe(3);
            expect(one.encryptionPublicKey).toBe(old.encryptionPublicKey);
            expect(one.kem.publicKey === old.kem.publicKey).toBe(kem);
            // And so there is one version 3 after it, which today's random upgrade doesn't give.
            const [a, b] = [await upgradeToV3(root, USER, one), await upgradeToV3(root, USER, two)];
            expect(sameUpgrade(a.link, b.link)).toBe(true);
            const today = await upgradeIdentity(root, USER, before(old, kem));
            expect(sameUpgrade((await upgradeToV3(root, USER, today)).link, a.link)).toBe(false);
        },
    );

    test('is completed only from version 1', async () => {
        await expect(completeIdentity(root, USER, old as never)).rejects.toThrow('already');
    });
});

describe.each(Object.entries(FIXTURES))('identities the %s made', (_name, path) => {
    let fixture: Fixture;
    let account: Uint8Array<ArrayBuffer>;
    beforeAll(() => {
        fixture = read(path);
        account = decode(fixture.accountKey, 32);
    });

    test('open here, and their seeds make the same keys again', async () => {
        const { second, third, fourth } = fixture.envelopes;
        await verifyOwnIdentity(account, fixture.userId, second);
        await openIdentityV3(account, fixture.userId, third);
        await openIdentityV3(account, fixture.userId, fourth);
        const mine = await upgradeToV3(account, fixture.userId, second);
        expect(sameUpgrade(mine.link, fixture.links.upgrade as unknown as UpgradeLink)).toBe(true);
        for (const { envelope, completed } of fixture.versionOne) {
            const here = await completeIdentity(account, fixture.userId, envelope);
            expect(here.mlDsa.publicKey).toBe(completed.mlDsa.publicKey);
            expect(here.kem.publicKey).toBe(completed.kem.publicKey);
            await verifyOwnIdentity(account, fixture.userId, completed);
        }
    });

    test.each(followCases as unknown as FollowCase[])('$name: $expect', async (one) => {
        const { userId, pin, served, links } = await followCase(fixture, one);
        const followed = await followIdentityLinks(userId, pin, served, links);
        expect(followed && (followed.replaced ? 'replaced' : 'silent')).toBe(one.expect);
    });
});
