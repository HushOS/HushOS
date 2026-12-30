import {
    GetObjectCommand,
    PutObjectCommand,
    S3ServiceException,
    UploadPartCommand,
} from '@aws-sdk/client-s3';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { damagedObjectsRepository, driveRepository, reportsRepository } from '@hushos/db';
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { db } from '../../db/src/client';
import { objectV4 } from '../../db/test/files-v4';
import { closeDatabase, resetDatabase, setTestAdmin } from '../../db/test/helpers';
import { file, member, root, type Account } from '../test/fixtures';
import { makeBucket } from '../test/garage';
import { PART_SIZE } from './copy-object';
import {
    auditObjects,
    copyEvidence,
    deleteObjects,
    evidenceKey,
    repairObjects,
    replicateObjects,
} from './jobs';
import { hashing, unfitParts } from './signed-bytes';
import type { ObjectStore } from './storage';

/*
 * Stored files in content suite 4 whose bytes aren't what their writer signed any more, between buckets of the local
 * Garage: a damaged one is never copied, neither way, and is put right from the replica only by what its writer signed.
 */
type Bucket = ReturnType<typeof makeBucket>;
let primary: Bucket;
let replica: Bucket;
let evidence: Bucket;
let owner: Account;
let top: Awaited<ReturnType<typeof root>>;
beforeAll(() => {
    [primary, replica, evidence] = [makeBucket(), makeBucket(), makeBucket()];
});
afterAll(async () => {
    for (const bucket of [primary, replica, evidence]) await bucket?.remove();
    await closeDatabase();
});
beforeEach(async () => {
    await resetDatabase();
    owner = await member();
    top = await root(owner);
});

const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest();
const cut = (bytes: Buffer) =>
    Array.from({ length: Math.ceil(bytes.length / PART_SIZE) }, (_, index) =>
        bytes.subarray(index * PART_SIZE, (index + 1) * PART_SIZE),
    );
const listOf = (bytes: Buffer) => Buffer.concat(cut(bytes).map(sha256));
/* The same but for one byte, in the last part. */
function damaged(bytes: Buffer) {
    const copy = Buffer.from(bytes);
    copy[copy.length - 100]! ^= 1;
    return copy;
}
async function put({ store }: Bucket, key: string, bytes: Buffer) {
    const id = await store.createMultipart(key);
    const parts = [];
    for (const [index, Body] of cut(bytes).entries()) {
        const at = { Bucket: store.bucket, Key: key, UploadId: id, PartNumber: index + 1, Body };
        const { ETag } = await store.client.send(new UploadPartCommand(at));
        parts.push({ partNumber: index + 1, etag: ETag! });
    }
    await store.completeMultipart(key, id, parts);
}
async function bytesAt({ store }: Bucket, key: string) {
    const at = { Bucket: store.bucket, Key: key };
    const { Body } = await store.client.send(new GetObjectCommand(at));
    return Buffer.from(await Body!.transformToByteArray());
}
/* A published file, its bytes at the primary: `as` what they became there. */
async function stored(parts: number, as = (bytes: Buffer) => bytes) {
    const bytes = randomBytes((parts - 1) * PART_SIZE + 4096);
    const { id: nodeId } = await file(owner, top, BigInt(bytes.length));
    const { rows } = await db.$client.query<{ id: string; object_key: string }>(
        `select o.id, o.object_key from drive_objects o join file_versions v on v.object_id = o.id where v.node_id = $1`,
        [nodeId],
    );
    const { id: objectId, object_key: key } = rows[0]!;
    await db.$client.query('update drive_objects set chunk_count = $2 where id = $1', [
        objectId,
        parts,
    ]);
    await objectV4(objectId, listOf(bytes));
    await put(primary, key, as(bytes));
    return { nodeId, objectId, key, bytes };
}
async function rowOf({ objectId }: { objectId: string }) {
    const { rows } = await db.$client.query<{
        status: string;
        damaged: boolean;
        copied: boolean;
        fits: boolean | null;
    }>(
        `select status, damaged_at is not null as damaged, replicated_at is not null as copied, copy_fits as fits
         from drive_objects where id = $1`,
        [objectId],
    );
    return rows[0]!;
}
/*
 * A store that counts what is read of it. `slips`: it gives the first read of the last part with a byte changed.
 * `first` happens as the first is read, `after` once the store has done what isn't a read.
 */
