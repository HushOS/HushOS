import { CryptoError } from './errors';
import { copyOf, decode } from './keys';
import { mlDsaSign, mlDsaVerify } from './pq';
import { mlDsa87Sign, mlDsa87Verify } from './pq-v3';
import {
    count,
    digest,
    hybridKeysCopy,
    IDENTITY_SIGNATURE_CONTEXT,
    key,
    signStatement,
    statement,
    text,
    verifyStatement,
    withSigningKeys,
    type HybridPublicKey,
    type HybridSigningKey,
    type KeysStatement,
    type SuccessionStatement,
} from './signatures';
import { SIZES } from './sizes';

/*
 * What a version 3 identity signs (docs/identity-v3-design.md 1 and 2), in the
 * canonical form of signatures.ts, and its hybrid signature: Ed25519, then
 * ML-DSA-87 over the same bytes under a context of its own. A signature by one
 * identity version is none by another.
 */
export const IDENTITY_V3_SIGNATURE_CONTEXT = 'hushos/identity/v3';

const ED25519 = SIZES.ed25519;
const ML_DSA_65 = SIZES.mlDsa[65];
const ML_DSA_87 = SIZES.mlDsa[87];
const ML_KEM_1024 = SIZES.mlKem[1024];
const IDENTITY = SIZES.identity[3];

function join(length: number, ...parts: Uint8Array[]) {
    const whole = new Uint8Array(length);
    let at = 0;
    for (const part of parts) {
        whole.set(part, at);
        at += part.length;
    }
    if (at !== length) throw new CryptoError('Invalid signature.');
    return whole;
}

export async function signHybridV3(message: Uint8Array, keys: HybridSigningKey) {
    const said = copyOf(message);
    return withSigningKeys(keys, async (own) =>
        join(
            IDENTITY.hybridSignature,
            await signStatement(said, own.signingKey),
            mlDsa87Sign(said, own.mlDsaSecretKey, IDENTITY_V3_SIGNATURE_CONTEXT),
        ),
    );
}

/* Whether `signature` is both halves over `message`, never one of them alone. */
export async function verifyHybridV3(
    message: Uint8Array,
    signature: Uint8Array,
    keys: HybridPublicKey,
) {
    if (signature.length !== IDENTITY.hybridSignature) return false;
    const [said, given, own] = [copyOf(message), copyOf(signature), hybridKeysCopy(keys)];
    return (
        (await verifyStatement(said, given.subarray(0, ED25519.signature), own.signingPublicKey)) &&
        mlDsa87Verify(
            given.subarray(ED25519.signature),
            said,
            own.mlDsaPublicKey,
            IDENTITY_V3_SIGNATURE_CONTEXT,
        )
    );
}

/*
 * ["hushos/identity/keys", 2, "ml-dsa-87", "ml-kem-1024", userId, keyVersion,
 *  x25519, ed25519, mlDsa87, sha256(mlKem1024)]
 * What binds a version 3 identity's four public keys to the account, as
 * version 1 of the statement does for version 2. It names the parameter sets.
 */
export async function keysStatementV3(keys: KeysStatement) {
    return statement([
        'hushos/identity/keys',
        2,
        'ml-dsa-87',
        'ml-kem-1024',
        text(keys.userId, 'user id'),
        count(keys.keyVersion, 'key version'),
        key(keys.encryptionPublicKey, 32),
        key(keys.signingPublicKey, ED25519.publicKey),
        key(keys.mlDsaPublicKey, ML_DSA_87.publicKey),
        await digest(decode(keys.kemPublicKey, ML_KEM_1024.publicKey)),
    ]);
}

/* One above the old one, always: nothing raises a key version but a new identity. */
function nextVersion(oldKeyVersion: number, newKeyVersion: number) {
    if (count(newKeyVersion, 'key version') !== count(oldKeyVersion, 'key version') + 1)
        throw new CryptoError('Invalid key version.');
    return newKeyVersion;
}

