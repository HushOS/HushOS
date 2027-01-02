import { randomBytes, randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, test } from 'vitest';
import {
    behindRow,
    closeDatabase,
    copyRacesDeletion,
    createTestAccount,
    createTestIdentity,
    holdOwnWorkspace,
    ownFeed,
    resetDatabase,
    sentFileInput,
} from '../test/helpers';
import { driveOf } from '../test/kept-device';
import * as signed from '../test/signed';
import { driveWithInbox } from '../test/taking';
import { getOverview } from './admin';
import { db } from './client';
import { clearEarlierVersions } from './clear-versions';
import * as drive from './drive';
import { retireWorkspaceObjects } from './retire-objects';
import {
    driveNodes,
    driveObjectDeletions,
    driveObjects,
    driveSentFiles,
    fileVersions,
    workspaceStorage,
} from './schema';
import { beginSentFile, startReceiving } from './sent-files';
import { deleteWaitingFile, listWaitingFiles } from './take-in';
import { waitingCounts } from './waiting';

/* The worker's clean-up of earlier versions, with all the time it needs: how many went. */
const cleared = async () => (await clearEarlierVersions(60_000)).purged;

/*
 * Purge and the worker's sweeps: what deletes must release, what it must never
 * touch, and what the outbox says afterwards. Bytes are the witness throughout:
 * `used` and `reserved` must come out exact, an object must reach the outbox
 * exactly when its last reference goes, and a current version must survive
 * whatever its timestamps say.
 */

let account: Awaited<ReturnType<typeof createTestAccount>>;
let rootId: string;
let rootEpoch: number;
const MiB = 1024n * 1024n;
const keyEnvelope = () => randomBytes(72);
const metadataEnvelope = () => randomBytes(100);

async function epoch() {
    const range = await drive.allocateKeyEpochs(account.workspaceId, 1);
    return range!.from;
}
async function storage() {
    const [row] = await db
        .select({ used: workspaceStorage.usedBytes, reserved: workspaceStorage.reservedBytes })
        .from(workspaceStorage)
        .where(eq(workspaceStorage.workspaceId, account.workspaceId));
    return row!;
}
async function folder(parentId: string, parentKeyEpoch: number) {
    const id = randomUUID();
    const created = await signed.createFolders({
        workspaceId: account.workspaceId,
        userId: account.userId,
        folders: [
            {
                id,
                parentId,
                envelopes: {
                    keyEpoch: await epoch(),
                    parentKeyEpoch,
                    keyEnvelope: keyEnvelope(),
                    metadataEnvelope: metadataEnvelope(),
                },
            },
        ],
    });
    if (created.status !== 'created') throw new Error(created.status);
    return created.nodes[0]!;
}
/* A published file of `plaintext` bytes under `parent`; returns its node and object. */
async function file(parentId: string, parentKeyEpoch: number, plaintext = 1n * MiB) {
    const chunkCount = Number(plaintext === 0n ? 1n : (plaintext + 8n * MiB - 1n) / (8n * MiB));
    const ciphertext = plaintext + 16n * BigInt(chunkCount);
    const objectId = randomUUID();
    const begun = await signed.beginUpload({
        workspaceId: account.workspaceId,
        userId: account.userId,
        node: {
            existing: false,
            id: randomUUID(),
            parentId,
            envelopes: {
                keyEpoch: await epoch(),
                parentKeyEpoch,
                keyEnvelope: keyEnvelope(),
                metadataEnvelope: metadataEnvelope(),
            },
        },
        version: { id: randomUUID(), contentKeyEnvelope: keyEnvelope() },
        object: {
            id: objectId,
            objectKey: `ws/${account.workspaceId}/${objectId}`,
            contentSuite: 2,
            chunkSize: Number(8n * MiB),
            chunkCount,
            contentNonce: randomBytes(16),
            ciphertextSize: ciphertext,
        },
        multipartId: `mp-${objectId}`,
        expiresAt: new Date(Date.now() + 3600_000),
    });
    if (begun.status !== 'ok') throw new Error(begun.status);
    const started = await drive.startCompleting(account.workspaceId, begun.uploadId);
    if (started.status !== 'ok') throw new Error(started.status);
    const done = await drive.finishCompleting(account.workspaceId, begun.uploadId, ciphertext);
    if (done.status !== 'published') throw new Error(done.status);
    return { node: done.node, objectId, ciphertext, uploadId: begun.uploadId };
}
/* A second version of a file: the first becomes its earlier one. */
async function replace(node: Awaited<ReturnType<typeof file>>['node'], plaintext: bigint) {
    const objectId = randomUUID();
    const ciphertext = plaintext + 16n;
    const begun = await signed.beginUpload({
        workspaceId: account.workspaceId,
        userId: account.userId,
        node: {
            existing: true,
            id: node.id,
            keyEpoch: node.keyEpoch,
            expectedVersionId: node.currentVersionId,
        },
        version: { id: randomUUID(), contentKeyEnvelope: keyEnvelope() },
        object: {
            id: objectId,
            objectKey: `ws/${account.workspaceId}/${objectId}`,
            contentSuite: 2,
            chunkSize: Number(8n * MiB),
            chunkCount: 1,
            contentNonce: randomBytes(16),
            ciphertextSize: ciphertext,
        },
        multipartId: `mp-${objectId}`,
        expiresAt: new Date(Date.now() + 3600_000),
    });
    if (begun.status !== 'ok') throw new Error(begun.status);
    await drive.startCompleting(account.workspaceId, begun.uploadId);
    const done = await drive.finishCompleting(account.workspaceId, begun.uploadId, ciphertext);
    if (done.status !== 'published') throw new Error(done.status);
    return { objectId, ciphertext };
}
async function outboxHas(objectId: string) {
    const [row] = await db
        .select()
        .from(driveObjectDeletions)
        .where(eq(driveObjectDeletions.objectId, objectId));
    return row ?? null;
}