function watched(
    real: ObjectStore,
    {
        slips = false,
        first,
        after,
    }: {
        slips?: boolean;
        first?: () => Promise<void>;
        after?: (command: unknown) => Promise<void> | void;
    } = {},
) {
    const seen = { reads: 0 };
    const client = new Proxy(real.client, {
        get(target, name) {
            if (name !== 'send') return Reflect.get(target, name) as unknown;
            return async (command: never, options: never) => {
                const answer: unknown = await target.send(command, options);
                if (!((command as unknown) instanceof GetObjectCommand)) {
                    await after?.(command);
                    return answer;
                }
                if (!seen.reads++) await first?.();
                const { Body } = answer as {
                    Body: { transformToByteArray(): Promise<Uint8Array> };
                };
                const bytes = Buffer.from(await Body.transformToByteArray());
                const slipped = slips && bytes.length < PART_SIZE;
                if (slipped) slips = false;
                return {
                    ...(answer as object),
                    Body: { transformToByteArray: async () => (slipped ? damaged(bytes) : bytes) },
                };
            };
        },
    });
    return { seen, store: { ...real, client } };
}
async function purged({ nodeId }: { nodeId: string }) {
    const at = { workspaceId: owner.workspaceId, nodeId };
    await driveRepository.trashNode(at);
    await driveRepository.purgeNode(at);
}
const deletions = () => deleteObjects({ primary: primary.store, replica: replica.store });
const copy = (from: ObjectStore = primary.store) =>
    replicateObjects({ primary: from, replica: replica.store }, 'small');
const audit = (stores: Partial<Record<'primary' | 'replica', ObjectStore>> = {}) =>
    auditObjects({ primary: primary.store, replica: replica.store, ...stores }, 'primary');

/* Found as a report on it has its evidence copied. */
async function reported(object: Awaited<ReturnType<typeof stored>>) {
    await setTestAdmin((await member()).userId);
    const { rows } = await db.$client.query<{ key_epoch: number }>(
        'select key_epoch from drive_nodes where id = $1',
        [object.nodeId],
    );
    const made = await reportsRepository.createReport({
        id: randomUUID(),
        workspaceId: owner.workspaceId,
        nodeId: object.nodeId,
        keyEpoch: rows[0]!.key_epoch,
        linkId: null,
        shareId: null,
        category: 'other',
        reason: 'Looks wrong.',
        reporterUserId: null,
        reporterEmail: null,
        reporterAddressHash: null,
        keys: (await reportsRepository.listOperators()).map(({ userId }) => ({
            operatorUserId: userId,
            keyEnvelope: randomBytes(1224),
        })),
    });
    if (made.status !== 'ok') throw new Error(made.status);
    const { id } = made.report;
    const counts = await copyEvidence({ primary: primary.store, evidence: evidence.store });
    const kept = await bytesAt(evidence, evidenceKey(id, object.objectId));
    const release = () =>
        reportsRepository.resolveReport(id, owner.userId, { status: 'dismissed', hold: false });
    return { counts, kept, release };
}

