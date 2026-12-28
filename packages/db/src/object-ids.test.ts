import { randomBytes, randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { afterAll, beforeEach, expect, test } from 'vitest';
import {
    behindRow,
    closeDatabase,
    createTestAccount,
    createTestIdentity,
    holdOwnWorkspace,
    resetDatabase,
} from '../test/helpers';
import * as signed from '../test/signed';
import { db } from './client';
import * as drive from './drive';
import { driveObjectDeletions, driveObjects, workspaceStorage } from './schema';

const MiB = 1024n * 1024n;
let account: Awaited<ReturnType<typeof createTestAccount>>;
let root: { id: string; epoch: number };

const envelopes = (keyEpoch: number, parentKeyEpoch: number) => ({
    keyEpoch,
    parentKeyEpoch,
    keyEnvelope: randomBytes(72),
    metadataEnvelope: randomBytes(100),
});
const epoch = async () => (await drive.allocateKeyEpochs(account.workspaceId, 1))!.from;
async function storage() {
    const [row] = await db
        .select()
        .from(workspaceStorage)
        .where(eq(workspaceStorage.workspaceId, account.workspaceId));
    return { used: row!.usedBytes, reserved: row!.reservedBytes };
}
/* A begin of a new file in the root, as an app sends it. */
async function asked(): Promise<Parameters<typeof signed.beginUpload>[0]> {
    const objectId = randomUUID();
    return {
        workspaceId: account.workspaceId,
        userId: account.userId,
        node: {
            existing: false,
            id: randomUUID(),
            parentId: root.id,
            envelopes: envelopes(await epoch(), root.epoch),
        },
        version: {
            id: randomUUID(),
            contentKeyEnvelope: randomBytes(72),
            keyId: randomBytes(16),
        },
        object: {
            id: objectId,
            objectKey: `ws/${account.workspaceId}/${objectId}`,
            contentSuite: 3,
            chunkSize: Number(8n * MiB),
            chunkCount: 2,
            contentNonce: randomBytes(16),
            ciphertextSize: 9n * MiB,
        },
        multipartId: `mp-${objectId}`,
        expiresAt: new Date(Date.now() + 24 * 3600 * 1000),
    };
}

beforeEach(async () => {
    await resetDatabase();
    account = await createTestAccount();
    await createTestIdentity(account.userId);
    await holdOwnWorkspace(account);
    const keyEpoch = await epoch();
    const made = await signed.createRoot({
        workspaceId: account.workspaceId,
        userId: account.userId,
        id: randomUUID(),
        envelopes: envelopes(keyEpoch, 1),
    });
    if (made.status !== 'created') throw new Error(made.status);
    root = { id: made.root.id, epoch: keyEpoch };
});
afterAll(closeDatabase);

/* An object id is used once: what is deleted at the stores by it would be the new file's bytes. */
test.each([
    ['waits to be deleted', {}],
    ['is deleted', { primaryDeletedAt: new Date(), doneAt: new Date() }],
])('under the id of an object that %s, nothing is begun or reserved', async (_how, done) => {
    const first = await asked();
    const begun = await signed.beginUpload(first);
    if (begun.status !== 'ok') throw new Error(begun.status);
    await drive.abortUpload(account.workspaceId, begun.uploadId);
    await db
        .update(driveObjectDeletions)
        .set({ published: false, ...done })
        .where(eq(driveObjectDeletions.objectId, first.object.id));
    // Everything else is new: only the object's id is one that was used.
    const fresh = await asked();
    const reused = { ...fresh, object: { ...fresh.object, id: first.object.id } };
    expect(await signed.beginUpload(reused)).toEqual({ status: 'conflict' });
    expect(await storage()).toEqual({ used: 0n, reserved: 0n });
    expect(await db.select().from(driveObjects)).toHaveLength(0);
    expect((await signed.beginUpload(fresh)).status).toBe('ok');
});

test('under the id of an object being let go of at that moment, neither', async () => {
    const input = await asked();
    const { id, objectKey, contentNonce, ...framing } = input.object;
    await db.insert(driveObjects).values({
        id,
        objectKey,
        contentNonce,
        ...framing,
        workspaceId: account.workspaceId,
        plaintextSize: null,
        status: 'pending',
    });
    const answer = await behindRow(
        { text: 'delete from drive_objects where id = $1', values: [id] },
        () => signed.beginUpload(input),
        (held) =>
            held.query(
                `insert into drive_object_deletions (object_id, workspace_id, object_key, published, replicated)
                 values ($1, $2, $3, false, false)`,
                [id, account.workspaceId, objectKey],
            ),
    );
    expect(answer).toEqual({ status: 'conflict' });
    expect(await storage()).toEqual({ used: 0n, reserved: 0n });
});
