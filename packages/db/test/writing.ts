import { createHash, randomBytes } from 'node:crypto';
import {
    packRecordSignature,
    readRecordSignature,
    rowWriter,
    type RecordSignature,
} from '@hushos/crypto/record-signature';
import { signBatch, type Writer } from '@hushos/crypto/signature-batch';
import {
    recordStatement,
    type RecordForm,
    type SignedAs,
    type SignedRecord,
} from '@hushos/crypto/signed-records';
import { and, eq, getColumnTable, isNull, sql } from 'drizzle-orm';
import { db } from '../src/client';
import { SIGNATURE_COLUMNS } from '../src/halves';
import { keepSignatures, RequestHalves, type SentHalves } from '../src/record-signatures';
import {
    accountIdentities,
    driveNodes,
    driveObjects,
    driveSignatureHalves,
    fileVersions,
} from '../src/schema';
import { metadataStatement, versionStatement, type StatementForm } from '../src/signatures';
import { latticeOf, signerFor } from './helpers';

/* Records signed as a device signs them, in version 1 or in version 2 with both halves. */

const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest();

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
    /* Of a file in suite 4, what is signed as its bytes. */
    contentRoot?: Buffer | null;
};
/* What one request's records are signed with, and its halves once they all are. */
export type Pen = {
    name: (statement: Named, envelope: Buffer) => Promise<Buffer>;
    version: (statement: Versioned, envelope: Buffer) => Promise<Buffer>;
    halves: () => Promise<RequestHalves | undefined>;
};

export type Signed = { message: Uint8Array; ed25519: Buffer };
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
        version: ({ contentRoot = null, ...statement }, envelope) =>
            sign({
                record: 'version',
                statement,
                envelope,
                bytes: contentRoot ? { root: contentRoot.toString('base64url') } : 'unread',
            }),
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