describe('the second copy', () => {
    test.each([1, 2])(
        'isn’t made of a damaged file (%i parts), which is said once, and its deletion waits for none',
        async (parts) => {
            const object = await stored(parts, damaged);
            expect(await copy()).toMatchObject({
                copied: 0,
                failed: 0,
                damaged: 1,
                damagedObjects: [object.objectId],
            });
            expect(await replica.store.head(object.key)).toBeNull();
            expect((await replica.store.listUploads(object.key)).uploads).toEqual([]);
            expect(await rowOf(object)).toMatchObject({ damaged: true, copied: false, fits: null });
            const from = watched(primary.store);
            expect(await copy(from.store)).toMatchObject({ damaged: 0 });
            expect(from.seen.reads).toBe(0);

            await purged(object);
            expect(await deletions()).toMatchObject({ primaries: 1, waiting: 0 });
        },
    );

    test('is made where a part was damaged on its way only: that part alone is read again', async () => {
        const object = await stored(2);
        const from = watched(primary.store, { slips: true });
        expect(await copy(from.store)).toMatchObject({ copied: 1, damaged: 0 });
        expect(from.seen.reads).toBe(3);
        expect((await bytesAt(replica, object.key)).equals(object.bytes)).toBe(true);
        expect(await rowOf(object)).toMatchObject({ copied: true, fits: true });
    });

    test('is made anew where one is there that nobody wrote down, whatever the store calls it', async () => {
        const object = await stored(2);
        await put(replica, object.key, damaged(object.bytes));
        const { etag } = (await primary.store.head(object.key))!;
        const head: ObjectStore['head'] = async (...asked) => {
            const found = await replica.store.head(...asked);
            return found && { ...found, etag };
        };
        const stores = { primary: primary.store, replica: { ...replica.store, head } };
        await replicateObjects(stores, 'small');
        expect((await bytesAt(replica, object.key)).equals(object.bytes)).toBe(true);
    });

    test.each(['before', 'as it is read'] as const)(
        'isn’t made of a damaged file that was deleted %s: the good one there stays, and nothing waits for another',
        async (meanwhile) => {
            const object = await stored(2, damaged);
            // What an earlier run left before it could write it down.
            await put(replica, object.key, object.bytes);
            if (meanwhile === 'before') await purged(object);
            const from = watched(primary.store, {
                first: async () => {
                    if (meanwhile === 'as it is read') await purged(object);
                },
            });
            expect(await copy(from.store)).toMatchObject({ copied: 0, damaged: 1, failed: 0 });
            const { reads } = from.seen;
            expect(await copy(from.store)).toMatchObject({ copied: 0, damaged: 0 });
            expect(from.seen.reads).toBe(reads);
            expect((await bytesAt(replica, object.key)).equals(object.bytes)).toBe(true);
            expect(await deletions()).toMatchObject({ primaries: 1, waiting: 0 });
        },
    );
});

describe('a primary copy that was damaged since', () => {
    test('is evidence as it is, and every job leaves it alone from then on', async () => {
        const object = await stored(2);
        expect(await copy()).toMatchObject({ copied: 1 });
        const bad = damaged(object.bytes);
        await put(primary, object.key, bad);
        const { counts, kept, release } = await reported(object);
        expect(counts).toMatchObject({ copied: 1, failed: 0, damaged: 1 });
        expect(kept.equals(bad)).toBe(true);
        const marked = { status: 'ready', damaged: true, copied: true, fits: true };
        expect(await rowOf(object)).toEqual(marked);

        await release();
        const from = watched(replica.store);
        expect(await audit({ replica: from.store })).toMatchObject({ present: 1, recovered: 0 });
        expect(await rowOf(object)).toEqual(marked);
        await primary.store.delete(object.key);
        expect(await audit({ replica: from.store })).toMatchObject({ missing: 1, recovered: 0 });
        expect(await rowOf(object)).toEqual({ ...marked, status: 'missing' });
        expect(from.seen.reads).toBe(0);
    });

    test.each([
        ['cut off', (bytes: Buffer) => bytes.subarray(0, -1)],
        ['longer', (bytes: Buffer) => Buffer.concat([bytes, Buffer.alloc(1)])],
    ])(
        'is evidence also where it is %s by now, and nothing is written over it',
        async (_how, as) => {
            const object = await stored(1);
            await copy();
            const bad = as(object.bytes);
            await put(primary, object.key, bad);
            expect(await audit()).toMatchObject({ recovered: 0, missing: 1, damaged: 1 });
            expect(await rowOf(object)).toMatchObject({ status: 'missing', damaged: true });
            expect((await bytesAt(primary, object.key)).equals(bad)).toBe(true);
            const { counts, kept } = await reported(object);
            expect(counts).toMatchObject({ copied: 1, failed: 0, damaged: 1 });
            expect(kept.equals(bad)).toBe(true);
        },
    );
});

