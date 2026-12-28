import {
    CHUNK_SIZE,
    CHUNK_TAG_BYTES,
    chunkCount,
    ciphertextSize,
    contentLength,
    THUMBNAIL_MAX_BYTES,
} from '@hushos/crypto/drive';
import { driveRepository } from '@hushos/db';
import { storageEnv } from '@hushos/env/storage';
import { afterAll, beforeEach, expect, test, vi } from 'vitest';
import { db } from '../../db/src/client';
import { closeDatabase, resetDatabase } from '../../db/test/helpers';
import { member, root, uploadInput } from '../test/fixtures';
import { expireUploads } from './jobs';
import { MAX_PARTS } from './protocol';
import * as server from './server';
import type { ObjectStore } from './storage';

/*
 * Files at the largest size a server can be set to: what is reserved and counted for them, and that
 * every file up to the limit can be stored whole in the 10,000 parts a store takes.
 */

const GiB = 1024 ** 3;
const HOUR = 3600_000;
const store = vi.hoisted(() => {
    // The highest setting there is; read once, as the server starts.
    process.env.DRIVE_MAX_FILE_BYTES = '83886080000';
    return { size: 0, dropped: [] as string[] };
});
vi.mock('./storage', () => ({
    objectKey: (workspaceId: string, objectId: string) => `ws/${workspaceId}/${objectId}`,
    primaryStore: () => ({
        createMultipart: async (key: string) => `multipart-${key}`,
        abortMultipart: async (key: string) => void store.dropped.push(key),
        completeMultipart: async () => ({ size: store.size }),
        presignPart: async (key: string, _id: string, part: number) =>
            `https://store.test/${key}?part=${part}`,
    }),
}));

beforeEach(async () => {
    await resetDatabase();
    store.dropped.length = 0;
});
afterAll(closeDatabase);

/* What an app declares for a file of `bytes` with a thumbnail. */
function declared(bytes: number, thumbnail = 0) {
    return {
        chunkCount: chunkCount(contentLength(3, bytes, thumbnail)),
        ciphertextSize: ciphertextSize(3, bytes, thumbnail).toString(),
    };
}
const LARGE = declared(70 * GiB);
const SIZE = BigInt(LARGE.ciphertextSize);
const parts = Array.from({ length: LARGE.chunkCount }, (_, i) => ({
    partNumber: i + 1,
    etag: `"${i}"`,
}));

async function drive(quotaBytes: bigint) {
    const owner = await member({ quotaBytes });
    const top = await root(owner);
    const begin = async (of = LARGE) =>
        server.beginUpload(owner.userId, owner.workspaceId, {
            ...(await uploadInput(owner, owner, top)),
            ...of,
        });
    const storage = async () => {
        const figures = await driveRepository.getStorage(owner.workspaceId);
        return { used: figures!.used, reserved: figures!.reserved };
    };
    return { owner, begin, storage };
}

test('every file up to the limit fits the parts a store takes, and the next is told the limit', () => {
    const limit = Number(storageEnv.DRIVE_MAX_FILE_BYTES);
    for (const thumbnail of [0, 1, THUMBNAIL_MAX_BYTES])
        for (const bytes of [limit, limit - 1, 77 * GiB, 64 * GiB + 1, 64 * GiB]) {
            const of = declared(bytes, thumbnail);
            expect(of.chunkCount).toBeLessThanOrEqual(MAX_PARTS);
            expect(server.parseCiphertextSize(of.ciphertextSize, of.chunkCount)).toBe(
                BigInt(of.ciphertextSize),
            );
        }
    for (const bytes of [limit + 1, 79 * GiB, 1024 * GiB]) {
        const of = declared(bytes, THUMBNAIL_MAX_BYTES);
        expect(() => server.parseCiphertextSize(of.ciphertextSize, of.chunkCount)).toThrow(
            'Files can be at most 77.9 GB on this server.',
        );
    }
});

