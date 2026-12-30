import { createHash, randomBytes } from 'node:crypto';
import { CHUNK_SIZE, CHUNK_TAG_BYTES } from '@hushos/crypto/drive';
import { afterAll, beforeAll, beforeEach, expect, test, vi } from 'vitest';
import { db } from '../../db/src/client';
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
const at = vi.hoisted(() => ({ store: null as unknown }));
vi.mock('./storage', async (original) => ({
    ...(await original<object>()),
    primaryStore: () => at.store,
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
