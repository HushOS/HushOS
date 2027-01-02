import {
    createCryptoSession,
    type CryptoRequests,
    type CryptoResults,
    type PastKey,
} from '@hushos/crypto';
import { createDeviceKey, rememberAccountKey } from '@hushos/crypto/device';
import {
    chunkCount,
    chunkRange,
    contentLength,
    encryptChunk,
    openVersion,
    sealVersion,
} from '@hushos/crypto/drive';
import { createIdentity } from '@hushos/crypto/identity';
import { ITEM_CHANGED, KEY_UNOPENED } from '@hushos/crypto/protocol';
import { driveRepository } from '@hushos/db';
import { afterAll, afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { createWorkspaceGrant } from '../../crypto/src/drive/workspace';
import { db } from '../../db/src/client';
import { versionStatement } from '../../db/src/signatures';
import {
    closeDatabase,
    createTestAccount,
    createTestIdentity,
    holdOwnWorkspace,
    resetDatabase,
} from '../../db/test/helpers';
import { minted, type Account } from '../test/fixtures';
import { DriveApiError, type DriveApi, type NodeView } from './api';
import {
    createDriveClient,
    versionEnvelopeOf,
    versionsOfWork,
    type DriveNode,
    type Rpc,
} from './client';
import { createDownloadManager } from './downloads';
import { createReach } from './reach';
import { MAX_FOLDER_BATCH } from './protocol';
import { checkedAsShown, fromRowNow } from './row-now';
import * as server from './server';

/*
 * A row drawn before a key change got to its item, in the browser that walks the change: the worker
 * holds the item's new key, and the row has everything sealed under the old one. What is read from it
 * is read from the row as it is now, and what is written from it is never sealed under one key and
 * kept as the other's, which would be lost. The client, the worker's crypto and the server's own
 * functions are the real ones, on Postgres; only the store is in memory.
 */

vi.mock('./storage', () => ({
    objectKey: (ws: string, id: string) => `ws/${ws}/${id}`,
    primaryStore: () => ({
        createMultipart: async () => 'mp',
        abortMultipart: async () => {},
        presignPart: async () => '',
    }),
}));

type Call = <K extends keyof CryptoRequests>(
    operation: K,
    input: CryptoRequests[K],
) => Promise<CryptoResults[K]>;

const raw = (text: string) => Buffer.from(text, 'base64url');

let owner: Account;
let root: Uint8Array<ArrayBuffer>;
let identity: Awaited<ReturnType<typeof createIdentity>>;
let grant: Awaited<ReturnType<typeof createWorkspaceGrant>>;
let mine: Call;
let top: NodeView;
let photos: NodeView;
/* What the store holds, by object. */
const store = new Map<string, Uint8Array>();
let zipped: string[];
/* The people this person trusts besides themselves: none, unless a test says. */
let trusted: Record<string, { current: string; retired: string[] }>;

beforeEach(async () => {
    await resetDatabase();
    store.clear();
    zipped = [];
    trusted = {};
    owner = await createTestAccount();
    root = crypto.getRandomValues(new Uint8Array(32));
    identity = await createIdentity(root, owner.userId);
    await createTestIdentity(owner.userId, { signingPublicKey: raw(identity.signingPublicKey) });
    await holdOwnWorkspace(owner);
    grant = await createWorkspaceGrant(root, owner.userId, owner.workspaceId, 1);
    mine = await unlocked();
    const { id, seed } = minted('node', owner.workspaceId);
    const [sealed] = await seal([{ id, name: 'My files' }], { id: owner.workspaceId, keyEpoch: 1 });
    top = (await server.createRoot(owner.userId, owner.workspaceId, { ...sealed!, idSeed: seed }))
        .root as NodeView;
    [photos] = (await folders(top, ['Photos'])) as [NodeView];
    vi.stubGlobal('fetch', async (url: string, init: { headers: { Range: string } }) => {
        const [from, to] = init.headers.Range.replace('bytes=', '').split('-').map(Number);
        const bytes = store.get(url.split('/').at(-1)!)!.slice(from, to! + 1);
        return new Response(bytes, { status: 206 });
    });
});
afterEach(() => vi.unstubAllGlobals());
afterAll(closeDatabase);

/* The worker of someone who has unlocked, with no key of anything yet. */
async function session(secret: typeof root, userId: string, theirs: typeof identity) {
    const deviceKey = await createDeviceKey();
    const bundle = await rememberAccountKey(secret, deviceKey, {
        userId,
        keyVersion: 1,
        credentialVersion: 1,
        deviceKeyId: crypto.randomUUID(),
    });
    const worker = createCryptoSession();
    let id = 0;
    const call = ((operation: string, input: unknown) =>
        worker.handle({ id: ++id, operation, input } as Parameters<
            typeof worker.handle
        >[0])) as unknown as Call;
    await call('restore', { deviceKey, bundle });
    await call('identityOpen', { userId, identity: theirs });
    return call;
}
async function unlocked() {
    const call = await session(root, owner.userId, identity);
    const { userId, workspaceId } = owner;
    await call('driveOpenWorkspace', { userId, workspaceId, grant });
    return call;
}
async function seal(
    made: { id: string; name: string; kind?: 'file' | 'folder' }[],
    parent: { id: string; keyEpoch: number },
    call = mine,
) {
    const epochs = (await driveRepository.allocateKeyEpochs(owner.workspaceId, made.length))!;
    const { nodes } = await call('driveCreateNodes', {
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
async function folders(parent: NodeView, names: string[], call = mine) {
    const out: NodeView[] = [];
    for (let at = 0; at < names.length; at += MAX_FOLDER_BATCH) {
        const batch = names
            .slice(at, at + MAX_FOLDER_BATCH)
            .map((name) => ({ ...minted('node', owner.workspaceId), name }));
        const sealed = await seal(batch, parent, call);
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
/* A file of the owner's holding `text`, encrypted into the store; or a new version of one. */
async function file(parent: NodeView, name: string, text: string, onto?: NodeView) {
    const ws = owner.workspaceId;
    const [made, version, object] = [
        minted('node', ws),
        minted('version', ws),
        minted('object', ws),
    ];
    const id = onto?.id ?? made.id;
    const [sealed] = onto ? [] : await seal([{ id, name, kind: 'file' }], parent);
    const keyEpoch = onto?.keyEpoch ?? sealed!.keyEpoch;
    const plaintext = new TextEncoder().encode(text);
    const size = plaintext.byteLength;
    const prepared = await mine('driveUploadPrepare', {
        workspaceId: ws,
        nodeId: id,
        versionId: version.id,
        objectId: object.id,
        keyEpoch,
        plaintextSize: size,
    });
    const begun = await server.beginUpload(owner.userId, ws, {
        node: onto
            ? { existing: true, id, keyEpoch, expectedVersionId: onto.currentVersion!.id }
            : { existing: false, ...sealed!, idSeed: made.seed, parentId: parent.id },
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
    const { nodeKey } = await mine('driveExportKeys', {
        workspaceId: ws,
        nodeId: id,
        version: null,
    });
    const { contentKey } = await openVersion(raw(prepared.contentKeyEnvelope), raw(nodeKey), {
        workspaceId: ws,
        nodeId: id,
        versionId: version.id,
        objectId: object.id,
        suite: 3,
    });
    const chunks = chunkCount(contentLength(3, size, 0));
    const whole = new Uint8Array(chunkRange(3, size, 0, chunks - 1).end + 1);
    for (let index = 0; index < chunks; index++) {
        const range = chunkRange(3, size, 0, index);
        const padded = new Uint8Array(range.end - range.start + 1 - 16);
        padded.set(plaintext.subarray(index * 8 * 1024 * 1024).subarray(0, padded.length));
        whole.set(
            await encryptChunk(padded, contentKey, raw(prepared.contentNonce), {
                workspaceId: ws,
                objectId: object.id,
                suite: 3,
                index,
                chunkCount: chunks,
                plaintextSize: size,
                thumbnailBytes: 0,
            }),
            range.start,
        );
    }
    store.set(object.id, whole);
    await driveRepository.startCompleting(ws, begun.upload.id);
    const bytes = BigInt(prepared.ciphertextSize);
    const done = await driveRepository.finishCompleting(ws, begun.upload.id, bytes);
    if (done.status !== 'published') throw new Error(done.status);
    const { children } = await server.listChildren(owner.userId, ws, parent.id);
    return children.find((child) => child.id === id) as NodeView;
}

/* A new version of `row` sealed by `call` and begun, as a save does: the upload's id. */
async function newVersion(call: Call, row: NodeView) {
    const ws = owner.workspaceId;
    const [version, object] = [minted('version', ws), minted('object', ws)];
    const sealed = await call('driveUploadPrepare', {
        workspaceId: ws,
        nodeId: row.id,
        versionId: version.id,
        objectId: object.id,
        keyEpoch: row.keyEpoch,
        plaintextSize: 7,
    });
    const { upload } = await server.beginUpload(owner.userId, ws, {
        node: {
            existing: true,
            id: row.id,
            keyEpoch: row.keyEpoch,
            expectedVersionId: row.currentVersion!.id,
        },
        versionId: version.id,
        versionIdSeed: version.seed,
        objectId: object.id,
        objectIdSeed: object.seed,
        contentKeyEnvelope: sealed.contentKeyEnvelope,
        versionSignature: sealed.versionSignature!,
        contentNonce: sealed.contentNonce,
        contentSuite: 3,
        chunkCount: sealed.chunkCount,
        ciphertextSize: String(sealed.ciphertextSize),
    });
    return upload.id;
}
async function rows(query: string, values: unknown[]) {
    return (await db.$client.query<Record<string, string>>(query, values)).rows;
}

/* A browser of the owner's, with its downloads. `asking` is told of each request before it goes. */
async function browser(asking: (what: string, input?: unknown) => unknown = () => {}) {
    const [me, ws] = [owner.userId, owner.workspaceId];
    const asked = async <T>(what: string, send: () => Promise<unknown>, input?: unknown) => {
        await asking(what, input);
        return send().catch((error: unknown) => {
            if (error instanceof server.DriveError)
                throw new DriveApiError(error.message, error.code, error.status, error.data);
            throw error;
        }) as Promise<T>;
    };
    const api = {
        workspace: async () => ({ ...(await server.getWorkspace(me)), grant }),
        children: (_: string, id: string, after?: string) =>
            asked('children', () => server.listChildren(me, ws, id, after)),
        changes: (_: string, since: number) =>
            asked('changes', () => server.changes(me, ws, since)),
        kept: () => asked('kept', () => server.kept(me, ws)),
        history: (_: string, id: string, after?: string, once?: boolean) =>
            asked('versions', () => server.listHistory(me, ws, id, after, false, once)),
        restoreVersions: (_: string, files: server.RestoreVersionWire[]) =>
            asked('restore version', () => server.restoreVersions(me, ws, files)),
        allocateEpochs: (_: string, count: number) =>
            asked('epochs', () => server.allocateEpochs(me, ws, count)),
        copy: (_: string, id: string, input: Parameters<typeof server.copyNode>[3]) =>
            asked('copy', () => server.copyNode(me, ws, id, input)),
        share: (_: string, id: string, input: Parameters<typeof server.shareNode>[3]) =>
            asked('share', () => server.shareNode(me, ws, id, input)),
        createLink: (_: string, id: string, input: Parameters<typeof server.createLink>[3]) =>
            asked('link', () => server.createLink(me, ws, id, input)),
        move: (_: string, id: string, input: Parameters<typeof server.moveNode>[3]) =>
            asked('move', () => server.moveNode(me, ws, id, input)),
        rename: (_: string, id: string, input: Parameters<typeof server.renameNode>[3]) =>
            asked('rename', () => server.renameNode(me, ws, id, input)),
        startRotation: (_: string, id: string) =>
            asked('start', () => server.startRotation(me, ws, id)),
        rotationWork: (_: string, id: string, after?: string | null) =>
            asked('work', () => server.rotationWork(me, ws, id, after)),
        rotateNodes: (_: string, id: string, nodes: server.RotatedNodeWire[]) =>
            asked('rotate', () => server.rotateNodes(me, ws, id, nodes), nodes),
        downloadUrl: async (_: string, id: string) => ({
            url: `https://store/${(await rows('select object_id from file_versions where id = $1', [id]))[0]!.object_id}`,
            urlExpiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        }),
    } as unknown as DriveApi;
    const call = await unlocked();
    const client = createDriveClient(call as unknown as Rpc, api, { signers: async () => trusted });
    await client.open(me);
    const downloads = createDownloadManager({
        reach: createReach({ ask: async () => true }),
        rpc: call as unknown as Rpc,
        api,
        openSink: async () => ({
            write: async () => {},
            close: async () => {},
            abort: async () => {},
        }),
        // What a zip is given, read to its end, in place of one.
        zip: (entries) => ({
            size: null,
            stream: new ReadableStream({
                async start(controller) {
                    const read: string[] = [];
                    for await (const entry of entries)
                        read.push(await new Response(entry.input).text());
                    zipped = read;
                    controller.close();
                },
            }),
        }),
        listFolder: (id) => client.listFolder(id),
        ensureOpen: async () => {},
        versionNow: (node, listings) => client.versionNow(node, listings),
    });
    async function read(node: DriveNode) {
        const reader = downloads.openReader(node);
        try {
            return new TextDecoder().decode(await reader.read(0, reader.size));
        } finally {
            await reader.close();
        }
    }
    const rowIn = async (parent: { id: string }, id: string) =>
        (await client.listFolder(parent.id)).children.find((child) => child.id === id)!;
    return { client, call, downloads, read, rowIn };
}

const sizeOf = (text: string) => ({
    plaintextSize: new TextEncoder().encode(text).byteLength,
    thumbnailBytes: 0,
});
/* What a device that saw none of it finds in `folder`: every file's text by name. */
async function contents(folder: { id: string }) {
    const { client, read } = await browser();
    const { children } = await client.listFolder(folder.id);
    const out: Record<string, string> = {};
    for (const child of children)
        out[child.name] = child.openError ?? (child.kind === 'file' ? await read(child) : 'folder');
    return out;
}

/*
 * A browser with a row of `photo.txt` from before the key change of its folder, which it walks itself:
 * to the end, or past the file and no further.
 */
async function behind(how: 'ended' | 'under way', made?: NodeView) {
    const photo = made ?? (await file(photos, 'photo.txt', 'Lofoten'));
    let hold: Promise<void> | null = null;
    let release!: () => void;
    let passed!: () => void;
    const past = new Promise<void>((resolve) => (passed = resolve));
    let sent = false;
    const asked: string[] = [];
    const device = await browser((what, input) => {
        asked.push(what);
        if (what === 'rotate')
            sent ||= (input as { id: string }[]).some(({ id }) => id === photo.id);
        if (what !== 'work' || !sent || how === 'ended') return;
        hold ??= new Promise<void>((resolve) => (release = resolve));
        passed();
        return hold;
    });
    await device.client.listFolder(top.id);
    const row = await device.rowIn(photos, photo.id);
    const folder = (await device.client.listFolder(top.id)).children.find(
        ({ id }) => id === photos.id,
    )!;
    const walk = device.client.rotate(folder);
    await (how === 'ended' ? walk : past);
    asked.length = 0;
    /* The rest of the key change, and what there is then. */
    const finish = async () => {
        release?.();
        await walk;
        return contents(photos);
    };
    return { ...device, photo, row, asked, finish };
}

describe.each(['ended', 'under way'] as const)('with the key change %s', (how) => {
    test('a file opens from its old row, by asking for it once', async () => {
        const { read, row, asked, finish } = await behind(how);
        expect(await read(row)).toBe('Lofoten');
        expect(asked).toEqual(['children']);
        expect(await finish()).toEqual({ 'photo.txt': 'Lofoten' });
    });

    /*
     * Another person wrote it; this person's walk locks it again and, in a personal drive, signs it as
     * theirs. The row read again names them, not the writer: it may stand for the row all the same.
     */
    test('a file someone else wrote opens from its old row after this person’s walk', async () => {
        const photo = await file(photos, 'photo.txt', 'Lofoten');
        const sam = await createTestAccount();
        const signer = await createTestIdentity(sam.userId);
        const current = signer.publicKey && Buffer.from(signer.publicKey).toString('base64url');
        trusted = { [sam.userId]: { current, retired: [] } };
        const version = photo.currentVersion!;
        const statement = versionStatement({
            workspaceId: owner.workspaceId,
            nodeId: photo.id,
            versionId: version.id,
            objectId: version.objectId,
            contentSuite: 3,
            contentKeyEnvelope: raw(version.contentKeyEnvelope),
        });
        await rows('update file_versions set signer = $1, signature = $2 where id = $3', [
            sam.userId,
            signer.sign(statement),
            version.id,
        ]);
        const { read, row, finish } = await behind(how, photo);
        expect([row.integrity, row.currentVersion?.signer?.id]).toMatchObject([
            { version: 'verified' },
            sam.userId,
        ]);
        expect(await read(row)).toBe('Lofoten');
        expect(await finish()).toEqual({ 'photo.txt': 'Lofoten' });
    });

    test('an earlier version opens too, and one replaced since', async () => {
        const first = await file(photos, 'photo.txt', 'Lofoten');
        const second = await file(photos, 'photo.txt', 'Svolvær', first);
        const { read, row, finish } = await behind(how, second);
        const picked = { currentVersion: first.currentVersion, content: sizeOf('Lofoten') };
        expect(await read({ ...row, ...picked })).toBe('Lofoten');
        expect(await finish()).toEqual({ 'photo.txt': 'Svolvær' });
    });

    test('a zip of old rows has every file in it, their folder listed once', async () => {
        const others = [
            await file(photos, 'other.txt', 'Svolvær'),
            await file(photos, 'more.txt', 'Moskenes'),
        ];
        const { downloads, row, asked, finish } = await behind(how);
        const listed = others.map((other, at) => ({
            ...row,
            ...other,
            name: other.id,
            content: sizeOf(['Svolvær', 'Moskenes'][at]!),
        }));
        downloads.download([row, ...listed]);
        await vi.waitFor(
            () => expect(zipped.sort()).toEqual(['Lofoten', 'Moskenes', 'Svolvær']),
            20_000,
        );
        expect(asked.filter((what) => what === 'children')).toHaveLength(1);
        await finish();
    });

    /*
     * A server that serves the row from before the change, and then, read again, an envelope someone
     * sealed under the file's present key over other bytes: its signature doesn't check, so it isn't
     * shown under the mark the row has.
     */
    /*
     * A server that serves the row from before the change, and then, read again, an envelope sealed
     * under the file's present key over other bytes: by someone whose signature doesn't check, or by
     * someone this person trusts who isn't who wrote the file. Neither is shown under the row's mark.
     */
    test.each(['nobody', 'someone trusted'] as const)(
        'a row read again over other bytes, signed by %s, isn’t read from',
        async (by) => {
            const other = await file(top, 'other.txt', 'Narvik!');
            const guest = await createTestAccount();
            const signer = await createTestIdentity(guest.userId);
            trusted = {
                [guest.userId]: {
                    current: Buffer.from(signer.publicKey).toString('base64url'),
                    retired: [],
                },
            };
            const { read, row, photo, call } = await behind(how);
            const ws = owner.workspaceId;
            expect(row.integrity).toMatchObject({ version: 'verified' });
            const [{ nodeKey }, { nodeKey: theirs }] = await Promise.all([
                call('driveExportKeys', { workspaceId: ws, nodeId: photo.id, version: null }),
                mine('driveExportKeys', { workspaceId: ws, nodeId: other.id, version: null }),
            ]);
            const sealedAs = (version: { id: string; objectId: string }, of: string) => ({
                workspaceId: ws,
                nodeId: of,
                versionId: version.id,
                objectId: version.objectId,
                suite: 3,
            });
            const { contentKey, plaintextSize, thumbnailBytes } = await openVersion(
                raw(other.currentVersion!.contentKeyEnvelope),
                raw(theirs),
                sealedAs(other.currentVersion!, other.id),
            );
            const planted = {
                id: photo.currentVersion!.id,
                objectId: other.currentVersion!.objectId,
            };
            const envelope = Buffer.from(
                await sealVersion(
                    { contentKey, plaintextSize: plaintextSize!, thumbnailBytes },
                    raw(nodeKey),
                    sealedAs(planted, photo.id),
                ),
            );
            const signature =
                by === 'nobody'
                    ? null
                    : signer.sign(
                          versionStatement({
                              workspaceId: ws,
                              nodeId: photo.id,
                              versionId: planted.id,
                              objectId: planted.objectId,
                              contentSuite: 3,
                              contentKeyEnvelope: envelope,
                          }),
                      );
            await rows(
                `update file_versions set content_key_envelope = $1, object_id = $2${
                    signature ? ', signer = $4, signature = $5' : ''
                } where id = $3`,
                [
                    envelope,
                    planted.objectId,
                    planted.id,
                    ...(signature ? [guest.userId, signature] : []),
                ],
            );
            if (signature) {
                // What the server says of it now: it checks, as theirs.
                const { client } = await browser();
                await client.listFolder(top.id);
                const now = (await client.listFolder(photos.id)).children[0]!;
                expect([now.integrity, now.currentVersion?.signer?.id]).toMatchObject([
                    { version: 'verified' },
                    guest.userId,
                ]);
            }
            await expect(read(row)).rejects.toThrow(KEY_UNOPENED);
        },
    );

    test('one whose content key is broken says so, after one look at its row', async () => {
        const { read, row, rowIn, photo, asked } = await behind(how);
        await rows(
            'update file_versions set content_key_envelope = $1 where id = $2 returning id',
            [Buffer.alloc(84, 7), photo.currentVersion!.id],
        );
        await expect(read(row)).rejects.toThrow(KEY_UNOPENED);
        // The old row looked at once: the broken one's signature doesn't check, so it ends there.
        expect(asked).toEqual(['children']);
        // From a row that says what the server does, one look is enough.
        const now = await rowIn(photos, photo.id);
        asked.length = 0;
        await expect(read({ ...now, content: sizeOf('Lofoten') })).rejects.toThrow(KEY_UNOPENED);
        expect(asked).toEqual(['children']);
    });

    /*
     * What is written from the old row. Each lands sealed under the key the file has now, or is refused
     * with nothing kept: what a device that saw none of it opens afterwards says which.
     */
    test('a rename lands, and the file opens', async () => {
        const { client, row, finish } = await behind(how);
        expect((await client.rename(row, 'sea.txt')).name).toBe('sea.txt');
        expect(await finish()).toEqual({ 'sea.txt': 'Lofoten' });
    });

    test('a move lands, or is refused while the change goes on, and the file opens', async () => {
        const [trips] = (await folders(top, ['Trips'])) as [NodeView];
        const { client, row, finish } = await behind(how);
        const moved = client.move(row, (await client.listFolder(trips.id)).folder);
        const here = { 'photo.txt': 'Lofoten' };
        if (how === 'ended') await moved;
        else await expect(moved).rejects.toMatchObject({ code: 'rotating' });
        expect(await finish()).toEqual(how === 'ended' ? {} : here);
        expect(await contents(trips)).toEqual(how === 'ended' ? here : {});
    });

    test('a copy lands, and both open', async () => {
        const [trips] = (await folders(top, ['Trips'])) as [NodeView];
        const { client, row, finish } = await behind(how);
        await client.copyFile(row, (await client.listFolder(trips.id)).folder, 'copy.txt');
        expect(await finish()).toEqual({ 'photo.txt': 'Lofoten' });
        expect(await contents(trips)).toEqual({ 'copy.txt': 'Lofoten' });
    });

    test('a share opens the file for who it is with, and a link is of the key the file has now', async () => {
        const guest = await createTestAccount();
        const secret = crypto.getRandomValues(new Uint8Array(32));
        const theirs = await createIdentity(secret, guest.userId);
        await createTestIdentity(guest.userId);
        const { client, row, photo, finish } = await behind(how);
        const encryptionPublicKey = theirs.encryptionPublicKey;
        const { keyVersion, kem } = theirs;
        const keys = { keyVersion, encryptionPublicKey, kemPublicKey: kem.publicKey };
        await client.share(row, { userId: guest.userId, ...keys }, 'viewer');
        await client.createLink(row, { password: null, expiresAt: null });

        const ws = owner.workspaceId;
        const shares = 'select key_epoch, share_envelope from drive_shares where node_id = $1';
        const [share] = await rows(shares, [photo.id]);
        const call = await session(secret, guest.userId, theirs);
        await call('driveOpenShare', {
            workspaceId: ws,
            nodeId: photo.id,
            keyEpoch: Number(share!.key_epoch),
            granterUserId: owner.userId,
            granteeUserId: guest.userId,
            shareEnvelope: Buffer.from(share!.share_envelope!).toString('base64url'),
            granterKeyVersion: identity.keyVersion,
            granterSigningPublicKey: identity.signingPublicKey,
            granterMlDsaPublicKey: identity.mlDsa.publicKey,
            granteeKeyVersion: 1,
        });
        const { children } = await server.listChildren(owner.userId, ws, photos.id);
        const now = children.find(({ id }) => id === photo.id)!;
        const opened = await call('driveDownloadOpen', {
            reader: 'theirs',
            workspaceId: ws,
            nodeId: photo.id,
            version: versionEnvelopeOf(now.currentVersion!),
            contentNonce: now.currentVersion!.contentNonce,
        });
        expect(opened.plaintextSize).toBe(7);
        expect(await rows('select key_epoch from drive_links', [])).toEqual([
            { key_epoch: share!.key_epoch },
        ]);
        await finish();
    });

    test('an earlier version put back lands, and opens', async () => {
        const first = await file(photos, 'photo.txt', 'Lofoten');
        const second = await file(photos, 'photo.txt', 'Svolvær', first);
        const { client, row, finish } = await behind(how, second);
        await client.restoreVersion(row, first.currentVersion!.id);
        expect(await finish()).toEqual({ 'photo.txt': 'Lofoten' });
    });

    test('something new in the old row’s folder is wrapped under the key that row names, and refused', async () => {
        const { call, finish } = await behind(how);
        // This worker holds that key as the folder's previous one, another tab's as its present one.
        for (const worker of [call, mine])
            await expect(folders(photos, ['new'], worker)).rejects.toMatchObject({ code: 'stale' });
        expect(await finish()).toEqual({ 'photo.txt': 'Lofoten' });
    });

    test('a new version is refused by the worker, and by the server where the worker sealed it before', async () => {
        const { call, row, finish } = await behind(how);
        await expect(newVersion(call, row)).rejects.toThrow(ITEM_CHANGED);
        // Another tab's worker, which holds the old key still: the server is who refuses it.
        await expect(newVersion(mine, row)).rejects.toMatchObject({ code: 'stale' });
        expect(await finish()).toEqual({ 'photo.txt': 'Lofoten' });
    });
});

/* What a row read again may stand for: no worse a check, and the same writer or this person. */
test('a re-sealed record isn’t stood for by one that couldn’t be checked, nor a writer by another', () => {
    const row = (version: string, signer: string, origin?: string) =>
        ({
            currentVersion: {
                signer: { id: signer },
                rekey: origin ? { origin: { signer: { id: origin } } } : null,
            },
            integrity: { metadata: 'verified', version },
        }) as unknown as NodeView & DriveNode;
    expect(checkedAsShown(row('resealed', 'sam'), row('unchecked', 'sam'), null)).toBe(false);
    expect(checkedAsShown(row('resealed', 'sam'), row('verified', 'sam'), null)).toBe(true);
    // Locked again by Maya's walk in a family folder: still Sam's.
    expect(checkedAsShown(row('verified', 'sam'), row('verified', 'maya', 'sam'), null)).toBe(true);
    expect(checkedAsShown(row('verified', 'sam'), row('verified', 'maya'), null)).toBe(false);
    expect(checkedAsShown(row('verified', 'sam'), row('verified', 'maya'), 'maya')).toBe(true);
    // Re-keyed by this person's own walk over Bob's record: Bob's, not theirs, and not Sam's.
    expect(checkedAsShown(row('verified', 'sam'), row('verified', 'maya', 'bob'), 'maya')).toBe(
        false,
    );
});

/* A server that answers with another wrapped key each time, none of which opens. */
test('a row is read again twice at most', async () => {
    const photo = await file(photos, 'photo.txt', 'Lofoten');
    const { rowIn, client } = await browser();
    await client.listFolder(top.id);
    let [reads, looks] = [0, 0];
    const broken = fromRowNow(
        await rowIn(photos, photo.id),
        async (row) => {
            const contentKeyEnvelope = `another ${++looks}`;
            return { ...row, currentVersion: { ...row.currentVersion!, contentKeyEnvelope } };
        },
        async () => {
            reads++;
            throw new Error(KEY_UNOPENED);
        },
    );
    await expect(broken).rejects.toThrow(KEY_UNOPENED);
    expect([reads, looks]).toEqual([3, 2]);
});

/* Its record is as it was, and the key that opens it is sealed anew: the read goes again with that one. */
test('an earlier version is read again when only its past key’s envelope has changed', async () => {
    const photo = await file(photos, 'photo.txt', 'Lofoten');
    const { rowIn, client } = await browser();
    await client.listFolder(top.id);
    const row = await rowIn(photos, photo.id);
    const under = (keyEnvelope: string) => ({
        ...row,
        currentVersion: { ...row.currentVersion!, pastKey: { keyEnvelope } as PastKey },
    });
    const read = fromRowNow(
        under('before'),
        async () => under('after'),
        async ({ currentVersion }) => {
            const { pastKey } = currentVersion as { pastKey?: PastKey };
            if (pastKey!.keyEnvelope === 'before') throw new Error(KEY_UNOPENED);
            return 'Lofoten';
        },
    );
    expect(await read).toBe('Lofoten');
});

/* The other way round: another device walked the change, and this one holds the old key still. */
test('a file’s versions are read with its new key, where this device held the old one', async () => {
    const first = await file(photos, 'photo.txt', 'Lofoten');
    const photo = await file(photos, 'photo.txt', 'Svolvær', first);
    const { client, read, rowIn } = await browser();
    await client.listFolder(top.id);
    const old = await rowIn(photos, photo.id);
    const { finish } = await behind('ended', photo);
    const versions = await client.versions(old);
    expect(versions.map(({ content }) => content?.plaintextSize)).toEqual([8, 7]);
    expect(await read(old)).toBe('Svolvær');
    await finish();
});

/* An upload the key change overtook between its begin and its end isn't published as it was sealed. */
test('a new version begun before the key change isn’t published under the old key', async () => {
    const photo = await file(photos, 'photo.txt', 'Lofoten');
    const uploadId = await newVersion(mine, photo);
    const { finish } = await behind('ended', photo);
    const ws = owner.workspaceId;
    expect(await driveRepository.startCompleting(ws, uploadId)).toMatchObject({ stale: true });
    const { ciphertextSize } = photo.currentVersion!;
    const ended = await driveRepository.finishCompleting(ws, uploadId, BigInt(ciphertextSize));
    expect(ended.status).not.toBe('published');
    expect(await finish()).toEqual({ 'photo.txt': 'Lofoten' });
});

test('a root that is none goes to the worker as the row has it: that isn’t a row without one', () => {
    const version = {
        id: 'v',
        objectId: 'o',
        contentKeyEnvelope: '',
        contentSuite: 4,
        plaintextSize: null,
    };
    const rootOf = (said: object) => versionEnvelopeOf({ ...version, ...said } as never);
    expect(rootOf({ contentRoot: '' })).toHaveProperty('contentRoot', '');
    expect(rootOf({})).not.toHaveProperty('contentRoot');
    // A key change's work brings it too, also of a version whose key nobody has named yet.
    const work = {
        versions: [
            { ...version, contentRoot: 'one' },
            { ...version, id: 'w', contentRoot: 'two' },
        ],
        history: { entries: [], open: [], unnamed: ['w'] },
    };
    const { versions, history } = versionsOfWork(work as never);
    expect([versions, history!.unnamed]).toMatchObject([
        [{ id: 'v', contentRoot: 'one' }],
        [{ id: 'w', contentRoot: 'two' }],
    ]);
});
