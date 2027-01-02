import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import {
    closeDatabase,
    createTestAccount,
    createTestIdentity,
    ownFeed,
    resetDatabase,
} from '../test/helpers';
import * as signed from '../test/signed';
import { db } from './client';
import * as drive from './drive';
import * as rotations from './rotations';
import { eq, inArray, sql } from 'drizzle-orm';
import { driveNodes, workspaceKeys } from './schema';
import { sealShareCursor } from './share-cursor';

/*
 * The change feed is a range over the workspace's sequence, tombstones
 * included; a share's feed is that range filtered to the shared subtree plus
 * the moves across its boundary, and it ends with the share.
 */

const env = () => randomBytes(72);
const meta = () => randomBytes(100);

let owner: Awaited<ReturnType<typeof createTestAccount>>;
let guest: Awaited<ReturnType<typeof createTestAccount>>;
let rootId: string;
let rootEpoch: number;

async function epoch() {
    return (await drive.allocateKeyEpochs(owner.workspaceId, 1))!.from;
}
async function folder(parentId: string, parentKeyEpoch: number) {
    const created = await signed.createFolders({
        workspaceId: owner.workspaceId,
        userId: owner.userId,
        folders: [
            {
                id: randomUUID(),
                parentId,
                envelopes: {
                    keyEpoch: await epoch(),
                    parentKeyEpoch,
                    keyEnvelope: env(),
                    metadataEnvelope: meta(),
                },
            },
        ],
    });
    if (created.status !== 'created') throw new Error(created.status);
    return created.nodes[0]!;
}

/* A suite 3 share of `node` to the guest, the only kind served; its id. */
async function shareWithGuest(node: { id: string; keyEpoch: number }) {
    const shared = await drive.createShare({
        workspaceId: owner.workspaceId,
        nodeId: node.id,
        granterUserId: owner.userId,
        granteeUserId: guest.userId,
        role: 'viewer',
        keyEpoch: node.keyEpoch,
        shareEnvelope: randomBytes(4565),
    });
    if (shared.status !== 'ok') throw new Error(shared.status);
    return shared.share.id;
}
/* Where a feed starts for a share listed now, as shared-with-me hands it out. */
async function cursorNow(shareId: string) {
    return sealShareCursor(shareId, (await drive.getPersonalWorkspace(owner.userId))!.changeSeq);
}
async function feedOf(shareId: string, cursor?: string) {
    const page = await drive.listShareChanges({ shareId, granteeUserId: guest.userId, cursor });
    if (page.status !== 'ok') throw new Error(page.status);
    return page;
}

beforeEach(async () => {
    await resetDatabase();
    owner = await createTestAccount();
    guest = await createTestAccount();
    for (const person of [owner, guest]) await createTestIdentity(person.userId);
    await db.insert(workspaceKeys).values({
        workspaceId: owner.workspaceId,
        userId: owner.userId,
        keyVersion: 1,
        wrappingSalt: randomBytes(32),
        wrappingNonce: randomBytes(24),
        encryptedKey: randomBytes(48),
    });
    const created = await signed.createRoot({
        workspaceId: owner.workspaceId,
        userId: owner.userId,
        id: randomUUID(),
        envelopes: {
            keyEpoch: await epoch(),
            parentKeyEpoch: 1,
            keyEnvelope: env(),
            metadataEnvelope: meta(),
        },
    });
    if (created.status !== 'created') throw new Error(created.status);
    rootId = created.root.id;
    rootEpoch = created.root.keyEpoch;
});
afterEach(() => void vi.restoreAllMocks());
afterAll(closeDatabase);

