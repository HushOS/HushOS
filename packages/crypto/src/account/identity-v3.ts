import sodium from 'libsodium-wrappers';
import { CryptoError } from '../primitives/errors';
import { keyDigest } from '../primitives/fingerprint';
import { decode, encode } from '../primitives/keys';
import { mlDsaKeypair } from '../primitives/pq';
import { kem1024Keypair, mlDsa87Keypair } from '../primitives/pq-v3';
import { isMlDsa87PublicKey } from '../primitives/identity-signatures';
import { keysStatement, signHybrid, statement } from '../primitives/signatures';
import {
    keysStatementV3,
    replacementStatement,
    signHybridV3,
    signUpgrade,
    upgradeStatement,
    verifyHybridV3,
    verifyUpgradeSignature,
    type UpgradeStatement,
} from '../primitives/signatures-v3';
import { SIZES } from '../primitives/sizes';
import {
    openIdentityEncryptionKey,
    openIdentityKemKey,
    openIdentityMlDsaKey,
    openIdentitySigningKey,
    publicIdentity,
    rewrapIdentity,
    verifyIdentityKeys,
    verifySuccessionLink,
    type IdentityEnvelope,
    type IdentityEnvelopeV1,
    type IdentityEnvelopeV2,
    type PinnedKeys,
    type ServedKeys,
    type SuccessionLink,
} from './identity';
import { openHalf, wrapHalf, type WrappedHalf } from './identity-halves';
import { linkEnds, readableLinks } from './identity-links';

/*
 * Version 3 of a person's identity (docs/identity-v3-design.md 1 and 2):
 * X25519 and ML-KEM-1024 to receive, Ed25519 and ML-DSA-87 to sign. Nothing
 * calls this yet.
 *
 * An account gets there by an upgrade: its Ed25519 key stays, and the other
 * three are made from its four old seeds, so every device makes the same ones.
 * The old identity and the new one sign a link, which is why people who
 * compared their words don't do it again.
 */
export type IdentityEnvelopeV3 = Omit<IdentityEnvelopeV2, 'version'> & { version: 3 };

/* One of an account's own identities as the server keeps it, in any version. */
export type AnyIdentityEnvelope = IdentityEnvelope | IdentityEnvelopeV3;

/* The four private halves as they are kept: seeds, but for the X25519 key itself. */
type Seeds = { encryption: Uint8Array; signing: Uint8Array; kem: Uint8Array; mlDsa: Uint8Array };

/* An upgrade from version 2, as the server serves it. */
export type UpgradeLink = Omit<UpgradeStatement, 'userId'> & {
    /* Ed25519, the old ML-DSA-65 and the new ML-DSA-87 over the same statement. */
    signature: string;
};
/* A version 3 identity replaced by another, as the server serves it. */
export type ReplacementLink = Omit<SuccessionLink, 'signature' | 'consent'> & {
    /* The old identity's hybrid signature, then the new one's, over the same statement. */
    signature: string;
};
export type IdentityLink =
    | ({ kind: 'succession' } & SuccessionLink)
    | ({ kind: 'upgrade' } & UpgradeLink)
    | ({ kind: 'replacement' } & ReplacementLink);
/* The same, taking a link without a kind for the succession it has always been. */
export type MemberLink = IdentityLink | ({ kind?: undefined } & SuccessionLink);

const HYBRID_BYTES = SIZES.identity[3].hybridSignature;
const UPGRADE_SEEDS = 'hushos/identity/upgrade-seeds';
const MISSING_SEEDS = 'hushos/identity/missing-seeds';

function wipe(secrets: Iterable<Uint8Array>) {
    for (const secret of secrets) secret.fill(0);
}

/*
 * HKDF-SHA-256 over the halves given, in the order X25519, Ed25519, ML-KEM,
 * ML-DSA. The salt is `domain`/v1; the info names what is made, and for whom.
 */
async function deriveSeed(
    halves: Uint8Array[],
    domain: string,
    name: string,
    userId: string,
    bytes: number,
) {
    if (!userId) throw new CryptoError('Invalid user id.');
    const ikm = new Uint8Array(halves.reduce((total, half) => total + half.length, 0));
    let at = 0;
    for (const half of halves) {
        ikm.set(half, at);
        at += half.length;
    }
    try {
        const key = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
        return new Uint8Array(
            await crypto.subtle.deriveBits(
                {
                    name: 'HKDF',
                    hash: 'SHA-256',
                    salt: new TextEncoder().encode(`${domain}/v1`),
                    info: statement([domain, 1, name, userId.toLowerCase()]),
                },
                key,
                bytes * 8,
            ),
        );
    } finally {
        ikm.fill(0);
    }
}

