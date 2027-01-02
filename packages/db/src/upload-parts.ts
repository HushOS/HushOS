import { contentRoot } from '@hushos/crypto/content-root';
import { SIGNED_CONTENT_SUITE } from '@hushos/crypto/content-v4';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { db } from './client';
import {
    lockWorkspace,
    lockWriter,
    moreTime,
    overclaims,
    standing,
    transactionKeeping,
    uploadColumns,
    uploaderOf,
    versionSigned,
    walk,
    type Tx,
    type UploadRow,
} from './drive';
import { checkRecords, keepSignatures, type RequestHalves } from './record-signatures';
import {
    driveObjectHashes,
    driveObjects,
    driveUploadHashes,
    driveUploads,
    fileVersions,
} from './schema';
import type { PartCheck } from './schema/drive';

/*
 * An upload in content suite 4 (docs/identity-v3-design.md 5), whose writer signs a root over the hash of every part.
 * Each hash is written down before the part's address is given. The version is signed once the last one is there, in the
 * request that brings it, and until then has neither a signature nor a signer.
 */

/* The hashes a request brings, and its writer's signature once these are the last. */
export type SentParts = {
    parts: readonly { partNumber: number; hash: Buffer; md5?: Buffer }[];
    signature: Buffer | null;
    halves?: RequestHalves;
};
/* What is known of such an upload when its row was read with its object's. */
export type SignedUpload = Pick<
    UploadRow,
    'id' | 'workspaceId' | 'nodeId' | 'versionId' | 'objectId'
> & {
    objectId: string;
    chunkCount: number;
    ciphertextSize: bigint;
    contentNonce: Buffer;
    /* How its store checks the parts. */
    partCheck: PartCheck | null;
    /* The file a move takes its bytes from. */
    from: { nodeId: string; versionId: string } | null;
};

export type TakenParts =
    | { status: 'ok'; signed: boolean }
    /* Written down with another hash: the upload has to begin anew, with a new key and nonce. */
    | { status: 'hash-changed'; parts: number[] }
    /* The store checks this upload's parts by their MD5, and one came without. */
    | { status: 'needs-md5' }
    /* The last hash is here, and nothing that signs the root. */
    | { status: 'signature-due' }
    /* Signed before every hash was: the first of those that aren't there, and how many. */
    | { status: 'parts-due'; parts: number[]; count: number }
    /* Not over this root by the keys the account has now. The root is what the server makes of the hashes. */
    | { status: 'bad-signature'; root: string }
    | { status: 'no-such-part' };

/* How many of the parts that are missing are named. */
const PARTS_NAMED = 64;

/*
 * Writes down the hashes that are new and compares the others, and checks and stores the signature with the last. By
 * whoever began the upload and may write there, with the upload's row locked. Unless it is `ok`, the caller undoes it
 * all: a hash that came with a signature that doesn't hold is no hash of this upload.
 */
