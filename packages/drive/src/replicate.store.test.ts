import {
    AbortMultipartUploadCommand,
    CompleteMultipartUploadCommand,
    CreateMultipartUploadCommand,
    GetObjectCommand,
    HeadObjectCommand,
    ListMultipartUploadsCommand,
    ListPartsCommand,
    S3ServiceException,
    UploadPartCommand,
} from '@aws-sdk/client-s3';
import { randomBytes } from 'node:crypto';
import { driveRepository } from '@hushos/db';
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { db } from '../../db/src/client';
import { closeDatabase, resetDatabase } from '../../db/test/helpers';
import { file, member, root, type Account } from '../test/fixtures';
import { makeBucket } from '../test/garage';
import { PART_SIZE, nameOfParts, planParts, within } from './copy-object';
import { auditObjects, deleteObjects, replicateObjects, sweepCopies, sweepOrphans } from './jobs';
import type { ObjectStore } from './storage';

/*
 * The second copy, between two buckets of the local Garage: what a copy that was cut off leaves,
 * what the next one makes of it, and that nothing is called copied that isn't. The parts are small,
 * so that a file of ten is cheap; everything else is what the worker runs.
 */

const PART = 256 * 1024;
let primary: Awaited<ReturnType<typeof makeBucket>>;
let replica: Awaited<ReturnType<typeof makeBucket>>;
let owner: Account;
let top: Awaited<ReturnType<typeof root>>;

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

async function rows<T extends object>(text: string, ...values: unknown[]) {
    return (await db.$client.query<T>(text, values)).rows;
}

/* `bytes` stored as an app sends them, in parts of `partSize`. */
async function store(to: ObjectStore, key: string, bytes: Buffer, partSize = PART) {
    const uploadId = await to.createMultipart(key);
    const parts = [];
    const count = Math.max(1, Math.ceil(bytes.length / partSize));
    for (let index = 0; index < count; index++)
        parts.push(await part(to, key, uploadId, index + 1, cut(bytes, index, partSize)));
    await to.completeMultipart(key, uploadId, parts);
}
const cut = (bytes: Buffer, index: number, partSize = PART) =>
    bytes.subarray(index * partSize, (index + 1) * partSize);
