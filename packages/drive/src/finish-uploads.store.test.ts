import { createHash, randomBytes } from 'node:crypto';
import { request } from 'node:http';
import { CHUNK_SIZE, CHUNK_TAG_BYTES } from '@hushos/crypto/drive';
import { driveRepository, unfinishedUploadsRepository } from '@hushos/db';
import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { db } from '../../db/src/client';
import { closeDatabase, resetDatabase } from '../../db/test/helpers';
import { sending } from '../../db/test/uploads-v4';
import { onSigningVersion3 } from '../../db/test/writing';
import { member, root, type Account } from '../test/fixtures';
import { makeBucket } from '../test/garage';
import { finishUploads } from './finish-uploads';
import { expireUploads } from './jobs';
import * as server from './server';
import type { ObjectStore } from './storage';

/*
 * Uploads in content suite 4 whose device never came back, with their parts really sent to the local Garage: what the
 * store has decides between a file and nothing, and nobody's file is let go of on less than its word.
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

const DAY = 24 * 3600_000;
const PIECE = CHUNK_SIZE + CHUNK_TAG_BYTES;
/* Signed over both of its parts, with those of `parts` at the store. Its time is over, but for `open`. */
async function sent({ parts = [1, 2], open = false } = {}) {
    const sealed = [randomBytes(PIECE), randomBytes(4096)];
    const file = await sending(
        owner.workspaceId,
        owner.userId,
        { into: { id: top.id, key: randomBytes(32), epoch: top.keyEpoch } },
        {
            chunks: 2,
            sealed: {
                size: PIECE + 4096,
                hashes: sealed.map((bytes) => createHash('sha256').update(bytes).digest()),
                contentNonce: randomBytes(16),
            },
        },
    );
    const body = await file.body([1, 2], { with: 'signature' });
    const begun = await server.beginUpload(owner.userId, owner.workspaceId, body);
    const addresses: {
        partNumber: number;
        url: string;
        headers?: { name: string; value: string }[];
    }[] = begun.parts;
    for (const { partNumber, url, headers } of addresses) {
        if (!parts.includes(partNumber)) continue;
        const answer = await fetch(url, {
            method: 'PUT',
            headers: (headers ?? []).map(({ name, value }): [string, string] => [name, value]),
            body: new Uint8Array(sealed[partNumber - 1]!),
        });
        expect(answer.status).toBe(200);
    }
    const { id } = begun.upload;
    if (!open) await change(id, `expires_at = now() - interval '1 minute'`);
    return { ...file, id, addresses, sealed };
}
const change = (id: string, set: string) =>
    db.$client.query(`update drive_uploads set ${set} where id = $1`, [id]);
/* A phone's backup that asked for the end two hours ago, and never heard of it. */
const stuck = () =>
    `status = 'completing', completing_at = now() - interval '2 hours', audience = sha256(''), begun_by = '${owner.userId}'`;
const uploadOf = (id: string) => driveRepository.getUpload(owner.workspaceId, id);
const files = async () =>
    (await server.listChildren(owner.userId, owner.workspaceId, top.id)).children;
async function space() {
    const { used, reserved } = (await driveRepository.getStorage(owner.workspaceId))!;
    return { used, reserved };
}
const finish = (primary: Partial<ObjectStore> = {}) =>
    finishUploads({ primary: { ...store, ...primary } });
const expire = () => expireUploads({ primary: store, replica: null });
const unanswered = async (): Promise<never> => {
    throw new Error('503');
};

