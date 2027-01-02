import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import type * as dbHelpers from '../../../../../packages/db/test/helpers';
import type { Sending } from '../../../../../packages/db/test/uploads-v4';
import type * as uploadsV4 from '../../../../../packages/db/test/uploads-v4';
import type * as writingV2 from '../../../../../packages/db/test/writing';
import type * as driveFixtures from '../../../../../packages/drive/test/fixtures';
import { loadEdge, type Edge } from '@/test/auth-edge.server';
import { signedIn } from '@/test/drive-edge.server';

/*
 * Uploads in content suite 4 over HTTP, as the apps will send them for years: the fields, the codes and what is beside
 * them. What is taken and refused is decided in packages/db (upload-parts.test.ts).
 */
const open = vi.hoisted(() => ({ identity: false, files: true }));
vi.mock('@hushos/env/identity-v3', () => ({ identityV3: open }));
/* The parts at the store, each with its size; null once they are one object. */
const store = vi.hoisted(() => ({
    parts: new Map<number, number>() as Map<number, number> | null,
    /* The size of the one object, once there is one. */
    object: null as number | null,
    fails: null as Error | null,
    /* What happens once the store has said what it lists. */
    listed: null as (() => unknown) | null,
    /* What each upload was opened there with. */
    opened: [] as unknown[],
    /* Whether they stay as others are finished: every upload here has the same. */
    kept: false,
}));
/* How the store was found to check parts; null: it hasn't answered yet. */
const check = vi.hoisted(() => ({ form: 'off' as string | null }));
vi.mock('../../../../../packages/drive/src/part-check-watch', () => ({
    partCheck: () => ({ now: async () => check.form, known: () => check.form }),
}));
vi.mock('../../../../../packages/drive/src/storage', async (original) => ({
    ...(await original<object>()),
    primaryStore: () => ({
        createMultipart: async (_key: string, _type?: string, held?: unknown) => {
            store.opened.push(held);
            return 'mp';
        },
        abortMultipart: async () => {},
        presignPart: async (_key: string, _id: string, part: number, length: number) =>
            `https://store.test/part/${part}?length=${length}`,
        listParts: async () => {
            if (store.fails) throw store.fails;
            const then = store.listed;
            store.listed = null;
            await then?.();
            if (!store.parts) return null;
            return [...store.parts].map(([partNumber, size]) => ({
                partNumber,
                size,
                etag: `"${partNumber}"`,
            }));
        },
        completeMultipart: async (_key: string, _id: string, parts: { partNumber: number }[]) => {
            const sizes = store.parts!;
            if (!store.kept) store.parts = null;
            store.object = parts.reduce((sum, { partNumber }) => sum + sizes.get(partNumber)!, 0);
            return { size: store.object };
        },
        head: async () => (store.object === null ? null : { size: store.object }),
    }),
}));

let edge: Edge;
let helpers: typeof dbHelpers;
let fixtures: typeof driveFixtures;
let uploads: typeof uploadsV4;
let writing: typeof writingV2;
beforeAll(async () => {
    edge = await loadEdge();
    helpers = await import('../../../../../packages/db/test/helpers');
    fixtures = await import('../../../../../packages/drive/test/fixtures');
    uploads = await import('../../../../../packages/db/test/uploads-v4');
    writing = await import('../../../../../packages/db/test/writing');
});
type Who = Awaited<ReturnType<typeof signedIn>>;
let owner: Who;
let top: { id: string; keyEpoch: number };
beforeEach(async () => {
    open.files = true;
    check.form = 'off';
    store.parts = new Map();
    store.object = store.fails = store.listed = null;
    [store.kept, store.opened] = [false, []];
    await edge.resetDatabase();
    owner = await signedIn(edge);
    await helpers.holdOwnWorkspace(owner);
    top = await fixtures.root({ ...owner, email: '' });
    await writing.onSigningVersion3(owner.userId);
});
afterAll(() => edge.closeDatabase());