/*
 * The seeds of the version 3 identity a version 2 one becomes. The Ed25519
 * seed stays; the other three each rest on all four old ones.
 */
export async function upgradeSeeds(userId: string, old: Seeds): Promise<Seeds> {
    const halves = [old.encryption, old.signing, old.kem, old.mlDsa];
    if (halves.map((half) => half.length).join() !== '32,32,64,32')
        throw new CryptoError('Invalid key seed.');
    const derive = (name: string, bytes: number) =>
        deriveSeed(halves, UPGRADE_SEEDS, name, userId, bytes);
    return {
        encryption: await derive('x25519', 32),
        signing: old.signing.slice(),
        kem: await derive('ml-kem-1024', SIZES.mlKem[1024].seed),
        mlDsa: await derive('ml-dsa-87', SIZES.mlDsa[87].seed),
    };
}

/*
 * The seeds a version 1 identity lacks, made from the ones it has: ML-DSA-65's,
 * and ML-KEM-768's when it has none. An account with neither lattice key has
 * only the two classical halves to make them from, and so rests on the Ed25519
 * seed: a quantum computer gets the X25519 half from its public key, but not
 * that seed, which key generation hashes first.
 */
export async function missingSeeds(
    userId: string,
    held: Omit<Seeds, 'kem' | 'mlDsa'> & { kem?: Uint8Array },
) {
    const halves = [held.encryption, held.signing, ...(held.kem ? [held.kem] : [])];
    if (halves.map((half) => half.length).join() !== (held.kem ? '32,32,64' : '32,32'))
        throw new CryptoError('Invalid key seed.');
    const derive = (name: string, bytes: number) =>
        deriveSeed(halves, MISSING_SEEDS, name, userId, bytes);
    return {
        kem: held.kem ? held.kem.slice() : await derive('ml-kem-768', SIZES.mlKem[768].seed),
        mlDsa: await derive('ml-dsa-65', SIZES.mlDsa[65].seed),
    };
}

function checkV3(envelope: IdentityEnvelopeV3) {
    if (
        envelope.version !== 3 ||
        !Number.isSafeInteger(envelope.keyVersion) ||
        envelope.keyVersion < 1 ||
        !envelope.kem ||
        !envelope.mlDsa ||
        !envelope.keysSignature
    )
        throw new CryptoError('Unsupported identity envelope.');
}

const seedOf = (wrapped: { publicKey: string; seedNonce: string; encryptedSeed: string }) => ({
    publicKey: wrapped.publicKey,
    nonce: wrapped.seedNonce,
    encrypted: wrapped.encryptedSeed,
});
const wrappedSeed = (half: WrappedHalf) => ({
    publicKey: half.publicKey,
    seedNonce: half.nonce,
    encryptedSeed: half.encrypted,
});

/* The two halves every version has, opened and proven. */
async function openClassical(
    root: Uint8Array<ArrayBuffer>,
    userId: string,
    envelope: IdentityEnvelope | IdentityEnvelopeV3,
) {
    const salt = decode(envelope.wrappingSalt, 32);
    const encryption = await openHalf(
        root,
        salt,
        userId,
        envelope.keyVersion,
        'encryption-private-wrap',
        {
            publicKey: envelope.encryptionPublicKey,
            nonce: envelope.encryptionPrivateKeyNonce,
            encrypted: envelope.encryptedEncryptionPrivateKey,
        },
    );
    try {
        const signing = await openHalf(
            root,
            salt,
            userId,
            envelope.keyVersion,
            'signing-seed-wrap',
            {
                publicKey: envelope.signingPublicKey,
                nonce: envelope.signingSeedNonce,
                encrypted: envelope.encryptedSigningSeed,
            },
        );
        return { encryption, signing };
    } catch (error) {
        encryption.fill(0);
        throw error;
    }
}

/* All four halves of a version 2 or 3 identity, each proven to make the public key it is kept for. */
async function openSeeds(
    root: Uint8Array<ArrayBuffer>,
    userId: string,
    envelope: IdentityEnvelopeV2 | IdentityEnvelopeV3,
): Promise<Seeds> {
    const salt = decode(envelope.wrappingSalt, 32);
    const { encryption, signing } = await openClassical(root, userId, envelope);
    const opened: Uint8Array[] = [encryption, signing];
    try {
        const kem = await openHalf(
            root,
            salt,
            userId,
            envelope.keyVersion,
            envelope.version === 3 ? 'ml-kem-1024-seed-wrap' : 'kem-seed-wrap',
            seedOf(envelope.kem),
        );
        opened.push(kem);
        const mlDsa = await openHalf(
            root,
            salt,
            userId,
            envelope.keyVersion,
            envelope.version === 3 ? 'ml-dsa-87-seed-wrap' : 'ml-dsa-seed-wrap',
            seedOf(envelope.mlDsa),
        );
        return { encryption, signing, kem, mlDsa };
    } catch (error) {
        wipe(opened);
        throw error;
    }
}

