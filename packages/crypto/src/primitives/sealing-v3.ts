import sodium from 'libsodium-wrappers';
import { decryptKey, encryptKey } from './aead';
import { CryptoError } from './errors';
import { copyOf } from './keys';
import { hybridKeyWithSalt } from './hybrid';
import { kemDecapsulate, kemEncapsulate } from './pq';
import { kem1024Decapsulate, kem1024Encapsulate } from './pq-v3';
import {
    digest,
    signHybrid,
    statement,
    verifyHybrid,
    type HybridPublicKey,
    type HybridSigningKey,
} from './signatures';
import { signHybridV3, verifyHybridV3 } from './signatures-v3';
import { hybridSealLength, SIZES } from './sizes';

/*
 * How a key is sealed when the sender or the recipient is on identity version 3
 * (docs/identity-v3-design.md 3). The construction is sealing.ts's: a fresh X25519 key agreed with the
 * recipient's, an ML-KEM encapsulation beside it, HKDF over both secrets salted
 * with a digest of the ciphertext and both X25519 keys, and the sealer's hybrid
 * signature over everything before it. Three things differ:
 *
 * - Either of the two may still be on version 2. The sealer's key decides the
 *   signature and the recipient's the KEM; the envelope's length says which, and
 *   the statement names both. Two people on version 2 have suite 4.
 * - One list of fields is both the associated data and, with the digest of the
 *   sealed bytes, what is signed. It names both people's key versions.
 *
 * Internal, like sealing.ts: nothing outside the package seals under fields of
 * its own choosing.
 */

const X25519 = 32;
const NONCE = 24;

export type SealKem = 'ml-kem-1024' | 'ml-kem-768';
export type SealSigner = 'ml-dsa-87' | 'ml-dsa-65';
const KEMS = {
    'ml-kem-1024': {
        sizes: SIZES.mlKem[1024],
        encapsulate: kem1024Encapsulate,
        decapsulate: kem1024Decapsulate,
    },
    'ml-kem-768': {
        sizes: SIZES.mlKem[768],
        encapsulate: kemEncapsulate,
        decapsulate: kemDecapsulate,
    },
} as const;
const SIGNERS = {
    'ml-dsa-87': {
        keys: SIZES.mlDsa[87],
        length: SIZES.identity[3].hybridSignature,
        sign: signHybridV3,
        verify: verifyHybridV3,
    },
    'ml-dsa-65': {
        keys: SIZES.mlDsa[65],
        length: SIZES.identity[2].hybridSignature,
        sign: signHybrid,
        verify: verifyHybrid,
    },
} as const;
const PAIRS = [
    { signer: 'ml-dsa-87', kem: 'ml-kem-1024' },
    { signer: 'ml-dsa-87', kem: 'ml-kem-768' },
    { signer: 'ml-dsa-65', kem: 'ml-kem-1024' },
] as const;

/* The recipient as the sealer checked them: both keys of one identity, version 3's or version 2's. */
export type SealRecipient = { encryptionPublicKey: Uint8Array; kemPublicKey: Uint8Array };
/* The recipient's own halves, of the identity the envelope was sealed to. */
export type SealOpener = { privateKey: Uint8Array; kemSecretKey: Uint8Array };

export type SealKindV3 = {
    /* The HKDF `info`: a kind's own. */
    info: string;
    /* The kind's domain, version and context, with what the envelope is signed and sealed with. */
    fields: (signer: SealSigner, kem: SealKem) => unknown[];
    invalid: string;
    unsigned: string;
};

function sealLength(pair: (typeof PAIRS)[number], payloadBytes: number) {
    return hybridSealLength(KEMS[pair.kem].sizes, payloadBytes, SIGNERS[pair.signer].length);
}

/* Raw X25519, refusing a low-order key whose agreement is all zeros. */
export function agreeX25519(privateKey: Uint8Array, publicKey: Uint8Array) {
    if (privateKey.length !== X25519 || publicKey.length !== X25519)
        throw new CryptoError('Invalid identity key.');
    try {
        return sodium.crypto_scalarmult(privateKey, publicKey) as Uint8Array<ArrayBuffer>;
    } catch {
        throw new CryptoError('Invalid identity key.');
    }
}

