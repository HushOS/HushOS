import { createHash, randomBytes } from 'node:crypto';
import { createServer, request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { CHUNK_SIZE, CHUNK_TAG_BYTES } from '@hushos/crypto/drive';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { db } from '../../db/src/client';
import { driveUploads } from '../../db/src/schema';
import { closeDatabase, resetDatabase } from '../../db/test/helpers';
import { asBody, sending } from '../../db/test/uploads-v4';
import { onSigningVersion3 } from '../../db/test/writing';
import { member, root, type Account } from '../test/fixtures';
import { makeBucket } from '../test/garage';
import * as server from './server';
import type { ObjectStore } from './storage';

/*
 * An upload in content suite 4 with its parts really sent, to the local Garage: what the server lists there is what it
 * goes by, since no app says which parts it sent.
 */
const at = vi.hoisted(() => ({ store: null as unknown, check: 'sha256-checksum' }));
vi.mock('./storage', async (original) => ({
    ...(await original<object>()),
    primaryStore: () => at.store,
}));
vi.mock('./part-check-watch', () => ({
    partCheck: () => ({ now: async () => at.check, known: () => at.check }),
}));
vi.mock('@hushos/env/identity-v3', () => ({ identityV3: { identity: false, files: true } }));

let bucket: ReturnType<typeof makeBucket>;
let store: ObjectStore;
beforeAll(() => {
    bucket = makeBucket();
    at.store = store = bucket.store;
});
afterAll(async () => {
    await bucket.remove();
    await closeDatabase();
});

let owner: Account;
let top: { id: string; keyEpoch: number };
beforeEach(async () => {
    at.check = 'sha256-checksum';
    await resetDatabase();
    owner = await member();
    top = await root(owner);
    await onSigningVersion3(owner.userId);
});

const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest();
async function put(
    {
        parts,
    }: {
        parts: { partNumber: number; url: string; headers?: { name: string; value: string }[] }[];
    },
    bytes: Buffer[],
) {
    for (const { partNumber, url, headers } of parts) {
        const answer = await fetch(url, {
            method: 'PUT',
            headers: (headers ?? []).map(({ name, value }): [string, string] => [name, value]),
            body: new Uint8Array(bytes[partNumber - 1]!),
        });
        expect(answer.status).toBe(200);
    }
}

test('a file sent in parts lands once all of them are at the store, with the list of their hashes', async () => {
    const sealed = [CHUNK_SIZE + CHUNK_TAG_BYTES, CHUNK_SIZE + CHUNK_TAG_BYTES, 4096].map((size) =>
        randomBytes(size),
    );
    const file = await sending(
        owner.workspaceId,
        owner.userId,
        { into: { id: top.id, key: randomBytes(32), epoch: top.keyEpoch } },
        {
            chunks: 3,
            sealed: {
                size: sealed.reduce((sum, { length }) => sum + length, 0),
                hashes: sealed.map(sha256),
                contentNonce: randomBytes(16),
            },
        },
    );
    const { workspaceId, userId } = owner;
    const begun = await server.beginUpload(userId, workspaceId, await file.body([3]));
    expect(begun.parts.map(({ partNumber }) => partNumber)).toEqual([3]);
    await put(begun, sealed);
    const more = await server.uploadParts(
        userId,
        workspaceId,
        begun.upload.id,
        asBody(await file.signed([1, 2])),
    );
    // The second never arrives.
    await put({ parts: more.parts.slice(0, 1) }, sealed);
    const complete = () => server.completeUpload(userId, workspaceId, begun.upload.id);
    await expect(complete()).rejects.toMatchObject({
        code: 'parts-due',
        status: 409,
        data: { parts: [2], count: 1 },
    });
    const [upload] = (
        await db.$client.query<{ status: string }>('select status from drive_uploads')
    ).rows;
    expect(upload!.status).toBe('open');

    await put({ parts: more.parts.slice(1) }, sealed);
    expect(await complete()).toMatchObject({ status: 'completed', published: true });
    const [kept] = (
        await db.$client.query<{ hashes: Buffer; content_root: Buffer }>(
            'select hashes, content_root from drive_object_hashes join drive_objects on id = object_id',
        )
    ).rows;
    expect(kept!.content_root).toEqual(file.root);
    // The list is of the bytes the store has: read back, each piece is what its hash says.
    const url = await store.presignGet(`ws/${workspaceId}/${file.objectId}`, 60);
    const stored = Buffer.from(await (await fetch(url)).arrayBuffer());
    const piece = CHUNK_SIZE + CHUNK_TAG_BYTES;
    const read = [0, 1, 2].map((index) =>
        sha256(stored.subarray(index * piece, (index + 1) * piece)),
    );
    expect(Buffer.concat(read)).toEqual(kept!.hashes);
    // Asked again, the answer lost: the same file.
    expect(await complete()).toMatchObject({ status: 'completed', published: false });
});

describe('the store is made to check the bytes', () => {
    const PIECE = CHUNK_SIZE + CHUNK_TAG_BYTES;
    const md5 = (bytes: Buffer) => createHash('md5').update(bytes).digest('base64url');

    test.each(['sha256-checksum', 'md5'])(
        'by %s: other bytes are refused at the address of a part, and the file lands',
        async (check) => {
            at.check = check;
            const sealed = [randomBytes(PIECE), randomBytes(4096)];
            const { workspaceId, userId } = owner;
            const file = await sending(
                workspaceId,
                userId,
                { into: { id: top.id, key: randomBytes(32), epoch: top.keyEpoch } },
                {
                    chunks: 2,
                    sealed: {
                        size: PIECE + 4096,
                        hashes: sealed.map(sha256),
                        contentNonce: randomBytes(16),
                    },
                },
            );
            const body = await file.body([1, 2], { with: 'signature' });
            const parts = body.parts!.map((part, index) => ({
                ...part,
                ...(check === 'md5' && { md5: md5(sealed[index]!) }),
            }));
            const begun = await server.beginUpload(userId, workspaceId, { ...body, parts });
            // What is found since says nothing about an upload that is open.
            at.check = 'off';
            const last = begun.parts.at(-1) as {
                url: string;
                headers?: [{ name: string; value: string }];
            };
            const damaged = Buffer.from(sealed[1]!);
            damaged[1234]! ^= 1;
            const send = (headers: { name: string; value: string }[]) =>
                fetch(last.url, {
                    method: 'PUT',
                    headers: headers.map(({ name, value }): [string, string] => [name, value]),
                    body: new Uint8Array(damaged),
                }).then(({ status }) => status);
            const [{ name }] = last.headers!;
            const own =
                check === 'md5'
                    ? createHash('md5').update(damaged).digest('base64')
                    : sha256(damaged).toString('base64');
            expect(await send(last.headers!)).toBe(400);
            expect([400, 403]).toContain(await send([]));
            expect(await send([{ name, value: own }])).toBe(403);
            await put(begun, sealed);
            expect(await server.completeUpload(userId, workspaceId, begun.upload.id)).toMatchObject(
                { status: 'completed', published: true },
            );
        },
    );
});

describe('an upload whose parts are asked for', () => {
    async function begun(size = 4096) {
        const bytes = randomBytes(size);
        const file = await sending(
            owner.workspaceId,
            owner.userId,
            { into: { id: top.id, key: randomBytes(32), epoch: top.keyEpoch } },
            { sealed: { size, hashes: [sha256(bytes)], contentNonce: randomBytes(16) } },
        );
        const answer = await server.beginUpload(
            owner.userId,
            owner.workspaceId,
            await file.body([1], { with: 'signature' }),
        );
        await put(answer, [bytes]);
        return {
            part: answer.parts[0] as Parameters<typeof put>[0]['parts'][number],
            bytes,
            complete: () =>
                server.completeUpload(owner.userId, owner.workspaceId, answer.upload.id),
        };
    }

    test('where the store says it knows none: it starts over', async () => {
        const { complete } = await begun();
        for (const { key, uploadId } of (await store.listUploads('ws/')).uploads)
            await store.abortMultipart(key, uploadId);
        await expect(complete()).rejects.toMatchObject({ code: 'start-over', status: 409 });
        expect(await db.$count(driveUploads)).toBe(0);
    });

    test('where a repeat of a part broke off: it ends, and not with a part that isn’t all there', async () => {
        const { complete, part, bytes } = await begun(CHUNK_SIZE + CHUNK_TAG_BYTES);
        await new Promise<void>((done) => {
            const repeat = request(part.url, {
                method: 'PUT',
                headers: {
                    'content-length': bytes.length,
                    ...Object.fromEntries(part.headers!.map(({ name, value }) => [name, value])),
                },
            });
            repeat.on('error', () => done());
            repeat.write(bytes.subarray(0, 3 << 20), () =>
                setTimeout(() => repeat.destroy(new Error('cut')), 300),
            );
        });
        await vi.waitFor(async () => {
            expect((await store.listUploads('ws/')).uploads).toHaveLength(1);
        });
        // A phone's backup as well, which waits where only the job finds it so: this answer is about its own request.
        await db.update(driveUploads).set({ audience: randomBytes(32), begunBy: owner.userId });
        const said = await complete().catch((error: unknown) => error);
        expect(said).toMatchObject({ code: 'start-over', status: 409 });
        expect(await db.$count(driveUploads)).toBe(0);
        expect((await store.listUploads('ws/')).uploads).toEqual([]);
    });

    describe('being finished already', () => {
        afterEach(() => {
            at.store = store;
        });
        /* One whose finishing the store never heard of. */
        async function finishing() {
            const file = await begun();
            at.store = {
                ...store,
                completeMultipart: async () => {
                    throw new Error('no answer');
                },
            };
            await expect(file.complete()).rejects.toThrow('no answer');
            return file;
        }
        const status = async () => (await db.select().from(driveUploads))[0]?.status;

        test('and a part isn’t there: it starts over, but not where the store didn’t say so', async () => {
            const { complete } = await finishing();
            const lists = (listParts: ObjectStore['listParts']) => {
                at.store = { ...store, listParts };
            };
            let asked = 0;
            lists(async () => {
                if (asked++) throw new Error('no answer');
                return [];
            });
            await expect(complete()).rejects.toThrow('no answer');
            expect(await status()).toBe('completing');
            lists(async (...its) =>
                (await store.listParts(...its))!.map((part) => ({ ...part, size: 4095 })),
            );
            await expect(complete()).rejects.toMatchObject({ code: 'start-over', status: 409 });
            expect(await status()).toBeUndefined();
            expect((await store.listUploads('ws/')).uploads).toEqual([]);
        });

        test('a request that saw a part missing doesn’t take the file from one that finishes it', async () => {
            /* The store lists nothing twice, and `then` happens just after the second time. */
            const seesNothing = (then: (...its: [string, string]) => Promise<unknown>) => {
                let asked = 0;
                at.store = {
                    ...store,
                    listParts: async (key: string, id: string) => {
                        if (asked++) {
                            at.store = store;
                            await then(key, id);
                        }
                        return [];
                    },
                };
            };
            // One from before has finished it at the store.
            const first = await finishing();
            seesNothing(async (key, id) =>
                store.completeMultipart(key, id, (await store.listParts(key, id))!),
            );
            expect(await first.complete()).toMatchObject({ status: 'completed', published: true });

            // One that came since is about to.
            const second = await finishing();
            let goOn = () => {};
            const held = new Promise<void>((done) => (goOn = done));
            let later: ReturnType<typeof second.complete>;
            seesNothing(
                () =>
                    new Promise<void>((there) => {
                        at.store = {
                            ...store,
                            completeMultipart: async (
                                ...its: Parameters<ObjectStore['completeMultipart']>
                            ) => {
                                there();
                                await held;
                                return store.completeMultipart(...its);
                            },
                        };
                        later = second.complete();
                    }),
            );
            await expect(second.complete()).rejects.toMatchObject({ code: 'conflict' });
            goOn();
            expect(await later!).toMatchObject({ status: 'completed', published: true });
        });
    });

    test.each([
        ['fails', 503, '<Error><Code>SlowDown</Code></Error>'],
        ['breaks', 500, '<Error><Code>InternalError</Code></Error>'],
        ['isn’t what answers', 404, 'Not found'],
    ])(
        'where it %s: it stays, and ends as it should once the store answers',
        async (_how, status, body) => {
            const { complete } = await begun();
            const between = createServer((_request, response) => {
                response.writeHead(status).end(body);
            });
            await new Promise<void>((done) => between.listen(0, '127.0.0.1', done));
            at.store = bucket.through(
                `http://127.0.0.1:${(between.address() as AddressInfo).port}`,
            );
            try {
                await expect(complete()).rejects.not.toMatchObject({ code: 'start-over' });
            } finally {
                at.store = store;
                await new Promise((done) => between.close(done));
            }
            expect(await complete()).toMatchObject({ status: 'completed', published: true });
        },
    );
});

test('a completion whose answer was lost at the store goes on with the object it made', async () => {
    const bytes = randomBytes(4096);
    const file = await sending(
        owner.workspaceId,
        owner.userId,
        { into: { id: top.id, key: randomBytes(32), epoch: top.keyEpoch } },
        { sealed: { size: 4096, hashes: [sha256(bytes)], contentNonce: randomBytes(16) } },
    );
    const { workspaceId, userId } = owner;
    const begun = await server.beginUpload(
        userId,
        workspaceId,
        await file.body([1], { with: 'signature' }),
    );
    await put(begun, [bytes]);
    at.store = {
        ...store,
        completeMultipart: async (...args: Parameters<ObjectStore['completeMultipart']>) => {
            await store.completeMultipart(...args);
            throw new Error('the connection broke');
        },
    };
    const complete = () => server.completeUpload(userId, workspaceId, begun.upload.id);
    await expect(complete()).rejects.toThrow('the connection broke');
    at.store = store;
    expect(await complete()).toMatchObject({ status: 'completed', published: true });
});
