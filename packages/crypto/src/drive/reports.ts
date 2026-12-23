import sodium from 'libsodium-wrappers';
import { verifyServedIdentity } from '../account/identity-v3';
import { CryptoError } from '../primitives/errors';
import { hybridKey } from '../primitives/hybrid';
import { isMlDsa87PublicKey } from '../primitives/identity-signatures';
import { decode, encode } from '../primitives/keys';
import {
    KEM_CIPHERTEXT_BYTES,
    KEM_PUBLIC_KEY_BYTES,
    KEM_SECRET_KEY_BYTES,
    kemDecapsulate,
    kemEncapsulate,
} from '../primitives/pq';
import { SIZES } from '../primitives/sizes';
import { linkTitleKey } from './add-files';
import { openReportKeyV3, sealReportKeyV3 } from './reports-v3';

/*
 * A report hands an operator the key to what was reported, and nobody else:
 * the reporter's device seals the node key to each operator's identity, with
 * no account of the reporter's involved, and the report's context is bound in
 * by a digest carried inside the envelope that the opener checks. The server
 * stores the sealed bodies and, holding only public keys, can open none of
 * them. Three suites exist and are told apart by length:
 *
 * Suite 1 (112 bytes): a libsodium sealed box to the operator's X25519 key,
 * over the node key and the digest.
 *
 * Suite 2 (1224 bytes): hybrid. An ephemeral X25519 key agreed with the
 * operator's, and an ML-KEM-768 encapsulation to the operator's KEM key; the
 * body key is HKDF over both secrets, salted with the KEM ciphertext, and the
 * body is XChaCha20-Poly1305 over the node key and the digest with the suite 2
 * context as associated data. The envelope is the ephemeral public key, the
 * KEM ciphertext, the nonce, then the body. Suite 1 is still opened but no
 * longer made: an operator who has no KEM key yet is refused, not sealed to.
 *
 * Suite 3 (1704 bytes, reports-v3.ts): to an operator on version 3 keys.
 *
 * The page of an "add files" link is reported by itself (docs/editable-links-design.md 7): what is
 * sealed is the key of its title, which opens nothing else, under a label and an info of its own, so
 * that neither kind of report opens as the other. It never had suite 1.
 */

export const REPORT_KEY_BYTES = 32;
export const REPORT_ENVELOPE_BYTES = SIZES.report[1]; // ephemeral key, tag, key, digest
export const HYBRID_REPORT_ENVELOPE_BYTES = SIZES.report[2]; // ephemeral key, ciphertext, nonce, key, digest, tag

export type ReportSuite = 1 | 2;

export type ReportContext = {
    workspaceId: string;
    nodeId: string;
    keyEpoch: number;
    reportId: string;
    operatorUserId: string;
};
export type PageReportContext = {
    workspaceId: string;
    linkId: string;
    reportId: string;
    operatorUserId: string;
};
export type AnyReportContext = ReportContext | PageReportContext;
const keyInfo = (ctx: AnyReportContext) =>
    'linkId' in ctx ? 'hushos/drive/page-report-key/v2' : 'hushos/drive/report-key/v2';

/* The operator as the reporter sees them: the X25519 key, and the KEM key when they have one. */
export type OperatorKeys = {
    encryptionPublicKey: Uint8Array;
    kemPublicKey: Uint8Array | null;
};
/* The operator's own halves. */
export type OperatorSecrets = {
    publicKey: Uint8Array;
    privateKey: Uint8Array;
    kemSecretKey: Uint8Array | null;
};

/* The suite an envelope was sealed under, from its length; anything else is refused. */
export function reportSuite(envelope: Uint8Array): ReportSuite {
    if (envelope.length === REPORT_ENVELOPE_BYTES) return 1;
    if (envelope.length === HYBRID_REPORT_ENVELOPE_BYTES) return 2;
    throw new CryptoError('Invalid report envelope.');
}

export function reportContext(ctx: AnyReportContext, suite: ReportSuite = 1) {
    const about =
        'linkId' in ctx
            ? [
                  'hushos/drive/page-report',
                  suite,
                  ctx.workspaceId.toLowerCase(),
                  ctx.linkId.toLowerCase(),
              ]
            : [
                  'hushos/drive/report',
                  suite,
                  ctx.workspaceId.toLowerCase(),
                  ctx.nodeId.toLowerCase(),
                  ctx.keyEpoch,
              ];
    return new TextEncoder().encode(
        JSON.stringify([...about, ctx.reportId.toLowerCase(), ctx.operatorUserId.toLowerCase()]),
    );
}

