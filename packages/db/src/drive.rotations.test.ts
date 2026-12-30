import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { madeWith, nothingMade } from '@hushos/crypto/made';
import { eq } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, test } from 'vitest';
import {
    behindRow,
    closeDatabase,
    createTestAccount,
    createTestIdentity,
    lockObserver,
    resetDatabase,
    signerFor,
} from '../test/helpers';
import * as signed from '../test/signed';
import { db } from './client';
import * as drive from './drive';
import * as rotations from './rotations';
import {
    driveLinks,
    driveNodes,
    driveRotations,
    driveShares,
    driveUploads,
    fileVersions,
    workspaceKeys,
} from './schema';
import { metadataStatement, versionStatement } from './signatures';

/*
 * Rotation on the server: one per workspace, work listed parents first and
 * only for what is still below the target, batches refused when stale or
 * out of order, previous envelopes kept until the finish clears them, shares
 * and links re-sealed or revoked, and moves out of the subtree refused while
 * it runs.
 */

const MiB = 1024n * 1024n;
const env = () => randomBytes(72);
const meta = () => randomBytes(100);
const hash = (value: string) => createHash('sha256').update(value).digest();

let owner: Awaited<ReturnType<typeof createTestAccount>>;
let guest: Awaited<ReturnType<typeof createTestAccount>>;
let rootId: string;
let rootEpoch: number;