beforeEach(async () => {
    await resetDatabase();
    account = await createTestAccount({ quotaBytes: 100n * MiB });
    await createTestIdentity(account.userId);
    await holdOwnWorkspace(account);
    const created = await signed.createRoot({
        workspaceId: account.workspaceId,
        userId: account.userId,
        id: randomUUID(),
        envelopes: {
            keyEpoch: await epoch(),
            parentKeyEpoch: 1,
            keyEnvelope: keyEnvelope(),
            metadataEnvelope: metadataEnvelope(),
        },
    });
    if (created.status !== 'created') throw new Error(created.status);
    rootId = created.root.id;
    rootEpoch = created.root.keyEpoch;
});
afterAll(closeDatabase);

describe('delete forever', () => {
    test('refuses anything not itself in the trash, and the root', async () => {
        const live = await file(rootId, rootEpoch);
        expect(
            (await drive.purgeNode({ workspaceId: account.workspaceId, nodeId: live.node.id }))
                .status,
        ).toBe('not-trashed');
        expect(
            (await drive.purgeNode({ workspaceId: account.workspaceId, nodeId: rootId })).status,
        ).toBe('root');
        expect((await storage()).used).toBe(live.ciphertext);
    });

    test('a trashed file releases its bytes, tombstones the node and queues its object once', async () => {
        const a = await file(rootId, rootEpoch, 2n * MiB);
        const b = await file(rootId, rootEpoch, 1n * MiB);
        await drive.trashNode({ workspaceId: account.workspaceId, nodeId: a.node.id });
        const purged = await drive.purgeNode({
            workspaceId: account.workspaceId,
            nodeId: a.node.id,
        });
        expect(purged.status).toBe('ok');
        expect(await storage()).toEqual({ used: b.ciphertext, reserved: 0n });
        const [node] = await db.select().from(driveNodes).where(eq(driveNodes.id, a.node.id));
        expect(node?.purgedAt).not.toBeNull();
        expect(node?.keyEnvelope).toBeNull();
        expect(node?.metadataEnvelope).toBeNull();
        expect(node?.changeSeq).toBeGreaterThan(a.node.changeSeq ?? 0);
        const queued = await outboxHas(a.objectId);
        expect(queued?.published).toBe(true);
        expect(queued?.primaryDeletedAt).toBeNull();
        const [object] = await db
            .select()
            .from(driveObjects)
            .where(eq(driveObjects.id, a.objectId));
        expect(object).toBeUndefined();
        // A second purge of the same node is a no-op: nothing is released twice.
        expect(
            (await drive.purgeNode({ workspaceId: account.workspaceId, nodeId: a.node.id })).status,
        ).toBe('not-found');
        expect(await storage()).toEqual({ used: b.ciphertext, reserved: 0n });
        // The trash and the listing no longer show it; the live file is untouched.
        const trash = await drive.listTrash({ workspaceId: account.workspaceId });
        expect(trash.items.map((i) => i.node.id)).toEqual([]);
        const listing = await drive.listChildren({
            workspaceId: account.workspaceId,
            parentId: rootId,
        });
        expect(listing.status === 'ok' ? listing.children.map((c) => c.id) : null).toEqual([
            b.node.id,
        ]);
    });

    test('a trashed folder purges now and its descendants follow in the fan-out, bytes exact', async () => {
        const top = await folder(rootId, rootEpoch);
        const inner = await folder(top.id, top.keyEpoch);
        const f1 = await file(top.id, top.keyEpoch, 1n * MiB);
        const f2 = await file(inner.id, inner.keyEpoch, 3n * MiB);
        const keep = await file(rootId, rootEpoch, 1n * MiB);
        await drive.trashNode({ workspaceId: account.workspaceId, nodeId: top.id });
        expect(
            (await drive.purgeNode({ workspaceId: account.workspaceId, nodeId: top.id })).status,
        ).toBe('ok');
        // The folder itself holds no bytes; its children are unreachable but not yet purged.
        expect((await storage()).used).toBe(f1.ciphertext + f2.ciphertext + keep.ciphertext);
        expect(
            (await drive.listChildren({ workspaceId: account.workspaceId, parentId: top.id }))
                .status,
        ).toBe('not-found');
        // One level per pass: first the folder's children, then the grandchild.
        expect(await drive.purgeDescendants(1000)).toBe(2);
        expect((await storage()).used).toBe(f2.ciphertext + keep.ciphertext);
        expect(await drive.purgeDescendants(1000)).toBe(1);
        expect(await drive.purgeDescendants(1000)).toBe(0);
        expect(await storage()).toEqual({ used: keep.ciphertext, reserved: 0n });
        expect(await outboxHas(f1.objectId)).not.toBeNull();
        expect(await outboxHas(f2.objectId)).not.toBeNull();
        expect(await outboxHas(keep.objectId)).toBeNull();
    });

    test('a pending upload into a purged file is aborted and its reservation released; a completing one is left for complete', async () => {
        const target = await file(rootId, rootEpoch, 1n * MiB);
        const objectId = randomUUID();
        const size = 2n * MiB + 16n;
        const begun = await signed.beginUpload({
            workspaceId: account.workspaceId,
            userId: account.userId,
            node: {
                existing: true,
                id: target.node.id,
                keyEpoch: target.node.keyEpoch,
                expectedVersionId: target.node.currentVersionId,
            },
            version: { id: randomUUID(), contentKeyEnvelope: keyEnvelope() },
            object: {
                id: objectId,
                objectKey: `ws/${account.workspaceId}/${objectId}`,
                contentSuite: 2,
                chunkSize: Number(8n * MiB),
                chunkCount: 1,
                contentNonce: randomBytes(16),
                ciphertextSize: size,
            },
            multipartId: `mp-${objectId}`,
            expiresAt: new Date(Date.now() + 3600_000),
        });
        if (begun.status !== 'ok') throw new Error(begun.status);
        expect((await storage()).reserved).toBe(size);
        await drive.trashNode({ workspaceId: account.workspaceId, nodeId: target.node.id });
        expect(
            (await drive.purgeNode({ workspaceId: account.workspaceId, nodeId: target.node.id }))
                .status,
        ).toBe('ok');
        expect(await storage()).toEqual({ used: 0n, reserved: 0n });
        expect((await drive.getUpload(account.workspaceId, begun.uploadId))?.status).toBe(
            'aborted',
        );
        const queued = await outboxHas(objectId);
        expect(queued?.published).toBe(false);
    });

    test('one that is completing is left as it is, and lets go of what it holds once it finds the file gone', async () => {
        const own = driveOf(account.workspaceId, account.userId);
        const top = { id: rootId, key: randomBytes(32), epoch: rootEpoch };
        const target = await own.file(top);
        const [open, completing] = [
            await own.upload({ onto: target }),
            await own.upload({ onto: target }),
        ];
        await drive.startCompleting(account.workspaceId, completing.uploadId);
        const size = (await storage()).reserved / 2n;
        await drive.trashNode({ workspaceId: account.workspaceId, nodeId: target.id });
        await drive.purgeNode({ workspaceId: account.workspaceId, nodeId: target.id });
        const statusOf = async ({ uploadId }: { uploadId: string }) =>
            (await drive.getUpload(account.workspaceId, uploadId))?.status;
        expect([await statusOf(open), await statusOf(completing)]).toEqual([
            'aborted',
            'completing',
        ]);
        expect(await storage()).toEqual({ used: 0n, reserved: size });
        const versions = await db
            .select({ status: fileVersions.status })
            .from(fileVersions)
            .where(eq(fileVersions.nodeId, target.id));
        expect(versions.map((version) => version.status).sort()).toEqual([
            'pending',
            'purged',
            'purged',
        ]);
        const done = await drive.finishCompleting(account.workspaceId, completing.uploadId, size);
        expect(done.status).not.toBe('published');
        expect(await storage()).toEqual({ used: 0n, reserved: 0n });
    });

    test('a folder deleted forever takes a trashed item inside it along: nothing listed, nothing left', async () => {
        const top = await folder(rootId, rootEpoch);
        const inner = await file(top.id, top.keyEpoch, 1n * MiB);
        // The file goes to the trash first, then its folder; delete forever on the folder.
        await drive.trashNode({ workspaceId: account.workspaceId, nodeId: inner.node.id });
        await drive.trashNode({ workspaceId: account.workspaceId, nodeId: top.id });
        expect(
            (await drive.purgeNode({ workspaceId: account.workspaceId, nodeId: top.id })).status,
        ).toBe('ok');
        // Until the fan-out reaches it the file is a trashed row under a purged folder:
        // gone to the person, never pending, never a reason to click again.
        expect((await drive.listTrash({ workspaceId: account.workspaceId })).items).toEqual([]);
        expect(await drive.emptyTrash(account.workspaceId)).toEqual({
            status: 'ok',
            purged: 0,
            remaining: 0,
        });
        expect(await drive.purgeDescendants(1000)).toBe(1);
        expect(await storage()).toEqual({ used: 0n, reserved: 0n });
    });

    test('empty trash drains in batches and reports what remains', async () => {
        const nodes = [];
        for (let i = 0; i < 5; i++) nodes.push(await file(rootId, rootEpoch, 1n * MiB));
        for (const entry of nodes)
            await drive.trashNode({ workspaceId: account.workspaceId, nodeId: entry.node.id });
        const first = await drive.emptyTrash(account.workspaceId, { limit: 2 });
        expect(first).toEqual({ status: 'ok', purged: 2, remaining: 3 });
        const second = await drive.emptyTrash(account.workspaceId, { limit: 10 });
        expect(second).toEqual({ status: 'ok', purged: 3, remaining: 0 });
        expect(await storage()).toEqual({ used: 0n, reserved: 0n });
    });
});