const send = (chunks: number) =>
    uploads.sending(
        owner.workspaceId,
        owner.userId,
        { into: { id: top.id, key: randomBytes(32), epoch: top.keyEpoch } },
        { chunks },
    );
const post = (path: string, body: object) =>
    edge.call(
        'POST',
        path,
        { workspaceId: owner.workspaceId, ...body },
        { cookie: owner.cookie, api: '/api/drive' },
    );
const PART = 8 * 1024 * 1024 + 16;
const addressOf = (partNumber: number, length = PART) => ({
    partNumber,
    length,
    url: `https://store.test/part/${partNumber}?length=${length}`,
    headers: [],
});

test('from begin to the file: addresses for hashes, the signature with the last, and no parts at the end', async () => {
    const file = await send(3);
    const begun = await post('/uploads', await file.body([1]));
    expect(begun.status).toBe(200);
    expect(begun.body).toEqual({
        upload: expect.objectContaining({ objectId: file.objectId, status: 'open', chunkCount: 3 }),
        parts: [addressOf(1)],
        urlExpiresAt: expect.any(String),
    });
    const at = `/uploads/${begun.body.upload.id}`;
    expect(
        (await post(`${at}/parts`, uploads.asBody({ parts: file.parts([2]), signature: null })))
            .body,
    ).toEqual({
        parts: [addressOf(2)],
        urlExpiresAt: expect.any(String),
        uploadExpiresAt: expect.any(String),
        signed: false,
    });
    const last = await post(`${at}/parts`, uploads.asBody(await file.signed([3, 1])));
    expect(last.body).toMatchObject({ parts: [addressOf(3, 4096), addressOf(1)], signed: true });
    store.parts = new Map([
        [1, PART],
        [2, PART],
        [3, 4096],
    ]);
    const done = await post(`${at}/complete`, {});
    expect(done.status).toBe(200);
    expect(done.body).toMatchObject({
        status: 'completed',
        published: true,
        node: { currentVersion: { contentSuite: 4, contentRoot: file.root.toString('base64url') } },
    });
});

