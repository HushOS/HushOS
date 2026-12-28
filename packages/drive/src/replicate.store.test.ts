import {
    CompleteMultipartUploadCommand,
    GetObjectCommand,
    HeadObjectCommand,
    ListMultipartUploadsCommand,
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
import { PART_SIZE, nameOfParts, planParts } from './copy-object';
import { deleteObjects, replicateObjects, sweepCopies } from './jobs';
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
    return {
        ...real,
        client,
        async head(key) {
            await on.before?.(new HeadObjectCommand({ Bucket: real.bucket, Key: key }));
            return real.head(key);
        },
        async listUploads(...args) {
            await on.before?.(new ListMultipartUploadsCommand({ Bucket: real.bucket }));
            return real.listUploads(...args);
        },
    };
}

function copy(
    which: 'small' | 'large',
    options: {
        to?: ObjectStore;
        signal?: AbortSignal;
        limit?: number;
        askEveryMs?: number;
        answerWithinMs?: number;
    } = {},
) {
    return replicateObjects(
        { primary: primary.store, replica: options.to ?? replica.store },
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
                throw new S3ServiceException({
                    name: 'AccessDenied',
                    $fault: 'client',
                    $metadata: { httpStatusCode: 403 },
                });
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

    test('is given up in time, and the lock with it', async () => {
        await stored(4);
        expect(await copy('large', { to: silent(), answerWithinMs: 1000 })).toMatchObject({
            failed: 1,
            stopped: false,
        });
        expect(await copy('large')).toMatchObject({ copied: 1 });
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
        expect(await deleteObjects({ primary: primary.store, replica: replica.store })).toEqual({
            primaries: 0,
            replicas: 0,
            waiting: 1,
        });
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
        await driveRepository.markPrimaryDeleted(object.objectId, null);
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
    await driveRepository.markPrimaryDeleted(gone.objectId, null);
    const sweep = (days: number) =>
        sweepCopies(
            { replica: replica.store },
            { now: new Date(Date.now() + days * 24 * 3600 * 1000) },
        );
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