test('the limit is said in full, and never as more than it is', () => {
    const said = [32 * GiB, 1.5 * GiB, 78 * GiB - 1, GiB, GiB - 1, 500 * 1024 ** 2];
    expect(said.map((bytes) => server.sizeLimit(BigInt(bytes)))).toEqual([
        '32 GB',
        '1.5 GB',
        '77.9 GB',
        '1 GB',
        '1023.9 MB',
        '500 MB',
    ]);
});

test('a large file needs room for every stored byte, to the byte', async () => {
    const short = await drive(SIZE - 1n);
    await expect(short.begin()).rejects.toMatchObject({ code: 'over-quota' });
    expect(await short.storage()).toEqual({ used: 0n, reserved: 0n });

    const exact = await drive(SIZE);
    // Two at once: there is room for one.
    const begun = await Promise.allSettled([exact.begin(), exact.begin()]);
    expect(begun.map(({ status }) => status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(await exact.storage()).toEqual({ used: 0n, reserved: SIZE });
});

test('finished whole it counts once, and what it reserved is let go of', async () => {
    const { owner, begin, storage } = await drive(SIZE);
    const { upload } = await begin();
    const finish = (sent = parts) =>
        server.completeUpload(owner.userId, owner.workspaceId, upload.id, sent);
    await expect(finish(parts.slice(1))).rejects.toMatchObject({ code: 'invalid' });
    store.size = Number(SIZE);
    expect(await finish()).toMatchObject({ status: 'completed' });
    // Its answer was lost, so it is asked for again.
    expect(await finish()).toMatchObject({ status: 'completed' });
    expect(await storage()).toEqual({ used: SIZE, reserved: 0n });
});

test('one byte short at the store: no file, and its room comes back', async () => {
    const { owner, begin, storage } = await drive(SIZE);
    const { upload } = await begin();
    store.size = Number(SIZE) - 1;
    await expect(
        server.completeUpload(owner.userId, owner.workspaceId, upload.id, parts),
    ).rejects.toMatchObject({ code: 'invalid' });
    expect(await storage()).toEqual({ used: 0n, reserved: 0n });
    expect(store.dropped).toHaveLength(1);
});

test('the last addresses are of its last parts, and the very last holds the rest', async () => {
    const { owner, begin } = await drive(SIZE);
    const { upload } = await begin();
    const { parts: last } = await server.uploadPartUrls(
        owner.userId,
        owner.workspaceId,
        upload.id,
        LARGE.chunkCount - 1,
        64,
    );
    expect(last.map(({ partNumber }) => partNumber)).toEqual([
        LARGE.chunkCount - 1,
        LARGE.chunkCount,
    ]);
    const before = (LARGE.chunkCount - 1) * (CHUNK_SIZE + CHUNK_TAG_BYTES);
    expect(before + last[1]!.length).toBe(Number(SIZE));
});

test('sent for days it keeps its place, until seven days after it began', async () => {
    const { owner, begin, storage } = await drive(SIZE);
    const { upload } = await begin();
    /* As if begun `ago` hours before now, with `left` hours to go. */
    const age = (ago: number, left: number) =>
        db.$client.query(
            `update drive_uploads set created_at = now() - make_interval(mins => $2),
                                      expires_at = now() + make_interval(mins => $3) where id = $1`,
            [upload.id, ago * 60, left * 60],
        );
    const more = async () => {
        const answer = await server.uploadPartUrls(
            owner.userId,
            owner.workspaceId,
            upload.id,
            5000,
            1,
        );
        return Math.round((new Date(answer.uploadExpiresAt).getTime() - Date.now()) / HOUR);
    };
    const sweep = () => expireUploads({ primary: {} as ObjectStore, replica: null });
    await age(23, 1);
    expect(await more()).toBe(24);
    await age(6 * 24 + 20, 1);
    expect(await more()).toBe(4);
    await sweep();
    expect((await storage()).reserved).toBe(SIZE);
    await age(7 * 24, 0);
    await expect(more()).rejects.toMatchObject({ code: 'expired' });
    await expireUploads({
        primary: { abortMultipart: async () => {} } as unknown as ObjectStore,
        replica: null,
    });
    expect(await driveRepository.getUpload(owner.workspaceId, upload.id)).toBeNull();
    expect((await storage()).reserved).toBe(0n);
});