describe('refused, with what the app needs to go on', () => {
    async function begun(chunks = 3) {
        const file = await send(chunks);
        const { body } = await post('/uploads', await file.body([1]));
        return { file, at: `/uploads/${body.upload.id}` };
    }
    const code = (reply: { status: number; body: { code?: string; data?: unknown } }) => [
        reply.status,
        reply.body.code,
        reply.body.data,
    ];

    test('another hash for a part', async () => {
        const { at } = await begun();
        const parts = [{ partNumber: 1, sha256: randomBytes(32).toString('base64url') }];
        expect(code(await post(`${at}/parts`, { parts }))).toEqual([
            409,
            'hash-changed',
            { parts: [1] },
        ]);
    });
    test('the last hash without the signature, and the signature before the last hash', async () => {
        const { file, at } = await begun();
        const both = uploads.asBody({ parts: file.parts([2, 3]), signature: null });
        expect(code(await post(`${at}/parts`, both))).toEqual([409, 'signature-due', undefined]);
        const early = uploads.asBody(await file.signed([2]));
        expect(code(await post(`${at}/parts`, early))).toEqual([
            409,
            'parts-due',
            { parts: [3], count: 1 },
        ]);
    });
    test('a signature over other bytes, at begin and later: the server’s root is said', async () => {
        const { file, at } = await begun(2);
        const wrong = { root: randomBytes(32) };
        const contentRoot = (of: typeof file) => ({ contentRoot: of.root.toString('base64url') });
        const last = uploads.asBody(await file.signed([2], wrong));
        expect(code(await post(`${at}/parts`, last))).toEqual([
            400,
            'bad-signature',
            contentRoot(file),
        ]);
        const small = await send(1);
        const body = await small.body([1], { with: 'signature', ...wrong });
        expect(code(await post('/uploads', body))).toEqual([
            400,
            'bad-signature',
            contentRoot(small),
        ]);
    });
    test('completed before every part is at the store, or before it is signed: it stays open', async () => {
        const { file, at } = await begun(2);
        // One that arrived cut short is as good as none.
        store.parts = new Map([[1, PART - 1]]);
        expect(code(await post(`${at}/complete`, {}))).toEqual([
            409,
            'parts-due',
            { parts: [1, 2], count: 2 },
        ]);
        store.parts = new Map([
            [1, PART],
            [2, 4096],
        ]);
        expect(code(await post(`${at}/complete`, {}))).toEqual([409, 'signature-due', undefined]);
        await post(`${at}/parts`, uploads.asBody(await file.signed([2])));
        expect((await post(`${at}/complete`, {})).status).toBe(200);
    });
    const reserved = async () =>
        (await edge.db.select().from(edge.schema.workspaceStorage)).find(
            (row) => row.workspaceId === owner.workspaceId,
        )!.reservedBytes;
    const state = (at: string) =>
        edge.call('GET', `${at}?workspaceId=${owner.workspaceId}`, undefined, {
            cookie: owner.cookie,
            api: '/api/drive',
        });
    const complete = (at: string) => post(`${at}/complete`, {});
    test.each([
        ['at its end', complete],
        ['as it is gone on with', state],
    ])('one the store has lost, %s: it starts over, and its space is free', async (_when, ask) => {
        const { at } = await begun(2);
        expect(await reserved()).toBeGreaterThan(0n);
        store.parts = null;
        expect(code(await ask(at))).toEqual([409, 'start-over', undefined]);
        expect(await reserved()).toBe(0n);
    });
    test('completed twice at once, the second finding the store done: both are told of the file', async () => {
        const { file, at } = await begun(2);
        await post(`${at}/parts`, uploads.asBody(await file.signed([2])));
        store.parts = new Map([
            [1, PART],
            [2, 4096],
        ]);
        let first: ReturnType<typeof complete> | undefined;
        store.listed = async () => {
            first = complete(at);
            await first;
        };
        expect((await complete(at)).body).toMatchObject({ status: 'completed', published: false });
        expect((await first!).body).toMatchObject({ status: 'completed', published: true });
    });
    test('cancelled while the store was asked: it is gone, and nobody is told to send it again', async () => {
        const { at } = await begun(2);
        store.parts = null;
        store.listed = () => post(`${at}/abort`, {});
        expect(code(await complete(at))).toEqual([404, 'not-found', undefined]);
    });
    test('whole at the store though never said to be finishing: it becomes the file', async () => {
        const { file, at } = await begun(2);
        await post(`${at}/parts`, uploads.asBody(await file.signed([2])));
        [store.parts, store.object] = [null, PART + 4096];
        expect((await complete(at)).body).toMatchObject({ status: 'completed', published: true });
    });
    test.each([
        ['at its end', complete],
        ['as it is gone on with', state],
    ])('a store that fails, %s: nothing is lost, and it is asked again', async (_when, ask) => {
        const { at } = await begun(2);
        store.fails = new Error('no answer');
        expect(code(await ask(at))).toEqual([503, 'unavailable', undefined]);
        store.fails = null;
        store.parts = new Map([[1, PART]]);
        expect((await state(at)).body).toMatchObject({ upload: { status: 'open' } });
        expect(await reserved()).toBeGreaterThan(0n);
    });
    test('an app that lists its parts, or asks for addresses without hashes', async () => {
        const { at } = await begun(2);
        const parts = [{ partNumber: 1, etag: 'e' }];
        expect(code(await post(`${at}/complete`, { parts }))[1]).toBe('invalid');
        const old = await edge.call(
            'GET',
            `${at}/parts?workspaceId=${owner.workspaceId}&from=1`,
            undefined,
            { cookie: owner.cookie, api: '/api/drive' },
        );
        expect(code(old)[1]).toBe('invalid');
    });
});