/* salt = SHA-256(kemCiphertext || ephemeralPublicKey || recipientPublicKey) */
export async function sealBodyKey(
    dh: Uint8Array,
    kemSecret: Uint8Array,
    kemCiphertext: Uint8Array,
    ephemeralPublicKey: Uint8Array,
    recipientPublicKey: Uint8Array,
    info: string,
) {
    const transcript = new Uint8Array(kemCiphertext.length + 2 * X25519);
    transcript.set(kemCiphertext);
    transcript.set(ephemeralPublicKey, kemCiphertext.length);
    transcript.set(recipientPublicKey, kemCiphertext.length + X25519);
    const salt = new Uint8Array(await crypto.subtle.digest('SHA-256', transcript));
    return hybridKeyWithSalt(dh, kemSecret, salt, info);
}

export async function sealV3(
    payload: Uint8Array,
    recipient: SealRecipient,
    sealer: HybridSigningKey,
    kind: SealKindV3,
) {
    await sodium.ready;
    const pair = PAIRS.find(
        (at) =>
            KEMS[at.kem].sizes.publicKey === recipient.kemPublicKey.length &&
            SIGNERS[at.signer].keys.secretKey === sealer.mlDsaSecretKey.length,
    );
    if (!pair) throw new CryptoError('Invalid identity key.');
    const kem = KEMS[pair.kem];
    const signer = SIGNERS[pair.signer];
    const fields = kind.fields(pair.signer, pair.kem);
    const ephemeral = sodium.crypto_box_keypair();
    let dh: Uint8Array | undefined;
    let sharedSecret: Uint8Array | undefined;
    let key: Uint8Array | undefined;
    try {
        dh = agreeX25519(ephemeral.privateKey, recipient.encryptionPublicKey);
        const made = kem.encapsulate(recipient.kemPublicKey);
        sharedSecret = made.sharedSecret;
        key = await sealBodyKey(
            dh,
            sharedSecret,
            made.ciphertext,
            ephemeral.publicKey,
            recipient.encryptionPublicKey,
            kind.info,
        );
        const nonce = crypto.getRandomValues(new Uint8Array(NONCE));
        const body = await encryptKey(payload, key, nonce, statement(fields));
        const envelope = new Uint8Array(sealLength(pair, payload.length));
        const signed = envelope.length - signer.length;
        envelope.set(ephemeral.publicKey);
        envelope.set(made.ciphertext, X25519);
        envelope.set(nonce, X25519 + kem.sizes.ciphertext);
        envelope.set(body, X25519 + kem.sizes.ciphertext + NONCE);
        const message = statement([...fields, await digest(envelope.subarray(0, signed))]);
        envelope.set(await signer.sign(message, sealer), signed);
        return envelope;
    } finally {
        ephemeral.privateKey.fill(0);
        dh?.fill(0);
        sharedSecret?.fill(0);
        key?.fill(0);
    }
}

/* What the sealer signs of an envelope of that pair: its fields, and the digest of everything before the signature. */
async function signedMessage(
    envelope: Uint8Array,
    pair: (typeof PAIRS)[number],
    kind: Pick<SealKindV3, 'fields'>,
) {
    const signed = envelope.length - SIGNERS[pair.signer].length;
    return statement([
        ...kind.fields(pair.signer, pair.kem),
        await digest(envelope.subarray(0, signed)),
    ]);
}

/*
 * The server's half of openV3: whether an envelope has the form these two people's keys ask for, and is
 * signed by the sealer. False for two people on identity version 2, whose seals are suite 4's.
 */
export async function sealedByV3(
    envelope: Uint8Array,
    payloadBytes: number,
    sealer: HybridPublicKey,
    recipientKemBytes: number,
    kind: Pick<SealKindV3, 'fields'>,
) {
    const pair = PAIRS.find(
        (at) =>
            KEMS[at.kem].sizes.publicKey === recipientKemBytes &&
            SIGNERS[at.signer].keys.publicKey === sealer.mlDsaPublicKey.length,
    );
    if (!pair || envelope.length !== sealLength(pair, payloadBytes)) return false;
    const { length, verify } = SIGNERS[pair.signer];
    return verify(
        await signedMessage(envelope, pair, kind),
        envelope.subarray(envelope.length - length),
        sealer,
    );
}