describe('the sweeps', () => {
    test('trash past retention is purged, younger trash is not', async () => {
        const old = await file(rootId, rootEpoch, 1n * MiB);
        const young = await file(rootId, rootEpoch, 1n * MiB);
        await drive.trashNode({ workspaceId: account.workspaceId, nodeId: old.node.id });
        await drive.trashNode({ workspaceId: account.workspaceId, nodeId: young.node.id });
        await db
            .update(driveNodes)
            .set({ trashedAt: sql`now() - interval '31 days'` })
            .where(eq(driveNodes.id, old.node.id));
        expect(await drive.purgeExpiredTrash(30)).toBe(1);
        expect(await storage()).toEqual({ used: young.ciphertext, reserved: 0n });
        expect(await drive.purgeExpiredTrash(30)).toBe(0);
    });

    test('how long it has been in the trash is asked again as it goes', async () => {
        const { node, ciphertext } = await file(rootId, rootEpoch, 1n * MiB);
        await drive.trashNode({ workspaceId: account.workspaceId, nodeId: node.id });
        await db
            .update(driveNodes)
            .set({ trashedAt: sql`now() - interval '31 days'` })
            .where(eq(driveNodes.id, node.id));
        const job = behindRow(
            {
                text: 'select 1 from workspaces where id = $1 for update',
                values: [account.workspaceId],
            },
            () => drive.purgeExpiredTrash(30),
            // The job has its list by now: put back and in the trash again.
            (held) =>
                held.query('update drive_nodes set trashed_at = clock_timestamp() where id = $1', [
                    node.id,
                ]),
        );
        expect(await job).toBe(0);
        expect(await storage()).toEqual({ used: ciphertext, reserved: 0n });
    });

    test('a superseded version past retention is purged; the current one never is', async () => {
        const first = await file(rootId, rootEpoch, 1n * MiB);
        // A second version supersedes the first.
        const objectId = randomUUID();
        const size = 2n * MiB + 16n;
        const begun = await signed.beginUpload({
            workspaceId: account.workspaceId,
            userId: account.userId,
            node: {
                existing: true,
                id: first.node.id,
                keyEpoch: first.node.keyEpoch,
                expectedVersionId: first.node.currentVersionId,
            },
            version: { id: randomUUID(), contentKeyEnvelope: keyEnvelope() },
            object: {
                id: objectId,
                objectKey: `ws/${account.workspaceId}/${objectId}`,
                contentSuite: 2,
                chunkSize: Number(8n * MiB),
                chunkCount: 1,
                contentNonce: randomBytes(16),
                ciphertextSize: size,
            },
            multipartId: `mp-${objectId}`,
            expiresAt: new Date(Date.now() + 3600_000),
        });
        if (begun.status !== 'ok') throw new Error(begun.status);
        await drive.startCompleting(account.workspaceId, begun.uploadId);
        const published = await drive.finishCompleting(account.workspaceId, begun.uploadId, size);
        if (published.status !== 'published') throw new Error(published.status);
        // Both versions look old; only the superseded one may go.
        await db
            .update(fileVersions)
            .set({ supersededAt: sql`now() - interval '40 days'` })
            .where(eq(fileVersions.nodeId, first.node.id));
        expect(await cleared()).toBe(1);
        expect(await storage()).toEqual({ used: size, reserved: 0n });
        const [current] = await db
            .select({ status: fileVersions.status })
            .from(fileVersions)
            .where(eq(fileVersions.id, published.node.currentVersionId!));
        expect(current?.status).toBe('ready');
        expect(await outboxHas(first.objectId)).not.toBeNull();
        expect(await outboxHas(objectId)).toBeNull();
    });

    test('tombstones go leaves first once their window has passed, live rows never', async () => {
        const top = await folder(rootId, rootEpoch);
        const inner = await folder(top.id, top.keyEpoch);
        await drive.trashNode({ workspaceId: account.workspaceId, nodeId: top.id });
        await drive.purgeNode({ workspaceId: account.workspaceId, nodeId: top.id });
        await drive.purgeDescendants(1000);
        await db
            .update(driveNodes)
            .set({ purgedAt: sql`now() - interval '91 days'` })
            .where(eq(driveNodes.id, top.id));
        // The parent is old enough but still has a child tombstone: nothing goes yet.
        expect(await drive.deleteExpiredTombstones(90)).toBe(0);
        await db
            .update(driveNodes)
            .set({ purgedAt: sql`now() - interval '91 days'` })
            .where(eq(driveNodes.id, inner.id));
        // What a client's cursor has to know: the feed at a cursor older than the
        // dropped tombstone says start over; at or past it, and from zero, it does not.
        const dropped = (
            await db
                .select({ seq: driveNodes.changeSeq })
                .from(driveNodes)
                .where(eq(driveNodes.id, inner.id))
        )[0]!.seq!;
        expect(await drive.deleteExpiredTombstones(90)).toBe(1);
        expect(
            (await ownFeed({ workspaceId: account.workspaceId, since: dropped - 1 })).resync,
        ).toBe(true);
        expect((await ownFeed({ workspaceId: account.workspaceId, since: dropped })).resync).toBe(
            false,
        );
        expect((await ownFeed({ workspaceId: account.workspaceId, since: 0 })).resync).toBe(false);
        expect(await drive.deleteExpiredTombstones(90)).toBe(1);
        expect(await drive.deleteExpiredTombstones(90)).toBe(0);
        const [root] = await db
            .select({ id: driveNodes.id })
            .from(driveNodes)
            .where(eq(driveNodes.id, rootId));
        expect(root).toBeDefined();
    });

    test('the outbox waits for the replica on published objects and not on unpublished ones', async () => {
        const published = await file(rootId, rootEpoch, 1n * MiB);
        await drive.trashNode({ workspaceId: account.workspaceId, nodeId: published.node.id });
        await drive.purgeNode({ workspaceId: account.workspaceId, nodeId: published.node.id });
        const pending = await drive.listPendingObjectDeletions();
        expect(pending.map((row) => [row.objectId, row.published, row.replicated])).toEqual([
            [published.objectId, true, false],
        ]);
        // Replication catches up on the retired object's row, then the primary may go.
        expect((await drive.listUnreplicatedObjects()).map((r) => r.objectId)).toEqual([
            published.objectId,
        ]);
        await drive.markObjectReplicated((await drive.listUnreplicatedObjects())[0]!);
        expect((await drive.listPendingObjectDeletions())[0]?.replicated).toBe(true);
        const undoUntil = new Date(Date.now() + 1000);
        await drive.markPrimaryDeleted(published.objectId, undoUntil);
        expect(await drive.listPendingObjectDeletions()).toEqual([]);
        expect(await drive.listReplicaDeletionsDue()).toEqual([]);
        await db
            .update(driveObjectDeletions)
            .set({ deleteReplicaAfter: sql`now() - interval '1 minute'` })
            .where(eq(driveObjectDeletions.objectId, published.objectId));
        expect((await drive.listReplicaDeletionsDue()).map((r) => r.objectId)).toEqual([
            published.objectId,
        ]);
        await drive.markObjectDeletionDone(published.objectId);
        expect(await drive.listReplicaDeletionsDue()).toEqual([]);
        // Without a replica the row is done the moment the primary is gone.
        const other = await file(rootId, rootEpoch, 1n * MiB);
        await drive.trashNode({ workspaceId: account.workspaceId, nodeId: other.node.id });
        await drive.purgeNode({ workspaceId: account.workspaceId, nodeId: other.node.id });
        await drive.markPrimaryDeleted(other.objectId, null);
        expect((await outboxHas(other.objectId))?.doneAt).not.toBeNull();
    });

    test.each(['copy', 'deletion'] as const)(
        'a copy that begins while its file is deleted is on the outbox row, the %s first',
        async (first) => {
            const one = await file(rootId, rootEpoch, 1n * MiB);
            const workspaceId = account.workspaceId;
            await drive.trashNode({ workspaceId, nodeId: one.node.id });
            const purge = () => drive.purgeNode({ workspaceId, nodeId: one.node.id });
            expect(await copyRacesDeletion(first, one.objectId, purge, drive.beginCopy)).toBe(true);

            // A whole drive's deletion.
            const other = await file(rootId, rootEpoch, 1n * MiB);
            const whole = () =>
                db.transaction(async (tx) => {
                    await retireWorkspaceObjects(tx, workspaceId);
                    await tx.delete(driveObjects).where(eq(driveObjects.id, other.objectId));
                });
            await db.delete(fileVersions).where(eq(fileVersions.objectId, other.objectId));
            expect(await copyRacesDeletion(first, other.objectId, whole, drive.beginCopy)).toBe(
                true,
            );
        },
    );

    test('no copy begins of what is deleted, copied already or no file yet', async () => {
        const one = await file(rootId, rootEpoch, 1n * MiB);
        const status = (value: 'pending' | 'ready') =>
            db.update(driveObjects).set({ status: value }).where(eq(driveObjects.id, one.objectId));
        await status('pending');
        expect(await drive.beginCopy(one.objectId)).toBe(false);
        await status('ready');
        expect(await drive.beginCopy(one.objectId)).toBe(true);
        await drive.markObjectReplicated((await drive.listUnreplicatedObjects())[0]!);
        expect(await drive.beginCopy(one.objectId)).toBe(false);
        expect(await drive.beginCopy(randomUUID())).toBe(false);
    });

    test('an operator’s count of queued deletions leaves out those that only wait out a window', async () => {
        const one = await file(rootId, rootEpoch, 1n * MiB);
        await drive.trashNode({ workspaceId: account.workspaceId, nodeId: one.node.id });
        await drive.purgeNode({ workspaceId: account.workspaceId, nodeId: one.node.id });
        expect((await getOverview()).outbox.pending).toBe(1);
        await drive.markPrimaryDeleted(one.objectId, new Date(Date.now() + 1000));
        expect((await outboxHas(one.objectId))?.doneAt).toBeNull();
        expect((await getOverview()).outbox.pending).toBe(0);
        // Its window over and the replica still not told, it is late.
        await db
            .update(driveObjectDeletions)
            .set({ deleteReplicaAfter: sql`now() - interval '1 minute'` })
            .where(eq(driveObjectDeletions.objectId, one.objectId));
        expect((await getOverview()).outbox.pending).toBe(1);
        await drive.markObjectDeletionDone(one.objectId);
        expect((await getOverview()).outbox.pending).toBe(0);
    });

    test('the usage audit reports drift and nothing when the books balance', async () => {
        await file(rootId, rootEpoch, 1n * MiB);
        expect(await drive.auditUsage(1000)).toEqual([]);
        await db
            .update(workspaceStorage)
            .set({ usedBytes: sql`${workspaceStorage.usedBytes} + 1` })
            .where(eq(workspaceStorage.workspaceId, account.workspaceId));
        const drift = await drive.auditUsage(1000);
        expect(drift.map((d) => d.workspaceId)).toEqual([account.workspaceId]);
        expect(drift[0]!.usedBytes - drift[0]!.computedBytes).toBe(1n);
    });

    describe('what a person can free', () => {
        test('the breakdown counts trash, including inside trashed folders, and earlier versions apart', async () => {
            const top = await folder(rootId, rootEpoch);
            const inTop = await file(top.id, top.keyEpoch, 2n * MiB);
            const loose = await file(rootId, rootEpoch, 1n * MiB);
            const versioned = await file(rootId, rootEpoch, 1n * MiB);
            // A second version of `versioned` makes the first one superseded.
            const { objectId, ciphertext: size } = await replace(versioned.node, 3n * MiB);
            await drive.trashNode({ workspaceId: account.workspaceId, nodeId: top.id });
            await drive.trashNode({ workspaceId: account.workspaceId, nodeId: loose.node.id });

            const breakdown = await drive.getStorageBreakdown(account.workspaceId);
            expect(breakdown.trashBytes).toBe(inTop.ciphertext + loose.ciphertext);
            expect(breakdown.trashItems).toBe(3);
            expect(breakdown.supersededBytes).toBe(versioned.ciphertext);
            expect(breakdown.supersededVersions).toBe(1);

            // By a web server whose clock is ahead of the database's.
            await db
                .update(fileVersions)
                .set({ supersededAt: sql`now() + interval '5 seconds'` })
                .where(eq(fileVersions.id, versioned.node.currentVersionId!));

            // Discarding earlier versions frees exactly that, in this workspace only, and keeps the current one.
            expect(
                await drive.discardSupersededVersions(account.workspaceId, account.userId),
            ).toEqual({ status: 'ok', purged: 1 });
            expect(await storage()).toEqual({
                used: inTop.ciphertext + loose.ciphertext + size,
                reserved: 0n,
            });
            expect((await drive.getStorageBreakdown(account.workspaceId)).supersededBytes).toBe(0n);
            const listing = await drive.listChildren({
                workspaceId: account.workspaceId,
                parentId: rootId,
            });
            if (listing.status !== 'ok') throw new Error(listing.status);
            expect(
                listing.children.find((c) => c.id === versioned.node.id)?.currentVersion?.objectId,
            ).toBe(objectId);
        });

        test('removing earlier versions frees what it says, those of files in the Trash too', async () => {
            const top = await folder(rootId, rootEpoch);
            const kept = await file(rootId, rootEpoch, 1n * MiB);
            const trashed = await file(top.id, top.keyEpoch, 2n * MiB);
            const keptNow = await replace(kept.node, 3n * MiB);
            const trashedNow = await replace(trashed.node, 4n * MiB);
            await drive.trashNode({ workspaceId: account.workspaceId, nodeId: top.id });

            const breakdown = await drive.getStorageBreakdown(account.workspaceId);
            // The parts the page adds up stay apart: the Trash has everything of its own files.
            expect(breakdown.trashBytes).toBe(trashed.ciphertext + trashedNow.ciphertext);
            expect(breakdown.supersededBytes).toBe(kept.ciphertext);
            expect(breakdown.removableBytes).toBe(kept.ciphertext + trashed.ciphertext);

            // A batch that took the only one outside the Trash isn't the last.
            const { workspaceId, userId } = account;
            await drive.discardSupersededVersions(workspaceId, userId, { limit: 1 });
            const between = await drive.getStorageBreakdown(workspaceId);
            expect(between.supersededVersions).toBe(0);
            expect(between.removableVersions).toBe(1);
            await drive.discardSupersededVersions(workspaceId, userId, { limit: 1 });
            const after = await drive.getStorageBreakdown(workspaceId);
            expect([after.removableVersions, after.removableBytes]).toEqual([0, 0n]);
            expect((await storage()).used).toBe(keptNow.ciphertext + trashedNow.ciphertext);
        });
    });
});