export async function takeParts(
    tx: Tx,
    upload: SignedUpload,
    userId: string,
    { parts, signature, halves }: SentParts,
): Promise<TakenParts> {
    if (parts.some(({ partNumber }) => partNumber < 1 || partNumber > upload.chunkCount))
        return { status: 'no-such-part' };
    // Written down as the hash is: else the store would take other bytes for a part whose hash has been given.
    const byMd5 = upload.partCheck === 'md5';
    if (byMd5 && parts.some(({ md5 }) => !md5)) return { status: 'needs-md5' };
    const its = eq(driveUploadHashes.uploadId, upload.id);
    if (parts.length) {
        const added = await tx
            .insert(driveUploadHashes)
            .values(
                parts.map(({ partNumber, hash, md5 }) => ({
                    uploadId: upload.id,
                    part: partNumber,
                    hash,
                    md5: byMd5 ? md5 : null,
                })),
            )
            .onConflictDoNothing()
            .returning({ part: driveUploadHashes.part });
        if (added.length)
            await tx
                .update(driveUploads)
                .set({ hashedParts: sql`${driveUploads.hashedParts} + ${added.length}` })
                .where(eq(driveUploads.id, upload.id));
        const kept = await tx
            .select({
                part: driveUploadHashes.part,
                hash: driveUploadHashes.hash,
                md5: driveUploadHashes.md5,
            })
            .from(driveUploadHashes)
            .where(
                and(
                    its,
                    inArray(
                        driveUploadHashes.part,
                        parts.map(({ partNumber }) => partNumber),
                    ),
                ),
            );
        const known = new Map(kept.map((row) => [row.part, row]));
        const changed = parts.filter(({ partNumber, hash, md5 }) => {
            const first = known.get(partNumber);
            return !first?.hash.equals(hash) || (byMd5 && !first.md5?.equals(md5!));
        });
        if (changed.length)
            return { status: 'hash-changed', parts: changed.map(({ partNumber }) => partNumber) };
    }
    const [now] = await tx
        .select({ hashed: driveUploads.hashedParts })
        .from(driveUploads)
        .where(eq(driveUploads.id, upload.id));
    const count = upload.chunkCount - now!.hashed;
    if (count > 0) {
        if (!signature) return { status: 'ok', signed: false };
        const { rows } = await tx.execute<{ part: number }>(sql`
            select n as part from generate_series(1, ${upload.chunkCount}::int) n
            where not exists (select 1 from ${driveUploadHashes}
                where ${its} and ${driveUploadHashes.part} = n)
            order by n limit ${PARTS_NAMED}`);
        return { status: 'parts-due', parts: rows.map(({ part }) => part), count };
    }
    // Asked again, an answer lost: what was signed is over these very hashes.
    if (await isSigned(tx, upload.versionId)) return { status: 'ok', signed: true };
    if (!signature) return { status: 'signature-due' };
    const { root } = await uploadedBytes(tx, upload);
    const refused = { status: 'bad-signature' as const, root: root.toString('base64url') };
    const [version] = await tx
        .select({ envelope: fileVersions.contentKeyEnvelope })
        .from(fileVersions)
        .where(eq(fileVersions.id, upload.versionId));
    if (!version?.envelope) return refused;
    const { workspaceId, nodeId, versionId, objectId } = upload;
    const record = versionSigned({
        workspaceId,
        nodeId,
        versionId,
        objectId,
        contentSuite: SIGNED_CONTENT_SUITE,
        contentRoot: root,
        contentKeyEnvelope: version.envelope,
        signature,
    });
    const [checked] = (await checkRecords(tx, userId, [record], halves)) ?? [];
    if (!checked) return refused;
    if (upload.from && (await overclaims(tx, { version: checked }, upload.from))) return refused;
    const [kept] = await keepSignatures(tx, [checked]);
    await tx
        .update(fileVersions)
        .set({ signerId: userId, signature: kept })
        .where(eq(fileVersions.id, versionId));
    return { status: 'ok', signed: true };
}

/* Whether an upload's version is signed: in suite 4 only once every hash is there, in the others from the start. */
export async function isSigned(tx: Tx, versionId: string) {
    const [version] = await tx
        .select({ id: fileVersions.id })
        .from(fileVersions)
        .where(and(eq(fileVersions.id, versionId), isNull(fileVersions.signature)));
    return !version;
}

/*
 * The hashes of a whole upload as the list a reader is given, and the root over it: made of what was written down each
 * time it is needed, so there is no second one it could differ from.
 */
export async function uploadedBytes(
    tx: Tx,
    upload: Pick<SignedUpload, 'id' | 'chunkCount' | 'contentNonce' | 'ciphertextSize'> & {
        objectId: string;
    },
) {
    const [list] = await tx
        .select({
            count: sql<number>`count(*)::int`,
            hashes: sql<Buffer>`string_agg(${driveUploadHashes.hash}, ''::bytea order by ${driveUploadHashes.part})`,
        })
        .from(driveUploadHashes)
        .where(eq(driveUploadHashes.uploadId, upload.id));
    if (list?.count !== upload.chunkCount) throw new Error('An upload without all of its hashes.');
    const { objectId, contentNonce, ciphertextSize } = upload;
    const object = { objectId, contentNonce, objectBytes: Number(ciphertextSize) };
    const root = Buffer.from(await contentRoot(object, list.hashes), 'base64url');
    return { hashes: list.hashes, root };
}

/* The upload is published: its hashes become the stored file's list, and its root the one on the file's row. */
export async function keepBytes(tx: Tx, upload: Parameters<typeof uploadedBytes>[1]) {
    const { objectId } = upload;
    const { hashes, root } = await uploadedBytes(tx, upload);
    await tx.insert(driveObjectHashes).values({ objectId, hashes });
    await tx.update(driveObjects).set({ contentRoot: root }).where(eq(driveObjects.id, objectId));
    await dropHashes(tx, [upload.id]);
}
export async function dropHashes(tx: Tx, uploadIds: string[]) {
    await tx.delete(driveUploadHashes).where(inArray(driveUploadHashes.uploadId, uploadIds));
}

