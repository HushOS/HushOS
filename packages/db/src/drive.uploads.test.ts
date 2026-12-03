import { randomBytes, randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, test } from 'vitest';
import {
    closeDatabase,
    createTestAccount,
    createTestIdentity,
    resetDatabase,
} from '../test/helpers';
import * as signed from '../test/signed';
import { db } from './client';
import * as drive from './drive';
import {
    driveNodes,
    driveObjectDeletions,
    driveObjects,
    driveUploads,
    fileVersions,
    workspaceKeys,
    workspaceStorage,
} from './schema';

/*
 * The upload protocol's accounting and state machine against a real database:
 * reservation and quota, invisibility until publish, the three-step complete,
 * conflicts that keep bytes reserved, version retention, and abort/expiry.
 * The store is not involved; the caller passes the size it reported.
 */

const MiB = 1024n * 1024n;
const keyEnvelope = () => randomBytes(72);
const metadataEnvelope = () => randomBytes(100);

let account: Awaited<ReturnType<typeof createTestAccount>>;
let rootId: string;
let rootEpoch: number;

async function epoch() {
    const range = await drive.allocateKeyEpochs(account.workspaceId, 1);
    return range!.from;
}

async function storage() {
    const [row] = await db
        .select()
        .from(workspaceStorage)
        .where(eq(workspaceStorage.workspaceId, account.workspaceId));
    return { used: row!.usedBytes, reserved: row!.reservedBytes };
}

/* Begins an upload of `plaintext` bytes as a new file under the root, or a new version of `nodeId`. */
async function begin(
    plaintext: bigint,
    existing?: {
        nodeId: string;
        keyEpoch: number;
        expectedVersionId: string | null;
        expectedParentId?: string | null;
    },
    framing?: { contentSuite: number; chunkCount: number; ciphertextSize: bigint },
    /* A new file's folder, when not the root, and the key epoch it is sealed under. */
    into?: { parentId: string; parentKeyEpoch: number },
    /* Who uploads it, when not the owner. */
    userId = account.userId,
) {
    const chunkCount =
        framing?.chunkCount ??
        Number(plaintext === 0n ? 1n : (plaintext + 8n * MiB - 1n) / (8n * MiB));
    const ciphertext = framing?.ciphertextSize ?? plaintext + 16n * BigInt(chunkCount);
    const objectId = randomUUID();
    const result = await signed.beginUpload({
        workspaceId: account.workspaceId,
        userId,
        node: existing
            ? {
                  existing: true,
                  id: existing.nodeId,
                  keyEpoch: existing.keyEpoch,
                  expectedVersionId: existing.expectedVersionId,
                  ...(existing.expectedParentId !== undefined && {
                      expectedParentId: existing.expectedParentId,
                  }),
              }
            : {
                  existing: false,
                  id: randomUUID(),
                  parentId: into?.parentId ?? rootId,
                  envelopes: {
                      keyEpoch: await epoch(),
                      parentKeyEpoch: into?.parentKeyEpoch ?? rootEpoch,
                      keyEnvelope: keyEnvelope(),
                      metadataEnvelope: metadataEnvelope(),
                  },
              },
        version: { id: randomUUID(), contentKeyEnvelope: keyEnvelope() },
        object: {
            id: objectId,
            objectKey: `ws/${account.workspaceId}/${objectId}`,
            contentSuite: framing?.contentSuite ?? 2,
            chunkSize: Number(8n * MiB),
            chunkCount,
            contentNonce: randomBytes(16),
            ciphertextSize: ciphertext,
        },
        multipartId: `mp-${objectId}`,
        expiresAt: new Date(Date.now() + 24 * 3600 * 1000),
    });
    return { result, ciphertext, objectId };
}

async function publish(uploadId: string, size: bigint) {
    const started = await drive.startCompleting(account.workspaceId, uploadId);
    expect(started.status).toBe('ok');
    return drive.finishCompleting(account.workspaceId, uploadId, size);
}

