import { ml_dsa87 } from '@noble/post-quantum/ml-dsa.js';
import { ml_kem1024 } from '@noble/post-quantum/ml-kem.js';
import { CryptoError } from './errors';
import { SIZES } from './sizes';

/*
 * The lattice halves of a version 3 identity (docs/identity-v3-design.md 1):
 * ML-KEM-1024 (FIPS 203) and ML-DSA-87 (FIPS 204, the pure form, hedged).
 * What pq.ts is for version 2, with the same rules. The names differ so that
 * no call can take the other version's key by accident.
 */
const KEM = SIZES.mlKem[1024];
const DSA = SIZES.mlDsa[87];

export function kem1024Keypair(seed: Uint8Array) {
    if (seed.length !== KEM.seed) throw new CryptoError('Invalid key seed.');
    const { publicKey, secretKey } = ml_kem1024.keygen(seed);
    return {
        publicKey: publicKey as Uint8Array<ArrayBuffer>,
        secretKey: secretKey as Uint8Array<ArrayBuffer>,
    };
}

/*
 * A fresh shared secret for the holder of `publicKey`, and the ciphertext that
 * carries it. A key whose coefficients aren't reduced (FIPS 203 7.2) is refused.
 */
export function kem1024Encapsulate(publicKey: Uint8Array) {
    if (publicKey.length !== KEM.publicKey) throw new CryptoError('Invalid identity key.');
    try {
        const { cipherText, sharedSecret } = ml_kem1024.encapsulate(publicKey);
        return {
            ciphertext: cipherText as Uint8Array<ArrayBuffer>,
            sharedSecret: sharedSecret as Uint8Array<ArrayBuffer>,
        };
    } catch {
        throw new CryptoError('Invalid identity key.');
    }
}

/* The shared secret behind a ciphertext. A tampered one gives another secret, never an error. */
export function kem1024Decapsulate(ciphertext: Uint8Array, secretKey: Uint8Array) {
    if (ciphertext.length !== KEM.ciphertext) throw new CryptoError('Invalid share envelope.');
    if (secretKey.length !== KEM.secretKey) throw new CryptoError('Invalid identity key.');
    return ml_kem1024.decapsulate(ciphertext, secretKey) as Uint8Array<ArrayBuffer>;
}

export function mlDsa87Keypair(seed: Uint8Array) {
    if (seed.length !== DSA.seed) throw new CryptoError('Invalid key seed.');
    const { publicKey, secretKey } = ml_dsa87.keygen(seed);
    return {
        publicKey: publicKey as Uint8Array<ArrayBuffer>,
        secretKey: secretKey as Uint8Array<ArrayBuffer>,
    };
}

/* The public key a secret key carries: what a sealer's own key is held to. */
export function mlDsa87PublicKeyOf(secretKey: Uint8Array) {
    if (secretKey.length !== DSA.secretKey) throw new CryptoError('Invalid signing key.');
    return ml_dsa87.getPublicKey(secretKey) as Uint8Array<ArrayBuffer>;
}

export function mlDsa87Sign(message: Uint8Array, secretKey: Uint8Array, context: string) {
    if (secretKey.length !== DSA.secretKey) throw new CryptoError('Invalid signing key.');
    return ml_dsa87.sign(message, secretKey, {
        context: new TextEncoder().encode(context),
    }) as Uint8Array<ArrayBuffer>;
}

/* Anything malformed is simply not a valid signature. */
export function mlDsa87Verify(
    signature: Uint8Array,
    message: Uint8Array,
    publicKey: Uint8Array,
    context: string,
) {
    if (signature.length !== DSA.signature || publicKey.length !== DSA.publicKey) return false;
    try {
        return ml_dsa87.verify(signature, message, publicKey, {
            context: new TextEncoder().encode(context),
        });
    } catch {
        return false;
    }
}