test('in suite 3 nothing of it is taken: no begin without a signature, no hashes, no end without parts', async () => {
    const other = await signedIn(edge);
    await helpers.holdOwnWorkspace(other);
    const who = { ...other, email: '' };
    const input = await fixtures.uploadInput(who, who, await fixtures.root(who));
    const ask = (path: string, body: object) =>
        edge.call(
            'POST',
            path,
            { workspaceId: other.workspaceId, ...body },
            { cookie: other.cookie, api: '/api/drive' },
        );
    const { versionSignature: _, ...unsigned } = input;
    expect(await ask('/uploads', unsigned)).toMatchObject({
        status: 400,
        body: { code: 'invalid' },
    });
    const begun = await ask('/uploads', input);
    expect(begun.body.parts).toEqual([
        { partNumber: 1, length: expect.any(Number), url: expect.any(String) },
    ]);
    const at = `/uploads/${begun.body.upload.id}`;
    const parts = [{ partNumber: 1, sha256: randomBytes(32).toString('base64url') }];
    for (const [path, body] of [
        [`${at}/parts`, { parts }],
        [`${at}/complete`, {}],
    ] as const)
        expect(await ask(path, body)).toMatchObject({ status: 400, body: { code: 'invalid' } });
});

describe('as the store checks the parts', () => {
    const uploadsBegun = () => edge.db.$count(edge.schema.driveUploads);
    const refusal = (reply: { status: number; body: object }) => [reply.status, reply.body];
    const known = async () =>
        (await edge.call('GET', '/capabilities', undefined, { api: '/api/drive' })).body;

    test.each([
        ['sha256-checksum', 'x-amz-checksum-sha256', 'base64'],
        ['sha256-payload', 'x-amz-content-sha256', 'hex'],
    ] as const)('by %s: the header to send is in the answer', async (form, name, encoding) => {
        check.form = form;
        const file = await send(2);
        const { body } = await post('/uploads', await file.body([1]));
        const value = (part: number) => [
            { name, value: file.hashes[part - 1]!.toString(encoding) },
        ];
        expect(body.parts).toMatchObject([{ headers: value(1) }]);
        const more = uploads.asBody(await file.signed([2]));
        expect((await post(`/uploads/${body.upload.id}/parts`, more)).body.parts).toMatchObject([
            { headers: value(2) },
        ]);
    });

    test('by MD5: a part without it is asked for again before anything is taken, and later for this upload alone', async () => {
        check.form = 'md5';
        expect(await known()).toMatchObject({ partMd5: true });
        const file = await send(2);
        const bare = await file.body([1]);
        const refused = [409, { code: 'needs-md5', message: expect.any(String) }];
        expect(refusal(await post('/uploads', bare))).toMatchObject(refused);
        expect(await uploadsBegun()).toBe(0);
        const md5 = randomBytes(16);
        const parts = [{ ...bare.parts![0]!, md5: md5.toString('base64url') }];
        const begun = await post('/uploads', { ...bare, parts });
        expect(begun.body).toMatchObject({
            upload: { partMd5: true },
            parts: [{ headers: [{ name: 'content-md5', value: md5.toString('base64') }] }],
        });

        // The store has been found to do better since. This upload was opened with MD5.
        check.form = 'sha256-checksum';
        expect(await known()).not.toHaveProperty('partMd5');
        const at = `/uploads/${begun.body.upload.id}/parts`;
        const last = uploads.asBody(await file.signed([2]));
        expect(refusal(await post(at, last))).toMatchObject(refused);
        expect(refusal(await post('/uploads', bare))).toMatchObject(refused);
        expect((await post('/uploads', { ...bare, parts })).body.parts).toEqual(begun.body.parts);
        const other = [{ ...parts[0]!, md5: randomBytes(16).toString('base64url') }];
        expect(refusal(await post('/uploads', { ...bare, parts: other }))).toMatchObject([
            409,
            { code: 'hash-changed', data: { parts: [1] } },
        ]);
        const whole = { ...last, parts: [{ ...last.parts[0]!, md5: parts[0]!.md5 }] };
        expect((await post(at, whole)).body).toMatchObject({ signed: true });
    });

    test('found to be by MD5 since: one that was opened without goes on without', async () => {
        const file = await send(2);
        const { body } = await post('/uploads', await file.body([1]));
        check.form = 'md5';
        const again = await post('/uploads', await file.body([1]));
        expect(again.body.upload).toEqual(body.upload);
        const last = uploads.asBody(await file.signed([2]));
        expect((await post(`/uploads/${body.upload.id}/parts`, last)).body.signed).toBe(true);
    });

    test('not known yet: nothing begins, which no app takes for “Making room”; what has begun goes on', async () => {
        const file = await send(2);
        const { body } = await post('/uploads', await file.body([1]));
        check.form = null;
        const refused = await post('/uploads', await (await send(1)).body([1]));
        expect(refused).toMatchObject({ status: 503, body: { code: 'unavailable' } });
        expect(refused.body).not.toHaveProperty('data.retryInSeconds');
        expect(await uploadsBegun()).toBe(1);
        expect((await post('/uploads', await file.body([1]))).body.upload.id).toBe(body.upload.id);
        const last = uploads.asBody(await file.signed([2]));
        expect((await post(`/uploads/${body.upload.id}/parts`, last)).status).toBe(200);
    });
});