/* The seeds wrapped under the root with a fresh salt: an envelope but for its keys signature. */
async function wrapSeeds(
    root: Uint8Array<ArrayBuffer>,
    userId: string,
    keyVersion: number,
    seeds: Seeds,
): Promise<Omit<IdentityEnvelopeV3, 'keysSignature'>> {
    const salt = crypto.getRandomValues(new Uint8Array(32));
    const wrap = (purpose: Parameters<typeof wrapHalf>[4], half: Uint8Array) =>
        wrapHalf(root, salt, userId, keyVersion, purpose, half);
    const encryption = await wrap('encryption-private-wrap', seeds.encryption);
    const signing = await wrap('signing-seed-wrap', seeds.signing);
    return {
        version: 3,
        keyVersion,
        wrappingSalt: encode(salt),
        encryptionPublicKey: encryption.publicKey,
        encryptionPrivateKeyNonce: encryption.nonce,
        encryptedEncryptionPrivateKey: encryption.encrypted,
        signingPublicKey: signing.publicKey,
        signingSeedNonce: signing.nonce,
        encryptedSigningSeed: signing.encrypted,
        kem: wrappedSeed(await wrap('ml-kem-1024-seed-wrap', seeds.kem)),
        mlDsa: wrappedSeed(await wrap('ml-dsa-87-seed-wrap', seeds.mlDsa)),
    };
}

/* The keys a pair of signing seeds signs with. The caller zeroes them. */
async function signingKeysOf(
    seeds: Pick<Seeds, 'signing' | 'mlDsa'>,
    keypair: typeof mlDsaKeypair,
) {
    await sodium.ready;
    return {
        signingKey: sodium.crypto_sign_seed_keypair(seeds.signing)
            .privateKey as Uint8Array<ArrayBuffer>,
        mlDsaSecretKey: keypair(seeds.mlDsa).secretKey,
    };
}

/*
 * A whole version 3 envelope from its seeds, opened again before anyone sees
 * it: an identity that doesn't open under its own root must never be uploaded.
 */
async function sealSeeds(
    root: Uint8Array<ArrayBuffer>,
    userId: string,
    keyVersion: number,
    seeds: Seeds,
): Promise<IdentityEnvelopeV3> {
    const unsigned = await wrapSeeds(root, userId, keyVersion, seeds);
    const keys = await signingKeysOf(seeds, mlDsa87Keypair);
    try {
        const message = await keysStatementV3({
            userId,
            keyVersion,
            encryptionPublicKey: unsigned.encryptionPublicKey,
            signingPublicKey: unsigned.signingPublicKey,
            mlDsaPublicKey: unsigned.mlDsa.publicKey,
            kemPublicKey: unsigned.kem.publicKey,
        });
        const identity = {
            ...unsigned,
            keysSignature: encode(await signHybridV3(message, keys)),
        };
        wipe(Object.values(await openVerified(root, userId, identity)));
        return identity;
    } finally {
        wipe(Object.values(keys));
    }
}

/* The seeds of a version 3 identity whose keys statement holds. */
async function openVerified(
    root: Uint8Array<ArrayBuffer>,
    userId: string,
    envelope: IdentityEnvelopeV3,
) {
    checkV3(envelope);
    if (!(await verifyIdentityKeysV3(userId, publicIdentityV3(envelope))))
        throw new CryptoError('Identity keys do not match.');
    return openSeeds(root, userId, envelope);
}

/* The public keys of a version 3 envelope, as its keys statement and contacts see them. */
export function publicIdentityV3(envelope: IdentityEnvelopeV3) {
    checkV3(envelope);
    return {
        keyVersion: envelope.keyVersion,
        encryptionPublicKey: envelope.encryptionPublicKey,
        signingPublicKey: envelope.signingPublicKey,
        mlDsaPublicKey: envelope.mlDsa.publicKey,
        kemPublicKey: envelope.kem.publicKey,
        keysSignature: envelope.keysSignature,
    };
}

/*
 * Whether a version 3 identity's keys statement holds, both halves. It proves
 * the four keys belong together and to the account, and is by itself no reason
 * to trust anyone. Anything malformed, or of another version, is false.
 */
