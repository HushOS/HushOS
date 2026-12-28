import { PutObjectCommand } from '@aws-sdk/client-s3';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { versionedStore } from '../test/versioned-store';
import { NotDeleted } from './storage';

/*
 * `delete` means that the bytes are gone, also at a store that only hides what it is told to delete.
 */

const KEY = 'ws/one/a';
let to: Awaited<ReturnType<typeof versionedStore>>;
beforeEach(async () => {
    to = await versionedStore();
});
afterEach(() => to.close());

const put = (Key: string, Body = 'bytes') =>
    to.store.client.send(new PutObjectCommand({ Bucket: to.store.bucket, Key, Body }));

test('every version of the object goes, and nothing of one whose key begins the same', async () => {
    await put(KEY);
    await put(KEY, 'copied again');
    await put(`${KEY}b`);
    await to.store.delete(KEY);
    expect([...to.kept.keys()]).toEqual([`${KEY}b`]);
});

test('what was only hidden goes too, with its marker', async () => {
    await put(KEY);
    await to.store.deleteLatest(KEY);
    expect(await to.store.head(KEY)).toBeNull();
    await to.store.delete(KEY);
    expect(to.kept.size).toBe(0);
});

test('deleting what is not there leaves no marker', async () => {
    await to.store.delete(KEY);
    expect(to.kept.size).toBe(0);
});

test.each(['yes', 'unknown', 'refused', 'as a plain listing'] as const)(
    'a bucket that keeps no versions is emptied, versions listed: %s',
    async (lists) => {
        Object.assign(to.rules, { keeps: false, lists });
        await put(KEY);
        await to.store.delete(KEY);
        expect(to.kept.size).toBe(0);
        // The right to delete a version by its id is not asked for where there are none.
        expect(to.deletions.map(({ id }) => id)).toEqual([null]);
    },
);

test.each(['refused', 'unknown', 'as a plain listing'] as const)(
    'what a store hides without saying what it keeps is not called deleted: %s',
    async (lists) => {
        to.rules.lists = lists;
        await put(KEY);
        await expect(to.store.delete(KEY)).rejects.toThrow(NotDeleted);
        expect(to.kept.get(KEY)).toHaveLength(2);
        // Nor by the next try, which finds nothing under the name, and adds no further marker.
        await expect(to.store.delete(KEY)).rejects.toThrow('listFiles');
        expect(to.kept.get(KEY)).toHaveLength(2);
        // Nor after a restart.
        to.restarted();
        await expect(to.store.delete(KEY)).rejects.toThrow(NotDeleted);
    },
);

test('once the credentials may list versions, what was only hidden goes, without a restart', async () => {
    to.rules.lists = 'refused';
    await put(KEY);
    await expect(to.store.delete(KEY)).rejects.toThrow(NotDeleted);
    to.rules.lists = 'yes';
    await to.store.delete(KEY);
    expect(to.kept.size).toBe(0);
    // Nor is it taken for hiding from then on, should it keep no versions any more.
    Object.assign(to.rules, { keeps: false, lists: 'refused' });
    await put(KEY);
    await to.store.delete(KEY);
    expect(to.kept.size).toBe(0);
});

test('a version that may not be deleted is said, with the store’s answer', async () => {
    await put(KEY);
    to.rules.locked = () => true;
    await expect(to.store.delete(KEY)).rejects.toThrow(/AccessDenied, 403.*Object Lock/s);
    expect(to.kept.get(KEY)).toHaveLength(1);
});
