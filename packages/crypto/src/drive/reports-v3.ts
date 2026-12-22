import sodium from 'libsodium-wrappers';
import { decryptKey, encryptKey } from '../primitives/aead';
import { CryptoError } from '../primitives/errors';
import { kem1024Decapsulate, kem1024Encapsulate } from '../primitives/pq-v3';
import {
    agreeX25519,
    sealBodyKey,
    type SealOpener,
    type SealRecipient,
} from '../primitives/sealing-v3';
import { count, statement, text } from '../primitives/signatures';
import { SIZES } from '../primitives/sizes';
import type { ReportContext } from './reports';

/*
 * Report suite 3 (docs/identity-v3-design.md 3): the node key sealed to an
 * operator on version 3, unsigned like suite 2, because a reporter needs no
 * account. An operator still on version 2 gets suite 2 as before: sealed with
 * ML-KEM-768, suite 3 would have suite 2's length, and the length is what tells
 * them apart.
 */
export type ReportContextV3 = ReportContext & { operatorKeyVersion: number };

const INFO = 'hushos/drive/report-key/v3';
const CIPHERTEXT = SIZES.mlKem[1024].ciphertext;
const LENGTH = SIZES.reportV3;

/* ["hushos/drive/report",3,"ml-kem-1024",workspaceId,nodeId,keyEpoch,reportId,operatorUserId,operatorKeyVersion] */
function reportFields(ctx: ReportContextV3) {
    return statement([
        'hushos/drive/report',
        3,
        'ml-kem-1024',
        text(ctx.workspaceId, 'workspace id'),
        text(ctx.nodeId, 'node id'),
        count(ctx.keyEpoch, 'key epoch'),
        text(ctx.reportId, 'report id'),
        text(ctx.operatorUserId, 'user id'),
        count(ctx.operatorKeyVersion, 'key version'),
    ]);
}

/* The payload is the node key and the context's SHA-256, so an envelope is bound to one report by its content too. */
async function contextDigest(fields: Uint8Array<ArrayBuffer>) {
    return new Uint8Array(await crypto.subtle.digest('SHA-256', fields));
}

export async function sealReportKeyV3(
    nodeKey: Uint8Array,
    operator: SealRecipient,
    ctx: ReportContextV3,
) {
    await sodium.ready;
    if (nodeKey.length !== 32) throw new CryptoError('Invalid node key.');
    const fields = reportFields(ctx);
    const payload = new Uint8Array(64);
    const ephemeral = sodium.crypto_box_keypair();
    let dh: Uint8Array | undefined;
    let sharedSecret: Uint8Array | undefined;
    let key: Uint8Array | undefined;
    try {
        payload.set(nodeKey);
        payload.set(await contextDigest(fields), 32);
        dh = agreeX25519(ephemeral.privateKey, operator.encryptionPublicKey);
        const made = kem1024Encapsulate(operator.kemPublicKey);
        sharedSecret = made.sharedSecret;
        key = await sealBodyKey(
            dh,
            sharedSecret,
            made.ciphertext,
            ephemeral.publicKey,
            operator.encryptionPublicKey,
            INFO,
        );
        const nonce = crypto.getRandomValues(new Uint8Array(24));
        const envelope = new Uint8Array(LENGTH);
        envelope.set(ephemeral.publicKey);
        envelope.set(made.ciphertext, 32);
        envelope.set(nonce, 32 + CIPHERTEXT);
        envelope.set(await encryptKey(payload, key, nonce, fields), 32 + CIPHERTEXT + 24);
        return envelope;
    } finally {
        payload.fill(0);
        ephemeral.privateKey.fill(0);
        dh?.fill(0);
        sharedSecret?.fill(0);
        key?.fill(0);
    }
}

export async function openReportKeyV3(
    envelope: Uint8Array,
    operator: SealOpener,
    ctx: ReportContextV3,
) {
    await sodium.ready;
    if (envelope.length !== LENGTH) throw new CryptoError('Invalid report envelope.');
    const fields = reportFields(ctx);
    const ephemeralPublicKey = envelope.subarray(0, 32);
    const ciphertext = envelope.subarray(32, 32 + CIPHERTEXT);
    let dh: Uint8Array | undefined;
    let sharedSecret: Uint8Array | undefined;
    let key: Uint8Array | undefined;
    let payload: Uint8Array | undefined;
    try {
        dh = agreeX25519(operator.privateKey, ephemeralPublicKey);
        sharedSecret = kem1024Decapsulate(ciphertext, operator.kemSecretKey);
        key = await sealBodyKey(
            dh,
            sharedSecret,
            ciphertext,
            ephemeralPublicKey,
            sodium.crypto_scalarmult_base(operator.privateKey),
            INFO,
        );
        payload = await decryptKey(
            envelope.subarray(32 + CIPHERTEXT + 24),
            key,
            envelope.subarray(32 + CIPHERTEXT, 32 + CIPHERTEXT + 24),
            fields,
        );
        if (!sodium.memcmp(payload.subarray(32), await contextDigest(fields)))
            throw new CryptoError('This report envelope belongs to a different report.');
        return payload.slice(0, 32) as Uint8Array<ArrayBuffer>;
    } finally {
        payload?.fill(0);
        dh?.fill(0);
        sharedSecret?.fill(0);
        key?.fill(0);
    }
}
