import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import type * as dbHelpers from '../../../../../packages/db/test/helpers';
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
    listed: null as (() => Promise<unknown>) | null,
}));
/* How the store was found to check parts; null: it hasn't answered yet. */
const check = vi.hoisted(() => ({ form: 'off' as string | null }));
vi.mock('../../../../../packages/drive/src/part-check-watch', () => ({
    partCheck: () => ({ now: async () => check.form, known: () => check.form }),
}));
vi.mock('../../../../../packages/drive/src/storage', async (original) => ({
    ...(await original<object>()),
    primaryStore: () => ({
        createMultipart: async () => 'mp',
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
            store.parts = null;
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

    test('not known yet: nothing begins, and it is said when to ask again; what has begun goes on', async () => {
        const file = await send(2);
        const { body } = await post('/uploads', await file.body([1]));
        check.form = null;
        expect(await post('/uploads', await (await send(1)).body([1]))).toMatchObject({
            status: 503,
            body: { code: 'unavailable', data: { retryInSeconds: 60 } },
        });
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
            body: { code: 'unsupported' },
        });
        expect((await ask('/uploads', file)).body.upload).toMatchObject({ id, objectId });
        store.parts = new Map([[1, body.parts[0].length]]);
        const parts = [{ partNumber: 1, etag: 'e' }];
        expect((await ask(`/uploads/${id}/complete`, { parts })).status).toBe(200);
    });

    test('a batch that names an open upload in suite 4 gets no addresses for it', async () => {
        const file = await send(1);
        await post('/uploads', await file.body([1], { with: 'signature' }));
        const { parts: _, ...sent } = await file.body([1], { with: 'signature' });
        const drive = await import('../../../../../packages/db/src/drive');
        const audience = drive.audienceDigest((await drive.audienceOf(owner.workspaceId, top.id))!);
        const { node, halves, ...fields } = sent;
        const { parentId: __, ...rest } = node;
        const files = [
            {
                ...fields,
                node: rest,
                contentSuite: 3,
                contentKeyEnvelope: randomBytes(84).toString('base64url'),
            },
        ];
        const reply = await post('/uploads/begin-batch', {
            parentId: top.id,
            audience: audience.toString('base64url'),
            files,
            halves,
        });
        expect(reply.status).toBe(200);
        expect(reply.body.results).toEqual([expect.objectContaining({ status: 'refused' })]);
        expect(reply.body.results[0]).not.toHaveProperty('parts');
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
