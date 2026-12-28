import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import type { driveRepository } from '@hushos/db';
import type { SignatureHalves } from '@hushos/drive/api';
import type * as dbHelpers from '../../../../../packages/db/test/helpers';
import type * as signedWrites from '../../../../../packages/db/test/signed';
import type * as writingV2 from '../../../../../packages/db/test/writing';
import { loadEdge, type Edge } from '@/test/auth-edge.server';

/*
 * Signatures in version 2 over HTTP and Postgres: a member of a family on version 3 keys writes in its folder
 * with both halves in the request, another member is handed the lattice ones, and an app that still signs with
 * the keys from before an upgrade is told so as every released app understands it. What the server checks of a
 * signature is tested in packages/db (drive.version2.test.ts).
 */

vi.mock('../../../../../packages/drive/src/storage', async (original) => ({
    ...(await original<object>()),
    primaryStore: () => ({
        createMultipart: async () => `mp-${randomUUID()}`,
        abortMultipart: async () => {},
        presignPart: async () => 'https://store.test/part',
        completeMultipart: async () => ({ size: 4112 }),
    }),
}));

let edge: Edge;
let drive: typeof driveRepository;
let helpers: typeof dbHelpers;
let signed: typeof signedWrites;
let writing: typeof writingV2;

type Person = { userId: string; cookie: string };
let sam: Person;
let maya: Person;
let ws: string;
let top: { id: string; keyEpoch: number };

beforeAll(async () => {
    edge = await loadEdge({ GROUPS_ENABLED: 'true' });
    // After loadEdge: these open the database it chose.
    ({ driveRepository: drive } = await import('@hushos/db'));
    helpers = await import('../../../../../packages/db/test/helpers');
    signed = await import('../../../../../packages/db/test/signed');
    writing = await import('../../../../../packages/db/test/writing');
});
beforeEach(async () => {
    await edge.resetDatabase();
    [sam, maya] = [await someone(), await someone()];
    const { areaIds } = await helpers.createTestFamily({
        organizerId: maya.userId,
        members: [{ userId: sam.userId }],
    });
    ws = areaIds[0]!;
    for (const { userId } of [maya, sam])
        await helpers.holdOwnWorkspace({ userId, workspaceId: ws });
    const made = await signed.createRoot({
        workspaceId: ws,
        userId: maya.userId,
        id: randomUUID(),
        envelopes: {
            keyEpoch: await epoch(),
            parentKeyEpoch: 1,
            keyEnvelope: randomBytes(72),
            metadataEnvelope: randomBytes(296),
        },
    });
    if (made.status !== 'created') throw new Error(made.status);
    top = made.root;
    // Sam's account upgraded; Maya's hasn't yet.
    await writing.onSigningVersion3(sam.userId);
});
afterAll(() => edge.closeDatabase());

const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64url');
const epoch = async () => (await drive.allocateKeyEpochs(ws, 1))!.from;
async function someone(): Promise<Person> {
    const who = await edge.account();
    const cookie = (await edge.signIn(who)).session!;
    await edge.db.$client.query('delete from account_identities where user_id = $1', [who.userId]);
    await helpers.createTestIdentity(who.userId);
    return { userId: who.userId, cookie };
}
const post = (who: Person | null, path: string, body: object) =>
    edge.call('POST', path, body, {
        cookie: who?.cookie ?? null,
        api: '/api/drive',
        headers: { 'hushos-client': 'web/99.0.0' },
    });
const rowOf = async (id: string) =>
    (await edge.db.select().from(edge.schema.driveNodes)).find((row) => row.id === id)!;
const askHalves = (who: Person | null, ids: string[]) =>
    post(who, `/workspaces/${ws}/signature-halves`, { ids });
/* A new item's id as a client makes one: from a seed, for this drive (madeFor). */
async function made(kind: 'node' | 'version' | 'object') {
    const { scopedId } = await import('@hushos/db');
    const idSeed = b64(randomBytes(16));
    return { id: scopedId(kind, ws, idSeed)!, idSeed };
}
async function envelopes(pen: writingV2.Pen, id: string, kind: 'folder' | 'file') {
    const metadataEnvelope = randomBytes(296);
    const statement = { workspaceId: ws, nodeId: id, kind, metadataVersion: 1 };
    return {
        keyEpoch: await epoch(),
        parentKeyEpoch: top.keyEpoch,
        keyEnvelope: b64(randomBytes(72)),
        metadataEnvelope: b64(metadataEnvelope),
        metadataSignature: b64(await pen.name(statement, metadataEnvelope)),
    };
}
const wire = (sent: Awaited<ReturnType<ReturnType<typeof writingV2.penV2>['sent']>>) =>
    ({
        batches: sent.batches.map(({ count, signature }) => ({ count, signature: b64(signature) })),
        records: sent.records.map(({ id, path, ...at }) => ({
            ...at,
            id: b64(id),
            path: b64(path),
        })),
    }) satisfies SignatureHalves;
