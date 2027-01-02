import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import type { driveRepository } from '@hushos/db';
import type { SignatureHalves } from '@hushos/drive/api';
import type * as dbHelpers from '../../../../../packages/db/test/helpers';
import type * as historyDevice from '../../../../../packages/db/test/history-device';
import type * as keptDevice from '../../../../../packages/db/test/kept-device';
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
let devices: typeof historyDevice;
let kept: typeof keptDevice;

type Person = { userId: string; cookie: string };
let sam: Person;
let maya: Person;
let ws: string;
let top: { id: string; keyEpoch: number };

beforeAll(async () => {
    // The second: restoring versions, off until it is switched on.
    edge = await loadEdge({ GROUPS_ENABLED: 'true', DRIVE_PAST_KEYS_ENABLED: 'true' });
    // After loadEdge: these open the database it chose.
    ({ driveRepository: drive } = await import('@hushos/db'));
    helpers = await import('../../../../../packages/db/test/helpers');
    signed = await import('../../../../../packages/db/test/signed');
    writing = await import('../../../../../packages/db/test/writing');
    devices = await import('../../../../../packages/db/test/history-device');
    kept = await import('../../../../../packages/db/test/kept-device');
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
const wire = (sent: Parameters<typeof writing.onWire>[0]): SignatureHalves => writing.onWire(sent);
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

/* A request by Sam with the halves of what `pen` signed for it. */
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
/* An upload begun by Sam, of a new file or of a new version of one. */
const begin = async (of?: { id: string; currentVersionId: string | null }) => {
    const pen = writing.penV2(sam.userId);
    const [node, file, object] = [
        of ?? (await made('node')),
        await made('version'),
        await made('object'),
    ];
    const reply = await send('/uploads', pen, {
        node: of
            ? {
                  existing: true,
                  id: of.id,
                  keyEpoch: (await rowOf(of.id)).keyEpoch,
                  expectedVersionId: of.currentVersionId,
              }
            : {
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

/*
 * The other writes, one after another: each is stored only if the halves in its request get as far as the check,
 * so one that loses them on the way is refused here (drive.version2.test.ts has their rules).
 */
test('a new name, an upload, a copy and an upload attached beside all bring theirs', async () => {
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

/* The answer to new keys names the state of an upload that takes none. */
test('an upload that is still being completed says so to whoever attaches it', async () => {
    const { uploadId, versionId, objectId } = await begin();
    await edge.db.$client.query(
        "update drive_uploads set status = 'completing', completing_at = now() where id = $1",
        [uploadId],
    );
    const pen = writing.penV2(sam.userId);
    const beside = await made('node');
    const attach = {
        mode: 'sibling',
        node: { ...beside, parentId: top.id, ...(await envelopes(pen, beside.id, 'file')) },
        ...(await version(pen, beside.id, objectId, versionId)),
    };
    const audience = b64(drive.audienceDigest((await drive.audienceOf(ws, top.id))!));
    const reply = await send('/uploads/attach-batch', pen, {
        uploads: [{ id: uploadId, audience, attach }],
    });
    expect(reply).toMatchObject({
        status: 200,
        body: { results: [{ id: uploadId, code: 'conflict', data: { status: 'completing' } }] },
    });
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

    test('and of each version it restores, where what was restored before it stays', async () => {
        const land = async (of?: Parameters<typeof begin>[0]) => {
            const { uploadId, versionId, objectId } = await begin(of);
            const ended = await post(sam, `/uploads/${uploadId}/complete`, {
                workspaceId: ws,
                parts,
            });
            expect(ended.status).toBe(200);
            return { node: await rowOf(ended.body.node.id), versionId, objectId };
        };
        /* A file with an earlier version, and the request that restores it as `by` signs. */
        const toRestore = async (by: writingV2.Pen) => {
            const past = await land();
            const { node } = await land(past.node);
            const now = await made('version');
            return {
                nodeId: node.id,
                keyEnvelope: b64(node.keyEnvelope!),
                fromVersionId: past.versionId,
                expectedVersionId: node.currentVersionId,
                versionId: now.id,
                versionIdSeed: now.idSeed,
                ...(await version(by, node.id, past.objectId, now.id)),
            };
        };
        const restore = (pen: ReturnType<typeof writingV2.penV2>, files: object[]) =>
            send(`/workspaces/${ws}/versions/restore`, pen, { files });
        let pen = writing.penV2(sam.userId);
        // The second as an app signs that hasn't noticed the upgrade.
        const files = [await toRestore(pen), await toRestore(writing.penV1(sam.userId))] as const;
        const reply = await restore(pen, [...files]);
        expect(reply.status).toBe(200);
        expect(reply.body.results).toMatchObject([
            { id: files[0].nodeId, status: 'restored' },
            { id: files[1].nodeId, status: 'refused', reason: 'bad-signature', ...upgraded },
        ]);
        expect((await rowOf(files[0].nodeId)).currentVersionId).toBe(files[0].versionId);

        // The database fails one of them: the other's answer stands. A lone one's request fails, as any would.
        pen = writing.penV2(sam.userId);
        const [failing, other] = [await toRestore(pen), await toRestore(pen)];
        const ask = (statement: string) => edge.db.$client.query(statement);
        await ask(
            `alter table file_versions add constraint fails check (id <> '${failing.versionId}')`,
        );
        try {
            expect((await restore(pen, [failing])).status).toBe(503);
            expect((await restore(pen, [other, failing])).body.results).toMatchObject([
                { id: other.nodeId, status: 'restored' },
                { id: failing.nodeId, status: 'refused', code: 'unavailable' },
            ]);
        } finally {
            await ask('alter table file_versions drop constraint fails');
        }

        // The database made them, and only its answer to the first was lost: both are told as restored.
        pen = writing.penV2(sam.userId);
        const both = [await toRestore(pen), await toRestore(pen)] as const;
        const real = edge.db.transaction.bind(edge.db) as (...args: unknown[]) => Promise<unknown>;
        let losses = 0;
        const lost = vi.spyOn(edge.db, 'transaction').mockImplementation((async (
            ...args: unknown[]
        ) => {
            const result = await real(...args);
            const { currentVersionId } = await rowOf(both[0].nodeId);
            if (currentVersionId === both[0].versionId && !losses++)
                throw new Error('Connection terminated');
            return result;
        }) as never);
        const told = await restore(pen, [...both]);
        lost.mockRestore();
        expect(losses).toBeGreaterThan(0);
        expect(told.body.results).toMatchObject(
            both.map(({ nodeId, versionId }) => ({
                id: nodeId,
                status: 'restored',
                node: { id: nodeId, currentVersion: { id: versionId } },
            })),
        );
    });
});

describe('a key change', () => {
    /* A batch as its request says it. */
    const said = (value: unknown): unknown =>
        value instanceof Uint8Array
            ? b64(value)
            : Array.isArray(value)
              ? value.map(said)
              : value && typeof value === 'object'
                ? Object.fromEntries(
                      // What is false is left out, as the apps do.
                      Object.entries(value).flatMap(([key, each]) =>
                          each === false ? [] : [[key, said(each)]],
                      ),
                  )
                : value;
    /* A folder of Maya's with two files, the first with an earlier version, whose key `by` changes. */
    async function changing(by: Person) {
        const drives = kept.driveOf(ws, maya.userId);
        const parent = { id: top.id, key: randomBytes(32), epoch: top.keyEpoch };
        const folder = await drives.folder(parent);
        const [file, other] = [await drives.file(folder), await drives.file(folder)];
        await devices.older(drives, file, maya.userId);
        const run = await devices.change(drives, folder, by.userId);
        const above = await run.send(folder, parent);
        expect(above.status).toBe('ok');
        const work = async (who: Person) => {
            const path = `/nodes/${folder.id}/rotation/work?workspaceId=${ws}&pastKeys=1`;
            const reply = await edge.call('GET', path, undefined, {
                cookie: who.cookie,
                api: '/api/drive',
                headers: { 'hushos-client': 'web/99.0.0' },
            });
            expect(reply.status).toBe(200);
            return (reply.body.nodes as { id: string; history?: { list?: number } }[]).find(
                ({ id }) => id === file.id,
            )!;
        };
        const send = ({ nodes, halves }: historyDevice.Batch) =>
            post(by, `/nodes/${folder.id}/rotation/nodes?pastKeys=1`, {
                workspaceId: ws,
                nodes: said(nodes),
                halves: halves && wire(writing.sentOf(halves)),
            });
        return { drives, parent, folder, file, other, run, above: above.now, work, send };
    }

    test('brings the halves of its records and lists, and hears which list its keys sign', async () => {
        const { drives, file, run, above, work, send } = await changing(sam);
        expect((await work(sam)).history!.list).toBe(2);
        expect((await work(maya)).history).not.toHaveProperty('list');
        const asked = await post(sam, `/nodes/${run.rootId}/rotation/items?pastKeys=1`, {
            workspaceId: ws,
            items: [file.id],
        });
        expect(asked.body.nodes).toMatchObject([{ id: file.id, history: { list: 2 } }]);
        const batch = await devices.batchOf(
            run,
            file,
            above,
            devices.signs(drives, file, sam.userId),
        );
        const reply = await send(batch);
        expect(reply).toMatchObject({
            status: 200,
            body: { results: [{ id: file.id, status: 'ok' }] },
        });
        expect(await rowOf(file.id)).toMatchObject({
            metadataSignerId: sam.userId,
            metadataOriginSignerId: maya.userId,
        });
        const [entry] = await devices.entriesOf(file.id);
        expect(entry!.signature).toHaveLength(76);
        // Its folder's and its own, two of them, and the list's.
        expect(await writing.wholeSignatures()).toEqual({ held: 4, bare: 0, halves: 4 });
        // The answer was lost, and the same bytes come again.
        const again = await send(batch);
        expect(again.body.results ?? again.body.data.results).toEqual([
            { id: file.id, status: 'stale' },
        ]);
    });

    test('signed before the upgrade is refused item by item, and says why', async () => {
        const { file, other, run, above, send } = await changing(maya);
        const [first, late] = [
            await devices.batchOf(run, other, above),
            await devices.batchOf(run, file, above),
        ];
        expect((await send(first)).status).toBe(200);
        await writing.onSigningVersion3(maya.userId);
        const reply = await send({ ...first, nodes: [...first.nodes, ...late.nodes] });
        expect(reply).toMatchObject({
            status: 400,
            body: {
                code: 'bad-signature',
                data: {
                    identity: 'upgraded',
                    results: [
                        { id: other.id, status: 'stale' },
                        { id: file.id, status: 'bad-signature', identity: 'upgraded' },
                    ],
                },
            },
        });
    });

    test('with something that is no signature is refused for that item alone', async () => {
        const { drives, file, other, run, above, send } = await changing(sam);
        const batch = (of: keptDevice.Item) =>
            devices.batchOf(run, of, above, devices.signs(drives, of, sam.userId));
        const signature = (length: number, ...head: number[]) => {
            const bytes = randomBytes(length);
            bytes.set([...head, ...Buffer.alloc(12 - head.length)]);
            return bytes;
        };
        // Under no key version, by a link without its id, and in a form nobody has.
        const wrong = [
            [2, 1, 1],
            [2, 1, 2, 0, 0, 0, 0, 2],
            [2, 9, 1, 0, 0, 0, 0, 2],
        ].map((head) => signature(76, ...head));
        type Rotated = NonNullable<historyDevice.Batch['nodes'][number]['rotated']>;
        const places: Record<string, (rotated: Rotated, bytes: Buffer) => void> = {
            closes: ({ ring }, bytes) => void (ring!.closes[0]!.signature = bytes),
            rekey: ({ versions }, bytes) => void (versions[0]!.rekey!.signature = bytes),
            signature: (rotated, bytes) => {
                rotated.metadataRekey = null;
                rotated.metadataSignature = bytes;
            },
        };
        const second = await batch(other);
        // Of a link's length it is no such request: nothing of it is looked at.
        const stood = [await rowOf(file.id), await rowOf(other.id)];
        for (const put of Object.values(places)) {
            const first = await batch(file);
            put(first.nodes[0]!.rotated!, signature(92, 2, 1, 2, 0, 0, 0, 0, 2));
            const nodes = [...second.nodes, ...first.nodes];
            const halves = writing.bothHalves(second.halves!, first.halves!);
            expect(await send({ ...first, nodes, halves })).toMatchObject({
                status: 400,
                body: { code: 'invalid' },
            });
        }
        expect([await rowOf(file.id), await rowOf(other.id)]).toEqual(stood);
        let landed = 'ok';
        for (const [place, put] of Object.entries(places))
            for (const [at, bytes] of wrong.entries()) {
                const first = await batch(file);
                put(first.nodes[0]!.rotated!, bytes);
                const halves = writing.bothHalves(first.halves!, second.halves!);
                const reply = await send({
                    ...first,
                    nodes: [...first.nodes, ...second.nodes],
                    halves,
                });
                const results = [
                    { id: file.id, status: 'bad-signature' },
                    { id: other.id, status: landed },
                ];
                expect(reply, `${place}, ${at}`).toMatchObject({
                    status: 400,
                    body: { code: 'bad-signature', data: { results } },
                });
                // What came after it is there already from the first time on.
                landed = 'stale';
            }
        expect((await send(await batch(file))).body.results).toEqual([
            { id: file.id, status: 'ok' },
        ]);
    });

    test('that drops what a link signed says who dropped it, also after the next one', async () => {
        const { drives, folder, parent, other, run, above, file } = await changing(sam);
        await writing.writtenInVersion2(other.id, { link: randomUUID(), holder: maya.userId });
        const shown = async () => {
            const reply = await edge.call(
                'GET',
                `/nodes/${folder.id}/children?workspaceId=${ws}`,
                undefined,
                {
                    cookie: maya.cookie,
                    api: '/api/drive',
                    headers: { 'hushos-client': 'web/99.0.0' },
                },
            );
            expect(reply.status).toBe(200);
            const { metadataOriginDropped, currentVersion } = (
                reply.body.children as {
                    id: string;
                    metadataOriginDropped: unknown;
                    currentVersion: { originDropped: unknown };
                }[]
            ).find(({ id }) => id === other.id)!;
            return [metadataOriginDropped, currentVersion.originDropped];
        };
        const signs = (of: keptDevice.Item) => devices.signs(drives, of, sam.userId);
        // It is kept first, and can be dropped only from there.
        const once = await run.send(other, above);
        const beside = await run.send(file, above, signs(file));
        expect([once.status, beside.status, await run.finish()]).toEqual(['ok', 'ok', true]);
        expect(await shown()).toEqual([null, null]);

        const next = await devices.change(drives, above, sam.userId);
        const above2 = await next.send(above, parent);
        const dropped = await next.send(once.now, above2.now, {
            over: async (key) => ({
                metadataDropOrigin: true,
                versions: (await drives.resealed(once.now, key)).map((version) => ({
                    ...version,
                    dropOrigin: true,
                })),
            }),
        });
        expect(dropped.status).toBe('ok');
        const bySam = { by: { id: sam.userId } };
        expect(await shown()).toEqual([bySam, bySam]);

        const last = await next.send(beside.now, above2.now, signs(beside.now));
        expect([last.status, await next.finish()]).toEqual(['ok', true]);
        const after = await devices.change(drives, above2.now, maya.userId);
        const above3 = await after.send(above2.now, parent);
        expect((await after.send(dropped.now, above3.now)).status).toBe('ok');
        expect(await shown()).toEqual([bySam, bySam]);
    });
});
