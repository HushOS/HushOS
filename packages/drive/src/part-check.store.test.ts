import { randomBytes } from 'node:crypto';
import { PutBucketCorsCommand } from '@aws-sdk/client-s3';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { makeBucket } from '../test/garage';
import { browsersMaySend, sweepTrials, TRIAL_PREFIX, tryForms } from './part-check';

/* What the local Garage does with each form, really sent. */
let bucket: ReturnType<typeof makeBucket>;
beforeAll(() => {
    bucket = makeBucket();
});
afterAll(() => bucket.remove());
const { signal } = new AbortController();

test('Garage holds parts to a SHA-256 checksum and to MD5, not to a payload hash; two tries at once don’t meet', async () => {
    const { store } = bucket;
    const found = await Promise.all(
        (['auto', 'auto', 'md5', 'sha256-payload'] as const).map((set) =>
            tryForms(store, set, signal),
        ),
    );
    expect(found).toEqual(['sha256-checksum', 'sha256-checksum', 'md5', 'none']);
    expect((await store.list('', null)).objects).toEqual([]);
    expect((await store.listUploads('')).uploads).toEqual([]);
});

test('what a try left behind goes once it is old enough, and nothing else', async () => {
    const { store } = bucket;
    const whole = async (key: string) => {
        const id = await store.createMultipart(key);
        const url = await store.presignPart(key, id, 1, 4, 60);
        const reply = await fetch(url, { method: 'PUT', body: new Uint8Array(randomBytes(4)) });
        await store.completeMultipart(key, id, [
            { partNumber: 1, etag: reply.headers.get('etag')! },
        ]);
    };
    for (const prefix of [TRIAL_PREFIX, 'ws/a/']) {
        await whole(`${prefix}whole`);
        await store.createMultipart(`${prefix}open`);
    }
    const there = async () => [
        ...(await store.list('', null)).objects.map(({ key }) => key),
        ...(await store.listUploads('')).uploads.map(({ key }) => key),
    ];
    // One that runs just now, here or in another process.
    expect(await sweepTrials({ primary: store })).toEqual({ ended: 0, deleted: 0, failed: 0 });
    expect(await there()).toHaveLength(4);
    const later = new Date(Date.now() + 2 * 3600_000);
    expect(await sweepTrials({ primary: store }, later)).toEqual({
        ended: 1,
        deleted: 1,
        failed: 0,
    });
    expect(await there()).toEqual(['ws/a/whole', 'ws/a/open']);
});

test('whether browsers may send the header, as the bucket’s rule says', async () => {
    const { store } = bucket;
    const origin = 'https://drive.test';
    const may = () => browsersMaySend(store, 'sha256-checksum', origin, signal);
    const rule = (...headers: string[]) =>
        store.client.send(
            new PutBucketCorsCommand({
                Bucket: store.bucket,
                CORSConfiguration: {
                    CORSRules: [
                        {
                            AllowedOrigins: [origin],
                            AllowedMethods: ['PUT'],
                            AllowedHeaders: headers,
                        },
                    ],
                },
            }),
        );
    expect(await may()).toBe(false);
    await rule('range');
    expect(await may()).toBe(false);
    await rule('x-amz-checksum-sha256');
    expect(await may()).toBe(true);
    await rule('*');
    expect(await may()).toBe(true);
    const away = bucket.through('http://127.0.0.1:9');
    expect(await browsersMaySend(away, 'md5', origin, signal)).toBeNull();
});
