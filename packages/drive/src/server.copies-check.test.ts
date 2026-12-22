import { randomUUID } from 'node:crypto';
import { driveRepository } from '@hushos/db';
import { afterAll, beforeEach, describe, expect, test } from 'vitest';
import { db } from '../../db/src/client';
import { closeDatabase, createTestFamily, resetDatabase } from '../../db/test/helpers';
import { file, folder, link, member, root, share, type Account } from '../test/fixtures';
import { COPIES_CHECKS_PER_MINUTE, MAX_COPIES_CHECK } from './protocol';
import * as server from './server';

/*
 * What a phone goes by when it leaves a photo out of a backup: a yes for a file that isn't here any
 * more, or that is somewhere its owner didn't mean, is a photo without a backup.
 */

type Item = Awaited<ReturnType<typeof file>>;
let owner: Account;
let top: Awaited<ReturnType<typeof root>>;
let photos: Awaited<ReturnType<typeof folder>>;

beforeEach(async () => {
    await resetDatabase();
    owner = await member();
    top = await root(owner);
    photos = await folder(owner, top);
});
afterAll(closeDatabase);

const at = (item: Item) => ({ id: item.id, versionId: item.currentVersionId! });
async function check(items: { id: string; versionId: string }[], within?: string, by = owner) {
    const { results } = await server.checkCopies(by.userId, by.workspaceId, { within, items });
    return results;
}
async function one(item: Item, within?: string) {
    const [{ state, placed }] = (await check([at(item)], within)) as [server.CopyAnswer];
    return [state, placed];
}

describe('whether a copy is really here', () => {
    test('each file by itself, in the order asked', async () => {
        const [here, lost, binned, edited] = [
            await file(owner, photos),
            await file(owner, photos),
            await file(owner, photos),
            await file(owner, photos),
        ];
        await driveRepository.recordObjectAudit(lost.currentVersion!.objectId, 'missing');
        await server.trashNode(owner.userId, owner.workspaceId, binned.id);
        const unknown = { id: randomUUID(), versionId: randomUUID() };
        const items = [
            at(lost),
            unknown,
            at(here),
            at(binned),
            // Another version is the file now: the bytes asked about aren't what it holds.
            { id: edited.id, versionId: here.currentVersionId! },
        ];
        expect(await check(items)).toEqual([
            { id: lost.id, state: 'missing', placed: true },
            { id: unknown.id, state: 'gone', placed: false },
            { id: here.id, state: 'there', placed: true },
            { id: binned.id, state: 'trashed', placed: true },
            { id: edited.id, state: 'replaced', placed: true },
        ]);
        await driveRepository.recordObjectAudit(lost.currentVersion!.objectId, 'recovered');
        expect(await one(lost)).toEqual(['there', true]);
    });

    test('not in a folder that is in the Trash, nor once it is deleted forever', async () => {
        const photo = await file(owner, photos);
        await server.trashNode(owner.userId, owner.workspaceId, photos.id);
        expect((await one(photo))[0]).toBe('trashed');
        await server.purgeNode(owner.userId, owner.workspaceId, photos.id);
        expect(await one(photo)).toEqual(['gone', false]);
    });

    test('someone else’s file is as unknown as one that never was', async () => {
        const other = await member();
        const theirs = await file(other, await root(other));
        expect(await one(theirs)).toEqual(['gone', false]);
        // Nor by asking in their drive, shared with this person or not.
        await share(other, theirs, owner, 'editor');
        await expect(
            server.checkCopies(owner.userId, other.workspaceId, { items: [at(theirs)] }),
        ).rejects.toMatchObject({ code: 'not-found', status: 404 });
    });
});

describe('whether it is in the right place', () => {
    test('for a private folder: nobody else can open it, by a share or a link on it or above it', async () => {
        const friend = await member();
        const alone = await file(owner, photos);
        const year = await folder(owner, photos);
        const deep = await file(owner, year);
        const sharedItself = await file(owner, top);
        await share(owner, sharedItself, friend, 'viewer');
        expect(await one(alone)).toEqual(['there', true]);
        expect(await one(deep)).toEqual(['there', true]);
        expect(await one(sharedItself)).toEqual(['there', false]);

        const shareId = await share(owner, photos, friend, 'viewer');
        expect(await one(deep)).toEqual(['there', false]);
        await server.revokeShare(owner.userId, owner.workspaceId, shareId);
        expect(await one(deep)).toEqual(['there', true]);

        await link(owner, photos);
        expect(await one(deep)).toEqual(['there', false]);
        // Behind a key change it opens for nobody now, and will again: still a link.
        await db.$client.query('update drive_links set key_epoch = key_epoch + 1');
        expect(await one(deep)).toEqual(['there', false]);
        await db.$client.query(`update drive_links set expires_at = now() - interval '1 minute'`);
        expect(await one(deep)).toEqual(['there', true]);
        // One that has an end date still to come is open until then.
        await db.$client.query(`update drive_links set expires_at = now() + interval '1 day'`);
        expect(await one(deep)).toEqual(['there', false]);
        await db.$client.query('update drive_links set revoked_at = now()');
        expect(await one(deep)).toEqual(['there', true]);
    });

    test('for a folder others can open: only somewhere in that folder', async () => {
        const friend = await member();
        const album = await folder(owner, top);
        await share(owner, album, friend, 'viewer');
        const inAlbum = await file(owner, await folder(owner, album));
        const elsewhere = await file(owner, photos);
        expect(await one(inAlbum, album.id)).toEqual(['there', true]);
        expect(await one(elsewhere, album.id)).toEqual(['there', false]);
        expect(await one(inAlbum, randomUUID())).toEqual(['there', false]);
        // The file itself isn't a folder it could be in.
        expect(await one(inAlbum, inAlbum.id)).toEqual(['there', false]);
    });

    test('a family’s folder is never private, and counts for itself', async () => {
        const { areaIds } = await createTestFamily({ organizerId: owner.userId });
        const area = areaIds[0]!;
        await db.$client.query(
            `insert into workspace_keys
                 (workspace_id, user_id, key_version, wrapping_salt, wrapping_nonce, encrypted_key)
             select $1, user_id, key_version, wrapping_salt, wrapping_nonce, encrypted_key
             from workspace_keys`,
            [area],
        );
        const family = { ...owner, workspaceId: area };
        const familyTop = await root(family);
        const photo = await file(family, familyTop);
        expect(await check([at(photo)], undefined, family)).toEqual([
            { id: photo.id, state: 'there', placed: false },
        ]);
        expect(await check([at(photo)], familyTop.id, family)).toEqual([
            { id: photo.id, state: 'there', placed: true },
        ]);
    });
});

test('a request names a bounded number of files, none twice, and an account makes so many a minute', async () => {
    const photo = await file(owner, photos);
    const many = Array.from({ length: MAX_COPIES_CHECK + 1 }, () => ({
        id: randomUUID(),
        versionId: randomUUID(),
    }));
    const invalid = { code: 'invalid', status: 400 };
    for (const items of [[], many, [at(photo), at(photo)]])
        await expect(check(items)).rejects.toMatchObject(invalid);
    for (let sent = 0; sent < COPIES_CHECKS_PER_MINUTE; sent += 1) await one(photo);
    await expect(one(photo)).rejects.toMatchObject({ status: 429 });
});
