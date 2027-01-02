import { createHash, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { CONTENT_SUITE, SIGNED_CONTENT_SUITE } from '@hushos/crypto/drive';
import { publicIdentityOf } from '@hushos/crypto/identity-v3';
import { newId } from '@hushos/crypto/ids';
import { UNKNOWN_PHOTO } from '@hushos/crypto/photo-details';
import type { driveRepository } from '@hushos/db';
import { openAddPage } from '@hushos/drive/add-links-client';
import type { DriveApi } from '@hushos/drive/api';
import {
    createDriveClient,
    versionEnvelopeOf,
    type DriveNode,
    type Rpc,
} from '@hushos/drive/client';
import { createMemoryJournal } from '@hushos/drive/journal';
import { createMemoryMirror } from '@hushos/drive/mirror';
import { createReach } from '@hushos/drive/reach';
import { createTransferManager } from '@hushos/drive/transfers';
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
/* Whether it takes files whose every part is signed for, and from accounts that can no others. */
const serves = vi.hoisted(() => ({ identity: false, files: true }));
vi.mock('@hushos/env/identity-v3', () => ({ identityV3: serves }));
vi.mock('../../../../../packages/drive/src/part-check-watch', () => ({
    partCheck: () => ({ now: async () => 'sha256-checksum', known: () => 'sha256-checksum' }),
}));
vi.mock('../../../../../packages/drive/src/storage', async (original) => ({
    ...(await original<object>()),
    primaryStore: () => ({
        createMultipart: async () => `mp-${randomUUID()}`,
        abortMultipart: async () => {},
        presignPart: async (key: string, _upload: string, part: number) => `${at(key)}/${part}`,
        presignGet: async () => STORE,
        listParts: async (key: string) => partsOf(key),
        completeMultipart: async (key: string) => ({
            size: partsOf(key).reduce((sum, { size }) => sum + size, 0) || SIZE.now,
        }),
    }),
}));
/* The parts that were put there, by address. */
const store = new Map<string, Uint8Array<ArrayBuffer>>();
const at = (key: string) => `${STORE}/${key.split('/').at(-1)}`;
const partsOf = (key: string) =>
    [...store].flatMap(([address, { length: size }]) =>
        address.startsWith(`${at(key)}/`)
            ? [{ partNumber: Number(address.split('/').at(-1)), size, etag: 'one' }]
            : [],
    );
/* What becomes of a part's bytes on their way there. */
let onTheWay: (url: string, body: Uint8Array<ArrayBuffer>) => void;
/* The request the worker sends a part with, as far as it uses it. */
class PutPart {
    status = 0;
    upload = {} as XMLHttpRequestUpload;
    onload: (() => void) | null = null;
    #url = '';
    #headers = new Headers();
    open(_method: string, url: string) {
        this.#url = url;
    }
    setRequestHeader(name: string, value: string) {
        this.#headers.set(name, value);
    }
    getResponseHeader = (name: string) => (name.toLowerCase() === 'etag' ? '"one"' : null);
    abort() {}
    send(body: Uint8Array<ArrayBuffer>) {
        const came = body.slice();
        onTheWay(this.#url, came);
        // As a store that checks them answers.
        const due = this.#headers.get('x-amz-checksum-sha256');
        const well = !due || createHash('sha256').update(came).digest('base64') === due;
        if (well) store.set(this.#url, came);
        this.status = well ? 200 : 400;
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
    onTheWay = () => {};
    serves.files = true;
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
        /* It is the one that sends. */
        const signs = () =>
            web.signWith({
                asNow: (signatures) => call('driveSignatures', { signatures }),
                ofKeyChange: async (signatures) =>
                    (await call('driveRotateHalves', { signatures })).halves,
                keep: (signatures) => call('driveSignaturesKeep', { signatures }),
                renew: () => call('identityOpen', { userId, ...keys.now, refresh: true }),
            });
        signs();
        const client = createDriveClient(call as unknown as Rpc, web.driveApi, {
            signers: async () => [],
            openIdentity: async () => {},
            openSettingsKey: async () => {},
            mirror: createMemoryMirror(),
        } as never);
        const { root } = await client.open(userId);
        return { call, client, signs, root: (await client.openRows([root]))[0]! };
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

/*
 * An upload begun as the web's queue begins one (transfers.ts), of a new file or of a new version of one, and its one
 * part sent. In suite 4 where the account can, as the queue does, or `suite` 3.
 */
async function begin(
    { call }: Tab,
    folder: DriveNode,
    name: string,
    over?: DriveNode,
    suite: number = SIGNED_CONTENT_SUITE,
) {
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
        contentSuite: suite,
    });
    SIZE.now = prepared.ciphertextSize;
    const signed = prepared.contentSuite === SIGNED_CONTENT_SUITE;
    const its = { objectId: object.id, index: 0 };
    const { digest } = await call('driveUploadEncrypt', { ...its, file: new Blob(['hello']) });
    const { upload, parts } = await web.driveApi.beginUpload(ws, {
        node: input,
        versionId: version.id,
        versionIdSeed: version.seed,
        objectId: object.id,
        objectIdSeed: object.seed,
        ...prepared,
        ciphertextSize: String(prepared.ciphertextSize),
        ...(signed && {
            ...(await call('driveUploadSign', { workspaceId: ws, objectId: object.id })),
            parts: [{ partNumber: 1, sha256: digest }],
        }),
    } as never);
    await call('driveUploadSend', { ...its, url: parts[0]!.url, headers: parts[0]!.headers });
    return {
        ws,
        sent: signed ? undefined : PARTS,
        uploadId: upload.id,
        nodeId: node.id,
        versionId: version.id,
        objectId: object.id,
        keyEpoch,
    };
}
const PARTS = [{ partNumber: 1, etag: 'one' }];
const land = async (...of: Parameters<typeof begin>) => {
    const [tab] = of;
    const { ws, uploadId, sent } = await begin(...of);
    const { node } = await web.driveApi.completeUpload(ws, uploadId, sent);
    return (await tab.client.openRows([node!]))[0]!;
};

test('every write of an account on version 3 keys is taken, and reads as its own', async () => {
    const who = await someone();
    await who.upgrade();
    const tab = await who.tab();
    const { client, call, root } = tab;
    const [projects] = await client.createFolderPath(root, ['Projects', 'One', 'Two']);
    await client.rename(projects!, 'Work');

    // A new file of before its parts were signed for, whose name goes in once more with its last byte.
    serves.files = false;
    const first = await begin(tab, root, 'begun.txt', undefined, CONTENT_SUITE);
    serves.files = true;
    const { metadataEnvelope, metadataSignature } = await call('driveSealMetadata', {
        workspaceId: first.ws,
        nodeId: first.nodeId,
        kind: 'file',
        keyEpoch: first.keyEpoch,
        metadataVersion: 2,
        metadata: { name: 'ended.txt', mime: null, size: 5, modified: null },
    });
    const ended = await web.driveApi.completeUpload(first.ws, first.uploadId, first.sent, {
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
    await expect(
        web.driveApi.completeUpload(late.ws, late.uploadId, late.sent),
    ).rejects.toMatchObject({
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
    serves.files = false;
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

/* `bytes` put into the top folder by the queue as the app has it (transfers.ts), until it says it is done or failed. */
function queue({ client, call }: Tab, journal = createMemoryJournal()) {
    const over = new Map<string, (how: string | null) => void>();
    const transfers = createTransferManager({
        rpc: call as unknown as Rpc,
        api: web.driveApi,
        dispatch: web.writeGate.dispatch,
        reach: createReach({ ask: async () => true }),
        signsParts: async () => ({ md5: false }),
        random: () => 0,
        journal,
        // As the app looks them up (lib/drive/transfers/transfers.ts).
        openNodes: async (row) => {
            const { folder, children } = await client.listFolder(row.parentId);
            const begun = 'uploadId' in row ? row : null;
            const replacesId = 'uploadId' in row ? null : row.replacesId;
            if (begun?.node) await client.openNode({ ...begun, ...begun.node, id: begun.nodeId });
            return { parent: folder, replaces: children.find(({ id }) => id === replacesId) };
        },
        onEvent: ({ type, item }) => {
            if (type === 'done' || type === 'failed') over.get(item.id)?.(item.error);
        },
    });
    const put = (parent: DriveNode, name: string, bytes: Uint8Array<ArrayBuffer>) => {
        const file = new File([bytes], name, { lastModified: 1_000 });
        const [id] = transfers.enqueue([{ parent, file }]);
        return new Promise<string | null>((done) => over.set(id!, done));
    };
    /* Retry, for the one file there is. */
    const again = () =>
        new Promise<string | null>((done) => {
            const { id } = transfers.getState().uploads[0]!;
            over.set(id, done);
            void transfers.retry(id);
        });
    /* Another file chosen for the one there is, after a reload. */
    const choose = async (name: string, bytes: Uint8Array<ArrayBuffer>) => {
        const { id } = transfers.getState().uploads[0]!;
        const ended = new Promise<string | null>((done) => over.set(id, done));
        await transfers.attachFile(id, new File([bytes], name, { lastModified: 2_000 }));
        return ended;
    };
    return { put, again, choose, restore: transfers.restore };
}
describe('a file of three parts, each signed for', () => {
    const MB = 1024 * 1024;
    const bytes = new Uint8Array(20 * MB).map((_, at) => (at * 7) & 0xff);
    /* The file as another device of theirs has it, once it checked all there is to check. */
    async function read(who: Someone) {
        const { client, root } = await who.tab();
        const { children } = await client.listFolder(root.id);
        expect(children).toHaveLength(1);
        const [file] = children;
        const version = file!.currentVersion!;
        const sent = [...store].filter(([url]) => url.includes(version.objectId));
        const parts = sent.sort(([a], [b]) => a.localeCompare(b)).map(([, part]) => part);
        const { rows } = await edge.db.$client.query(
            'select hashes, chunk_count as parts from drive_object_hashes join drive_objects on id = object_id',
        );
        const sha256 = (of: Uint8Array) => createHash('sha256').update(of).digest();
        expect(rows).toEqual([{ parts: 3, hashes: Buffer.concat(parts.map(sha256)) }]);
        return { version, checks: (await client.checkNow(children)).get(file!.id) };
    }

    test('lands whole where one arrived damaged, and the first answers to begin and for its addresses were lost', async () => {
        const who = await someone();
        await who.upgrade();
        const tab = await who.tab();
        const puts: string[] = [];
        onTheWay = (url, body) => {
            const part = url.split('/').at(-1)!;
            if (part === '2' && !puts.includes(part)) body[1234]! ^= 1;
            puts.push(part);
        };
        const { fetch } = globalThis;
        const heard = new Set<string>();
        vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) => {
            const answer = await fetch(url, init);
            if (!/uploads(\/[\da-f-]{36}\/parts)?$/.test(url) || heard.has(url)) return answer;
            heard.add(url);
            throw new TypeError('Failed to fetch');
        });
        expect(await queue(tab).put(tab.root, 'coast.bin', bytes)).toBeNull();
        expect(puts.sort()).toEqual(['1', '2', '2', '3']);
        expect(heard.size).toBe(2);
        const { version, checks } = await read(who);
        expect(version.contentSuite).toBe(4);
        expect(checks).toEqual(OWN);
    });

    test('lands under the folder’s new key, which came once it was signed for, and is sent once', async () => {
        const who = await someone();
        await who.upgrade();
        const tab = await who.tab();
        const puts: string[] = [];
        onTheWay = (url) => void puts.push(url);
        const { fetch } = globalThis;
        let changed = false;
        vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
            if (url.endsWith('/complete') && !changed) {
                changed = true;
                const other = await who.tab();
                await other.client.rotate(other.root);
                tab.signs();
            }
            return fetch(url, init);
        });
        expect(await queue(tab).put(tab.root, 'coast.bin', bytes)).toBeNull();
        expect(changed).toBe(true);
        expect(puts).toHaveLength(3);
        const { version, checks } = await read(who);
        expect(version.contentSuite).toBe(4);
        expect(checks).toMatchObject(OWN);
    });
});

test('another file chosen for an upload that had finished unheard is what the file holds afterwards', async () => {
    const who = await someone();
    await who.upgrade();
    const tab = await who.tab();
    const { root } = tab;
    const journal = createMemoryJournal();
    const { fetch } = globalThis;
    let landed!: () => void;
    const first = new Promise<void>((done) => (landed = done));
    let away = false;
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
        // Only its end is lost, and nobody can say so for a while.
        if (away) return Response.json({ code: 'unavailable', message: 'No.' }, { status: 500 });
        const answer = await fetch(url, init);
        if (!String(url).endsWith('/complete')) return answer;
        landed();
        return new Promise(() => {});
    });
    const text = (of: string) => new TextEncoder().encode(of);
    void queue(tab, journal).put(root, 'plan.txt', text('the first plan'));
    await first;
    // The page is opened again.
    const later = queue(tab, journal);
    away = true;
    await later.restore(root.workspaceId);
    await new Promise((done) => setTimeout(done, 200));
    vi.stubGlobal('fetch', fetch);
    expect(await later.choose('plan.txt', text('the plan as it is now'))).toBeNull();

    const { client, call } = await who.tab();
    const { children } = await client.listFolder(root.id);
    expect(children.map(({ name }) => name)).toEqual(['plan.txt']);
    const { id: nodeId, workspaceId, currentVersion } = children[0]!;
    expect(await client.versions(children[0]!)).toHaveLength(2);
    const { contentNonce, objectId } = currentVersion!;
    const [url, part] = [...store].find(([address]) => address.includes(objectId))!;
    const reader = randomUUID();
    await call('driveDownloadOpen', {
        reader,
        workspaceId,
        nodeId,
        version: versionEnvelopeOf(currentVersion!),
        contentNonce,
        hashes: createHash('sha256').update(part).digest('base64url'),
    });
    const read = await call('driveDownloadChunk', {
        reader,
        index: 0,
        url,
    });
    expect(new TextDecoder().decode(read.ok ? read.plaintext : undefined)).toBe(
        'the plan as it is now',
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

    test('has an upload in the earlier form refused, and it goes in the newer one once it is tried again', async () => {
        const who = await someone();
        const tab = await who.tab();
        await who.upgrade();
        const uploads = queue(tab);
        const bytes = new TextEncoder().encode('hello');
        expect(await uploads.put(tab.root, 'plan.txt', bytes)).toBe('Update HushOS to upload.');
        expect(await uploads.again()).toBeNull();
        expect(await readBack(who)).toEqual({ 'plan.txt': OWN });
        const { rows } = await edge.db.$client.query('select content_suite from drive_objects');
        expect(rows).toEqual([{ content_suite: 4 }]);
    });

    test('has a version it restores refused as one of several, and sends that one again', async () => {
        const who = await someone();
        const tab = await who.tab();
        const file = await land(tab, tab.root, 'plan.txt');
        const over = await land(tab, tab.root, 'plan.txt', file);
        await who.upgrade();
        sent = [];
        const back = await tab.client.restoreVersion(over, file.currentVersion!.id);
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