test('its last part sent and signed, and nobody asks to finish it in time: it is the writer’s file, once, however many workers look', async () => {
    const early = await sent({ open: true });
    const file = await sent();
    const { objectKey } = (await uploadOf(file.id))!;
    expect(await store.head(objectKey)).toBeNull();
    // The other job, which asks no store, leaves it alone.
    expect(await expire()).toMatchObject({ aborted: 0 });
    const both = await Promise.all([finish(), finish()]);
    expect(both[0].finished + both[1].finished).toBe(1);
    const [saved, ...others] = await files();
    expect(others).toEqual([]);
    expect(saved).toMatchObject({ id: file.nodeId, currentVersion: { id: file.versionId } });
    expect(saved!.currentVersion).toMatchObject({ signer: { id: owner.userId } });
    expect(await space()).toEqual({ used: file.size, reserved: early.size });
    expect(await store.head(objectKey)).toMatchObject({ size: Number(file.size) });
    // In time still: its device's to finish.
    expect(await uploadOf(early.id)).toMatchObject({ status: 'open' });
});

describe('what the store has', () => {
    test('one part missing: let go of, and its space and parts with it', async () => {
        await sent({ parts: [2] });
        expect(await finish()).toMatchObject({ letGo: 1, incomplete: 1, finished: 0 });
        expect(await files()).toEqual([]);
        expect(await space()).toEqual({ used: 0n, reserved: 0n });
        expect((await store.listUploads(`ws/${owner.workspaceId}`)).uploads).toEqual([]);
    });

    test('one part missing of a phone’s, and time left: it waits for its phone, and no longer than its time', async () => {
        const file = await sent({ parts: [2], open: true });
        await change(file.id, stuck());
        expect(await finish()).toMatchObject({ waiting: 1, letGo: 0, overtaken: 0 });
        expect(await space()).toEqual({ used: 0n, reserved: file.size });
        await change(file.id, `${stuck()}, expires_at = now() - interval '1 minute'`);
        expect(await finish()).toMatchObject({ letGo: 1, incomplete: 1 });
        expect(await space()).toEqual({ used: 0n, reserved: 0n });
    });

    test('a part it lists and doesn’t have, as its repeat broke off: not whole, once that was asked twice', async () => {
        const file = await sent();
        const [{ url, headers }] = file.addresses as [(typeof file.addresses)[number]];
        await new Promise<void>((done) => {
            const repeat = request(url, {
                method: 'PUT',
                headers: {
                    'content-length': PIECE,
                    ...Object.fromEntries((headers ?? []).map(({ name, value }) => [name, value])),
                },
            });
            repeat.on('error', () => done());
            repeat.write(file.sealed[0]!.subarray(0, 3 << 20), () =>
                setTimeout(() => repeat.destroy(new Error('cut')), 300),
            );
        });
        const { objectKey, multipartId } = (await uploadOf(file.id))!;
        expect(await store.listParts(objectKey, multipartId)).toHaveLength(2);
        // The first time the list may only be older than the store’s word.
        const completeMultipart = vi.fn<ObjectStore['completeMultipart']>((...one) =>
            store.completeMultipart(...one),
        );
        expect(await finish({ completeMultipart })).toMatchObject({
            letGo: 1,
            incomplete: 1,
            failed: 0,
        });
        expect(completeMultipart).toHaveBeenCalledTimes(2);
        expect(await space()).toEqual({ used: 0n, reserved: 0n });
    });

    test('nothing any more: let go of though it had time left, and counted', async () => {
        const file = await sent({ open: true });
        await change(file.id, stuck());
        const { objectKey, multipartId } = (await uploadOf(file.id))!;
        await store.abortMultipart(objectKey, multipartId);
        expect(await finish()).toMatchObject({ letGo: 1, lostAtStore: 1 });
        expect(await space()).toEqual({ used: 0n, reserved: 0n });
    });

    test('no answer, to any of what it is asked: it stays, and is asked about again in an hour', async () => {
        const file = await sent();
        for (const silent of [
            { listParts: unanswered },
            { completeMultipart: unanswered },
            { listParts: async () => null, head: unanswered },
        ]) {
            expect(await finish(silent)).toMatchObject({ failed: 1, letGo: 0, finished: 0 });
            expect(await uploadOf(file.id)).toMatchObject({ status: 'completing' });
            expect(await space()).toEqual({ used: 0n, reserved: file.size });
            expect(await finish()).toMatchObject({ examined: 0 });
            await change(file.id, `completing_at = now() - interval '61 minutes'`);
        }
        expect(await finish()).toMatchObject({ finished: 1 });
        expect(await files()).toHaveLength(1);
    });
});