describe('suite 3', () => {
    test('begins nothing new for an account that signs the bytes; what it had begun goes on', async () => {
        const other = await signedIn(edge);
        await helpers.holdOwnWorkspace(other);
        const who = { ...other, email: '' };
        const folder = await fixtures.root(who);
        const ask = (path: string, body: object) =>
            edge.call(
                'POST',
                path,
                { workspaceId: other.workspaceId, ...body },
                { cookie: other.cookie, api: '/api/drive' },
            );
        const file = await fixtures.uploadInput(who, who, folder);
        const { body } = await ask('/uploads', file);
        const { id, objectId } = body.upload;
        await writing.onSigningVersion3(other.userId);
        const fresh = await fixtures.uploadInput(who, who, folder);
        expect(await ask('/uploads', fresh)).toMatchObject({
            status: 409,
            // An app that was open before the account got its keys hears that it did.
            body: { code: 'unsupported', data: { identity: 'upgraded' } },
        });
        expect((await ask('/uploads', file)).body.upload).toMatchObject({ id, objectId });
        store.parts = new Map([[1, body.parts[0].length]]);
        const parts = [{ partNumber: 1, etag: 'e' }];
        expect((await ask(`/uploads/${id}/complete`, { parts })).status).toBe(200);
    });
});

/* As a phone sends a batch: the folder is the batch's, and so is who can open it. */
async function batch() {
    const drive = await import('../../../../../packages/db/src/drive');
    const audience = drive
        .audienceDigest((await drive.audienceOf(owner.workspaceId, top.id))!)
        .toString('base64url');
    type Body = Awaited<ReturnType<Sending['body']>>;
    return {
        audience,
        begin: (...bodies: Body[]) =>
            post('/uploads/begin-batch', {
                parentId: top.id,
                audience,
                files: bodies.map((body) => ({
                    ...body,
                    node: { ...body.node, parentId: undefined },
                    halves: undefined,
                })),
                // Each file's of a batch of its own.
                halves: {
                    batches: bodies.flatMap(({ halves }) => halves!.batches),
                    records: bodies.flatMap(({ halves }, batch) =>
                        halves!.records.map((record) => ({ ...record, batch })),
                    ),
                },
            }),
        complete: (...ids: string[]) =>
            post('/uploads/complete-batch', { uploads: ids.map((id) => ({ id, audience })) }),
    };
}