/* docs/editable-links-design.md 3: what was sent through a link and still waits goes with its folder only by hand. */
describe('the Trash’s clean-up, with files sent through links', () => {
    let d: Awaited<ReturnType<typeof driveWithInbox>>;
    let ws: { workspaceId: string; writer: string };
    beforeEach(async () => {
        d = await driveWithInbox();
        ws = { workspaceId: d.owner.workspaceId, writer: d.owner.userId };
    });
    /* In the Trash for that many days. */
    async function trashed(nodeId: string, days = 31) {
        expect((await drive.trashNode({ ...ws, nodeId })).status).toBe('ok');
        await db
            .update(driveNodes)
            .set({ trashedAt: sql`now() - make_interval(days => ${days})` })
            .where(eq(driveNodes.id, nodeId));
    }
    /* All of what the job does about the Trash; how many of its items went. */
    async function swept(limit?: number) {
        const gone = await drive.purgeExpiredTrash(30, limit);
        while (await drive.purgeDescendants());
        return gone;
    }
    const sent = async () => (await db.select().from(driveSentFiles)).map(({ id }) => id);
    const listed = async () => (await listWaitingFiles(ws.writer)).rows.map(({ id }) => id);
    const upload = async (on: Awaited<ReturnType<typeof d.link>>) => {
        const input = sentFileInput(on);
        expect((await beginSentFile(input)).status).toBe('ok');
        return input;
    };

    test('a folder stays while one waits two folders down, and has it still when it is put back', async () => {
        const deep = await d.folder(await d.folder(d.inbox));
        const file = await d.waiting(await d.link({ nodeId: deep.id }));
        const before = await d.storage();
        await trashed(d.inbox.id);
        expect(await swept()).toBe(0);
        expect(await d.storage()).toEqual(before);
        expect((await drive.restoreNode({ ...ws, nodeId: d.inbox.id })).status).toBe('ok');
        expect(await listed()).toEqual([file.id]);
        await d.takenIn(file, deep);
    });

    test('those that stay hold up none of the others, nor what was in the Trash before them', async () => {
        const inside = await d.folder(d.inbox);
        await trashed(inside.id);
        await d.waiting(await d.link());
        await trashed(d.inbox.id, 50);
        const other = await d.folder(d.top);
        await trashed(other.id, 40);
        expect(await swept(1)).toBe(1);
        expect(await swept(1)).toBe(1);
        expect(await swept(1)).toBe(0);
        const left = (await drive.listTrash(ws)).items.map(({ node }) => node.id);
        expect(left).toEqual([d.inbox.id]);
    });

    test('one that only comes as the job has its list keeps the folder', async () => {
        const file = await upload(await d.link());
        await startReceiving(file.visit, file.id, file.object.id, file.box);
        await trashed(d.inbox.id);
        const job = behindRow(
            { text: 'select 1 from workspaces where id = $1 for update', values: [ws.workspaceId] },
            () => drive.purgeExpiredTrash(30),
            // As if the folder was put back for a moment: nothing comes while it is in the Trash.
            async (held) => {
                await held.query(
                    `update drive_sent_files set status = 'waiting', received_at = clock_timestamp(),
                         multipart_id = null, expires_at = null, completing_at = null
                     where id = $1`,
                    [file.id],
                );
                await held.query(
                    `update workspace_storage set used_bytes = reserved_bytes, reserved_bytes = 0
                     where workspace_id = $1`,
                    [ws.workspaceId],
                );
            },
        );
        expect(await job).toBe(0);
        expect(await sent()).toEqual([file.id]);
    });

    test('it goes once nothing waits: taken in, deleted by who made the link, or never whole', async () => {
        const link = await d.link();
        const [taken, unwanted] = [await d.waiting(link), await d.waiting(link)];
        await d.takenIn(taken);
        await upload(link);
        const half = await upload(link);
        await startReceiving(half.visit, half.id, half.object.id, half.box);
        await trashed(d.inbox.id);
        expect(await swept()).toBe(0);
        const at = { workspaceId: ws.workspaceId, linkId: link.id, id: unwanted.id };
        expect(await deleteWaitingFile(ws.writer, at)).toBe('deleted');
        expect(await swept()).toBe(1);
        expect(await sent()).toEqual([]);
        expect(await d.storage()).toEqual({ used: 0n, reserved: 0n });
    });

    test('somebody told of what waits deletes it at once', async () => {
        await d.waiting(await d.link());
        await trashed(d.inbox.id);
        expect(await swept()).toBe(0);
        const waiting = await waitingCounts(ws.writer);
        const gone = await drive.purgeNode({ ...ws, nodeId: d.inbox.id, waiting });
        expect(gone.status).toBe('ok');
        expect(await sent()).toEqual([]);
    });
});
