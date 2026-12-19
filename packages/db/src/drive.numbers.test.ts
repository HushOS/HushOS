import { randomBytes, randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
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
import { driveNodes, workspaces } from './schema';

/*
 * The change numbers a write takes (nextChangeSeq): one for each item it changes, named in its
 * answer, and none when it changes none. A client takes a number it wasn't told of for another
 * device's change, and holds its own writes until it has fetched it: an upload's begin that took one
 * made a rename beside it fail. (That no number is left without an item is checked by every test
 * database as well, test/global-setup.ts.)
 */

const MiB = 1024n * 1024n;
const env = () => randomBytes(72);
const meta = () => randomBytes(100);
let account: Awaited<ReturnType<typeof createTestAccount>>;
let root: { id: string; keyEpoch: number };

const epoch = async () => (await drive.allocateKeyEpochs(account.workspaceId, 1))!.from;
async function envelopes(parentKeyEpoch: number) {
    const keyEpoch = await epoch();
    return { keyEpoch, parentKeyEpoch, keyEnvelope: env(), metadataEnvelope: meta() };
}
type Sealed = Awaited<ReturnType<typeof envelopes>>;
async function count() {
    const [row] = await db
        .select({ seq: workspaces.changeSeq })
        .from(workspaces)
        .where(eq(workspaces.id, account.workspaceId));
    return row!.seq;
}
/* What `work` took from the counter. */
async function taken(work: () => Promise<unknown>) {
    const before = await count();
    const answer = await work();
    return { numbers: (await count()) - before, answer };
}
async function begin(nodeId: string = randomUUID(), parentId = root.id, sealed?: Sealed) {
    const objectId = randomUUID();
    return signed.beginUpload({
        workspaceId: account.workspaceId,
        userId: account.userId,
        node: {
            existing: false,
            id: nodeId,
            parentId,
            envelopes: sealed ?? (await envelopes(root.keyEpoch)),
        },
        version: { id: randomUUID(), contentKeyEnvelope: env() },
        object: {
            id: objectId,
            objectKey: `ws/${account.workspaceId}/${objectId}`,
            contentSuite: 2,
            chunkSize: Number(8n * MiB),
            chunkCount: 1,
            contentNonce: randomBytes(16),
            ciphertextSize: MiB + 16n,
        },
        multipartId: `mp-${objectId}`,
        expiresAt: new Date(Date.now() + 3600_000),
    });
}
async function begun() {
    const result = await begin();
    if (result.status !== 'ok') throw new Error(result.status);
    return result.uploadId;
}
async function complete(uploadId: string, size = MiB + 16n) {
    await drive.startCompleting(account.workspaceId, uploadId);
    return drive.finishCompleting(account.workspaceId, uploadId, size);
}
async function folder() {
    const made = await signed.createFolders({
        workspaceId: account.workspaceId,
        userId: account.userId,
        folders: [
            { id: randomUUID(), parentId: root.id, envelopes: await envelopes(root.keyEpoch) },
        ],
    });
    if (made.status !== 'created') throw new Error(made.status);
    return made.nodes[0]!;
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
        envelopes: await envelopes(1),
    });
    if (created.status !== 'created') throw new Error(created.status);
    root = created.root;
});
afterAll(closeDatabase);

test('six uploads, a new folder and a rename at once: each answer names the one number it took, in a row', async () => {
    const other = await folder();
    const before = await count();
    const upload = async () => {
        const result = await complete(await begun());
        if (result.status !== 'published') throw new Error(result.status);
        return result.node.changeSeq!;
    };
    const rename = async () => {
        const result = await signed.renameNode({
            workspaceId: account.workspaceId,
            userId: account.userId,
            nodeId: other.id,
            metadataVersion: other.metadataVersion,
            keyEpoch: other.keyEpoch,
            metadataEnvelope: meta(),
        });
        if (result.status !== 'ok') throw new Error(result.status);
        return result.node.changeSeq!;
    };
    const named = await Promise.all([
        ...Array.from({ length: 6 }, upload),
        folder().then((made) => made.changeSeq!),
        rename(),
    ]);
    expect(named.sort((a, b) => a - b)).toEqual(named.map((_, index) => before + index + 1));
    expect(await count()).toBe(before + named.length);
});

test('a write that changes no item, or is refused, takes no number', async () => {
    const uploadId = await begun();
    const landed = await complete(await begun());
    if (landed.status !== 'published') throw new Error(landed.status);
    const gone = randomUUID();
    const at = { workspaceId: account.workspaceId };
    const none: [string, () => Promise<unknown>, object][] = [
        ['begin', () => begin(), { status: 'ok' }],
        ['begin refused', () => begin(randomUUID(), gone), { status: 'not-found' }],
        ['abort', () => drive.abortUpload(at.workspaceId, uploadId), { status: 'ok' }],
        [
            'complete of another size',
            async () => complete(await begun(), 1n),
            { status: 'size-mismatch' },
        ],
        ['trash refused', () => drive.trashNode({ ...at, nodeId: root.id }), { status: 'root' }],
        [
            'restore refused',
            () => drive.restoreNode({ ...at, nodeId: landed.node.id }),
            { status: 'not-trashed' },
        ],
        [
            'delete forever refused',
            () => drive.purgeNode({ ...at, nodeId: landed.node.id }),
            { status: 'not-trashed' },
        ],
        [
            'rename of an older version',
            () =>
                signed.renameNode({
                    ...at,
                    userId: account.userId,
                    nodeId: landed.node.id,
                    metadataVersion: 7,
                    keyEpoch: landed.node.keyEpoch,
                    metadataEnvelope: meta(),
                }),
            { status: 'stale' },
        ],
        [
            'a batch to the trash, all refused',
            () => drive.trashNodes({ ...at, nodeIds: [root.id, gone], writer: account.userId }),
            [{ status: 'refused' }, { status: 'refused' }],
        ],
        ['discard', () => drive.discardVersion(at.workspaceId, gone), { status: 'not-found' }],
    ];
    for (const [what, work, expected] of none) {
        const { numbers, answer } = await taken(work);
        expect(answer, what).toMatchObject(expected);
        expect(numbers, what).toBe(0);
    }
});

test('a begin still waits for a write in progress, though it takes no number', async () => {
    const nodeId = randomUUID();
    // Its key number first: taking one waits for the workspace's row too.
    const sealed = await envelopes(root.keyEpoch);
    const result = await behindRow(
        {
            text: 'select id from workspaces where id = $1 for update',
            values: [account.workspaceId],
        },
        () => begin(nodeId, root.id, sealed),
        // The write ahead of it puts the folder it goes into in the Trash.
        (held) => held.query(`update drive_nodes set trashed_at = now() where id = $1`, [root.id]),
    );
    expect(result).toMatchObject({ status: 'parent-trashed' });
    const [row] = await db
        .select({ id: driveNodes.id })
        .from(driveNodes)
        .where(eq(driveNodes.id, nodeId));
    expect(row).toBeUndefined();
    await db.execute(sql`update drive_nodes set trashed_at = null where id = ${root.id}`);
});
