import { beforeAll, describe, expect, it, vi } from 'vitest';
import sodium from 'libsodium-wrappers';
import { kemKeypair, mlDsaKeypair } from '../primitives/pq';
import { kem1024Decapsulate, kem1024Keypair, mlDsa87Keypair } from '../primitives/pq-v3';
import { digest, signHybrid, statement } from '../primitives/signatures';
import { signHybridV3 } from '../primitives/signatures-v3';
import { openShareKey, sealShareKey } from './shares';
import { openShareKeyV5, sealShareKeyV5, type ShareContextV5 } from './shares-v3';

const random = (n: number) => crypto.getRandomValues(new Uint8Array(n));
const ctx: ShareContextV5 = {
    workspaceId: 'WS',
    nodeId: 'Node',
    keyEpoch: 2,
    granteeUserId: 'Maya',
    granteeKeyVersion: 4,
    granterUserId: 'Jamie',
};
type Person = ReturnType<typeof person>;
let jamie: Person;
let maya: Person;
let nodeKey: Uint8Array;

/* One X25519 and Ed25519 pair with both versions' lattice keys, so a test can tell the halves apart. Who shares is at version 7. */
function person() {
    const x = sodium.crypto_box_keypair();
    const ed = sodium.crypto_sign_keypair();
    const seed = random(32);
    const small = mlDsaKeypair(seed);
    const large = mlDsa87Keypair(seed);
    const kem768 = kemKeypair(random(64));
    const kem1024 = kem1024Keypair(random(64));
    return {
        signer: { keyVersion: 7, signingKey: ed.privateKey, mlDsaSecretKey: large.secretKey },
        signerV2: { keyVersion: 7, signingKey: ed.privateKey, mlDsaSecretKey: small.secretKey },
        public: { keyVersion: 7, signingPublicKey: ed.publicKey, mlDsaPublicKey: large.publicKey },
        publicV2: {
            keyVersion: 7,
            signingPublicKey: ed.publicKey,
            mlDsaPublicKey: small.publicKey,
        },
        v3: { encryptionPublicKey: x.publicKey, kemPublicKey: kem1024.publicKey },
        v2: { encryptionPublicKey: x.publicKey, kemPublicKey: kem768.publicKey },
        openV3: { privateKey: x.privateKey, kemSecretKey: kem1024.secretKey },
        openV2: { privateKey: x.privateKey, kemSecretKey: kem768.secretKey },
    };
}

beforeAll(async () => {
    await sodium.ready;
    jamie = person();
    maya = person();
    nodeKey = random(32);
});

const unsigned = 'This share is not signed by the person who shared it.';

describe.each([
    ['3 to 3', 'signer', 'public', 'v3', 'openV3', 6363, 1568, 4691],
    ['3 to 2', 'signer', 'public', 'v2', 'openV2', 5883, 1088, 4691],
    ['2 to 3', 'signerV2', 'publicV2', 'v3', 'openV3', 5045, 1568, 3373],
] as const)('a share from version %s', (_, by, from, to, opens, length, ciphertext, signature) => {
    const seal = () => sealShareKeyV5(nodeKey, maya[to], jamie[by], ctx);

    it('opens for them and has its own length', async () => {
        const envelope = await seal();
        expect(envelope.length).toBe(length);
        expect(await openShareKeyV5(envelope, jamie[from], maya[opens], ctx)).toEqual(nodeKey);
    });

    it('opens as it was checked, though the caller’s buffer holds another share by then', async () => {
        const envelope = await seal();
        // Anybody can seal a key to Maya. Only its signature isn't Jamie's.
        const next = await sealShareKeyV5(random(32), maya[to], person()[by], ctx);
        const signed = length - signature;
        const real = crypto.subtle.digest.bind(crypto.subtle);
        const spy = vi.spyOn(crypto.subtle, 'digest').mockImplementationOnce(async (name, data) => {
            const hash = await real(name, data);
            envelope.set(next.subarray(0, signed));
            return hash;
        });
        try {
            expect(await openShareKeyV5(envelope, jamie[from], maya[opens], ctx)).toEqual(nodeKey);
            expect(envelope.subarray(0, 32)).toEqual(next.subarray(0, 32));
        } finally {
            spy.mockRestore();
        }
    });

    it('is refused with one byte changed anywhere, before anything is decapsulated', async () => {
        const envelope = await seal();
        const parts = [
            0,
            32,
            32 + ciphertext,
            32 + ciphertext + 24,
            length - signature,
            length - 1,
        ];
        for (const at of parts) {
            const changed = envelope.slice();
            changed[at]! ^= 1;
            await expect(
                openShareKeyV5(changed, jamie[from], maya[opens], ctx),
                `byte ${at}`,
            ).rejects.toThrow(unsigned);
        }
    });

    it.each([
        ['workspaceId', 'other'],
        ['nodeId', 'other'],
        ['keyEpoch', 3],
        ['granteeUserId', 'other'],
        ['granteeKeyVersion', 5],
        ['granterUserId', 'other'],
    ] as const)('is refused under another %s', async (field, value) => {
        await expect(
            openShareKeyV5(await seal(), jamie[from], maya[opens], { ...ctx, [field]: value }),
        ).rejects.toThrow(unsigned);
    });

    it('is refused under the granter’s keys at another version', async () => {
        await expect(
            openShareKeyV5(await seal(), { ...jamie[from], keyVersion: 6 }, maya[opens], ctx),
        ).rejects.toThrow(unsigned);
    });

    it('needs both halves of the signature, and the granter’s own', async () => {
        const envelope = await seal();
        const other = person();
        for (const key of ['signingPublicKey', 'mlDsaPublicKey'] as const)
            await expect(
                openShareKeyV5(
                    envelope,
                    { ...jamie[from], [key]: other[from][key] },
                    maya[opens],
                    ctx,
                ),
            ).rejects.toThrow(unsigned);
    });

    it('stays shut without either of the grantee’s private keys', async () => {
        const envelope = await seal();
        const other = person();
        for (const key of ['privateKey', 'kemSecretKey'] as const)
            await expect(
                openShareKeyV5(
                    envelope,
                    jamie[from],
                    { ...maya[opens], [key]: other[opens][key] },
                    ctx,
                ),
            ).rejects.toThrow();
    });

    it('binds its fields to the sealed key as well as to the signature', async () => {
        // The granter's own hand signs the same sealed bytes for another node: the signature holds, the body doesn't open.
        const envelope = await seal();
        const elsewhere = { ...ctx, nodeId: 'other' };
        const signed = envelope.length - signature;
        const message = statement([
            'hushos/drive/share',
            5,
            by === 'signer' ? 'ml-dsa-87' : 'ml-dsa-65',
            to === 'v3' ? 'ml-kem-1024' : 'ml-kem-768',
            'ws',
            'other',
            2,
            'maya',
            4,
            'jamie',
            7,
            await digest(envelope.subarray(0, signed)),
        ]);
        envelope.set(
            await (by === 'signer' ? signHybridV3 : signHybrid)(message, jamie[by]),
            signed,
        );
        const opened = openShareKeyV5(envelope, jamie[from], maya[opens], elsewhere);
        await expect(opened).rejects.toThrow();
        await expect(opened).rejects.not.toThrow(unsigned);
    });
});