const MOVE = `move_workspace_id = gen_random_uuid(), move_node_id = gen_random_uuid(), move_version_id = gen_random_uuid(),
    move_change_seq = 1, move_freed_bytes = 0, move_by = gen_random_uuid()`;
test.each([
    ['one its uploader’s device must ask about', `audience = decode(repeat('00', 32), 'hex')`],
    ['a move, whose original goes with it', MOVE],
])('%s: finished only once its device had asked for that', async (_which, set) => {
    const [open, asked] = [await sent(), await sent()];
    for (const { id } of [open, asked]) await change(id, set);
    await change(asked.id, `status = 'completing', completing_at = now() - interval '61 minutes'`);
    // Taken, and asked what a device's completion is: nobody said yes to who is there now, and the original is gone.
    expect(await finish()).toMatchObject({ examined: 1, finished: 0 });
    expect((await uploadOf(asked.id))?.status ?? 'gone').not.toBe('completing');
    expect(await uploadOf(open.id)).toMatchObject({ status: 'open' });
    expect(await expire()).toMatchObject({ aborted: 1 });
    expect(await uploadOf(open.id)).toBeNull();
});

test('a move whose parts nobody compared: never put together here, as its original would go', async () => {
    const [checked, unchecked] = [await sent({ open: true }), await sent({ open: true })];
    const asked = `status = 'completing', completing_at = now() - interval '2 hours', ${MOVE}`;
    await change(checked.id, asked);
    await change(unchecked.id, `${asked}, part_check = 'off'`);
    const { objectKey } = (await uploadOf(unchecked.id))!;
    const made: string[] = [];
    const watching = {
        completeMultipart: async (...one: Parameters<ObjectStore['completeMultipart']>) => {
            made.push(one[0]);
            return store.completeMultipart(...one);
        },
    };
    expect(await finish(watching)).toMatchObject({ examined: 1 });
    expect(await uploadOf(unchecked.id)).toMatchObject({ status: 'completing' });
    // Its device didn't come back in time.
    await change(unchecked.id, `expires_at = now() - interval '1 minute'`);
    expect(await finish(watching)).toMatchObject({ examined: 1, letGo: 1, finished: 0 });
    expect(await space()).toEqual({ used: 0n, reserved: 0n });
    expect(made).toHaveLength(1);
    expect(made).not.toContain(objectKey);
});

test('conflicting, it waits a week from the first time that is found out, and goes after that', async () => {
    const file = await sent();
    await db.$client.query('update drive_nodes set key_epoch = key_epoch + 1 where id = $1', [
        top.id,
    ]);
    expect(await finish()).toMatchObject({ kept: 1, finished: 0, letGo: 0 });
    const state = async () =>
        (await server.getUploadState(owner.userId, owner.workspaceId, file.id)).upload;
    const { status, expiresAt } = await state();
    expect(status).toBe('conflicted');
    const left = new Date(expiresAt).getTime() - Date.now();
    expect(left).toBeGreaterThan(7 * DAY - 60_000);
    expect(left).toBeLessThanOrEqual(7 * DAY);
    // A request of its device beside the worker finds the same out four days on.
    await change(file.id, `expires_at = now() + interval '3 days'`);
    const { expiresAt: first } = await state();
    await driveRepository.finishCompleting(owner.workspaceId, file.id, file.size, owner.userId);
    expect((await state()).expiresAt).toBe(first);
    const hashes = () => db.$client.query('select 1 from drive_upload_hashes');
    expect((await hashes()).rowCount).toBe(2);
    expect(await expire()).toMatchObject({ examined: 0 });
    expect(await space()).toEqual({ used: 0n, reserved: file.size });

    // New keys for it are taken until then, and no longer, also where the hourly job is late.
    const attach = () =>
        driveRepository.attachUpload(owner.workspaceId, file.id, {
            userId: owner.userId,
            mode: 'same-node',
            keyEpoch: top.keyEpoch,
            contentKeyEnvelope: file.contentKeyEnvelope,
            versionSignature: randomBytes(64),
        });
    // As far as its signature, which isn't one here.
    await expect(attach()).rejects.toBeInstanceOf(driveRepository.UpgradedIdentityError);
    await change(file.id, 'expires_at = now()');
    expect(await attach()).toMatchObject({ status: 'expired' });
    expect(await expire()).toMatchObject({ aborted: 1 });
    expect(await space()).toEqual({ used: 0n, reserved: 0n });
    expect((await hashes()).rowCount).toBe(0);
});