async function part(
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
async function stored(parts: number, partSize = PART) {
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
type Stored = Awaited<ReturnType<typeof stored>>;

/* The real store, with `before` and `after` told of each command it is sent. */
function watched(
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
const answer = (httpStatusCode: number, name = 'InvalidRequest') =>
    new S3ServiceException({ name, $fault: 'client', $metadata: { httpStatusCode } });

function copy(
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

async function bytesAt(from: ObjectStore, key: string) {
    const { Body } = await from.client.send(
        new GetObjectCommand({ Bucket: from.bucket, Key: key }),
    );
    return Buffer.from(await Body!.transformToByteArray());
}
const uploadsOpen = async (key: string) =>
    (await replica.store.listUploads(key)).uploads.map((upload) => upload.uploadId);
async function markedCopied({ objectId }: Stored) {
    const [row] = await rows<{ replicated_at: string | null }>(
        'select replicated_at from drive_objects where id = $1',
        objectId,
    );
    return row!.replicated_at !== null;
}
async function expectWhole(object: Stored) {
    expect((await bytesAt(replica.store, object.key)).equals(object.bytes)).toBe(true);
    expect(await markedCopied(object)).toBe(true);
    expect(await uploadsOpen(object.key)).toEqual([]);
}
async function expectNoCopy(object: Stored) {
    expect(await replica.store.head(object.key)).toBeNull();
    expect(await uploadsOpen(object.key)).toEqual([]);
}
async function purge(object: Stored) {
    const at = { workspaceId: owner.workspaceId, nodeId: object.nodeId };
    await driveRepository.trashNode(at);
    await driveRepository.purgeNode(at);
}
/* As a worker of a version before `copy_begun`, or one without a replica, closed a row. */
const CLOSE = `update drive_object_deletions
    set primary_deleted_at = now(), delete_replica_after = null, done_at = now() where object_id = $1`;
const both = () => ({ primary: primary.store, replica: replica.store });
/* The undo window of every deletion passes. */
const later = () =>
    rows(`update drive_object_deletions set delete_replica_after = now() - interval '1 minute'
          where delete_replica_after is not null`);
/* A run ended once `parts` parts are at the replica, as a deploy ends it. */
async function stopAfter(parts: number) {
    const stop = new AbortController();
    let sent = 0;
    const to = watched(replica.store, {
        after(command) {
            if (command instanceof UploadPartCommand && ++sent === parts) stop.abort();
        },
    });
    return copy('large', { to, signal: stop.signal });
}

describe('a copy that was cut off', () => {
    test('goes on from the parts that arrived, and is only then called copied', async () => {
        const object = await stored(10);
        const first = await stopAfter(4);
        expect(first).toMatchObject({ copied: 0, failed: 0, stopped: true });
        expect(await markedCopied(object)).toBe(false);
        expect(await uploadsOpen(object.key)).toHaveLength(1);

        const second = await copy('large');
        expect(second).toMatchObject({ copied: 1, stopped: false });
        expect(second.takenOverBytes).toBeGreaterThanOrEqual(4 * PART);
        // Nothing the replica had was sent again.
        expect(second.bytes + second.takenOverBytes).toBe(object.bytes.length);
        await expectWhole(object);
    });

    test('goes on after an error too, which holds up no other file', async () => {
        const [object, other] = [await stored(10), await stored(4)];
        let sent = 0;
        const to = watched(replica.store, {
            before(command) {
                if (!(command instanceof UploadPartCommand) || command.input.Key !== object.key)
                    return;
                if (++sent > 5) throw new Error('The connection was cut.');
            },
        });
        const first = await copy('large', { to });
        expect(first).toMatchObject({ copied: 1, failed: 1 });
        expect(first.failures[0]).toMatchObject({ object: object.objectId });
        expect(await markedCopied(object)).toBe(false);
        await expectWhole(other);

        const second = await copy('large');
        expect(second).toMatchObject({ copied: 1, takenOverBytes: 5 * PART });
        await expectWhole(object);
    });

    test('sends a part that is missing at the replica, or has the wrong size', async () => {
        const object = await stored(6);
        const uploadId = await replica.store.createMultipart(object.key);
        const put = (number: number, bytes: Buffer) =>
            part(replica.store, object.key, uploadId, number, bytes);
        await put(1, cut(object.bytes, 0));
        await put(2, cut(object.bytes, 1).subarray(1));
        await put(5, cut(object.bytes, 4));
        const run = await copy('large');
        expect(run).toMatchObject({ copied: 1, takenOverBytes: 2 * PART });
        await expectWhole(object);
    });

    // Told from the primary's name for the object, or by reading it again where that says nothing.
    test.each([
        ['as an app does', PART],
        ['in parts of another size', PART * 2],
    ])('sends a part again that holds other bytes, of a file stored %s', async (_, storedIn) => {
        const object = await stored(6, storedIn);
        const uploadId = await replica.store.createMultipart(object.key);
        await part(replica.store, object.key, uploadId, 1, cut(object.bytes, 0));
        await part(replica.store, object.key, uploadId, 3, randomBytes(PART));
        expect(await copy('large')).toMatchObject({ copied: 1, takenOverBytes: 2 * PART });
        await expectWhole(object);
    });

    test('leaves an upload that is no copy of the file, and ends it', async () => {
        const object = await stored(4);
        const uploadId = await replica.store.createMultipart(object.key);
        await part(replica.store, object.key, uploadId, 1, cut(object.bytes, 0));
        await part(replica.store, object.key, uploadId, 5, randomBytes(PART));
        expect(await copy('large')).toMatchObject({ copied: 1, takenOverBytes: 0 });
        await expectWhole(object);
    });

    test('goes on with the upload that has more, and ends one begun later', async () => {
        const object = await stored(6);
        await stopAfter(3);
        // Garage itself ends those begun before the one it puts together, but not this.
        const later = await replica.store.createMultipart(object.key);
        await part(replica.store, object.key, later, 1, cut(object.bytes, 0));
        const second = await copy('large');
        expect(second).toMatchObject({ copied: 1 });
        expect(second.takenOverBytes).toBeGreaterThanOrEqual(3 * PART);
        await expectWhole(object);
    });

    test('is not called copied when somebody else ended its upload', async () => {
        const object = await stored(4);
        const to = watched(replica.store, {
            async before(command) {
                if (command instanceof CompleteMultipartUploadCommand)
                    await replica.store.abortMultipart(object.key, command.input.UploadId!);
            },
        });
        // What an earlier copy left under the key, of the same size.
        await store(replica.store, object.key, randomBytes(object.bytes.length));
        expect(await copy('large', { to })).toMatchObject({ copied: 0, failed: 1 });
        expect(await markedCopied(object)).toBe(false);
        expect(await copy('large')).toMatchObject({ copied: 1 });
        await expectWhole(object);
    });

    test('copies nothing again when it was whole but not yet written down', async () => {
        const object = await stored(4);
        await store(replica.store, object.key, object.bytes);
        expect(await copy('large')).toMatchObject({ copied: 1, bytes: 0 });
        await expectWhole(object);
    });

    test('starts again, and leaves nothing, where the store does not list uploads', async () => {
        const object = await stored(6);
        let sent = 0;
        const listing = async (command: unknown) => {
            // AWS doesn't say that an object is missing either, to credentials that may not list.
            const absent =
                command instanceof HeadObjectCommand &&
                !(await replica.store.head(command.input.Key!));
            if (absent || command instanceof ListMultipartUploadsCommand)
                throw answer(403, 'AccessDenied');
        };
        const cutOff = watched(replica.store, {
            async before(command) {
                await listing(command);
                if (command instanceof UploadPartCommand && ++sent > 3) throw new Error('Cut.');
            },
        });
        expect(await copy('large', { to: cutOff })).toMatchObject({ copied: 0, failed: 1 });
        await expectNoCopy(object);
        const denied = watched(replica.store, { before: listing });
        expect(await copy('large', { to: denied })).toMatchObject({ copied: 1 });
        await expectWhole(object);
    });
});

describe('a store that is not as R2 is', () => {
    /* Never a second upload of one object beside the first. */
    const alone = async (command: unknown) => {
        if (command instanceof CreateMultipartUploadCommand)
            expect(await uploadsOpen(command.input.Key!)).toEqual([]);
    };

    test('a copy begins anew, beside nothing, where parts are not named by their MD5', async () => {
        const object = await stored(6);
        const opaque = (on: Parameters<typeof watched>[1]) => {
            const store = watched(replica.store, {
                ...on,
                async before(command) {
                    await alone(command);
                    await on.before?.(command);
                },
            });
            return {
                ...store,
                listParts: async (key: string, uploadId: string) =>
                    (await store.listParts(key, uploadId))?.map((one) => ({
                        ...one,
                        etag: `"4_z${one.partNumber}"`,
                    })) ?? null,
            };
        };
        for (const run of [1, 2, 3]) {
            let sent = 0;
            const stop = new AbortController();
            const to = opaque({
                after(command) {
                    if (command instanceof UploadPartCommand && ++sent === 3) stop.abort();
                },
            });
            const { stopped, restarted } = await copy('large', { to, signal: stop.signal });
            expect({ stopped, restarted }).toEqual({ stopped: true, restarted: run > 1 ? 1 : 0 });
            expect(await uploadsOpen(object.key)).toHaveLength(1);
        }
        const last = await copy('large', { to: opaque({}) });
        expect(last).toMatchObject({ copied: 1, takenOverBytes: 0, restarted: 1 });
        expect(last.restarts).toEqual([
            { object: object.objectId, why: expect.stringContaining('MD5') },
        ]);
        await expectWhole(object);
    });

    test.each([400, 403, 500])(
        'an upload whose wrong part it will not replace is ended (%i), and the next run copies',
        async (status) => {
            const object = await stored(4);
            const uploadId = await replica.store.createMultipart(object.key);
            await part(replica.store, object.key, uploadId, 2, randomBytes(PART));
            const to = watched(replica.store, {
                async before(command) {
                    await alone(command);
                    if (
                        command instanceof UploadPartCommand &&
                        command.input.UploadId === uploadId &&
                        command.input.PartNumber === 2
                    )
                        throw answer(status);
                },
            });
            const first = await copy('large', { to });
            expect(first).toMatchObject({ copied: 0, failed: 1 });
            expect(first.failures[0]!.error).toContain('did not replace a part');
            expect(await uploadsOpen(object.key)).toEqual([]);
            expect(await copy('large', { to })).toMatchObject({ copied: 1, takenOverBytes: 0 });
            await expectWhole(object);
        },
    );

    /* The first upload can't be put together, whoever tries and however often. */
    const neverWhole = (error: Error) => {
        let first: string | undefined;
        return watched(replica.store, {
            async before(command) {
                await alone(command);
                if (!(command instanceof CompleteMultipartUploadCommand)) return;
                first ??= command.input.UploadId;
                if (command.input.UploadId === first) throw error;
            },
        });
    };
    test('an upload it will not put together is ended, and the next run copies', async () => {
        const object = await stored(4);
        const to = neverWhole(answer(400, 'InvalidPart'));
        const first = await copy('large', { to });
        expect(first.failures[0]!.error).toContain('did not put the parts together');
        expect(await uploadsOpen(object.key)).toEqual([]);
        expect(await copy('large', { to })).toMatchObject({ copied: 1 });
        await expectWhole(object);
    });

    test('one it has a fault with is tried twice, and only then ended', async () => {
        const object = await stored(4);
        const to = neverWhole(answer(500, 'InternalError'));
        expect(await copy('large', { to })).toMatchObject({ failed: 1 });
        expect(await uploadsOpen(object.key)).toHaveLength(1);
        expect(await copy('large', { to })).toMatchObject({ failed: 1, bytes: 0 });
        expect(await uploadsOpen(object.key)).toEqual([]);
        expect(await copy('large', { to })).toMatchObject({ copied: 1 });
        await expectWhole(object);
    });

    test.each([
        [403, 'AccessDenied'],
        // As a proxy before the store says it, without a name of S3's.
        [503, 'UnknownError'],
    ])('one is kept that it is not allowed or too busy for now (%i)', async (status, name) => {
        const object = await stored(4);
        for (let run = 0; run < 2; run++)
            expect(await copy('large', { to: neverWhole(answer(status, name)) })).toMatchObject({
                failed: 1,
            });
        expect(await copy('large')).toMatchObject({ copied: 1, bytes: 0 });
        await expectWhole(object);
    });

    test('a part it will not take ends the upload, one that was damaged on the way does not', async () => {
        const object = await stored(4);
        const refusing = (error: Error) =>
            watched(replica.store, {
                before(command) {
                    if (command instanceof UploadPartCommand && command.input.PartNumber === 4)
                        throw error;
                },
            });
        expect(await copy('large', { to: refusing(answer(400, 'BadDigest')) })).toMatchObject({
            failed: 1,
        });
        expect(await uploadsOpen(object.key)).toHaveLength(1);
        expect(await copy('large', { to: refusing(answer(400)) })).toMatchObject({ failed: 1 });
        expect(await uploadsOpen(object.key)).toEqual([]);
    });
});

describe('a store that no longer answers', () => {
    const silent = () =>
        watched(replica.store, {
            before: (command) =>
                command instanceof ListMultipartUploadsCommand
                    ? new Promise<void>(() => {})
                    : undefined,
        });

    test('lets the worker stop', async () => {
        const object = await stored(4);
        const signal = AbortSignal.timeout(500);
        expect(await copy('large', { to: silent(), signal })).toMatchObject({ stopped: true });
        expect(await markedCopied(object)).toBe(false);
        expect(await copy('large')).toMatchObject({ copied: 1 });
    });

    test('lets it stop also as a request begins', async () => {
        const stop = new AbortController();
        const request = () => {
            stop.abort(new Error('Told to stop.'));
            return new Promise<void>(() => {});
        };
        await expect(within(20_000, stop.signal, request)).rejects.toThrow('Told to stop.');
    });

    test('is given up in time, and the lock with it', async () => {
        await stored(4);
        expect(await copy('large', { to: silent(), answerWithinMs: 1000 })).toMatchObject({
            failed: 1,
            stopped: false,
        });
        expect(await copy('large')).toMatchObject({ copied: 1 });
    });
});

describe('a copy that is there', () => {
    test('is written down though the worker was told to stop meanwhile', async () => {
        const object = await stored(4);
        const stop = new AbortController();
        let whole = false;
        const to = watched(replica.store, {
            after(command) {
                whole ||= command instanceof CompleteMultipartUploadCommand;
            },
            before() {
                if (whole) stop.abort();
            },
        });
        expect(await copy('large', { to, signal: stop.signal })).toMatchObject({ copied: 1 });
        expect(stop.signal.aborted).toBe(true);
        expect(await markedCopied(object)).toBe(true);
    });

    test('is written down before anything is tidied up, which ends with the worker', async () => {
        const object = await stored(4);
        const stop = new AbortController();
        let whole = false;
        let tidying = () => {};
        const reached = new Promise<void>((resolve) => (tidying = resolve));
        const to = watched(replica.store, {
            after(command) {
                whole ||= command instanceof CompleteMultipartUploadCommand;
            },
            before(command) {
                if (!whole || !(command instanceof ListMultipartUploadsCommand)) return;
                tidying();
                return new Promise<void>(() => {});
            },
        });
        const running = copy('large', { to, signal: stop.signal });
        await reached;
        expect(await markedCopied(object)).toBe(true);
        stop.abort();
        expect(await running).toMatchObject({ copied: 1 });
    });
});

describe('what the primary holds', () => {
    test.each([
        ['small', 2],
        ['large', 6],
    ] as const)('is not copied when its size is not the file’s (%s)', async (which, parts) => {
        const [object, other] = [await stored(parts), await stored(parts)];
        await store(
            primary.store,
            object.key,
            object.bytes.subarray(0, object.bytes.length - PART),
        );
        expect(await copy(which)).toMatchObject({ copied: 1, failed: 1 });
        expect(await markedCopied(object)).toBe(false);
        await expectNoCopy(object);
        await expectWhole(other);
    });

    test('is not mixed from two objects when it changes on the way', async () => {
        const object = await stored(24);
        let sent = 0;
        let changed: Promise<void> | undefined;
        const to = watched(replica.store, {
            async before(command) {
                if (!(command instanceof UploadPartCommand)) return;
                if (++sent === 2)
                    changed = store(primary.store, object.key, randomBytes(object.bytes.length));
                await changed;
            },
        });
        expect(await copy('large', { to })).toMatchObject({ copied: 0, failed: 1 });
        await store(primary.store, object.key, object.bytes);
        expect(await copy('large')).toMatchObject({ copied: 1 });
        await expectWhole(object);
    });
});

describe('a file deleted while it is copied', () => {
    test('is still copied when it was purged: its only copy goes to the replica first', async () => {
        const object = await stored(8);
        await stopAfter(3);
        await purge(object);
        expect(
            await deleteObjects({ primary: primary.store, replica: replica.store }),
        ).toMatchObject({ primaries: 0, replicas: 0, waiting: 1 });
        expect(await copy('small')).toMatchObject({ copied: 0, failed: 0 });
        const run = await copy('large');
        expect(run).toMatchObject({ copied: 1 });
        expect(run.takenOverBytes).toBeGreaterThanOrEqual(3 * PART);
        expect(
            await rows(
                'select replicated from drive_object_deletions where object_id = $1',
                object.objectId,
            ),
        ).toEqual([{ replicated: true }]);
        expect((await bytesAt(replica.store, object.key)).equals(object.bytes)).toBe(true);
    });

    /* As an operator, or another worker, that ended the deletion meanwhile. */
    const over = async (object: Stored) => {
        await purge(object);
        await rows(CLOSE, object.objectId);
    };

    test('ends the copy and its upload once nothing is owed any more', async () => {
        const object = await stored(24);
        let sent = 0;
        const to = watched(replica.store, {
            async after(command) {
                if (command instanceof UploadPartCommand && ++sent === 2) await over(object);
            },
        });
        const run = await copy('large', { to, askEveryMs: 0 });
        expect(run).toMatchObject({ copied: 0, dropped: 1, failed: 0 });
        expect(run.bytes).toBeLessThan(object.bytes.length);
        await expectNoCopy(object);
    });

    test('takes the copy away when the deletion was over just before it', async () => {
        const object = await stored(4);
        const to = watched(replica.store, {
            async after(command) {
                if (command instanceof CompleteMultipartUploadCommand) await over(object);
            },
        });
        expect(await copy('large', { to })).toMatchObject({ copied: 0, dropped: 1 });
        // Through the outbox, so that a store that is away then is asked again.
        const stores = { primary: primary.store, replica: replica.store };
        expect(await deleteObjects(stores)).toMatchObject({ primaries: 0, replicas: 1 });
        await expectNoCopy(object);
    });

    test('takes the copy of a file whose primary was lost away after the window', async () => {
        const object = await stored(4);
        await copy('large');
        await driveRepository.recordObjectAudit(object.objectId, 'missing');
        await purge(object);
        const stores = { primary: primary.store, replica: replica.store };
        expect(await deleteObjects(stores)).toMatchObject({ primaries: 1, replicas: 0 });
        expect(await replica.store.head(object.key)).not.toBeNull();
        await rows(
            `update drive_object_deletions set delete_replica_after = now() - interval '1 minute'`,
        );
        expect(await deleteObjects(stores)).toMatchObject({ replicas: 1 });
        await expectNoCopy(object);
    });
});

/*
 * Whatever a worker was at when it was killed, and whenever the file was deleted: once every deletion
 * has run its course nothing of the file is at either store. Each request to the replica is a step, and
 * the worker is killed before it was sent, or after it was answered and before the worker knew.
 */
describe('nothing of a deleted file stays', () => {
    const DELETED = {
        deleted: purge,
        'lost at the primary, then deleted': async (object: Stored) => {
            await driveRepository.recordObjectAudit(object.objectId, 'missing');
            await primary.store.delete(object.key);
            await purge(object);
        },
        'deleted while no replica was configured': async (object: Stored) => {
            await purge(object);
            await deleteObjects({ primary: primary.store, replica: null });
        },
    };
    const killed = (
        at: number,
        when: 'before' | 'after',
        meanwhile?: () => Promise<void>,
    ): { to: ObjectStore; steps: () => number } => {
        let step = 0;
        let dead = false;
        // Several parts are under way at once, so each request keeps its own number.
        const steps = new WeakMap<object, number>();
        const tell = (now: 'before' | 'after') => async (command: unknown) => {
            if (now === 'before' && !dead) steps.set(command as object, ++step);
            if (!dead && steps.get(command as object) === at && now === when) {
                dead = true;
                await meanwhile?.();
            }
            if (dead) throw new Error('Killed.');
        };
        const to = watched(replica.store, { before: tell('before'), after: tell('after') });
        return { to, steps: () => step };
    };
    async function everythingRun() {
        for (let round = 0; round < 2; round++) {
            await deleteObjects(both());
            for (const which of ['small', 'large'] as const) await copy(which);
        }
        await later();
        await deleteObjects(both());
        await sweepCopies(
            { replica: replica.store },
            { now: new Date(Date.now() + 1.1 * 24 * 3600 * 1000) },
        );
    }

    const cases = Object.entries(DELETED).flatMap(([how, remove]) =>
        (['before', 'between', 'after'] as const).flatMap((moment) =>
            (['small', 'large'] as const).map((which) => ({ how, remove, moment, which })),
        ),
    );
    test.each(cases)(
        '$how $moment a $which copy that is killed at any step',
        { timeout: 180_000 },
        async ({ remove, moment, which }) => {
            // A small one of one part goes over whole.
            const parts = which === 'large' ? 3 : 1;
            await stored(parts);
            const whole = killed(Infinity, 'before');
            await copy(which, { to: whole.to });
            // Else nothing below was tried.
            expect(whole.steps()).toBeGreaterThanOrEqual(which === 'large' ? 8 : 1);
            for (let at = 1; at <= whole.steps(); at++)
                for (const when of ['before', 'after'] as const) {
                    const object = await stored(parts);
                    const step = `step ${at}, ${when}`;
                    if (moment === 'before') await remove(object);
                    const { to } = killed(
                        at,
                        when,
                        moment === 'between' ? () => remove(object) : undefined,
                    );
                    await copy(which, { to });
                    if (moment === 'after') await remove(object);
                    await everythingRun();
                    expect(await replica.store.head(object.key), step).toBeNull();
                    expect(await primary.store.head(object.key), step).toBeNull();
                    expect(await uploadsOpen(object.key), step).toEqual([]);
                    expect(
                        await rows(
                            'select object_id from drive_object_deletions where done_at is null',
                        ),
                        step,
                    ).toEqual([]);
                }
        },
    );

    test('nor of one whose only copy was gone before it could be copied', async () => {
        const object = await stored(4);
        await purge(object);
        await primary.store.delete(object.key);
        expect(await copy('large')).toMatchObject({ dropped: 1, failed: 0 });
        expect(await deleteObjects(both())).toMatchObject({ primaries: 1, waiting: 0 });
    });

    test('nor of one whose primary is not what was stored, which is said', async () => {
        const object = await stored(4);
        await store(primary.store, object.key, object.bytes.subarray(0, 3 * PART));
        // While a file has it, it is a fault, and stays one.
        const live = await copy('large');
        expect(live).toMatchObject({ copied: 0, dropped: 0, failed: 1, wrongSize: 0 });
        expect(live.failures[0]!.error).toContain(`${3 * PART} bytes of ${object.bytes.length}`);

        await purge(object);
        // Not on a store's word that it can't say.
        const silent = watched(primary.store, {
            before(command) {
                if (command instanceof HeadObjectCommand) throw answer(500);
            },
        });
        expect(await copy('large', { from: silent })).toMatchObject({ failed: 1, dropped: 0 });
        expect(await deleteObjects(both())).toMatchObject({ primaries: 0, waiting: 1 });

        expect(await copy('large')).toMatchObject({
            copied: 0,
            failed: 0,
            dropped: 1,
            wrongSizes: [
                {
                    object: object.objectId,
                    bytes: 3 * PART,
                    expected: object.bytes.length,
                },
            ],
        });
        expect(await deleteObjects(both())).toMatchObject({ primaries: 1, waiting: 0 });
        expect(await primary.store.head(object.key)).toBeNull();
        await expectNoCopy(object);
    });

    test('nor what a version from before copied and did not say, deleted while there was no replica', async () => {
        const object = await stored(4);
        await store(replica.store, object.key, object.bytes);
        await purge(object);
        await rows('update drive_object_deletions set copy_begun = null');
        expect(await deleteObjects({ ...both(), replica: null })).toMatchObject({ primaries: 1 });
        expect(await deleteObjects(both())).toMatchObject({ reopened: 1 });
        await later();
        expect(await deleteObjects(both())).toMatchObject({ replicas: 1 });
        await expectNoCopy(object);
    });

    test('nor what comes to the primary after its deletion was over', async () => {
        const [over, open] = [await stored(1), await stored(1)];
        for (const object of [over, open]) await purge(object);
        await rows(CLOSE, over.objectId);
        await store(primary.store, over.key, over.bytes);
        // The other waits for its copy: what the primary has is the only one.
        const now = new Date(Date.now() + 8 * 24 * 3600 * 1000);
        await sweepOrphans({ primary: primary.store, replica: null }, { now });
        expect(await primary.store.head(over.key)).toBeNull();
        expect(await primary.store.head(open.key)).not.toBeNull();
    });

    test('nor what a version from before wrote or closed', async () => {
        const [closed, written] = [await stored(4), await stored(4)];
        for (const { key, bytes } of [closed, written]) await store(replica.store, key, bytes);
        for (const object of [closed, written]) {
            await driveRepository.recordObjectAudit(object.objectId, 'missing');
            await purge(object);
        }
        // As its web app wrote the rows: without the new columns.
        await rows('update drive_object_deletions set copy_begun = null, ciphertext_size = null');
        await rows(CLOSE, closed.objectId);
        expect(await deleteObjects(both())).toMatchObject({ primaries: 1, reopened: 1 });
        // The undo window is kept, and the rows are opened once.
        expect(await deleteObjects(both())).toMatchObject({ replicas: 0, reopened: 0 });
        await later();
        expect(await deleteObjects(both())).toMatchObject({ replicas: 2, reopened: 0 });
        for (const object of [closed, written]) await expectNoCopy(object);
    });
});

describe('the outbox', () => {
    /* `count` rows of deletions that can't move, older than any other. */
    const waiting = (count: number, columns: string) =>
        rows(
            `insert into drive_object_deletions
                (object_id, workspace_id, object_key, published, replicated, primary_deleted_at,
                 delete_replica_after, created_at)
             select gen_random_uuid(), $1, 'ws/none/' || n, ${columns}, now() - interval '1 year'
             from generate_series(1, ${count}) n`,
            owner.workspaceId,
        );

    test('is not held up by more than a page of deletions that wait', async () => {
        const [copied, due] = [await stored(1), await stored(1)];
        await copy('small');
        await purge(due);
        await deleteObjects(both());
        await later();
        await purge(copied);
        // For their copy, and for the end of the undo window.
        await waiting(450, 'true, false, null, null');
        await waiting(450, `true, true, now(), now() + interval '1 day'`);
        expect(await deleteObjects(both())).toMatchObject({
            primaries: 1,
            replicas: 1,
            waiting: 450,
        });
        await expectNoCopy(due);
        expect(await primary.store.head(copied.key)).toBeNull();
    });

    test('says an object’s size, so the other job does not ask the store for it', async () => {
        for (let count = 0; count < 3; count++) await purge(await stored(6));
        let asked = 0;
        const from = watched(primary.store, {
            before() {
                asked++;
            },
        });
        expect(await copy('small', { from })).toMatchObject({ copied: 0, failed: 0 });
        expect(asked).toBe(0);
        // One from before is asked about once.
        await rows('update drive_object_deletions set ciphertext_size = null');
        for (let run = 0; run < 2; run++) await copy('small', { from });
        expect(asked).toBe(3);
        expect(await copy('large')).toMatchObject({ copied: 3 });
    });

    test('is done at once with an upload that never became a file', async () => {
        const object = await stored(4);
        await rows(`update drive_objects set status = 'pending' where id = $1`, object.objectId);
        await purge(object);
        await deleteObjects(both());
        expect(await rows('select 1 from drive_object_deletions where done_at is null')).toEqual(
            [],
        );
        expect(await deleteObjects(both())).toMatchObject({ reopened: 0 });
    });
});

describe('a lost primary copy', () => {
    const audit = (to: ObjectStore, signal?: AbortSignal) =>
        auditObjects({ primary: to, replica: replica.store }, 'primary', {
            signal,
            partSize: PART,
        });
    const lost = async () => {
        const object = await stored(8);
        await copy('large');
        await primary.store.delete(object.key);
        return object;
    };

    test('is brought back, going on after a restart from the parts that arrived', async () => {
        const object = await lost();
        const stop = new AbortController();
        let sent = 0;
        const count = (at: number) =>
            watched(primary.store, {
                after(command) {
                    if (command instanceof UploadPartCommand && ++sent === at) stop.abort();
                },
            });
        expect(await audit(count(3), stop.signal)).toMatchObject({ recovered: 0, stopped: true });
        const before = sent;
        expect(await audit(count(-1))).toMatchObject({ recovered: 1 });
        expect(before).toBeGreaterThanOrEqual(3);
        expect(sent - before).toBeLessThanOrEqual(8 - before);
        expect((await bytesAt(primary.store, object.key)).equals(object.bytes)).toBe(true);
    });

    test('does not come back once its file’s deletion was there', async () => {
        const object = await lost();
        const to = watched(primary.store, {
            async after(command) {
                if (!(command instanceof CompleteMultipartUploadCommand)) return;
                await purge(object);
                await deleteObjects(both());
                await store(primary.store, object.key, object.bytes);
            },
        });
        await audit(to);
        expect(await primary.store.head(object.key)).toBeNull();
    });

    test('nor when the worker that brought it was killed: it goes with the replica’s', async () => {
        const object = await lost();
        await purge(object);
        await deleteObjects(both());
        await store(primary.store, object.key, object.bytes);
        await later();
        await deleteObjects(both());
        expect(await primary.store.head(object.key)).toBeNull();
        await expectNoCopy(object);
    });
});

describe('beside each other', () => {
    test('no file is out of reach behind one that fails or is the other job’s', async () => {
        const [large, failing, small] = [await stored(6), await stored(2), await stored(2)];
        await store(primary.store, failing.key, failing.bytes.subarray(0, 1000));
        await purge(large);
        expect(await copy('small', { limit: 1 })).toMatchObject({ copied: 1, failed: 1 });
        await expectWhole(small);
        await purge(await stored(6));
        const late = await stored(2);
        await purge(late);
        expect(await copy('small', { limit: 1 })).toMatchObject({ copied: 1, failed: 1 });
        expect((await bytesAt(replica.store, late.key)).equals(late.bytes)).toBe(true);
    });

    test('two workers never copy at once: the second leaves it to the first', async () => {
        const object = await stored(8);
        let sent = 0;
        const to = watched(replica.store, {
            before(command) {
                if (command instanceof UploadPartCommand) sent++;
            },
        });
        const runs = await Promise.all([copy('large', { to }), copy('large', { to })]);
        expect(runs[0].copied + runs[1].copied).toBe(1);
        expect(runs.filter((run) => 'skipped' in run)).toHaveLength(1);
        expect(sent).toBe(8);
        await expectWhole(object);
        // And the lock is free again.
        expect(await copy('large')).not.toHaveProperty('skipped');
    });

    test('a small file is copied while a large one is under way', async () => {
        const large = await stored(10);
        const small = await stored(2);
        let go = () => {};
        const held = new Promise<void>((resolve) => (go = resolve));
        let begun = () => {};
        const under = new Promise<void>((resolve) => (begun = resolve));
        const to = watched(replica.store, {
            async before(command) {
                if (!(command instanceof UploadPartCommand)) return;
                begun();
                await held;
            },
        });
        const running = copy('large', { to });
        await under;
        try {
            expect(await copy('small')).toMatchObject({ copied: 1, failed: 0 });
            await expectWhole(small);
            expect(await markedCopied(large)).toBe(false);
        } finally {
            go();
        }
        expect(await running).toMatchObject({ copied: 1 });
        await expectWhole(large);
    });
});

test('an unfinished copy is ended a day on when nothing is owed, and after a week regardless', async () => {
    const [owed, gone] = [await stored(4), await stored(4)];
    for (const { key, bytes } of [owed, gone]) {
        const uploadId = await replica.store.createMultipart(key);
        await part(replica.store, key, uploadId, 1, cut(bytes, 0));
    }
    await purge(gone);
    await rows(CLOSE, gone.objectId);
    const at = (days: number) => new Date(Date.now() + days * 24 * 3600 * 1000);
    const sweep = (days: number, pausedUntil?: Date) =>
        sweepCopies({ replica: replica.store }, { now: at(days), pausedUntil });
    // After a restore of the database, which may not know what these are of.
    expect(await sweep(8, at(9))).toEqual({ skipped: 'paused' });
    expect(await sweep(0.9)).toEqual({ listed: 2, ended: 0 });
    expect(await sweep(1.1)).toEqual({ listed: 2, ended: 1 });
    expect(await uploadsOpen(gone.key)).toEqual([]);
    expect(await uploadsOpen(owed.key)).toHaveLength(1);
    expect(await sweep(6.9)).toEqual({ listed: 1, ended: 0 });
    expect(await sweep(7.1)).toEqual({ listed: 1, ended: 1 });
});

describe('the plan', () => {
    const GiB = 1024 ** 3;
    test('cuts where the object was, a longer last part (its thumbnail) included', () => {
        const size = 2 * PART_SIZE + PART_SIZE + 40_000;
        const plan = planParts(size, `${'0'.repeat(32)}-3`);
        expect(plan.map((one) => one.length)).toEqual([PART_SIZE, PART_SIZE, PART_SIZE + 40_000]);
        expect(plan[2]!.from).toBe(2 * PART_SIZE);
    });

    test.each([
        ['another count', 77 * GiB, `${'0'.repeat(32)}-3`],
        ['no count', 5 * GiB + 1, '0'.repeat(32)],
        ['more than 10,000 parts would hold', 200 * GiB, ''],
        ['an empty object', 0, ''],
    ])('covers every byte once with %s', (_, size, name) => {
        const plan = planParts(size, name);
        expect(plan.length).toBeLessThanOrEqual(10_000);
        let at = 0;
        for (const one of plan) {
            expect(one.from).toBe(at);
            at += one.length;
        }
        expect(at).toBe(size);
    });

    test('names an object as R2 documents it', () => {
        // https://developers.cloudflare.com/r2/objects/multipart-objects/
        expect(
            nameOfParts(['bce6bf66aeb76c7040fdd5f4eccb78e6', '8165449fc15bbf43d3b674595cbcc406']),
        ).toBe('f77dc0eecdebcd774a2a22cb393ad2ff-2');
    });
});