test.each([
    ['the nightly audit', audit],
    ['replication', ({ primary: from }: { primary: ObjectStore }) => copy(from)],
])('a primary copy whose size %s hears wrong once isn’t marked for that', async (_job, run) => {
    const object = await stored(1);
    let asked = 0;
    const head: ObjectStore['head'] = async (...at) => {
        const found = await primary.store.head(...at);
        return found && asked++ === 0 ? { ...found, size: found.size - 1 } : found;
    };
    const from = { ...primary.store, head };
    expect(await run({ primary: from })).toMatchObject({ damaged: 0 });
    expect(asked).toBe(2);
    expect(await rowOf(object)).toMatchObject({ status: 'ready', damaged: false });
    // Of another size for good: replication, too, says so once and leaves it alone.
    await put(primary, object.key, object.bytes.subarray(1));
    expect(await copy()).toMatchObject({ damaged: 1, failed: 0 });
    expect(await copy()).toMatchObject({ damaged: 0, failed: 0 });
    expect(await rowOf(object)).toMatchObject({ damaged: true, copied: false });
});

test('a lost primary copy isn’t brought back from a damaged one, which is read once', async () => {
    const object = await stored(2);
    await copy();
    await primary.store.delete(object.key);
    await put(replica, object.key, damaged(object.bytes));
    expect(await audit()).toMatchObject({ recovered: 0, missing: 1, damaged: 1 });
    expect(await primary.store.head(object.key)).toBeNull();
    const row = { status: 'missing', damaged: false, copied: false, fits: false };
    expect(await rowOf(object)).toEqual(row);
    const from = watched(replica.store);
    expect(await audit({ replica: from.store })).toMatchObject({ recovered: 0, missing: 1 });
    expect(from.seen.reads).toBe(0);
    expect(await rowOf(object)).toEqual(row);

    // As the self-hosting guide has the operator do it.
    await put(replica, object.key, object.bytes);
    await db.$client.query('update drive_objects set copy_fits = null');
    expect(await audit()).toMatchObject({ recovered: 1, missing: 0 });
    expect((await bytesAt(primary, object.key)).equals(object.bytes)).toBe(true);
    expect(await rowOf(object)).toMatchObject({ status: 'ready', fits: true });
});