async function epoch() {
    return (await drive.allocateKeyEpochs(owner.workspaceId, 1))!.from;
}
async function folder(parentId: string, parentKeyEpoch: number, keyEpoch?: number) {
    const created = await signed.createFolders({
        workspaceId: owner.workspaceId,
        userId: owner.userId,
        folders: [
            {
                id: randomUUID(),
                parentId,
                envelopes: {
                    keyEpoch: keyEpoch ?? (await epoch()),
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
/* A new file's upload, begun and left open: its file is nobody's to see until it finishes. */
async function beginFile(parentId: string, parentKeyEpoch: number) {
    const plaintext = 1n * MiB;
    const nodeId = randomUUID();
    const objectId = randomUUID();
    const begun = await signed.beginUpload({
        workspaceId: owner.workspaceId,
        userId: owner.userId,
        node: {
            existing: false,
            id: nodeId,
            parentId,
            envelopes: {
                keyEpoch: await epoch(),
                parentKeyEpoch,
                keyEnvelope: env(),
                metadataEnvelope: meta(),
            },
        },
        version: { id: randomUUID(), contentKeyEnvelope: env() },
        object: {
            id: objectId,
            objectKey: `ws/${owner.workspaceId}/${objectId}`,
            contentSuite: 2,
            chunkSize: Number(8n * MiB),
            chunkCount: 1,
            contentNonce: randomBytes(16),
            ciphertextSize: plaintext + 16n,
        },
        multipartId: `mp-${objectId}`,
        expiresAt: new Date(Date.now() + 3600_000),
    });
    if (begun.status !== 'ok') throw new Error(begun.status);
    return { nodeId, uploadId: begun.uploadId, size: plaintext + 16n };
}
async function complete(upload: { uploadId: string; size: bigint }) {
    await drive.startCompleting(owner.workspaceId, upload.uploadId);
    return drive.finishCompleting(owner.workspaceId, upload.uploadId, upload.size);
}
/* A conflicted upload attached as a new file in `parentId`, its envelope under `parentKeyEpoch`. */
async function besideUnder(uploadId: string, parentId: string, parentKeyEpoch: number) {
    return signed.attachUpload(owner.workspaceId, uploadId, {
        mode: 'sibling',
        userId: owner.userId,
        node: {
            id: randomUUID(),
            parentId,
            keyEpoch: await epoch(),
            parentKeyEpoch,
            keyEnvelope: env(),
            metadataEnvelope: meta(),
        },
        contentKeyEnvelope: env(),
    });
}
async function file(parentId: string, parentKeyEpoch: number) {
    const done = await complete(await beginFile(parentId, parentKeyEpoch));
    if (done.status !== 'published') throw new Error(done.status);
    return done.node;
}
/* An upload of a new version of an existing file, left open: its version is pending. */
async function beginVersion(node: {
    id: string;
    keyEpoch: number;
    currentVersionId: string | null;
}) {
    const plaintext = 1n * MiB;
    const objectId = randomUUID();
    const begun = await signed.beginUpload({
        workspaceId: owner.workspaceId,
        userId: owner.userId,
        node: {
            existing: true,
            id: node.id,
            keyEpoch: node.keyEpoch,
            expectedVersionId: node.currentVersionId,
        },
        version: { id: randomUUID(), contentKeyEnvelope: randomBytes(84) },
        object: {
            id: objectId,
            objectKey: `ws/${owner.workspaceId}/${objectId}`,
            contentSuite: 2,
            chunkSize: Number(8n * MiB),
            chunkCount: 1,
            contentNonce: randomBytes(16),
            ciphertextSize: plaintext + 16n,
        },
        multipartId: `mp-${objectId}`,
        expiresAt: new Date(Date.now() + 3600_000),
    });
    if (begun.status !== 'ok') throw new Error(begun.status);
    return { uploadId: begun.uploadId, size: plaintext + 16n };
}
/* A new version of an existing file: the one it displaces stays, ready and superseded. */
async function nextVersion(node: {
    id: string;
    keyEpoch: number;
    currentVersionId: string | null;
}) {
    const { uploadId, size } = await beginVersion(node);
    await drive.startCompleting(owner.workspaceId, uploadId);
    const done = await drive.finishCompleting(owner.workspaceId, uploadId, size);
    if (done.status !== 'published') throw new Error(done.status);
    return done.node;
}
async function version(id: string) {
    const [row] = await db.select().from(fileVersions).where(eq(fileVersions.id, id));
    return row!;
}
async function current(id: string) {
    const [row] = await db.select().from(driveNodes).where(eq(driveNodes.id, id));
    return row!;
}
function rotated(
    node: { id: string; changeSeq: number | null },
    parentKeyEpoch: number,
    extra: Partial<
        Omit<NonNullable<rotations.RotatedNodeInput['rotated']>, 'versions' | 'metadataSignature'>
    > & { versions?: { id: string; contentKeyEnvelope: Buffer }[] } = {},
) {
    return {
        id: node.id,
        changeSeq: node.changeSeq!,
        parentKeyEpoch,
        keyEnvelope: env(),
        rotated: {
            metadataEnvelope: meta(),
            versions: [],
            shares: [],
            links: [],
            unsealableLinks: [],
            ...extra,
        },
    };
}

/* Nobody has asked for its work or sent a batch for longer than a walk takes. */
const stalled = () =>
    db
        .update(driveRotations)
        .set({ walkedAt: new Date(Date.now() - drive.ROTATION_WALKED_MS - 1_000) })
        .where(eq(driveRotations.workspaceId, owner.workspaceId));

beforeEach(async () => {
    await resetDatabase();
    owner = await createTestAccount();
    guest = await createTestAccount();
    await db.insert(workspaceKeys).values({
        workspaceId: owner.workspaceId,
        userId: owner.userId,
        keyVersion: 1,
        wrappingSalt: randomBytes(32),
        wrappingNonce: randomBytes(24),
        encryptedKey: randomBytes(48),
    });
    for (const userId of [owner.userId, guest.userId]) await createTestIdentity(userId);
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
afterAll(closeDatabase);

describe('rotation', () => {
    test('runs one at a time, lists work parents first, applies in order, and finishes clean', async () => {
        const project = await folder(rootId, rootEpoch);
        const inner = await folder(project.id, project.keyEpoch);
        const doc = await file(inner.id, inner.keyEpoch);
        const outside = await folder(rootId, rootEpoch);
        const shared = await drive.createShare({
            workspaceId: owner.workspaceId,
            nodeId: project.id,
            granterUserId: owner.userId,
            granteeUserId: guest.userId,
            role: 'viewer',
            keyEpoch: project.keyEpoch,
            shareEnvelope: randomBytes(4565),
        });
        if (shared.status !== 'ok') throw new Error(shared.status);
        const linked = await drive.createLink({
            id: randomUUID(),
            workspaceId: owner.workspaceId,
            nodeId: inner.id,
            granterUserId: owner.userId,
            tokenHash: hash('t1'),
            keyEpoch: inner.keyEpoch,
            linkEnvelope: env(),
            linkSalt: randomBytes(16),
            secretEnvelope: randomBytes(136),
            hasPassword: true,
            expiresAt: null,
        });
        if (linked.status !== 'ok') throw new Error(linked.status);
        const legacy = await drive.createLink({
            id: randomUUID(),
            workspaceId: owner.workspaceId,
            nodeId: inner.id,
            granterUserId: owner.userId,
            tokenHash: hash('t2'),
            keyEpoch: inner.keyEpoch,
            linkEnvelope: env(),
            linkSalt: randomBytes(16),
            secretEnvelope: randomBytes(104),
            hasPassword: true,
            expiresAt: null,
        });
        if (legacy.status !== 'ok') throw new Error(legacy.status);

        const started = await rotations.startRotation({
            workspaceId: owner.workspaceId,
            nodeId: project.id,
            startedBy: owner.userId,
        });
        if (started.status !== 'ok') throw new Error(started.status);
        const { targetEpoch } = started.rotation;
        expect(targetEpoch).toBeGreaterThan(doc.keyEpoch);
        expect(
            (
                await rotations.startRotation({
                    workspaceId: owner.workspaceId,
                    nodeId: outside.id,
                    startedBy: null,
                })
            ).status,
        ).toBe('active');
        expect((await drive.getPersonalWorkspace(owner.userId))?.rotation?.nodeId).toBe(project.id);

        const ws = {
            workspaceId: owner.workspaceId,
            rootId: project.id,
            targetEpoch,
            userId: owner.userId,
        };
        const work = await rotations.listRotationWork(ws);
        expect(work.nodes.map((n) => n.id)).toEqual([project.id, inner.id, doc.id]);
        expect(work.nodes[0]!.shares.map((s) => s.granteeUserId)).toEqual([guest.userId]);
        expect(work.nodes[0]!.shares[0]!.granteePublicKey).toHaveLength(32);
        expect(work.nodes[1]!.links.map((l) => l.id).sort()).toEqual(
            [linked.link.id, legacy.link.id].sort(),
        );
        expect(work.nodes[2]!.versions.map((v) => v.id)).toEqual([doc.currentVersionId]);
        expect(work.nextCursor).toBeNull();
        // The sibling outside the subtree is not work.
        expect(work.nodes.some((n) => n.id === outside.id)).toBe(false);

        // The nodes as the work lists them: a share or link sealed on one moved its change sequence.
        const [projectWork, innerWork] = work.nodes;
        // A child before its parent is refused; a stale change sequence is refused.
        expect(
            await signed.rotateNodes({ ...ws, nodes: [rotated(innerWork!, targetEpoch)] }),
        ).toEqual([{ id: inner.id, status: 'parent-not-ready' }]);
        expect(
            await signed.rotateNodes({
                ...ws,
                nodes: [rotated({ id: project.id, changeSeq: project.changeSeq! - 1 }, rootEpoch)],
            }),
        ).toEqual([{ id: project.id, status: 'stale' }]);

        // The root, with its share re-sealed; the previous envelope and grant stay.
        const before = await current(project.id);
        const first = await signed.rotateNodes({
            ...ws,
            nodes: [
                rotated(projectWork!, rootEpoch, {
                    shares: [{ id: shared.share.id, shareEnvelope: randomBytes(4565) }],
                }),
            ],
        });
        expect(first).toEqual([{ id: project.id, status: 'ok' }]);
        const afterRoot = await current(project.id);
        expect(afterRoot.keyEpoch).toBe(targetEpoch);
        // Devices see the change, but nobody changed the folder: its updated time stands.
        expect(afterRoot.changeSeq!).toBeGreaterThan(project.changeSeq!);
        expect(afterRoot.updatedAt.getTime()).toBe(before.updatedAt.getTime());
        expect(afterRoot.prevKeyEnvelope?.equals(project.keyEnvelope!)).toBe(true);
        expect(afterRoot.prevKeyEpoch).toBe(project.keyEpoch);
        expect(afterRoot.prevParentKeyEpoch).toBe(rootEpoch);
        const [share] = await db
            .select()
            .from(driveShares)
            .where(eq(driveShares.id, shared.share.id));
        expect(share?.keyEpoch).toBe(targetEpoch);
        expect(share?.prevKeyEpoch).toBe(project.keyEpoch);
        expect(share?.prevShareEnvelope).toHaveLength(4565);
        expect(share?.revokedAt).toBeNull();
        // The grantee's view carries both envelopes mid-rotation.
        const mine = await drive.listSharesForGrantee(guest.userId);
        expect(mine[0]?.prevKeyEpoch).toBe(project.keyEpoch);

        // Work now excludes the root; the same batch again is stale (the row moved on).
        expect((await rotations.listRotationWork(ws)).nodes.map((n) => n.id)).toEqual([
            inner.id,
            doc.id,
        ]);
        expect(await signed.rotateNodes({ ...ws, nodes: [rotated(project, rootEpoch)] })).toEqual([
            { id: project.id, status: 'stale' },
        ]);

        // While it runs: nothing leaves the subtree, and a reached node cannot move.
        expect(
            (
                await drive.moveNode({
                    workspaceId: owner.workspaceId,
                    nodeId: inner.id,
                    parentId: outside.id,
                    parentKeyEpoch: outside.keyEpoch,
                    keyEnvelope: env(),
                })
            ).status,
        ).toBe('rotating');
        expect(
            (
                await drive.moveNode({
                    workspaceId: owner.workspaceId,
                    nodeId: project.id,
                    parentId: outside.id,
                    parentKeyEpoch: outside.keyEpoch,
                    keyEnvelope: env(),
                })
            ).status,
        ).toBe('rotating');
        // Moving in stays allowed while nobody walks it.
        await stalled();
        expect(
            (
                await drive.moveNode({
                    workspaceId: owner.workspaceId,
                    nodeId: outside.id,
                    parentId: project.id,
                    parentKeyEpoch: targetEpoch,
                    keyEnvelope: env(),
                })
            ).status,
        ).toBe('ok');
        // ...and it becomes work: its own epoch is below the target.
        expect((await rotations.listRotationWork(ws)).nodes.map((n) => n.id).sort()).toEqual(
            [inner.id, doc.id, outside.id].sort(),
        );

        // inner: one link re-sealed, the legacy password link cannot be and is revoked.
        const innerNow = await current(inner.id);
        const second = await signed.rotateNodes({
            ...ws,
            nodes: [
                rotated(innerNow, targetEpoch, {
                    links: [
                        {
                            id: linked.link.id,
                            linkEnvelope: env(),
                            secretEnvelope: randomBytes(136),
                        },
                    ],
                    unsealableLinks: [legacy.link.id],
                }),
            ],
        });
        expect(second).toEqual([{ id: inner.id, status: 'ok' }]);
        expect(await drive.resolveLink(hash('t1'))).not.toBeNull();
        expect((await drive.resolveLink(hash('t1')))?.link.keyEpoch).toBe(targetEpoch);
        expect(await drive.resolveLink(hash('t2'))).toBeNull();

        // The file's version envelope is replaced.
        const docNow = await current(doc.id);
        const newContent = randomBytes(84);
        expect(
            await signed.rotateNodes({
                ...ws,
                nodes: [
                    rotated(docNow, targetEpoch, {
                        versions: [{ id: doc.currentVersionId!, contentKeyEnvelope: newContent }],
                    }),
                ],
            }),
        ).toEqual([{ id: doc.id, status: 'ok' }]);
        const listed = await drive.listVersions(owner.workspaceId, doc.id);
        expect(listed?.versions[0]?.contentKeyEnvelope?.equals(newContent)).toBe(true);
        expect((await current(doc.id)).prevKeyEnvelope).toHaveLength(72);

        // Not finished while work remains; the moved-in folder is rotated last.
        expect(await rotations.finishRotation(ws)).toBe(false);
        const outsideNow = await current(outside.id);
        await signed.rotateNodes({ ...ws, nodes: [rotated(outsideNow, targetEpoch)] });
        expect((await rotations.listRotationWork(ws)).nodes).toEqual([]);
        expect(await rotations.finishRotation(ws)).toBe(true);
        for (const id of [project.id, inner.id, doc.id, outside.id]) {
            const row = await current(id);
            expect(row.prevKeyEnvelope).toBeNull();
            expect(row.prevKeyEpoch).toBeNull();
            expect(row.keyEpoch).toBe(targetEpoch);
        }
        const [cleared] = await db
            .select()
            .from(driveShares)
            .where(eq(driveShares.id, shared.share.id));
        expect(cleared?.prevShareEnvelope).toBeNull();
        expect(await rotations.getRotation(owner.workspaceId, project.id)).toBeNull();
        expect((await drive.getPersonalWorkspace(owner.userId))?.rotation).toBeNull();
        // A second rotation may start now, and moves out are allowed again.
        expect(
            (
                await rotations.startRotation({
                    workspaceId: owner.workspaceId,
                    nodeId: inner.id,
                    startedBy: null,
                })
            ).status,
        ).toBe('ok');
    });

    /*
     * F holds P, P holds N, N holds C; N then P go to the Trash, and F's keys change. A restore of N
     * to the top folder takes it out of the subtree, so C would never be listed as work, and the
     * finish would clear the previous envelopes C opens through: C, and all below it, shut for good.
     */
    const nested = async () => {
        const f = await folder(rootId, rootEpoch);
        const p = await folder(f.id, f.keyEpoch);
        const n = await folder(p.id, p.keyEpoch);
        const c = await folder(n.id, n.keyEpoch);
        for (const { id } of [n, p])
            expect(
                (await drive.trashNode({ workspaceId: owner.workspaceId, nodeId: id })).status,
            ).toBe('ok');
        return { f, p, n, c };
    };
    const running = async (nodeId: string) => {
        const started = await rotations.startRotation({
            workspaceId: owner.workspaceId,
            nodeId,
            startedBy: owner.userId,
        });
        if (started.status !== 'ok') throw new Error(started.status);
        return {
            workspaceId: owner.workspaceId,
            rootId: nodeId,
            targetEpoch: started.rotation.targetEpoch,
            userId: owner.userId,
        };
    };
    const toTop = async (nodeId: string) =>
        drive.restoreNode({
            workspaceId: owner.workspaceId,
            nodeId,
            toRoot: { parentKeyEpoch: (await current(rootId)).keyEpoch, keyEnvelope: env() },
        });
    /* Whether a node is wrapped under the key its parent has now, all the way up: it opens. */
    const opens = async (id: string): Promise<boolean> => {
        const node = await current(id);
        if (!node.parentId) return true;
        const parent = await current(node.parentId);
        return node.parentKeyEpoch === parent.keyEpoch && opens(parent.id);
    };

    test('a node it re-keyed is not restored to the top folder until what is inside is too', async () => {
        const { f, p, n, c } = await nested();
        const ws = await running(f.id);
        const rekey = async (id: string, parentKeyEpoch: number) =>
            expect(
                await signed.rotateNodes({
                    ...ws,
                    nodes: [rotated(await current(id), parentKeyEpoch)],
                }),
            ).toEqual([{ id, status: 'ok' }]);
        const work = async () =>
            (await rotations.listRotationWork(ws)).nodes.map((node) => node.id);
        await rekey(f.id, rootEpoch);
        // Not reached yet, N would still leave the subtree under a key being replaced.
        expect((await toTop(n.id)).status).toBe('rotating');
        await rekey(p.id, ws.targetEpoch);
        await rekey(n.id, ws.targetEpoch);
        expect((await toTop(n.id)).status).toBe('rotating');
        expect((await current(n.id)).parentId).toBe(p.id);
        expect(await work()).toEqual([c.id]);
        expect(await rotations.finishRotation(ws)).toBe(false);

        await rekey(c.id, ws.targetEpoch);
        expect(await rotations.finishRotation(ws)).toBe(true);
        expect((await toTop(n.id)).status).toBe('ok');
        expect((await current(n.id)).parentId).toBe(rootId);
        expect(await opens(c.id)).toBe(true);
    });

    /* Of the top folder itself, N stays in the subtree, but C still opens only through the envelope bound to P. */
    test('nor is one when the whole drive is being re-keyed', async () => {
        const { f, p, n, c } = await nested();
        const ws = await running(rootId);
        await signed.rotateNodes({ ...ws, nodes: [rotated(await current(rootId), 1)] });
        for (const { id } of [f, p, n])
            await signed.rotateNodes({
                ...ws,
                nodes: [rotated(await current(id), ws.targetEpoch)],
            });
        expect((await toTop(n.id)).status).toBe('rotating');
        await signed.rotateNodes({ ...ws, nodes: [rotated(await current(c.id), ws.targetEpoch)] });
        expect(await rotations.finishRotation(ws)).toBe(true);
        expect((await toTop(n.id)).status).toBe('ok');
        expect(await opens(c.id)).toBe(true);
    });

    test('its own folder is not restored to the top folder while it runs', async () => {
        const { n, c } = await nested();
        const ws = await running(n.id);
        expect((await toTop(n.id)).status).toBe('rotating');
        const before = await current(n.id);
        await signed.rotateNodes({ ...ws, nodes: [rotated(before, before.parentKeyEpoch)] });
        expect((await toTop(n.id)).status).toBe('rotating');
        await signed.rotateNodes({ ...ws, nodes: [rotated(await current(c.id), ws.targetEpoch)] });
        expect(await rotations.finishRotation(ws)).toBe(true);
        expect((await toTop(n.id)).status).toBe('ok');
        expect(await opens(c.id)).toBe(true);
    });

    /* In place, nothing is wrapped or leaves the subtree: what is inside stays work, and is re-keyed. */
    test('what it re-keyed is restored in place while it runs, and what is inside stays work', async () => {
        const { f, p, n, c } = await nested();
        const ws = await running(f.id);
        await signed.rotateNodes({ ...ws, nodes: [rotated(await current(f.id), rootEpoch)] });
        for (const { id } of [p, n])
            await signed.rotateNodes({
                ...ws,
                nodes: [rotated(await current(id), ws.targetEpoch)],
            });
        const back = await drive.restoreNodes({
            workspaceId: owner.workspaceId,
            nodeIds: [n.id, p.id],
            writer: owner.userId,
        });
        expect(back.map((item) => item.status)).toEqual(['restored', 'restored']);
        expect((await rotations.listRotationWork(ws)).nodes.map((node) => node.id)).toEqual([c.id]);
        await signed.rotateNodes({ ...ws, nodes: [rotated(await current(c.id), ws.targetEpoch)] });
        expect(await rotations.finishRotation(ws)).toBe(true);
        expect(await opens(c.id)).toBe(true);
    });

    /*
     * A move, and a restore to the top folder, write an envelope of the node's key made from a row
     * read before. Another device's key change that lands after that read, even while the write
     * waits for the workspace's lock, wins: the write is refused, naming the node as it is. Written
     * over the new envelope, the old key's would leave the node, and all below it, shut for good.
     */
    test.each(['move', 'restore'] as const)(
        'a %s waiting behind a key change of its item is refused, and the item keeps its new key',
        async (write) => {
            const outer = await folder(rootId, rootEpoch);
            const inner = await folder(outer.id, outer.keyEpoch);
            const aside = await folder(rootId, rootEpoch);
            const at = { workspaceId: owner.workspaceId, writer: owner.userId, nodeId: inner.id };
            if (write === 'restore')
                for (const nodeId of [inner.id, outer.id])
                    expect((await drive.trashNode({ ...at, nodeId })).status).toBe('ok');
            const send = (keyEpoch: number): Promise<{ status: string }> =>
                write === 'move'
                    ? drive.moveNode({
                          ...at,
                          parentId: aside.id,
                          parentKeyEpoch: aside.keyEpoch,
                          keyEnvelope: env(),
                          keyEpoch,
                      })
                    : drive.restoreNode({
                          ...at,
                          toRoot: { parentKeyEpoch: rootEpoch, keyEnvelope: env(), keyEpoch },
                      });
            const next = inner.keyEpoch + 1;
            const fresh = env();
            const refused = await behindRow(
                {
                    text: 'select 1 from workspaces where id = $1 for update',
                    values: [owner.workspaceId],
                },
                () => send(inner.keyEpoch),
                (held) =>
                    held.query(
                        'update drive_nodes set key_epoch = $2, key_envelope = $3 where id = $1',
                        [inner.id, next, fresh],
                    ),
            );
            expect(refused).toMatchObject({
                status: 'stale',
                node: { id: inner.id, keyEpoch: next },
            });
            const kept = await current(inner.id);
            expect(kept.keyEnvelope!.equals(fresh)).toBe(true);
            expect(kept.parentId).toBe(outer.id);
            expect(kept.trashedAt !== null).toBe(write === 'restore');
            // Read again, it goes.
            expect((await send(next)).status).toBe('ok');
        },
    );

    test.each(['a copy that wasn’t shared', 'a folder a save run made'])(
        'a key change isn’t someone’s change: %s still goes after it',
        async (what) => {
            const project = await folder(rootId, rootEpoch);
            const copy = await file(project.id, project.keyEpoch);
            const started = await rotations.startRotation({
                workspaceId: owner.workspaceId,
                nodeId: project.id,
                startedBy: owner.userId,
            });
            if (started.status !== 'ok') throw new Error(started.status);
            const { targetEpoch } = started.rotation;
            const ws = {
                workspaceId: owner.workspaceId,
                rootId: project.id,
                targetEpoch,
                userId: owner.userId,
            };
            await signed.rotateNodes({
                ...ws,
                nodes: [rotated(await current(project.id), rootEpoch)],
            });
            const resealed = await signed.rotateNodes({
                ...ws,
                nodes: [
                    rotated(await current(copy.id), targetEpoch, {
                        versions: [
                            { id: copy.currentVersionId!, contentKeyEnvelope: randomBytes(84) },
                        ],
                    }),
                ],
            });
            expect(resealed).toEqual([{ id: copy.id, status: 'ok' }]);
            expect(await rotations.finishRotation(ws)).toBe(true);
            if (what === 'a folder a save run made') {
                const at = { workspaceId: owner.workspaceId, writer: owner.userId };
                const trashed = await drive.trashNode({ ...at, nodeId: project.id });
                if (trashed.status !== 'ok') throw new Error(trashed.status);
                const trashedAt = trashed.node.trashedAt!;
                const made = madeWith(
                    madeWith(nothingMade(), {
                        id: project.id,
                        parentId: rootId,
                        metadataVersion: 1,
                        versionId: null,
                    }),
                    {
                        id: copy.id,
                        parentId: project.id,
                        metadataVersion: 1,
                        versionId: copy.currentVersionId,
                    },
                );
                expect(
                    await drive.purgeNodes({
                        ...at,
                        nodeIds: [project.id],
                        made: new Map([[project.id, { ...made, trashedAt }]]),
                    }),
                ).toMatchObject([{ status: 'purged' }]);
                return;
            }
            expect(
                await drive.removeUnsharedCopy({
                    workspaceId: owner.workspaceId,
                    nodeId: copy.id,
                    versionId: copy.currentVersionId!,
                    parentId: project.id,
                    metadataVersion: 1,
                    writer: owner.userId,
                }),
            ).toEqual({ status: 'deleted' });
        },
    );

    /*
     * A rotation finishes once its work is empty, so a writer who kept adding nodes in the subtree
     * could keep it open for good. A node made after it began, under a folder already at the
     * target, has a fresh key only ever wrapped under the new one: no one the rotation shut out
     * holds it, so it is not work. An older node wrapped there without a key of its own, as a move
     * leaves it, still is.
     */
    test('a node made during the rotation under a re-keyed folder is not work; an older one there is', async () => {
        const project = await folder(rootId, rootEpoch);
        const inner = await folder(project.id, project.keyEpoch);
        const started = await rotations.startRotation({
            workspaceId: owner.workspaceId,
            nodeId: project.id,
            startedBy: owner.userId,
        });
        if (started.status !== 'ok') throw new Error(started.status);
        const ws = {
            workspaceId: owner.workspaceId,
            rootId: project.id,
            targetEpoch: started.rotation.targetEpoch,
            userId: owner.userId,
        };
        await signed.rotateNodes({ ...ws, nodes: [rotated(await current(project.id), rootEpoch)] });

        // At a low epoch, as an editor's (or now anyone's) in a personal drive: below the target.
        const fresh = await folder(project.id, ws.targetEpoch, 1);
        expect(fresh.keyEpoch).toBeLessThan(ws.targetEpoch);
        await db
            .update(driveNodes)
            .set({ parentKeyEpoch: ws.targetEpoch })
            .where(eq(driveNodes.id, inner.id));
        const ids = (await rotations.listRotationWork(ws)).nodes.map((node) => node.id);
        expect(ids).toEqual([inner.id]);

        await signed.rotateNodes({
            ...ws,
            nodes: [rotated(await current(inner.id), ws.targetEpoch)],
        });
        expect((await rotations.listRotationWork(ws)).nodes).toEqual([]);
        expect(await rotations.finishRotation(ws)).toBe(true);
        // Finished, the rule is gone with the run: the next rotation re-keys the fresh node too.
        const next = await rotations.startRotation({
            workspaceId: owner.workspaceId,
            nodeId: project.id,
            startedBy: owner.userId,
        });
        if (next.status !== 'ok') throw new Error(next.status);
        const nextWork = await rotations.listRotationWork({
            ...ws,
            targetEpoch: next.rotation.targetEpoch,
        });
        expect(nextWork.nodes.map((node) => node.id)).toContain(fresh.id);
    });

    /*
     * A fresh folder and what is made inside it are one fresh subtree: all of it is left out, or
     * the child (wrapped under the folder's fresh key, below the target) would be work whose parent
     * is never re-keyed, and the rotation could never finish.
     */
    test('a fresh folder and what is made inside it are left out together, and the rotation finishes', async () => {
        const project = await folder(rootId, rootEpoch);
        const started = await rotations.startRotation({
            workspaceId: owner.workspaceId,
            nodeId: project.id,
            startedBy: owner.userId,
        });
        if (started.status !== 'ok') throw new Error(started.status);
        const ws = {
            workspaceId: owner.workspaceId,
            rootId: project.id,
            targetEpoch: started.rotation.targetEpoch,
            userId: owner.userId,
        };
        await signed.rotateNodes({ ...ws, nodes: [rotated(await current(project.id), rootEpoch)] });
        const fresh = await folder(project.id, ws.targetEpoch, 1);
        // Below the target, as a personal drive's client may draw one: made while nobody walks it.
        await stalled();
        const child = await folder(fresh.id, fresh.keyEpoch, 1);
        await folder(child.id, child.keyEpoch, 1);
        expect((await rotations.listRotationWork(ws)).nodes).toEqual([]);
        expect(await rotations.finishRotation(ws)).toBe(true);
    });

    /*
     * A new file whose upload hasn't finished has no change number, so a batch can't name the one
     * it read and nothing re-keys it. Listed as work, it held the rotation open until the upload
     * ended, up to a day. It needs no turn: finishing after its folder's re-key is conflicted, and
     * the upload lands only attached under the folder's new key.
     */
    test('a new file still uploading isn’t work, and lands only under the new key', async () => {
        const project = await folder(rootId, rootEpoch);
        const waiting = await beginFile(project.id, project.keyEpoch);
        const late = await beginFile(project.id, project.keyEpoch);
        const started = await rotations.startRotation({
            workspaceId: owner.workspaceId,
            nodeId: project.id,
            startedBy: owner.userId,
        });
        if (started.status !== 'ok') throw new Error(started.status);
        const ws = {
            workspaceId: owner.workspaceId,
            rootId: project.id,
            targetEpoch: started.rotation.targetEpoch,
            userId: owner.userId,
        };
        // One that finishes before its folder's turn is published under the old key: work.
        const published = await complete(late);
        if (published.status !== 'published') throw new Error(published.status);
        const work = async () => (await rotations.listRotationWork(ws)).nodes.map((n) => n.id);
        expect(await work()).toEqual([project.id, late.nodeId]);

        await signed.rotateNodes({ ...ws, nodes: [rotated(await current(project.id), rootEpoch)] });
        const lateNode = await current(late.nodeId);
        expect(
            await signed.rotateNodes({
                ...ws,
                nodes: [
                    rotated(lateNode, ws.targetEpoch, {
                        versions: [
                            { id: lateNode.currentVersionId!, contentKeyEnvelope: randomBytes(84) },
                        ],
                    }),
                ],
            }),
        ).toEqual([{ id: late.nodeId, status: 'ok' }]);
        expect(await work()).toEqual([]);
        expect(await rotations.finishRotation(ws)).toBe(true);

        // Under the folder's old key, it never lands where it was begun.
        expect(await complete(waiting)).toMatchObject({ status: 'conflicted' });
        expect(await besideUnder(waiting.uploadId, project.id, project.keyEpoch)).toMatchObject({
            status: 'stale',
        });
        expect(
            await besideUnder(waiting.uploadId, project.id, (await current(project.id)).keyEpoch),
        ).toMatchObject({
            status: 'published',
            node: { parentId: project.id, parentKeyEpoch: ws.targetEpoch },
        });
        expect(await db.$count(driveNodes, eq(driveNodes.id, waiting.nodeId))).toBe(0);
    });

    /*
     * A server from before begin refused it took a second upload onto a file whose first one
     * hadn't finished (newNode false, no version expected). Left out of the walk all the same, so
     * it too must not publish the file under its folder's old key, nor attach as it.
     */
    test('a second upload an older server took onto an unfinished file lands only under the new key', async () => {
        const project = await folder(rootId, rootEpoch);
        const first = await beginFile(project.id, project.keyEpoch);
        const other = await beginFile(project.id, project.keyEpoch);
        const [moved] = await db
            .update(driveUploads)
            .set({ nodeId: first.nodeId, newNode: false })
            .where(eq(driveUploads.id, other.uploadId))
            .returning({ versionId: driveUploads.versionId, keyEpoch: driveUploads.keyEpoch });
        await db
            .update(fileVersions)
            .set({ nodeId: first.nodeId })
            .where(eq(fileVersions.id, moved!.versionId));
        await db.delete(driveNodes).where(eq(driveNodes.id, other.nodeId));
        await db
            .update(driveUploads)
            .set({ keyEpoch: (await current(first.nodeId)).keyEpoch })
            .where(eq(driveUploads.id, other.uploadId));
        await drive.abortUpload(owner.workspaceId, first.uploadId);

        const started = await rotations.startRotation({
            workspaceId: owner.workspaceId,
            nodeId: project.id,
            startedBy: owner.userId,
        });
        if (started.status !== 'ok') throw new Error(started.status);
        const ws = {
            workspaceId: owner.workspaceId,
            rootId: project.id,
            targetEpoch: started.rotation.targetEpoch,
            userId: owner.userId,
        };
        expect((await rotations.listRotationWork(ws)).nodes.map((n) => n.id)).toEqual([project.id]);
        await signed.rotateNodes({ ...ws, nodes: [rotated(await current(project.id), rootEpoch)] });
        expect(await rotations.finishRotation(ws)).toBe(true);

        expect(await complete(other)).toMatchObject({ status: 'conflicted' });
        expect(
            await signed.attachUpload(owner.workspaceId, other.uploadId, {
                mode: 'same-node',
                userId: owner.userId,
                keyEpoch: (await current(first.nodeId)).keyEpoch,
                contentKeyEnvelope: env(),
            }),
        ).toMatchObject({ status: 'conflicted' });
        expect(await current(first.nodeId)).toMatchObject({ currentVersionId: null });
        expect(
            await besideUnder(other.uploadId, project.id, (await current(project.id)).keyEpoch),
        ).toMatchObject({ status: 'published', node: { parentKeyEpoch: ws.targetEpoch } });
    });

    /*
     * An older node moved into a fresh folder keeps its old key and is work, re-keyed under the
     * folder's new key. So the fresh subtree above it is work too, parents first, and what else
     * hangs under it is re-wrapped: left out, it would stay under a key the finish forgets.
     */
    test('an older node in a fresh subtree brings the subtree back as work, and it all finishes', async () => {
        const project = await folder(rootId, rootEpoch);
        const older = await folder(project.id, project.keyEpoch);
        const started = await rotations.startRotation({
            workspaceId: owner.workspaceId,
            nodeId: project.id,
            startedBy: owner.userId,
        });
        if (started.status !== 'ok') throw new Error(started.status);
        const ws = {
            workspaceId: owner.workspaceId,
            rootId: project.id,
            targetEpoch: started.rotation.targetEpoch,
            userId: owner.userId,
        };
        await signed.rotateNodes({ ...ws, nodes: [rotated(await current(project.id), rootEpoch)] });
        const fresh = await folder(project.id, ws.targetEpoch, 1);
        // Below the target, as a personal drive's client may draw one: made while nobody walks it.
        await stalled();
        const child = await folder(fresh.id, fresh.keyEpoch, 1);
        // As a move into the fresh folder leaves it: wrapped under its key, its own key kept.
        await db
            .update(driveNodes)
            .set({ parentId: fresh.id, parentKeyEpoch: fresh.keyEpoch })
            .where(eq(driveNodes.id, older.id));
        const work = (await rotations.listRotationWork(ws)).nodes.map((node) => node.id);
        expect(work[0]).toBe(fresh.id);
        expect(work.slice(1).sort()).toEqual([older.id, child.id].sort());

        await signed.rotateNodes({
            ...ws,
            nodes: [rotated(await current(fresh.id), ws.targetEpoch)],
        });
        await signed.rotateNodes({
            ...ws,
            nodes: [
                rotated(await current(child.id), ws.targetEpoch),
                rotated(await current(older.id), ws.targetEpoch),
            ],
        });
        expect((await rotations.listRotationWork(ws)).nodes).toEqual([]);
        expect(await rotations.finishRotation(ws)).toBe(true);
    });

    /*
     * A fresh node's parent re-keyed since it was made (its subtree was work for a while) is no
     * longer fresh: wrapped under a key the finish will forget, it is work until re-wrapped,
     * even once whatever made the subtree work has gone.
     */
    test('a fresh child whose folder was re-keyed under it stays work, and nothing is lost', async () => {
        const project = await folder(rootId, rootEpoch);
        const older = await folder(project.id, project.keyEpoch);
        const started = await rotations.startRotation({
            workspaceId: owner.workspaceId,
            nodeId: project.id,
            startedBy: owner.userId,
        });
        if (started.status !== 'ok') throw new Error(started.status);
        const ws = {
            workspaceId: owner.workspaceId,
            rootId: project.id,
            targetEpoch: started.rotation.targetEpoch,
            userId: owner.userId,
        };
        await signed.rotateNodes({ ...ws, nodes: [rotated(await current(project.id), rootEpoch)] });
        await signed.rotateNodes({
            ...ws,
            nodes: [rotated(await current(older.id), ws.targetEpoch)],
        });
        const fresh = await folder(project.id, ws.targetEpoch, 1);
        // Below the target, as a personal drive's client may draw one: made while nobody walks it.
        await stalled();
        const child = await folder(fresh.id, fresh.keyEpoch, 1);
        // The older node moved in, making the fresh folder work; it is re-keyed; the older
        // node is moved out again before the child's turn.
        await db
            .update(driveNodes)
            .set({ parentId: fresh.id, parentKeyEpoch: fresh.keyEpoch })
            .where(eq(driveNodes.id, older.id));
        await signed.rotateNodes({
            ...ws,
            nodes: [rotated(await current(fresh.id), ws.targetEpoch)],
        });
        await db
            .update(driveNodes)
            .set({ parentId: project.id, parentKeyEpoch: ws.targetEpoch })
            .where(eq(driveNodes.id, older.id));
        expect((await rotations.listRotationWork(ws)).nodes.map((node) => node.id)).toEqual([
            child.id,
        ]);
        expect(await rotations.finishRotation(ws)).toBe(false);
        await signed.rotateNodes({
            ...ws,
            nodes: [rotated(await current(child.id), ws.targetEpoch)],
        });
        expect(await rotations.finishRotation(ws)).toBe(true);
        expect((await current(child.id)).parentKeyEpoch).toBe((await current(fresh.id)).keyEpoch);
    });

    /*
     * Once an older node in a fresh subtree has had its turn, it no longer holds the subtree as
     * work: a new write there is left out like any other, and the rotation finishes.
     */
    test('an older node done with its turn no longer holds a fresh subtree open', async () => {
        const project = await folder(rootId, rootEpoch);
        const older = await folder(project.id, project.keyEpoch);
        const started = await rotations.startRotation({
            workspaceId: owner.workspaceId,
            nodeId: project.id,
            startedBy: owner.userId,
        });
        if (started.status !== 'ok') throw new Error(started.status);
        const ws = {
            workspaceId: owner.workspaceId,
            rootId: project.id,
            targetEpoch: started.rotation.targetEpoch,
            userId: owner.userId,
        };
        await signed.rotateNodes({ ...ws, nodes: [rotated(await current(project.id), rootEpoch)] });
        const fresh = await folder(project.id, ws.targetEpoch, 1);
        await db
            .update(driveNodes)
            .set({ parentId: fresh.id, parentKeyEpoch: fresh.keyEpoch })
            .where(eq(driveNodes.id, older.id));
        await signed.rotateNodes({
            ...ws,
            nodes: [rotated(await current(fresh.id), ws.targetEpoch)],
        });
        await signed.rotateNodes({
            ...ws,
            nodes: [rotated(await current(older.id), ws.targetEpoch)],
        });
        const late = await folder(fresh.id, ws.targetEpoch, 1);
        expect((await rotations.listRotationWork(ws)).nodes.map((node) => node.id)).not.toContain(
            late.id,
        );
        expect(await rotations.finishRotation(ws)).toBe(true);
    });

    /*
     * The finish looks for work, then clears every previous key. A batch from a page read earlier
     * can re-key a fresh folder in between, making the child under it work: the finish must look
     * again under the workspace's lock, or it clears the folder's previous key, which alone opens
     * that child. The batch lands while the finish waits for that lock.
     */
    test('a finish that a late batch overtakes looks again before it clears previous keys', async () => {
        const project = await folder(rootId, rootEpoch);
        const started = await rotations.startRotation({
            workspaceId: owner.workspaceId,
            nodeId: project.id,
            startedBy: owner.userId,
        });
        if (started.status !== 'ok') throw new Error(started.status);
        const ws = {
            workspaceId: owner.workspaceId,
            rootId: project.id,
            targetEpoch: started.rotation.targetEpoch,
            userId: owner.userId,
        };
        await signed.rotateNodes({ ...ws, nodes: [rotated(await current(project.id), rootEpoch)] });
        const fresh = await folder(project.id, ws.targetEpoch, 1);
        // Below the target, as a personal drive's client may draw one: made while nobody walks it.
        await stalled();
        const child = await folder(fresh.id, fresh.keyEpoch, 1);
        expect((await rotations.listRotationWork(ws)).nodes).toEqual([]);

        const other = lockObserver();
        try {
            await other.query('begin');
            await other.query('select 1 from workspaces where id = $1 for update', [
                owner.workspaceId,
            ]);
            const finishing = rotations.finishRotation(ws);
            // The finish has found no work and now waits on the lock; the late batch re-keys
            // the fresh folder (as rotateNodeIn does: previous key kept, new one current).
            await expect.poll(() => other.waitingOn('workspaces'), { timeout: 10_000 }).toBe(true);
            await other.query(
                `update drive_nodes set prev_key_envelope = key_envelope, prev_key_epoch = key_epoch,
                 prev_parent_key_epoch = parent_key_epoch, key_epoch = $2 where id = $1`,
                [fresh.id, ws.targetEpoch],
            );
            await other.query('commit');
            expect(await finishing).toBe(false);
        } finally {
            await other.end();
        }
        expect((await current(fresh.id)).prevKeyEpoch).toBe(1);
        expect((await rotations.listRotationWork(ws)).nodes.map((node) => node.id)).toEqual([
            child.id,
        ]);
    });

    test('a node at the target under an unrotated parent is a rewrap, and a share left unsealed is revoked', async () => {
        const project = await folder(rootId, rootEpoch);
        const inner = await folder(project.id, project.keyEpoch);
        const shared = await drive.createShare({
            workspaceId: owner.workspaceId,
            nodeId: inner.id,
            granterUserId: owner.userId,
            granteeUserId: guest.userId,
            role: 'viewer',
            keyEpoch: inner.keyEpoch,
            shareEnvelope: randomBytes(4565),
        });
        if (shared.status !== 'ok') throw new Error(shared.status);
        const started = await rotations.startRotation({
            workspaceId: owner.workspaceId,
            nodeId: project.id,
            startedBy: null,
        });
        if (started.status !== 'ok') throw new Error(started.status);
        // Begun before targets were drawn above every epoch a new node may name.
        await db.update(driveRotations).set({ targetEpoch: 50 });
        const ws = {
            workspaceId: owner.workspaceId,
            rootId: project.id,
            targetEpoch: 50,
            userId: owner.userId,
        };
        await signed.rotateNodes({ ...ws, nodes: [rotated(project, rootEpoch)] });
        // A folder made after the rotation began, under the unrotated child, at an epoch above the
        // target (a personal drive takes any to LOW_EPOCH_MAX): wrapped under inner's old key,
        // but a key that is fresh, so it is re-wrapped, not re-keyed.
        await stalled();
        const late = await folder(inner.id, inner.keyEpoch, ws.targetEpoch + 1);
        expect(late.keyEpoch).toBeGreaterThan(ws.targetEpoch);
        // inner rotates; the share on it is not re-sealed by the client: revoked, not left dead.
        const innerNow = await current(inner.id);
        await signed.rotateNodes({ ...ws, nodes: [rotated(innerNow, ws.targetEpoch)] });
        const [share] = await db
            .select()
            .from(driveShares)
            .where(eq(driveShares.id, shared.share.id));
        expect(share?.revokedAt).not.toBeNull();
        // late is work by its parent epoch alone, and applies as a rewrap.
        const work = await rotations.listRotationWork(ws);
        expect(work.nodes.map((n) => n.id)).toEqual([late.id]);
        const lateNow = await current(late.id);
        expect(
            await signed.rotateNodes({
                ...ws,
                nodes: [
                    {
                        id: late.id,
                        changeSeq: lateNow.changeSeq!,
                        parentKeyEpoch: ws.targetEpoch,
                        keyEnvelope: env(),
                        rotated: null,
                    },
                ],
            }),
        ).toEqual([{ id: late.id, status: 'ok' }]);
        const lateAfter = await current(late.id);
        expect(lateAfter.keyEpoch).toBe(late.keyEpoch);
        expect(lateAfter.parentKeyEpoch).toBe(ws.targetEpoch);
        expect(lateAfter.prevKeyEnvelope).toBeNull();
        // A rewrap is not a change to the folder either.
        expect(lateAfter.updatedAt.getTime()).toBe(lateNow.updatedAt.getTime());
        // Sending a full rotation for a rewrap, or a rewrap for a rotation, is refused.
        expect(
            (
                await signed.rotateNodes({
                    ...ws,
                    nodes: [rotated(await current(late.id), ws.targetEpoch)],
                })
            )[0]?.status,
        ).toBe('stale');
        expect(await rotations.finishRotation(ws)).toBe(true);
        expect((await db.select().from(driveLinks)).length).toBe(0);
    });

    test('a share or link sealed after the work was read makes that node stale, and the grant stays live', async () => {
        const project = await folder(rootId, rootEpoch);
        const linked = await folder(project.id, project.keyEpoch);
        const resealed = await folder(project.id, project.keyEpoch);
        const shareOn = async (node: { id: string; keyEpoch: number }) => {
            const result = await drive.createShare({
                workspaceId: owner.workspaceId,
                nodeId: node.id,
                granterUserId: owner.userId,
                granteeUserId: guest.userId,
                role: 'viewer',
                keyEpoch: node.keyEpoch,
                shareEnvelope: randomBytes(4565),
            });
            if (result.status !== 'ok') throw new Error(result.status);
            return result.share.id;
        };
        const earlyShare = await shareOn(resealed);
        const started = await rotations.startRotation({
            workspaceId: owner.workspaceId,
            nodeId: project.id,
            startedBy: null,
        });
        if (started.status !== 'ok') throw new Error(started.status);
        const ws = {
            workspaceId: owner.workspaceId,
            rootId: project.id,
            targetEpoch: started.rotation.targetEpoch,
            userId: owner.userId,
        };
        const workFor = async (id: string) =>
            (await rotations.listRotationWork(ws)).nodes.find((node) => node.id === id)!;
        const send = async (
            node: { id: string; changeSeq: number | null },
            epoch: number,
            extra = {},
        ) => (await signed.rotateNodes({ ...ws, nodes: [rotated(node, epoch, extra)] }))[0]?.status;
        const live = async (table: typeof driveShares | typeof driveLinks, id: string) => {
            const [row] = await db.select().from(table).where(eq(table.id, id));
            return { revokedAt: row!.revokedAt, keyEpoch: row!.keyEpoch };
        };

        // A share made after the read: the batch that never saw it is stale, not a revocation.
        const projectWork = await workFor(project.id);
        // Made by a device that held the project's key while nobody walked it.
        await stalled();
        const lateShare = await shareOn(project);
        expect(await send(projectWork, rootEpoch)).toBe('stale');
        expect(await live(driveShares, lateShare)).toEqual({
            revokedAt: null,
            keyEpoch: project.keyEpoch,
        });
        // Read again, it is in the work and is re-sealed with the node.
        const reread = await workFor(project.id);
        expect(reread.shares.map((share) => share.id)).toEqual([lateShare]);
        expect(
            await send(reread, rootEpoch, {
                shares: [{ id: lateShare, shareEnvelope: randomBytes(4565) }],
            }),
        ).toBe('ok');
        expect(await live(driveShares, lateShare)).toEqual({
            revokedAt: null,
            keyEpoch: ws.targetEpoch,
        });

        // A link made after the read.
        const linkedWork = await workFor(linked.id);
        await stalled();
        const link = await drive.createLink({
            id: randomUUID(),
            workspaceId: owner.workspaceId,
            nodeId: linked.id,
            granterUserId: owner.userId,
            tokenHash: hash(randomUUID()),
            keyEpoch: linked.keyEpoch,
            linkEnvelope: env(),
            linkSalt: randomBytes(16),
            secretEnvelope: randomBytes(104),
            hasPassword: false,
            expiresAt: null,
        });
        if (link.status !== 'ok') throw new Error(link.status);
        expect(await send(linkedWork, ws.targetEpoch)).toBe('stale');
        expect(await live(driveLinks, link.link.id)).toEqual({
            revokedAt: null,
            keyEpoch: linked.keyEpoch,
        });
        // A link re-sealed under a new password after the read; a new expiry alone is no seal.
        const linkedAgain = await workFor(linked.id);
        const updated = await drive.updateLink({
            workspaceId: owner.workspaceId,
            userId: owner.userId,
            linkId: link.link.id,
            keyEpoch: linked.keyEpoch,
            seal: {
                linkEnvelope: env(),
                linkSalt: randomBytes(16),
                hasPassword: true,
                secretEnvelope: randomBytes(104),
            },
        });
        if (updated.status !== 'ok') throw new Error(updated.status);
        expect(await send(linkedAgain, ws.targetEpoch)).toBe('stale');
        const linkedNow = await workFor(linked.id);
        await drive.updateLink({
            workspaceId: owner.workspaceId,
            userId: owner.userId,
            linkId: link.link.id,
            keyEpoch: linked.keyEpoch,
            expiresAt: new Date(Date.now() + 86_400_000),
        });
        expect((await workFor(linked.id)).changeSeq).toBe(linkedNow.changeSeq);

        // A share re-sealed (to the grantee's new keys) after the read.
        const resealedWork = await workFor(resealed.id);
        expect(
            await drive.resealShare({
                workspaceId: owner.workspaceId,
                shareId: earlyShare,
                granterUserId: owner.userId,
                keyEpoch: resealed.keyEpoch,
                shareEnvelope: randomBytes(4565),
            }),
        ).toMatchObject({ status: 'ok' });
        expect(await send(resealedWork, ws.targetEpoch)).toBe('stale');
        expect(await live(driveShares, earlyShare)).toEqual({
            revokedAt: null,
            keyEpoch: resealed.keyEpoch,
        });
    });

    /*
     * A file with two ready versions (the current one and the one it displaced), its
     * folder already rotated: what the next tests submit for the file.
     */
    async function rotatingFile() {
        const project = await folder(rootId, rootEpoch);
        const first = await file(project.id, project.keyEpoch);
        const doc = await nextVersion(first);
        const started = await rotations.startRotation({
            workspaceId: owner.workspaceId,
            nodeId: project.id,
            startedBy: owner.userId,
        });
        if (started.status !== 'ok') throw new Error(started.status);
        const ws = {
            workspaceId: owner.workspaceId,
            rootId: project.id,
            targetEpoch: started.rotation.targetEpoch,
            userId: owner.userId,
        };
        expect(await signed.rotateNodes({ ...ws, nodes: [rotated(project, rootEpoch)] })).toEqual([
            { id: project.id, status: 'ok' },
        ]);
        const [work] = (await rotations.listRotationWork(ws)).nodes;
        expect(work!.id).toBe(doc.id);
        expect(work!.versions.map((v) => v.id).sort()).toEqual(
            [first.currentVersionId!, doc.currentVersionId!].sort(),
        );
        return {
            ws,
            doc: work!,
            older: first.currentVersionId!,
            newer: doc.currentVersionId!,
        };
    }

    test('a submitted version that is not a ready version of the node is refused, and nothing it carries is stored', async () => {
        const { ws, doc, older, newer } = await rotatingFile();
        // Discarded on another device after the work was read: purged, its object retired,
        // and the file's change sequence does not move, so only the versions can tell.
        expect(await drive.discardVersion(owner.workspaceId, older)).toEqual({ status: 'ok' });
        expect((await version(older)).objectId).toBeNull();
        expect((await current(doc.id)).changeSeq).toBe(doc.changeSeq);

        const sign = signerFor(owner.userId);
        const metadataEnvelope = meta();
        const content = randomBytes(84);
        const submit = (
            versions: { id: string; contentKeyEnvelope: Buffer; signature: Buffer }[],
        ) =>
            rotations.rotateNodes({
                ...ws,
                nodes: [
                    {
                        id: doc.id,
                        changeSeq: doc.changeSeq!,
                        parentKeyEpoch: ws.targetEpoch,
                        keyEnvelope: env(),
                        rotated: {
                            metadataEnvelope,
                            metadataSignature: sign.sign(
                                metadataStatement({
                                    workspaceId: ws.workspaceId,
                                    nodeId: doc.id,
                                    kind: 'file',
                                    metadataVersion: doc.metadataVersion,
                                    metadataEnvelope,
                                }),
                            ),
                            versions,
                            shares: [],
                            links: [],
                            unsealableLinks: [],
                        },
                    },
                ],
            });
        const good = {
            id: newer,
            contentKeyEnvelope: content,
            signature: sign.sign(
                versionStatement({
                    workspaceId: ws.workspaceId,
                    nodeId: doc.id,
                    versionId: newer,
                    objectId: (await version(newer)).objectId!,
                    contentSuite: 2,
                    contentKeyEnvelope: content,
                }),
            ),
        };
        const junk = { contentKeyEnvelope: randomBytes(84), signature: randomBytes(64) };

        // The purged version with a signature nobody made, and a version that is no row at all.
        for (const id of [older, randomUUID()])
            expect(await submit([good, { id, ...junk }])).toEqual([
                { id: doc.id, status: 'stale' },
            ]);
        const purged = await version(older);
        expect(purged.status).toBe('purged');
        expect(purged.contentKeyEnvelope).toBeNull();
        expect(purged.signature).toBeNull();
        expect((await current(doc.id)).keyEpoch).toBe(doc.keyEpoch);

        // Read again, the work names only the version that is left, and that batch applies.
        const [reread] = (await rotations.listRotationWork(ws)).nodes;
        expect(reread!.versions.map((v) => v.id)).toEqual([newer]);
        expect(await submit([good])).toEqual([{ id: doc.id, status: 'ok' }]);
        expect((await version(newer)).contentKeyEnvelope?.equals(content)).toBe(true);
    });

    test('a batch that leaves out a ready version is refused, so no version stays sealed under the old key', async () => {
        const { ws, doc, older, newer } = await rotatingFile();
        const before = await version(older);
        const fresh = (id: string) => ({ id, contentKeyEnvelope: randomBytes(84) });
        const send = (versions: { id: string; contentKeyEnvelope: Buffer }[]) =>
            signed.rotateNodes({ ...ws, nodes: [rotated(doc, ws.targetEpoch, { versions })] });

        // Only the current version; the current one twice in the displaced one's place; none.
        for (const versions of [[fresh(newer)], [fresh(newer), fresh(newer)], []])
            expect(await send(versions)).toEqual([{ id: doc.id, status: 'stale' }]);
        const untouched = await version(older);
        expect(untouched.contentKeyEnvelope?.equals(before.contentKeyEnvelope!)).toBe(true);
        expect((await current(doc.id)).keyEpoch).toBe(doc.keyEpoch);
        expect(await rotations.finishRotation(ws)).toBe(false);

        // An upload left open on the file is not work: its pending version is not asked for.
        await stalled();
        await beginVersion(await current(doc.id));
        const [reread] = (await rotations.listRotationWork(ws)).nodes;
        expect(reread!.versions.map((v) => v.id).sort()).toEqual([older, newer].sort());

        // Both ready ones: applied, and the rotation finishes with every version re-sealed.
        const both = [fresh(older), fresh(newer)];
        expect(
            await signed.rotateNodes({
                ...ws,
                nodes: [rotated(reread!, ws.targetEpoch, { versions: both })],
            }),
        ).toEqual([{ id: doc.id, status: 'ok' }]);
        for (const sent of both)
            expect(
                (await version(sent.id)).contentKeyEnvelope?.equals(sent.contentKeyEnvelope),
            ).toBe(true);
        expect(await rotations.finishRotation(ws)).toBe(true);
    });
});

/*
 * In a personal drive while a key change is walked: the walking device holds a folder's new key before
 * the server has it, so whatever is wrapped or sealed under a folder or item the walk hasn't reached
 * waits. Once nobody walks it, nothing waits on it; once it has finished, nothing is left to reach.
 */
describe('writes while a key change is walked, in a personal drive', () => {
    type Node = { id: string; keyEpoch: number; changeSeq: number | null };
    /* Project, with an album in it and a photo in that; and a file outside to move or copy in. */
    async function scene() {
        const project = await folder(rootId, rootEpoch);
        const album = await folder(project.id, project.keyEpoch);
        const photo = await file(album.id, album.keyEpoch);
        const outside = await folder(rootId, rootEpoch);
        const loose = await file(outside.id, outside.keyEpoch);
        const started = await rotations.startRotation({
            workspaceId: owner.workspaceId,
            nodeId: project.id,
            startedBy: owner.userId,
        });
        if (started.status !== 'ok') throw new Error(started.status);
        const ws = {
            workspaceId: owner.workspaceId,
            rootId: project.id,
            targetEpoch: started.rotation.targetEpoch,
            userId: owner.userId,
        };
        return { project, album, photo, loose, ws };
    }
    type Scene = Awaited<ReturnType<typeof scene>>;
    /* The whole change walked and finished, as a device does it. */
    async function finished({ ws }: Scene) {
        for (;;) {
            const { nodes } = await rotations.listRotationWork(ws);
            if (!nodes.length) break;
            for (const node of nodes) {
                const row = await current(node.id);
                const parentKeyEpoch =
                    row.id === ws.rootId ? rootEpoch : (await current(row.parentId!)).keyEpoch;
                const versions = row.currentVersionId
                    ? [{ id: row.currentVersionId, contentKeyEnvelope: randomBytes(84) }]
                    : [];
                await signed.rotateNodes({
                    ...ws,
                    nodes: [rotated(row, parentKeyEpoch, { versions })],
                });
            }
        }
        expect(await rotations.finishRotation(ws)).toBe(true);
    }
    const upload = (
        node: Parameters<typeof signed.beginUpload>[0]['node'],
    ): Promise<{ status: string }> => {
        const objectId = randomUUID();
        return signed.beginUpload({
            workspaceId: owner.workspaceId,
            userId: owner.userId,
            node,
            version: { id: randomUUID(), contentKeyEnvelope: randomBytes(84) },
            object: {
                id: objectId,
                objectKey: `ws/${owner.workspaceId}/${objectId}`,
                contentSuite: 2,
                chunkSize: Number(8n * MiB),
                chunkCount: 1,
                contentNonce: randomBytes(16),
                ciphertextSize: MiB + 16n,
            },
            multipartId: `mp-${objectId}`,
            expiresAt: new Date(Date.now() + 3600_000),
        });
    };
    const fresh = async (parent: Node) => ({
        keyEpoch: await epoch(),
        parentKeyEpoch: parent.keyEpoch,
        keyEnvelope: env(),
        metadataEnvelope: meta(),
    });
    /* Each write that wraps or seals under the album's key or the photo's, as they are now. */
    const writes: Record<
        string,
        (at: { album: Node; photo: Node; loose: Node }) => Promise<string>
    > = {
        'a new file': async ({ album }) =>
            (
                await upload({
                    existing: false,
                    id: randomUUID(),
                    parentId: album.id,
                    envelopes: await fresh(album),
                })
            ).status,
        'a new folder': async ({ album }) =>
            (
                await signed.createFolders({
                    workspaceId: owner.workspaceId,
                    userId: owner.userId,
                    folders: [
                        { id: randomUUID(), parentId: album.id, envelopes: await fresh(album) },
                    ],
                })
            ).status,
        'a new version': async ({ photo }) =>
            (
                await upload({
                    existing: true,
                    id: photo.id,
                    keyEpoch: photo.keyEpoch,
                    expectedVersionId: (await current(photo.id)).currentVersionId,
                })
            ).status,
        'a copy in': async ({ album, loose }) =>
            (
                await signed.copyFile({
                    workspaceId: owner.workspaceId,
                    userId: owner.userId,
                    sourceNodeId: loose.id,
                    sourceVersionId: (await current(loose.id)).currentVersionId!,
                    node: { id: randomUUID(), parentId: album.id, envelopes: await fresh(album) },
                    version: { id: randomUUID(), contentKeyEnvelope: randomBytes(84) },
                })
            ).status,
        'a move in': async ({ album, loose }) =>
            (
                await drive.moveNode({
                    workspaceId: owner.workspaceId,
                    nodeId: loose.id,
                    parentId: album.id,
                    parentKeyEpoch: album.keyEpoch,
                    keyEnvelope: env(),
                })
            ).status,
    };
    /* What is sealed under the photo's own key: let through, for the way out of a walk that stopped. */
    const own: Record<string, (at: { photo: Node }) => Promise<string>> = {
        'a rename': async ({ photo }) =>
            (
                await signed.renameNode({
                    workspaceId: owner.workspaceId,
                    nodeId: photo.id,
                    userId: owner.userId,
                    metadataVersion: (await current(photo.id)).metadataVersion,
                    keyEpoch: photo.keyEpoch,
                    metadataEnvelope: meta(),
                })
            ).status,
        'a share': async ({ photo }) =>
            (
                await drive.createShare({
                    workspaceId: owner.workspaceId,
                    nodeId: photo.id,
                    granterUserId: owner.userId,
                    granteeUserId: guest.userId,
                    role: 'viewer',
                    keyEpoch: photo.keyEpoch,
                    shareEnvelope: randomBytes(4565),
                })
            ).status,
        'a link': async ({ photo }) =>
            (
                await drive.createLink({
                    id: randomUUID(),
                    workspaceId: owner.workspaceId,
                    nodeId: photo.id,
                    granterUserId: owner.userId,
                    tokenHash: hash(randomUUID()),
                    keyEpoch: photo.keyEpoch,
                    linkEnvelope: env(),
                    linkSalt: randomBytes(16),
                    secretEnvelope: randomBytes(104),
                    hasPassword: false,
                    expiresAt: null,
                })
            ).status,
    };
    const done = ['ok', 'created', 'published'];
    const now = async (at: Scene) => ({
        album: await current(at.album.id),
        photo: await current(at.photo.id),
        loose: await current(at.loose.id),
    });

    test.each(Object.keys(writes))('%s waits while it is walked', async (what) => {
        const at = await scene();
        // A device asks for the work, holds the album's new key, and its batch is out.
        await rotations.listRotationWork(at.ws);
        expect(await writes[what]!(await now(at))).toBe('rotating');
    });

    test.each(Object.keys(writes))('%s goes once nobody walks it', async (what) => {
        const at = await scene();
        await stalled();
        expect(done).toContain(await writes[what]!(await now(at)));
    });

    test.each(Object.keys(writes))('%s goes once it has finished', async (what) => {
        const at = await scene();
        await finished(at);
        expect(done).toContain(await writes[what]!(await now(at)));
    });

    /*
     * A name, a share or a link of an item the walk hasn't reached goes on: an item whose name opens
     * for nobody is renamed to let a walk that stopped finish, and the owner's device puts a name back.
     */
    test.each(Object.keys(own))(
        '%s of an item not reached goes while it is walked',
        async (what) => {
            const at = await scene();
            await rotations.listRotationWork(at.ws);
            expect(await own[what]!(await now(at))).toBe('ok');
        },
    );

    test('a walk taken up again holds writes from its first ask', async () => {
        const at = await scene();
        await stalled();
        await rotations.listRotationWork(at.ws);
        expect(await writes['a new file']!(await now(at))).toBe('rotating');
    });

    /* A walk stuck on an item that never opens asks at every opening of the app, and lands nothing. */
    test('a walk that only asks holds writes up for a while after its last progress, then no more', async () => {
        const at = await scene();
        const ask = () => rotations.listRotationWork(at.ws);
        // Each of the first asks moves the hold on, one that comes after a while.
        for (let asked = 0; asked < drive.ROTATION_WALK_ASKS; asked++) {
            await stalled();
            await ask();
            expect(await writes['a new file']!(await now(at))).toBe('rotating');
        }
        await stalled();
        await ask();
        expect(done).toContain(await writes['a new file']!(await now(at)));
        // Progress again: a batch lands, and the asks count from there.
        const project = await current(at.project.id);
        await signed.rotateNodes({ ...at.ws, nodes: [rotated(project, rootEpoch)] });
        await stalled();
        await ask();
        expect(await writes['a new file']!(await now(at))).toBe('rotating');
    });

    test('an ask moves the hold on only when its stamp is a while old, and never back', async () => {
        const at = await scene();
        const stampAt = async (ago: number) => {
            const stamp = new Date(Date.now() - ago);
            await db
                .update(driveRotations)
                .set({ walkedAt: stamp })
                .where(eq(driveRotations.workspaceId, owner.workspaceId));
            await rotations.listRotationWork(at.ws);
            const [row] = await db.select().from(driveRotations);
            return row!.walkedAt.getTime() === stamp.getTime();
        };
        expect(await stampAt(5_000)).toBe(true);
        expect(await stampAt(60_000)).toBe(false);
    });

    /* An upload the server found conflicted, put in place again: under the album, or as the photo's version. */
    test('an upload attached under a folder it hasn’t reached waits while it is walked, and goes once nobody walks it', async () => {
        const project = await folder(rootId, rootEpoch);
        const album = await folder(project.id, project.keyEpoch);
        const photo = await file(album.id, album.keyEpoch);
        const beside = await beginFile(album.id, album.keyEpoch);
        const onto = await beginVersion({ ...photo, currentVersionId: photo.currentVersionId });
        await db
            .update(driveUploads)
            .set({ status: 'conflicted' })
            .where(eq(driveUploads.workspaceId, owner.workspaceId));
        const started = await rotations.startRotation({
            workspaceId: owner.workspaceId,
            nodeId: project.id,
            startedBy: owner.userId,
        });
        if (started.status !== 'ok') throw new Error(started.status);
        const attach = async () => [
            (await besideUnder(beside.uploadId, album.id, album.keyEpoch)).status,
            (
                await signed.attachUpload(owner.workspaceId, onto.uploadId, {
                    mode: 'same-node',
                    userId: owner.userId,
                    keyEpoch: photo.keyEpoch,
                    contentKeyEnvelope: randomBytes(84),
                })
            ).status,
        ];
        expect(await attach()).toEqual(['rotating', 'rotating']);
        await stalled();
        expect(await attach()).toEqual(['published', 'published']);
    });

    test('a batch that lands counts as being walked too', async () => {
        const at = await scene();
        await stalled();
        const project = await current(at.project.id);
        expect(
            await signed.rotateNodes({ ...at.ws, nodes: [rotated(project, rootEpoch)] }),
        ).toEqual([{ id: project.id, status: 'ok' }]);
        expect(await writes['a new file']!(await now(at))).toBe('rotating');
    });

    /*
     * Android's walk, before this: it asked for the work, put the album's new key where an upload on
     * another thread took it, and the upload landed under that key with the album's old epoch before the
     * album's batch did. The batch then landed too, and the file opened for no other device.
     */
    test('a file can’t land under a folder between the walk’s ask and that folder’s batch', async () => {
        const at = await scene();
        const work = await rotations.listRotationWork(at.ws);
        const album = await current(at.album.id);
        expect(await writes['a new file']!({ ...(await now(at)), album })).toBe('rotating');
        // The project, then the album, get their new keys: what is made in the album goes under its key now.
        for (const id of [at.project.id, at.album.id]) {
            const row = work.nodes.find((node) => node.id === id)!;
            const parentKeyEpoch = id === at.project.id ? rootEpoch : at.ws.targetEpoch;
            expect(
                await signed.rotateNodes({ ...at.ws, nodes: [rotated(row, parentKeyEpoch)] }),
            ).toEqual([{ id, status: 'ok' }]);
        }
        expect(done).toContain(await writes['a new file']!(await now(at)));
        // Under the number it had before, it is refused for good.
        expect(await writes['a new file']!({ ...(await now(at)), album })).toBe('stale');
    });

    test('a restore to the top folder waits while the whole drive’s change is walked', async () => {
        // Its folder is in the Trash too: it goes back to the top folder, wrapped under its key.
        const gone = await folder(rootId, rootEpoch);
        const kept = await folder(gone.id, gone.keyEpoch);
        for (const { id } of [kept, gone])
            expect(
                (await drive.trashNode({ workspaceId: owner.workspaceId, nodeId: id })).status,
            ).toBe('ok');
        const started = await rotations.startRotation({
            workspaceId: owner.workspaceId,
            nodeId: rootId,
            startedBy: owner.userId,
        });
        if (started.status !== 'ok') throw new Error(started.status);
        const { targetEpoch } = started.rotation;
        await rotations.listRotationWork({ ...owner, rootId, targetEpoch });
        const toTop = () =>
            drive.restoreNode({
                workspaceId: owner.workspaceId,
                nodeId: kept.id,
                toRoot: { parentKeyEpoch: rootEpoch, keyEnvelope: env() },
            });
        expect((await toTop()).status).toBe('rotating');
        await stalled();
        expect((await toTop()).status).toBe('ok');
    });
});