describe('change feeds', () => {
    test("trash and restore reach the feed but leave the item's date alone", async () => {
        const a = await folder(rootId, rootEpoch);
        const before = a.updatedAt;
        const trashed = await drive.trashNode({ workspaceId: owner.workspaceId, nodeId: a.id });
        if (trashed.status !== 'ok') throw new Error(trashed.status);
        expect(trashed.node.trashedAt).not.toBeNull();
        expect(trashed.node.updatedAt).toEqual(before);
        expect(trashed.node.changeSeq).toBeGreaterThan(a.changeSeq ?? 0);
        const restored = await drive.restoreNode({ workspaceId: owner.workspaceId, nodeId: a.id });
        if (restored.status !== 'ok') throw new Error(restored.status);
        expect(restored.node.trashedAt).toBeNull();
        expect(restored.node.updatedAt).toEqual(before);
        expect(restored.node.changeSeq).toBeGreaterThan(trashed.node.changeSeq ?? 0);
    });

    test('the workspace feed is ordered, cursored, and carries tombstones', async () => {
        const start = (await drive.getPersonalWorkspace(owner.userId))!.changeSeq;
        const a = await folder(rootId, rootEpoch);
        const b = await folder(rootId, rootEpoch);
        const first = await ownFeed({
            workspaceId: owner.workspaceId,
            since: start,
            limit: 1,
        });
        expect(first.changes.map((c) => (c.kind === 'node' ? c.node.id : null))).toEqual([a.id]);
        expect(first.hasMore).toBe(true);
        const rest = await ownFeed({
            workspaceId: owner.workspaceId,
            since: first.nextCursor,
        });
        expect(rest.changes.map((c) => (c.kind === 'node' ? c.node.id : null))).toEqual([b.id]);
        expect(rest.hasMore).toBe(false);
        // Nothing new: the cursor stays put.
        const quiet = await ownFeed({
            workspaceId: owner.workspaceId,
            since: rest.nextCursor,
        });
        expect(quiet.changes).toEqual([]);
        expect(quiet.nextCursor).toBe(rest.nextCursor);
        // Trash, then purge: a change, then a tombstone with its parent still named.
        await drive.trashNode({ workspaceId: owner.workspaceId, nodeId: b.id });
        await drive.purgeNode({ workspaceId: owner.workspaceId, nodeId: b.id });
        const after = await ownFeed({
            workspaceId: owner.workspaceId,
            since: rest.nextCursor,
        });
        expect(after.changes.map((c) => c.kind)).toEqual(['tombstone']);
        expect(after.changes[0]).toMatchObject({ nodeId: b.id, parentId: rootId });
        // Another workspace's changes never show.
        expect((await ownFeed({ workspaceId: guest.workspaceId, since: 0 })).changes).toEqual([]);
    });

    test('a share’s feed is the subtree only, with moves across the boundary as events, until the share ends', async () => {
        const project = await folder(rootId, rootEpoch);
        const outside = await folder(rootId, rootEpoch);
        const shareId = await shareWithGuest(project);
        const start = await cursorNow(shareId);
        const inner = await folder(project.id, project.keyEpoch);
        await folder(outside.id, outside.keyEpoch);
        const feed = await feedOf(shareId, start);
        expect(feed.changes.map((c) => (c.kind === 'node' ? c.node.id : c.kind))).toEqual([
            inner.id,
        ]);
        // The cursor advanced past the outside change too, so it is never re-examined.
        expect((await feedOf(shareId, feed.cursor)).changes).toEqual([]);
        const elsewhere = await folder(outside.id, outside.keyEpoch);
        const skipped = await feedOf(shareId, feed.cursor);
        expect(skipped.changes).toEqual([]);

        // Move inner out: the grantee sees it leave. Move elsewhere in: it enters.
        await drive.moveNode({
            workspaceId: owner.workspaceId,
            nodeId: inner.id,
            parentId: outside.id,
            parentKeyEpoch: outside.keyEpoch,
            keyEnvelope: env(),
        });
        await drive.moveNode({
            workspaceId: owner.workspaceId,
            nodeId: elsewhere.id,
            parentId: project.id,
            parentKeyEpoch: project.keyEpoch,
            keyEnvelope: env(),
        });
        const moved = await feedOf(shareId, skipped.cursor);
        expect(moved.changes.map((c) => [c.kind, 'nodeId' in c ? c.nodeId : c.node.id])).toEqual([
            ['left', inner.id],
            ['node', elsewhere.id],
            ['entered', elsewhere.id],
        ]);
        // A move within the subtree is a plain change, no event; and the feed is state, not a
        // log: a node created and then moved since the cursor appears once, as it is now.
        const deeper = await folder(elsewhere.id, elsewhere.keyEpoch);
        await drive.moveNode({
            workspaceId: owner.workspaceId,
            nodeId: deeper.id,
            parentId: project.id,
            parentKeyEpoch: project.keyEpoch,
            keyEnvelope: env(),
        });
        const within = await feedOf(shareId, moved.cursor);
        expect(within.changes.map((c) => [c.kind, 'nodeId' in c ? c.nodeId : c.node.id])).toEqual([
            ['node', deeper.id],
        ]);
        expect(within.changes[0]?.kind === 'node' && within.changes[0].node.parentId).toBe(
            project.id,
        );

        // Someone else's share id, or a revoked share, gets nothing.
        expect(
            (await drive.listShareChanges({ shareId, granteeUserId: owner.userId })).status,
        ).toBe('not-found');
        await drive.revokeShare(owner.workspaceId, shareId, owner.userId);
        expect(
            (await drive.listShareChanges({ shareId, granteeUserId: guest.userId })).status,
        ).toBe('revoked');
    });

    test('a share that ends while a poll is on its way hands over nothing that came after', async () => {
        const project = await folder(rootId, rootEpoch);
        const shareId = await shareWithGuest(project);
        const before = (await feedOf(shareId)).cursor;

        // The share ends, and its folder gets something new, just before the page is read.
        const read = db.transaction.bind(db);
        vi.spyOn(db, 'transaction').mockImplementationOnce((async (
            ...page: Parameters<typeof read>
        ) => {
            await drive.revokeShare(owner.workspaceId, shareId, owner.userId);
            await folder(project.id, project.keyEpoch);
            return read(...page);
        }) as typeof db.transaction);
        const page = await drive.listShareChanges({
            shareId,
            granteeUserId: guest.userId,
            cursor: before,
        });
        expect(page).toEqual({ status: 'revoked' });
    });

    test('what an operator removed from a shared folder is told as deleted, with all it holds', async () => {
        const project = await folder(rootId, rootEpoch);
        const taken = await folder(project.id, project.keyEpoch);
        const inside = await folder(taken.id, taken.keyEpoch);
        const shareId = await shareWithGuest(project);
        // A device that has it all.
        const had = await feedOf(shareId);
        expect(had.changes.map(({ kind }) => kind)).toEqual(['node', 'node', 'node']);
        await drive.removeNode({ workspaceId: owner.workspaceId, nodeId: taken.id });
        // What it holds may change afterwards.
        await db
            .update(driveNodes)
            .set({ changeSeq: sql`${driveNodes.changeSeq} + 1000` })
            .where(eq(driveNodes.id, inside.id));
        const gone = [taken, inside].map(({ id, parentId }) => ({
            kind: 'tombstone',
            nodeId: id,
            parentId,
        }));
        expect((await feedOf(shareId, had.cursor)).changes).toEqual(gone);
        // One that starts now is handed nothing of it either.
        const all = (await feedOf(shareId)).changes;
        expect(all.filter(({ kind }) => kind !== 'node')).toEqual(gone);
        expect(all.flatMap((change) => (change.kind === 'node' ? [change.node.id] : []))).toEqual([
            project.id,
        ]);
        // The owner's own feed goes on as it was.
        const own = await ownFeed({ workspaceId: owner.workspaceId, since: 0 });
        expect(own.changes.every(({ kind }) => kind === 'node')).toBe(true);
    });

    test('deletions show only inside the share, however they were purged; older tombstones never', async () => {
        const project = await folder(rootId, rootEpoch);
        const outside = await folder(rootId, rootEpoch);
        const sub = await folder(project.id, project.keyEpoch);
        const leaf = await folder(sub.id, sub.keyEpoch);
        const gone = await folder(outside.id, outside.keyEpoch);
        const shareId = await shareWithGuest(project);
        const start = await cursorNow(shareId);
        // Inside: a folder deleted forever, and its child purged after it by the fan-out.
        await drive.trashNode({ workspaceId: owner.workspaceId, nodeId: sub.id });
        await drive.purgeNode({ workspaceId: owner.workspaceId, nodeId: sub.id });
        expect(await drive.purgeDescendants()).toBe(1);
        // Outside: a deletion elsewhere in the owner's drive.
        await drive.trashNode({ workspaceId: owner.workspaceId, nodeId: gone.id });
        await drive.purgeNode({ workspaceId: owner.workspaceId, nodeId: gone.id });
        const feed = await feedOf(shareId, start);
        const tombstones = feed.changes.filter((c) => c.kind === 'tombstone');
        expect(tombstones).toEqual([
            { kind: 'tombstone', nodeId: sub.id, parentId: project.id },
            { kind: 'tombstone', nodeId: leaf.id, parentId: sub.id },
        ]);
        // Nothing about the outside folder, in any form: not its trashing, not its tombstone.
        expect(JSON.stringify(feed.changes)).not.toContain(gone.id);
        // The owner's own feed still has every deletion.
        const own = await ownFeed({ workspaceId: owner.workspaceId, since: 0 });
        expect(own.changes.filter((c) => c.kind === 'tombstone').map((c) => c.nodeId)).toEqual(
            expect.arrayContaining([sub.id, leaf.id, gone.id]),
        );

        // A tombstone from before ancestors were recorded is never shown to a grantee.
        const old = await folder(project.id, project.keyEpoch);
        const before = await feedOf(shareId, feed.cursor);
        await drive.trashNode({ workspaceId: owner.workspaceId, nodeId: old.id });
        await drive.purgeNode({ workspaceId: owner.workspaceId, nodeId: old.id });
        await db
            .update(driveNodes)
            .set({ purgedAncestorIds: null })
            .where(eq(driveNodes.id, old.id));
        const after = await feedOf(shareId, before.cursor);
        expect(after.changes.filter((c) => c.kind === 'tombstone')).toEqual([]);
    });

    test('the cursor is sealed: no sequence numbers, a fresh value each poll, refused when tampered or moved', async () => {
        const project = await folder(rootId, rootEpoch);
        const other = await folder(rootId, rootEpoch);
        const shareId = await shareWithGuest(project);
        const otherShareId = await shareWithGuest(other);
        await folder(project.id, project.keyEpoch);
        const first = await feedOf(shareId);
        expect(first.changes.length).toBeGreaterThan(0);
        // Changes are in order but carry no sequence of the owner's.
        for (const change of first.changes) expect(change).not.toHaveProperty('changeSeq');
        // The same position seals to a different string every time.
        const again = await feedOf(shareId, first.cursor);
        const third = await feedOf(shareId, again.cursor);
        expect(again.changes).toEqual([]);
        expect(third.cursor).not.toBe(again.cursor);
        // One flipped character, a truncated cursor, or another share's cursor is refused.
        const flipped = `${first.cursor.slice(0, 10)}${first.cursor[10] === 'A' ? 'B' : 'A'}${first.cursor.slice(11)}`;
        for (const cursor of [flipped, first.cursor.slice(1), 'not a cursor'])
            expect(
                (await drive.listShareChanges({ shareId, granteeUserId: guest.userId, cursor }))
                    .status,
            ).toBe('bad-cursor');
        const foreign = await feedOf(otherShareId);
        expect(
            (
                await drive.listShareChanges({
                    shareId,
                    granteeUserId: guest.userId,
                    cursor: foreign.cursor,
                })
            ).status,
        ).toBe('bad-cursor');
    });
});

