import {
    AbortMultipartUploadCommand,
    CreateMultipartUploadCommand,
    GetObjectCommand,
    HeadObjectCommand,
    ListMultipartUploadsCommand,
    ListPartsCommand,
    S3ServiceException,
    UploadPartCommand,
} from '@aws-sdk/client-s3';
import { randomBytes, randomUUID } from 'node:crypto';
import { driveRepository, reportsRepository } from '@hushos/db';
import { afterAll, beforeAll, beforeEach, expect } from 'vitest';
import { db } from '../../db/src/client';
import { closeDatabase, resetDatabase, setTestAdmin } from '../../db/test/helpers';
import { replicateObjects } from '../src/jobs';
import type { ObjectStore } from '../src/storage';
import { file, member, root, type Account } from './fixtures';
import { makeBucket } from './garage';

/*
 * What the tests of the second copy share (src/replicate*.store.test.ts): two buckets of the local
 * Garage for each file of them, emptied of open uploads before every test, and what is done and asked
 * there. The parts are small, so that a file of ten is cheap.
 */

export const PART = 256 * 1024;
export let primary: Awaited<ReturnType<typeof makeBucket>>;
export let replica: Awaited<ReturnType<typeof makeBucket>>;
export let owner: Account;
let top: Awaited<ReturnType<typeof root>>;

/* Called once by each file, before its tests. */
export function betweenTwoBuckets() {
    beforeAll(() => {
        primary = makeBucket();
        replica = makeBucket();
    });
    afterAll(async () => {
        await primary?.remove();
        await replica?.remove();
        await closeDatabase();
    });
    beforeEach(async () => {
        await resetDatabase();
        // Uploads an earlier test left open on purpose.
        for (const { key, uploadId } of (await replica.store.listUploads('ws/')).uploads)
            await replica.store.abortMultipart(key, uploadId);
        owner = await member();
        top = await root(owner);
    });
}

export async function rows<T extends object>(text: string, ...values: unknown[]) {
    return (await db.$client.query<T>(text, values)).rows;
}

/* `bytes` stored as an app sends them, in parts of `partSize`. */
export async function store(to: ObjectStore, key: string, bytes: Buffer, partSize = PART) {
    const uploadId = await to.createMultipart(key);
    const parts = [];
    const count = Math.max(1, Math.ceil(bytes.length / partSize));
    for (let index = 0; index < count; index++)
        parts.push(await part(to, key, uploadId, index + 1, cut(bytes, index, partSize)));
    await to.completeMultipart(key, uploadId, parts);
}
export const cut = (bytes: Buffer, index: number, partSize = PART) =>
    bytes.subarray(index * partSize, (index + 1) * partSize);
export async function part(
    to: ObjectStore,
    Key: string,
    UploadId: string,
    partNumber: number,
    Body: Buffer,
) {
    const { ETag } = await to.client.send(
        new UploadPartCommand({ Bucket: to.bucket, Key, UploadId, PartNumber: partNumber, Body }),
    );
    return { partNumber, etag: ETag! };
}

/* A published file of `parts` parts, the last a little short, with its bytes at the primary. */
export async function stored(parts: number, partSize = PART) {
    const bytes = randomBytes(parts * PART - 1000);
    const node = await file(owner, top, BigInt(bytes.length));
    const [version] = await rows<{ object_id: string }>(
        'select object_id from file_versions where node_id = $1',
        node.id,
    );
    const objectId = version!.object_id;
    const key = `ws/${owner.workspaceId}/${objectId}`;
    await store(primary.store, key, bytes, partSize);
    return { nodeId: node.id, objectId, key, bytes };
}
export type Stored = Awaited<ReturnType<typeof stored>>;

/* The real store, with `before` and `after` told of each command it is sent. */
export function watched(
    real: ObjectStore,
    on: {
        before?: (command: unknown) => Promise<void> | void;
        after?: (command: unknown) => Promise<void> | void;
    },
): ObjectStore {
    const client = new Proxy(real.client, {
        get(target, name) {
            if (name !== 'send') return Reflect.get(target, name);
            return async (command: never, options: never) => {
                await on.before?.(command);
                const answer = await target.send(command, options);
                await on.after?.(command);
                return answer;
            };
        },
    });
    /* What the store does through a method of its own, told as the command it sends. */
    const told =
        <A extends unknown[], T>(name: (...args: A) => unknown, run: (...args: A) => Promise<T>) =>
        async (...args: A) => {
            const command = name(...args);
            await on.before?.(command);
            const answer = await run(...args);
            await on.after?.(command);
            return answer;
        };
    const { bucket: Bucket } = real;
    return {
        ...real,
        client,
        head: told(
            (Key) => new HeadObjectCommand({ Bucket, Key }),
            (key: string) => real.head(key),
        ),
        listUploads: told(
            (Prefix) => new ListMultipartUploadsCommand({ Bucket, Prefix }),
            (...args: Parameters<typeof real.listUploads>) => real.listUploads(...args),
        ),
        listParts: told(
            (Key, UploadId) => new ListPartsCommand({ Bucket, Key, UploadId }),
            (...args: Parameters<typeof real.listParts>) => real.listParts(...args),
        ),
        createMultipart: told(
            (Key) => new CreateMultipartUploadCommand({ Bucket, Key }),
            (...args: Parameters<typeof real.createMultipart>) => real.createMultipart(...args),
        ),
        abortMultipart: told(
            (Key, UploadId) => new AbortMultipartUploadCommand({ Bucket, Key, UploadId }),
            (...args: Parameters<typeof real.abortMultipart>) => real.abortMultipart(...args),
        ),
    };
}
/* An answer of the store's, as the SDK throws it. */
export const answer = (httpStatusCode: number, name = 'InvalidRequest') =>
    new S3ServiceException({ name, $fault: 'client', $metadata: { httpStatusCode } });