describe('in a batch', () => {
    const signedBody = async (file: Sending) => file.body([1], { with: 'signature' });

    test('small files land with one begin and one end; one that isn’t whole stops none beside it', async () => {
        const { begin, complete } = await batch();
        const files = [await send(1), await send(1), await send(2)];
        const [one, two, large] = files as [Sending, Sending, Sending];
        const begun = await begin(
            await signedBody(one),
            await signedBody(two),
            await large.body([1]),
        );
        expect(begun.body.results).toMatchObject(
            [4096, 4096, PART].map((length) => ({
                status: 'begun',
                parts: [addressOf(1, length)],
            })),
        );
        const ids = begun.body.results.map(({ upload }: { upload: { id: string } }) => upload.id);
        store.parts = new Map([[1, 4096]]);
        store.kept = true;
        const done = await complete(...ids);
        expect(done.body.results).toMatchObject([
            { id: ids[0], status: 'completed', node: { currentVersion: { contentSuite: 4 } } },
            { id: ids[1], status: 'completed' },
            // A part of another length, and one that never came.
            { id: ids[2], status: 'refused', code: 'parts-due', data: { parts: [1, 2], count: 2 } },
        ]);
    });

    test('deleted for good before the phone heard that it landed: it is told so, not to send it again', async () => {
        const { begin, complete } = await batch();
        const file = await send(1);
        const begun = await begin(await signedBody(file));
        const { id } = begun.body.results[0].upload;
        store.parts = new Map([[1, 4096]]);
        await complete(id);
        const all = `/workspaces/${owner.workspaceId}`;
        const nodeIds = [file.nodeId];
        expect((await post(`${all}/trash-batch`, { nodeIds })).status).toBe(200);
        expect((await post(`${all}/purge-batch`, { nodeIds })).status).toBe(200);
        expect((await complete(id)).body.results).toMatchObject([
            { id, status: 'completed', node: null },
        ]);
    });

    test('what a file is refused for is said as for one alone', async () => {
        const { begin } = await batch();
        const [known, unsigned, wrong] = [await send(2), await send(1), await send(1)];
        await begin(await known.body([1]));
        const other = await known.body([1], { hashes: [{ partNumber: 1, hash: randomBytes(32) }] });
        const reply = await begin(
            other,
            await unsigned.body([1]),
            await wrong.body([1], { with: 'signature', root: randomBytes(32) }),
        );
        expect(reply.body.results).toMatchObject([
            { status: 'refused', code: 'hash-changed', data: { parts: [1] } },
            { status: 'refused', code: 'signature-due' },
            {
                status: 'refused',
                code: 'bad-signature',
                data: { contentRoot: wrong.root.toString('base64url') },
            },
        ]);
        expect(reply.body.results[0]).not.toHaveProperty('parts');
    });

    test('each is opened at the store to be held to its hashes, as one alone is', async () => {
        const { begin } = await batch();
        check.form = 'sha256-checksum';
        await post('/uploads', await (await send(1)).body([]));
        const begun = await begin(await (await send(2)).body([1]));
        expect(begun.body.results).toMatchObject([
            { parts: [{ headers: [{ name: 'x-amz-checksum-sha256' }] }] },
        ]);
        expect(store.opened).toEqual([{ sha256: true }, { sha256: true }]);
    });

    test('begun again, an answer lost: the same upload, and addresses for what it takes now', async () => {
        const { begin } = await batch();
        const file = await send(2);
        const [first] = (await begin(await file.body([1]))).body.results;
        const [again] = (await begin(await file.body([1, 2], { with: 'signature' }))).body.results;
        expect(again).toMatchObject({
            status: 'begun',
            upload: { id: first.upload.id },
            parts: [addressOf(1), addressOf(2, 4096)],
        });
        // Shared with one more since: that is asked at its end, and what has begun goes on.
        const lee = await signedIn(edge);
        await helpers.insertLegacyShare({
            workspaceId: owner.workspaceId,
            nodeId: top.id,
            granterUserId: owner.userId,
            granteeUserId: lee.userId,
            role: 'editor',
            keyEpoch: top.keyEpoch,
            shareEnvelope: randomBytes(4565),
        });
        const [more] = (await begin(await file.body([1]), await (await send(1)).body([]))).body
            .results;
        expect(more).toMatchObject({ status: 'begun', upload: { id: first.upload.id } });
        // Cancelled since: no address.
        await post(`/uploads/${first.upload.id}/abort`, {});
        const [over] = (await begin(await file.body([1]))).body.results;
        expect(over.status).toBe('refused');
        expect(over).not.toHaveProperty('parts');
    });

    test('the store hasn’t said yet how it checks parts: refused for now, and MD5 where it is by that', async () => {
        const { begin } = await batch();
        const file = await send(2);
        check.form = null;
        const [refused] = (await begin(await file.body([1]))).body.results;
        expect(refused).toMatchObject({ status: 'refused', code: 'unavailable' });
        expect(refused).not.toHaveProperty('data.retryInSeconds');
        check.form = 'md5';
        expect((await begin(await file.body([1]))).body.results).toMatchObject([
            { status: 'refused', code: 'needs-md5' },
        ]);
        expect(await edge.db.$count(edge.schema.driveUploads)).toBe(0);
    });

    test('more parts than a batch may have: refused before the store is asked for any', async () => {
        const { begin, complete } = await batch();
        const [one, two] = [await send(2), await send(2)];
        const begun = await begin(await one.body([1]), await two.body([1]));
        const ids = begun.body.results.map(({ upload }: { upload: { id: string } }) => upload.id);
        // As long as a server with a higher limit for a file would take them.
        const long = { chunkCount: 6000, ciphertextSize: BigInt(5999 * PART + 4096) };
        await edge.db.update(edge.schema.driveObjects).set(long);
        let asked = 0;
        store.listed = () => asked++;
        expect(await complete(...ids)).toMatchObject({ status: 400, body: { code: 'invalid' } });
        expect(asked).toBe(0);
        expect((await complete(ids[0])).body.results).toMatchObject([
            { code: 'parts-due', data: { count: 6000, parts: { length: 64 } } },
        ]);
    });

    test('in suite 3, one that names an open upload in suite 4 gets no addresses for it', async () => {
        const { begin } = await batch();
        const file = await send(1);
        const sent = await signedBody(file);
        await post('/uploads', sent);
        const { parts: _, ...rest } = sent;
        const contentKeyEnvelope = randomBytes(84).toString('base64url');
        const old = { ...rest, contentSuite: 3, contentKeyEnvelope } as typeof sent;
        const reply = await begin(old);
        expect(reply.body.results).toEqual([expect.objectContaining({ status: 'refused' })]);
        expect(reply.body.results[0]).not.toHaveProperty('parts');
    });
});