/*
 * More hashes for an open upload, by whoever began it, and more time for it (extendUpload). Many times for a large
 * file, so it takes the lock of the upload's row and not the drive's, but for the one that signs: whatever ends an
 * upload locks that row first, and publishing asks again who may write here.
 */
export async function addParts(
    { workspaceId, id }: { workspaceId: string; id: string },
    userId: string,
    sent: SentParts,
    time: { hours: number; most: number },
) {
    return transactionKeeping(['ok'], async (tx) => {
        if (sent.signature) {
            await lockWorkspace(tx, workspaceId);
            await lockWriter(tx, userId);
        }
        const [upload] = await tx
            .select({
                ...uploadColumns,
                contentNonce: driveObjects.contentNonce,
                moveNodeId: driveUploads.moveNodeId,
                moveVersionId: driveUploads.moveVersionId,
            })
            .from(driveUploads)
            .leftJoin(driveObjects, eq(driveObjects.id, driveUploads.objectId))
            .where(and(eq(driveUploads.id, id), eq(driveUploads.workspaceId, workspaceId)))
            .for('update', { of: driveUploads });
        if (!upload) return { status: 'not-found' as const };
        const { refused } = await standing(tx, userId, await walk(tx, upload.nodeId));
        if (refused) return { status: refused };
        if ((await uploaderOf(tx, upload.versionId)) !== userId)
            return { status: 'not-found' as const };
        const { objectId, chunkCount, ciphertextSize, contentNonce } = upload;
        if (
            upload.status !== 'open' ||
            !objectId ||
            !chunkCount ||
            !ciphertextSize ||
            !contentNonce
        )
            return { status: 'ended' as const, uploadStatus: upload.status };
        // By the time it is now: a time in the query may be from before its lock was waited for.
        if (upload.expiresAt.getTime() <= Date.now()) return { status: 'expired' as const };
        if (upload.contentSuite !== SIGNED_CONTENT_SUITE)
            return { status: 'unsigned-suite' as const };
        const { moveNodeId: nodeId, moveVersionId: versionId } = upload;
        const from = nodeId && versionId ? { nodeId, versionId } : null;
        const its = { ...upload, objectId, chunkCount, ciphertextSize, contentNonce, from };
        const taken = await takeParts(tx, its, userId, sent);
        if (taken.status !== 'ok') return taken;
        // A move keeps the time it began with.
        const [now] = from
            ? [upload]
            : await tx
                  .update(driveUploads)
                  .set({ expiresAt: moreTime(time) })
                  .where(eq(driveUploads.id, id))
                  .returning({ expiresAt: driveUploads.expiresAt });
        return { ...taken, upload: upload as UploadRow, expiresAt: now!.expiresAt };
    });
}

/*
 * What a device needs to go on with an upload in suite 4, all of it as of one moment: how it stands, whether it is
 * signed, and which hashes were written down, in runs of parts without a gap. Only an open one has the last two.
 */
export async function uploadNow({ workspaceId, id }: { workspaceId: string; id: string }) {
    return db.transaction(
        async (tx) => {
            const [upload] = await tx
                .select(uploadColumns)
                .from(driveUploads)
                .leftJoin(driveObjects, eq(driveObjects.id, driveUploads.objectId))
                .where(and(eq(driveUploads.id, id), eq(driveUploads.workspaceId, workspaceId)));
            if (!upload) return null;
            const row = upload as UploadRow;
            if (row.status !== 'open') return { row, going: null };
            const { rows: runs } = await tx.execute<{ from: number; hashes: Buffer }>(sql`
                select min(part) as "from", string_agg(hash, ''::bytea order by part) as hashes
                from (select ${driveUploadHashes.part} as part, ${driveUploadHashes.hash} as hash,
                        ${driveUploadHashes.part} - row_number() over (order by ${driveUploadHashes.part}) as run
                    from ${driveUploadHashes} where ${driveUploadHashes.uploadId} = ${id}) as its
                group by run order by min(part)`);
            return { row, going: { signed: await isSigned(tx, row.versionId), runs } };
        },
        { isolationLevel: 'repeatable read', accessMode: 'read only' },
    );
}