export async function verifyIdentityKeysV3(
    userId: string,
    identity: ServedKeys & { keysSignature: string },
) {
    try {
        return await verifyHybridV3(
            await keysStatementV3({ ...identity, userId }),
            decode(identity.keysSignature, HYBRID_BYTES),
            {
                signingPublicKey: decode(identity.signingPublicKey, 32),
                mlDsaPublicKey: decode(identity.mlDsaPublicKey, SIZES.mlDsa[87].publicKey),
            },
        );
    } catch {
        return false;
    }
}

/*
 * Whether the keys statement of an identity as served holds, whichever version
 * it is: the ML-DSA key's length says, and each version's statement and
 * signature hold only for its own (docs/identity-v3-design.md 3).
 */
export async function verifyServedIdentity(
    userId: string,
    identity: ServedKeys & { keysSignature: string },
) {
    return isMlDsa87PublicKey(identity.mlDsaPublicKey)
        ? verifyIdentityKeysV3(userId, identity)
        : verifyIdentityKeys(userId, identity);
}

/*
 * The same for a contact, by what the server says of them (the core's
 * served_identity_verify). An identity it calls version 1, or gives no version,
 * holds for nobody, all four keys beside it or not: a pin is never made of one.
 */
export async function verifyServedContact(
    userId: string,
    identity: ServedKeys & { keysSignature: string },
    identityVersion: number | null,
) {
    return (identityVersion ?? 1) >= 2 && verifyServedIdentity(userId, identity);
}

/* A new version 3 identity from fresh random seeds: a new account's, or what replaces an old one. */
export async function createIdentityV3(
    root: Uint8Array<ArrayBuffer>,
    userId: string,
    keyVersion = 1,
) {
    const seeds: Seeds = {
        encryption: crypto.getRandomValues(new Uint8Array(32)),
        signing: crypto.getRandomValues(new Uint8Array(32)),
        kem: crypto.getRandomValues(new Uint8Array(SIZES.mlKem[1024].seed)),
        mlDsa: crypto.getRandomValues(new Uint8Array(SIZES.mlDsa[87].seed)),
    };
    try {
        return await sealSeeds(root, userId, keyVersion, seeds);
    } finally {
        wipe(Object.values(seeds));
    }
}

/*
 * The private keys of a version 3 identity, each proven to be the served
 * public key's, once the keys statement holds. The caller owns them and
 * zeroes them.
 */
export async function openIdentityV3(
    root: Uint8Array<ArrayBuffer>,
    userId: string,
    envelope: IdentityEnvelopeV3,
) {
    const seeds = await openVerified(root, userId, envelope);
    try {
        return {
            encryptionPrivateKey: seeds.encryption.slice(),
            kemSecretKey: kem1024Keypair(seeds.kem).secretKey,
            ...(await signingKeysOf(seeds, mlDsa87Keypair)),
        };
    } finally {
        wipe(Object.values(seeds));
    }
}

/*
 * Every private key of one of the account's own identities, whichever version
 * it is, each proven to be the served public key's. From version 2 on, only
 * once its keys statement holds. A version 1 identity has no ML-DSA key and
 * may have no ML-KEM one. The caller owns them and zeroes them.
 */
export async function openOwnIdentityKeys(
    root: Uint8Array<ArrayBuffer>,
    userId: string,
    envelope: AnyIdentityEnvelope,
) {
    if (envelope.version === 3) return openIdentityV3(root, userId, envelope);
    const opened: Uint8Array[] = [];
    try {
        const encryptionPrivateKey = await openIdentityEncryptionKey(root, userId, envelope);
        opened.push(encryptionPrivateKey);
        const signingKey = await openIdentitySigningKey(root, userId, envelope);
        opened.push(signingKey);
        const kem = await openIdentityKemKey(root, userId, envelope);
        if (kem) opened.push(kem.secretKey);
        const mlDsa = await openIdentityMlDsaKey(root, userId, envelope);
        if (mlDsa) opened.push(mlDsa.secretKey);
        if (envelope.version === 2 && !(await verifyIdentityKeys(userId, publicIdentity(envelope))))
            throw new CryptoError('Your identity keys do not match.');
        opened.length = 0;
        return {
            encryptionPrivateKey,
            signingKey,
            kemSecretKey: kem?.secretKey ?? null,
            mlDsaSecretKey: mlDsa?.secretKey ?? null,
        };
    } finally {
        wipe(opened);
    }
}

/* Proves the served public keys are this identity's own, as verifyOwnIdentity does, in any version. */
export async function proveOwnIdentity(
    root: Uint8Array<ArrayBuffer>,
    userId: string,
    envelope: AnyIdentityEnvelope,
) {
    wipe(
        Object.values(await openOwnIdentityKeys(root, userId, envelope)).filter(
            (key) => key !== null,
        ),
    );
}

