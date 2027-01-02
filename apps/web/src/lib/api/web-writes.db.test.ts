import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { publicIdentityOf } from '@hushos/crypto/identity-v3';
import { newId } from '@hushos/crypto/ids';
import { UNKNOWN_PHOTO } from '@hushos/crypto/photo-details';
import type { driveRepository } from '@hushos/db';
import { openAddPage } from '@hushos/drive/add-links-client';
import type { DriveApi } from '@hushos/drive/api';
import { createDriveClient, type DriveNode, type Rpc } from '@hushos/drive/client';
import { createMemoryMirror } from '@hushos/drive/mirror';
import { createWorkspaceGrant } from '../../../../../packages/crypto/src/drive/workspace';
import type * as dbHelpers from '../../../../../packages/db/test/helpers';
import type * as webApi from '@/lib/drive/drive-api';
import { account } from '@/lib/groups/worker-testkit';
import { loadEdge, type Edge } from '@/test/auth-edge.server';

/*
 * What the web writes for an account on version 3 keys, with its real worker, client and requests, over HTTP and
 * Postgres: every write is taken by the server, which holds each record to version 2, and reads as the person's own
 * on another of their devices, which checks both halves.
 */
const STORE = 'https://store.test/part';
vi.mock('../../../../../packages/drive/src/storage', async (original) => ({
    ...(await original<object>()),
    primaryStore: () => ({
        createMultipart: async () => `mp-${randomUUID()}`,
        abortMultipart: async () => {},
        presignPart: async () => STORE,
        presignGet: async () => STORE,
        completeMultipart: async () => ({ size: SIZE.now }),
    }),
}));
/* The parts that were put there, by address. */
const store = new Map<string, Uint8Array<ArrayBuffer>>();
/* The request the worker sends a part with, as far as it uses it. */
class PutPart {
    status = 0;
    upload = {} as XMLHttpRequestUpload;
    onload: (() => void) | null = null;
    #url = '';
    open(_method: string, url: string) {
        this.#url = url;
    }
    setRequestHeader() {}
    getResponseHeader = (name: string) => (name.toLowerCase() === 'etag' ? '"one"' : null);
    abort() {}
    send(body: Uint8Array<ArrayBuffer>) {
        store.set(this.#url, body.slice());
        this.status = 200;
        queueMicrotask(() => this.onload?.());
    }
}
/* What the store says it got: the upload's own size. */
const SIZE = vi.hoisted(() => ({ now: 0 }));

let edge: Edge;
let drive: typeof driveRepository;
let helpers: typeof dbHelpers;
let web: typeof webApi;
/* Whose session the browser has, and every write it sent. */
let cookie: string;
let sent: string[];

beforeAll(async () => {
    edge = await loadEdge({ DRIVE_PAST_KEYS_ENABLED: 'true', DRIVE_ADD_LINKS_ENABLED: 'true' });
    ({ driveRepository: drive } = await import('@hushos/db'));
    helpers = await import('../../../../../packages/db/test/helpers');
    vi.stubGlobal('window', { location: { origin: 'https://hushos.test' } });
    web = await import('@/lib/drive/drive-api');
});
beforeEach(async () => {
    await edge.resetDatabase();
    sent = [];
    store.clear();
    vi.stubGlobal('XMLHttpRequest', PutPart);
    // Each request as the browser sends it, answered by the routes.
    vi.stubGlobal('fetch', async (url: string | URL, init: RequestInit = {}) => {
        const { pathname, search } = new URL(String(url));
        const stored = store.get(String(url));
        if (stored) return new Response(stored, { status: 206 });
        const method = (init.method ?? 'GET').toUpperCase() as 'GET' | 'POST';
        const body = init.body ? JSON.parse(init.body as string) : undefined;
        if (method !== 'GET') sent.push(pathname.replace(/[\da-f]{8}-[\da-f-]{27}/g, 'id'));
        const reply = await edge.call(method, pathname + search, body, {
            cookie,
            api: '',
            headers: Object.fromEntries(new Headers(init.headers)),
        });
        return Response.json(reply.body, { status: reply.status });
    });
});
afterAll(() => {
    vi.unstubAllGlobals();
    return edge.closeDatabase();
});

/* Somebody with their own drive, signed in, on version 2 keys. */
async function someone() {
    const registered = await edge.account();
    const { userId } = registered;
    cookie = (await edge.signIn(registered)).session!;
    const keys = await account(userId);
    const query = (text: string, values: unknown[]) => edge.db.$client.query(text, values);
    await query('delete from account_identities where user_id = $1', [userId]);
    await helpers.storeTestIdentity(userId, keys.served);
    const { workspaceId } = (await edge.db.select().from(edge.schema.personalWorkspaces)).find(
        (row) => row.userId === userId,
    )!;
    const grant = await createWorkspaceGrant(keys.root, userId, workspaceId, 1);
    const bytes = (value: string) => Buffer.from(value, 'base64url');
    await query(
        'update workspace_keys set wrapping_salt = $2, wrapping_nonce = $3, encrypted_key = $4 where workspace_id = $1',
        [
            workspaceId,
            bytes(grant.wrappingSalt),
            bytes(grant.wrappingNonce),
            bytes(grant.encryptedKey),
        ],
    );
    /* The account moves to version 3 keys, on a device that isn't here: none of the open ones knows. */
    const upgrade = async () => {
        const { identity, link } = await keys.upgrade();
        await helpers.replaceTestIdentity(userId, publicIdentityOf(identity), link);
    };
    /* A tab of theirs with the drive open, whose requests are the ones sent from now on. */
    const tab = async () => {
        const { call } = await keys.device();
        web.signWith({
            asNow: (signatures) => call('driveSignatures', { signatures }),
            ofKeyChange: async (signatures) =>
                (await call('driveRotateHalves', { signatures })).halves,
            keep: (signatures) => call('driveSignaturesKeep', { signatures }),
            renew: () => call('identityOpen', { userId, ...keys.now, refresh: true }),
        });
        const client = createDriveClient(call as unknown as Rpc, web.driveApi, {
            signers: async () => [],
            openIdentity: async () => {},
            openSettingsKey: async () => {},
            mirror: createMemoryMirror(),
        } as never);
        const { root } = await client.open(userId);
        return { call, client, root: (await client.openRows([root]))[0]! };
    };
    return { userId, workspaceId, upgrade, tab };
}
type Someone = Awaited<ReturnType<typeof someone>>;
type Tab = Awaited<ReturnType<Someone['tab']>>;

/* What a new device of theirs says of who wrote what is in the top folder, both halves checked: by name. */
async function readBack(who: Someone) {
    const { client, root } = await who.tab();
    const { children } = await client.listFolder(root.id);
    const checked = await client.checkNow(children);
    return Object.fromEntries(children.map((node) => [node.name, checked.get(node.id)]));
}
const OWN = { metadata: 'verified', version: 'verified' };
const OWN_FOLDER = { metadata: 'verified', version: null };
const sizes = async (
    table: 'drive_nodes' | 'file_versions' | 'drive_history_keys',
    column: string,
) =>
    (
        await edge.db.$client.query(
            `select distinct octet_length(${column}) as size from ${table} where ${column} is not null`,
        )
    ).rows.map((row: { size: number }) => row.size);

/* An upload begun as the web's queue begins one (transfers.ts), of a new file or of a new version of one. */
async function begin({ call }: Tab, folder: DriveNode, name: string, over?: DriveNode) {
    const ws = folder.workspaceId;
    const [node, version, object] = await Promise.all([
        over ? { id: over.id, seed: '' } : newId('node', ws),
        newId('version', ws),
        newId('object', ws),
    ]);
    const keyEpoch = over?.keyEpoch ?? (await web.driveApi.allocateEpochs(ws, 1)).from;
    const metadata = { name, mime: null, size: 5, modified: null };
    const place = { parentId: folder.id, parentKeyEpoch: folder.keyEpoch, keyEpoch };
    let input: Parameters<DriveApi['beginUpload']>[1]['node'];
    if (over)
        input = {
            existing: true,
            id: node.id,
            keyEpoch,
            expectedVersionId: over.currentVersion!.id,
        };
    else {
        const { nodes } = await call('driveCreateNodes', {
            workspaceId: ws,
            nodes: [{ id: node.id, kind: 'file', ...place, metadata }],
        });
        const { id, ...envelopes } = nodes[0]!;
        input = { existing: false, id, idSeed: node.seed, ...place, ...envelopes };
    }
    const {
        checks: _checks,
        thumbnail: _thumbnail,
        ...prepared
    } = await call('driveUploadPrepare', {
        workspaceId: ws,
        nodeId: node.id,
        versionId: version.id,
        objectId: object.id,
        keyEpoch,
        plaintextSize: 5,
    });
    SIZE.now = prepared.ciphertextSize;
    const { upload } = await web.driveApi.beginUpload(ws, {
        node: input,
        versionId: version.id,
        versionIdSeed: version.seed,
        objectId: object.id,
        objectIdSeed: object.seed,
        contentSuite: 3,
        ...prepared,
        ciphertextSize: String(prepared.ciphertextSize),
    } as never);
    return {
        ws,
        uploadId: upload.id,
        nodeId: node.id,
        versionId: version.id,
        objectId: object.id,
        keyEpoch,
    };
}
const PARTS = [{ partNumber: 1, etag: 'one' }];
const land = async (tab: Tab, folder: DriveNode, name: string, over?: DriveNode) => {
    const { ws, uploadId } = await begin(tab, folder, name, over);
    const { node } = await web.driveApi.completeUpload(ws, uploadId, PARTS);
    return (await tab.client.openRows([node!]))[0]!;
};

test('every write of an account on version 3 keys is taken, and reads as its own', async () => {
    const who = await someone();
    await who.upgrade();
    const tab = await who.tab();
    const { client, call, root } = tab;
    const [projects] = await client.createFolderPath(root, ['Projects', 'One', 'Two']);
    await client.rename(projects!, 'Work');

    // A new file, whose name goes in once more with its last byte.
    const first = await begin(tab, root, 'begun.txt');
    const { metadataEnvelope, metadataSignature } = await call('driveSealMetadata', {
        workspaceId: first.ws,
        nodeId: first.nodeId,
        kind: 'file',
        keyEpoch: first.keyEpoch,
        metadataVersion: 2,
        metadata: { name: 'ended.txt', mime: null, size: 5, modified: null },
    });
    const ended = await web.driveApi.completeUpload(first.ws, first.uploadId, PARTS, {
        metadataVersion: 1,
        keyEpoch: first.keyEpoch,
        metadataEnvelope,
        metadataSignature,
    });
    const [file] = await client.openRows([ended.node!]);
    await client.copyFile(file!, root, 'copy.txt');

    // A second version, and the first one back on top of it.
    const over = await land(tab, root, 'ended.txt', file!);
    await client.restoreVersion(over, first.versionId);

    // One that is put beside where it was going.
    const late = await begin(tab, root, 'late.txt');
    const beside = await newId('node', late.ws);
    const { from } = await web.driveApi.allocateEpochs(late.ws, 1);
    const place = { parentId: root.id, parentKeyEpoch: root.keyEpoch, keyEpoch: from };
    await edge.db.$client.query('update drive_nodes set key_epoch = key_epoch + 1 where id = $1', [
        root.id,
    ]);
    await expect(web.driveApi.completeUpload(late.ws, late.uploadId, PARTS)).rejects.toMatchObject({
        status: 409,
    });
    await edge.db.$client.query('update drive_nodes set key_epoch = key_epoch - 1 where id = $1', [
        root.id,
    ]);
    const { nodes } = await call('driveCreateNodes', {
        workspaceId: late.ws,
        nodes: [
            {
                id: beside.id,
                kind: 'file',
                ...place,
                metadata: { name: 'beside.txt', mime: null, size: 5, modified: null },
            },
        ],
    });
    const { id, ...envelopes } = nodes[0]!;
    await web.driveApi.attachUpload(late.ws, late.uploadId, {
        mode: 'sibling',
        node: { id, idSeed: beside.seed, ...place, ...envelopes },
        ...(await call('driveUploadRewrap', {
            workspaceId: late.ws,
            objectId: late.objectId,
            nodeId: id,
            versionId: late.versionId,
            keyEpoch: from,
        })),
    });

    expect(await readBack(who)).toEqual({
        Work: OWN_FOLDER,
        'ended.txt': OWN,
        'copy.txt': OWN,
        'beside.txt': OWN,
    });
    expect(await sizes('drive_nodes', 'metadata_signature')).toEqual([76]);
    expect(await sizes('file_versions', 'signature')).toEqual([76]);
});

test('a key change of one’s own drive keeps what was written before the upgrade and after it', async () => {
    const who = await someone();
    const tab = await who.tab();
    await tab.client.createFolderPath(tab.root, ['Work']);
    const old = await land(tab, tab.root, 'old.txt');
    await land(tab, tab.root, 'old.txt', old);
    // Elsewhere, so this tab hears of its new keys as it sends what the old ones signed.
    await who.upgrade();
    await land(tab, tab.root, 'new.txt');
    // This tab's, and then another device's over what this one kept.
    for (const device of [tab, null]) {
        const { client, root } = device ?? (await who.tab());
        await client.rotate(root);
        const read = await readBack(who);
        expect(Object.keys(read).sort()).toEqual(['Work', 'new.txt', 'old.txt']);
        for (const checks of Object.values(read)) {
            const { metadata, version, rekeyed } = checks!;
            expect([metadata, version]).toEqual(
                checks === read.Work ? ['verified', null] : ['verified', 'verified'],
            );
            expect(rekeyed!.metadata).toMatchObject({ integrity: 'verified', bound: true });
        }
    }
    // The earlier version stays under the key it had, which a list in version 2 closes.
    expect(await sizes('drive_history_keys', 'signature')).toEqual([76]);
    const { client, root } = await who.tab();
    const { children } = await client.listFolder(root.id);
    const versions = await client.versions(children.find(({ name }) => name === 'old.txt')!);
    expect(versions).toHaveLength(2);
    const look = client.lookAt(
        children.find(({ name }) => name === 'old.txt')!,
        versions[1]!,
    );
    await look.ask(new AbortController().signal);
    expect(await look.judge()).toMatchObject({ checks: { version: 'verified' }, whole: true });
});

/* `count` files sent through a link to the top folder, as its page sends them, and as they wait for `tab`. */
async function sentThroughLink({ client, call, root }: Tab, count: number) {
    const { token, secret } = await client.createAddLink(root, {
        title: '',
        password: null,
        spaceLimit: null,
        expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    });
    const page = await openAddPage(call as unknown as Rpc, web.addPageApi, {
        token,
        secret,
        password: null,
    });
    for (let at = 0; at < count; at++) {
        const { file, box } = await page.prepare(5, {
            name: `sent ${at}.txt`,
            mime: null,
            modified: null,
            from: null,
        });
        SIZE.now = Number(file.ciphertextSize);
        await page.begin(file);
        const { objectId } = file;
        await call('driveUploadEncrypt', { objectId, file: new Blob(['hello']), index: 0 });
        const url = `${STORE}/${objectId}`;
        expect(await call('driveUploadSend', { objectId, index: 0, url })).toMatchObject({
            ok: true,
        });
        await page.complete(file, box, PARTS);
    }
    const { files } = await client.waitingFiles();
    // Read back from the store, as before it is taken in.
    for (const { file } of files)
        expect(await client.proveWaiting({ ...file, url: `${STORE}/${file.objectId}` })).toBe(true);
    return files;
}
const takeIn = async (
    { client, root }: Tab,
    files: Awaited<ReturnType<typeof sentThroughLink>>,
) => {
    const audience = (await drive.audienceOf(root.workspaceId, root.id))!;
    return client.takeIn(
        root,
        files.map(({ file, opened }) => ({ file, name: opened!.name!, photo: UNKNOWN_PHOTO })),
        drive.audienceDigest(audience).toString('base64url') as never,
    );
};

test('files taken in from a link go in one batch, each with both of its records', async () => {
    const who = await someone();
    await who.upgrade();
    const tab = await who.tab();
    const taken = await takeIn(tab, await sentThroughLink(tab, 3));
    expect(taken.map(({ status }) => status)).toEqual(['taken', 'taken', 'taken']);
    const { rows } = await edge.db.$client.query(
        'select count from drive_signature_batches order by stored_at desc limit 1',
    );
    expect(rows).toEqual([{ count: 6 }]);
    expect(Object.values(await readBack(who))).toEqual(
        Array.from({ length: 3 }, () => ({
            metadata: 'saved-from-link',
            version: 'saved-from-link',
        })),
    );
});

describe('a tab that signed before the account was upgraded elsewhere', () => {
    test('sends each request once more, and nobody sees it', async () => {
        const who = await someone();
        const tab = await who.tab();
        const { client, root } = tab;
        const file = await land(tab, root, 'plan.txt');
        await client.rename(file, 'plans.txt');
        await who.upgrade();
        sent = [];
        const [made] = await client.createFolderPath(root, ['New']);
        // The row the tab goes on with is the one the server took.
        expect(Buffer.from(made!.metadataSignature!, 'base64url')).toHaveLength(76);
        expect((await client.checkNow([made!])).get(made!.id)).toEqual(OWN_FOLDER);
        expect(sent.filter((path) => path.endsWith('/folders'))).toHaveLength(2);
        expect(await readBack(who)).toEqual({
            New: OWN_FOLDER,
            'plans.txt': OWN,
        });
    });

    test('has a version it restores refused as one of several, and sends that one again', async () => {
        const who = await someone();
        const tab = await who.tab();
        const file = await land(tab, tab.root, 'plan.txt');
        const over = await land(tab, tab.root, 'plan.txt', file);
        await who.upgrade();
        sent = [];
        const { node: back } = await tab.client.restoreVersion(over, file.currentVersion!.id);
        expect(back.currentVersion!.id).not.toBe(over.currentVersion!.id);
        expect(sent.filter((path) => path.endsWith('/versions/restore'))).toHaveLength(2);
        expect(await readBack(who)).toEqual({ 'plan.txt': OWN });
    });

    test('takes in each file that waits, though all were refused at first', async () => {
        const who = await someone();
        const tab = await who.tab();
        const files = await sentThroughLink(tab, 2);
        await who.upgrade();
        sent = [];
        const taken = await takeIn(tab, files);
        expect(taken.map(({ status }) => status)).toEqual(['taken', 'taken']);
        expect(sent.filter((path) => path.endsWith('/take-in'))).toHaveLength(2);
    });
});