const asSent = new WeakMap<RequestHalves, SentHalves>();
/* What a request brings that these were read from. */
export const sentOf = (halves: RequestHalves) => asSent.get(halves)!;
/* The same as a request has them on the wire. */
export const onWire = (sent: SentHalves) => ({
    batches: sent.batches.map(({ count, signature }) => ({
        count,
        signature: signature.toString('base64url'),
    })),
    records: sent.records.map(({ id, path, ...at }) => ({
        ...at,
        id: id.toString('base64url'),
        path: path.toString('base64url'),
    })),
});
/* The halves of two batches as one request brings them. */
export function bothHalves(one: RequestHalves, two: RequestHalves) {
    const [first, second] = [sentOf(one), sentOf(two)];
    const sent = {
        batches: [...first.batches, ...second.batches],
        records: [
            ...first.records,
            ...second.records.map((each) => ({
                ...each,
                batch: each.batch + first.batches.length,
            })),
        ],
    };
    const halves = new RequestHalves(sent);
    asSent.set(halves, sent);
    return halves;
}
/* The lattice half over all of `signed`, by `userId`'s key, in one batch. */
export async function halvesOver(userId: string, writer: Writer, signed: readonly Signed[]) {
    const sent = await sentHalves(userId, writer, signed);
    const halves = new RequestHalves(sent);
    asSent.set(halves, sent);
    return halves;
}
export async function sentHalves(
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

/*
 * A record locked again under the key of `keyEpoch`, by an account on version 3 keys: over its writer's, as the row
 * has that, or by itself where there is none.
 */
export async function relocked(
    userId: string,
    keyVersion: number,
    record: SignedRecord,
    origin: { envelope: Buffer; signerId: string | null; signature: Buffer } | null,
    keyEpoch: number,
    originKeyEnvelope: Buffer = randomBytes(72),
) {
    const writer: Writer = { kind: 'account', userId, keyVersion };
    if (!origin) {
        const signed = await signRecord(userId, record, { form: 'resealed', writer });
        return { signed, signature: signed.signature, rekey: null };
    }
    const read = readRecordSignature(origin.signature);
    if (read.is === 'newer') throw new Error('Not in a test.');
    const by: Writer | null =
        read.is === 'v2'
            ? rowWriter(read, origin.signerId)
            : { kind: 'account', userId: origin.signerId!, keyVersion: 1 };
    const signed = await signRecord(userId, record, {
        form: 'rekeyed',
        writer,
        origin: {
            writer: by!,
            envelope: origin.envelope,
            signature: read.signature,
            keyEpoch,
            keyEnvelope: originKeyEnvelope,
            held: true,
        },
    });
    return { signed, signature: null, rekey: { originKeyEnvelope, signature: signed.signature } };
}

/* What a record says its bytes are, where nothing holds it to them. */
export const ROOT = randomBytes(32).toString('base64url');
/*
 * An item's name and present version as somebody on version 3 keys wrote them, or a link did, both halves stored:
 * what every way in leaves (drive.version2.test.ts), in place of what the item was made with. `holder`: whose test
 * keys stand in for the link's.
 */
export async function writtenInVersion2(
    nodeId: string,
    by: { userId: string; keyVersion?: number } | { link: string; holder: string },
    form: Exclude<RecordForm, 'rekeyed'> = 'written',
) {
    const writer: Writer =
        'link' in by
            ? { kind: 'link', linkId: by.link, generation: 2 }
            : { kind: 'account', userId: by.userId, keyVersion: by.keyVersion ?? 2 };
    const signer = 'link' in by ? by.holder : by.userId;
    const named = 'link' in by ? null : by.userId;
    const keys = { ...keysOf(signer), writer };
    const kept = async (record: SignedRecord) => {
        const one = await signRecord(signer, record, { form, writer });
        const half = await (
            await halvesOver(signer, writer, [one])
        ).covering(one.message, one.ed25519, keys);
        const checked = { checked: one.signature, half: half! };
        return (await db.transaction((tx) => keepSignatures(tx, [checked])))[0];
    };
    const [node] = await db.select().from(driveNodes).where(eq(driveNodes.id, nodeId));
    const { workspaceId, kind, metadataVersion, metadataEnvelope } = node!;
    await db
        .update(driveNodes)
        .set({
            metadataSignerId: named,
            metadataSignature: await kept({
                record: 'metadata',
                statement: { workspaceId, nodeId, kind, metadataVersion },
                envelope: metadataEnvelope!,
            }),
        })
        .where(eq(driveNodes.id, nodeId));
    const present = and(eq(fileVersions.nodeId, nodeId), isNull(fileVersions.supersededAt));
    const versions = await db
        .select({ version: fileVersions, contentSuite: driveObjects.contentSuite })
        .from(fileVersions)
        .innerJoin(driveObjects, eq(driveObjects.id, fileVersions.objectId))
        .where(present);
    for (const { version, contentSuite } of versions)
        await db
            .update(fileVersions)
            .set({
                signerId: named,
                signature: await kept({
                    record: 'version',
                    statement: {
                        workspaceId,
                        nodeId,
                        versionId: version.id,
                        objectId: version.objectId!,
                        // A link's always says what its bytes are, which only this suite does.
                        contentSuite: 'link' in by ? 4 : contentSuite,
                    },
                    envelope: version.contentKeyEnvelope!,
                    bytes: 'link' in by ? { root: ROOT } : 'unread',
                }),
            })
            .where(eq(fileVersions.id, version.id));
}
/* How many signatures of version 2 the database holds, and how many of them have no half stored. */
export async function wholeSignatures() {
    const halves = new Set(
        (await db.select({ id: driveSignatureHalves.id }).from(driveSignatureHalves)).map(
            ({ id }) => id.toString('hex'),
        ),
    );
    const found: string[] = [];
    for (const { signature } of SIGNATURE_COLUMNS) {
        const { rows } = await db.execute<{ is: Buffer }>(
            sql`select ${signature} as "is" from ${getColumnTable(signature)} where octet_length(${signature}) > 64`,
        );
        found.push(...rows.map((row) => sha256(row.is.subarray(-64)).toString('hex')));
    }
    return {
        held: found.length,
        bare: found.filter((id) => !halves.has(id)).length,
        halves: halves.size,
    };
}