/* The four public keys of one of the account's own identities; throws for version 1, which has not all of them. */
export const publicIdentityOf = (envelope: AnyIdentityEnvelope) =>
    envelope.version === 3 ? publicIdentityV3(envelope) : publicIdentity(envelope);

/*
 * The same identity under a new root, for a master key change. No key changes,
 * and neither does the key version, so the keys signature stays as it is.
 */
export async function rewrapIdentityV3(
    oldRoot: Uint8Array<ArrayBuffer>,
    newRoot: Uint8Array<ArrayBuffer>,
    userId: string,
    envelope: IdentityEnvelopeV3,
): Promise<IdentityEnvelopeV3> {
    const seeds = await openVerified(oldRoot, userId, envelope);
    try {
        return {
            ...(await wrapSeeds(newRoot, userId, envelope.keyVersion, seeds)),
            keysSignature: envelope.keysSignature,
        };
    } finally {
        wipe(Object.values(seeds));
    }
}

export const rewrapOwnIdentity = (
    oldRoot: Uint8Array<ArrayBuffer>,
    newRoot: Uint8Array<ArrayBuffer>,
    userId: string,
    envelope: AnyIdentityEnvelope,
): Promise<AnyIdentityEnvelope> =>
    envelope.version === 3
        ? rewrapIdentityV3(oldRoot, newRoot, userId, envelope)
        : rewrapIdentity(oldRoot, newRoot, userId, envelope);

/*
 * A version 1 identity taken to version 2, as `upgradeIdentity` does, but with
 * the missing seeds made from the ones it has instead of at random: two devices
 * that do it at once make one identity, and so one version 3 after it.
 */
export async function completeIdentity(
    root: Uint8Array<ArrayBuffer>,
    userId: string,
    envelope: IdentityEnvelopeV1,
): Promise<IdentityEnvelopeV2> {
    if (
        envelope.version !== 1 ||
        !Number.isSafeInteger(envelope.keyVersion) ||
        envelope.keyVersion < 1
    )
        throw new CryptoError('This identity is already upgraded.');
    const { keyVersion } = envelope;
    const salt = decode(envelope.wrappingSalt, 32);
    const { encryption, signing } = await openClassical(root, userId, envelope);
    const secrets: Uint8Array[] = [encryption, signing];
    try {
        let kemSeed: Uint8Array | undefined;
        if (envelope.kem) {
            kemSeed = await openHalf(
                root,
                salt,
                userId,
                keyVersion,
                'kem-seed-wrap',
                seedOf(envelope.kem),
            );
            secrets.push(kemSeed);
        }
        const made = await missingSeeds(userId, { encryption, signing, kem: kemSeed });
        secrets.push(made.kem, made.mlDsa);
        const wrap = (purpose: Parameters<typeof wrapHalf>[4], half: Uint8Array) =>
            wrapHalf(root, salt, userId, keyVersion, purpose, half);
        const unsigned: Omit<IdentityEnvelopeV2, 'keysSignature'> = {
            version: 2,
            keyVersion,
            wrappingSalt: envelope.wrappingSalt,
            encryptionPublicKey: envelope.encryptionPublicKey,
            encryptionPrivateKeyNonce: envelope.encryptionPrivateKeyNonce,
            encryptedEncryptionPrivateKey: envelope.encryptedEncryptionPrivateKey,
            signingPublicKey: envelope.signingPublicKey,
            signingSeedNonce: envelope.signingSeedNonce,
            encryptedSigningSeed: envelope.encryptedSigningSeed,
            kem: envelope.kem
                ? {
                      publicKey: envelope.kem.publicKey,
                      seedNonce: envelope.kem.seedNonce,
                      encryptedSeed: envelope.kem.encryptedSeed,
                  }
                : wrappedSeed(await wrap('kem-seed-wrap', made.kem)),
            mlDsa: wrappedSeed(await wrap('ml-dsa-seed-wrap', made.mlDsa)),
        };
        const keys = await signingKeysOf({ signing, mlDsa: made.mlDsa }, mlDsaKeypair);
        secrets.push(keys.signingKey, keys.mlDsaSecretKey);
        const message = await keysStatement({
            userId,
            keyVersion,
            encryptionPublicKey: unsigned.encryptionPublicKey,
            signingPublicKey: unsigned.signingPublicKey,
            mlDsaPublicKey: unsigned.mlDsa.publicKey,
            kemPublicKey: unsigned.kem.publicKey,
        });
        const identity = { ...unsigned, keysSignature: encode(await signHybrid(message, keys)) };
        // Opened again before it is used, as every identity made here is.
        wipe(Object.values(await openSeeds(root, userId, identity)));
        return identity;
    } finally {
        wipe(secrets);
    }
}