/* Three folders by Sam in one request, and the halves that go with it. */
async function threeFolders() {
    const pen = writing.penV2(sam.userId);
    const folders = [];
    for (let at = 0; at < 3; at++) {
        const node = await made('node');
        folders.push({ ...node, parentId: top.id, ...(await envelopes(pen, node.id, 'folder')) });
    }
    return { folders, halves: wire(await pen.sent()) };
}

describe('halves', () => {
    test('come with a write, and go to whoever in the family asks by the signatures they were served', async () => {
        const { folders, halves } = await threeFolders();
        const reply = await post(sam, '/folders', { workspaceId: ws, folders, halves });
        expect(reply.status).toBe(200);
        const ids = (reply.body.nodes as { metadataSignature: string }[]).map((node) =>
            createHash('sha256')
                .update(Buffer.from(node.metadataSignature, 'base64url').subarray(-64))
                .digest('base64url'),
        );
        const answer = await askHalves(maya, [ids[0]!, b64(randomBytes(32)), ids[2]!]);
        expect(answer.status).toBe(200);
        // The one nobody stored is left out, and nothing says whose they are.
        expect(Object.keys(answer.body).sort()).toEqual(['batches', 'records']);
        expect(answer.body.batches).toEqual(halves.batches);
        expect(answer.body.records).toHaveLength(2);
        expect(answer.body.records).toEqual(
            expect.arrayContaining([halves.records[0], halves.records[2]]),
        );
    });

    test('go to nobody who can read nothing in that drive', async () => {
        const [stranger, ids] = [await someone(), [b64(randomBytes(32))]];
        expect((await askHalves(stranger, ids)).status).toBe(404);
        expect((await askHalves(null, ids)).status).toBe(401);
        expect((await askHalves(maya, ids)).body).toEqual({ batches: [], records: [] });
    });

    test('are asked for 64 at a time', async () => {
        const ids = Array.from({ length: 65 }, () => b64(randomBytes(32)));
        expect((await askHalves(maya, ids)).status).toBe(400);
        expect((await askHalves(maya, ids.slice(1))).status).toBe(200);
    });
});

/*
 * The other writes, one after another: each is stored only if the halves in its request get as far as the check,
 * so one that loses them on the way is refused here (drive.version2.test.ts has their rules).
 */