describe.each([
    ['gone', null],
    ['cut to one part', (list: Buffer) => list.subarray(0, 32)],
    ['longer than the file', (list: Buffer) => Buffer.concat([list, list])],
    ['another', () => randomBytes(64)],
])('a file whose list of hashes is %s', (how, as) => {
    const setList = async (objectId: string, list: Buffer | null) => {
        await db.$client.query('delete from drive_object_hashes where object_id = $1', [objectId]);
        if (list)
            await db.$client.query('insert into drive_object_hashes values ($1, $2)', [
                objectId,
                list,
            ]);
    };

    test('is copied by nobody, neither way, until an operator puts the list back', async () => {
        const object = await stored(2);
        const list = listOf(object.bytes);
        await setList(object.objectId, as && as(list));
        const from = watched(primary.store);
        const lostLists = [object.objectId];
        const lost = { copied: 0, damaged: 0, failed: 0, listsLost: 1, lostLists };
        expect(await copy(from.store)).toMatchObject(lost);
        expect(from.seen.reads).toBe(0);
        const { counts, kept } = await reported(object);
        expect(counts).toMatchObject({ copied: 1, damaged: 0, listsLost: 1 });
        expect(kept.equals(object.bytes)).toBe(true);
        expect(await rowOf(object)).toMatchObject({ damaged: false, copied: false });

        await put(replica, object.key, object.bytes);
        await primary.store.delete(object.key);
        expect(await audit()).toMatchObject({ recovered: 0, missing: 1, listsLost: 1, lostLists });
        expect(await primary.store.head(object.key)).toBeNull();
        // Nor is it there again because the replica's is.
        await db.$client.query('update drive_objects set replicated_at = now()');
        const stores = { primary: primary.store, replica: replica.store };
        expect(await auditObjects(stores, 'replica')).toMatchObject({ present: 1 });
        expect(await rowOf(object)).toMatchObject({ status: 'missing', copied: true });
        await setList(object.objectId, list);
        expect(await audit()).toMatchObject({ recovered: 1, listsLost: 0 });
        expect((await bytesAt(primary, object.key)).equals(object.bytes)).toBe(true);
    });

    test('doesn’t hold up its own deletion', async () => {
        const object = await stored(3);
        await setList(object.objectId, as && as(listOf(object.bytes)));
        await purged(object);
        expect(await deletions()).toMatchObject({ primaries: 0, waiting: 1 });
        const from = watched(primary.store);
        await copy(from.store);
        // Without the root that went with the file, only its parts tell that a list is another's.
        if (how !== 'another') expect(from.seen.reads).toBe(0);
        expect(await replica.store.head(object.key)).toBeNull();
        expect(await deletions()).toMatchObject({ primaries: 1, waiting: 0 });
    });
});

