import { PutObjectCommand, S3ServiceException } from '@aws-sdk/client-s3';
import { randomBytes, randomUUID } from 'node:crypto';
import { reportsRepository } from '@hushos/db';
import { afterAll, beforeAll, beforeEach, expect, test } from 'vitest';
import { db } from '../../db/src/client';
import { closeDatabase, resetDatabase, setTestAdmin } from '../../db/test/helpers';
import { file, member, root, type Account } from '../test/fixtures';
import { makeBucket } from '../test/garage';
import { copyEvidence, evidenceKey } from './jobs';
import type { ObjectStore } from './storage';

/* The evidence bucket holds what an open report names, and nothing of one that was released. */
let primary: ReturnType<typeof makeBucket>;
let evidence: ReturnType<typeof makeBucket>;
let owner: Account;
let home: Awaited<ReturnType<typeof root>>;
beforeAll(() => {
    [primary, evidence] = [makeBucket(), makeBucket()];
});
afterAll(async () => {
    for (const bucket of [primary, evidence]) await bucket?.remove();
    await closeDatabase();
});
beforeEach(async () => {
    await resetDatabase();
    owner = await member();
    home = await root(owner);
});

async function reported() {
    await setTestAdmin((await member()).userId);
    const { id: nodeId, keyEpoch } = await file(owner, home);
    const { rows } = await db.$client.query<{ id: string; object_key: string }>(
        'select o.id, o.object_key from drive_objects o join file_versions v on v.object_id = o.id where v.node_id = $1',
        [nodeId],
    );
    const [object] = rows;
    const Body = randomBytes(4096);
    const at = { Bucket: primary.store.bucket, Key: object!.object_key, Body };
    await primary.store.client.send(new PutObjectCommand(at));
    const made = await reportsRepository.createReport({
        id: randomUUID(),
        workspaceId: owner.workspaceId,
        nodeId,
        keyEpoch,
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
    return { id: made.report.id, key: evidenceKey(made.report.id, object!.id) };
}
const run = (over: Partial<ObjectStore> = {}) =>
    copyEvidence({ primary: primary.store, evidence: { ...evidence.store, ...over } });

test('a copy that was made and not written down, or only begun, goes when the report is released', async () => {
    const open = await reported();
    expect(await run()).toMatchObject({ copied: 1 });
    await evidence.store.createMultipart(open.key);
    const made = await reported();
    // Its answer never comes, or the worker is stopped before it can say so.
    const copyFrom: ObjectStore['copyFrom'] = async (...asked) => {
        await evidence.store.copyFrom(...asked);
        throw new Error('no answer');
    };
    expect(await run({ copyFrom })).toMatchObject({ copied: 0, failed: 1 });
    expect(await evidence.store.head(made.key)).not.toBeNull();
    const begun = await reported();
    for (const _ of [1, 2]) await evidence.store.createMultipart(begun.key);

    for (const { id } of [made, begun])
        await reportsRepository.resolveReport(id, owner.userId, {
            status: 'dismissed',
            hold: false,
        });
    // Garage ends the uploads of a key that is deleted. The others don't.
    const deleteLatest: ObjectStore['deleteLatest'] = async (key) => {
        if (key !== begun.key) await evidence.store.deleteLatest(key);
    };
    // It lists one at a time.
    const listUploads: ObjectStore['listUploads'] = async (prefix, marker) => {
        const { uploads } = await evidence.store.listUploads(prefix);
        const [first, second] = uploads
            .sort((a, b) => (a.uploadId < b.uploadId ? -1 : 1))
            .filter(({ uploadId }) => !marker?.uploadId || uploadId > marker.uploadId);
        return { uploads: first ? [first] : [], next: second && first };
    };
    const abortMultipart: ObjectStore['abortMultipart'] = async () => {
        throw new S3ServiceException({
            name: 'AccessDenied',
            $fault: 'client',
            $metadata: { httpStatusCode: 403 },
        });
    };
    const refused = run({ deleteLatest, listUploads, abortMultipart });
    await expect(refused).rejects.toMatchObject({ name: 'AccessDenied' });
    // So that report is tried again. The other had nothing to end, and is done.
    expect(await run({ deleteLatest, listUploads })).toMatchObject({ copied: 0, purged: 1 });
    expect(await evidence.store.head(made.key)).toBeNull();
    // The one that is still open keeps what it has.
    expect(await evidence.store.head(open.key)).toMatchObject({ size: 4096 });
    const { uploads } = await evidence.store.listUploads('reports/');
    expect(uploads.map((upload) => upload.key)).toEqual([open.key]);
});
