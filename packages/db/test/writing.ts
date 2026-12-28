import { createHash, randomBytes } from 'node:crypto';
import { ml_dsa87 } from '@noble/post-quantum/ml-dsa.js';
import { packRecordSignature, type RecordSignature } from '@hushos/crypto/record-signature';
import { signBatch, type Writer } from '@hushos/crypto/signature-batch';
import {
    recordStatement,
    type RecordForm,
    type SignedAs,
    type SignedRecord,
} from '@hushos/crypto/signed-records';
import { eq } from 'drizzle-orm';
import { db } from '../src/client';
import { RequestHalves, type SentHalves } from '../src/record-signatures';
import { accountIdentities } from '../src/schema';
import { metadataStatement, versionStatement, type StatementForm } from '../src/signatures';
import { signerFor } from './helpers';

/* Records signed as a device signs them, in version 1 or in version 2 with both halves. */

const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest();
const latticeOf = (userId: string) => ml_dsa87.keygen(sha256(Buffer.from(`lattice:${userId}`)));

/* Moves an account createTestIdentity gave its keys to version 3, with the lattice key it signs with here. */
export async function onSigningVersion3(userId: string, keyVersion = 2) {
    await db
        .update(accountIdentities)
        .set({
            version: 3,
            keyVersion,
            kemPublicKey: randomBytes(1568),
            mlDsaPublicKey: Buffer.from(latticeOf(userId).publicKey),
            keysSignature: randomBytes(4691),
            kemSignature: null,
        })
        .where(eq(accountIdentities.userId, userId));
}

export type Named = {
    workspaceId: string;
    nodeId: string;
    kind: 'folder' | 'file';
    metadataVersion: number;
};
export type Versioned = {
    workspaceId: string;
    nodeId: string;
    versionId: string;
    objectId: string;
    contentSuite: number;
};
/* What one request's records are signed with, and its halves once they all are. */
export type Pen = {
    name: (statement: Named, envelope: Buffer) => Promise<Buffer>;
    version: (statement: Versioned, envelope: Buffer) => Promise<Buffer>;
    halves: () => Promise<RequestHalves | undefined>;
};

type Signed = { message: Uint8Array; ed25519: Buffer };
export function penV1(userId: string, form: StatementForm = 'ordinary'): Pen {
    const { sign } = signerFor(userId);
    return {
        name: async (statement, metadataEnvelope) =>
            sign(metadataStatement({ ...statement, metadataEnvelope }, form)),
        version: async (statement, contentKeyEnvelope) =>
            sign(versionStatement({ ...statement, contentKeyEnvelope }, form)),
        halves: async () => undefined,
    };
}

export function penV2(
    userId: string,
    {
        form = 'written',
        keyVersion = 2,
        bring = true,
    }: { form?: Exclude<RecordForm, 'rekeyed'>; keyVersion?: number; bring?: boolean } = {},
): Pen & { signed: Signed[]; sent: () => Promise<SentHalves> } {
    const writer: Writer = { kind: 'account', userId, keyVersion };
    const signed: Signed[] = [];
    const sign = async (record: SignedRecord) => {
        const one = await signRecord(userId, record, { form, writer });
        signed.push(one);
        return one.signature;
    };
    return {
        signed,
        sent: () => sentHalves(userId, writer, signed),
        name: (statement, envelope) => sign({ record: 'metadata', statement, envelope }),
        version: (statement, envelope) =>
            sign({ record: 'version', statement, envelope, bytes: 'unread' }),
        halves: async () => (bring ? halvesOver(userId, writer, signed) : undefined),
    };
}

/* One record's Ed25519 half with its head, as a row keeps it, and what it is over. */
export async function signRecord(
    userId: string,
    record: SignedRecord,
    as: SignedAs,
    /* Said in the head without being what was signed. */
    head: Partial<RecordSignature> = {},
) {
    const message = await recordStatement(record, as);
    const ed25519 = signerFor(userId).sign(Buffer.from(message));
    const signature = Buffer.from(
        packRecordSignature({
            form: as.form,
            writer: as.writer.kind,
            version: as.writer.kind === 'link' ? as.writer.generation : as.writer.keyVersion,
            linkId: as.writer.kind === 'link' ? as.writer.linkId : null,
            originVersion:
                as.form !== 'rekeyed'
                    ? null
                    : as.origin.writer.kind === 'link'
                      ? as.origin.writer.generation
                      : as.origin.writer.keyVersion,
            held: as.form === 'rekeyed' && as.origin.held,
            signature: ed25519,
            ...head,
        }),
    );
    return { message, ed25519, signature };
}

/* The lattice half over all of `signed`, by `userId`'s key, in one batch. */
export const halvesOver = async (userId: string, writer: Writer, signed: readonly Signed[]) =>
    new RequestHalves(await sentHalves(userId, writer, signed));
async function sentHalves(
    userId: string,
    writer: Writer,
    signed: readonly Signed[],
): Promise<SentHalves> {
    const batch = await signBatch(
        signed.map(({ message }) => message),
        writer,
        latticeOf(userId).secretKey,
    );
    return {
        batches: [{ count: signed.length, signature: Buffer.from(batch.signature) }],
        records: signed.map(({ ed25519 }, at) => ({
            id: sha256(ed25519),
            batch: 0,
            index: batch.places[at]!.index,
            path: Buffer.from(batch.places[at]!.path),
        })),
    };
}
/* The keys the server checks `userId`'s signatures with. */
export const keysOf = (userId: string, keyVersion = 2) => ({
    writer: { kind: 'account', userId, keyVersion } as const,
    signingPublicKey: signerFor(userId).publicKey,
    mlDsaPublicKey: latticeOf(userId).publicKey,
});