describe('a damaged file whose replica is good', () => {
    const repair = (
        stores: Partial<Record<'primary' | 'replica', ObjectStore>> = {},
        signal?: AbortSignal,
    ) => repairObjects({ primary: primary.store, replica: replica.store, ...stores }, { signal });
    /* Copied, and then marked: `as` what the primary has by now, `there` what the replica has. */
    async function marked({
        parts = 1,
        as = damaged,
        there = (bytes: Buffer): Buffer | null => bytes,
    }: {
        parts?: number;
        as?: (bytes: Buffer) => Buffer | null;
        there?: (bytes: Buffer) => Buffer | null;
    } = {}) {
        const object = await stored(parts);
        expect(await copy()).toMatchObject({ copied: 1 });
        const [bad, copied] = [as(object.bytes), there(object.bytes)];
        for (const [bucket, bytes] of [
            [primary, bad],
            [replica, copied],
        ] as const)
            if (bytes) await put(bucket, object.key, bytes);
            else await bucket.store.delete(object.key);
        await damagedObjectsRepository.markDamaged(object.objectId);
        return { ...object, bad };
    }
    const change = (set: string) => db.$client.query(`update drive_objects set ${set}`);
    const unfinished = async () => (await primary.store.listUploads('ws/')).uploads;
    const whole = { status: 'ready', damaged: false, copied: true, fits: true };

    test.each([
        ['damaged', damaged, ''],
        ['cut off', (bytes: Buffer) => bytes.subarray(1), ''],
        ['gone', () => null, `status = 'missing'`],
        // By a worker that was stopped before it could, or by a database that was restored since.
        [
            'damaged, and no copy written down',
            damaged,
            'replicated_at = null, copy_fits = null, copy_begun = false',
        ],
    ])(
        'is put right where the primary’s is %s, and named, as its mark goes',
        async (_how, as, known) => {
            const object = await marked({ parts: 2, as });
            await change(`storage_class = 'cold'${known && `, ${known}`}`);
            const { objectId } = object;
            expect(await repair()).toMatchObject({
                repaired: 1,
                repairedObjects: [objectId],
                failed: 0,
            });
            expect((await bytesAt(primary, object.key)).equals(object.bytes)).toBe(true);
            expect(await rowOf(object)).toEqual(whole);
            const { rows } = await db.$client.query('select storage_class from drive_objects');
            expect(rows).toEqual([{ storage_class: 'standard' }]);
            expect(await repair()).toMatchObject({ examined: 0 });
        },
    );

    test.each([
        ['damaged too', damaged],
        ['of another size', (bytes: Buffer) => bytes.subarray(1)],
    ])(
        'but %s: nothing is written, and it is read no more until an operator says so',
        async (_how, there) => {
            const object = await marked({ parts: 2, there });
            const unfitObjects = [object.objectId];
            expect(await repair()).toMatchObject({
                repaired: 0,
                unfit: 1,
                unfitObjects,
                failed: 0,
            });
            expect((await bytesAt(primary, object.key)).equals(object.bad!)).toBe(true);
            expect(await unfinished()).toEqual([]);
            expect(await rowOf(object)).toMatchObject({
                damaged: true,
                copied: false,
                fits: false,
            });
            expect(await repair()).toMatchObject({ examined: 0 });
            // As the self-hosting guide has the operator do it.
            await put(replica, object.key, object.bytes);
            await change('copy_fits = null');
            expect(await repair()).toMatchObject({ repaired: 1 });
            expect((await bytesAt(primary, object.key)).equals(object.bytes)).toBe(true);
        },
    );

    test('but gone, or not to be asked about: the first is written down, the second is no failure', async () => {
        const object = await marked({ there: () => null });
        const head = async (): Promise<never> => {
            throw new S3ServiceException({
                name: 'AccessDenied',
                $fault: 'client',
                $metadata: { httpStatusCode: 403 },
            });
        };
        const before = await rowOf(object);
        expect(await repair({ replica: { ...replica.store, head } })).toMatchObject({
            refused: 1,
            failed: 0,
        });
        expect(await rowOf(object)).toEqual(before);
        expect(await repair()).toMatchObject({ absent: 1, failed: 0 });
        expect(await rowOf(object)).toMatchObject({ damaged: true, copied: false, fits: null });
        expect((await bytesAt(primary, object.key)).equals(object.bad!)).toBe(true);
    });

    test('and heard of with another size once: it isn’t given up for that', async () => {
        const object = await marked();
        const before = await rowOf(object);
        let asked = 0;
        const head: ObjectStore['head'] = async (...at) => {
            const found = await replica.store.head(...at);
            return found && ++asked === 2 ? { ...found, size: found.size - 1 } : found;
        };
        const from = { ...replica.store, head };
        expect(await repair({ replica: from })).toMatchObject({ unfit: 0, failed: 1 });
        expect(asked).toBe(2);
        expect(await rowOf(object)).toEqual(before);
        expect(await repair({ replica: from })).toMatchObject({ repaired: 1 });
    });

    test('as the audit looks at it: what the audit saw before is written down no more', async () => {
        const object = await marked({ as: (bytes) => bytes.subarray(1) });
        const head: ObjectStore['head'] = async (...at) => {
            const found = await primary.store.head(...at);
            expect(await repair()).toMatchObject({ repaired: 1 });
            return found;
        };
        expect(await audit({ primary: { ...primary.store, head } })).toMatchObject({ missing: 0 });
        expect(await rowOf(object)).toEqual(whole);
    });

    test('goes on after a restart from the parts that arrived', async () => {
        const object = await marked({ parts: 3 });
        const stop = new AbortController();
        const to = watched(primary.store, {
            after: (command) => {
                if (command instanceof UploadPartCommand) stop.abort();
            },
        });
        expect(await repair({ primary: to.store }, stop.signal)).toMatchObject({
            repaired: 0,
            stopped: true,
        });
        expect((await bytesAt(primary, object.key)).equals(object.bad!)).toBe(true);
        const from = watched(replica.store);
        expect(await repair({ replica: from.store })).toMatchObject({ repaired: 1 });
        expect(from.seen.reads).toBeLessThan(3);
        expect((await bytesAt(primary, object.key)).equals(object.bytes)).toBe(true);
    });

    test.each([1, 2])(
        'reported as it is copied: it stays until the report lets go (%i parts)',
        async (parts) => {
            const object = await marked({ parts });
            let release: (() => Promise<unknown>) | undefined;
            const from = watched(replica.store, {
                first: async () => void ({ release } = await reported(object)),
            });
            expect(await repair({ replica: from.store })).toMatchObject({
                repaired: 0,
                leftAlone: 1,
            });
            expect((await bytesAt(primary, object.key)).equals(object.bad!)).toBe(true);
            expect(await unfinished()).toEqual([]);
            expect(await repair()).toMatchObject({ examined: 0 });
            await release!();
            expect(await repair()).toMatchObject({ repaired: 1 });
        },
    );

    // What the self-hosting guide has an operator do, though with the worker still at it.
    test.each(['as it is copied', 'as it is there'])(
        'put right by hand %s: what they wrote down stands',
        async (when) => {
            const object = await marked();
            const byHand = async () => {
                await change(
                    `status = 'ready', damaged_at = null, replicated_at = null, copy_fits = null`,
                );
            };
            const from = watched(replica.store, {
                first: when === 'as it is copied' ? byHand : undefined,
            });
            const to = watched(primary.store, {
                after: async (command) => {
                    if (command instanceof PutObjectCommand) await byHand();
                },
            });
            expect(await repair({ primary: to.store, replica: from.store })).toMatchObject({
                repaired: 0,
                leftAlone: 1,
            });
            const now = await bytesAt(primary, object.key);
            expect(now.equals(when === 'as it is copied' ? object.bad! : object.bytes)).toBe(true);
            expect(await rowOf(object)).toEqual({
                status: 'ready',
                damaged: false,
                copied: false,
                fits: null,
            });
        },
    );

    test('deleted as it comes back: it is gone', async () => {
        const object = await marked();
        const to = watched(primary.store, {
            after: async (command) => {
                if (!(command instanceof PutObjectCommand)) return;
                await purged(object);
                await deletions();
                await put(primary, object.key, object.bytes);
            },
        });
        expect(await repair({ primary: to.store })).toMatchObject({ repaired: 0, leftAlone: 1 });
        expect(await primary.store.head(object.key)).toBeNull();
    });

    test('its list of hashes lost: nothing is read, and nothing written', async () => {
        const object = await marked();
        await db.$client.query('delete from drive_object_hashes');
        const from = watched(replica.store);
        const lostLists = [object.objectId];
        expect(await repair({ replica: from.store })).toMatchObject({
            repaired: 0,
            listsLost: 1,
            lostLists,
        });
        expect(from.seen.reads).toBe(0);
        expect((await bytesAt(primary, object.key)).equals(object.bad!)).toBe(true);
    });
});

test('what goes by in pieces of another size is held to each part of the list', () => {
    const bytes = randomBytes(2 * PART_SIZE + 4096);
    const unfit = (sent: Buffer) => {
        const found = new Uint8Array(3 * 32);
        const passing = hashing(found, bytes.length);
        for (let at = 0; at < sent.length; at += 5_000_001)
            passing.take(sent.subarray(at, at + 5_000_001));
        return unfitParts(listOf(bytes), found);
    };
    expect(unfit(bytes)).toEqual([]);
    expect(unfit(damaged(bytes))).toEqual([3]);
    const middle = Buffer.from(bytes);
    middle[PART_SIZE]! ^= 1;
    expect(unfit(middle)).toEqual([2]);
    expect(unfit(bytes.subarray(0, -1))).toEqual([3]);
});