export function copy(
    which: 'small' | 'large',
    options: {
        from?: ObjectStore;
        to?: ObjectStore;
        signal?: AbortSignal;
        limit?: number;
        askEveryMs?: number;
        answerWithinMs?: number;
    } = {},
) {
    return replicateObjects(
        { primary: options.from ?? primary.store, replica: options.to ?? replica.store },
        which,
        {
            signal: options.signal,
            largeOver: BigInt(2 * PART),
            limit: options.limit,
            copy: {
                partSize: PART,
                askEveryMs: options.askEveryMs,
                answerWithinMs: options.answerWithinMs,
            },
        },
    );
}

export async function bytesAt(from: ObjectStore, key: string) {
    const { Body } = await from.client.send(
        new GetObjectCommand({ Bucket: from.bucket, Key: key }),
    );
    return Buffer.from(await Body!.transformToByteArray());
}
export const uploadsOpen = async (key: string) =>
    (await replica.store.listUploads(key)).uploads.map((upload) => upload.uploadId);
export async function markedCopied({ objectId }: Stored) {
    const [row] = await rows<{ replicated_at: string | null }>(
        'select replicated_at from drive_objects where id = $1',
        objectId,
    );
    return row!.replicated_at !== null;
}
export async function expectWhole(object: Stored) {
    expect((await bytesAt(replica.store, object.key)).equals(object.bytes)).toBe(true);
    expect(await markedCopied(object)).toBe(true);
    expect(await uploadsOpen(object.key)).toEqual([]);
}
export async function expectNoCopy(object: Stored) {
    expect(await replica.store.head(object.key)).toBeNull();
    expect(await uploadsOpen(object.key)).toEqual([]);
}
export async function purge(object: Stored) {
    const at = { workspaceId: owner.workspaceId, nodeId: object.nodeId };
    await driveRepository.trashNode(at);
    await driveRepository.purgeNode(at);
}
/* Somebody reports it. Answers how the report lets go of it. */
export async function reported(object: Stored) {
    const [node] = await rows<{ key_epoch: number }>(
        'select key_epoch from drive_nodes where id = $1',
        object.nodeId,
    );
    await setTestAdmin((await member()).userId);
    const made = await reportsRepository.createReport({
        id: randomUUID(),
        workspaceId: owner.workspaceId,
        nodeId: object.nodeId,
        keyEpoch: node!.key_epoch,
        linkId: null,
        shareId: null,
        category: 'other',
        reason: 'Looks wrong.',
        reporterUserId: null,
        reporterEmail: null,
        reporterAddressHash: null,
        keys: (await reportsRepository.listOperators()).map((operator) => ({
            operatorUserId: operator.userId,
            keyEnvelope: randomBytes(1224),
        })),
    });
    if (made.status !== 'ok') throw new Error(made.status);
    const { id } = made.report;
    return () =>
        reportsRepository.resolveReport(id, owner.userId, { status: 'dismissed', hold: false });
}
/* As a worker of a version before `copy_begun`, or one without a replica, closed a row. */
export const CLOSE = `update drive_object_deletions
    set primary_deleted_at = now(), delete_replica_after = null, done_at = now() where object_id = $1`;
export const both = () => ({ primary: primary.store, replica: replica.store });
/* The undo window of every deletion passes. */
export const later = () =>
    rows(`update drive_object_deletions set delete_replica_after = now() - interval '1 minute'
          where delete_replica_after is not null`);
/* A run ended once `parts` parts are at the replica, as a deploy ends it. */
export async function stopAfter(parts: number) {
    const stop = new AbortController();
    let sent = 0;
    const to = watched(replica.store, {
        after(command) {
            if (command instanceof UploadPartCommand && ++sent === parts) stop.abort();
        },
    });
    return copy('large', { to, signal: stop.signal });
}