/*
 * The file an upload will make is there from the moment it begins, so that the upload has
 * something to finish, and nobody is told of it until it does. A write that gave it a change
 * number would put it in every device's feed, and cancelling the upload takes the row away with
 * no deletion for them to hear of: they would keep a file that isn't there.
 */
describe('a file whose first upload has not finished', () => {
    const begin = async () => {
        const id = randomUUID();
        const objectId = randomUUID();
        const keyEpoch = await epoch();
        const begun = await signed.beginUpload({
            workspaceId: owner.workspaceId,
            userId: owner.userId,
            node: {
                existing: false,
                id,
                parentId: rootId,
                envelopes: {
                    keyEpoch,
                    parentKeyEpoch: rootEpoch,
                    keyEnvelope: env(),
                    metadataEnvelope: meta(),
                },
            },
            version: { id: randomUUID(), contentKeyEnvelope: env() },
            object: {
                id: objectId,
                objectKey: `ws/${owner.workspaceId}/${objectId}`,
                contentSuite: 2,
                chunkSize: 8 * 1024 * 1024,
                chunkCount: 1,
                contentNonce: randomBytes(16),
                ciphertextSize: 1040n,
            },
            multipartId: `mp-${objectId}`,
            expiresAt: new Date(Date.now() + 3600_000),
        });
        if (begun.status !== 'ok') throw new Error(begun.status);
        return { id, keyEpoch, uploadId: begun.uploadId };
    };
    type Pending = Awaited<ReturnType<typeof begin>>;
    const workspaceId = () => owner.workspaceId;
    const writes: [string, (file: Pending, folderId: string, folderEpoch: number) => unknown][] = [
        [
            'renamed',
            ({ id, keyEpoch }) =>
                signed.renameNode({
                    workspaceId: workspaceId(),
                    nodeId: id,
                    userId: owner.userId,
                    metadataVersion: 1,
                    keyEpoch,
                    metadataEnvelope: meta(),
                }),
        ],
        [
            'moved',
            ({ id }, parentId, parentKeyEpoch) =>
                drive.moveNode({
                    workspaceId: workspaceId(),
                    nodeId: id,
                    parentId,
                    parentKeyEpoch,
                    keyEnvelope: env(),
                }),
        ],
        ['trashed', ({ id }) => drive.trashNode({ workspaceId: workspaceId(), nodeId: id })],
        [
            'trashed in a batch',
            async ({ id }) =>
                (
                    await drive.trashNodes({
                        workspaceId: workspaceId(),
                        nodeIds: [id],
                        writer: owner.userId,
                    })
                )[0],
        ],
        ['removed', ({ id }) => drive.removeNode({ workspaceId: workspaceId(), nodeId: id })],
        [
            'shared',
            ({ id, keyEpoch }) =>
                drive.createShare({
                    workspaceId: workspaceId(),
                    nodeId: id,
                    granterUserId: owner.userId,
                    granteeUserId: guest.userId,
                    role: 'viewer',
                    keyEpoch,
                    shareEnvelope: randomBytes(4565),
                }),
        ],
        [
            'linked',
            ({ id, keyEpoch }) =>
                drive.createLink({
                    id: randomUUID(),
                    workspaceId: workspaceId(),
                    nodeId: id,
                    granterUserId: owner.userId,
                    tokenHash: randomBytes(32),
                    keyEpoch,
                    linkEnvelope: env(),
                    linkSalt: randomBytes(16),
                    secretEnvelope: randomBytes(104),
                    hasPassword: false,
                    expiresAt: null,
                }),
        ],
        // Not in the feed by itself, but it would hold the workspace's one key change open.
        [
            'given new keys',
            ({ id }) =>
                rotations.startRotation({
                    workspaceId: workspaceId(),
                    nodeId: id,
                    startedBy: owner.userId,
                }),
        ],
    ];

    test.each(writes)('can’t be %s, so cancelling it leaves nothing behind', async (_, write) => {
        const other = await folder(rootId, rootEpoch);
        const since = (await drive.getPersonalWorkspace(owner.userId))!.changeSeq;
        const heard = async () =>
            (await ownFeed({ workspaceId: owner.workspaceId, since })).changes;
        const file = await begin();

        const answer = await write(file, other.id, other.keyEpoch);
        expect(await heard()).toEqual([]);
        expect(answer).toMatchObject(
            (answer as { status: string }).status === 'refused'
                ? { reason: 'not-found' }
                : { status: 'not-found' },
        );

        await drive.abortUpload(owner.workspaceId, file.uploadId);
        expect(await heard()).toEqual([]);
        expect(await db.$count(driveNodes, eq(driveNodes.id, file.id))).toBe(0);
    });

    test('is like any other once it has', async () => {
        const other = await folder(rootId, rootEpoch);
        const file = await begin();
        const started = await drive.startCompleting(owner.workspaceId, file.uploadId);
        if (started.status !== 'ok') throw new Error(started.status);
        const done = await drive.finishCompleting(owner.workspaceId, file.uploadId, 1040n);
        expect(done.status).toBe('published');
        for (const [name, write] of writes.slice(0, 3))
            expect(await write(file, other.id, other.keyEpoch), name).toMatchObject({
                status: 'ok',
                node: { id: file.id },
            });
    });
});

