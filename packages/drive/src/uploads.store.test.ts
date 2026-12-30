import { UploadPartCommand } from '@aws-sdk/client-s3';
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { makeBucket } from '../test/garage';

let bucket: ReturnType<typeof makeBucket>;
beforeAll(() => {
    bucket = makeBucket();
});
afterAll(() => bucket?.remove());

/*
 * An upload whose end the store carried out late is open again by then (expireUploads). Its app asks once more, or never
 * comes back and it is let go of.
 */
test('an upload the store put together already: ending it again finds the object, and its deletion takes that', async () => {
    const { store } = bucket;
    const key = 'ws/drive/late';
    const Body = randomBytes(1000);
    const id = await store.createMultipart(key);
    const at = { Bucket: store.bucket, Key: key, UploadId: id, PartNumber: 1, Body };
    const { ETag } = await store.client.send(new UploadPartCommand(at));
    const parts = [{ partNumber: 1, etag: ETag! }];
    await store.completeMultipart(key, id, parts);
    expect(await store.completeMultipart(key, id, parts)).toMatchObject({ size: 1000 });

    await store.abortMultipart(key, id);
    expect(await store.head(key)).toMatchObject({ size: 1000 });
    await store.delete(key);
    expect(await store.head(key)).toBeNull();
});
