import sodium from 'libsodium-wrappers';
import { decryptKey, encryptKey } from '../primitives/aead';
import { CryptoError } from '../primitives/errors';
import { decode, encode } from '../primitives/keys';
import { kemKeypair, mlDsaKeypair } from '../primitives/pq';
import { kem1024Keypair, mlDsa87Keypair } from '../primitives/pq-v3';
import { SIZES } from '../primitives/sizes';
import { identityContext, identityWrappingKey } from './identity-wrap';

/*
 * An identity's private halves, wrapped and opened as they are kept: a seed
 * stays a seed, which is what an upgrade makes the next keys from. Apart from
 * identity-wrap.ts, so that version 2's code doesn't bring version 3's keys
 * into the app.
 */

/* What each purpose wraps: how long the private half is, and the public key it makes. libsodium must be ready. */
const HALVES = {
    'encryption-private-wrap': {
        bytes: 32,
        publicKeyOf: (half: Uint8Array) => sodium.crypto_scalarmult_base(half),
    },
    'signing-seed-wrap': {
        bytes: 32,
        publicKeyOf: (half: Uint8Array) => {
            const pair = sodium.crypto_sign_seed_keypair(half);
            pair.privateKey.fill(0);
            return pair.publicKey;
        },
    },
    'kem-seed-wrap': { bytes: SIZES.mlKem[768].seed, publicKeyOf: publicOf(kemKeypair) },
    'ml-dsa-seed-wrap': { bytes: SIZES.mlDsa[65].seed, publicKeyOf: publicOf(mlDsaKeypair) },
    'ml-kem-1024-seed-wrap': {
        bytes: SIZES.mlKem[1024].seed,
        publicKeyOf: publicOf(kem1024Keypair),
    },
    'ml-dsa-87-seed-wrap': { bytes: SIZES.mlDsa[87].seed, publicKeyOf: publicOf(mlDsa87Keypair) },
} as const;
export type HalfPurpose = keyof typeof HALVES;
export type WrappedHalf = { publicKey: string; nonce: string; encrypted: string };

function publicOf(keypair: (seed: Uint8Array) => { publicKey: Uint8Array; secretKey: Uint8Array }) {
    return (seed: Uint8Array) => {
        const pair = keypair(seed);
        pair.secretKey.fill(0);
        return pair.publicKey;
    };
}

/* A private half wrapped under the root, with the public key it makes. */
export async function wrapHalf(
    root: Uint8Array<ArrayBuffer>,
    salt: Uint8Array<ArrayBuffer>,
    userId: string,
    keyVersion: number,
    purpose: HalfPurpose,
    half: Uint8Array,
): Promise<WrappedHalf> {
    await sodium.ready;
    if (half.length !== HALVES[purpose].bytes) throw new CryptoError('Invalid key seed.');
    const publicKey = encode(HALVES[purpose].publicKeyOf(half));
    const nonce = crypto.getRandomValues(new Uint8Array(24));
    const wrap = await identityWrappingKey(root, salt, purpose);
    try {
        const context = identityContext(userId, keyVersion, purpose, publicKey);
        return {
            publicKey,
            nonce: encode(nonce),
            encrypted: encode(await encryptKey(half, wrap, nonce, context)),
        };
    } finally {
        wrap.fill(0);
    }
}

/*
 * A wrapped private half, opened as it is kept (a seed stays a seed) and proven
 * to make the public key the envelope names. The caller owns it and zeroes it.
 */
export async function openHalf(
    root: Uint8Array<ArrayBuffer>,
    salt: Uint8Array<ArrayBuffer>,
    userId: string,
    keyVersion: number,
    purpose: HalfPurpose,
    wrapped: WrappedHalf,
) {
    await sodium.ready;
    const wrap = await identityWrappingKey(root, salt, purpose);
    try {
        const half = await decryptKey(
            decode(wrapped.encrypted, HALVES[purpose].bytes + 16),
            wrap,
            decode(wrapped.nonce, 24),
            identityContext(userId, keyVersion, purpose, wrapped.publicKey),
        );
        if (encode(HALVES[purpose].publicKeyOf(half)) !== wrapped.publicKey) {
            half.fill(0);
            throw new CryptoError('Identity keys do not match.');
        }
        return half;
    } finally {
        wrap.fill(0);
    }
}
