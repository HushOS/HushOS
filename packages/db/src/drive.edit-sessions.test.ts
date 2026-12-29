import { randomBytes, randomUUID } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, test, vi } from 'vitest';
import {
    closeDatabase,
    createTestAccount,
    createTestFamily,
    createTestIdentity,
    lockObserver,
    resetDatabase,
    unchecked,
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
    groupHolds,
    workspaceKeys,
    workspaceStorage,
} from './schema';

/*
 * One version per editing session (docs/editing-design.md sections 3 and 6):
 * a later save in a session amends the session's own version, whose bytes and
 * object go in the transaction that makes the new one current, and every amend
 * that isn't that (another account's version, another session's, one older than
 * an hour, one no longer current) is refused `stale`, naming the current version.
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

const chunks = (plaintext: bigint) => Number((plaintext + 8n * MiB - 1n) / (8n * MiB));

type Save = {
    nodeId: string;
    keyEpoch: number;
    expectedVersionId: string | null;
    editSession?: { id: string; amends: string | null } | null;
    /* Who saves: the workspace's owner unless named. */
    userId?: string;
};

/* Begins a new file under the root, or a save of `existing`. */
async function begin(
    plaintext: bigint,
    existing?: Save,
    /* A new file's folder, when not the root. */
    into?: { parentId: string; parentKeyEpoch: number },
) {
    const chunkCount = chunks(plaintext);
    const ciphertext = plaintext + 16n * BigInt(chunkCount);
    const objectId = randomUUID();
    const versionId = randomUUID();
    const result = await signed.beginUpload({
        workspaceId: account.workspaceId,
        userId: existing?.userId ?? account.userId,
        node: existing
            ? {
                  existing: true,
                  id: existing.nodeId,
                  keyEpoch: existing.keyEpoch,
                  expectedVersionId: existing.expectedVersionId,
                  editSession: existing.editSession ?? null,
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
        version: { id: versionId, contentKeyEnvelope: keyEnvelope() },
        object: {
            id: objectId,
            objectKey: `ws/${account.workspaceId}/${objectId}`,
            contentSuite: 3,
            chunkSize: Number(8n * MiB),
            chunkCount,
            contentNonce: randomBytes(16),
            ciphertextSize: ciphertext,
        },
        multipartId: `mp-${objectId}`,
        expiresAt: new Date(Date.now() + 24 * 3600 * 1000),
    });
    return { result, ciphertext, objectId, versionId };
}

async function complete(uploadId: string, size: bigint) {
    const started = await drive.startCompleting(account.workspaceId, uploadId);
    expect(started.status).toBe('ok');
    return drive.finishCompleting(account.workspaceId, uploadId, size);
}

/* Begins and completes; throws unless it published. */
async function save(
    plaintext: bigint,
    existing?: Save,
    into?: { parentId: string; parentKeyEpoch: number },
) {
    const begun = await begin(plaintext, existing, into);
    if (begun.result.status !== 'ok') throw new Error(`begin: ${begun.result.status}`);
    const done = await complete(begun.result.uploadId, begun.ciphertext);
    if (done.status !== 'published') throw new Error(`complete: ${done.status}`);
    return { ...begun, node: done.node };
}

/* Another account, with a signing identity and an editor's share of everything. */
async function editor() {
    const other = await createTestAccount();
    await createTestIdentity(other.userId);
    const shared = await drive.createShare({
        workspaceId: account.workspaceId,
        nodeId: rootId,
        granterUserId: account.userId,
        granteeUserId: other.userId,
        role: 'editor',
        keyEpoch: rootEpoch,
        shareEnvelope: randomBytes(4565),
    });
    if (shared.status !== 'ok') throw new Error(shared.status);
    return other;
}

async function versionsOf(nodeId: string) {
    return db
        .select({
            id: fileVersions.id,
            status: fileVersions.status,
            objectId: fileVersions.objectId,
            supersededAt: fileVersions.supersededAt,
        })
        .from(fileVersions)
        .where(eq(fileVersions.nodeId, nodeId));
}

async function objectRow(objectId: string) {
    const [row] = await db.select().from(driveObjects).where(eq(driveObjects.id, objectId));
    return row ?? null;
}

async function outboxRow(objectId: string) {
    const [row] = await db
        .select()
        .from(driveObjectDeletions)
        .where(eq(driveObjectDeletions.objectId, objectId));
    return row ?? null;
}

/*
 * A file with an earlier version (`v0`) and a first save in session `session` (`v1`): the
 * state every later save in that session starts from.
 */
async function fileWithSessionVersion(session = randomUUID()) {
    const v0 = await save(1n * MiB);
    const v1 = await save(2n * MiB, {
        nodeId: v0.node.id,
        keyEpoch: v0.node.keyEpoch,
        expectedVersionId: v0.versionId,
        editSession: { id: session, amends: null },
    });
    return { session, v0, v1, node: v1.node };
}

beforeEach(async () => {
    await resetDatabase();
    account = await createTestAccount({ quotaBytes: 100n * MiB });
    await createTestIdentity(account.userId);
    // The owner holds the workspace's key, as every owner does: an amend asks whether its account may
    // still write the file, and holding the workspace is how an owner may.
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

describe('a later save in the same session', () => {
    test('amends the session’s version: one version for the session, its bytes and object gone at once', async () => {
        const { session, v0, v1, node } = await fileWithSessionVersion();
        const changes = async () => {
            const [row] = await db.select().from(driveNodes).where(eq(driveNodes.id, node.id));
            return row!.versionChanges;
        };
        const before = await changes();
        // Two more saves in the session, each amending the one before.
        const v2 = await save(3n * MiB, {
            nodeId: node.id,
            keyEpoch: node.keyEpoch,
            expectedVersionId: v1.versionId,
            editSession: { id: session, amends: v1.versionId },
        });
        const v3 = await save(1n * MiB, {
            nodeId: node.id,
            keyEpoch: node.keyEpoch,
            expectedVersionId: v2.versionId,
            editSession: { id: session, amends: v2.versionId },
        });
        expect(v3.node.currentVersionId).toBe(v3.versionId);
        // Each is another present version, for whoever would delete the ones before it (discardHistory).
        expect(await changes()).toBe(before + 2);

        const versions = await versionsOf(node.id);
        const ready = versions.filter((version) => version.status === 'ready').map((v) => v.id);
        // The version before the session stays the earlier one; the session left one version.
        expect(ready.sort()).toEqual([v0.versionId, v3.versionId].sort());
        expect(versions.find((v) => v.id === v0.versionId)?.supersededAt).not.toBeNull();
        for (const amended of [v1, v2]) {
            const row = versions.find((v) => v.id === amended.versionId);
            expect(row?.status).toBe('purged');
            expect(row?.objectId).toBeNull();
            // The object row went to the outbox in the same transaction, as published bytes.
            expect(await objectRow(amended.objectId)).toBeNull();
            expect((await outboxRow(amended.objectId))?.published).toBe(true);
        }
        // Quota: only the earlier version and the session's last save are counted.
        expect(await storage()).toEqual({ used: v0.ciphertext + v3.ciphertext, reserved: 0n });
    });

    test('a plain save (no session) still keeps the version it displaced and purges the one before', async () => {
        const { v0, v1, node } = await fileWithSessionVersion();
        const v2 = await save(1n * MiB, {
            nodeId: node.id,
            keyEpoch: node.keyEpoch,
            expectedVersionId: v1.versionId,
        });
        const ready = (await versionsOf(node.id))
            .filter((version) => version.status === 'ready')
            .map((v) => v.id);
        expect(ready.sort()).toEqual([v1.versionId, v2.versionId].sort());
        expect(await objectRow(v0.objectId)).toBeNull();
        expect(await objectRow(v1.objectId)).not.toBeNull();
    });

    test('a new session’s first save is a new version, never an amend of the last session’s', async () => {
        const { v1, node } = await fileWithSessionVersion();
        const next = await save(1n * MiB, {
            nodeId: node.id,
            keyEpoch: node.keyEpoch,
            expectedVersionId: v1.versionId,
            editSession: { id: randomUUID(), amends: null },
        });
        const ready = (await versionsOf(node.id))
            .filter((version) => version.status === 'ready')
            .map((v) => v.id);
        expect(ready.sort()).toEqual([v1.versionId, next.versionId].sort());
    });
});

describe('an amend that isn’t the session’s own current version is refused stale', () => {
    /* `amend`: refused for the amend alone (its version current), which the answer says, so a client saves a new version. */
    async function refused(existing: Save, currentVersionId: string, amend = false) {
        const before = await storage();
        const begun = await begin(1n * MiB, existing);
        expect(begun.result).toEqual({
            status: 'stale',
            currentVersionId,
            ...(amend && { amendRefused: true }),
        });
        // Nothing reserved, nothing pending.
        expect(await storage()).toEqual(before);
        expect(
            await db.select().from(fileVersions).where(eq(fileVersions.id, begun.versionId)),
        ).toHaveLength(0);
    }

    test('from another session', async () => {
        const { v1, node } = await fileWithSessionVersion();
        await refused(
            {
                nodeId: node.id,
                keyEpoch: node.keyEpoch,
                expectedVersionId: v1.versionId,
                editSession: { id: randomUUID(), amends: v1.versionId },
            },
            v1.versionId,
            true,
        );
    });

    test('by another account, even naming the session', async () => {
        const { session, v1, node } = await fileWithSessionVersion();
        const other = await editor();
        await refused(
            {
                nodeId: node.id,
                keyEpoch: node.keyEpoch,
                expectedVersionId: v1.versionId,
                editSession: { id: session, amends: v1.versionId },
                userId: other.userId,
            },
            v1.versionId,
            true,
        );
    });

    test('a version made more than an hour ago; one just inside the hour amends', async () => {
        const { session, v1, node } = await fileWithSessionVersion();
        const age = (seconds: number) =>
            db
                .update(fileVersions)
                .set({ createdAt: sql`now() - make_interval(secs => ${seconds})` })
                .where(eq(fileVersions.id, v1.versionId));
        const amend: Save = {
            nodeId: node.id,
            keyEpoch: node.keyEpoch,
            expectedVersionId: v1.versionId,
            editSession: { id: session, amends: v1.versionId },
        };
        await age(drive.AMEND_WINDOW_SECONDS + 60);
        await refused(amend, v1.versionId, true);
        await age(drive.AMEND_WINDOW_SECONDS - 60);
        const amended = await save(1n * MiB, amend);
        expect(amended.node.currentVersionId).toBe(amended.versionId);
    });

    test('a version no longer current: someone else saved since', async () => {
        const { session, v1, node } = await fileWithSessionVersion();
        const theirs = await save(1n * MiB, {
            nodeId: node.id,
            keyEpoch: node.keyEpoch,
            expectedVersionId: v1.versionId,
            editSession: { id: randomUUID(), amends: null },
        });
        // Named as the version the save starts from, or only as the amended one: stale either way.
        await refused(
            {
                nodeId: node.id,
                keyEpoch: node.keyEpoch,
                expectedVersionId: v1.versionId,
                editSession: { id: session, amends: v1.versionId },
            },
            theirs.versionId,
        );
        await refused(
            {
                nodeId: node.id,
                keyEpoch: node.keyEpoch,
                expectedVersionId: theirs.versionId,
                editSession: { id: session, amends: v1.versionId },
            },
            theirs.versionId,
            true,
        );
    });

    test('a version the session made that was restored over', async () => {
        const { session, v0, v1, node } = await fileWithSessionVersion();
        expect((await drive.restoreVersion(account.workspaceId, v0.versionId)).status).toBe('ok');
        await refused(
            {
                nodeId: node.id,
                keyEpoch: node.keyEpoch,
                expectedVersionId: v1.versionId,
                editSession: { id: session, amends: v1.versionId },
            },
            v0.versionId,
        );
    });

    test('a plain save that started from an older version names the current one too', async () => {
        const { v0, v1, node } = await fileWithSessionVersion();
        await refused(
            { nodeId: node.id, keyEpoch: node.keyEpoch, expectedVersionId: v0.versionId },
            v1.versionId,
        );
    });
});

describe('a file moved and re-keyed since the save looked', () => {
    test('is answered as gone from its folder, naming no version, before its key', async () => {
        const { session, v1, node } = await fileWithSessionVersion();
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
        // Moved into another folder and re-keyed there, as a move and a rotation leave it.
        await db
            .update(driveNodes)
            .set({ parentId: folderId, keyEpoch: node.keyEpoch + 1 })
            .where(eq(driveNodes.id, node.id));
        const begun = await signed.beginUpload({
            workspaceId: account.workspaceId,
            userId: account.userId,
            node: {
                existing: true,
                id: node.id,
                keyEpoch: node.keyEpoch,
                expectedVersionId: v1.versionId,
                expectedParentId: rootId,
                editSession: { id: session, amends: v1.versionId },
            },
            version: { id: randomUUID(), contentKeyEnvelope: keyEnvelope() },
            object: {
                id: randomUUID(),
                objectKey: `ws/${account.workspaceId}/${randomUUID()}`,
                contentSuite: 3,
                chunkSize: Number(8n * MiB),
                chunkCount: 1,
                contentNonce: randomBytes(16),
                ciphertextSize: MiB + 16n,
            },
            multipartId: `mp-${randomUUID()}`,
            expiresAt: new Date(Date.now() + 24 * 3600 * 1000),
        });
        expect(begun).toEqual({ status: 'stale', currentVersionId: null });
    });
});

describe('the upload row', () => {
    test('an amend that names no version it started from is refused by the database', async () => {
        const { session, v1, node } = await fileWithSessionVersion();
        const mine = await begin(1n * MiB, {
            nodeId: node.id,
            keyEpoch: node.keyEpoch,
            expectedVersionId: v1.versionId,
            editSession: { id: session, amends: v1.versionId },
        });
        if (mine.result.status !== 'ok') throw new Error(mine.result.status);
        await expect(
            db
                .update(driveUploads)
                .set({ expectedVersionId: null })
                .where(eq(driveUploads.id, mine.result.uploadId)),
        ).rejects.toThrow();
    });
});

describe('between begin and complete', () => {
    test('another session’s save makes the amend stale, and the session’s version stays', async () => {
        const { session, v1, node } = await fileWithSessionVersion();
        const mine = await begin(3n * MiB, {
            nodeId: node.id,
            keyEpoch: node.keyEpoch,
            expectedVersionId: v1.versionId,
            editSession: { id: session, amends: v1.versionId },
        });
        if (mine.result.status !== 'ok') throw new Error(mine.result.status);
        const theirs = await save(1n * MiB, {
            nodeId: node.id,
            keyEpoch: node.keyEpoch,
            expectedVersionId: v1.versionId,
            editSession: { id: randomUUID(), amends: null },
        });
        const done = await complete(mine.result.uploadId, mine.ciphertext);
        expect(done).toEqual({ status: 'conflicted', currentVersionId: theirs.versionId });
        // Theirs current, the session's version kept as the earlier one: nothing of it was purged.
        const versions = await versionsOf(node.id);
        expect(versions.find((v) => v.id === v1.versionId)?.status).toBe('ready');
        expect(await objectRow(v1.objectId)).not.toBeNull();
        expect(await outboxRow(v1.objectId)).toBeNull();
        expect(versions.find((v) => v.id === mine.versionId)?.status).toBe('pending');
    });

    test('completion asks begin’s question again: an amend that no longer qualifies is conflicted', async () => {
        const { session, v1, node } = await fileWithSessionVersion();
        const mine = await begin(1n * MiB, {
            nodeId: node.id,
            keyEpoch: node.keyEpoch,
            expectedVersionId: v1.versionId,
            editSession: { id: session, amends: v1.versionId },
        });
        if (mine.result.status !== 'ok') throw new Error(mine.result.status);
        // The amended version's place in the session no longer holds by completion (here: its
        // making moved out of the hour before this save's begin).
        await db
            .update(fileVersions)
            .set({ createdAt: sql`now() - interval '2 hours'` })
            .where(eq(fileVersions.id, v1.versionId));
        const done = await complete(mine.result.uploadId, mine.ciphertext);
        expect(done).toEqual({ status: 'conflicted', currentVersionId: v1.versionId });
        expect((await versionsOf(node.id)).find((v) => v.id === v1.versionId)?.status).toBe(
            'ready',
        );
    });

    test('the amended version is purged in the transaction that publishes: a failure there leaves it whole', async () => {
        const { session, v0, v1, node } = await fileWithSessionVersion();
        const mine = await begin(1n * MiB, {
            nodeId: node.id,
            keyEpoch: node.keyEpoch,
            expectedVersionId: v1.versionId,
            editSession: { id: session, amends: v1.versionId },
        });
        if (mine.result.status !== 'ok') throw new Error(mine.result.status);
        const before = await storage();
        // The publish's last write fails: the upload marked completed, after the amend's purge.
        await db.execute(sql`
            create or replace function edit_sessions_fail() returns trigger language plpgsql as $$
            begin raise exception 'the publish failed'; end $$`);
        // DDL takes no parameters: the id is a uuid the database minted.
        const uploadId = mine.result.uploadId;
        if (!/^[0-9a-f-]{36}$/.test(uploadId)) throw new Error('Not an upload id.');
        await db.execute(sql`
            create or replace trigger edit_sessions_fail before update on drive_uploads for each row
            when (new.status = 'completed' and new.id = ${sql.raw(`'${uploadId}'`)}::uuid)
            execute function edit_sessions_fail()`);
        try {
            const started = await drive.startCompleting(account.workspaceId, mine.result.uploadId);
            expect(started.status).toBe('ok');
            await expect(
                drive.finishCompleting(account.workspaceId, mine.result.uploadId, mine.ciphertext),
            ).rejects.toThrow();
        } finally {
            await db.execute(sql`drop trigger edit_sessions_fail on drive_uploads`);
            await db.execute(sql`drop function edit_sessions_fail()`);
        }
        const versions = await versionsOf(node.id);
        expect(versions.find((v) => v.id === v1.versionId)?.status).toBe('ready');
        expect(versions.find((v) => v.id === v0.versionId)?.status).toBe('ready');
        expect(await objectRow(v1.objectId)).not.toBeNull();
        expect(await outboxRow(v1.objectId)).toBeNull();
        expect(await storage()).toEqual(before);
        const [current] = await db
            .select({ currentVersionId: driveNodes.currentVersionId })
            .from(driveNodes)
            .where(eq(driveNodes.id, node.id));
        expect(current?.currentVersionId).toBe(v1.versionId);

        // Completed again (the expiry job's retry, or the client's), it amends.
        const done = await drive.finishCompleting(
            account.workspaceId,
            mine.result.uploadId,
            mine.ciphertext,
        );
        expect(done.status).toBe('published');
        expect(await objectRow(v1.objectId)).toBeNull();
        expect(await storage()).toEqual({ used: v0.ciphertext + mine.ciphertext, reserved: 0n });
    });

    test('an epoch race attached to the same node amends too', async () => {
        const { session, v0, v1, node } = await fileWithSessionVersion();
        const mine = await begin(1n * MiB, {
            nodeId: node.id,
            keyEpoch: node.keyEpoch,
            expectedVersionId: v1.versionId,
            editSession: { id: session, amends: v1.versionId },
        });
        if (mine.result.status !== 'ok') throw new Error(mine.result.status);
        await db
            .update(driveNodes)
            .set({ keyEpoch: node.keyEpoch + 1 })
            .where(eq(driveNodes.id, node.id));
        expect((await complete(mine.result.uploadId, mine.ciphertext)).status).toBe('conflicted');
        const attached = await signed.attachUpload(account.workspaceId, mine.result.uploadId, {
            mode: 'same-node',
            userId: account.userId,
            keyEpoch: node.keyEpoch + 1,
            contentKeyEnvelope: keyEnvelope(),
        });
        expect(attached.status).toBe('published');
        const ready = (await versionsOf(node.id))
            .filter((version) => version.status === 'ready')
            .map((v) => v.id);
        expect(ready.sort()).toEqual([v0.versionId, mine.versionId].sort());
        expect(await objectRow(v1.objectId)).toBeNull();
        expect(await storage()).toEqual({ used: v0.ciphertext + mine.ciphertext, reserved: 0n });
    });

    test('attached to the same file by another account, an amend publishes nothing and purges nothing', async () => {
        const { session, v1, node } = await fileWithSessionVersion();
        const other = await editor();
        const mine = await begin(1n * MiB, {
            nodeId: node.id,
            keyEpoch: node.keyEpoch,
            expectedVersionId: v1.versionId,
            editSession: { id: session, amends: v1.versionId },
        });
        if (mine.result.status !== 'ok') throw new Error(mine.result.status);
        await db
            .update(driveNodes)
            .set({ keyEpoch: node.keyEpoch + 1 })
            .where(eq(driveNodes.id, node.id));
        expect((await complete(mine.result.uploadId, mine.ciphertext)).status).toBe('conflicted');
        // Another editor of the file attaches it, signing the version as their own.
        const attached = await signed.attachUpload(account.workspaceId, mine.result.uploadId, {
            mode: 'same-node',
            userId: other.userId,
            keyEpoch: node.keyEpoch + 1,
            contentKeyEnvelope: keyEnvelope(),
        });
        expect(attached).toEqual({ status: 'conflicted', currentVersionId: v1.versionId });
        const versions = await versionsOf(node.id);
        expect(versions.find((v) => v.id === v1.versionId)?.status).toBe('ready');
        expect(versions.find((v) => v.id === mine.versionId)?.status).toBe('pending');
        expect(await objectRow(v1.objectId)).not.toBeNull();
        // The session's own account still may.
        const own = await signed.attachUpload(account.workspaceId, mine.result.uploadId, {
            mode: 'same-node',
            userId: account.userId,
            keyEpoch: node.keyEpoch + 1,
            contentKeyEnvelope: keyEnvelope(),
        });
        expect(own.status).toBe('published');
    });

    test('attached as a new file, a conflicted amend amends nothing', async () => {
        const { session, v1, node } = await fileWithSessionVersion();
        const mine = await begin(1n * MiB, {
            nodeId: node.id,
            keyEpoch: node.keyEpoch,
            expectedVersionId: v1.versionId,
            editSession: { id: session, amends: v1.versionId },
        });
        if (mine.result.status !== 'ok') throw new Error(mine.result.status);
        await save(1n * MiB, {
            nodeId: node.id,
            keyEpoch: node.keyEpoch,
            expectedVersionId: v1.versionId,
        });
        expect((await complete(mine.result.uploadId, mine.ciphertext)).status).toBe('conflicted');
        const attached = await signed.attachUpload(account.workspaceId, mine.result.uploadId, {
            mode: 'sibling',
            userId: account.userId,
            contentKeyEnvelope: keyEnvelope(),
            node: {
                id: randomUUID(),
                parentId: rootId,
                keyEpoch: await epoch(),
                parentKeyEpoch: rootEpoch,
                keyEnvelope: keyEnvelope(),
                metadataEnvelope: metadataEnvelope(),
            },
        });
        expect(attached.status).toBe('published');
        expect((await versionsOf(node.id)).find((v) => v.id === v1.versionId)?.status).toBe(
            'ready',
        );
        const [row] = await db
            .select({ amends: driveUploads.amendsVersionId })
            .from(driveUploads)
            .where(eq(driveUploads.id, mine.result.uploadId));
        expect(row?.amends).toBeNull();
    });
});

describe('another account', () => {
    test('attaching a session’s first save signs it as theirs: the session can’t amend (and purge) it later', async () => {
        const session = randomUUID();
        const v0 = await save(1n * MiB);
        const mine = await begin(1n * MiB, {
            nodeId: v0.node.id,
            keyEpoch: v0.node.keyEpoch,
            expectedVersionId: v0.versionId,
            editSession: { id: session, amends: null },
        });
        if (mine.result.status !== 'ok') throw new Error(mine.result.status);
        await db
            .update(driveNodes)
            .set({ keyEpoch: v0.node.keyEpoch + 1 })
            .where(eq(driveNodes.id, v0.node.id));
        expect((await complete(mine.result.uploadId, mine.ciphertext)).status).toBe('conflicted');
        const other = await editor();
        const attached = await signed.attachUpload(account.workspaceId, mine.result.uploadId, {
            mode: 'same-node',
            userId: other.userId,
            keyEpoch: v0.node.keyEpoch + 1,
            contentKeyEnvelope: keyEnvelope(),
        });
        expect(attached.status).toBe('published');
        // The version is the other account's now: the session's next save may not amend it.
        const next = await begin(1n * MiB, {
            nodeId: v0.node.id,
            keyEpoch: v0.node.keyEpoch + 1,
            expectedVersionId: mine.versionId,
            editSession: { id: session, amends: mine.versionId },
        });
        expect(next.result).toEqual({
            status: 'stale',
            currentVersionId: mine.versionId,
            amendRefused: true,
        });
    });

    test('attaching a session’s save as a new file signed by another account: the session can’t amend it either', async () => {
        const session = randomUUID();
        const v0 = await save(1n * MiB);
        const mine = await begin(1n * MiB, {
            nodeId: v0.node.id,
            keyEpoch: v0.node.keyEpoch,
            expectedVersionId: v0.versionId,
            editSession: { id: session, amends: null },
        });
        if (mine.result.status !== 'ok') throw new Error(mine.result.status);
        await save(1n * MiB, {
            nodeId: v0.node.id,
            keyEpoch: v0.node.keyEpoch,
            expectedVersionId: v0.versionId,
        });
        expect((await complete(mine.result.uploadId, mine.ciphertext)).status).toBe('conflicted');
        const other = await editor();
        const copyId = randomUUID();
        const copyEpoch = await epoch();
        const attached = await signed.attachUpload(account.workspaceId, mine.result.uploadId, {
            mode: 'sibling',
            userId: other.userId,
            contentKeyEnvelope: keyEnvelope(),
            node: {
                id: copyId,
                parentId: rootId,
                keyEpoch: copyEpoch,
                parentKeyEpoch: rootEpoch,
                keyEnvelope: keyEnvelope(),
                metadataEnvelope: metadataEnvelope(),
            },
        });
        expect(attached.status).toBe('published');
        const next = await begin(1n * MiB, {
            nodeId: copyId,
            keyEpoch: copyEpoch,
            expectedVersionId: mine.versionId,
            editSession: { id: session, amends: mine.versionId },
        });
        expect(next.result).toEqual({
            status: 'stale',
            currentVersionId: mine.versionId,
            amendRefused: true,
        });
    });

    test('an editor whose share goes while the amend’s bytes are stored publishes nothing and purges nothing', async () => {
        const guest = await createTestAccount();
        await createTestIdentity(guest.userId);
        const folderId = randomUUID();
        const folderEpoch = await epoch();
        const folders = await signed.createFolders({
            workspaceId: account.workspaceId,
            userId: account.userId,
            folders: [
                {
                    id: folderId,
                    parentId: rootId,
                    envelopes: {
                        keyEpoch: folderEpoch,
                        parentKeyEpoch: rootEpoch,
                        keyEnvelope: keyEnvelope(),
                        metadataEnvelope: metadataEnvelope(),
                    },
                },
            ],
        });
        if (folders.status !== 'created') throw new Error(folders.status);
        const shared = await drive.createShare({
            workspaceId: account.workspaceId,
            nodeId: folderId,
            granterUserId: account.userId,
            granteeUserId: guest.userId,
            role: 'editor',
            keyEpoch: folderEpoch,
            shareEnvelope: randomBytes(4565),
        });
        if (shared.status !== 'ok') throw new Error(shared.status);
        const v0 = await save(1n * MiB, undefined, {
            parentId: folderId,
            parentKeyEpoch: folderEpoch,
        });
        const session = randomUUID();
        const v1 = await save(1n * MiB, {
            nodeId: v0.node.id,
            keyEpoch: v0.node.keyEpoch,
            expectedVersionId: v0.versionId,
            editSession: { id: session, amends: null },
            userId: guest.userId,
        });
        const mine = await begin(1n * MiB, {
            nodeId: v0.node.id,
            keyEpoch: v0.node.keyEpoch,
            expectedVersionId: v1.versionId,
            editSession: { id: session, amends: v1.versionId },
            userId: guest.userId,
        });
        if (mine.result.status !== 'ok') throw new Error(mine.result.status);
        // The completion began (the route checked access then); the share goes while the store
        // completes the object, before the publication's transaction.
        expect(
            (await drive.startCompleting(account.workspaceId, mine.result.uploadId)).status,
        ).toBe('ok');
        expect(
            await drive.revokeShare(account.workspaceId, shared.share.id, account.userId),
        ).not.toBeNull();
        const done = await drive.finishCompleting(
            account.workspaceId,
            mine.result.uploadId,
            mine.ciphertext,
        );
        expect(done).toEqual({ status: 'not-found', released: true });
        const versions = await versionsOf(v0.node.id);
        expect(versions.find((v) => v.id === v1.versionId)?.status).toBe('ready');
        expect(versions.find((v) => v.id === v0.versionId)?.status).toBe('ready');
        expect(await objectRow(v1.objectId)).not.toBeNull();
    });
});

describe('whose version it is', () => {
    test('a version another account re-signed on an older server (the session left on its upload) is never amended', async () => {
        const { session, v1, node } = await fileWithSessionVersion();
        const other = await createTestAccount();
        // An older server's attach signs the version as the attaching account and leaves the upload's
        // session as it was.
        await db
            .update(fileVersions)
            .set({ signerId: other.userId })
            .where(eq(fileVersions.id, v1.versionId));
        const next = await begin(1n * MiB, {
            nodeId: node.id,
            keyEpoch: node.keyEpoch,
            expectedVersionId: v1.versionId,
            editSession: { id: session, amends: v1.versionId },
        });
        expect(next.result).toEqual({
            status: 'stale',
            currentVersionId: v1.versionId,
            amendRefused: true,
        });
    });

    test('a version a key change re-signed, its writer kept as the origin, is still the session’s to amend', async () => {
        const { session, v1, node } = await fileWithSessionVersion();
        const rekeyer = await createTestAccount();
        const [version] = await db
            .select({ envelope: fileVersions.contentKeyEnvelope })
            .from(fileVersions)
            .where(eq(fileVersions.id, v1.versionId));
        await db
            .update(fileVersions)
            .set({
                signerId: rekeyer.userId,
                originSignerId: account.userId,
                originEnvelope: randomBytes(version!.envelope!.length),
                originKeyEnvelope: randomBytes(72),
                originSignature: unchecked(randomBytes(64)),
                rekeySignature: unchecked(randomBytes(64)),
            })
            .where(eq(fileVersions.id, v1.versionId));
        const next = await save(1n * MiB, {
            nodeId: node.id,
            keyEpoch: node.keyEpoch,
            expectedVersionId: v1.versionId,
            editSession: { id: session, amends: v1.versionId },
        });
        expect((await versionsOf(node.id)).find((v) => v.id === v1.versionId)?.status).toBe(
            'purged',
        );
        expect(next.node.currentVersionId).toBe(next.versionId);
    });

    test('a version restored after someone else’s save is the file’s by choice: the session’s next save keeps it as the earlier one', async () => {
        const { session, v1, node } = await fileWithSessionVersion();
        const theirs = await save(1n * MiB, {
            nodeId: node.id,
            keyEpoch: node.keyEpoch,
            expectedVersionId: v1.versionId,
            editSession: { id: randomUUID(), amends: null },
        });
        expect((await drive.restoreVersion(account.workspaceId, v1.versionId)).status).toBe('ok');
        // v1 is current again, made by this session: still no amend of it.
        const amend = await begin(1n * MiB, {
            nodeId: node.id,
            keyEpoch: node.keyEpoch,
            expectedVersionId: v1.versionId,
            editSession: { id: session, amends: v1.versionId },
        });
        expect(amend.result).toEqual({
            status: 'stale',
            currentVersionId: v1.versionId,
            amendRefused: true,
        });
        // Saved as a new version instead (what a client does on that answer): v1 stays the earlier one.
        const next = await save(1n * MiB, {
            nodeId: node.id,
            keyEpoch: node.keyEpoch,
            expectedVersionId: v1.versionId,
            editSession: { id: session, amends: null },
        });
        const ready = (await versionsOf(node.id))
            .filter((v) => v.status === 'ready')
            .map((v) => v.id);
        expect(ready.sort()).toEqual([v1.versionId, next.versionId].sort());
        expect(theirs.versionId).not.toBe(v1.versionId);
    });
});

describe('a family folder', () => {
    /* A family of the account and Ben, with an area both hold, its top folder, and a file in it. */
    async function family() {
        const ben = await createTestAccount();
        await createTestIdentity(ben.userId);
        const { groupId, areaIds } = await createTestFamily({
            organizerId: account.userId,
            members: [{ userId: ben.userId }],
            areaQuotaBytes: 100n * MiB,
        });
        const areaId = areaIds[0]!;
        for (const userId of [account.userId, ben.userId])
            await db.insert(workspaceKeys).values({
                workspaceId: areaId,
                userId,
                keyVersion: 1,
                workspaceKeyVersion: 1,
                wrappingSalt: randomBytes(32),
                wrappingNonce: randomBytes(24),
                encryptedKey: randomBytes(48),
            });
        const created = await signed.createRoot({
            workspaceId: areaId,
            userId: account.userId,
            id: randomUUID(),
            envelopes: {
                keyEpoch: (await drive.allocateKeyEpochs(areaId, 1))!.from,
                parentKeyEpoch: 1,
                keyEnvelope: keyEnvelope(),
                metadataEnvelope: metadataEnvelope(),
            },
        });
        if (created.status !== 'created') throw new Error(created.status);
        return { ben, groupId, areaId, top: created.root };
    }

    /* Begins a save of `node` (or a new file under `top`) in `areaId` as `userId`. */
    async function beginIn(
        areaId: string,
        userId: string,
        target:
            | { top: { id: string; keyEpoch: number } }
            | {
                  node: { id: string; keyEpoch: number };
                  expected: string;
                  session: { id: string; amends: string | null };
              },
    ) {
        const objectId = randomUUID();
        const versionId = randomUUID();
        const ciphertext = MiB + 16n;
        const result = await signed.beginUpload({
            workspaceId: areaId,
            userId,
            node:
                'node' in target
                    ? {
                          existing: true,
                          id: target.node.id,
                          keyEpoch: target.node.keyEpoch,
                          expectedVersionId: target.expected,
                          editSession: target.session,
                      }
                    : {
                          existing: false,
                          id: randomUUID(),
                          parentId: target.top.id,
                          envelopes: {
                              keyEpoch: (await drive.allocateKeyEpochs(areaId, 1))!.from,
                              parentKeyEpoch: target.top.keyEpoch,
                              keyEnvelope: keyEnvelope(),
                              metadataEnvelope: metadataEnvelope(),
                          },
                      },
            version: { id: versionId, contentKeyEnvelope: keyEnvelope() },
            object: {
                id: objectId,
                objectKey: `ws/${areaId}/${objectId}`,
                contentSuite: 3,
                chunkSize: Number(8n * MiB),
                chunkCount: 1,
                contentNonce: randomBytes(16),
                ciphertextSize: ciphertext,
            },
            multipartId: `mp-${objectId}`,
            expiresAt: new Date(Date.now() + 24 * 3600 * 1000),
        });
        if (result.status !== 'ok') throw new Error(`begin: ${result.status}`);
        return { uploadId: result.uploadId, versionId, ciphertext };
    }

    async function publishIn(areaId: string, begun: { uploadId: string; ciphertext: bigint }) {
        expect((await drive.startCompleting(areaId, begun.uploadId)).status).toBe('ok');
        const done = await drive.finishCompleting(areaId, begun.uploadId, begun.ciphertext);
        if (done.status !== 'published') throw new Error(`complete: ${done.status}`);
        return done.node;
    }

    test('a new file by a member a manager paused meanwhile is released, and lands once the pause is over', async () => {
        const { ben, groupId, areaId, top } = await family();
        const held = await beginIn(areaId, ben.userId, { top });
        expect((await drive.startCompleting(areaId, held.uploadId, ben.userId)).status).toBe('ok');
        const pausedUntil = (expiresAt: Date) =>
            db
                .insert(groupHolds)
                .values({ groupId, userId: ben.userId, expiresAt })
                .onConflictDoUpdate({
                    target: [groupHolds.groupId, groupHolds.userId],
                    set: { expiresAt },
                });
        await pausedUntil(new Date(Date.now() + 86_400_000));
        expect(await drive.finishCompleting(areaId, held.uploadId, held.ciphertext)).toEqual({
            status: 'held',
            released: true,
        });
        expect(await drive.getStorage(areaId)).toMatchObject({ used: 0n, reserved: 0n });
        // A pause that lapsed stops nothing.
        await pausedUntil(new Date(Date.now() - 1000));
        expect((await publishIn(areaId, await beginIn(areaId, ben.userId, { top }))).kind).toBe(
            'file',
        );
    });

    test('a paused member cancels their own upload, and nobody else’s until the pause ended', async () => {
        const { ben, groupId, areaId, top } = await family();
        const theirs = await beginIn(areaId, account.userId, { top });
        const own = await beginIn(areaId, ben.userId, { top });
        // As a key change leaves it: its bytes stored, for its uploader to attach.
        await db
            .update(driveUploads)
            .set({ status: 'conflicted' })
            .where(eq(driveUploads.id, theirs.uploadId));
        await db.insert(groupHolds).values({
            groupId,
            userId: ben.userId,
            expiresAt: new Date(Date.now() + 86_400_000),
        });
        const cancel = (uploadId: string) =>
            drive.abortUpload(areaId, uploadId, { by: ben.userId });
        expect(await cancel(theirs.uploadId)).toEqual({ status: 'held' });
        expect((await drive.getUpload(areaId, theirs.uploadId))?.status).toBe('conflicted');
        expect((await cancel(own.uploadId)).status).toBe('ok');
        expect((await drive.getStorage(areaId))!.reserved).toBe(theirs.ciphertext);
        await db.update(groupHolds).set({ expiresAt: new Date(Date.now() - 1000) });
        expect((await cancel(theirs.uploadId)).status).toBe('ok');
    });

    /*
     * Each of these begins its transaction, waits for the folder's lock, and asks what time it is
     * after. The database's now() would still say the time it began.
     */
    describe('time that passed while the folder’s lock was waited for', () => {
        /*
         * `work` (`count` writes) queued behind the folder's lock, then `passes` given the moment
         * something is to end, shortly after they began, and the lock let go once that has gone by.
         */
        async function behind<T>(
            areaId: string,
            count: number,
            work: () => Promise<T>,
            passes: (ends: Date) => Promise<unknown>,
        ) {
            const observer = lockObserver();
            try {
                await observer.query('begin');
                await observer.query('select id from workspaces where id = $1 for update', [
                    areaId,
                ]);
                const done = work();
                await vi.waitFor(
                    async () => {
                        const { rows } = await db.execute<{ waiting: number }>(
                            sql`select count(*)::int as waiting from pg_stat_activity
                                where datname = current_database() and wait_event_type = 'Lock'`,
                        );
                        expect(rows[0]!.waiting).toBe(count);
                    },
                    { timeout: 10_000 },
                );
                await passes(new Date(Date.now() + 100));
                await new Promise((resolve) => setTimeout(resolve, 300));
                await observer.query('commit');
                return await done;
            } finally {
                await observer.query('rollback').catch(() => {});
                await observer.end();
            }
        }

        test('a pause that ended meanwhile stops neither the upload’s completion nor another write', async () => {
            const { ben, groupId, areaId, top } = await family();
            const node = await publishIn(areaId, await beginIn(areaId, account.userId, { top }));
            const mine = await beginIn(areaId, ben.userId, { top });
            expect((await drive.startCompleting(areaId, mine.uploadId)).status).toBe('ok');
            await db.insert(groupHolds).values({
                groupId,
                userId: ben.userId,
                expiresAt: new Date(Date.now() + 86_400_000),
            });
            const work = () =>
                Promise.all([
                    drive.finishCompleting(areaId, mine.uploadId, mine.ciphertext),
                    drive.trashNode({
                        workspaceId: areaId,
                        nodeId: node.id,
                        writer: ben.userId,
                    }),
                ]);
            const [finished, trashed] = await behind(areaId, 2, work, (expiresAt) =>
                db.update(groupHolds).set({ expiresAt }),
            );
            expect(finished.status).toBe('published');
            expect(trashed.status).toBe('ok');
        });

        test('a save that could still amend when it was sent, and no longer once it got there, amends nothing', async () => {
            const { session, v1, node } = await fileWithSessionVersion();
            const save = () =>
                begin(1n * MiB, {
                    nodeId: node.id,
                    keyEpoch: node.keyEpoch,
                    expectedVersionId: v1.versionId,
                    editSession: { id: session, amends: v1.versionId },
                });
            const late = await behind(account.workspaceId, 1, save, (ends) =>
                db
                    .update(fileVersions)
                    .set({
                        createdAt: new Date(ends.getTime() - drive.AMEND_WINDOW_SECONDS * 1000),
                    })
                    .where(eq(fileVersions.id, v1.versionId)),
            );
            expect(late.result).toMatchObject({ status: 'stale', amendRefused: true });
        });
    });

    test.each(['without a writer (the expiry job)', 'by another member'])(
        'an amend whose editor a manager paused meanwhile publishes nothing when completed %s',
        async (how) => {
            const { ben, groupId, areaId, top } = await family();
            const node = await publishIn(areaId, await beginIn(areaId, account.userId, { top }));
            const session = randomUUID();
            const v1 = await beginIn(areaId, ben.userId, {
                node,
                expected: node.currentVersionId!,
                session: { id: session, amends: null },
            });
            await publishIn(areaId, v1);
            const mine = await beginIn(areaId, ben.userId, {
                node,
                expected: v1.versionId,
                session: { id: session, amends: v1.versionId },
            });
            // Ben is paused after the amend began.
            await db.insert(groupHolds).values({
                groupId,
                userId: ben.userId,
                expiresAt: new Date(Date.now() + 86_400_000),
            });
            const writer = how === 'by another member' ? account.userId : undefined;
            expect((await drive.startCompleting(areaId, mine.uploadId, writer)).status).toBe('ok');
            const done = await drive.finishCompleting(areaId, mine.uploadId, mine.ciphertext);
            expect(done).toEqual({ status: 'held', released: true });
            const versions = await versionsOf(node.id);
            expect(versions.find((v) => v.id === v1.versionId)?.status).toBe('ready');
            expect(versions.find((v) => v.id === node.currentVersionId)?.status).toBe('ready');
        },
    );
});

describe('signatures', () => {
    test('an amend signed by another key is refused, and the session’s version is untouched', async () => {
        const { session, v1, node } = await fileWithSessionVersion();
        const objectId = randomUUID();
        const result = await drive.beginUpload({
            workspaceId: account.workspaceId,
            userId: account.userId,
            node: {
                existing: true,
                id: node.id,
                keyEpoch: node.keyEpoch,
                expectedVersionId: v1.versionId,
                editSession: { id: session, amends: v1.versionId },
            },
            version: {
                id: randomUUID(),
                contentKeyEnvelope: keyEnvelope(),
                signature: randomBytes(64),
            },
            object: {
                id: objectId,
                objectKey: `ws/${account.workspaceId}/${objectId}`,
                contentSuite: 3,
                chunkSize: Number(8n * MiB),
                chunkCount: 1,
                contentNonce: randomBytes(16),
                ciphertextSize: 1n * MiB + 16n,
            },
            multipartId: `mp-${objectId}`,
            expiresAt: new Date(Date.now() + 24 * 3600 * 1000),
        });
        expect(result.status).toBe('bad-signature');
        const [version] = await db
            .select({ status: fileVersions.status })
            .from(fileVersions)
            .where(and(eq(fileVersions.id, v1.versionId)));
        expect(version?.status).toBe('ready');
    });
});