/*
 * The body key worked out here from the note alone, not with the code under test. X25519 and ML-KEM
 * each have to be in it: with one of them missing, whoever breaks the other opens every share.
 */
it('derives its key from both agreements, as the note says', async () => {
    const envelope = await sealShareKeyV5(nodeKey, maya.v3, jamie.signer, ctx);
    const ephemeral = envelope.subarray(0, 32);
    const ciphertext = envelope.subarray(32, 1600);
    const dh = sodium.crypto_scalarmult(maya.openV3.privateKey, ephemeral);
    const secret = kem1024Decapsulate(ciphertext, maya.openV3.kemSecretKey);
    const material = await crypto.subtle.importKey(
        'raw',
        new Uint8Array([...dh, ...secret]),
        'HKDF',
        false,
        ['deriveBits'],
    );
    const salt = await crypto.subtle.digest(
        'SHA-256',
        new Uint8Array([...ciphertext, ...ephemeral, ...maya.v3.encryptionPublicKey]),
    );
    const info = new TextEncoder().encode('hushos/drive/share-key/v5');
    const key = await crypto.subtle.deriveBits(
        { name: 'HKDF', hash: 'SHA-256', salt, info },
        material,
        256,
    );
    const context =
        '["hushos/drive/share",5,"ml-dsa-87","ml-kem-1024","ws","node",2,"maya",4,"jamie",7]';
    expect(
        sodium.crypto_aead_xchacha20poly1305_ietf_decrypt(
            null,
            envelope.subarray(1624, 1672),
            context,
            envelope.subarray(1600, 1624),
            new Uint8Array(key),
        ),
    ).toEqual(nodeKey);
});

it('says so when it is opened with the other version’s key', async () => {
    const envelope = await sealShareKeyV5(nodeKey, maya.v3, jamie.signer, ctx);
    await expect(openShareKeyV5(envelope, jamie.public, maya.openV2, ctx)).rejects.toThrow(
        'Invalid identity key.',
    );
});

it('is nothing to suite 4, and suite 4 is nothing to it', async () => {
    const five = await sealShareKeyV5(nodeKey, maya.v2, jamie.signer, ctx);
    const old = {
        signingPublicKey: jamie.public.signingPublicKey,
        mlDsaPublicKey: mlDsaKeypair(random(32)).publicKey,
    };
    await expect(openShareKey(five, old, maya.openV2, ctx)).rejects.toThrow('Invalid share');
    const four = await sealShareKey(nodeKey, maya.v2, jamie.signerV2, ctx);
    await expect(openShareKeyV5(four, jamie.public, maya.openV2, ctx)).rejects.toThrow(
        'Invalid share envelope.',
    );
});

it('leaves two people on version 2 to suite 4', async () => {
    await expect(sealShareKeyV5(nodeKey, maya.v2, jamie.signerV2, ctx)).rejects.toThrow(
        'Invalid identity key.',
    );
});

it('seals nothing to a key that is no key, or a node key that is none', async () => {
    const seal = (kemPublicKey: Uint8Array, encryptionPublicKey = maya.v3.encryptionPublicKey) =>
        sealShareKeyV5(nodeKey, { encryptionPublicKey, kemPublicKey }, jamie.signer, ctx);
    await expect(seal(new Uint8Array(0))).rejects.toThrow('Invalid identity key.');
    await expect(seal(maya.v3.kemPublicKey.slice(1))).rejects.toThrow('Invalid identity key.');
    // An all-zero X25519 key agrees on zeros with everybody.
    await expect(seal(maya.v3.kemPublicKey, new Uint8Array(32))).rejects.toThrow(
        'Invalid identity key.',
    );
    await expect(sealShareKeyV5(random(31), maya.v3, jamie.signer, ctx)).rejects.toThrow(
        'Invalid node key.',
    );
    for (const field of ['granteeKeyVersion', 'keyEpoch'] as const)
        await expect(
            sealShareKeyV5(nodeKey, maya.v3, jamie.signer, { ...ctx, [field]: 0 }),
        ).rejects.toThrow();
    await expect(
        sealShareKeyV5(nodeKey, maya.v3, { ...jamie.signer, keyVersion: 0 }, ctx),
    ).rejects.toThrow('key version');
});