/* An identity going from version 2 to 3. The Ed25519 key is named once, because it stays. */
export type UpgradeStatement = {
    userId: string;
    oldKeyVersion: number;
    newKeyVersion: number;
    signingPublicKey: string;
    oldEncryptionPublicKey: string;
    oldMlDsaPublicKey: string;
    newEncryptionPublicKey: string;
    newMlDsaPublicKey: string;
    newKemPublicKey: string;
};

/*
 * ["hushos/identity/upgrade", 1, userId, oldKeyVersion, newKeyVersion, ed25519,
 *  oldX25519, oldMlDsa65, newX25519, newMlDsa87, sha256(newMlKem1024)]
 */
export async function upgradeStatement(link: UpgradeStatement) {
    return statement([
        'hushos/identity/upgrade',
        1,
        text(link.userId, 'user id'),
        link.oldKeyVersion,
        nextVersion(link.oldKeyVersion, link.newKeyVersion),
        key(link.signingPublicKey, ED25519.publicKey),
        key(link.oldEncryptionPublicKey, 32),
        key(link.oldMlDsaPublicKey, ML_DSA_65.publicKey),
        key(link.newEncryptionPublicKey, 32),
        key(link.newMlDsaPublicKey, ML_DSA_87.publicKey),
        await digest(decode(link.newKemPublicKey, ML_KEM_1024.publicKey)),
    ]);
}

/* Ed25519 || ML-DSA-65 by the old key || ML-DSA-87 by the new one, all over the same statement. */
export async function signUpgrade(
    message: Uint8Array,
    keys: { signingKey: Uint8Array; oldMlDsaSecretKey: Uint8Array; newMlDsaSecretKey: Uint8Array },
) {
    return join(
        IDENTITY.upgrade,
        await signStatement(message, keys.signingKey),
        mlDsaSign(message, keys.oldMlDsaSecretKey, IDENTITY_SIGNATURE_CONTEXT),
        mlDsa87Sign(message, keys.newMlDsaSecretKey, IDENTITY_V3_SIGNATURE_CONTEXT),
    );
}

export async function verifyUpgradeSignature(
    message: Uint8Array,
    signature: Uint8Array,
    keys: {
        signingPublicKey: Uint8Array;
        oldMlDsaPublicKey: Uint8Array;
        newMlDsaPublicKey: Uint8Array;
    },
) {
    if (signature.length !== IDENTITY.upgrade) return false;
    const old = ED25519.signature + ML_DSA_65.signature;
    return (
        (await verifyStatement(
            message,
            signature.subarray(0, ED25519.signature),
            keys.signingPublicKey,
        )) &&
        mlDsaVerify(
            signature.subarray(ED25519.signature, old),
            message,
            keys.oldMlDsaPublicKey,
            IDENTITY_SIGNATURE_CONTEXT,
        ) &&
        mlDsa87Verify(
            signature.subarray(old),
            message,
            keys.newMlDsaPublicKey,
            IDENTITY_V3_SIGNATURE_CONTEXT,
        )
    );
}

/*
 * ["hushos/identity/replacement", 1, userId, oldKeyVersion, newKeyVersion,
 *  oldX25519, oldEd25519, oldMlDsa87, newX25519, newEd25519, newMlDsa87,
 *  sha256(newMlKem1024)]
 * A version 3 identity replaced by another ("Replace your keys"). Both sign it,
 * the old one first, so one statement does what version 2's succession and its
 * consent did apart. A domain of its own: version 3 of the succession is
 * spoken for (docs/groups-design.md, a link for a restart).
 */
export async function replacementStatement(link: SuccessionStatement) {
    return statement([
        'hushos/identity/replacement',
        1,
        text(link.userId, 'user id'),
        link.oldKeyVersion,
        nextVersion(link.oldKeyVersion, link.newKeyVersion),
        key(link.oldEncryptionPublicKey, 32),
        key(link.oldSigningPublicKey, ED25519.publicKey),
        key(link.oldMlDsaPublicKey, ML_DSA_87.publicKey),
        key(link.newEncryptionPublicKey, 32),
        key(link.newSigningPublicKey, ED25519.publicKey),
        key(link.newMlDsaPublicKey, ML_DSA_87.publicKey),
        await digest(decode(link.newKemPublicKey, ML_KEM_1024.publicKey)),
    ]);
}