/*
 * The newest change in a workspace can be a deletion, and its tombstone is dropped after its
 * window. A device that reads the whole feed after that ends on the newest change still there,
 * which is below the dropped one: told to start over on every sync, it did, for ever.
 */
describe('a feed whose newest change was a deletion the server has dropped', () => {
    /* Deletes a folder for good, as the last thing that happens, and drops its tombstone. */
    async function deleteAndForget() {
        const last = await folder(rootId, rootEpoch);
        await drive.trashNode({ workspaceId: owner.workspaceId, nodeId: last.id });
        await drive.purgeNode({ workspaceId: owner.workspaceId, nodeId: last.id });
        await db
            .update(driveNodes)
            .set({ purgedAt: sql`now() - interval '91 days'` })
            .where(eq(driveNodes.id, last.id));
        expect(await drive.deleteExpiredTombstones(90)).toBe(1);
    }
    const workspaceId = () => owner.workspaceId;

    test('tells a device that just read all of it to carry on, and an older one to start over', async () => {
        const kept = await folder(rootId, rootEpoch);
        await deleteAndForget();
        // One change a page, so that the last page isn't also the first.
        const first = await ownFeed({ workspaceId: workspaceId(), since: 0, limit: 1 });
        expect(first.hasMore).toBe(true);
        const last = await ownFeed({
            workspaceId: workspaceId(),
            since: first.nextCursor,
            limit: 1,
        });
        expect(last.changes.map((c) => c.changeSeq)).toEqual([kept.changeSeq]);
        expect(last.hasMore).toBe(false);

        const next = await ownFeed({
            workspaceId: workspaceId(),
            since: last.nextCursor,
        });
        expect(next).toMatchObject({ changes: [], resync: false, nextCursor: last.nextCursor });
        // What comes after is not skipped.
        const added = await folder(rootId, rootEpoch);
        const after = await ownFeed({
            workspaceId: workspaceId(),
            since: next.nextCursor,
        });
        expect(after.changes.map((c) => c.changeSeq)).toEqual([added.changeSeq]);

        // One that stood at the newest change before the deletion may still hold the folder.
        const behind = await ownFeed({
            workspaceId: workspaceId(),
            since: kept.changeSeq!,
        });
        expect(behind.resync).toBe(true);
    });

    /*
     * A device filling its copy from nothing keeps where the server was at its first page. It may
     * carry on after any break while the server has dropped no deletion past that: one made since
     * the fill began has a higher number. Both come from the page's own moment.
     */
    test('says where it is and how far it has dropped deletions, as of the page', async () => {
        const kept = await folder(rootId, rootEpoch);
        const fresh = await ownFeed({ workspaceId: workspaceId(), since: 0 });
        expect(fresh).toMatchObject({ head: kept.changeSeq, droppedThrough: 0 });
        const began = fresh.head;

        // A deletion made after the fill began, the workspace's last change, and its tombstone
        // dropped: the page says how far, past where the fill began.
        await deleteAndForget();
        const now = (await drive.getPersonalWorkspace(owner.userId))!.changeSeq;
        const later = await ownFeed({
            workspaceId: workspaceId(),
            since: kept.changeSeq!,
        });
        expect(later).toMatchObject({ resync: true, head: now, droppedThrough: now });
        expect(later.droppedThrough).toBeGreaterThan(began);
    });

    test('tells a share’s reader the same when its last page was just full', async () => {
        const project = await folder(rootId, rootEpoch);
        const shareId = await shareWithGuest(project);
        await folder(project.id, project.keyEpoch);
        await deleteAndForget();
        const read = async (cursor?: string) => {
            const page = await drive.listShareChanges({
                shareId,
                granteeUserId: guest.userId,
                cursor,
                limit: 2,
            });
            if (page.status !== 'ok') throw new Error(page.status);
            return page;
        };
        const all = await read();
        expect(all.changes.length).toBe(2);
        expect(all.hasMore).toBe(false);
        expect(await read(all.cursor)).toMatchObject({ changes: [], resync: false });
    });

    test.each(['workspace', 'share'] as const)(
        'a deletion dropped while a page of the %s feed is read still reaches the device',
        async (feed) => {
            const project = await folder(rootId, rootEpoch);
            const shareId = await shareWithGuest(project);
            const last = await folder(project.id, project.keyEpoch);
            const since = last.changeSeq!;
            const start = await cursorNow(shareId);
            await drive.trashNode({ workspaceId: workspaceId(), nodeId: last.id });
            await drive.purgeNode({ workspaceId: workspaceId(), nodeId: last.id });

            // The page is read up to the nodes, and waits there until the tombstone is gone.
            let page: Promise<{ changes: { kind: string }[]; resync: boolean }>;
            await db.transaction(async (tx) => {
                await tx.execute(sql`lock table drive_nodes in access exclusive mode`);
                page =
                    feed === 'workspace'
                        ? ownFeed({ workspaceId: workspaceId(), since })
                        : feedOf(shareId, start);
                await expect
                    .poll(
                        async () =>
                            (
                                await tx.execute<{ pid: number }>(sql`
                                    select pid from pg_locks
                                    where relation = 'drive_nodes'::regclass and not granted
                                        and database = (
                                            select oid from pg_database
                                            where datname = current_database()
                                        )
                                `)
                            ).rows.length,
                    )
                    .toBeGreaterThan(0);
                await tx.execute(sql`delete from drive_nodes where id = ${last.id}`);
                await tx.execute(sql`
                    update workspaces set tombstones_dropped_through = change_seq
                    where id = ${workspaceId()}
                `);
            });
            const { changes, resync } = await page!;
            expect(resync || changes.some((change) => change.kind === 'tombstone')).toBe(true);
        },
    );
});

