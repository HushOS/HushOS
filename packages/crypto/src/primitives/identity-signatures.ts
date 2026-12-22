import { CryptoError } from './errors';
import { decode } from './keys';
import { mlDsaPublicKeyOf } from './pq';
import { mlDsa87PublicKeyOf } from './pq-v3';
import {
    signHybrid,
    verifyHybrid,
    type HybridPublicKey,
    type HybridSigningKey,
} from './signatures';
import { signHybridV3, verifyHybridV3 } from './signatures-v3';
import { SIZES } from './sizes';

/*
 * What a member of a group signs, whichever identity version they are on
 * (docs/identity-v3-design.md 3, "Member lists"). The statement doesn't say
 * which parameter set it is signed with, and needn't: the member list names
 * the ML-DSA key by digest, and the key's length says the rest. So a caller
 * holds the key to the entry's digest first, and only then asks here.
 *
 * For version 2 it is signHybrid and verifyHybrid, byte for byte.
 */
const ML_DSA_65 = SIZES.mlDsa[65];
const ML_DSA_87 = SIZES.mlDsa[87];

export async function signIdentity(message: Uint8Array, keys: HybridSigningKey) {
    return keys.mlDsaSecretKey.length === ML_DSA_87.secretKey
        ? signHybridV3(message, keys)
        : signHybrid(message, keys);
}

/* Whether both halves hold under `keys`: the signature of the other version, or any other length, is false. */
export async function verifyIdentitySignature(
    message: Uint8Array,
    signature: Uint8Array,
    keys: HybridPublicKey,
) {
    return keys.mlDsaPublicKey.length === ML_DSA_87.publicKey
        ? verifyHybridV3(message, signature, keys)
        : verifyHybrid(message, signature, keys);
}

export const isMlDsaPublicKey = (key: Uint8Array) =>
    key.length === ML_DSA_65.publicKey || key.length === ML_DSA_87.publicKey;

export const isKemPublicKey = (key: Uint8Array) =>
    key.length === SIZES.mlKem[768].publicKey || key.length === SIZES.mlKem[1024].publicKey;

/* An identity's ML-DSA public key, of either version. */
export function decodeMlDsaPublicKey(value: string) {
    const key = decode(value);
    if (!isMlDsaPublicKey(key)) throw new CryptoError('Invalid key encoding.');
    return key;
}

/* An identity's ML-KEM public key, of either version. */
export function decodeKemPublicKey(value: string) {
    const key = decode(value);
    if (!isKemPublicKey(key)) throw new CryptoError('Invalid key encoding.');
    return key;
}

/* The public key of an ML-DSA secret key of either version. */
export function identityMlDsaPublicKey(secretKey: Uint8Array) {
    return secretKey.length === ML_DSA_87.secretKey
        ? mlDsa87PublicKeyOf(secretKey)
        : mlDsaPublicKeyOf(secretKey);
}

/* Whether an ML-DSA public key, as it is served, is a version 3 identity's. */
export function isMlDsa87PublicKey(publicKey: string) {
    try {
        return decode(publicKey).length === ML_DSA_87.publicKey;
    } catch {
        return false;
    }
}
