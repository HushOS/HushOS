import { randomBytes } from 'node:crypto';
import { CHUNK_HASH_BYTES, contentRoot } from '@hushos/crypto/content-root';
import { sealSignedVersion } from '@hushos/crypto/content-v4';
import { CHUNK_SIZE, CHUNK_TAG_BYTES, generateKey } from '@hushos/crypto/drive';
import { historyKeyId } from '@hushos/crypto/history';
import { eq } from 'drizzle-orm';
import { db } from '../src/client';
import { keepSignatures, type CheckedRecord } from '../src/record-signatures';
import { driveObjectHashes, driveObjects, fileVersions } from '../src/schema';
import { signRecord, halvesOver, keysOf } from './writing';

/*
 * Files in content suite 4, put into the database as an upload will leave them: no upload of one is taken yet. The
 * records are real, so what a test later signs over them, or reads back, has to hold for the same bytes.
 */
export const text = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64url');

export type FileV4 = {
    versionId: string;
    objectId: string;
    contentKey: Uint8Array;
    root: Buffer;
    hashes: Buffer;
};

/*
 * A stored object's row made one of suite 4, with its root and the list that is over: `of`, where its bytes are real.
 * `chunks`: as if it were a file of that many, whose list is as long.
 */
export async function objectV4(objectId: string, of?: Buffer, chunks?: number) {
    if (chunks)
        await db
            .update(driveObjects)
            .set({
                chunkCount: chunks,
                ciphertextSize: BigInt((chunks - 1) * (CHUNK_SIZE + CHUNK_TAG_BYTES) + 4096),
            })
            .where(eq(driveObjects.id, objectId));
    const [object] = await db.select().from(driveObjects).where(eq(driveObjects.id, objectId));
    const { chunkCount, contentNonce, ciphertextSize } = object!;
    const hashes = of ?? randomBytes(CHUNK_HASH_BYTES * chunkCount);
    const root = Buffer.from(
        await contentRoot({ objectId, contentNonce, objectBytes: Number(ciphertextSize) }, hashes),
        'base64url',
    );
    await db
        .update(driveObjects)
        .set({ contentSuite: 4, contentRoot: root })
        .where(eq(driveObjects.id, objectId));
    await db
        .insert(driveObjectHashes)
        .values({ objectId, hashes })
        .onConflictDoUpdate({ target: driveObjectHashes.objectId, set: { hashes } });
    return { root, hashes, bytes: ciphertextSize };
}

/*
 * One version of a file, saved while `file` had this key, as `by` stores it from version 3 keys. `keyVersion`: of
 * those keys. Whether it is the present one, and what it counts, stays as it was.
 */
export async function versionV4(
    file: { id: string; key: Uint8Array; epoch: number },
    versionId: string,
    by: string,
    { form = 'written' as 'written' | 'saved', keyVersion = 2 } = {},
): Promise<FileV4> {
    const [row] = await db.select().from(fileVersions).where(eq(fileVersions.id, versionId));
    const { workspaceId, nodeId } = row!;
    const objectId = row!.objectId!;
    const { root, hashes } = await objectV4(objectId);
    const contentKey = generateKey();
    const at = { workspaceId, nodeId, versionId, objectId };
    const contentKeyEnvelope = Buffer.from(
        await sealSignedVersion(
            { contentKey, plaintextSize: 1000, thumbnailBytes: 0, thumbnailHash: null },
            file.key,
            at,
        ),
    );
    const writer = { kind: 'account', userId: by, keyVersion } as const;
    const one = await signRecord(
        by,
        {
            record: 'version',
            statement: { ...at, contentSuite: 4 },
            envelope: contentKeyEnvelope,
            bytes: { root: text(root) },
        },
        { form, writer },
    );
    const half = await (
        await halvesOver(by, writer, [one])
    ).covering(one.message, one.ed25519, keysOf(by, keyVersion));
    const checked = { checked: one.signature, half: half! } as unknown as CheckedRecord;
    const [signature] = await db.transaction((tx) => keepSignatures(tx, [checked]));
    await db
        .update(fileVersions)
        .set({
            contentKeyEnvelope,
            signerId: by,
            signature,
            keyId: Buffer.from(await historyKeyId(file.key)),
            keyEpoch: file.epoch,
        })
        .where(eq(fileVersions.id, versionId));
    return { versionId, objectId, contentKey, root, hashes };
}