async function contextDigest(ctx: AnyReportContext, suite: ReportSuite) {
    await sodium.ready;
    return sodium.crypto_generichash(
        32,
        reportContext(ctx, suite),
        null,
    ) as Uint8Array<ArrayBuffer>;
}

function pairKey(theirPublicKey: Uint8Array, myPrivateKey: Uint8Array) {
    if (theirPublicKey.length !== 32 || myPrivateKey.length !== 32)
        throw new CryptoError('Invalid operator key.');
    try {
        return sodium.crypto_box_beforenm(theirPublicKey, myPrivateKey) as Uint8Array<ArrayBuffer>;
    } catch {
        throw new CryptoError('Invalid operator key.');
    }
}

/*
 * A hybrid envelope's associated data: the report's context and the ephemeral
 * X25519 key the envelope carries, so another encoding of that key (one the
 * same DH output would answer to) cannot pass for the same envelope.
 */
function hybridReportData(ctx: AnyReportContext, ephemeralPublicKey: Uint8Array) {
    const context = reportContext(ctx, 2);
    const out = new Uint8Array(context.length + 32);
    out.set(context);
    out.set(ephemeralPublicKey, context.length);
    return out;
}

export async function sealReportKey(
    nodeKey: Uint8Array,
    operator: OperatorKeys,
    ctx: AnyReportContext,
) {
    await sodium.ready;
    if (nodeKey.length !== REPORT_KEY_BYTES) throw new CryptoError('Invalid node key.');
    if (operator.encryptionPublicKey.length !== 32) throw new CryptoError('Invalid operator key.');
    // Hybrid only: a classical seal of a node key is a harvest-now, decrypt-later target.
    if (!operator.kemPublicKey)
        throw new CryptoError(
            'An operator has no post-quantum key yet, so nothing was sealed. Ask them to sign in once.',
        );
    const suite: ReportSuite = 2;
    const plaintext = new Uint8Array(REPORT_KEY_BYTES + 32);
    plaintext.set(nodeKey);
    plaintext.set(await contextDigest(ctx, suite), REPORT_KEY_BYTES);
    try {
        if (operator.kemPublicKey.length !== KEM_PUBLIC_KEY_BYTES)
            throw new CryptoError('Invalid operator key.');
        const ephemeral = sodium.crypto_box_keypair();
        const pair = pairKey(operator.encryptionPublicKey, ephemeral.privateKey);
        ephemeral.privateKey.fill(0);
        try {
            const { ciphertext, sharedSecret } = kemEncapsulate(operator.kemPublicKey);
            const key = await hybridKey(pair, sharedSecret, ciphertext, keyInfo(ctx));
            sharedSecret.fill(0);
            try {
                const nonce = sodium.randombytes_buf(24);
                const body = sodium.crypto_aead_xchacha20poly1305_ietf_encrypt(
                    plaintext,
                    hybridReportData(ctx, ephemeral.publicKey),
                    null,
                    nonce,
                    key,
                );
                const envelope = new Uint8Array(HYBRID_REPORT_ENVELOPE_BYTES);
                envelope.set(ephemeral.publicKey);
                envelope.set(ciphertext, 32);
                envelope.set(nonce, 32 + KEM_CIPHERTEXT_BYTES);
                envelope.set(body, 32 + KEM_CIPHERTEXT_BYTES + 24);
                return envelope;
            } finally {
                key.fill(0);
            }
        } finally {
            pair.fill(0);
        }
    } finally {
        plaintext.fill(0);
    }
}

export async function openReportKey(
    envelope: Uint8Array,
    operator: OperatorSecrets,
    ctx: AnyReportContext,
) {
    await sodium.ready;
    const suite = reportSuite(envelope);
    if (suite === 1 && 'linkId' in ctx) throw new CryptoError('Invalid report envelope.');
    let plaintext: Uint8Array;
    if (suite === 1) {
        try {
            plaintext = sodium.crypto_box_seal_open(
                envelope,
                operator.publicKey,
                operator.privateKey,
            );
        } catch {
            throw new CryptoError('This report was not sealed to your operator key.');
        }
    } else {
        if (!operator.kemSecretKey || operator.kemSecretKey.length !== KEM_SECRET_KEY_BYTES)
            throw new CryptoError(
                'This report was sealed to a key this account does not hold yet. Unlock again and retry.',
            );
        const ciphertext = envelope.subarray(32, 32 + KEM_CIPHERTEXT_BYTES);
        const nonce = envelope.subarray(32 + KEM_CIPHERTEXT_BYTES, 32 + KEM_CIPHERTEXT_BYTES + 24);
        const body = envelope.subarray(32 + KEM_CIPHERTEXT_BYTES + 24);
        const pair = pairKey(envelope.subarray(0, 32), operator.privateKey);
        try {
            const sharedSecret = kemDecapsulate(ciphertext, operator.kemSecretKey);
            const key = await hybridKey(pair, sharedSecret, ciphertext, keyInfo(ctx));
            sharedSecret.fill(0);
            try {
                plaintext = sodium.crypto_aead_xchacha20poly1305_ietf_decrypt(
                    null,
                    body,
                    hybridReportData(ctx, envelope.subarray(0, 32)),
                    nonce,
                    key,
                );
            } catch {
                throw new CryptoError('This report was not sealed to your operator key.');
            } finally {
                key.fill(0);
            }
        } finally {
            pair.fill(0);
        }
    }
    try {
        const digest = await contextDigest(ctx, suite);
        if (!sodium.memcmp(plaintext.subarray(REPORT_KEY_BYTES), digest))
            throw new CryptoError('This report envelope belongs to a different report.');
        return plaintext.slice(0, REPORT_KEY_BYTES) as Uint8Array<ArrayBuffer>;
    } finally {
        plaintext.fill(0);
    }
}