/*
 * The upgrade of a version 2 identity: the version 3 one, at the next key
 * version, and the link that lets contacts follow it. Every old half opens and
 * the old keys statement holds before anything vouches for them. Two devices
 * make the same keys; only the wrapping and the signatures differ.
 */
export async function upgradeToV3(
    root: Uint8Array<ArrayBuffer>,
    userId: string,
    envelope: IdentityEnvelopeV2,
): Promise<{ identity: IdentityEnvelopeV3; link: UpgradeLink }> {
    const current = publicIdentity(envelope);
    if (!(await verifyIdentityKeys(userId, current)))
        throw new CryptoError('Identity keys do not match.');
    const old = await openSeeds(root, userId, envelope);
    const secrets: Uint8Array[] = Object.values(old);
    try {
        const seeds = await upgradeSeeds(userId, old);
        for (const seed of Object.values(seeds)) secrets.push(seed);
        const identity = await sealSeeds(root, userId, current.keyVersion + 1, seeds);
        const fields = {
            oldKeyVersion: current.keyVersion,
            newKeyVersion: identity.keyVersion,
            signingPublicKey: current.signingPublicKey,
            oldEncryptionPublicKey: current.encryptionPublicKey,
            oldMlDsaPublicKey: current.mlDsaPublicKey,
            newEncryptionPublicKey: identity.encryptionPublicKey,
            newMlDsaPublicKey: identity.mlDsa.publicKey,
            newKemPublicKey: identity.kem.publicKey,
        };
        const oldKeys = await signingKeysOf(old, mlDsaKeypair);
        const newMlDsaSecretKey = mlDsa87Keypair(seeds.mlDsa).secretKey;
        secrets.push(oldKeys.signingKey, oldKeys.mlDsaSecretKey, newMlDsaSecretKey);
        const signature = await signUpgrade(await upgradeStatement({ ...fields, userId }), {
            signingKey: oldKeys.signingKey,
            oldMlDsaSecretKey: oldKeys.mlDsaSecretKey,
            newMlDsaSecretKey,
        });
        return { identity, link: { ...fields, signature: encode(signature) } };
    } finally {
        wipe(secrets);
    }
}

/*
 * Whether two upgrades are one: the same keys, whatever the signatures. ML-DSA
 * signs the same thing differently each time, so two devices never send the
 * same bytes.
 */
export function sameUpgrade(one: UpgradeLink, other: UpgradeLink) {
    return (
        one.oldKeyVersion === other.oldKeyVersion &&
        one.newKeyVersion === other.newKeyVersion &&
        one.signingPublicKey === other.signingPublicKey &&
        one.oldEncryptionPublicKey === other.oldEncryptionPublicKey &&
        one.oldMlDsaPublicKey === other.oldMlDsaPublicKey &&
        one.newEncryptionPublicKey === other.newEncryptionPublicKey &&
        one.newMlDsaPublicKey === other.newMlDsaPublicKey &&
        one.newKemPublicKey === other.newKemPublicKey
    );
}

/*
 * Whether an upgrade holds under `signer`, the keys the reader already trusts
 * for the old identity, and under the new ML-DSA key it names. The old keys it
 * names must be the signer's: a link says whose it is, and nobody else's keys
 * may stand in it.
 */
export async function verifyUpgradeLink(
    userId: string,
    link: UpgradeLink,
    signer: { signingPublicKey: string; mlDsaPublicKey: string },
) {
    try {
        if (
            link.signingPublicKey !== signer.signingPublicKey ||
            link.oldMlDsaPublicKey !== signer.mlDsaPublicKey
        )
            return false;
        return await verifyUpgradeSignature(
            await upgradeStatement({ ...link, userId }),
            decode(link.signature, SIZES.identity[3].upgrade),
            {
                signingPublicKey: decode(signer.signingPublicKey, 32),
                oldMlDsaPublicKey: decode(signer.mlDsaPublicKey, SIZES.mlDsa[65].publicKey),
                newMlDsaPublicKey: decode(link.newMlDsaPublicKey, SIZES.mlDsa[87].publicKey),
            },
        );
    } catch {
        return false;
    }
}

/*
 * A version 3 identity replaced by one with fresh random keys, and the link
 * both sign. Nothing is installed until the server takes it.
 */