test('a new name, an upload, a copy and an upload attached beside all bring theirs', async () => {
    const send = async (path: string, pen: ReturnType<typeof writingV2.penV2>, body: object) => {
        const halves = wire(await pen.sent());
        const reply = await post(sam, path, { workspaceId: ws, ...body, halves });
        return { status: reply.status, body: reply.body };
    };
    const version = async (pen: writingV2.Pen, nodeId: string, objectId: string, id: string) => {
        const contentKeyEnvelope = randomBytes(84);
        const at = { workspaceId: ws, nodeId, versionId: id, objectId, contentSuite: 3 };
        const versionSignature = b64(await pen.version(at, contentKeyEnvelope));
        return { contentKeyEnvelope: b64(contentKeyEnvelope), versionSignature };
    };
    const renamed = async (pen: writingV2.Pen, nodeId: string, metadataVersion: number) => {
        const metadataEnvelope = randomBytes(296);
        const at = { workspaceId: ws, nodeId, kind: 'file' as const };
        const signature = await pen.name(
            { ...at, metadataVersion: metadataVersion + 1 },
            metadataEnvelope,
        );
        const { keyEpoch } = await rowOf(nodeId);
        return {
            metadataVersion,
            keyEpoch,
            metadataEnvelope: b64(metadataEnvelope),
            metadataSignature: b64(signature),
        };
    };
    const begin = async () => {
        const pen = writing.penV2(sam.userId);
        const [node, file, object] = [
            await made('node'),
            await made('version'),
            await made('object'),
        ];
        const reply = await send('/uploads', pen, {
            node: {
                existing: false,
                ...node,
                parentId: top.id,
                ...(await envelopes(pen, node.id, 'file')),
            },
            versionId: file.id,
            versionIdSeed: file.idSeed,
            objectId: object.id,
            objectIdSeed: object.idSeed,
            ...(await version(pen, node.id, object.id, file.id)),
            contentNonce: b64(randomBytes(16)),
            contentSuite: 3,
            chunkCount: 1,
            ciphertextSize: '4112',
        });
        expect(reply).toMatchObject({ status: 200 });
        const uploadId: string = reply.body.upload.id;
        return { uploadId, nodeId: node.id, versionId: file.id, objectId: object.id };
    };
    const parts = [{ partNumber: 1, etag: 'one' }];

    const first = await begin();
    let pen = writing.penV2(sam.userId);
    const name = await renamed(pen, first.nodeId, 1);
    const ended = await send(`/uploads/${first.uploadId}/complete`, pen, { parts, name });
    expect(ended).toMatchObject({ status: 200, body: { node: { metadataVersion: 2 } } });

    pen = writing.penV2(sam.userId);
    const again = await send(
        `/nodes/${first.nodeId}/metadata`,
        pen,
        await renamed(pen, first.nodeId, 2),
    );
    expect(again).toMatchObject({ status: 200, body: { node: { metadataVersion: 3 } } });

    pen = writing.penV2(sam.userId);
    const [copy, copied] = [await made('node'), await made('version')];
    const twin = await send(`/nodes/${first.nodeId}/copy`, pen, {
        sourceVersionId: first.versionId,
        node: { ...copy, parentId: top.id, ...(await envelopes(pen, copy.id, 'file')) },
        versionId: copied.id,
        versionIdSeed: copied.idSeed,
        ...(await version(pen, copy.id, first.objectId, copied.id)),
    });
    expect(twin).toMatchObject({ status: 200, body: { node: { id: copy.id } } });

    // The folder's key changes while the bytes are on their way.
    const late = await begin();
    await edge.db.$client.query('update drive_nodes set key_epoch = key_epoch + 1 where id = $1', [
        top.id,
    ]);
    top = await rowOf(top.id);
    const conflicted = await post(sam, `/uploads/${late.uploadId}/complete`, {
        workspaceId: ws,
        parts,
    });
    expect(conflicted.status).toBe(409);
    pen = writing.penV2(sam.userId);
    const beside = await made('node');
    const attached = await send(`/uploads/${late.uploadId}/attach`, pen, {
        attach: {
            mode: 'sibling',
            node: { ...beside, parentId: top.id, ...(await envelopes(pen, beside.id, 'file')) },
            ...(await version(pen, beside.id, late.objectId, late.versionId)),
        },
    });
    expect(attached).toMatchObject({ status: 200, body: { node: { id: beside.id } } });
});

describe('an app that signs with the keys from before the upgrade', () => {
    const upgraded = { code: 'bad-signature', data: { identity: 'upgraded' } };

    test('is refused as for a signature by other keys, and told why', async () => {
        const node = await made('node');
        const folders = [
            {
                ...node,
                parentId: top.id,
                ...(await envelopes(writing.penV1(sam.userId), node.id, 'folder')),
            },
        ];
        const reply = await post(sam, '/folders', { workspaceId: ws, folders });
        // Never 401, 404 or 410, by which a released app would sign out or take the item for gone.
        expect(reply.status).toBe(400);
        expect(reply.body).toMatchObject(upgraded);
    });

    test('hears the same of each file of a backup’s batch', async () => {
        const pen = writing.penV1(sam.userId);
        const [node, version, object] = [
            await made('node'),
            await made('version'),
            await made('object'),
        ];
        const contentKeyEnvelope = randomBytes(84);
        const at = {
            workspaceId: ws,
            nodeId: node.id,
            versionId: version.id,
            objectId: object.id,
            contentSuite: 3,
        };
        const audience = drive.audienceDigest((await drive.audienceOf(ws, top.id))!);
        const reply = await post(sam, '/uploads/begin-batch', {
            workspaceId: ws,
            parentId: top.id,
            audience: b64(audience),
            files: [
                {
                    node: { existing: false, ...node, ...(await envelopes(pen, node.id, 'file')) },
                    versionId: version.id,
                    versionIdSeed: version.idSeed,
                    objectId: object.id,
                    objectIdSeed: object.idSeed,
                    contentKeyEnvelope: b64(contentKeyEnvelope),
                    versionSignature: b64(await pen.version(at, contentKeyEnvelope)),
                    contentNonce: b64(randomBytes(16)),
                    contentSuite: 3,
                    chunkCount: 1,
                    ciphertextSize: '4112',
                },
            ],
        });
        expect(reply.status).toBe(200);
        expect(reply.body.results).toMatchObject([
            { id: version.id, status: 'refused', ...upgraded },
        ]);
    });
});