test('cancelled or finished since the worker listed it: it stays so', async () => {
    const [finished, cancelled] = [await sent(), await sent()];
    await server.completeUpload(owner.userId, owner.workspaceId, finished.id);
    // As a new version’s stays behind: the row of a new file goes when it is cancelled.
    await change(cancelled.id, `status = 'aborted'`);
    for (const { id } of [finished, cancelled])
        expect(await unfinishedUploadsRepository.takeUnfinished(id)).toBeNull();
    expect(await uploadOf(finished.id)).toMatchObject({ status: 'completed' });
    expect(await uploadOf(cancelled.id)).toMatchObject({ status: 'aborted' });
});

test('its device is back while the store is asked: what the worker heard counts for nothing', async () => {
    const file = await sent();
    const { workspaceId, userId } = owner;
    const heard = await finish({
        listParts: async () => {
            await driveRepository.startCompleting(workspaceId, file.id, userId);
            return [];
        },
    });
    expect(heard).toMatchObject({ overtaken: 1, letGo: 0 });
    expect(await server.completeUpload(userId, workspaceId, file.id)).toMatchObject({
        status: 'completed',
        published: true,
    });
    expect(await space()).toEqual({ used: file.size, reserved: 0n });
});

test('worker and device at the same time, by any clock: their attempts are told apart', async () => {
    const file = await sent();
    // A minute the clock has yet to reach stands for the same millisecond.
    await change(
        file.id,
        `completing_at = date_trunc('milliseconds', now()) + interval '1 minute'`,
    );
    const { workspaceId, userId } = owner;
    const mark = async () => (await uploadOf(file.id))!.completingAt!.getTime();
    const before = await mark();
    const taken = (await unfinishedUploadsRepository.takeUnfinished(file.id))!;
    expect(taken.getTime()).toBeGreaterThan(before);
    const started = await driveRepository.startCompleting(workspaceId, file.id, userId);
    expect(await mark()).toBeGreaterThan(taken.getTime());
    expect(started.status === 'ok' && started.upload.completingAt?.getTime()).toBe(await mark());
    expect(
        await driveRepository.finishCompleting(workspaceId, file.id, null, undefined, taken),
    ).toMatchObject({ status: 'not-completing' });
});

test('its device is back as the worker had the store make it one object: that is what it finishes with', async () => {
    const file = await sent();
    const { workspaceId, userId } = owner;
    const result = await finish({
        completeMultipart: async (...one) => {
            const made = await store.completeMultipart(...one);
            expect(await server.completeUpload(userId, workspaceId, file.id)).toMatchObject({
                status: 'completed',
                published: true,
            });
            return made;
        },
    });
    expect(result).toMatchObject({ overtaken: 1, finished: 0, letGo: 0, failed: 0 });
    expect(await files()).toHaveLength(1);
    expect(await space()).toEqual({ used: file.size, reserved: 0n });
});