export async function replaceIdentityV3(
    root: Uint8Array<ArrayBuffer>,
    userId: string,
    current: IdentityEnvelopeV3,
): Promise<{ identity: IdentityEnvelopeV3; link: ReplacementLink }> {
    const old = await openIdentityV3(root, userId, current);
    const secrets: Uint8Array[] = Object.values(old);
    try {
        const identity = await createIdentityV3(root, userId, current.keyVersion + 1);
        const next = await openIdentityV3(root, userId, identity);
        secrets.push(...Object.values(next));
        const fields = {
            oldKeyVersion: current.keyVersion,
            newKeyVersion: identity.keyVersion,
            oldEncryptionPublicKey: current.encryptionPublicKey,
            oldSigningPublicKey: current.signingPublicKey,
            oldMlDsaPublicKey: current.mlDsa.publicKey,
            newEncryptionPublicKey: identity.encryptionPublicKey,
            newSigningPublicKey: identity.signingPublicKey,
            newMlDsaPublicKey: identity.mlDsa.publicKey,
            newKemPublicKey: identity.kem.publicKey,
        };
        const message = await replacementStatement({ ...fields, userId });
        const signature = new Uint8Array(SIZES.identity[3].replacement);
        signature.set(await signHybridV3(message, old));
        signature.set(await signHybridV3(message, next), HYBRID_BYTES);
        return { identity, link: { ...fields, signature: encode(signature) } };
    } finally {
        wipe(secrets);
    }
}

/* Whether a replacement holds: signed by `signer`, the keys already trusted, and by the new keys it names. */
export async function verifyReplacementLink(
    userId: string,
    link: ReplacementLink,
    signer: { signingPublicKey: string; mlDsaPublicKey: string },
) {
    try {
        if (
            link.oldSigningPublicKey !== signer.signingPublicKey ||
            link.oldMlDsaPublicKey !== signer.mlDsaPublicKey
        )
            return false;
        const message = await replacementStatement({ ...link, userId });
        const signature = decode(link.signature, SIZES.identity[3].replacement);
        const under = (signing: string, mlDsa: string) => ({
            signingPublicKey: decode(signing, 32),
            mlDsaPublicKey: decode(mlDsa, SIZES.mlDsa[87].publicKey),
        });
        return (
            (await verifyHybridV3(
                message,
                signature.subarray(0, HYBRID_BYTES),
                under(signer.signingPublicKey, signer.mlDsaPublicKey),
            )) &&
            (await verifyHybridV3(
                message,
                signature.subarray(HYBRID_BYTES),
                under(link.newSigningPublicKey, link.newMlDsaPublicKey),
            ))
        );
    } catch {
        return false;
    }
}

/* An account's replaced keys and the ones after them, as the server keeps them. */
export type StoredLink = {
    oldKeyVersion: number;
    newKeyVersion: number;
    oldEncryptionPublicKey: Uint8Array;
    oldSigningPublicKey: Uint8Array;
    /* Null on either side of a link from before the hybrid identity. */
    oldMlDsaPublicKey: Uint8Array | null;
    newEncryptionPublicKey: Uint8Array;
    newSigningPublicKey: Uint8Array;
    newMlDsaPublicKey: Uint8Array | null;
    newKemPublicKey: Uint8Array;
    signature: Uint8Array;
    consent: Uint8Array | null;
};
/* What the server serves of a link. */
export type ServedLink =
    | (Omit<SuccessionLink, 'consent'> & { consent: string | null })
    | Exclude<IdentityLink, { kind: 'succession' }>;
/*
 * A link as it is served, as many as one: only hybrid ones, because a chain
 * through a link signed with Ed25519 alone is not followed anywhere, and the gap
 * shows as the changed-key warning. A succession between version 2 keys has no
 * `kind`, as it always had none.
 */
export function encodeLink(link: StoredLink): ServedLink[] {
    if (!link.oldMlDsaPublicKey || !link.newMlDsaPublicKey) return [];
    if (link.signature.length === SIZES.identity[3].upgrade)
        return [
            {
                kind: 'upgrade',
                oldKeyVersion: link.oldKeyVersion,
                newKeyVersion: link.newKeyVersion,
                signingPublicKey: encode(link.oldSigningPublicKey),
                oldEncryptionPublicKey: encode(link.oldEncryptionPublicKey),
                oldMlDsaPublicKey: encode(link.oldMlDsaPublicKey),
                newEncryptionPublicKey: encode(link.newEncryptionPublicKey),
                newMlDsaPublicKey: encode(link.newMlDsaPublicKey),
                newKemPublicKey: encode(link.newKemPublicKey),
                signature: encode(link.signature),
            },
        ];
    const succession = {
        oldKeyVersion: link.oldKeyVersion,
        newKeyVersion: link.newKeyVersion,
        oldEncryptionPublicKey: encode(link.oldEncryptionPublicKey),
        oldSigningPublicKey: encode(link.oldSigningPublicKey),
        oldMlDsaPublicKey: encode(link.oldMlDsaPublicKey),
        newEncryptionPublicKey: encode(link.newEncryptionPublicKey),
        newSigningPublicKey: encode(link.newSigningPublicKey),
        newMlDsaPublicKey: encode(link.newMlDsaPublicKey),
        newKemPublicKey: encode(link.newKemPublicKey),
        signature: encode(link.signature),
    };
    return link.signature.length === SIZES.identity[3].replacement
        ? [{ kind: 'replacement', ...succession }]
        : // The successor's consent, which the group walk asks of links from a member's first keys;
          // null on links made without it.
          [{ ...succession, consent: link.consent ? encode(link.consent) : null }];
}