/*
 * A batch of folders (POST /drive/folders, up to 64) used to take one change
 * number for all of them. The feed pages on that number and its cursor is the
 * last one served, so a page ending inside a batch had the next page skip the
 * rest of it, on every pull.
 */
describe('a batch of folders in the feed', () => {
    const BATCH = 64;

    /* `count` folders in one request: the first `chain` nested in order, the rest under `parentId`. */
    async function batch(
        parentId: string,
        parentKeyEpoch: number,
        count: number,
        chain = 0,
        who = owner,
    ) {
        const from = (await drive.allocateKeyEpochs(who.workspaceId, count))!.from;
        const specs = Array.from({ length: count }, (_, index) => ({
            id: randomUUID(),
            keyEpoch: from + index,
        }));
        const created = await signed.createFolders({
            workspaceId: who.workspaceId,
            userId: who.userId,
            folders: specs.map((spec, index) => {
                const nested = index > 0 && index < chain;
                return {
                    id: spec.id,
                    parentId: nested ? specs[index - 1]!.id : parentId,
                    envelopes: {
                        keyEpoch: spec.keyEpoch,
                        parentKeyEpoch: nested ? specs[index - 1]!.keyEpoch : parentKeyEpoch,
                        keyEnvelope: env(),
                        metadataEnvelope: meta(),
                    },
                };
            }),
        });
        if (created.status !== 'created') throw new Error(created.status);
        return created.nodes.map((node) => node.id);
    }
    async function head(who = owner) {
        return (await drive.getPersonalWorkspace(who.userId))!.changeSeq;
    }
    /* Pulls the workspace feed from `since` to its end as a device does; every node change, in order. */
    async function pull(since: number, limit: number) {
        const ids: string[] = [];
        let cursor = since;
        for (let pages = 0; ; pages++) {
            if (pages > 100) throw new Error('the feed never ended');
            const page = await ownFeed({
                workspaceId: owner.workspaceId,
                since: cursor,
                limit,
            });
            expect(page.changes.length).toBeLessThanOrEqual(limit);
            if (page.changes.length) expect(page.nextCursor).toBeGreaterThan(cursor);
            for (const change of page.changes) if (change.kind === 'node') ids.push(change.node.id);
            cursor = page.nextCursor;
            if (!page.hasMore) break;
            // A page that says there is more has something in it.
            expect(page.changes.length).toBe(limit);
        }
        return { ids, cursor };
    }
    async function seqsOf(ids: string[]) {
        return new Map(
            (
                await db
                    .select({ id: driveNodes.id, changeSeq: driveNodes.changeSeq })
                    .from(driveNodes)
                    .where(inArray(driveNodes.id, ids))
            ).map((row) => [row.id, row.changeSeq!]),
        );
    }
    function once(arrived: string[], expected: string[]) {
        const counts = new Map<string, number>();
        for (const id of arrived) counts.set(id, (counts.get(id) ?? 0) + 1);
        expect(expected.filter((id) => counts.get(id) !== 1)).toEqual([]);
    }

    test('a page boundary inside a batch loses none of it, in the workspace feed and a share’s', async () => {
        const project = await folder(rootId, rootEpoch);
        const shareId = await shareWithGuest(project);
        const start = await head();
        // Three folders, then the batch: a page of 7 ends four folders into it.
        for (let i = 0; i < 3; i++) await folder(rootId, rootEpoch);
        const before = await head();
        const ids = await batch(project.id, project.keyEpoch, BATCH, 4);
        const after = await folder(rootId, rootEpoch);

        const seqs = await db
            .select({ id: driveNodes.id, changeSeq: driveNodes.changeSeq })
            .from(driveNodes)
            .where(inArray(driveNodes.id, ids));
        const seqOf = new Map(seqs.map((row) => [row.id, row.changeSeq!]));
        // One number each, in the order sent: a chain's parents come first.
        expect(ids.map((id) => seqOf.get(id))).toEqual(ids.map((_, index) => before + 1 + index));
        expect(await head()).toBe(before + BATCH + 1);

        const pulled = await pull(start, 7);
        once(pulled.ids, [...ids, after.id]);
        expect(pulled.cursor).toBe(await head());

        // The share's feed, paged as small: every folder of the batch is inside the share.
        const shared: string[] = [];
        let cursor: string | undefined;
        for (let polls = 0; ; polls++) {
            if (polls > 100) throw new Error('the share feed never ended');
            const page = await drive.listShareChanges({
                shareId,
                granteeUserId: guest.userId,
                cursor,
                limit: 7,
            });
            if (page.status !== 'ok') throw new Error(page.status);
            for (const change of page.changes)
                if (change.kind === 'node') shared.push(change.node.id);
            cursor = page.cursor;
            if (!page.hasMore) break;
        }
        once(shared, ids);
    });

    test('a page wholly inside a batch moves the cursor on without skipping the rest', async () => {
        const start = await head();
        const ids = await batch(rootId, rootEpoch, BATCH);
        const first = await ownFeed({
            workspaceId: owner.workspaceId,
            since: start,
            limit: 10,
        });
        expect(first.changes.map((c) => (c.kind === 'node' ? c.node.id : c.kind))).toEqual(
            ids.slice(0, 10),
        );
        expect(first.hasMore).toBe(true);
        expect(first.nextCursor).toBe(start + 10);
        const rest = await pull(first.nextCursor, 10);
        expect(rest.ids).toEqual(ids.slice(10));
        expect(rest.cursor).toBe(start + BATCH);
    });

    test('a clash on the change number fails loudly; only a clash on the id is "already exists"', async () => {
        // The next number is taken already (a bug the index catches): the write must not pass
        // for an id that exists.
        const rootSeq = (await seqsOf([rootId])).get(rootId)!;
        const before = await head();
        await db
            .update(driveNodes)
            .set({ changeSeq: before + 1 })
            .where(eq(driveNodes.id, rootId));
        const clash = signed.createFolders({
            workspaceId: owner.workspaceId,
            userId: owner.userId,
            folders: [
                {
                    id: randomUUID(),
                    parentId: rootId,
                    envelopes: {
                        keyEpoch: await epoch(),
                        parentKeyEpoch: rootEpoch,
                        keyEnvelope: env(),
                        metadataEnvelope: meta(),
                    },
                },
            ],
        });
        await expect(clash).rejects.toMatchObject({
            cause: { code: '23505', constraint: 'drive_nodes_change_idx' },
        });
        expect(await head()).toBe(before);
        await db.update(driveNodes).set({ changeSeq: rootSeq }).where(eq(driveNodes.id, rootId));
        const existing = await folder(rootId, rootEpoch);
        const again = await signed.createFolders({
            workspaceId: owner.workspaceId,
            userId: owner.userId,
            folders: [
                {
                    id: existing.id,
                    parentId: rootId,
                    envelopes: {
                        keyEpoch: await epoch(),
                        parentKeyEpoch: rootEpoch,
                        keyEnvelope: env(),
                        metadataEnvelope: meta(),
                    },
                },
            ],
        });
        expect(again).toMatchObject({ status: 'conflict', id: existing.id });
    });
});