/*
 * The payload, of exactly `payloadBytes`, and only once both halves of the
 * signature hold under one of `sealers`, keys the reader already trusts for the
 * person who sealed it (a member's earlier keys among them). Nothing is
 * decapsulated before.
 */
export async function openV3(
    served: Uint8Array,
    payloadBytes: number,
    sealers: readonly HybridPublicKey[],
    opener: SealOpener,
    kind: SealKindV3,
) {
    const envelope = copyOf(served);
    await sodium.ready;
    const pair = PAIRS.find((at) => sealLength(at, payloadBytes) === envelope.length);
    if (!pair) throw new CryptoError(kind.invalid);
    const signer = SIGNERS[pair.signer];
    const signed = envelope.length - signer.length;
    const message = await signedMessage(envelope, pair, kind);
    let holds = false;
    for (const sealer of sealers)
        // Keys of the other set are another identity's, or an earlier one's: they can't have signed this.
        if (
            sealer.mlDsaPublicKey.length === signer.keys.publicKey &&
            (await signer.verify(message, envelope.subarray(signed), sealer))
        ) {
            holds = true;
            break;
        }
    if (!holds) throw new CryptoError(kind.unsigned);
    return openSealedV3(envelope, pair, opener, kind);
}

/*
 * As openV3, with nobody's signature asked: openHybridKnown of ./sealing, for these envelopes. Only for a
 * payload the caller can tell is the right one by itself. Anything else that opens is wiped and refused.
 */
export async function openV3Known(
    envelope: Uint8Array,
    payloadBytes: number,
    opener: SealOpener,
    kind: SealKindV3,
    known: { isRight: (payload: Uint8Array) => Promise<boolean>; wrong: string },
) {
    await sodium.ready;
    const pair = PAIRS.find((at) => sealLength(at, payloadBytes) === envelope.length);
    if (!pair) throw new CryptoError(kind.invalid);
    const payload = await openSealedV3(envelope, pair, opener, kind);
    let right = false;
    try {
        right = await known.isRight(payload);
    } finally {
        if (!right) payload.fill(0);
    }
    if (!right) throw new CryptoError(known.wrong);
    return payload;
}

/* The payload of an envelope of that pair's length: its signature is its callers' to answer for. */
async function openSealedV3(
    envelope: Uint8Array,
    pair: (typeof PAIRS)[number],
    opener: SealOpener,
    kind: SealKindV3,
) {
    const kem = KEMS[pair.kem];
    const signed = envelope.length - SIGNERS[pair.signer].length;
    const ephemeralPublicKey = envelope.subarray(0, X25519);
    const ciphertext = envelope.subarray(X25519, X25519 + kem.sizes.ciphertext);
    const nonce = envelope.subarray(
        X25519 + kem.sizes.ciphertext,
        X25519 + kem.sizes.ciphertext + NONCE,
    );
    let dh: Uint8Array | undefined;
    let sharedSecret: Uint8Array | undefined;
    let key: Uint8Array | undefined;
    try {
        dh = agreeX25519(opener.privateKey, ephemeralPublicKey);
        // The other identity version's key has another length, and is refused here.
        sharedSecret = kem.decapsulate(ciphertext, opener.kemSecretKey);
        key = await sealBodyKey(
            dh,
            sharedSecret,
            ciphertext,
            ephemeralPublicKey,
            sodium.crypto_scalarmult_base(opener.privateKey),
            kind.info,
        );
        return (await decryptKey(
            envelope.subarray(X25519 + kem.sizes.ciphertext + NONCE, signed),
            key,
            nonce,
            statement(kind.fields(pair.signer, pair.kem)),
        )) as Uint8Array<ArrayBuffer>;
    } finally {
        dh?.fill(0);
        sharedSecret?.fill(0);
        key?.fill(0);
    }
}

/*
 * A 32-byte key sealed by somebody without an account, whom it doesn't name:
 * the same agreement, always with ML-KEM-1024, and no signature. A reader learns
 * from it only that the sealer knew the fields. The payload is the key and the
 * SHA-256 of the fields, so an envelope is bound to its context by its content
 * too, and not by the associated data alone. A report is one
 * (drive/reports-v3.ts), and a file sent through a link is another
 * (drive/add-files.ts).
 */