/*
 * A report opened with the first of the operator's own identities it was sealed to, the present one
 * first: a report filed before their upgrade is sealed to the keys from before it.
 */
export async function openReportWithAny(
    envelope: Uint8Array,
    operators: readonly (OperatorSecrets & { keyVersion: number })[],
    ctx: AnyReportContext,
) {
    let failure: unknown;
    for (const operator of operators)
        try {
            if (envelope.length !== SIZES.reportV3)
                return await openReportKey(envelope, operator, ctx);
            const { privateKey, kemSecretKey, keyVersion } = operator;
            if (kemSecretKey)
                return await openReportKeyV3(
                    envelope,
                    { privateKey, kemSecretKey, keyVersion },
                    ctx,
                );
        } catch (error) {
            failure ??= error;
        }
    throw failure ?? new CryptoError('This report was not sealed to your operator key.');
}

/*
 * An operator's identity as the server serves it. The KEM key of a version 2 or 3 identity is used
 * once its keys statement holds. A version 1 identity (an operator who has not signed in since that
 * upgrade) has no statement, and its served KEM key is used as served: operator keys come from the
 * server and are pinned by nobody, so its old Ed25519 binding never protected against the server
 * either (the reports dialog says so).
 */
export type ServedOperator = {
    userId: string;
    keyVersion: number;
    encryptionPublicKey: string;
    signingPublicKey: string;
    mlDsaPublicKey: string | null;
    kemPublicKey: string | null;
    keysSignature: string | null;
};

/*
 * A report's key in the one form the server takes for this operator: suite 3 to version 3 keys
 * (docs/identity-v3-design.md 3), and suite 2 to anybody else.
 */
async function sealToOperator(key: Uint8Array, operator: ServedOperator, ctx: AnyReportContext) {
    const { mlDsaPublicKey, kemPublicKey, keysSignature } = operator;
    if (mlDsaPublicKey && kemPublicKey && keysSignature) {
        const identity = { ...operator, mlDsaPublicKey, kemPublicKey, keysSignature };
        if (isMlDsa87PublicKey(mlDsaPublicKey)) return sealReportKeyV3(key, identity, ctx);
        if (!(await verifyServedIdentity(operator.userId, identity)))
            throw new CryptoError("An operator's key does not match their identity.");
    }
    return sealReportKey(
        key,
        {
            encryptionPublicKey: decode(operator.encryptionPublicKey, 32),
            kemPublicKey: kemPublicKey ? decode(kemPublicKey, KEM_PUBLIC_KEY_BYTES) : null,
        },
        ctx,
    );
}

/* A report's key, sealed to each of these operators. */
export async function sealToOperators(
    key: Uint8Array,
    operators: readonly ServedOperator[],
    ctx: Omit<ReportContext, 'operatorUserId'> | Omit<PageReportContext, 'operatorUserId'>,
) {
    const envelopes: { userId: string; keyEnvelope: string }[] = [];
    for (const operator of operators) {
        const to = { ...ctx, operatorUserId: operator.userId };
        const envelope = await sealToOperator(key, operator, to);
        envelopes.push({ userId: operator.userId, keyEnvelope: encode(envelope) });
    }
    return envelopes;
}

/* The reporter's side for a page: whoever opened the link has the key its title follows from. */
export async function sealPageReport(
    linkKey: Uint8Array,
    operators: readonly ServedOperator[],
    ctx: Omit<PageReportContext, 'operatorUserId'>,
) {
    const key = await linkTitleKey(linkKey, ctx.linkId);
    try {
        return await sealToOperators(key, operators, ctx);
    } finally {
        key.fill(0);
    }
}
