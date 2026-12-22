import { beforeAll, expect, it } from 'vitest';
import sodium from 'libsodium-wrappers';
import { createIdentity, publicIdentity } from '../account/identity';
import { createIdentityV3, openIdentityV3, publicIdentityV3 } from '../account/identity-v3';
import { decode } from '../primitives/keys';
import { kem1024Decapsulate } from '../primitives/pq-v3';
import { openReportKey, type ReportContext } from './reports';
import { openReportKeyV3, sealReportKeyV3 } from './reports-v3';

const random = (n: number) => crypto.getRandomValues(new Uint8Array(n));
const ctx: ReportContext = {
    workspaceId: 'WS',
    nodeId: 'Node',
    keyEpoch: 2,
    reportId: 'Report',
    operatorUserId: 'Op',
};
let keys: Awaited<ReturnType<typeof operator>>;
let nodeKey: Uint8Array;

/* An operator at key version 3, as the server serves them, and their own halves. */
async function operator() {
    const root = random(32);
    const envelope = await createIdentityV3(root, 'op', 3);
    const own = await openIdentityV3(root, 'op', envelope);
    return {
        public: publicIdentityV3(envelope),
        secret: {
            keyVersion: 3,
            privateKey: own.encryptionPrivateKey,
            kemSecretKey: own.kemSecretKey,
        },
        publicKey: decode(envelope.encryptionPublicKey, 32),
    };
}

beforeAll(async () => {
    await sodium.ready;
    keys = await operator();
    nodeKey = random(32);
});

it('opens for the operator it was sealed to', async () => {
    const envelope = await sealReportKeyV3(nodeKey, keys.public, ctx);
    expect(envelope.length).toBe(1704);
    expect(await openReportKeyV3(envelope, keys.secret, ctx)).toEqual(nodeKey);
});

it('stays shut with a byte changed, for another report, or without either private key', async () => {
    const envelope = await sealReportKeyV3(nodeKey, keys.public, ctx);
    for (const at of [0, 32, 1600, 1624, 1703]) {
        const changed = envelope.slice();
        changed[at]! ^= 1;
        await expect(openReportKeyV3(changed, keys.secret, ctx), `byte ${at}`).rejects.toThrow();
    }
    for (const [field, value] of [
        ['workspaceId', 'other'],
        ['nodeId', 'other'],
        ['keyEpoch', 3],
        ['reportId', 'other'],
        ['operatorUserId', 'other'],
    ] as const)
        await expect(
            openReportKeyV3(envelope, keys.secret, { ...ctx, [field]: value }),
            field,
        ).rejects.toThrow();
    await expect(
        openReportKeyV3(envelope, { ...keys.secret, keyVersion: 4 }, ctx),
    ).rejects.toThrow();
    const other = await operator();
    for (const key of ['privateKey', 'kemSecretKey'] as const)
        await expect(
            openReportKeyV3(envelope, { ...keys.secret, [key]: other.secret[key] }, ctx),
            key,
        ).rejects.toThrow();
});

/* The operator's side from the note alone, which gives the body key, and with it a body of one's own choosing. */
async function bodyKey(envelope: Uint8Array) {
    const ephemeral = envelope.subarray(0, 32);
    const ciphertext = envelope.subarray(32, 1600);
    const dh = sodium.crypto_scalarmult(keys.secret.privateKey, ephemeral);
    const secret = kem1024Decapsulate(ciphertext, keys.secret.kemSecretKey);
    const material = await crypto.subtle.importKey(
        'raw',
        new Uint8Array([...dh, ...secret]),
        'HKDF',
        false,
        ['deriveBits'],
    );
    const salt = await crypto.subtle.digest(
        'SHA-256',
        new Uint8Array([...ciphertext, ...ephemeral, ...keys.publicKey]),
    );
    const info = new TextEncoder().encode('hushos/drive/report-key/v3');
    return new Uint8Array(
        await crypto.subtle.deriveBits(
            { name: 'HKDF', hash: 'SHA-256', salt, info },
            material,
            256,
        ),
    );
}

it('derives its key from both agreements, and holds the digest of its own report', async () => {
    const envelope = await sealReportKeyV3(nodeKey, keys.public, ctx);
    const context = '["hushos/drive/report",3,"ml-kem-1024","ws","node",2,"report","op",3]';
    const nonce = envelope.subarray(1600, 1624);
    const key = await bodyKey(envelope);
    const body = sodium.crypto_aead_xchacha20poly1305_ietf_decrypt(
        null,
        envelope.subarray(1624),
        context,
        nonce,
        key,
    );
    expect(body.subarray(0, 32)).toEqual(nodeKey);
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(context));
    expect(body.subarray(32)).toEqual(new Uint8Array(digest));
    // The right context outside and another report's digest inside.
    body[40]! ^= 1;
    envelope.set(
        sodium.crypto_aead_xchacha20poly1305_ietf_encrypt(body, context, null, nonce, key),
        1624,
    );
    await expect(openReportKeyV3(envelope, keys.secret, ctx)).rejects.toThrow(
        'This report envelope belongs to a different report.',
    );
});

it('never passes for suite 2, and leaves an operator on version 2 to it', async () => {
    const envelope = await sealReportKeyV3(nodeKey, keys.public, ctx);
    await expect(
        openReportKey(envelope, { ...keys.secret, publicKey: keys.publicKey }, ctx),
    ).rejects.toThrow('Invalid report envelope.');
    await expect(openReportKeyV3(envelope.slice(0, 1224), keys.secret, ctx)).rejects.toThrow(
        'Invalid report envelope.',
    );
    // Sealed with ML-KEM-768 it would have suite 2's length, and nobody could tell which it is.
    const old = publicIdentity(await createIdentity(random(32), 'op', 3));
    const served = { ...old, kemPublicKey: old.kemPublicKey!, mlDsaPublicKey: old.mlDsaPublicKey! };
    await expect(
        sealReportKeyV3(nodeKey, { ...served, keysSignature: old.keysSignature! }, ctx),
    ).rejects.toThrow(notTheirs);
});

const notTheirs = "An operator's key does not match their identity.";
/* A server can serve an operator of its own making, but not one operator's key as another's. */
it('is sealed to nobody whose keys don’t belong together', async () => {
    const other = await operator();
    const seal = (changed: object, at = ctx) =>
        sealReportKeyV3(nodeKey, { ...keys.public, ...changed }, at);
    for (const changed of [
        { kemPublicKey: other.public.kemPublicKey },
        { encryptionPublicKey: other.public.encryptionPublicKey },
        { keyVersion: 4 },
    ])
        await expect(seal(changed), Object.keys(changed)[0]).rejects.toThrow(notTheirs);
    await expect(seal({}, { ...ctx, operatorUserId: 'somebody' })).rejects.toThrow(notTheirs);
});

it('is the reporter’s fault, not the operator’s, when its point agrees on zeros', async () => {
    const envelope = await sealReportKeyV3(nodeKey, keys.public, ctx);
    envelope.fill(0, 0, 32);
    await expect(openReportKeyV3(envelope, keys.secret, ctx)).rejects.toThrow(
        'Invalid report envelope.',
    );
});