beforeEach(async () => {
    await resetDatabase();
    account = await createTestAccount({ quotaBytes: 100n * MiB });
    await createTestIdentity(account.userId);
    // The owner holds the workspace's key, as every owner does: it is how they may write in it.
    await db.insert(workspaceKeys).values({
        workspaceId: account.workspaceId,
        userId: account.userId,
        keyVersion: 1,
        wrappingSalt: randomBytes(32),
        wrappingNonce: randomBytes(24),
        encryptedKey: randomBytes(48),
    });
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

describe('begin', () => {
    test('reserves the ciphertext size and refuses what the allowance cannot hold', async () => {
        const first = await begin(60n * MiB);
        expect(first.result.status).toBe('ok');
        expect((await storage()).reserved).toBe(first.ciphertext);
        const second = await begin(60n * MiB);
        expect(second.result.status).toBe('over-quota');
        if (second.result.status === 'over-quota')
            expect(second.result.free).toBe(100n * MiB - first.ciphertext);
        // Reads are never blocked: the reservation is exactly what was granted, nothing more.
        expect((await storage()).reserved).toBe(first.ciphertext);
        expect((await storage()).used).toBe(0n);
    });

    test('a file being uploaded is invisible until its version is ready', async () => {
        const { result } = await begin(1n * MiB);
        if (result.status !== 'ok') throw new Error(result.status);
        const listing = await drive.listChildren({
            workspaceId: account.workspaceId,
            parentId: rootId,
        });
        if (listing.status === 'ok') expect(listing.children).toHaveLength(0);
        const upload = await drive.getUpload(account.workspaceId, result.uploadId);
        expect(upload?.status).toBe('open');
        expect(upload?.newNode).toBe(true);
    });

    test('a new version must name the version it saw and the current key epoch', async () => {
        const { result, ciphertext } = await begin(1n * MiB);
        if (result.status !== 'ok') throw new Error(result.status);
        const published = await publish(result.uploadId, ciphertext);
        expect(published.status).toBe('published');
        if (published.status !== 'published') return;
        const node = published.node;
        const stale = await begin(1n * MiB, {
            nodeId: node.id,
            keyEpoch: node.keyEpoch,
            expectedVersionId: null,
        });
        expect(stale.result.status).toBe('stale');
        const rotated = await begin(1n * MiB, {
            nodeId: node.id,
            keyEpoch: node.keyEpoch + 1,
            expectedVersionId: node.currentVersionId,
        });
        expect(rotated.result.status).toBe('stale');
        const ok = await begin(1n * MiB, {
            nodeId: node.id,
            keyEpoch: node.keyEpoch,
            expectedVersionId: node.currentVersionId,
        });
        expect(ok.result.status).toBe('ok');
    });
});

describe('complete', () => {
    test('publishes: bytes move from reserved to used, the node appears with its version', async () => {
        const { result, ciphertext, objectId } = await begin(3n * MiB);
        if (result.status !== 'ok') throw new Error(result.status);
        const published = await publish(result.uploadId, ciphertext);
        expect(published.status).toBe('published');
        expect(await storage()).toEqual({ used: ciphertext, reserved: 0n });
        const listing = await drive.listChildren({
            workspaceId: account.workspaceId,
            parentId: rootId,
        });
        if (listing.status !== 'ok') throw new Error(listing.status);
        expect(listing.children).toHaveLength(1);
        expect(listing.children[0]!.currentVersion?.objectId).toBe(objectId);
        expect(listing.children[0]!.currentVersion?.status).toBe('ready');
        expect(listing.children[0]!.changeSeq).not.toBeNull();
        expect((await drive.getUpload(account.workspaceId, result.uploadId))?.status).toBe(
            'completed',
        );
        // A repeated call is answered, not re-applied.
        const again = await drive.finishCompleting(
            account.workspaceId,
            result.uploadId,
            ciphertext,
        );
        expect(again.status).toBe('completed');
        expect(await storage()).toEqual({ used: ciphertext, reserved: 0n });
    });

    test('a store size that differs from the reservation aborts and queues the object', async () => {
        const { result, ciphertext, objectId } = await begin(2n * MiB);
        if (result.status !== 'ok') throw new Error(result.status);
        const mismatch = await publish(result.uploadId, ciphertext - 1n);
        expect(mismatch.status).toBe('size-mismatch');
        expect(await storage()).toEqual({ used: 0n, reserved: 0n });
        expect(await db.select().from(driveNodes).where(eq(driveNodes.kind, 'file'))).toHaveLength(
            0,
        );
        const [queued] = await db
            .select()
            .from(driveObjectDeletions)
            .where(eq(driveObjectDeletions.objectId, objectId));
        expect(queued?.published).toBe(false);
    });

    test('an upload whose precondition moved is conflicted and keeps its reservation', async () => {
        const first = await begin(1n * MiB);
        if (first.result.status !== 'ok') throw new Error(first.result.status);
        const published = await publish(first.result.uploadId, first.ciphertext);
        if (published.status !== 'published') throw new Error(published.status);
        const node = published.node;
        const v1 = node.currentVersionId;
        // Two clients both start from v1.
        const a = await begin(1n * MiB, {
            nodeId: node.id,
            keyEpoch: node.keyEpoch,
            expectedVersionId: v1,
        });
        const b = await begin(1n * MiB, {
            nodeId: node.id,
            keyEpoch: node.keyEpoch,
            expectedVersionId: v1,
        });
        if (a.result.status !== 'ok' || b.result.status !== 'ok') throw new Error('begin');
        expect((await publish(a.result.uploadId, a.ciphertext)).status).toBe('published');
        const loser = await publish(b.result.uploadId, b.ciphertext);
        expect(loser.status).toBe('conflicted');
        expect((await storage()).reserved).toBe(b.ciphertext);
        expect((await drive.getUpload(account.workspaceId, b.result.uploadId))?.status).toBe(
            'conflicted',
        );
        // Abort releases the reservation and queues the object that reached the store.
        const aborted = await drive.abortUpload(account.workspaceId, b.result.uploadId);
        expect(aborted.status).toBe('ok');
        expect((await storage()).reserved).toBe(0n);
        const [queued] = await db
            .select()
            .from(driveObjectDeletions)
            .where(eq(driveObjectDeletions.objectId, b.objectId));
        expect(queued?.published).toBe(false);
    });

    test('a sibling goes beside a shared file only for an editor of the folder, not of the file alone', async () => {
        const guest = await createTestAccount();
        await createTestIdentity(guest.userId);
        const first = await begin(1n * MiB);
        if (first.result.status !== 'ok') throw new Error(first.result.status);
        const published = await publish(first.result.uploadId, first.ciphertext);
        if (published.status !== 'published') throw new Error(published.status);
        const { node } = published;
        const share = async (nodeId: string, keyEpoch: number, role: 'viewer' | 'editor') => {
            const made = await drive.createShare({
                workspaceId: account.workspaceId,
                nodeId,
                granterUserId: account.userId,
                granteeUserId: guest.userId,
                role,
                keyEpoch,
                shareEnvelope: randomBytes(4565),
            });
            expect(made.status).toBe('ok');
        };
        await share(node.id, node.keyEpoch, 'editor');
        // The guest replaces the file; the owner's own version lands first.
        const over = {
            nodeId: node.id,
            keyEpoch: node.keyEpoch,
            expectedVersionId: node.currentVersionId,
        };
        const guests = await begin(2n * MiB, over, undefined, undefined, guest.userId);
        const owners = await begin(1n * MiB, over);
        if (guests.result.status !== 'ok' || owners.result.status !== 'ok')
            throw new Error('begin');
        const { uploadId } = guests.result;
        expect((await publish(owners.result.uploadId, owners.ciphertext)).status).toBe('published');
        expect((await publish(uploadId, guests.ciphertext)).status).toBe('conflicted');
        const before = await storage();
        const attach = async () =>
            signed.attachUpload(account.workspaceId, uploadId, {
                mode: 'sibling',
                userId: guest.userId,
                node: {
                    id: randomUUID(),
                    parentId: rootId,
                    keyEpoch: await epoch(),
                    parentKeyEpoch: rootEpoch,
                    keyEnvelope: keyEnvelope(),
                    metadataEnvelope: metadataEnvelope(),
                },
                contentKeyEnvelope: keyEnvelope(),
            });
        const children = async () => {
            const listing = await drive.listChildren({
                workspaceId: account.workspaceId,
                parentId: rootId,
            });
            if (listing.status !== 'ok') throw new Error(listing.status);
            return listing.children.length;
        };
        // The folder isn't shared with them, and then only to view.
        expect((await attach()).status).toBe('not-found');
        await share(rootId, rootEpoch, 'viewer');
        expect((await attach()).status).toBe('forbidden');
        expect(await children()).toBe(1);
        expect(await storage()).toEqual(before);
        // An editor of the folder: the same bytes go beside the file.
        await share(rootId, rootEpoch, 'editor');
        expect((await attach()).status).toBe('published');
        expect(await children()).toBe(2);
    });

    test('a conflicted upload attaches as a sibling when the version moved, never over the winner', async () => {
        const first = await begin(1n * MiB);
        if (first.result.status !== 'ok') throw new Error(first.result.status);
        const published = await publish(first.result.uploadId, first.ciphertext);
        if (published.status !== 'published') throw new Error(published.status);
        const node = published.node;
        const v1 = node.currentVersionId;
        const a = await begin(2n * MiB, {
            nodeId: node.id,
            keyEpoch: node.keyEpoch,
            expectedVersionId: v1,
        });
        const b = await begin(3n * MiB, {
            nodeId: node.id,
            keyEpoch: node.keyEpoch,
            expectedVersionId: v1,
        });
        if (a.result.status !== 'ok' || b.result.status !== 'ok') throw new Error('begin');
        const winner = await publish(a.result.uploadId, a.ciphertext);
        if (winner.status !== 'published') throw new Error(winner.status);
        expect((await publish(b.result.uploadId, b.ciphertext)).status).toBe('conflicted');

        // Same node is refused: the version begin recorded is no longer current.
        const sameNode = await signed.attachUpload(account.workspaceId, b.result.uploadId, {
            mode: 'same-node',
            userId: account.userId,
            keyEpoch: node.keyEpoch,
            contentKeyEnvelope: keyEnvelope(),
        });
        expect(sameNode.status).toBe('conflicted');
        expect((await storage()).reserved).toBe(b.ciphertext);

        // A sibling under the same parent publishes the bytes already at the store.
        const siblingId = randomUUID();
        const attached = await signed.attachUpload(account.workspaceId, b.result.uploadId, {
            mode: 'sibling',
            userId: account.userId,
            node: {
                id: siblingId,
                parentId: rootId,
                keyEpoch: await epoch(),
                parentKeyEpoch: rootEpoch,
                keyEnvelope: keyEnvelope(),
                metadataEnvelope: metadataEnvelope(),
            },
            contentKeyEnvelope: keyEnvelope(),
        });
        expect(attached.status).toBe('published');
        expect(await storage()).toEqual({
            used: first.ciphertext + a.ciphertext + b.ciphertext,
            reserved: 0n,
        });
        const listing = await drive.listChildren({
            workspaceId: account.workspaceId,
            parentId: rootId,
        });
        if (listing.status !== 'ok') throw new Error(listing.status);
        const byId = new Map(listing.children.map((child) => [child.id, child]));
        expect(byId.get(node.id)?.currentVersion?.id).toBe(winner.node.currentVersionId);
        expect(byId.get(siblingId)?.currentVersion?.objectId).toBe(b.objectId);
        expect(byId.get(siblingId)?.currentVersion?.status).toBe('ready');
        expect(byId.get(siblingId)?.changeSeq).not.toBeNull();
        expect((await drive.getUpload(account.workspaceId, b.result.uploadId))?.status).toBe(
            'completed',
        );
        // Attach is not repeatable as a write, and a finished upload cannot be attached again.
        const again = await signed.attachUpload(account.workspaceId, b.result.uploadId, {
            mode: 'same-node',
            userId: account.userId,
            keyEpoch: node.keyEpoch,
            contentKeyEnvelope: keyEnvelope(),
        });
        expect(again.status).toBe('completed');
    });

    test('an epoch race attaches to the same node only with the current epoch and version', async () => {
        const first = await begin(1n * MiB);
        if (first.result.status !== 'ok') throw new Error(first.result.status);
        const published = await publish(first.result.uploadId, first.ciphertext);
        if (published.status !== 'published') throw new Error(published.status);
        const node = published.node;
        const next = await begin(2n * MiB, {
            nodeId: node.id,
            keyEpoch: node.keyEpoch,
            expectedVersionId: node.currentVersionId,
        });
        if (next.result.status !== 'ok') throw new Error(next.result.status);
        // The node's key rotates while the bytes are in flight.
        await db
            .update(driveNodes)
            .set({ keyEpoch: node.keyEpoch + 1 })
            .where(eq(driveNodes.id, node.id));
        expect((await publish(next.result.uploadId, next.ciphertext)).status).toBe('conflicted');

        // An open upload cannot be attached; a stale epoch is refused; the fresh one publishes.
        const open = await begin(1n * MiB);
        if (open.result.status !== 'ok') throw new Error(open.result.status);
        expect(
            (
                await signed.attachUpload(account.workspaceId, open.result.uploadId, {
                    mode: 'same-node',
                    userId: account.userId,
                    keyEpoch: node.keyEpoch,
                    contentKeyEnvelope: keyEnvelope(),
                })
            ).status,
        ).toBe('not-conflicted');
        expect(
            (
                await signed.attachUpload(account.workspaceId, next.result.uploadId, {
                    mode: 'same-node',
                    userId: account.userId,
                    keyEpoch: node.keyEpoch,
                    contentKeyEnvelope: keyEnvelope(),
                })
            ).status,
        ).toBe('stale');
        const freshEnvelope = keyEnvelope();
        const attached = await signed.attachUpload(account.workspaceId, next.result.uploadId, {
            mode: 'same-node',
            userId: account.userId,
            keyEpoch: node.keyEpoch + 1,
            contentKeyEnvelope: freshEnvelope,
        });
        if (attached.status !== 'published') throw new Error(attached.status);
        const row = await drive.getUpload(account.workspaceId, next.result.uploadId);
        expect(attached.node.currentVersionId).toBe(row?.versionId);
        expect(attached.displacedVersionId).toBe(node.currentVersionId);
        const [version] = await db
            .select({ envelope: fileVersions.contentKeyEnvelope, status: fileVersions.status })
            .from(fileVersions)
            .where(eq(fileVersions.id, attached.node.currentVersionId!));
        expect(version?.status).toBe('ready');
        expect(Buffer.from(version!.envelope!).equals(freshEnvelope)).toBe(true);
        expect(await storage()).toEqual({
            used: first.ciphertext + next.ciphertext,
            reserved: open.ciphertext,
        });
    });

    test('a file keeps the current version and the one it displaced; older ones are purged', async () => {
        const first = await begin(1n * MiB);
        if (first.result.status !== 'ok') throw new Error(first.result.status);
        const p1 = await publish(first.result.uploadId, first.ciphertext);
        if (p1.status !== 'published') throw new Error(p1.status);
        let node = p1.node;
        const sizes = [first.ciphertext];
        const objects = [first.objectId];
        for (const size of [2n * MiB, 3n * MiB]) {
            const next = await begin(size, {
                nodeId: node.id,
                keyEpoch: node.keyEpoch,
                expectedVersionId: node.currentVersionId,
            });
            if (next.result.status !== 'ok') throw new Error(next.result.status);
            const published = await publish(next.result.uploadId, next.ciphertext);
            if (published.status !== 'published') throw new Error(published.status);
            node = published.node;
            sizes.push(next.ciphertext);
            objects.push(next.objectId);
        }
        const versions = await db
            .select()
            .from(fileVersions)
            .where(eq(fileVersions.nodeId, node.id));
        expect(versions.filter((version) => version.status === 'ready')).toHaveLength(2);
        const purged = versions.filter((version) => version.status === 'purged');
        expect(purged).toHaveLength(1);
        // The retired object's pointer is cleared; nothing names a key the outbox now owns.
        expect(purged[0]!.objectId).toBeNull();
        expect(versions.find((v) => v.objectId === objects[1])?.supersededAt).not.toBeNull();
        expect(versions.find((v) => v.objectId === objects[2])?.supersededAt).toBeNull();
        expect((await storage()).used).toBe(sizes[1]! + sizes[2]!);
        expect(
            await db.select().from(driveObjects).where(eq(driveObjects.id, objects[0]!)),
        ).toHaveLength(0);
        const [queued] = await db
            .select()
            .from(driveObjectDeletions)
            .where(eq(driveObjectDeletions.objectId, objects[0]!));
        expect(queued?.published).toBe(true);
    });
});

describe('the object row', () => {
    test('a suite 2 object carries no plaintext size, and the store must confirm exactly the declared size', async () => {
        const { result, ciphertext, objectId } = await begin(1n * MiB);
        if (result.status !== 'ok') throw new Error(result.status);
        const [object] = await db
            .select({
                suite: driveObjects.contentSuite,
                plaintextSize: driveObjects.plaintextSize,
                ciphertextSize: driveObjects.ciphertextSize,
            })
            .from(driveObjects)
            .where(eq(driveObjects.id, objectId));
        expect(object).toEqual({ suite: 2, plaintextSize: null, ciphertextSize: ciphertext });
        // One byte over what was declared (a trailer the envelope did not promise, or a
        // padded object) is refused and the reservation goes back.
        const finished = await publish(result.uploadId, ciphertext + 1n);
        expect(finished.status).toBe('size-mismatch');
        expect(await storage()).toEqual({ used: 0n, reserved: 0n });
        const again = await begin(1n * MiB);
        if (again.result.status !== 'ok') throw new Error(again.result.status);
        expect((await publish(again.result.uploadId, again.ciphertext)).status).toBe('published');
        expect(await storage()).toEqual({ used: again.ciphertext, reserved: 0n });
        expect(await drive.auditUsage(50)).toEqual([]);
    });
});

describe('padded objects', () => {
    test('a suite 3 object is stored without a plaintext size and charged its padding', async () => {
        // 1 MiB with a 1000-byte thumbnail: the trailer is 1016 bytes and chunks and
        // trailer together pad to the Padmé bucket 1,081,344; one chunk adds its tag.
        const padded = 1_081_344n + 16n;
        const { result, objectId } = await begin(1n * MiB, undefined, {
            contentSuite: 3,
            chunkCount: 1,
            ciphertextSize: padded,
        });
        if (result.status !== 'ok') throw new Error(result.status);
        const [object] = await db
            .select({
                suite: driveObjects.contentSuite,
                plaintextSize: driveObjects.plaintextSize,
            })
            .from(driveObjects)
            .where(eq(driveObjects.id, objectId));
        expect(object).toEqual({ suite: 3, plaintextSize: null });
        expect(await storage()).toEqual({ used: 0n, reserved: padded });
        expect((await publish(result.uploadId, padded)).status).toBe('published');
        expect(await storage()).toEqual({ used: padded, reserved: 0n });
        expect(await drive.auditUsage(50)).toEqual([]);
    });
});

describe('abort and expiry', () => {
    test('abort releases an open upload and removes its unseen node; completing refuses abort', async () => {
        const { result, ciphertext } = await begin(4n * MiB);
        if (result.status !== 'ok') throw new Error(result.status);
        expect((await storage()).reserved).toBe(ciphertext);
        const started = await drive.startCompleting(account.workspaceId, result.uploadId);
        expect(started.status).toBe('ok');
        expect((await drive.abortUpload(account.workspaceId, result.uploadId)).status).toBe(
            'completing',
        );
        // Finish as the store would report an absent object: abort, and the key still goes
        // through the outbox so the rule "every key is named by a row" holds.
        const finished = await drive.finishCompleting(account.workspaceId, result.uploadId, null);
        expect(finished.status).toBe('size-mismatch');
        expect(await storage()).toEqual({ used: 0n, reserved: 0n });
        expect(await db.select().from(driveNodes).where(eq(driveNodes.kind, 'file'))).toHaveLength(
            0,
        );
        const queued = await db.select().from(driveObjectDeletions);
        expect(queued).toHaveLength(1);
        expect(queued[0]!.published).toBe(false);
        // The node nobody saw is gone without a trace, and its upload record with it.
        expect(await drive.getUpload(account.workspaceId, result.uploadId)).toBeNull();
        expect((await drive.abortUpload(account.workspaceId, result.uploadId)).status).toBe(
            'not-found',
        );
    });

    test('the sweep finds uploads past their expiry and ones stuck completing', async () => {
        const fresh = await begin(1n * MiB);
        const old = await begin(1n * MiB);
        if (fresh.result.status !== 'ok' || old.result.status !== 'ok') throw new Error('begin');
        await db
            .update(driveUploads)
            .set({ expiresAt: new Date(Date.now() - 1000) })
            .where(eq(driveUploads.id, old.result.uploadId));
        const expired = await drive.listExpiredUploads();
        expect(expired.map((row) => row.id)).toEqual([old.result.uploadId]);
        expect((await drive.startCompleting(account.workspaceId, old.result.uploadId)).status).toBe(
            'expired',
        );
    });
});

describe('an editor’s new version, held to the folder it checked', () => {
    /* A file under the root with one published version, and a folder beside it to move it into. */
    async function fileAndFolder() {
        const made = await begin(1n * MiB);
        if (made.result.status !== 'ok') throw new Error(made.result.status);
        await publish(made.result.uploadId, made.ciphertext);
        const [upload] = await db
            .select({ nodeId: driveUploads.nodeId })
            .from(driveUploads)
            .where(eq(driveUploads.id, made.result.uploadId));
        const [file] = await db.select().from(driveNodes).where(eq(driveNodes.id, upload!.nodeId));
        const folderId = randomUUID();
        const folders = await signed.createFolders({
            workspaceId: account.workspaceId,
            userId: account.userId,
            folders: [
                {
                    id: folderId,
                    parentId: rootId,
                    envelopes: {
                        keyEpoch: await epoch(),
                        parentKeyEpoch: rootEpoch,
                        keyEnvelope: keyEnvelope(),
                        metadataEnvelope: metadataEnvelope(),
                    },
                },
            ],
        });
        if (folders.status !== 'created') throw new Error(folders.status);
        return { file: file!, folderId };
    }
    async function move(nodeId: string, parentId: string) {
        const [folder] = await db.select().from(driveNodes).where(eq(driveNodes.id, parentId));
        const moved = await drive.moveNode({
            workspaceId: account.workspaceId,
            nodeId,
            parentId,
            parentKeyEpoch: folder!.keyEpoch,
            keyEnvelope: keyEnvelope(),
        });
        expect(moved.status).toBe('ok');
    }
    const current = async (nodeId: string) =>
        (await db.select().from(driveNodes).where(eq(driveNodes.id, nodeId)))[0]!;

    test('a move between begin and complete is refused, and nothing is published', async () => {
        const { file, folderId } = await fileAndFolder();
        const saved = await begin(1n * MiB, {
            nodeId: file.id,
            keyEpoch: file.keyEpoch,
            expectedVersionId: file.currentVersionId,
            expectedParentId: rootId,
        });
        if (saved.result.status !== 'ok') throw new Error(saved.result.status);
        await move(file.id, folderId);
        const started = await drive.startCompleting(account.workspaceId, saved.result.uploadId);
        expect(started.status === 'ok' && started.stale).toBe(true);
        const finished = await drive.finishCompleting(
            account.workspaceId,
            saved.result.uploadId,
            saved.ciphertext,
        );
        // Named as a file gone from its folder (no current version), never the version it still has.
        expect(finished).toEqual({ status: 'conflicted', currentVersionId: null });
        const after = await current(file.id);
        expect(after.currentVersionId).toBe(file.currentVersionId);
        expect(after.parentId).toBe(folderId);
        // Nor attached in place afterwards.
        const attached = await signed.attachUpload(account.workspaceId, saved.result.uploadId, {
            mode: 'same-node',
            userId: account.userId,
            keyEpoch: file.keyEpoch,
            contentKeyEnvelope: keyEnvelope(),
        });
        expect(attached).toEqual({ status: 'conflicted', currentVersionId: null });
        expect((await current(file.id)).currentVersionId).toBe(file.currentVersionId);
    });

    test('a file already moved when the save begins is refused at begin', async () => {
        const { file, folderId } = await fileAndFolder();
        await move(file.id, folderId);
        const saved = await begin(1n * MiB, {
            nodeId: file.id,
            keyEpoch: file.keyEpoch,
            expectedVersionId: file.currentVersionId,
            expectedParentId: rootId,
        });
        expect(saved.result.status).toBe('stale');
        expect((await current(file.id)).currentVersionId).toBe(file.currentVersionId);
    });

    test('in the folder it checked, the save is published', async () => {
        const { file } = await fileAndFolder();
        const saved = await begin(1n * MiB, {
            nodeId: file.id,
            keyEpoch: file.keyEpoch,
            expectedVersionId: file.currentVersionId,
            expectedParentId: rootId,
        });
        if (saved.result.status !== 'ok') throw new Error(saved.result.status);
        expect((await publish(saved.result.uploadId, saved.ciphertext)).status).toBe('published');
        expect((await current(file.id)).currentVersionId).not.toBe(file.currentVersionId);
    });

    async function trash(nodeId: string) {
        const trashed = await drive.trashNode({ workspaceId: account.workspaceId, nodeId });
        expect(trashed.status).toBe('ok');
    }
    /* A save of `file` held to `parentId`, begun. */
    async function saving(
        file: { id: string; keyEpoch: number; currentVersionId: string | null },
        parentId: string,
    ) {
        const saved = await begin(1n * MiB, {
            nodeId: file.id,
            keyEpoch: file.keyEpoch,
            expectedVersionId: file.currentVersionId,
            expectedParentId: parentId,
        });
        if (saved.result.status !== 'ok') throw new Error(saved.result.status);
        return { uploadId: saved.result.uploadId, ciphertext: saved.ciphertext };
    }
    async function refused(
        file: { id: string; currentVersionId: string | null; keyEpoch: number },
        upload: { uploadId: string; ciphertext: bigint },
    ) {
        const started = await drive.startCompleting(account.workspaceId, upload.uploadId);
        expect(started.status).toBe('ok');
        const finished = await drive.finishCompleting(
            account.workspaceId,
            upload.uploadId,
            upload.ciphertext,
        );
        expect(finished).toEqual({ status: 'conflicted', currentVersionId: null });
        const attached = await signed.attachUpload(account.workspaceId, upload.uploadId, {
            mode: 'same-node',
            userId: account.userId,
            keyEpoch: file.keyEpoch,
            contentKeyEnvelope: keyEnvelope(),
        });
        expect(attached).toEqual({ status: 'conflicted', currentVersionId: null });
        expect((await current(file.id)).currentVersionId).toBe(file.currentVersionId);
    }

    test('a file trashed between begin and complete is refused, and nothing lands in the trash', async () => {
        const { file } = await fileAndFolder();
        const upload = await saving(file, rootId);
        await trash(file.id);
        await refused(file, upload);
    });

    test('a file whose folder was trashed between begin and complete is refused too', async () => {
        const { file, folderId } = await fileAndFolder();
        await move(file.id, folderId);
        const there = await current(file.id);
        const upload = await saving(there, folderId);
        await trash(folderId);
        await refused(there, upload);
    });

    test('a file already in the trash when the save begins is stale, not a new version there', async () => {
        const { file } = await fileAndFolder();
        await trash(file.id);
        const saved = await begin(1n * MiB, {
            nodeId: file.id,
            keyEpoch: file.keyEpoch,
            expectedVersionId: file.currentVersionId,
            expectedParentId: rootId,
        });
        expect(saved.result.status).toBe('stale');
    });

    test('a file trashed and restored before complete is saved as usual', async () => {
        const { file } = await fileAndFolder();
        const upload = await saving(file, rootId);
        await trash(file.id);
        const restored = await drive.restoreNode({
            workspaceId: account.workspaceId,
            nodeId: file.id,
        });
        expect(restored.status).toBe('ok');
        expect((await publish(upload.uploadId, upload.ciphertext)).status).toBe('published');
        expect((await current(file.id)).currentVersionId).not.toBe(file.currentVersionId);
    });

    /* A new file (a copy, a tool's result, an ordinary upload) begun into `folderId`. */
    async function newFileIn(folderId: string) {
        const folder = await current(folderId);
        const made = await begin(1n * MiB, undefined, undefined, {
            parentId: folderId,
            parentKeyEpoch: folder.keyEpoch,
        });
        if (made.result.status !== 'ok') throw new Error(made.result.status);
        const [upload] = await db
            .select({ nodeId: driveUploads.nodeId })
            .from(driveUploads)
            .where(eq(driveUploads.id, made.result.uploadId));
        return {
            uploadId: made.result.uploadId,
            ciphertext: made.ciphertext,
            nodeId: upload!.nodeId,
        };
    }
    async function finish(upload: { uploadId: string; ciphertext: bigint }) {
        const started = await drive.startCompleting(account.workspaceId, upload.uploadId);
        expect(started.status).toBe('ok');
        return drive.finishCompleting(account.workspaceId, upload.uploadId, upload.ciphertext);
    }
    test('a new file whose folder was trashed between begin and complete is refused, never published into the trash', async () => {
        const { folderId } = await fileAndFolder();
        const upload = await newFileIn(folderId);
        await trash(folderId);
        expect(await finish(upload)).toEqual({ status: 'parent-trashed' });
        // Released: no upload left to complete, and no file with a version, in the trash or anywhere.
        const [row] = await db
            .select({ status: driveUploads.status })
            .from(driveUploads)
            .where(eq(driveUploads.id, upload.uploadId));
        expect(row === undefined || row.status === 'aborted').toBe(true);
        const [node] = await db.select().from(driveNodes).where(eq(driveNodes.id, upload.nodeId));
        expect(node?.currentVersionId ?? null).toBeNull();
        // Asked again (a lost answer), it is not published then either.
        const again = await drive.finishCompleting(
            account.workspaceId,
            upload.uploadId,
            upload.ciphertext,
        );
        expect(again.status).not.toBe('published');
    });

    test('a new file whose folder’s parent was trashed between begin and complete is refused too', async () => {
        const { folderId } = await fileAndFolder();
        const inner = randomUUID();
        const outer = await current(folderId);
        const made = await signed.createFolders({
            workspaceId: account.workspaceId,
            userId: account.userId,
            folders: [
                {
                    id: inner,
                    parentId: folderId,
                    envelopes: {
                        keyEpoch: await epoch(),
                        parentKeyEpoch: outer.keyEpoch,
                        keyEnvelope: keyEnvelope(),
                        metadataEnvelope: metadataEnvelope(),
                    },
                },
            ],
        });
        if (made.status !== 'created') throw new Error(made.status);
        const upload = await newFileIn(inner);
        await trash(folderId);
        expect(await finish(upload)).toEqual({ status: 'parent-trashed' });
    });

    test('a new file into a folder that stays is published as usual', async () => {
        const { folderId } = await fileAndFolder();
        const upload = await newFileIn(folderId);
        expect((await finish(upload)).status).toBe('published');
        expect((await current(upload.nodeId)).parentId).toBe(folderId);
    });

    test('without the precondition, a save behaves as before: a move does not stop it', async () => {
        const { file, folderId } = await fileAndFolder();
        const saved = await begin(1n * MiB, {
            nodeId: file.id,
            keyEpoch: file.keyEpoch,
            expectedVersionId: file.currentVersionId,
        });
        if (saved.result.status !== 'ok') throw new Error(saved.result.status);
        await move(file.id, folderId);
        expect((await publish(saved.result.uploadId, saved.ciphertext)).status).toBe('published');
    });
});
