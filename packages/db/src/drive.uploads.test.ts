import { randomBytes, randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, test, vi } from 'vitest';
import {
    behindRow,
    closeDatabase,
    createTestAccount,
    createTestIdentity,
    deleteTestAccount,
    lockObserver,
    resetDatabase,
    signerFor,
} from '../test/helpers';
import * as signed from '../test/signed';
import { db } from './client';
import * as drive from './drive';
import {
    driveKeptNames,
    driveNodes,
    driveObjectDeletions,
    driveObjects,
    driveUploads,
    fileVersions,
    workspaceKeys,
    workspaceStorage,
} from './schema';
import { metadataStatement } from './signatures';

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

/* The answer to a begin was lost and the app asks again, word for word (packages/drive's transfers). */
describe('begun again', () => {
    type Begin = Parameters<typeof signed.beginUpload>[0];
    /* A begin as an app sends it: of a new file in the root, or of a new version of `file`. */
    async function asked(file?: { nodeId: string; versionId: string }): Promise<Begin> {
        const objectId = randomUUID();
        const [row] = file
            ? await db.select().from(driveNodes).where(eq(driveNodes.id, file.nodeId))
            : [];
        return {
            workspaceId: account.workspaceId,
            userId: account.userId,
            node: file
                ? {
                      existing: true,
                      id: file.nodeId,
                      keyEpoch: row!.keyEpoch,
                      expectedVersionId: file.versionId,
                      expectedParentId: rootId,
                      editSession: { id: randomUUID(), amends: null },
                  }
                : {
                      existing: false,
                      id: randomUUID(),
                      parentId: rootId,
                      envelopes: {
                          keyEpoch: await epoch(),
                          parentKeyEpoch: rootEpoch,
                          keyEnvelope: keyEnvelope(),
                          metadataEnvelope: metadataEnvelope(),
                      },
                  },
            version: {
                id: randomUUID(),
                contentKeyEnvelope: keyEnvelope(),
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
    async function file() {
        const made = await begin(1n * MiB);
        if (made.result.status !== 'ok') throw new Error(made.result.status);
        const { uploadId } = made.result;
        expect((await publish(uploadId, made.ciphertext)).status).toBe('published');
        const upload = await drive.getUpload(account.workspaceId, uploadId);
        return { nodeId: upload!.nodeId, versionId: upload!.versionId };
    }
    const secondMultipart = (input: Begin) => ({ ...input, multipartId: `${input.multipartId}-2` });

    test.each(['a new file', 'a new version'])(
        '%s: one upload, reserved once, keeping the first one’s place at the store',
        async (what) => {
            const input = await asked(what === 'a new version' ? await file() : undefined);
            const { used } = await storage();
            const first = await signed.beginUpload(input);
            expect(first).toMatchObject({ status: 'ok', again: false });
            const again = await signed.beginUpload(secondMultipart(input));
            expect(again).toEqual({ ...first, again: true });
            expect(await storage()).toEqual({ used, reserved: 9n * MiB });
            const { uploadId } = first as { uploadId: string };
            expect((await drive.getUpload(account.workspaceId, uploadId))!.multipartId).toBe(
                input.multipartId,
            );
            expect((await publish(uploadId, 9n * MiB)).status).toBe('published');
            expect(await storage()).toEqual({ used: used + 9n * MiB, reserved: 0n });
        },
    );

    test('at the same moment as the first: still one', async () => {
        const input = await asked();
        const observer = lockObserver();
        try {
            await observer.query('begin');
            await observer.query('select 1 from workspaces where id = $1 for update', [
                account.workspaceId,
            ]);
            const both = [signed.beginUpload(input), signed.beginUpload(secondMultipart(input))];
            await vi.waitFor(async () => {
                const { rows } = await db.execute<{ waiting: number }>(
                    sql`select count(*)::int as waiting from pg_stat_activity
                        where datname = current_database() and wait_event_type = 'Lock'`,
                );
                expect(rows[0]!.waiting).toBe(2);
            }, 5_000);
            await observer.query('commit');
            const answers = await Promise.all(both);
            expect(answers.map((one) => one.status)).toEqual(['ok', 'ok']);
            const ids = answers.map((one) => 'uploadId' in one && one.uploadId);
            expect(ids[0]).toBe(ids[1]);
            expect(answers.filter((one) => 'again' in one && one.again)).toHaveLength(1);
        } finally {
            await observer.end();
        }
        expect(await storage()).toEqual({ used: 0n, reserved: 9n * MiB });
        expect(await db.select().from(driveUploads)).toHaveLength(1);
    });

    /* One thing said otherwise, each under ids already taken. */
    const other = <T extends object>(of: T, change: Partial<T>): T => ({ ...of, ...change });
    type NewNode = Extract<Begin['node'], { existing: false }>;
    type OldNode = Extract<Begin['node'], { existing: true }>;
    const sealed = (change: Partial<NewNode['envelopes']>) => (input: Begin) => {
        const node = input.node as NewNode;
        return other(input, { node: { ...node, envelopes: other(node.envelopes, change) } });
    };
    const told = (change: Partial<OldNode>) => (input: Begin) =>
        other(input, { node: other(input.node as OldNode, change) });
    const stored = (change: Partial<Begin['object']>) => (input: Begin) =>
        other(input, { object: other(input.object, change) });
    const version = (change: Partial<Begin['version']>) => (input: Begin) =>
        other(input, { version: other(input.version, change) });

    test.each([
        ['size', stored({ ciphertextSize: 8n * MiB })],
        ['chunk count', stored({ chunkCount: 3 })],
        ['chunk size', stored({ chunkSize: Number(4n * MiB) })],
        ['nonce', stored({ contentNonce: randomBytes(16) })],
        ['suite', stored({ contentSuite: 2 })],
        ['object', stored({ id: randomUUID() })],
        ['place at the store', stored({ objectKey: `ws/elsewhere/${randomUUID()}` })],
        ['content key', version({ contentKeyEnvelope: keyEnvelope() })],
        ['name of the key', version({ keyId: randomBytes(16) })],
        ['file key', sealed({ keyEnvelope: keyEnvelope() })],
        ['name', sealed({ metadataEnvelope: metadataEnvelope() })],
        ['item', (input: Begin) => other(input, { node: other(input.node, { id: randomUUID() }) })],
    ])('with another %s it is refused, and reserves nothing more', async (_what, change) => {
        const input = await asked();
        expect((await signed.beginUpload(input)).status).toBe('ok');
        expect((await signed.beginUpload(change(input))).status).toBe('conflict');
        expect(await storage()).toEqual({ used: 0n, reserved: 9n * MiB });
    });

    test('into another folder, or under another epoch, it is refused', async () => {
        const input = await asked();
        expect((await signed.beginUpload(input)).status).toBe('ok');
        const folder = randomUUID();
        const parentKeyEpoch = await epoch();
        await signed.createFolders({
            workspaceId: account.workspaceId,
            userId: account.userId,
            folders: [
                {
                    id: folder,
                    parentId: rootId,
                    envelopes: {
                        keyEpoch: parentKeyEpoch,
                        parentKeyEpoch: rootEpoch,
                        keyEnvelope: keyEnvelope(),
                        metadataEnvelope: metadataEnvelope(),
                    },
                },
            ],
        });
        const node = input.node as NewNode;
        const elsewhere = {
            ...input,
            node: { ...node, parentId: folder, envelopes: { ...node.envelopes, parentKeyEpoch } },
        };
        expect((await signed.beginUpload(elsewhere)).status).toBe('conflict');
        const later = sealed({ keyEpoch: node.envelopes.keyEpoch + 1 })(input);
        expect(await signed.beginUpload(later)).toEqual({ status: 'conflict' });
        expect((await storage()).reserved).toBe(9n * MiB);
    });

    test.each([
        ['editing session', told({ editSession: { id: randomUUID(), amends: null } })],
        ['no session', told({ editSession: null })],
        ['no folder named', told({ expectedParentId: undefined })],
    ])('a new version with another %s is refused', async (_what, change) => {
        const input = await asked(await file());
        const { used } = await storage();
        expect((await signed.beginUpload(input)).status).toBe('ok');
        expect((await signed.beginUpload(change(input))).status).toBe('conflict');
        expect(await storage()).toEqual({ used, reserved: 9n * MiB });
    });

    test('with who may open the folder said otherwise, it is refused', async () => {
        const digest = drive.audienceDigest((await drive.audienceOf(account.workspaceId, rootId))!);
        const input = await asked();
        expect((await signed.beginUpload({ ...input, audience: digest })).status).toBe('ok');
        expect(await signed.beginUpload({ ...input, audience: digest })).toMatchObject({
            again: true,
        });
        expect((await signed.beginUpload(input)).status).toBe('conflict');
    });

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

    test('by somebody else it is refused', async () => {
        const other = await createTestAccount();
        await createTestIdentity(other.userId);
        await db.insert(workspaceKeys).values({
            workspaceId: account.workspaceId,
            userId: other.userId,
            keyVersion: 1,
            wrappingSalt: randomBytes(32),
            wrappingNonce: randomBytes(24),
            encryptedKey: randomBytes(48),
        });
        const input = await asked();
        expect((await signed.beginUpload(input)).status).toBe('ok');
        const theirs = await signed.beginUpload({ ...input, userId: other.userId });
        expect(theirs.status).not.toBe('ok');
        // Nor with the very bytes the first one signed, over a file that is there already.
        const over = await asked(await file());
        expect((await signed.beginUpload(over)).status).toBe('ok');
        const [made] = await db
            .select({ signature: fileVersions.signature })
            .from(fileVersions)
            .where(eq(fileVersions.id, over.version.id));
        const replayed = {
            ...over,
            version: { ...over.version, signature: made!.signature },
        } as drive.UploadBegin;
        expect(await drive.beginUpload(replayed)).toMatchObject({ status: 'ok', again: true });
        expect((await drive.beginUpload({ ...replayed, userId: other.userId })).status).not.toBe(
            'ok',
        );
        await deleteTestAccount(other.userId);
    });

    test.each([
        ['cancelled', (id: string) => drive.abortUpload(account.workspaceId, id)],
        [
            'expired',
            (id: string) =>
                db
                    .update(driveUploads)
                    .set({ expiresAt: new Date(Date.now() - 1000) })
                    .where(eq(driveUploads.id, id)),
        ],
        ['finishing', (id: string) => drive.startCompleting(account.workspaceId, id)],
        ['finished', (id: string) => publish(id, 9n * MiB)],
    ])('%s since, it is not begun again', async (_how, end) => {
        const input = await asked();
        const first = await signed.beginUpload(input);
        if (first.status !== 'ok') throw new Error(first.status);
        await end(first.uploadId);
        const before = await storage();
        expect((await signed.beginUpload(input)).status).toBe('conflict');
        expect(await storage()).toEqual(before);
    });
});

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

/*
 * An upload into someone else's folder: begin asked whether its uploader may write there, and
 * the object store was waited for since. What lands is charged to the folder's owner, so the
 * publishing transaction asks again, whoever completes the upload (the expiry job does as no one).
 */
/*
 * The file's name sealed again once all its bytes were read (docs/photos-design.md section 11): it
 * lands with the file, in one step, or not at all.
 */
describe('a name record sent with the completion', () => {
    const rowOf = async (nodeId: string) => {
        const [row] = await db.select().from(driveNodes).where(eq(driveNodes.id, nodeId));
        return row!;
    };
    const uploadRow = async (id: string) => {
        const [row] = await db.select().from(driveUploads).where(eq(driveUploads.id, id));
        return row!;
    };
    const keptNames = (nodeId: string) =>
        db.select().from(driveKeptNames).where(eq(driveKeptNames.nodeId, nodeId));
    /* An upload under way, a new file's or over `node`, and the file it is for. */
    async function under(node?: drive.NodeRow, userId = account.userId) {
        const begun = await begin(
            1n * MiB,
            node && {
                nodeId: node.id,
                keyEpoch: node.keyEpoch,
                expectedVersionId: node.currentVersionId,
            },
            undefined,
            undefined,
            userId,
        );
        if (begun.result.status !== 'ok') throw new Error(begun.result.status);
        const { uploadId } = begun.result;
        return { uploadId, size: begun.ciphertext, row: await uploadRow(uploadId) };
    }
    type Upload = Awaited<ReturnType<typeof under>>;
    const nameFor = async (
        { uploadId, row }: Upload,
        over: Partial<drive.CompletedName> = {},
        userId = account.userId,
    ) =>
        signed.completedName(userId, uploadId, {
            metadataVersion: (await rowOf(row.nodeId)).metadataVersion,
            keyEpoch: row.keyEpoch,
            metadataEnvelope: metadataEnvelope(),
            ...over,
        });
    const start = (upload: Upload, name?: drive.CompletedName, userId = account.userId) =>
        drive.startCompleting(account.workspaceId, upload.uploadId, userId, name);
    /* As the expiry job finishes one: with nobody asking, and nothing but what is stored. */
    async function finish({ uploadId, size }: Upload) {
        const done = await drive.finishCompleting(account.workspaceId, uploadId, size);
        if (done.status !== 'published') throw new Error(done.status);
        return done.node;
    }
    async function landed() {
        const upload = await under();
        expect((await start(upload)).status).toBe('ok');
        return finish(upload);
    }

    test('lands with the new file, signed, in one step, and leaves nothing behind', async () => {
        const upload = await under();
        const name = await nameFor(upload);
        expect((await start(upload, name)).status).toBe('ok');
        // Not before the file does.
        expect((await rowOf(upload.row.nodeId)).metadataVersion).toBe(1);
        const node = await finish(upload);
        expect(node).toMatchObject({
            metadataVersion: 2,
            metadataEnvelope: name.metadataEnvelope,
            metadataSignature: name.metadataSignature,
            metadataSigner: { id: account.userId },
        });
        // The name it replaced was never anyone else's to see, so there is nothing to look into.
        expect(await keptNames(node.id)).toEqual([]);
        expect((await uploadRow(upload.uploadId)).nameEnvelope).toBeNull();
    });

    test('a replaced file gets its new version and its name together', async () => {
        const file = await landed();
        const upload = await under(file);
        const name = await nameFor(upload, { changeSeq: Number(file.changeSeq) });
        expect((await start(upload, name)).status).toBe('ok');
        const node = await finish(upload);
        expect(node.currentVersionId).toBe(upload.row.versionId);
        expect(node.metadataVersion).toBe(2);
        expect(node.metadataEnvelope).toEqual(name.metadataEnvelope);
        expect(await keptNames(node.id)).toEqual([]);
    });

    test('a rename between the start and the end stays, and the file lands under it', async () => {
        const file = await landed();
        const upload = await under(file);
        expect((await start(upload, await nameFor(upload))).status).toBe('ok');
        const renamed = await signed.renameNode({
            workspaceId: account.workspaceId,
            userId: account.userId,
            nodeId: file.id,
            metadataVersion: 1,
            keyEpoch: file.keyEpoch,
            metadataEnvelope: metadataEnvelope(),
        });
        if (renamed.status !== 'ok') throw new Error(renamed.status);
        const node = await finish(upload);
        expect(node.currentVersionId).toBe(upload.row.versionId);
        expect(node.metadataVersion).toBe(2);
        expect(node.metadataEnvelope).toEqual(renamed.node.metadataEnvelope);
        expect((await uploadRow(upload.uploadId)).nameEnvelope).toBeNull();
    });

    test('one sealed under keys the file doesn’t have is left out: nothing would open it', async () => {
        const upload = await under();
        const name = await nameFor(upload, { keyEpoch: upload.row.keyEpoch + 1 });
        expect((await start(upload, name)).status).toBe('ok');
        expect((await finish(upload)).metadataVersion).toBe(1);
    });

    test('one made over an item that has changed since is left out, as a rename is refused', async () => {
        const file = await landed();
        const upload = await under(file);
        const name = await nameFor(upload, { changeSeq: Number(file.changeSeq) - 1 });
        expect((await start(upload, name)).status).toBe('ok');
        const node = await finish(upload);
        expect(node.currentVersionId).toBe(upload.row.versionId);
        expect(node.metadataVersion).toBe(1);
    });

    test('a file in the Trash takes the version and keeps its name', async () => {
        const file = await landed();
        const upload = await under(file);
        expect((await start(upload, await nameFor(upload))).status).toBe('ok');
        const trashed = await drive.trashNode({
            workspaceId: account.workspaceId,
            nodeId: file.id,
        });
        expect(trashed.status).toBe('ok');
        expect((await finish(upload)).metadataVersion).toBe(1);
    });

    /* Someone else who may change `nodeId` and what is in it, and doesn't own the drive. */
    async function editorOf(nodeId: string, keyEpoch: number) {
        const guest = await createTestAccount();
        await createTestIdentity(guest.userId);
        const shared = await drive.createShare({
            workspaceId: account.workspaceId,
            nodeId,
            granterUserId: account.userId,
            granteeUserId: guest.userId,
            role: 'editor',
            keyEpoch,
            shareEnvelope: randomBytes(4565),
        });
        expect(shared.status).toBe('ok');
        return guest;
    }

    test('two who don’t manage take turns at a file: only whoever sealed its name gives it another', async () => {
        const [author, other] = [
            await editorOf(rootId, rootEpoch),
            await editorOf(rootId, rootEpoch),
        ];
        const first = await under(undefined, author.userId);
        expect((await start(first, undefined, author.userId)).status).toBe('ok');
        let node = await finish(first);
        for (let turn = 0; turn < 5; turn += 1)
            for (const { userId } of [author, other]) {
                const upload = await under(node, userId);
                // Sent whoever saves, as a changed app would.
                const name = await nameFor(upload, {}, userId);
                expect((await start(upload, name, userId)).status).toBe('ok');
                const before = node.metadataEnvelope;
                node = await finish(upload);
                expect(node.currentVersionId).toBe(upload.row.versionId);
                expect(node.metadataEnvelope).toEqual(
                    userId === author.userId ? name.metadataEnvelope : before,
                );
            }
        // The author's own first name: the oldest under a key is kept once, since it can tell
        // the owner's device which key is the right one (keepName).
        expect(await keptNames(node.id)).toMatchObject([{ metadataVersion: 1 }]);
        // The owner's save names it again, whoever sealed the name, and they can still rename it.
        const owners = await under(node);
        const name = await nameFor(owners, { changeSeq: Number(node.changeSeq) });
        expect((await start(owners, name)).status).toBe('ok');
        node = await finish(owners);
        expect(node.metadataEnvelope).toEqual(name.metadataEnvelope);
        expect(await keptNames(node.id)).toHaveLength(1);
        const renamed = await signed.renameNode({
            workspaceId: account.workspaceId,
            userId: account.userId,
            nodeId: node.id,
            metadataVersion: node.metadataVersion,
            keyEpoch: node.keyEpoch,
            metadataEnvelope: metadataEnvelope(),
        });
        expect(renamed.status).toBe('ok');
    });

    test('signed as saved from a link, or as sealed again, it is taken like an ordinary one', async () => {
        for (const form of ['saved', 'resealed'] as const) {
            const upload = await under();
            const name = await nameFor(upload);
            const statement = {
                workspaceId: account.workspaceId,
                nodeId: upload.row.nodeId,
                kind: 'file' as const,
                metadataVersion: 2,
                metadataEnvelope: name.metadataEnvelope,
            };
            const metadataSignature = signerFor(account.userId).sign(
                metadataStatement(statement, form),
            );
            expect((await start(upload, { ...name, metadataSignature })).status).toBe('ok');
            expect((await finish(upload)).metadataEnvelope).toEqual(name.metadataEnvelope);
        }
    });

    test('a new file’s second name keeps nothing, whoever uploads it, also when its keys change on the way', async () => {
        const guest = await editorOf(rootId, rootEpoch);
        const upload = await under(undefined, guest.userId);
        const name = await nameFor(upload, {}, guest.userId);
        expect((await start(upload, name, guest.userId)).status).toBe('ok');
        const node = await finish(upload);
        expect(node.metadataVersion).toBe(2);
        expect(await keptNames(node.id)).toEqual([]);

        const rekeyed = await under(undefined, guest.userId);
        const before = await nameFor(rekeyed, {}, guest.userId);
        expect((await start(rekeyed, before, guest.userId)).status).toBe('ok');
        await db
            .update(driveNodes)
            .set({ keyEpoch: rekeyed.row.keyEpoch + 1 })
            .where(eq(driveNodes.id, rekeyed.row.nodeId));
        // Not published under the old keys: the uploader's device attaches it under a name of its own.
        const late = await drive.finishCompleting(
            account.workspaceId,
            rekeyed.uploadId,
            rekeyed.size,
        );
        expect(late.status).toBe('conflicted');
        expect((await rowOf(rekeyed.row.nodeId)).metadataVersion).toBe(1);
        const id = randomUUID();
        const attached = await signed.attachUpload(account.workspaceId, rekeyed.uploadId, {
            mode: 'sibling',
            userId: guest.userId,
            node: {
                id,
                parentId: rootId,
                keyEpoch: await epoch(),
                parentKeyEpoch: rootEpoch,
                keyEnvelope: keyEnvelope(),
                metadataEnvelope: metadataEnvelope(),
            },
            contentKeyEnvelope: keyEnvelope(),
        });
        expect(attached.status).toBe('published');
        expect([...(await keptNames(rekeyed.row.nodeId)), ...(await keptNames(id))]).toEqual([]);
    });

    test('an editor’s over the owner’s name is left out, and nothing is kept', async () => {
        const file = await landed();
        const guest = await editorOf(file.id, file.keyEpoch);
        const upload = await under(file, guest.userId);
        const name = await nameFor(upload, {}, guest.userId);
        expect((await start(upload, name, guest.userId)).status).toBe('ok');
        const node = await finish(upload);
        expect(node.currentVersionId).toBe(upload.row.versionId);
        expect(node.metadataSigner).toMatchObject({ id: account.userId });
        expect(node.metadataEnvelope).toEqual(file.metadataEnvelope);
        expect(await keptNames(file.id)).toEqual([]);
    });

    test('one that isn’t signed as it stands by whoever began the upload is refused, and nothing starts', async () => {
        const guest = await createTestAccount();
        await createTestIdentity(guest.userId);
        const upload = await under();
        const name = await nameFor(upload);
        const refused = [
            { ...name, metadataEnvelope: metadataEnvelope() },
            // Signed for another place in the order: the version is part of what is signed.
            { ...name, metadataVersion: 2 },
            await nameFor(upload, {}, guest.userId),
        ];
        for (const bad of refused)
            expect(await start(upload, bad)).toEqual({ status: 'bad-signature' });
        expect((await uploadRow(upload.uploadId)).status).toBe('open');
        // Another editor who ends the upload can't name the file in passing either.
        const shared = await drive.createShare({
            workspaceId: account.workspaceId,
            nodeId: rootId,
            granterUserId: account.userId,
            granteeUserId: guest.userId,
            role: 'editor',
            keyEpoch: rootEpoch,
            shareEnvelope: randomBytes(4565),
        });
        expect(shared.status).toBe('ok');
        const theirs = await nameFor(upload, {}, guest.userId);
        expect(await start(upload, theirs, guest.userId)).toEqual({ status: 'bad-signature' });
        expect((await start(upload)).status).toBe('ok');
        expect((await finish(upload)).metadataVersion).toBe(1);
    });

    test('the first request’s counts: a repeat neither replaces it nor adds one', async () => {
        const first = await under();
        const name = await nameFor(first);
        expect((await start(first, name)).status).toBe('ok');
        expect((await start(first, await nameFor(first))).status).toBe('ok');
        expect((await finish(first)).metadataEnvelope).toEqual(name.metadataEnvelope);
        const second = await under();
        expect((await start(second)).status).toBe('ok');
        expect((await start(second, await nameFor(second))).status).toBe('ok');
        expect((await finish(second)).metadataVersion).toBe(1);
    });

    test('attached beside a file someone else replaced, it has the name the attach gave it', async () => {
        const file = await landed();
        const [ours, winner] = [await under(file), await under(file)];
        expect((await start(ours, await nameFor(ours))).status).toBe('ok');
        expect((await start(winner)).status).toBe('ok');
        await finish(winner);
        const lost = await drive.finishCompleting(account.workspaceId, ours.uploadId, ours.size);
        expect(lost.status).toBe('conflicted');
        expect((await rowOf(file.id)).metadataVersion).toBe(1);
        const envelope = metadataEnvelope();
        const attached = await signed.attachUpload(account.workspaceId, ours.uploadId, {
            mode: 'sibling',
            userId: account.userId,
            node: {
                id: randomUUID(),
                parentId: rootId,
                keyEpoch: await epoch(),
                parentKeyEpoch: rootEpoch,
                keyEnvelope: keyEnvelope(),
                metadataEnvelope: envelope,
            },
            contentKeyEnvelope: keyEnvelope(),
        });
        if (attached.status !== 'published') throw new Error(attached.status);
        expect(attached.node).toMatchObject({ metadataVersion: 1, metadataEnvelope: envelope });
        expect((await uploadRow(ours.uploadId)).nameEnvelope).toBeNull();
    });

    test('an upload let go of keeps none of it', async () => {
        const file = await landed();
        const upload = await under(file);
        expect((await start(upload, await nameFor(upload))).status).toBe('ok');
        // Not as large as it was declared.
        const done = await drive.finishCompleting(account.workspaceId, upload.uploadId, 1n);
        expect(done.status).toBe('size-mismatch');
        expect(await uploadRow(upload.uploadId)).toMatchObject({
            status: 'aborted',
            nameEnvelope: null,
        });
        expect((await rowOf(file.id)).metadataVersion).toBe(1);
    });

    test('a server from before it can still settle an upload that has one', async () => {
        const upload = await under();
        expect((await start(upload, await nameFor(upload))).status).toBe('ok');
        // What the last release's publish and release each write to this row, and nothing more.
        for (const status of ['completed', 'aborted'] as const)
            await db
                .update(driveUploads)
                .set({ status, reservedBytes: 0n })
                .where(eq(driveUploads.id, upload.uploadId));
        expect((await uploadRow(upload.uploadId)).nameEnvelope).not.toBeNull();
    });
});

describe('an uploader whose access changed while their bytes were stored', () => {
    async function share(guest: { userId: string }, role: 'viewer' | 'editor') {
        const made = await drive.createShare({
            workspaceId: account.workspaceId,
            nodeId: rootId,
            granterUserId: account.userId,
            granteeUserId: guest.userId,
            role,
            keyEpoch: rootEpoch,
            shareEnvelope: randomBytes(4565),
        });
        if (made.status !== 'ok') throw new Error(made.status);
        return made.share.id;
    }
    /* A guest who may edit the root, a file of the owner's in it, and what it all takes. */
    async function shared() {
        const guest = await createTestAccount();
        await createTestIdentity(guest.userId);
        const shareId = await share(guest, 'editor');
        const first = await begin(1n * MiB);
        if (first.result.status !== 'ok') throw new Error(first.result.status);
        const published = await publish(first.result.uploadId, first.ciphertext);
        if (published.status !== 'published') throw new Error(published.status);
        return { guest, shareId, node: published.node, before: await storage() };
    }
    type Shared = Awaited<ReturnType<typeof shared>>;
    const over = ({ node }: Shared) => ({
        nodeId: node.id,
        keyEpoch: node.keyEpoch,
        expectedVersionId: node.currentVersionId,
    });
    const ended = ({ shareId }: Shared) =>
        drive.revokeShare(account.workspaceId, shareId, account.userId);
    const lowered = ({ guest }: Shared) => share(guest, 'viewer');
    const gone = ({ guest }: Shared) => deleteTestAccount(guest.userId);

    test.each([
        ['a new file', 'their share ended', ended, 'not-found'],
        ['a new file', 'their role lowered to viewer', lowered, 'forbidden'],
        ['a new file', 'their account deleted', gone, 'not-found'],
        ['a new version', 'their share ended', ended, 'not-found'],
        ['a new version', 'their role lowered to viewer', lowered, 'forbidden'],
    ] as const)(
        '%s, %s: nothing is published or charged, and the reservation goes',
        async (what, _how, change, refusal) => {
            const world = await shared();
            const { node, before } = world;
            const mine = await begin(
                2n * MiB,
                what === 'a new version' ? over(world) : undefined,
                undefined,
                undefined,
                world.guest.userId,
            );
            if (mine.result.status !== 'ok') throw new Error(mine.result.status);
            const { uploadId } = mine.result;
            expect((await drive.startCompleting(account.workspaceId, uploadId)).status).toBe('ok');
            await change(world);
            expect(
                await drive.finishCompleting(account.workspaceId, uploadId, mine.ciphertext),
            ).toEqual({ status: refusal, released: true });
            expect(await storage()).toEqual(before);
            const listing = await drive.listChildren({
                workspaceId: account.workspaceId,
                parentId: rootId,
            });
            if (listing.status !== 'ok') throw new Error(listing.status);
            expect(listing.children.map((child) => [child.id, child.currentVersionId])).toEqual([
                [node.id, node.currentVersionId],
            ]);
            // Its stored object is the worker's to delete.
            expect(
                (await db.select().from(driveObjectDeletions)).map((row) => row.objectId),
            ).toEqual([mine.objectId]);
        },
    );

    test('begin asks about the very folder, or the very file, it writes: not of the share they have elsewhere', async () => {
        const { guest, shareId, node } = await shared();
        // An editor's share of the file alone: it may be replaced, and nothing added beside it.
        await drive.revokeShare(account.workspaceId, shareId, account.userId);
        const fileShare = async (role: 'viewer' | 'editor') => {
            const made = await drive.createShare({
                workspaceId: account.workspaceId,
                nodeId: node.id,
                granterUserId: account.userId,
                granteeUserId: guest.userId,
                role,
                keyEpoch: node.keyEpoch,
                shareEnvelope: randomBytes(4565),
            });
            expect(made.status).toBe('ok');
        };
        const before = await storage();
        const replace = () =>
            begin(
                2n * MiB,
                {
                    nodeId: node.id,
                    keyEpoch: node.keyEpoch,
                    expectedVersionId: node.currentVersionId,
                },
                undefined,
                undefined,
                guest.userId,
            );
        const add = () => begin(2n * MiB, undefined, undefined, undefined, guest.userId);
        expect((await replace()).result).toEqual({ status: 'not-found' });
        await fileShare('editor');
        expect((await add()).result).toEqual({ status: 'not-found' });
        // An editor of the folder, a viewer of this one file in it: the other way round.
        await share(guest, 'editor');
        await fileShare('viewer');
        expect((await replace()).result).toEqual({ status: 'forbidden' });
        expect(await storage()).toEqual(before);
        expect((await add()).result.status).toBe('ok');
    });

    test('asked by someone else whose access ended: the owner’s file lands, and they are told nothing of it', async () => {
        const world = await shared();
        const { guest } = world;
        const owners = await begin(2n * MiB);
        if (owners.result.status !== 'ok') throw new Error(owners.result.status);
        const { uploadId } = owners.result;
        const finish = () =>
            drive.finishCompleting(account.workspaceId, uploadId, owners.ciphertext, guest.userId);
        expect(
            (await drive.startCompleting(account.workspaceId, uploadId, guest.userId)).status,
        ).toBe('ok');
        await ended(world);
        expect(await finish()).toEqual({ status: 'not-found' });
        expect((await drive.getUpload(account.workspaceId, uploadId))?.status).toBe('completed');
        // Finished now: neither step says so, nor hands over the file.
        expect(await finish()).toEqual({ status: 'not-found' });
        expect(await drive.startCompleting(account.workspaceId, uploadId, guest.userId)).toEqual({
            status: 'not-found',
        });
        // Shared again as an editor, they are answered as one who got there through that share.
        const shareId = await share(guest, 'editor');
        expect(await finish()).toMatchObject({ status: 'completed', shareId });
    });

    /*
     * The owner attaches the uploader's conflicted version while the uploader's cancel, let through
     * a moment before, waits behind it for the folder's lock: what the cancel finds is finished.
     */
    test('a cancel that waited while the upload was finished says nothing of it once access ended', async () => {
        const world = await shared();
        const { guest, node } = world;
        const mine = await begin(2n * MiB, over(world), undefined, undefined, guest.userId);
        if (mine.result.status !== 'ok') throw new Error(mine.result.status);
        const { uploadId } = mine.result;
        await db
            .update(driveNodes)
            .set({ keyEpoch: node.keyEpoch + 1 })
            .where(eq(driveNodes.id, node.id));
        expect((await publish(uploadId, mine.ciphertext)).status).toBe('conflicted');
        await ended(world);
        const observer = lockObserver();
        try {
            await observer.query('begin');
            await observer.query('select id from workspaces where id = $1 for update', [
                account.workspaceId,
            ]);
            const attached = signed.attachUpload(account.workspaceId, uploadId, {
                mode: 'same-node',
                userId: account.userId,
                keyEpoch: node.keyEpoch + 1,
                contentKeyEnvelope: keyEnvelope(),
            });
            // Asked on another connection: inside a transaction the view stays as first read.
            const waiting = async () => {
                const { rows } = await db.execute<{ waiting: number }>(
                    sql`select count(*)::int as waiting from pg_stat_activity
                        where datname = current_database() and wait_event_type = 'Lock'`,
                );
                return rows[0]!.waiting;
            };
            await vi.waitFor(async () => expect(await waiting()).toBe(1), { timeout: 10_000 });
            const cancelled = drive.abortUpload(account.workspaceId, uploadId, {
                by: guest.userId,
            });
            // Let in (the upload was still theirs to cancel), and behind the attach.
            await vi.waitFor(async () => expect(await waiting()).toBe(2), { timeout: 10_000 });
            await observer.query('commit');
            expect((await attached).status).toBe('published');
            expect(await cancelled).toEqual({ status: 'not-found' });
        } finally {
            await observer.query('rollback').catch(() => {});
            await observer.end();
        }
    });

    test('an editor still: the file lands, charged to the folder’s owner', async () => {
        const { guest, before } = await shared();
        const mine = await begin(2n * MiB, undefined, undefined, undefined, guest.userId);
        if (mine.result.status !== 'ok') throw new Error(mine.result.status);
        expect((await publish(mine.result.uploadId, mine.ciphertext)).status).toBe('published');
        expect(await storage()).toEqual({ used: before.used + mine.ciphertext, reserved: 0n });
    });

    test.each([
        ['their share ended', ended, 'not-found'],
        ['their role lowered to viewer', lowered, 'forbidden'],
    ] as const)(
        'attaching over the file after a key change, %s: refused, and the owner may still attach it',
        async (_how, change, refusal) => {
            const world = await shared();
            const { guest, node } = world;
            const mine = await begin(2n * MiB, over(world), undefined, undefined, guest.userId);
            if (mine.result.status !== 'ok') throw new Error(mine.result.status);
            const { uploadId } = mine.result;
            await db
                .update(driveNodes)
                .set({ keyEpoch: node.keyEpoch + 1 })
                .where(eq(driveNodes.id, node.id));
            expect((await publish(uploadId, mine.ciphertext)).status).toBe('conflicted');
            await change(world);
            const attach = (userId: string) =>
                signed.attachUpload(account.workspaceId, uploadId, {
                    mode: 'same-node',
                    userId,
                    keyEpoch: node.keyEpoch + 1,
                    contentKeyEnvelope: keyEnvelope(),
                });
            expect(await attach(guest.userId)).toEqual({ status: refusal });
            expect((await attach(account.userId)).status).toBe('published');
        },
    );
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

/*
 * A node begun by an upload of a new file is nobody's until that upload publishes it. Its id is not
 * secret (a key change lists it), and whatever else is on the node is not that upload's to take.
 */
describe('a file whose first upload has not finished', () => {
    async function unseen() {
        const first = await begin(1n * MiB);
        if (first.result.status !== 'ok') throw new Error(first.result.status);
        const upload = (await drive.getUpload(account.workspaceId, first.result.uploadId))!;
        return { uploadId: upload.id, nodeId: upload.nodeId, keyEpoch: upload.keyEpoch, first };
    }

    test('takes no second upload', async () => {
        const { nodeId, keyEpoch, first } = await unseen();
        const second = await begin(2n * MiB, { nodeId, keyEpoch, expectedVersionId: null });
        expect(second.result.status).toBe('not-found');
        expect((await storage()).reserved).toBe(first.ciphertext);
    });

    /* A second upload on that file all the same, as a server from before begin refused it took it. */
    async function onto({ nodeId, keyEpoch }: { nodeId: string; keyEpoch: number }) {
        const other = await begin(2n * MiB);
        if (other.result.status !== 'ok') throw new Error(other.result.status);
        const upload = (await drive.getUpload(account.workspaceId, other.result.uploadId))!;
        await db
            .update(driveUploads)
            .set({ nodeId, keyEpoch, newNode: false })
            .where(eq(driveUploads.id, upload.id));
        await db.update(fileVersions).set({ nodeId }).where(eq(fileVersions.id, upload.versionId));
        await db.delete(driveNodes).where(eq(driveNodes.id, upload.nodeId));
        return { uploadId: upload.id, versionId: upload.versionId, size: other.ciphertext };
    }
    const nodeNow = async (nodeId: string) =>
        (await db.select().from(driveNodes).where(eq(driveNodes.id, nodeId)))[0];
    const versionOf = async (versionId: string) =>
        (await db.select().from(fileVersions).where(eq(fileVersions.id, versionId)))[0];

    test('cancelled after another upload published on it: the file and its version stay, only its own bytes go', async () => {
        const mine = await unseen();
        const theirs = await onto(mine);
        expect((await publish(theirs.uploadId, theirs.size)).status).toBe('published');
        expect((await drive.abortUpload(account.workspaceId, mine.uploadId)).status).toBe('ok');
        expect((await nodeNow(mine.nodeId))?.currentVersionId).toBe(theirs.versionId);
        expect((await versionOf(theirs.versionId))?.status).toBe('ready');
        expect(await storage()).toEqual({ used: theirs.size, reserved: 0n });
    });

    test('cancelled while another upload is on it: that one goes on, and lands', async () => {
        const mine = await unseen();
        const theirs = await onto(mine);
        expect((await drive.abortUpload(account.workspaceId, mine.uploadId)).status).toBe('ok');
        expect(await storage()).toEqual({ used: 0n, reserved: theirs.size });
        expect((await publish(theirs.uploadId, theirs.size)).status).toBe('published');
        expect((await nodeNow(mine.nodeId))?.currentVersionId).toBe(theirs.versionId);
    });

    test('finished after another upload published on it: never over that version, and attached beside it', async () => {
        const mine = await unseen();
        const theirs = await onto(mine);
        expect((await publish(theirs.uploadId, theirs.size)).status).toBe('published');
        expect((await publish(mine.uploadId, mine.first.ciphertext)).status).toBe('conflicted');
        const attached = await signed.attachUpload(account.workspaceId, mine.uploadId, {
            mode: 'sibling',
            userId: account.userId,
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
        expect(attached.status).toBe('published');
        expect((await nodeNow(mine.nodeId))?.currentVersionId).toBe(theirs.versionId);
        expect((await versionOf(theirs.versionId))?.status).toBe('ready');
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
        expect(await finish(upload)).toEqual({ status: 'parent-trashed', released: true });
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
        expect(await finish(upload)).toEqual({ status: 'parent-trashed', released: true });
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
