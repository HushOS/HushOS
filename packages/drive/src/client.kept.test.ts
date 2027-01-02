import { randomBytes } from 'node:crypto';
import {
    createCryptoSession,
    CryptoError,
    type CryptoRequests,
    type CryptoResults,
} from '@hushos/crypto';
import { createDeviceKey, rememberAccountKey } from '@hushos/crypto/device';
import {
    generateKey,
    openMetadata,
    openNodeKey,
    openVersion,
    sealMetadata,
    sealVersion,
    wrapNodeKey,
} from '@hushos/crypto/drive';
import { createIdentity } from '@hushos/crypto/identity';
import { driveRepository } from '@hushos/db';
import { afterAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { createWorkspaceGrant } from '../../crypto/src/drive/workspace';
import { db } from '../../db/src/client';
import { metadataStatement } from '../../db/src/signatures';
import {
    closeDatabase,
    createTestAccount,
    createTestIdentity,
    holdOwnWorkspace,
    resetDatabase,
    signerFor,
} from '../../db/test/helpers';
import * as signed from '../../db/test/signed';
import { minted, share, type Account } from '../test/fixtures';
import { DriveApiError, type DriveApi, type NodeView } from './api';
import { createDriveClient, type Rpc, type RotationUnopenedError } from './client';
import type { KeptPass, RestoredItem } from './kept';
import { MAX_FOLDER_BATCH } from './protocol';
import * as server from './server';

/*
 * What the owner's browser does about moves and renames by an editor of a shared folder: confirms the
 * honest ones, and puts right the ones that would have shut the owner out. The client, the worker's
 * crypto and the server's own functions are the real ones, on Postgres; the editor's requests are sent
 * as someone would who writes their own.
 */

vi.mock('./storage', () => ({
    objectKey: (ws: string, id: string) => `ws/${ws}/${id}`,
    primaryStore: () => ({ createMultipart: async () => 'mp', presignPart: async () => '' }),
}));

type Call = <K extends keyof CryptoRequests>(
    operation: K,
    input: CryptoRequests[K],
) => Promise<CryptoResults[K]>;

const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64url');
const raw = (text: string) => Buffer.from(text, 'base64url');

let owner: Account;
let carol: Account;
let root: Uint8Array<ArrayBuffer>;
let identity: Awaited<ReturnType<typeof createIdentity>>;
let grant: Awaited<ReturnType<typeof createWorkspaceGrant>>;
let mine: Call;
let top: NodeView;
/* The folder Carol may edit, and two in it. */
let shared: NodeView;
let photos: NodeView;
let trips: NodeView;

beforeEach(async () => {
    await resetDatabase();
    owner = await createTestAccount();
    root = crypto.getRandomValues(new Uint8Array(32));
    identity = await createIdentity(root, owner.userId);
    await createTestIdentity(owner.userId, { signingPublicKey: raw(identity.signingPublicKey) });
    await holdOwnWorkspace(owner);
    grant = await createWorkspaceGrant(root, owner.userId, owner.workspaceId, 1);
    carol = await createTestAccount();
    await createTestIdentity(carol.userId);
    mine = await unlocked();
    const { id, seed } = minted('node', owner.workspaceId);
    const [sealed] = await seal([{ id, name: 'My files' }], { id: owner.workspaceId, keyEpoch: 1 });
    top = (await server.createRoot(owner.userId, owner.workspaceId, { ...sealed!, idSeed: seed }))
        .root as NodeView;
    [shared] = (await folders(top, ['Project'])) as [NodeView];
    [photos, trips] = (await folders(shared, ['Photos', 'Trips'])) as [NodeView, NodeView];
    await share(owner, shared, carol, 'editor');
});
afterAll(closeDatabase);

/* A device of the owner's, unlocked, with no key of the tree yet. */
async function unlocked(): Promise<Call> {
    const deviceKey = await createDeviceKey();
    const bundle = await rememberAccountKey(root, deviceKey, {
        userId: owner.userId,
        keyVersion: 1,
        credentialVersion: 1,
        deviceKeyId: crypto.randomUUID(),
    });
    const session = createCryptoSession();
    let id = 0;
    const call = ((operation: string, input: unknown) =>
        session.handle({ id: ++id, operation, input } as Parameters<
            typeof session.handle
        >[0])) as unknown as Call;
    await call('restore', { deviceKey, bundle });
    await call('identityOpen', { userId: owner.userId, identity });
    await call('driveOpenWorkspace', {
        userId: owner.userId,
        workspaceId: owner.workspaceId,
        grant,
    });
    return call;
}
async function seal(
    made: { id: string; name: string; kind?: 'file' | 'folder' }[],
    parent: { id: string; keyEpoch: number },
) {
    const epochs = (await driveRepository.allocateKeyEpochs(owner.workspaceId, made.length))!;
    const { nodes } = await mine('driveCreateNodes', {
        workspaceId: owner.workspaceId,
        nodes: made.map(({ id, name, kind = 'folder' }, at) => ({
            id,
            kind,
            parentId: parent.id,
            parentKeyEpoch: parent.keyEpoch,
            keyEpoch: epochs.from + at,
            metadata: { name, mime: null, size: null, modified: null },
        })),
    });
    return nodes.map(({ id, keyEnvelope, metadataEnvelope, metadataSignature }, at) => ({
        id,
        keyEpoch: epochs.from + at,
        parentKeyEpoch: parent.keyEpoch,
        keyEnvelope,
        metadataEnvelope,
        metadataSignature,
    }));
}
async function folders(parent: NodeView, names: string[]) {
    const out: NodeView[] = [];
    for (let at = 0; at < names.length; at += MAX_FOLDER_BATCH) {
        const batch = names
            .slice(at, at + MAX_FOLDER_BATCH)
            .map((name) => ({ ...minted('node', owner.workspaceId), name }));
        const sealed = await seal(batch, parent);
        const made = sealed.map((each, n) => ({
            ...each,
            idSeed: batch[n]!.seed,
            parentId: parent.id,
        }));
        out.push(
            ...((await server.createFolders(owner.userId, owner.workspaceId, made))
                .nodes as NodeView[]),
        );
    }
    return out;
}
/* A published file of the owner's, its content key really under its own. */
async function file(parent: NodeView, name: string) {
    const ws = owner.workspaceId;
    const [node, version, object] = [
        minted('node', ws),
        minted('version', ws),
        minted('object', ws),
    ];
    const [sealed] = await seal([{ id: node.id, name, kind: 'file' }], parent);
    const prepared = await mine('driveUploadPrepare', {
        workspaceId: ws,
        nodeId: node.id,
        versionId: version.id,
        objectId: object.id,
        keyEpoch: sealed!.keyEpoch,
        plaintextSize: 1234,
    });
    const begun = await server.beginUpload(owner.userId, ws, {
        node: { existing: false, ...sealed!, idSeed: node.seed, parentId: parent.id },
        versionId: version.id,
        versionIdSeed: version.seed,
        objectId: object.id,
        objectIdSeed: object.seed,
        contentKeyEnvelope: prepared.contentKeyEnvelope,
        versionSignature: prepared.versionSignature!,
        contentNonce: prepared.contentNonce,
        contentSuite: 3,
        chunkCount: prepared.chunkCount,
        ciphertextSize: String(prepared.ciphertextSize),
    });
    await driveRepository.startCompleting(ws, begun.upload.id);
    const size = BigInt(prepared.ciphertextSize);
    const done = await driveRepository.finishCompleting(ws, begun.upload.id, size);
    if (done.status !== 'published') throw new Error(done.status);
    return now(node.id);
}

/* ---- What a device of someone with the keys can do, by itself. ---- */

const now = async (id: string): Promise<NodeView> => {
    const [row] = await db.transaction((tx) => driveRepository.selectNodes(tx, [id]));
    const { children } = await server.listChildren(owner.userId, owner.workspaceId, row!.parentId!);
    return children.find((child) => child.id === id) as NodeView;
};
/* The drive's newest change number: what any write takes one of. */
async function workspaceSeq() {
    const { rows } = await db.$client.query<{ change_seq: string }>(
        'select change_seq from workspaces where id = $1',
        [owner.workspaceId],
    );
    return Number(rows[0]!.change_seq);
}
/* The key an item was made with, as everyone who could open it has it. */
async function keyOf(node: Pick<NodeView, 'id'>): Promise<Uint8Array> {
    const { nodeKey } = await mine('driveExportKeys', {
        workspaceId: owner.workspaceId,
        nodeId: node.id,
        version: null,
    });
    return raw(nodeKey);
}
const wrap = async (
    key: Uint8Array,
    node: Pick<NodeView, 'id' | 'keyEpoch'>,
    to: NodeView,
    folderKey?: Uint8Array,
) =>
    b64(
        await wrapNodeKey(key, folderKey ?? (await keyOf(to)), {
            workspaceId: owner.workspaceId,
            nodeId: node.id,
            parentId: to.id,
            parentKeyEpoch: to.keyEpoch,
            keyEpoch: node.keyEpoch,
        }),
    );
/* Carol's move: an honest one, unless she sends something else. */
async function hers(
    node: NodeView,
    to: NodeView,
    sent: { key?: Uint8Array; envelope?: string } = {},
) {
    return server.moveNode(carol.userId, owner.workspaceId, node.id, {
        parentId: to.id,
        parentKeyEpoch: to.keyEpoch,
        keyEpoch: node.keyEpoch,
        keyEnvelope: sent.envelope ?? (await wrap(sent.key ?? (await keyOf(node)), node, to)),
    });
}
const noise = (length = 72) => b64(randomBytes(length));
async function herName(node: NodeView, sent: { name: string; key?: Uint8Array } | 'noise') {
    const row = await now(node.id);
    const context = {
        workspaceId: owner.workspaceId,
        nodeId: node.id,
        metadataVersion: row.metadataVersion + 1,
    };
    const envelope =
        sent === 'noise'
            ? randomBytes(296)
            : Buffer.from(
                  await sealMetadata(
                      { name: sent.name, mime: null, size: null, modified: null },
                      sent.key ?? (await keyOf(node)),
                      context,
                  ),
              );
    await server.renameNode(carol.userId, owner.workspaceId, node.id, {
        metadataVersion: row.metadataVersion,
        keyEpoch: row.keyEpoch,
        metadataEnvelope: b64(envelope),
        metadataSignature: b64(
            signerFor(carol.userId).sign(
                metadataStatement({ ...context, kind: node.kind, metadataEnvelope: envelope }),
            ),
        ),
    });
}

/* ---- The owner's browser. ---- */

type Fault = (request: string, send: () => Promise<unknown>) => Promise<unknown>;
async function browser(
    call?: Call,
    fault: Fault = (_, send) => send(),
    /* As a family folder's client opens: the workspace's view, and no grant of its own. */
    asFamily = false,
    signers = async () => ({}),
) {
    const ws = owner.workspaceId;
    const me = owner.userId;
    const requests: string[] = [];
    const sent: { what: string; input: Record<string, unknown> }[] = [];
    const asked = <T>(what: string, send: () => Promise<unknown>, input: object = {}) => {
        requests.push(what);
        sent.push({ what, input: { ...input } });
        return fault(what, send).catch((error: unknown) => {
            if (error instanceof server.DriveError)
                throw new DriveApiError(error.message, error.code, error.status, error.data);
            throw error;
        }) as Promise<T>;
    };
    const api = {
        // As a server from before looks were served: the walk goes on without one.
        lookAt: async () => {
            throw new DriveApiError('Not found.', 'not-found', 404);
        },
        workspace: async () => ({ ...(await server.getWorkspace(me)), grant }),
        children: (_: string, id: string, after?: string) =>
            asked('children', () => server.listChildren(me, ws, id, after)),
        changes: (_: string, since: number) =>
            asked('changes', () => server.changes(me, ws, since)),
        kept: (_: string, ask: { after?: string; item?: string }) =>
            asked('kept', () => server.kept(me, ws, ask), ask),
        confirmKept: (_: string, items: Parameters<typeof server.confirmKept>[2]) =>
            asked('confirm', () => server.confirmKept(me, ws, items)),
        move: (_: string, id: string, input: Parameters<typeof server.moveNode>[3]) =>
            asked('move', () => server.moveNode(me, ws, id, input), input),
        rename: (_: string, id: string, input: Parameters<typeof server.renameNode>[3]) =>
            asked('rename', () => server.renameNode(me, ws, id, input), input),
        restore: (_: string, id: string, toRoot?: Parameters<typeof server.restoreNode>[3]) =>
            asked('restore', () => server.restoreNode(me, ws, id, toRoot), toRoot),
        trashListing: () => asked('trash', () => server.listTrash(me, ws)),
        startRotation: (_: string, id: string) =>
            asked('start', () => server.startRotation(me, ws, id)),
        rotationWork: (_: string, id: string, after?: string | null) =>
            asked('work', () => server.rotationWork(me, ws, id, after)),
        rotateNodes: (_: string, id: string, nodes: server.RotatedNodeWire[]) =>
            asked('rotate', () => server.rotateNodes(me, ws, id, nodes)),
    } as unknown as DriveApi;
    const rpc = (call ?? (await unlocked())) as unknown as Rpc;
    const client = createDriveClient(rpc, api, {
        signers,
        ...(asFamily ? { view: () => api.workspace() } : {}),
    });
    await client.open(me);
    return { client, requests, sent };
}
type Client = Awaited<ReturnType<typeof browser>>['client'];

/* One pass as the app runs it, a key change in it walked to its end. */
async function pass(
    client: Client,
    more: { from?: string; known?: Map<string, number>; before?: () => Promise<void> } = {},
) {
    const restored: RestoredItem[] = [];
    const done = await client.settleKept(owner.workspaceId, {
        ...(more.from ? { from: more.from } : {}),
        ...(more.known ? { known: more.known } : {}),
        onRestored: (item) => restored.push(item),
        changeKeys: async (node) => {
            await more.before?.();
            return client.changeKeptKeys(node);
        },
    });
    return { ...done, items: restored };
}
/* Everything in `folder`, by path, as a device that never saw any of this opens it: its size for a file. */
async function tree(folder: NodeView, client?: Client): Promise<Record<string, string>> {
    const device = client ?? (await browser()).client;
    const out: Record<string, string> = {};
    const { children } = await device.listFolder(folder.id);
    for (const child of children) {
        const opens = child.openError
            ? 'doesn’t open'
            : child.kind === 'folder'
              ? 'folder'
              : child.content
                ? `${child.content.plaintextSize} bytes`
                : 'doesn’t open';
        out[child.name] = opens;
        if (child.kind === 'folder' && !child.openError)
            for (const [path, what] of Object.entries(await tree(child, device)))
                out[`${child.name}/${path}`] = what;
    }
    return out;
}
const keptNow = async () => {
    const page = await server.kept(owner.userId, owner.workspaceId);
    return page.items.length + page.steps.length;
};
const settled: Omit<KeptPass, 'confirmed' | 'rekeyed' | 'restored'> = {
    left: 0,
    leftAt: new Map(),
    retry: false,
    more: false,
    next: undefined,
};
const changesKept = async () => (await server.changes(owner.userId, owner.workspaceId, 0)).kept;

describe('a version a key change carried as it was', () => {
    test('is opened by no reader on any device, though the file’s key opens it', async () => {
        const doc = await file(shared, 'report.txt');
        const { client: before } = await browser();
        const [was] = (await before.listFolder(shared.id)).children.filter((n) => n.id === doc.id);
        expect(was!.openError).toBeNull();
        await db.$client.query('update file_versions set unopened = true where node_id = $1', [
            doc.id,
        ]);
        // A device that sees the mark served: nothing it reads tries a key on that version.
        const { client } = await browser();
        const [row] = (await client.listFolder(shared.id)).children.filter((n) => n.id === doc.id);
        expect(row!.currentVersion?.unopened).toBe(true);
        await expect(client.exportKeys(row!)).rejects.toThrow('could not be opened');
    });
});

describe('an editor sends a move whose key opens for nobody', () => {
    test('twice, of a folder with files in it: every file opens again, where it is, with new keys', async () => {
        const [album] = await folders(photos, ['Album']);
        const [inner] = await folders(album!, ['Inner']);
        const photo = await file(album!, 'photo.jpg');
        const deep = await file(inner!, 'deep.jpg');
        // What Carol has, and will still have.
        const before = [
            await keyOf(album!),
            await keyOf(inner!),
            await keyOf(photo),
            await keyOf(deep),
        ];
        await hers(album!, trips, { envelope: noise() });
        await hers(album!, trips, { envelope: noise() });
        expect(await tree(trips)).toEqual({ 'Unreadable item': 'doesn’t open' });

        const { client } = await browser();
        const { items, ...done } = await pass(client);
        expect(done).toEqual({ ...settled, confirmed: 0, rekeyed: 1, restored: 1 });
        expect(items).toEqual([
            {
                id: album!.id,
                workspaceId: owner.workspaceId,
                by: carol.userId,
                inside: [top.id, shared.id, trips.id],
            },
        ]);

        const whole = {
            Album: 'folder',
            'Album/Inner': 'folder',
            'Album/Inner/deep.jpg': '1234 bytes',
            'Album/photo.jpg': '1234 bytes',
        };
        expect(await tree(trips)).toEqual(whole);
        expect(await tree(trips, client)).toEqual(whole);
        expect([await keptNow(), await changesKept()]).toEqual([0, false]);

        // Nothing written from now on opens with any key she had.
        const ws = owner.workspaceId;
        for (const was of [album!, inner!, photo, deep]) {
            const row = (
                await client.listFolder(was.parentId === photos.id ? trips.id : was.parentId!)
            ).children.find((each) => each.id === was.id)!;
            expect(row.keyEpoch).toBeGreaterThan(was.keyEpoch);
            for (const key of before) {
                const { id: nodeId, parentId, parentKeyEpoch, keyEpoch, metadataVersion } = row;
                const context = {
                    workspaceId: ws,
                    nodeId,
                    parentId: parentId!,
                    parentKeyEpoch,
                    keyEpoch,
                };
                await expect(openNodeKey(raw(row.keyEnvelope), key, context)).rejects.toThrow();
                await expect(
                    openMetadata(raw(row.metadataEnvelope), key, {
                        workspaceId: ws,
                        nodeId,
                        metadataVersion,
                    }),
                ).rejects.toThrow();
                const version = row.currentVersion;
                if (version)
                    await expect(
                        openVersion(raw(version.contentKeyEnvelope), key, {
                            workspaceId: ws,
                            nodeId,
                            versionId: version.id,
                            objectId: version.objectId,
                            suite: version.contentSuite,
                        }),
                    ).rejects.toThrow();
            }
        }
    });

    test('into a folder that never opened: it comes out to the top, never into one shared with others', async () => {
        const [album] = await folders(photos, ['Album']);
        await file(album!, 'photo.jpg');
        const { id, seed } = minted('node', owner.workspaceId);
        const name = randomBytes(296);
        const statement = {
            workspaceId: owner.workspaceId,
            nodeId: id,
            kind: 'folder' as const,
            metadataVersion: 1,
            metadataEnvelope: name,
        };
        const made = await server.createFolders(carol.userId, owner.workspaceId, [
            {
                id,
                idSeed: seed,
                parentId: shared.id,
                keyEpoch: 900,
                parentKeyEpoch: shared.keyEpoch,
                keyEnvelope: noise(),
                metadataEnvelope: b64(name),
                metadataSignature: b64(signerFor(carol.userId).sign(metadataStatement(statement))),
            },
        ]);
        const shut = made.nodes[0] as NodeView;
        await hers(album!, shut, {
            envelope: await wrap(await keyOf(album!), album!, shut, generateKey()),
        });
        const { client } = await browser();
        expect(await pass(client)).toMatchObject({ restored: 1, rekeyed: 1, left: 0 });
        // Photos, which it was in, is in what Carol may open: only the owner decides it goes back there.
        expect(await tree(photos)).toEqual({});
        expect(await tree(top)).toMatchObject({
            Album: 'folder',
            'Album/photo.jpg': '1234 bytes',
        });
        expect(await keptNow()).toBe(0);
    });

    test('of a folder, and of things in it: all of them come back, with one key change', async () => {
        const [album] = await folders(photos, ['Album']);
        const [a, b] = (await folders(album!, ['A', 'B'])) as [NodeView, NodeView];
        await file(a, 'in a.jpg');
        await hers(a, b, { envelope: noise() });
        await herName(b, 'noise');
        await hers(album!, trips, { envelope: noise() });
        const { client, requests } = await browser();
        const { items, ...done } = await pass(client);
        expect(done).toMatchObject({ restored: 3, rekeyed: 1, left: 0, more: false });
        expect(new Set(items.map(({ id }) => id))).toEqual(new Set([album!.id, a.id, b.id]));
        expect(requests.filter((what) => what === 'start')).toHaveLength(1);
        expect(await tree(trips)).toEqual({
            Album: 'folder',
            'Album/B': 'folder',
            'Album/B/A': 'folder',
            'Album/B/A/in a.jpg': '1234 bytes',
        });
        expect(await keptNow()).toBe(0);
    });
});

describe('an editor puts another key in the place of the right one', () => {
    test('and another device writes under it meanwhile: both that and what was there open', async () => {
        const [album] = await folders(photos, ['Album']);
        await file(album!, 'before.jpg');
        const other = generateKey();
        await hers(album!, trips, { key: other });
        const { client } = await browser();
        // A phone that opened the drive in between, offline since, sends what it made under her key
        // after the right one is back: the epoch is the same, so the server takes it.
        const late = async () => {
            const { id, seed } = minted('node', owner.workspaceId);
            const [sealed] = await seal([{ id, name: 'From the phone' }], album!);
            const node = { id, keyEpoch: sealed!.keyEpoch };
            const key = await keyOf({ id });
            const keyEnvelope = await wrap(key, node, album!, other);
            await server.createFolders(owner.userId, owner.workspaceId, [
                { ...sealed!, keyEnvelope, idSeed: seed, parentId: album!.id },
            ]);
        };
        expect(await pass(client, { before: late })).toMatchObject({
            restored: 1,
            rekeyed: 1,
            left: 0,
        });
        expect(await tree(trips)).toEqual({
            Album: 'folder',
            'Album/From the phone': 'folder',
            'Album/before.jpg': '1234 bytes',
        });
        expect(await keptNow()).toBe(0);
    });

    test('and renames it and saves a version under it: the key change opens each with its own', async () => {
        const doc = await file(photos, 'report.txt');
        const other = generateKey();
        await hers(doc, trips, { key: other });
        await herName(doc, { name: 'report, hers.txt', key: other });
        // Her version, its content key under her key for the file.
        const ws = owner.workspaceId;
        const [version, object] = [minted('version', ws), minted('object', ws)];
        const context = {
            workspaceId: ws,
            nodeId: doc.id,
            versionId: version.id,
            objectId: object.id,
            suite: 3,
        };
        const record = { contentKey: generateKey(), plaintextSize: 77, thumbnailBytes: 0 };
        const envelope = Buffer.from(await sealVersion(record, other, context));
        const size = 1024 + 16;
        const begun = await signed.beginUpload({
            workspaceId: ws,
            userId: carol.userId,
            node: {
                existing: true,
                id: doc.id,
                keyEpoch: doc.keyEpoch,
                expectedVersionId: doc.currentVersion!.id,
            },
            version: { id: version.id, contentKeyEnvelope: envelope },
            object: {
                id: object.id,
                objectKey: `ws/${ws}/${object.id}`,
                contentSuite: 3,
                chunkSize: 8 * 1024 * 1024,
                chunkCount: 1,
                contentNonce: randomBytes(16),
                ciphertextSize: BigInt(size),
            },
            multipartId: 'mp',
            expiresAt: new Date(Date.now() + 3600_000),
        });
        if (begun.status !== 'ok') throw new Error(begun.status);
        await driveRepository.startCompleting(ws, begun.uploadId);
        await driveRepository.finishCompleting(ws, begun.uploadId, BigInt(size));

        // As the key change of the folder finds it, with nothing put right first.
        const { client } = await browser();
        const [row] = (await client.listFolder(shared.id)).children.filter(
            (n) => n.id === trips.id,
        );
        expect(await client.rotate(row!)).toMatchObject({ rotated: 2 });
        expect(await tree(trips)).toEqual({ 'report, hers.txt': '77 bytes' });
        const { client: later } = await browser();
        const [now_] = (await later.listFolder(trips.id)).children;
        const versions = await server.listVersions(owner.userId, ws, doc.id);
        expect(versions.versions).toHaveLength(2);
        const key = raw((await later.exportKeys(now_!)).nodeKey);
        for (const each of versions.versions)
            await openVersion(raw(each.contentKeyEnvelope), key, {
                ...context,
                versionId: each.id,
                objectId: each.objectId,
            });
    });

    test('and a browser that had opened it with her key goes on with the right one', async () => {
        const [album] = await folders(photos, ['Album']);
        await file(album!, 'photo.jpg');
        await hers(album!, trips, { key: generateKey() });
        const { client } = await browser();
        expect(await tree(trips, client)).toEqual({ 'Unreadable item': 'doesn’t open' });
        // The right key is back, and the new ones wait for another key change.
        const { restored } = await client.settleKept(owner.workspaceId, {
            changeKeys: async () => 'busy',
        });
        expect(restored).toBe(1);
        const whole = { Album: 'folder', 'Album/photo.jpg': '1234 bytes' };
        expect(await tree(trips, client)).toEqual(whole);
    });

    test('and another tab still has her key: what it sends is caught, and all of it opens', async () => {
        const [album] = await folders(photos, ['Album']);
        await file(album!, 'photo.jpg');
        await hers(album!, trips, { key: generateKey() });
        const [first, second] = [await browser(), await browser()];
        await second.client.listFolder(trips.id);
        // The first tab puts the right key back, and stops there.
        await first.client.settleKept(owner.workspaceId, { changeKeys: async () => 'busy' });
        // The second still holds hers for the folder, and moves it.
        const row = (await second.client.listFolder(trips.id)).children[0]!;
        await second.client.move(row, (await second.client.listFolder(shared.id)).folder);
        expect(second.sent.find(({ what }) => what === 'move')!.input).not.toHaveProperty(
            'changeSeq',
        );
        expect(await pass(second.client)).toMatchObject({ restored: 1, rekeyed: 1, left: 0 });
        const whole = { Album: 'folder', 'Album/photo.jpg': '1234 bytes' };
        expect(await tree(shared)).toMatchObject(whole);
        expect(await tree(shared, second.client)).toMatchObject(whole);
        expect(await keptNow()).toBe(0);
    });

    test('and back again: the item gets new keys, and nobody is told anything', async () => {
        const [album] = await folders(photos, ['Album']);
        await file(album!, 'photo.jpg');
        const right = await keyOf(album!);
        await hers(album!, trips, { key: generateKey() });
        await hers(album!, trips, { key: right });
        const { client, requests } = await browser();
        const { items, ...done } = await pass(client);
        expect(done).toEqual({ ...settled, confirmed: 0, rekeyed: 1, restored: 0 });
        expect(items).toEqual([]);
        expect(requests).not.toContain('move');
        expect((await now(album!.id)).keyEpoch).toBeGreaterThan(album!.keyEpoch);
    });

    test('and holds up a key change of the folder above, which then finishes with it', async () => {
        const [album] = await folders(photos, ['Album']);
        await file(album!, 'before.jpg');
        await hers(album!, trips, { key: generateKey() });
        await herName(album!, 'noise');
        const { client } = await browser();
        const [row] = (await client.listFolder(shared.id)).children.filter(
            (n) => n.id === trips.id,
        );
        // A name that opens for nobody: the pass puts that right, the key change can't.
        const stopped = await client.rotate(row!).catch((error: unknown) => error);
        expect((stopped as RotationUnopenedError).items).toEqual([
            { id: album!.id, parentId: trips.id, what: 'name' },
        ]);
        expect(await pass(client)).toMatchObject({ restored: 1, rekeyed: 1, left: 0 });
        expect((await server.getWorkspace(owner.userId)).rotation).toBeNull();
        expect(await tree(trips)).toEqual({ Album: 'folder', 'Album/before.jpg': '1234 bytes' });
        expect(await keptNow()).toBe(0);
    });

    test.each([
        ['nothing is kept', false, 'RotationUnopenedError'],
        ['something is', true, 'DriveApiError'],
    ])(
        'kept keys out of reach as a key change ends, and the feed says %s',
        async (_, waits, name) => {
            // Planted by Carol, and never to be opened by anyone.
            await hers(photos, trips, { envelope: noise() });
            if (!waits)
                await server.confirmKept(owner.userId, owner.workspaceId, [
                    {
                        id: photos.id,
                        changeSeq: (await now(photos.id)).changeSeq!,
                        everyKeptKeyIsThePresentOne: true,
                    },
                ]);
            const { client } = await browser(undefined, async (what, send) => {
                if (what === 'kept') throw new DriveApiError('Try later.', 'unavailable', 503);
                return send();
            });
            await client.changesSince(owner.workspaceId, 0);
            const [row] = (await client.listFolder(shared.id)).children.filter(
                (n) => n.id === trips.id,
            );
            // Said to be beyond help only where no kept key could have opened it.
            await expect(client.rotate(row!)).rejects.toMatchObject({ name });
        },
    );

    test('what a look found still opens it after a later look that was told less', async () => {
        const [album] = await folders(photos, ['Album']);
        await file(album!, 'before.jpg');
        await hers(album!, trips, { key: generateKey() });
        const call = await unlocked();
        // Nothing kept is served from here on: the keys found by then are all there are.
        const { client } = await browser(call, async (what, send) =>
            what === 'kept'
                ? { items: [], above: [], steps: [], cut: false, nextCursor: null }
                : send(),
        );
        const workspaceId = owner.workspaceId;
        const { items, ...page } = await server.kept(owner.userId, workspaceId);
        await call('driveJudgeKept', { workspaceId, page: { ...page, items } });
        const less = items.map((item) => ({ ...item, keys: [], names: [] }));
        await call('driveJudgeKept', { workspaceId, page: { ...page, items: less } });
        const [row] = (await client.listFolder(shared.id)).children.filter(
            (n) => n.id === trips.id,
        );
        expect(await client.rotate(row!)).toMatchObject({ rotated: 3 });
        expect(await tree(trips)).toEqual({ Album: 'folder', 'Album/before.jpg': '1234 bytes' });
    });

    test('a key change finds what is in it under either key, with no look at it before', async () => {
        const [album] = await folders(photos, ['Album']);
        await file(album!, 'before.jpg');
        const other = generateKey();
        await hers(album!, trips, { key: other });
        const { client } = await browser();
        const [row] = (await client.listFolder(shared.id)).children.filter(
            (n) => n.id === trips.id,
        );
        expect(await client.rotate(row!)).toMatchObject({ rotated: 3 });
        expect(await tree(trips)).toEqual({ Album: 'folder', 'Album/before.jpg': '1234 bytes' });
        expect(await keptNow()).toBe(0);
    });
});

/*
 * The owner's own Android 1.15.1, walking a key change, moves an item it holds a new key for that the
 * server never took: the move wraps that key under the item's old epoch, and the batch it was for is
 * refused (stale). Nothing but this phone ever had that key. The key it replaced is kept, as every
 * move's is that names no change number, and the owner's device puts it back.
 */
describe('the owner’s phone moves an item under a key the server never took', () => {
    for (const how of ['a move', 'a restore to the top folder'] as const)
        test(`after ${how}, the item opens again with all in it`, async () => {
            const [album] = await folders(photos, ['Album']);
            await file(album!, 'photo.jpg');
            const staged = generateKey();
            if (how === 'a move')
                await server.moveNode(owner.userId, owner.workspaceId, album!.id, {
                    parentId: trips.id,
                    parentKeyEpoch: trips.keyEpoch,
                    keyEpoch: album!.keyEpoch,
                    keyEnvelope: await wrap(staged, album!, trips),
                });
            else {
                for (const id of [album!.id, photos.id])
                    await server.trashNode(owner.userId, owner.workspaceId, id);
                await server.restoreNode(owner.userId, owner.workspaceId, album!.id, {
                    parentKeyEpoch: top.keyEpoch,
                    keyEpoch: album!.keyEpoch,
                    keyEnvelope: await wrap(staged, album!, top),
                });
            }
            const where = how === 'a move' ? trips : top;
            // As every other device has it: the name and the file under the old key don't open with this one.
            expect(Object.values(await tree(where))).toContain('doesn’t open');
            const { client } = await browser();
            expect(await pass(client)).toMatchObject({ restored: 1, rekeyed: 1, left: 0 });
            expect(await tree(where)).toMatchObject({
                Album: 'folder',
                'Album/photo.jpg': '1234 bytes',
            });
            expect(await keptNow()).toBe(0);
        });
});

describe('in a family folder’s client, whose key changes others may be walking', () => {
    test('a broken item gets its keys; while another change runs it is left for later, with the rest done', async () => {
        const [a, b] = (await folders(photos, ['A', 'B'])) as [NodeView, NodeView];
        await hers(a, trips, { envelope: noise() });
        const { client } = await browser(undefined, undefined, true);
        expect(await pass(client)).toMatchObject({ restored: 1, rekeyed: 1, left: 0 });

        await hers(b, trips, { envelope: noise() });
        await server.startRotation(owner.userId, owner.workspaceId, photos.id);
        const held = await pass(client);
        // Its key is back at once; nothing is remembered against it, since it isn't what is in the way.
        expect(held).toMatchObject({ restored: 1, rekeyed: 0, left: 1, more: false });
        expect(held.leftAt.size).toBe(0);
        expect(await tree(trips)).toEqual({ A: 'folder', B: 'folder' });
    });

    test('an item whose keys are refused is left, and the next one isn’t', async () => {
        const made = (await folders(photos, ['A', 'B'])).sort((x, y) => (x.id < y.id ? -1 : 1));
        for (const item of made) await hers(item, trips, { envelope: noise() });
        let starts = 0;
        const { client } = await browser(
            undefined,
            async (what, send) => {
                if (what === 'start' && ++starts === 1)
                    throw new DriveApiError('Not this one.', 'forbidden', 403);
                return send();
            },
            true,
        );
        expect(await pass(client)).toMatchObject({ restored: 2, rekeyed: 1, left: 1 });
    });
});

describe('a name an editor wrote over', () => {
    test('with noise goes back, with no key change, and whose it was is told', async () => {
        const [album] = await folders(photos, ['Album']);
        await hers(album!, trips);
        await herName(album!, 'noise');
        const { client, requests } = await browser();
        const { items, ...done } = await pass(client);
        expect(done).toEqual({ ...settled, confirmed: 1, rekeyed: 0, restored: 1 });
        expect(items).toEqual([
            {
                id: album!.id,
                workspaceId: owner.workspaceId,
                by: carol.userId,
                inside: [top.id, shared.id, trips.id],
            },
        ]);
        expect(requests).not.toContain('start');
        expect(await tree(trips)).toEqual({ Album: 'folder' });
        expect(await keptNow()).toBe(0);
    });

    test('waits while whom the owner trusts doesn’t load: put back then, it would carry a warning for good', async () => {
        await herName(photos, 'noise');
        let reachable = true;
        const { client, requests, sent } = await browser(undefined, undefined, false, async () => {
            if (!reachable) throw new Error('Try again.');
            return {};
        });
        reachable = false;
        expect(await pass(client)).toMatchObject({ restored: 0, left: 1, retry: true });
        expect(requests).not.toContain('rename');
        reachable = true;
        expect(await pass(client)).toMatchObject({ restored: 1, left: 0 });
        expect(sent.filter(({ what }) => what === 'rename')).toHaveLength(1);
        const { children } = await (await browser()).client.listFolder(shared.id);
        const back = children.find(({ id }) => id === photos.id)!;
        expect([back.name, back.integrity]).toMatchObject(['Photos', { metadata: 'verified' }]);
    });

    test('with another name is hers to give: it stays, and is confirmed', async () => {
        await herName(photos, { name: 'Pictures' });
        const { client } = await browser();
        expect(await pass(client)).toMatchObject({ confirmed: 1, restored: 0 });
        expect(await tree(shared)).toEqual({ Pictures: 'folder', Trips: 'folder' });
    });
});

describe('an item that changes while it is looked at', () => {
    test('as its key goes back is read again, and gets it at its new number', async () => {
        await hers(photos, trips, { envelope: noise() });
        let moves = 0;
        const { client } = await browser(undefined, async (what, send) => {
            if (what === 'move' && moves++ === 0) await hers(photos, shared, { envelope: noise() });
            return send();
        });
        expect(await pass(client)).toMatchObject({ restored: 1, rekeyed: 1, left: 0 });
        expect(moves).toBe(2);
        expect(await tree(shared)).toEqual({ Photos: 'folder', Trips: 'folder' });
    });

    test('is read again and confirmed; one that keeps changing is left for the next pass', async () => {
        const [album] = await folders(photos, ['Album']);
        await hers(album!, trips);
        let renames = 0;
        let until = 2;
        const { client, requests } = await browser(undefined, async (what, send) => {
            if (what === 'confirm' && renames < until)
                await herName(album!, { name: `Album ${++renames}` });
            return send();
        });
        expect(await pass(client)).toMatchObject({ confirmed: 1 });
        expect(requests.filter((what) => what === 'kept')).toHaveLength(3);
        await hers(album!, photos);
        until = Infinity;
        expect(await pass(client)).toMatchObject({ confirmed: 0, more: false });
        expect(requests.filter((what) => what === 'kept')).toHaveLength(6);
        expect(await changesKept()).toBe(true);
    });
});

/* Every request that changes something, lost on its way there or on its way back. */
describe('a repair broken off', () => {
    const writes = ['move', 'rename', 'start', 'rotate', 'work', 'confirm'];
    test.each(['there', 'back'])(
        'at any request, lost on the way %s, is finished by another device',
        async (way) => {
            for (let nth = 1; ; nth++) {
                const [album] = await folders(photos, [`Album ${String(nth)}`]);
                await file(album!, 'photo.jpg');
                await hers(album!, trips, { key: generateKey() });
                await hers(album!, trips, { envelope: noise() });
                await herName(album!, 'noise');
                let count = 0;
                let lost: string | null = null;
                const { client } = await browser(undefined, async (what, send) => {
                    if (lost) throw new TypeError('Failed to fetch');
                    if (writes.includes(what) && ++count === nth) {
                        lost = what;
                        if (way === 'back') await send();
                        throw new TypeError('Failed to fetch');
                    }
                    return send();
                });
                const first = await pass(client).catch((error: unknown) => error);
                if (!lost) {
                    // Through without meeting the fault: every request before this one was lost once.
                    expect(first).toMatchObject({ restored: 1, rekeyed: 1 });
                    expect(nth).toBeGreaterThan(5);
                    return;
                }
                expect(first).toBeInstanceOf(TypeError);

                // Another device: what was left running is finished, then what is left to settle.
                const { client: next } = await browser();
                if (next.pendingRotation()) await next.resumeRotation();
                expect(await pass(next)).toMatchObject({ left: 0, more: false });
                expect(await tree(trips, next), `${String(lost)} lost`).toMatchObject({
                    [`Album ${String(nth)}`]: 'folder',
                    [`Album ${String(nth)}/photo.jpg`]: '1234 bytes',
                });
                expect(await keptNow(), `${String(lost)} lost`).toBe(0);
                expect((await server.getWorkspace(owner.userId)).rotation).toBeNull();
                expect((await now(album!.id)).keyEpoch).toBeGreaterThan(album!.keyEpoch);
            }
        },
        120_000,
    );
});

describe('what the owner’s own browser sends', () => {
    const named = (sent: { what: string; input: Record<string, unknown> }[], what: string) =>
        sent
            .filter((each) => each.what === what)
            .map(({ input }) => [input.changeSeq, input.sameKey]);

    test('names the item it moves and renames as it saw it, and leaves nothing kept', async () => {
        const { client, sent } = await browser();
        const { children } = await client.listFolder(shared.id);
        const [a, b] = ['Photos', 'Trips'].map((name) => children.find((n) => n.name === name)!);
        const moved = await client.move(a!, b!);
        const renamed = await client.rename(moved, 'Pictures');
        expect(named(sent, 'move')).toEqual([[a!.changeSeq, true]]);
        expect(named(sent, 'rename')).toEqual([[moved.changeSeq, undefined]]);
        expect(renamed.name).toBe('Pictures');
        expect(await changesKept()).toBe(false);
    });

    test('goes again, at its new number, for an item renamed since it was listed', async () => {
        const { client, sent } = await browser();
        const { children } = await client.listFolder(shared.id);
        const [a, b] = ['Photos', 'Trips'].map((name) => children.find((n) => n.name === name)!);
        await herName(photos, { name: 'Pictures' });
        expect((await client.move(a!, b!)).name).toBe('Pictures');
        const [first, second] = named(sent, 'move');
        expect(second![0]).toBeGreaterThan(first![0] as number);
    });

    test('names nothing for a key it opened before someone put another in its place', async () => {
        const { client, sent } = await browser();
        await client.listFolder(photos.id);
        await hers(photos, shared, { key: generateKey() });
        // The row is as it is now; the key this browser holds is the one from before.
        const row = (await client.listFolder(shared.id)).children.find((n) => n.id === photos.id)!;
        const to = (await client.listFolder(trips.id)).folder;
        await client.move(row, to);
        expect(named(sent, 'move')).toEqual([[undefined, undefined]]);
        // So what it replaced was kept, and the pass finds that there were two.
        expect(await pass(client)).toMatchObject({ rekeyed: 1 });
    });

    test('puts a key back by naming the number and never that it is the same key', async () => {
        await hers(photos, trips, { envelope: noise() });
        const { changeSeq } = await now(photos.id);
        const { client, sent } = await browser();
        await pass(client);
        expect(named(sent, 'move')).toEqual([[changeSeq, undefined]]);
    });

    test('restores to the top folder in the same way', async () => {
        const [album] = await folders(photos, ['Album']);
        for (const id of [album!.id, photos.id])
            await server.trashNode(owner.userId, owner.workspaceId, id);
        const { client, sent } = await browser();
        const { folder } = await client.listFolder(top.id);
        const item = (await client.listTrash()).find(({ node }) => node.id === album!.id)!.node;
        expect((await client.restore(item, folder)).name).toBe('Album');
        expect(named(sent, 'restore')).toEqual([[item.changeSeq, true]]);
        expect(await changesKept()).toBe(false);
    });
});

describe('many at once', () => {
    /*
     * Carol's honest moves, made as cheaply as what is asserted allows: keys and names sealed here
     * rather than through the owner's worker, and the moves sent a few at a time. Only the pass is
     * the client's, and it is counted, never timed. Two pages and part of a third, or at night
     * (long-tests.yml) all that one pass may read, 10 pages.
     */
    const MOVES = process.env.LONG_TESTS === '1' ? 2000 : 450;
    const PAGES = Math.ceil(MOVES / 200);
    test(`${MOVES} honest moves are confirmed in one pass that reads ${PAGES} pages and writes nothing else`, async () => {
        const ws = owner.workspaceId;
        const [photosKey, tripsKey] = [await keyOf(photos), await keyOf(trips)];
        const items: (NodeView & { key: Uint8Array })[] = [];
        for (let at = 0; at < MOVES; at += MAX_FOLDER_BATCH) {
            const count = Math.min(MAX_FOLDER_BATCH, MOVES - at);
            const epochs = (await driveRepository.allocateKeyEpochs(ws, count))!;
            const batch = await Promise.all(
                Array.from({ length: count }, async (_, n) => {
                    const node = { id: minted('node', ws).id, keyEpoch: epochs.from + n };
                    const key = generateKey();
                    const metadataEnvelope = await sealMetadata(
                        { name: `Item ${at + n}`, mime: null, size: null, modified: null },
                        key,
                        { workspaceId: ws, nodeId: node.id, metadataVersion: 1 },
                    );
                    return { ...node, key, metadataEnvelope };
                }),
            );
            const made = await signed.createFolders({
                workspaceId: ws,
                userId: carol.userId,
                folders: await Promise.all(
                    batch.map(async ({ id, keyEpoch, key, metadataEnvelope }) => ({
                        id,
                        parentId: photos.id,
                        envelopes: {
                            keyEpoch,
                            parentKeyEpoch: photos.keyEpoch,
                            keyEnvelope: raw(await wrap(key, { id, keyEpoch }, photos, photosKey)),
                            metadataEnvelope: Buffer.from(metadataEnvelope),
                        },
                    })),
                ),
            });
            if (made.status !== 'created') throw new Error(made.status);
            for (const [n, node] of made.nodes.entries())
                items.push({ ...(node as unknown as NodeView), key: batch[n]!.key });
        }
        for (let at = 0; at < items.length; at += 8)
            await Promise.all(
                items.slice(at, at + 8).map(async (item) =>
                    hers(item, trips, {
                        envelope: await wrap(item.key, item, trips, tripsKey),
                    }),
                ),
            );
        const before = await workspaceSeq();
        const { client, requests } = await browser();
        requests.length = 0;
        const done = await pass(client);
        expect(done).toEqual({ ...settled, confirmed: MOVES, rekeyed: 0, restored: 0, items: [] });
        // A page of 200 at a time: as many reads as confirms, and the last read says there is no more.
        expect(requests.filter((what) => what === 'kept')).toHaveLength(PAGES);
        expect(requests.filter((what) => what === 'confirm')).toHaveLength(PAGES);
        expect(requests).toHaveLength(2 * PAGES);
        // Nothing in the drive changed: no item, no folder, no number taken.
        expect(await workspaceSeq()).toBe(before);
        expect(await changesKept()).toBe(false);
    }, 300_000);

    test('a bounded number get new keys in one pass, and passes go on until none is left', async () => {
        const items = await folders(
            photos,
            Array.from({ length: 30 }, (_, at) => `Item ${String(at)}`),
        );
        for (const item of items) await hers(item, trips, { envelope: noise() });
        const { client } = await browser();
        const first = await pass(client);
        // All have their keys back at once; the new ones take longer.
        expect(first).toMatchObject({ restored: 30, rekeyed: 25, more: true });
        expect(Object.values(await tree(trips)).filter((what) => what === 'folder')).toHaveLength(
            30,
        );
        expect(await pass(client, { from: first.next! })).toMatchObject({
            restored: 0,
            rekeyed: 5,
            more: false,
        });
        expect(await keptNow()).toBe(0);
    }, 60_000);

    test('one that fails for a reason of its own is left, and what comes after it isn’t', async () => {
        const made = (await folders(photos, ['A', 'B', 'C'])).sort((a, b) =>
            a.id < b.id ? -1 : 1,
        );
        for (const item of made) await hers(item, trips, { envelope: noise() });
        const bad = made[0]!.id;
        let moves = 0;
        const { client, requests } = await browser(undefined, async (what, send) => {
            if (what === 'move' && ++moves === 1)
                throw new DriveApiError('Nested too deep.', 'too-deep', 409);
            return send();
        });
        const first = await pass(client);
        expect(first).toMatchObject({ restored: 2, rekeyed: 2, left: 1, retry: false });
        expect([...first.leftAt.keys()]).toEqual([bad]);
        // Remembered: nothing about it is tried again until it, or a folder above it, changes.
        requests.length = 0;
        expect(await pass(client, { known: first.leftAt })).toMatchObject({ restored: 0, left: 1 });
        expect(requests).toEqual(['kept']);
        const { client: well } = await browser();
        await hers(made[0]!, shared, { envelope: noise() });
        expect(await pass(well, { known: first.leftAt })).toMatchObject({ restored: 1, left: 0 });
    });

    test.each(['a key change running', 'the worker'])(
        'one refused by %s is remembered by nothing, and put right at the next look',
        async (by) => {
            await hers(photos, trips, { envelope: noise() });
            let passing = true;
            const call = await unlocked();
            const refusing = (async (operation: string, input: unknown) => {
                if (passing && by === 'the worker' && operation === 'driveRewrapNode')
                    throw new CryptoError('Open the containing folder first.');
                return call(operation as never, input as never);
            }) as unknown as Call;
            const { client } = await browser(refusing, async (what, send) => {
                if (passing && by !== 'the worker' && what === 'move')
                    throw new DriveApiError('Try again in a moment.', 'rotating', 409);
                return send();
            });
            const first = await pass(client);
            expect(first).toMatchObject({ restored: 0, left: 1, retry: true, more: false });
            // It is over, and nothing in the drive changed.
            passing = false;
            expect(await pass(client, { known: first.leftAt })).toMatchObject({
                restored: 1,
                rekeyed: 1,
                left: 0,
                retry: false,
            });
            expect(await tree(trips)).toMatchObject({ Photos: 'folder' });
        },
    );

    test('a server in trouble is no fault of the item’s: the pass ends, and nothing is remembered', async () => {
        await hers(photos, trips, { envelope: noise() });
        const { client } = await browser(undefined, async (what, send) => {
            if (what === 'move') throw new DriveApiError('Try later.', 'unavailable', 503);
            return send();
        });
        await expect(pass(client)).rejects.toMatchObject({ status: 503 });
    });

    test('a page that can’t be judged decides nothing, and isn’t asked for again', async () => {
        await hers(photos, trips);
        const twice = async (what: string, send: () => Promise<unknown>) => {
            const answer = (await send()) as { items: unknown[] };
            return what === 'kept'
                ? { ...answer, items: [...answer.items, ...answer.items] }
                : answer;
        };
        const { client, requests } = await browser(undefined, twice);
        requests.length = 0;
        expect(await pass(client)).toMatchObject({ confirmed: 0, left: 1, more: false });
        expect(requests).toEqual(['kept']);
        expect(await changesKept()).toBe(true);
    });

    test('what can’t be put right is left, costs no write, and holds nothing else up', async () => {
        const [a, b] = (await folders(photos, ['A', 'B'])) as [NodeView, NodeView];
        // In the Trash, it waits for whoever takes it out.
        await hers(a, trips, { envelope: noise() });
        await server.trashNode(owner.userId, owner.workspaceId, a.id);
        await hers(b, trips);
        const { client, requests } = await browser();
        expect(await pass(client)).toMatchObject({ confirmed: 1, left: 1, more: false });
        expect(await pass(client)).toMatchObject({ confirmed: 0, left: 1, more: false });
        expect(requests).not.toContain('move');
        await server.restoreNode(owner.userId, owner.workspaceId, a.id);
        expect(await pass(client)).toMatchObject({ restored: 1, rekeyed: 1, left: 0 });
    });
});