export { linkEnds };

/* What a pin keeps of an ML-DSA key; null for what isn't one, so a malformed link is passed over like any other. */
async function digestOf(publicKey: string) {
    try {
        return await keyDigest(decode(publicKey));
    } catch {
        return null;
    }
}

/* Whether a link of any kind holds under `signer`, the keys before it. */
export function verifyLink(
    userId: string,
    link: MemberLink,
    signer: { signingPublicKey: string; mlDsaPublicKey: string },
) {
    if (link.kind === 'upgrade') return verifyUpgradeLink(userId, link, signer);
    if (link.kind === 'replacement') return verifyReplacementLink(userId, link, signer);
    return verifySuccessionLink(userId, link, signer);
}

/*
 * Whether `links` carry a contact from the keys pinned to the keys served, and
 * how. The rules are verifySuccessionChain's, with an upgrade and replacements
 * after it: start at the pin, each link signed by the keys the one before it
 * ended in, no gap, nothing after the end, and every key served is the last
 * link's. A chain that doesn't hold is null: the changed-key warning.
 *
 * `replaced` says that the person replaced their keys somewhere on the way,
 * which a reader is asked about. An upgrade alone is followed without a word.
 * Nothing but a new identity raises a version 3 identity's key version, so a
 * replacement starts at exactly the version before it, and the version served
 * must be the last link's own. Version 2's may have risen in between, and only
 * never falls.
 *
 * A link that can't be read refuses them all, wherever it stands
 * (readableLinks), as the phones do.
 *
 * A pin from before ML-DSA has no key to match here, and is null like any that
 * doesn't: firstSeenOfLegacy (trust/first-seen.ts) takes it along an upgrade.
 */
export async function followIdentityLinks(
    userId: string,
    pinned: PinnedKeys,
    served: ServedKeys,
    links: MemberLink[],
): Promise<{ replaced: boolean } | null> {
    if (!readableLinks(links)) return null;
    try {
        let start = 0;
        for (; start < links.length; start++) {
            const { old } = linkEnds(links[start]!);
            if (
                old.encryptionPublicKey === pinned.encryptionPublicKey &&
                old.signingPublicKey === pinned.signingPublicKey &&
                (await digestOf(old.mlDsaPublicKey)) === pinned.mlDsaPublicKeyHash
            )
                break;
        }
        const chain = links.slice(start);
        if (chain.length === 0) return null;
        let at: ReturnType<typeof linkEnds>['next'] = {
            ...linkEnds(chain[0]!).old,
            keyVersion: pinned.keyVersion ?? chain[0]!.oldKeyVersion,
            kemPublicKey: '',
        };
        for (const link of chain) {
            const { old, next } = linkEnds(link);
            if (
                link.oldKeyVersion < at.keyVersion ||
                (link.kind === 'replacement' && link.oldKeyVersion !== at.keyVersion) ||
                old.encryptionPublicKey !== at.encryptionPublicKey ||
                old.signingPublicKey !== at.signingPublicKey ||
                old.mlDsaPublicKey !== at.mlDsaPublicKey ||
                !(await verifyLink(userId, link, at))
            )
                return null;
            at = next;
        }
        const last = chain.at(-1)!.kind;
        const version3 = last === 'upgrade' || last === 'replacement';
        if (
            (version3
                ? served.keyVersion !== at.keyVersion
                : !(served.keyVersion >= at.keyVersion)) ||
            served.encryptionPublicKey !== at.encryptionPublicKey ||
            served.signingPublicKey !== at.signingPublicKey ||
            served.mlDsaPublicKey !== at.mlDsaPublicKey ||
            served.kemPublicKey !== at.kemPublicKey
        )
            return null;
        return { replaced: chain.some((link) => link.kind !== 'upgrade') };
    } catch {
        return null;
    }
}