describe('the folder got new keys while it was on its way', () => {
    async function conflicted() {
        const file = await send(1);
        const { body } = await post('/uploads', await file.body([1], { with: 'signature' }));
        const { id } = body.upload;
        const { driveUploads } = edge.schema;
        await edge.db.update(driveUploads).set({ keyEpoch: 99 });
        store.parts = new Map([[1, 4096]]);
        expect(await post(`/uploads/${id}/complete`, {})).toMatchObject({
            status: 409,
            body: { code: 'conflict', data: { conflicted: true } },
        });
        return { file, id };
    }
    const into = () => ({ id: top.id, key: randomBytes(32), epoch: top.keyEpoch });

    test('signed again over the same bytes it lands, by itself', async () => {
        const { file, id } = await conflicted();
        const wrong = (await file.attached(into(), randomBytes(32))).body;
        expect(await post(`/uploads/${id}/attach`, wrong)).toMatchObject({
            status: 400,
            body: { code: 'bad-signature' },
        });
        const { attach, halves } = (await file.attached(into())).body;
        const reply = await post(`/uploads/${id}/attach`, { attach, halves });
        const currentVersion = { contentSuite: 4, contentRoot: file.root.toString('base64url') };
        expect(reply.body).toMatchObject({
            published: true,
            node: { id: attach.node.id, currentVersion },
        });
    });
    test('and in a batch', async () => {
        const { audience } = await batch();
        const { file, id } = await conflicted();
        const { attach, halves } = (await file.attached(into())).body;
        const uploads = [{ id, audience, attach }];
        const reply = await post('/uploads/attach-batch', { uploads, halves });
        expect(reply.body.results).toMatchObject([
            { id, status: 'completed', node: { currentVersion: { contentSuite: 4 } } },
        ]);
    });
});

