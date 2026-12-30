import {
    AbortMultipartUploadCommand,
    CompleteMultipartUploadCommand,
    CreateMultipartUploadCommand,
    GetObjectCommand,
    HeadObjectCommand,
    PutObjectCommand,
    ListMultipartUploadsCommand,
    ListPartsCommand,
    S3ServiceException,
    UploadPartCommand,
} from '@aws-sdk/client-s3';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer, request as ask, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { adminRepository, driveRepository, reportsRepository } from '@hushos/db';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { db } from '../../db/src/client';
import { closeDatabase, resetDatabase, setTestAdmin } from '../../db/test/helpers';
import { file, member, root, type Account } from '../test/fixtures';
import { makeBucket } from '../test/garage';
import { versionedStore } from '../test/versioned-store';
import {
    PARTS_AT_ONCE,
    PART_SIZE,
    endUploads,
    nameOfParts,
    planParts,
    within,
} from './copy-object';
import {
    auditObjects,
    countLeftAtReplica,
    deleteObjects,
    replicateObjects,
    sweepCopies,
    sweepHidden,
    sweepOrphans,
} from './jobs';
import { GIVE_UP_AFTER } from './failures';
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
/* Somebody reports it. Answers how the report lets go of it. */
async function reported(object: Stored) {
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

    /*
     * Between the worker and the replica, so that a request can be held there as a store that went
     * away holds it, and be seen to end.
     */
    async function holding(held: (request: IncomingMessage, query: URLSearchParams) => boolean) {
        const { hostname, port } = new URL(replica.endpoint);
        let open = 0;
        let seen = 0;
        const proxy = createServer((from, to) => {
            if (held(from, new URL(from.url!, 'http://store').searchParams)) {
                open++;
                seen++;
                from.resume();
                to.on('close', () => open--);
                return;
            }
            const { method, url: path, headers } = from;
            const on = ask({ hostname, port, method, path, headers }, (answered) => {
                to.writeHead(answered.statusCode!, answered.headers);
                answered.pipe(to);
            });
            on.on('error', () => to.destroy());
            from.pipe(on);
        });
        await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
        const store = replica.through(`http://127.0.0.1:${(proxy.address() as AddressInfo).port}`);
        return {
            store,
            seen: () => seen,
            open: () => open,
            close() {
                store.client.destroy();
                proxy.closeAllConnections();
                return new Promise((resolve) => proxy.close(resolve));
            },
        };
    }

    test.each([
        ['HEAD', ({ method }: IncomingMessage) => method === 'HEAD'],
        ['listing uploads', ({ method }, query) => method === 'GET' && query.has('uploads')],
        ['listing parts', ({ method }, query) => method === 'GET' && query.has('uploadId')],
        ['beginning an upload', ({ method }, query) => method === 'POST' && query.has('uploads')],
        ['putting it together', ({ method }, query) => method === 'POST' && query.has('uploadId')],
    ] as [string, Parameters<typeof holding>[0]][])(
        'is not still being asked when the lock is free again: %s',
        async (what, held) => {
            const object = await stored(4);
            if (what === 'listing parts') await replica.store.createMultipart(object.key);
            const to = await holding(held);
            try {
                const run = await copy('large', { to: to.store, answerWithinMs: 1500 });
                expect(run).toMatchObject({ copied: 0, failed: 1 });
                expect(to.seen()).toBeGreaterThan(0);
                await expect.poll(to.open, { timeout: 5000 }).toBe(0);
            } finally {
                await to.close();
            }
            expect(await copy('large')).toMatchObject({ copied: 1 });
            await expectWhole(object);
        },
    );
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
        let deleted: Promise<void> | undefined;
        const to = watched(replica.store, {
            // All but the first wait for the deletion, or a slow one would find every part sent.
            async before(command) {
                if (!(command instanceof UploadPartCommand)) return;
                if (++sent === 2) deleted = over(object);
                await deleted;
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

/*
 * An object's id is used once, but could be used again before, and today's rows say nothing of it: the
 * id's first object deleted, and its row done, with another object under the same key.
 */
describe('a file whose id was used before', () => {
    const DONE = `insert into drive_object_deletions
        (object_id, workspace_id, object_key, published, replicated, primary_deleted_at, done_at, created_at)
        values ($1, $2, $3, true, $4, now() - interval '40 days', now() - interval '40 days', now() - interval '41 days')`;

    test.each([
        ['done', async () => {}],
        [
            'due at the primary',
            () =>
                rows('update drive_object_deletions set done_at = null, primary_deleted_at = null'),
        ],
        [
            'due at the replica',
            () =>
                rows(
                    'update drive_object_deletions set done_at = null, delete_replica_after = now()',
                ),
        ],
    ])('keeps both copies, with a row that is %s', async (_, left) => {
        const object = await stored(1);
        await copy('small');
        // Known to be at the replica, or not known: both are what a version of today leaves.
        for (const known of [true, false]) {
            await rows('delete from drive_object_deletions');
            await rows(DONE, object.objectId, owner.workspaceId, object.key, known);
            await left();
            // Not on a list to begin with, and not opened again.
            expect(await driveRepository.listPendingObjectDeletions(10, true)).toEqual([]);
            expect(await driveRepository.listReplicaDeletionsDue(10)).toEqual([]);
            expect(await driveRepository.reopenDeletions(30)).toBe(0);
            for (let run = 0; run < 2; run++)
                expect(await deleteObjects(both())).toMatchObject({ primaries: 0, replicas: 0 });
            await deleteObjects({ ...both(), replica: null });
        }
        expect((await bytesAt(primary.store, object.key)).equals(object.bytes)).toBe(true);
        await expectWhole(object);
    });

    // The migration copy_marks gives a row for other bytes an id of its own.
    test('does not end the hold of a report on what had the id before', async () => {
        const object = await stored(1);
        await copy('small');
        const release = await reported(object);
        await purge(object);
        await rows('update drive_object_deletions set object_id = gen_random_uuid()');
        expect(await deleteObjects(both())).toMatchObject({ primaries: 0, failed: 0 });
        // Nor of an item that names the object without its key, which the table allows.
        await rows('update drive_report_items set version_id = null, object_key = null');
        expect(await deleteObjects(both())).toMatchObject({ primaries: 0, failed: 0 });
        expect((await bytesAt(primary.store, object.key)).equals(object.bytes)).toBe(true);

        await release();
        expect(await deleteObjects(both())).toMatchObject({ primaries: 1, failed: 0 });
        expect(await primary.store.head(object.key)).toBeNull();
    });

    test('keeps them also when it came after the page of rows was read', async () => {
        const [first, second] = [await stored(1), await stored(1)];
        await copy('small');
        await purge(first);
        await purge(second);
        const file = await stored(1);
        /* The other row's key is the file's by the time the store is asked for the first. */
        const meanwhile = (real: ObjectStore): ObjectStore => ({
            ...real,
            async delete(key: string) {
                await rows(
                    'update drive_objects set object_key = $1 where id = $2',
                    key === first.key ? second.key : first.key,
                    file.objectId,
                );
                await real.delete(key);
            },
        });
        const run = { primary: meanwhile(primary.store), replica: replica.store };
        expect(await deleteObjects(run)).toMatchObject({ primaries: 1, failed: 0 });
        await rows(
            'update drive_objects set object_key = $1 where id = $2',
            file.key,
            file.objectId,
        );
        const left = [first, second].map(async ({ key }) => await primary.store.head(key));
        expect((await Promise.all(left)).filter(Boolean)).toHaveLength(1);
        await deleteObjects(both());
        await later();
        const last = { primary: primary.store, replica: meanwhile(replica.store) };
        expect(await deleteObjects(last)).toMatchObject({ replicas: 1, failed: 0 });
    });
});

/* The replica of hushos.com is one: what is deleted by name there is only hidden. */
describe('a replica that keeps versions', () => {
    let kept: Awaited<ReturnType<typeof versionedStore>>;
    beforeEach(async () => {
        kept = await versionedStore();
    });
    afterEach(() => kept.close());
    const stores = () => ({ primary: primary.store, replica: kept.store });
    async function overThere(...objects: Stored[]) {
        await copy('small', { to: kept.store });
        for (const object of objects) await purge(object);
        await deleteObjects(stores());
        await later();
    }

    test('holds nothing of a file once its deletion is over', async () => {
        const object = await stored(1);
        // A copy that was not written down is made again, over the first.
        await copy('small', { to: kept.store });
        await rows('update drive_objects set replicated_at = null');
        await overThere(object);
        expect(kept.kept.get(object.key)).toHaveLength(2);
        expect(await deleteObjects(stores())).toMatchObject({ replicas: 1, failed: 0 });
        expect(kept.kept.size).toBe(0);
    });

    test('that refuses keeps the deletion open, says so, and holds up no other', async () => {
        const locked: Stored[] = [];
        for (let count = 0; count <= GIVE_UP_AFTER; count++) locked.push(await stored(1));
        const other = await stored(1);
        await overThere(...locked, other);
        // Behind all of them.
        await rows(
            'update drive_object_deletions set delete_replica_after = now() where object_id = $1',
            other.objectId,
        );
        kept.rules.locked = (key) => key !== other.key;
        const first = await deleteObjects(stores());
        expect(first).toMatchObject({ replicas: 0, failed: GIVE_UP_AFTER, gaveUp: true });
        expect(first.failures[0]!.error).toContain('AccessDenied, 403');
        // Those it refused come last now.
        expect(await deleteObjects(stores())).toMatchObject({ replicas: 1 });
        expect([...kept.kept.keys()].sort()).toEqual(locked.map(({ key }) => key).sort());
        expect((await adminRepository.getOverview()).outbox).toEqual({
            pending: locked.length,
            failed: locked.length,
        });
        kept.rules.locked = () => false;
        expect(await deleteObjects(stores())).toMatchObject({ replicas: locked.length, failed: 0 });
        expect(kept.kept.size).toBe(0);
        expect((await adminRepository.getOverview()).outbox).toEqual({ pending: 0, failed: 0 });
    });

    test('loses what was only hidden there before, a week on, but nothing a file has', async () => {
        const three = [await stored(1), await stored(1), await stored(1)];
        // The one that goes is on the last page.
        const [live, recent, gone] = three.sort((a, b) => (a.key < b.key ? -1 : 1)) as [
            Stored,
            Stored,
            Stored,
        ];
        await copy('small', { to: kept.store });
        for (const object of [gone, recent]) {
            await purge(object);
            await rows(CLOSE, object.objectId);
        }
        for (const { key } of [gone, live, recent]) await kept.store.deleteLatest(key);
        for (const { key } of [gone, live])
            for (const entry of kept.kept.get(key)!)
                entry.at = new Date(Date.now() - 8 * 24 * 3600 * 1000);
        // Neither silently, where the store won't say, nor said of one that knows no versions (Garage).
        kept.rules.lists = 'refused';
        expect(await sweepHidden(stores())).toMatchObject({ deleted: 0, unlisted: ['replica'] });
        kept.rules.lists = 'yes';
        const pausedUntil = new Date(Date.now() + 1000);
        expect(await sweepHidden(stores(), { pausedUntil })).toEqual({ skipped: 'paused' });
        // From page to page, and on from where the last run stopped.
        let deleted = 0;
        for (let run = 0; run < 3; run++) {
            const swept = await sweepHidden(stores(), { pages: 1 });
            deleted += 'deleted' in swept ? swept.deleted : 0;
        }
        expect(deleted).toBe(1);
        expect([...kept.kept.keys()].sort()).toEqual([live.key, recent.key].sort());
    });
});

describe('a store that refuses everything', () => {
    const denying = (keys?: string[]) => {
        let asked = 0;
        const to = watched(replica.store, {
            before(command) {
                if (!(command instanceof PutObjectCommand)) return;
                if (keys && !keys.includes(command.input.Key!)) return;
                asked++;
                throw answer(403, 'AccessDenied');
            },
        });
        return { to, asked: () => asked };
    };

    test('is not asked for every object there is, and the next run comes to the others first', async () => {
        const bad: Stored[] = [];
        for (let count = 0; count < GIVE_UP_AFTER; count++) bad.push(await stored(1));
        const [good, deleted] = [await stored(1), await stored(1)];
        await purge(deleted);
        const all = denying();
        expect(await copy('small', { to: all.to })).toMatchObject({
            copied: 0,
            failed: GIVE_UP_AFTER,
            gaveUp: true,
        });
        expect(all.asked()).toBe(GIVE_UP_AFTER);
        // Some it goes on refusing, whatever becomes of the rest.
        const { to } = denying(bad.map(({ key }) => key));
        expect(await copy('small', { to, limit: 1 })).toMatchObject({ copied: 2 });
        await expectWhole(good);
        expect(await replica.store.head(deleted.key)).not.toBeNull();
        expect(await copy('small')).toMatchObject({ copied: GIVE_UP_AFTER, failed: 0 });
    });

    test('nor for every object the primary lost', async () => {
        for (let count = 0; count <= GIVE_UP_AFTER; count++)
            await primary.store.delete((await stored(1)).key);
        expect(await copy('small')).toMatchObject({
            copied: 0,
            failed: GIVE_UP_AFTER,
            gaveUp: true,
        });
    });

    test('counts a deletion as failing only until its next step went through', async () => {
        const [live, deleted] = [await stored(1), await stored(1)];
        await purge(deleted);
        const { to } = denying();
        expect(await copy('small', { to })).toMatchObject({ failed: 2 });
        const failing = async () => (await adminRepository.getOverview()).outbox.failed;
        const marked = async () =>
            await rows('select 1 from drive_objects where copy_failed_at is not null');
        expect([await failing(), await marked()]).toEqual([1, [{ '?column?': 1 }]]);
        expect(await copy('small')).toMatchObject({ copied: 2 });
        expect([await failing(), await marked()]).toEqual([0, []]);
        await expectWhole(live);

        const away = {
            ...primary.store,
            delete: () => Promise.reject(new Error('The connection was cut.')),
        };
        const stores = { primary: away, replica: replica.store };
        expect(await deleteObjects(stores)).toMatchObject({ primaries: 0, failed: 1 });
        expect(await failing()).toBe(1);
        expect(await deleteObjects(both())).toMatchObject({ primaries: 1, failed: 0 });
        await later();
        expect((await adminRepository.getOverview()).outbox).toEqual({ pending: 1, failed: 0 });
    });

    test('one that fails now and then ends no run', async () => {
        const bad: Stored[] = [];
        for (let count = 0; count <= GIVE_UP_AFTER; count++) {
            bad.push(await stored(1));
            await stored(1);
        }
        const { to } = denying(bad.map(({ key }) => key));
        expect(await copy('small', { to })).toMatchObject({
            copied: GIVE_UP_AFTER + 1,
            failed: GIVE_UP_AFTER + 1,
            gaveUp: false,
        });
    });

    test('keeps the orphan sweep from none behind those it refuses', async () => {
        const orphans = [await stored(1), await stored(1)].sort((a, b) => (a.key < b.key ? -1 : 1));
        for (const object of orphans) {
            await purge(object);
            await rows(CLOSE, object.objectId);
        }
        const from = {
            ...primary.store,
            async delete(key: string) {
                if (key === orphans[0]!.key) throw answer(403, 'AccessDenied');
                await primary.store.delete(key);
            },
        };
        const now = new Date(Date.now() + 8 * 24 * 3600 * 1000);
        expect(await sweepOrphans({ primary: from, replica: null }, { now })).toMatchObject({
            failed: 1,
            completed: true,
        });
        expect(await primary.store.head(orphans[1]!.key)).toBeNull();
        await primary.store.delete(orphans[0]!.key);
    });
});

/* The statements an operator is told to run (docs/self-hosting.md), as they are printed there. */
test('a new, empty replica gets the only copy of what is deleted too before the primary lets go', async () => {
    const docs = readFileSync(new URL('../../../docs/self-hosting.md', import.meta.url), 'utf8');
    const [, statements] = /fill an empty bucket instead.*?```sql\n(.*?)```/s.exec(docs)!;
    const [live, deleted] = [await stored(1), await stored(1)];
    await copy('small');
    await purge(deleted);
    const empty = await versionedStore();
    try {
        await rows(statements!);
        const stores = { primary: primary.store, replica: empty.store };
        expect(await deleteObjects(stores)).toMatchObject({ primaries: 0, waiting: 1 });
        expect(await copy('small', { to: empty.store })).toMatchObject({ copied: 2 });
        expect([...empty.kept.keys()].sort()).toEqual([live.key, deleted.key].sort());
        expect(await deleteObjects(stores)).toMatchObject({ primaries: 1, waiting: 0 });
    } finally {
        await empty.close();
    }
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

    test('says of a failed query what kind it was, not what it was asked', async () => {
        const object = await stored(1);
        await copy('small');
        await purge(object);
        await rows(`alter table drive_object_deletions
            add constraint test_refuses check (primary_deleted_at is null) not valid`);
        try {
            expect((await deleteObjects(both())).failures).toEqual([
                { object: object.objectId, error: 'DrizzleQueryError, 23514' },
            ]);
        } finally {
            await rows('alter table drive_object_deletions drop constraint test_refuses');
        }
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
        // Each run's own, so that an answer that comes after the stop isn't taken for the second's.
        const counted = (at: number) => {
            const run = { sent: 0, to: primary.store };
            run.to = watched(primary.store, {
                after(command) {
                    if (command instanceof UploadPartCommand && ++run.sent === at) stop.abort();
                },
            });
            return run;
        };
        const [first, second] = [counted(3), counted(-1)];
        expect(await audit(first.to, stop.signal)).toMatchObject({ recovered: 0, stopped: true });
        const arrived = first.sent;
        expect(await audit(second.to)).toMatchObject({ recovered: 1 });
        expect(arrived).toBeGreaterThanOrEqual(3);
        expect(second.sent).toBeLessThanOrEqual(8 - arrived);
        expect((await bytesAt(primary.store, object.key)).equals(object.bytes)).toBe(true);
    });

    test('one of the wrong size is replaced', async () => {
        const object = await stored(1);
        await copy('small');
        await store(primary.store, object.key, object.bytes.subarray(1));
        await rows(`update drive_objects set storage_class = 'cold'`);
        expect(await audit(primary.store)).toMatchObject({ recovered: 1, missing: 0 });
        expect((await bytesAt(primary.store, object.key)).equals(object.bytes)).toBe(true);
        // As the store has it now.
        expect(await rows('select storage_class from drive_objects')).toEqual([
            { storage_class: 'standard' },
        ]);
    });

    test.each([
        ['before', 1],
        ['as it comes back', 1],
        ['as it comes back', 8],
    ])(
        'one of the wrong size that is reported %s stays while the report holds it (%i parts)',
        async (when, parts) => {
            const object = await stored(parts);
            await copy(parts > 1 ? 'large' : 'small');
            const cut = object.bytes.subarray(1);
            await store(primary.store, object.key, cut);
            let report: ReturnType<typeof reported> | undefined;
            if (when === 'before') await (report = reported(object));
            const from = watched(replica.store, {
                async after(command) {
                    if (command instanceof GetObjectCommand) await (report ??= reported(object));
                },
            });
            const stores = { primary: primary.store, replica: from };
            const run = () => auditObjects(stores, 'primary', { partSize: PART });
            expect(await run()).toMatchObject({ recovered: 0, failed: 0 });
            expect((await bytesAt(primary.store, object.key)).equals(cut)).toBe(true);
            const release = await report!;
            await release();
            expect(await run()).toMatchObject({ recovered: 1 });
            expect((await bytesAt(primary.store, object.key)).equals(object.bytes)).toBe(true);
        },
    );

    test('one reported just after it is back is there to stay', async () => {
        const object = await stored(1);
        await copy('small');
        await store(primary.store, object.key, object.bytes.subarray(1));
        const to = watched(primary.store, {
            async after(command) {
                if (command instanceof PutObjectCommand) await reported(object);
            },
        });
        expect(await audit(to)).toMatchObject({ recovered: 1 });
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
        let go = () => {};
        const left = new Promise<void>((resolve) => (go = resolve));
        const to = watched(replica.store, {
            // Held until the other has left, or a quick first would be done before a slow second asks.
            // More than one worker has under way at once are two workers', and neither would leave.
            async before(command) {
                if (!(command instanceof UploadPartCommand)) return;
                if (++sent > PARTS_AT_ONCE) go();
                await left;
            },
        });
        const workers = [copy('large', { to }), copy('large', { to })] as const;
        void Promise.race(workers).then(go, go);
        const runs = await Promise.all(workers);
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

const at = (days: number) => new Date(Date.now() + days * 24 * 3600 * 1000);

describe('an unfinished copy', () => {
    async function unfinished() {
        const object = await stored(4);
        const uploadId = await replica.store.createMultipart(object.key);
        await part(replica.store, object.key, uploadId, 1, cut(object.bytes, 0));
        return object;
    }
    const sweep = (days: number, pausedUntil?: Date) =>
        sweepCopies({ replica: replica.store }, { now: at(days), pausedUntil });

    test('is ended a day on when nothing is owed, and after a week regardless', async () => {
        const [owed, gone] = [await unfinished(), await unfinished()];
        await purge(gone);
        await rows(CLOSE, gone.objectId);
        // After a restore of the database, which may not know what these are of.
        expect(await sweep(8, at(9))).toEqual({ skipped: 'paused' });
        expect(await sweep(0.9)).toMatchObject({ listed: 2, ended: 0 });
        expect(await sweep(1.1)).toMatchObject({ listed: 2, ended: 1 });
        expect(await uploadsOpen(gone.key)).toEqual([]);
        expect(await uploadsOpen(owed.key)).toHaveLength(1);
        expect(await sweep(6.9)).toMatchObject({ listed: 1, ended: 0 });
        expect(await sweep(7.1)).toMatchObject({ listed: 1, ended: 1 });
    });

    test('has its week also where the deletion that waits for it goes by another id', async () => {
        const object = await unfinished();
        await purge(object);
        // As the migration copy_marks left a row whose id an object has again.
        await rows('update drive_object_deletions set object_id = gen_random_uuid()');
        expect(await sweep(2)).toMatchObject({ listed: 1, ended: 0 });
        expect(await uploadsOpen(object.key)).toHaveLength(1);
        expect(await sweep(7.1)).toMatchObject({ listed: 1, ended: 1 });
    });

    test('that can’t be ended is said, and keeps no other from it', async () => {
        const [one, other] = [await unfinished(), await unfinished()];
        const abortMultipart: ObjectStore['abortMultipart'] = async (key, ...rest) => {
            if (key === one.key)
                throw new S3ServiceException({
                    name: 'AccessDenied',
                    $fault: 'client',
                    $metadata: { httpStatusCode: 403 },
                });
            await replica.store.abortMultipart(key, ...rest);
        };
        const stores = { replica: { ...replica.store, abortMultipart } };
        expect(await sweepCopies(stores, { now: at(8) })).toMatchObject({ ended: 1, failed: 1 });
        expect(await uploadsOpen(other.key)).toEqual([]);
    });

    test('is ended once the copy is there, on whatever page the store lists it', async () => {
        const object = await unfinished();
        for (const _ of [1, 2]) await replica.store.createMultipart(object.key);
        const listUploads: ObjectStore['listUploads'] = async (prefix, marker) => {
            const { uploads } = await replica.store.listUploads(prefix);
            const [first, second] = uploads
                .sort((a, b) => (a.uploadId < b.uploadId ? -1 : 1))
                .filter(({ uploadId }) => !marker?.uploadId || uploadId > marker.uploadId);
            return { uploads: first ? [first] : [], next: second && first };
        };
        await endUploads({ ...replica.store, listUploads }, object.key);
        expect(await uploadsOpen(object.key)).toEqual([]);
    });
});

describe('what is left at the replica', () => {
    // Every other test leaves something in the shared one.
    let own: Awaited<ReturnType<typeof makeBucket>>;
    let sent: string[];
    beforeAll(() => {
        own = makeBucket();
        own.store.client.middlewareStack.add(
            (next, context) => (args) => {
                sent.push(context.commandName!);
                return next(args);
            },
            { step: 'initialize' },
        );
    });
    afterAll(() => own?.remove());
    beforeEach(() => {
        sent = [];
    });
    afterEach(async () => {
        for (const { key } of (await own.store.list('ws/', null)).objects)
            await own.store.delete(key);
    });
    const count = (days: number, pausedUntil?: Date) =>
        countLeftAtReplica({ replica: own.store }, { now: at(days), pausedUntil });
    /* A page of one, so that a few objects are many pages. */
    const oneByOne = (days: number) =>
        countLeftAtReplica(
            { replica: { list: (prefix, after) => own.store.list(prefix, after, 1) } },
            { now: at(days), pages: 2 },
        );

    test('is counted where nothing names it, a week on, and none of it is deleted', async () => {
        const nothing = { listed: 0, tooYoung: 0, objects: 0, bytes: 0, completed: true };
        expect(await count(8)).toEqual(nothing);
        const [live, waits] = [await stored(1), await stored(1)];
        const [closed, account] = [await stored(2), await stored(3)];
        await copy('small', { to: own.store });
        await copy('large', { to: own.store });
        for (const object of [waits, closed, account]) await purge(object);
        await rows(CLOSE, closed.objectId);
        // As an account's deletion left it before its copies were deleted too.
        await rows('delete from drive_object_deletions where object_id = $1', account.objectId);

        sent = [];
        expect(await count(8, at(9))).toEqual({ skipped: 'paused' });
        expect(sent).toEqual([]);
        // None is left of four, two of them too young to say: not the answer of an empty replica.
        expect(await count(6.9)).toEqual({ ...nothing, listed: 4, tooYoung: 2 });
        // Numbers, and nothing else: this is what the log gets.
        expect(await count(7.1)).toEqual({
            listed: 4,
            tooYoung: 0,
            objects: 2,
            bytes: closed.bytes.length + account.bytes.length,
            completed: true,
        });
        // Not a deletion among what the store was asked, by name or in any other way.
        expect(new Set(sent)).toEqual(new Set(['ListObjectsV2Command']));
        for (const { key, bytes } of [live, waits, closed, account])
            expect(await own.store.head(key)).toMatchObject({ size: bytes.length });
    });

    test('is not what the outbox deletes there while it is listed', async () => {
        const [closed, due] = [await stored(1), await stored(2)];
        await copy('small', { to: own.store });
        await purge(closed);
        await purge(due);
        // Closed before the listing began, with the object still there: that is what is counted.
        await rows(CLOSE, closed.objectId);
        const stores = { primary: primary.store, replica: own.store };
        await deleteObjects(stores);
        // Opened again by that run, as it has a replica.
        await rows(CLOSE.replace('null', 'now()'), closed.objectId);
        await later();
        const list: ObjectStore['list'] = async (...args) => {
            const page = await own.store.list(...args);
            expect(page.objects).toHaveLength(2);
            expect(await deleteObjects(stores)).toMatchObject({ replicas: 1, failed: 0 });
            return page;
        };
        expect(await countLeftAtReplica({ replica: { list } }, { now: at(8) })).toEqual({
            listed: 2,
            tooYoung: 0,
            objects: 1,
            bytes: closed.bytes.length,
            completed: true,
        });
        expect(await own.store.head(due.key)).toBeNull();
    });

    test('is counted once in a pass of several runs, apart from the primary’s sweep', async () => {
        const keys = [1, 2, 3, 4, 5].map((n) => `ws/${owner.workspaceId}/${n}`);
        for (const [index, key] of keys.entries())
            await store(own.store, key, Buffer.alloc(10 ** index));
        await driveRepository.setSweepCursor('orphans', keys[3]!);
        for (let pass = 0; pass < 2; pass++) {
            const two = { listed: 2, tooYoung: 0, objects: 2, completed: false };
            expect(await oneByOne(8)).toEqual({ ...two, bytes: 11 });
            expect(await oneByOne(8)).toEqual({ ...two, bytes: 1100 });
            expect(await oneByOne(8)).toEqual({
                listed: 1,
                tooYoung: 0,
                objects: 1,
                bytes: 10_000,
                completed: true,
            });
        }
        expect(await driveRepository.getSweepCursor('orphans')).toBe(keys[3]);
    });

    test('says no key and no account when it fails, and goes on where it was', async () => {
        await driveRepository.setSweepCursor('left-at-replica', 'ws/before');
        // Postgres takes no such text, and the error of a query names what it was asked.
        const key = `ws/${owner.workspaceId}/\0`;
        const list = async () => ({
            objects: [{ key, modifiedAt: new Date(0), size: 1 }],
            truncated: false,
        });
        const said = await countLeftAtReplica({ replica: { list } });
        expect(said).toMatchObject({ failed: { cause: { code: '22021' } } });
        expect(JSON.stringify(said)).not.toContain(owner.workspaceId);
        expect(await driveRepository.getSweepCursor('left-at-replica')).toBe('ws/before');
        // Nor is the night's other work undone by a store that refuses.
        const refused = async () => {
            throw answer(403, 'AccessDenied');
        };
        expect(await countLeftAtReplica({ replica: { list: refused } })).toEqual({
            failed: { kind: 'AccessDenied' },
        });
    });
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