export type AnonymousKind = {
    /* The HKDF `info`: a kind's own. */
    info: string;
    /* The kind's domain, version, "ml-kem-1024" and context, as one encoded statement. */
    fields: Uint8Array<ArrayBuffer>;
    /* What a reader is told for another length, and for a seal made in another context. */
    invalid: string;
    other: string;
};
const ANONYMOUS_KEM = KEMS['ml-kem-1024'];
const ANONYMOUS_KEY = 32;

async function anonymousDigest(kind: AnonymousKind) {
    return new Uint8Array(await crypto.subtle.digest('SHA-256', kind.fields));
}

export async function sealAnonymousV3(
    sealedKey: Uint8Array,
    recipient: SealRecipient,
    kind: AnonymousKind,
) {
    await sodium.ready;
    if (sealedKey.length !== ANONYMOUS_KEY) throw new CryptoError(kind.invalid);
    const { ciphertext: kemLength } = ANONYMOUS_KEM.sizes;
    const payload = new Uint8Array(2 * ANONYMOUS_KEY);
    const ephemeral = sodium.crypto_box_keypair();
    let dh: Uint8Array | undefined;
    let sharedSecret: Uint8Array | undefined;
    let key: Uint8Array | undefined;
    try {
        payload.set(sealedKey);
        payload.set(await anonymousDigest(kind), ANONYMOUS_KEY);
        dh = agreeX25519(ephemeral.privateKey, recipient.encryptionPublicKey);
        const made = ANONYMOUS_KEM.encapsulate(recipient.kemPublicKey);
        sharedSecret = made.sharedSecret;
        key = await sealBodyKey(
            dh,
            sharedSecret,
            made.ciphertext,
            ephemeral.publicKey,
            recipient.encryptionPublicKey,
            kind.info,
        );
        const nonce = crypto.getRandomValues(new Uint8Array(NONCE));
        const envelope = new Uint8Array(SIZES.reportV3);
        envelope.set(ephemeral.publicKey);
        envelope.set(made.ciphertext, X25519);
        envelope.set(nonce, X25519 + kemLength);
        envelope.set(
            await encryptKey(payload, key, nonce, kind.fields),
            X25519 + kemLength + NONCE,
        );
        return envelope;
    } finally {
        payload.fill(0);
        ephemeral.privateKey.fill(0);
        dh?.fill(0);
        sharedSecret?.fill(0);
        key?.fill(0);
    }
}

export async function openAnonymousV3(
    envelope: Uint8Array,
    opener: SealOpener,
    kind: AnonymousKind,
) {
    await sodium.ready;
    if (envelope.length !== SIZES.reportV3) throw new CryptoError(kind.invalid);
    const { ciphertext: kemLength } = ANONYMOUS_KEM.sizes;
    const ephemeralPublicKey = envelope.subarray(0, X25519);
    const ciphertext = envelope.subarray(X25519, X25519 + kemLength);
    let dh: Uint8Array | undefined;
    let sharedSecret: Uint8Array | undefined;
    let key: Uint8Array | undefined;
    let payload: Uint8Array | undefined;
    try {
        try {
            dh = agreeX25519(opener.privateKey, ephemeralPublicKey);
        } catch {
            // The point is the envelope's, by whoever made it, and never the opener's own key's fault.
            throw new CryptoError(kind.invalid);
        }
        sharedSecret = ANONYMOUS_KEM.decapsulate(ciphertext, opener.kemSecretKey);
        key = await sealBodyKey(
            dh,
            sharedSecret,
            ciphertext,
            ephemeralPublicKey,
            sodium.crypto_scalarmult_base(opener.privateKey),
            kind.info,
        );
        payload = await decryptKey(
            envelope.subarray(X25519 + kemLength + NONCE),
            key,
            envelope.subarray(X25519 + kemLength, X25519 + kemLength + NONCE),
            kind.fields,
        );
        if (!sodium.memcmp(payload.subarray(ANONYMOUS_KEY), await anonymousDigest(kind)))
            throw new CryptoError(kind.other);
        return payload.slice(0, ANONYMOUS_KEY) as Uint8Array<ArrayBuffer>;
    } finally {
        payload?.fill(0);
        dh?.fill(0);
        sharedSecret?.fill(0);
        key?.fill(0);
    }
}