describe('going on with an upload', () => {
    const state = (id: string) =>
        edge.call('GET', `/uploads/${id}?workspaceId=${owner.workspaceId}`, undefined, {
            cookie: owner.cookie,
            api: '/api/drive',
        });
    async function begun(chunks: number, parts: number[]) {
        const file = await send(chunks);
        const { body } = await post('/uploads', await file.body(parts));
        return { file, id: body.upload.id as string };
    }

    test('it is said which hashes were taken, which parts are there and whether it is signed', async () => {
        const { file, id } = await begun(4, [1, 2, 4]);
        // The first was cut short: it is to be sent again, as the end would say.
        store.parts = new Map([
            [1, PART - 1],
            [2, PART],
        ]);
        const hashes = (...parts: number[]) =>
            Buffer.concat(parts.map((part) => file.hashes[part - 1]!)).toString('base64url');
        expect((await state(id)).body).toEqual({
            upload: expect.objectContaining({ id, status: 'open' }),
            parts: [{ partNumber: 2, etag: '"2"', size: PART }],
            contentSuite: 4,
            signed: false,
            hashes: [
                { from: 1, hashes: hashes(1, 2) },
                { from: 4, hashes: hashes(4) },
            ],
        });
        await post(`/uploads/${id}/parts`, uploads.asBody(await file.signed([3])));
        expect((await state(id)).body).toMatchObject({
            signed: true,
            hashes: [{ from: 1, hashes: hashes(1, 2, 3, 4) }],
        });
    });

    test('as it stands once the store has answered: signed or over meanwhile', async () => {
        const { file, id } = await begun(2, [1]);
        store.listed = async () => {
            await post(`/uploads/${id}/parts`, uploads.asBody(await file.signed([2])));
        };
        expect((await state(id)).body).toMatchObject({ signed: true, hashes: [{ from: 1 }] });
        store.listed = () => post(`/uploads/${id}/abort`, {});
        const over = {
            upload: expect.objectContaining({ status: 'aborted' }),
            parts: [],
            contentSuite: 4,
        };
        const reply = await state(id);
        // A new file's upload goes with its row; either way nothing says that it is still open.
        expect(reply.status === 404 || reply.body).toEqual(reply.status === 404 ? true : over);
    });

    test('its bytes are one object at the store already: no part is missing', async () => {
        const { id } = await begun(2, [1]);
        [store.parts, store.object] = [null, PART + 4096];
        expect((await state(id)).body.parts).toEqual([
            { partNumber: 1, etag: '', size: PART },
            { partNumber: 2, etag: '', size: 4096 },
        ]);
    });

    test('in suite 3 the answer is as before', async () => {
        const other = await signedIn(edge);
        await helpers.holdOwnWorkspace(other);
        const who = { ...other, email: '' };
        const file = await fixtures.uploadInput(who, who, await fixtures.root(who));
        const ask = { cookie: other.cookie, api: '/api/drive' };
        const { workspaceId } = other;
        const { body } = await edge.call('POST', '/uploads', { workspaceId, ...file }, ask);
        const path = `/uploads/${body.upload.id}?workspaceId=${workspaceId}`;
        const reply = await edge.call('GET', path, undefined, ask);
        expect(Object.keys(reply.body)).toEqual(['upload', 'parts']);
        expect(Object.keys(reply.body.upload)).toEqual(Object.keys(body.upload));
    });
});

test('while uploads in it are off none begins, and one that has begun goes on to its end', async () => {
    const file = await send(2);
    const begun = await post('/uploads', await file.body([1]));
    open.files = false;
    expect(await post('/uploads', await (await send(1)).body([1]))).toMatchObject({
        status: 409,
        body: { code: 'unsupported', message: 'Update HushOS to upload.' },
    });
    const at = `/uploads/${begun.body.upload.id}`;
    expect((await post(`${at}/parts`, uploads.asBody(await file.signed([2])))).body.signed).toBe(
        true,
    );
    store.parts = new Map([
        [1, PART],
        [2, 4096],
    ]);
    expect((await post(`${at}/complete`, {})).status).toBe(200);
});
