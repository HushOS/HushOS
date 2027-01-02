import { randomBytes, randomUUID } from 'node:crypto';
import { driveRepository } from '@hushos/db';
import { afterAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { db } from '../../db/src/client';
import {
    closeDatabase,
    createTestAccount,
    createTestFamily,
    createTestIdentity,
    holdOwnWorkspace,
    resetDatabase,
    setTestMember,
} from '../../db/test/helpers';
import * as signed from '../../db/test/signed';
import { onSigningVersion3 } from '../../db/test/writing';
import { file, folder, member, root, share, uploadInput, type Account } from '../test/fixtures';
import { finishUploads } from './finish-uploads';
import { expireUploads } from './jobs';
import { MAX_MOVE_OUT_CHECK } from './protocol';
import * as server from './server';
import type { ObjectStore } from './storage';

/*
 * An upload into someone else's folder whose uploader's access ends, or drops to viewer, after it
 * began. What it stores is charged to the folder's owner: it must not be published, by the route
 * (which waits for the object store between its own check and the publishing) nor by the job
 * that finishes what a route left, and its uploader must still be able to cancel it.
 */

const MiB = 1024n * 1024n;
/* What happens while a completion waits for the store, and the uploads the store was told to drop. */
const store = vi.hoisted(() => ({
    meanwhile: async () => {},
    opening: async () => {},
    dropped: [] as string[],
    opened: 0,
    /* The uploads at the store let go of, by the store's own id. */
    let: [] as string[],
}));
vi.mock('./storage', () => ({
    objectKey: (workspaceId: string, objectId: string) => `ws/${workspaceId}/${objectId}`,
    primaryStore: () => ({
        createMultipart: async (key: string) => {
            await store.opening();
            return `multipart-${key}-${++store.opened}`;
        },
        abortMultipart: async (key: string, id: string) => {
            store.dropped.push(key);
            store.let.push(id);
        },
        completeMultipart: async () => {
            await store.meanwhile();
            return { size: 1024 * 1024 };
        },
        presignPart: async (key: string, id: string, part: number) =>
            `https://store.test/${key}?upload=${id}&part=${part}`,
    }),
}));

let owner: Account;
let guest: Account;
let project: Awaited<ReturnType<typeof folder>>;
let shareId: string;

beforeEach(async () => {
    await resetDatabase();
    store.meanwhile = async () => {};
    store.opening = async () => {};
    store.dropped.length = 0;
    store.let.length = 0;
    store.opened = 0;
    owner = await member();
    guest = await createTestAccount();
    await createTestIdentity(guest.userId);
    project = await folder(owner, await root(owner));
    shareId = await share(owner, project, guest, 'editor');
});
afterAll(closeDatabase);

const ended = async () => {
    await server.revokeShare(owner.userId, owner.workspaceId, shareId);
};
const lowered = async () => {
    await share(owner, project, guest, 'viewer');
};
const changes = [
    ['the share ended', ended, { code: 'not-found', status: 404 }],
    ['the role lowered to viewer', lowered, { code: 'forbidden', status: 403 }],
] as const;

async function begun(by = guest) {
    const { upload } = await server.beginUpload(
        by.userId,
        owner.workspaceId,
        await uploadInput(by, owner, project),
    );
    return upload.id;
}
/* The upload's folder gets a new key while it is on its way: its completion conflicts. */
const rekeyed = async () => {
    await db.$client.query('update drive_nodes set key_epoch = key_epoch + 1 where id = $1', [
        project.id,
    ]);
};
const complete = (uploadId: string, name?: server.CompletedNameInput) =>
    server.completeUpload(
        guest.userId,
        owner.workspaceId,
        uploadId,
        [{ partNumber: 1, etag: 'e' }],
        name,
    );
/* The file's name record sealed again as its upload ends, by whoever began it. */
async function nameOf(uploadId: string) {
    const name = await signed.completedName(guest.userId, uploadId, {
        metadataVersion: 1,
        keyEpoch: (await driveRepository.getUpload(owner.workspaceId, uploadId))!.keyEpoch,
        metadataEnvelope: randomBytes(24 + 512 + 16),
    });
    return {
        ...name,
        metadataEnvelope: name.metadataEnvelope.toString('base64url'),
        metadataSignature: name.metadataSignature.toString('base64url'),
    };
}
const files = async () =>
    (await server.listChildren(owner.userId, owner.workspaceId, project.id)).children.length;
async function storage() {
    const figures = await driveRepository.getStorage(owner.workspaceId);
    return { used: figures!.used, reserved: figures!.reserved };
}
const NOTHING = { used: 0n, reserved: 0n };
const RESERVED = { used: 0n, reserved: MiB };

describe('beginning', () => {
    test.each(changes)(
        '%s while the store opened the upload: refused, nothing reserved, and it is closed there',
        async (_how, change, refusal) => {
            store.opening = change;
            await expect(begun()).rejects.toMatchObject(refusal);
            expect(await storage()).toEqual(NOTHING);
            expect(store.dropped).toHaveLength(1);
        },
    );

    test('asked again, its answer lost: the same upload, and only what was opened for the asking is let go of', async () => {
        const input = await uploadInput(guest, owner, project);
        const ask = () => server.beginUpload(guest.userId, owner.workspaceId, input);
        const first = await ask();
        const again = await ask();
        expect(again.upload).toEqual(first.upload);
        expect(store.let).toEqual([expect.stringMatching(/-2$/)]);
        // Its parts go to the upload that stayed.
        for (const { url } of again.parts) expect(url).toMatch(/-1&part=/);
        expect(await storage()).toEqual(RESERVED);
        expect(await complete(again.upload.id)).toMatchObject({ status: 'completed' });
        expect(await storage()).toEqual({ used: MiB, reserved: 0n });

        // Over by now, it is refused as an id that is taken.
        await expect(ask()).rejects.toMatchObject({ code: 'conflict', status: 409 });
        expect(await files()).toBe(1);
    });

    /* The transaction that writes the upload, with `then` in the place of the database's answer to its commit. */
    function atCommit(then: () => never) {
        const real = db.transaction.bind(db) as (...args: unknown[]) => Promise<unknown>;
        return vi.spyOn(db, 'transaction').mockImplementation((async (...args: unknown[]) => {
            const result = await real(...args);
            if (typeof result === 'object' && result && 'uploadId' in result) then();
            return result;
        }) as never);
    }

    test('that fails before anything was written: what was opened at the store is let go of', async () => {
        // The guest's account moved to larger keys on another device, after this one signed.
        const input = await uploadInput(guest, owner, project);
        await onSigningVersion3(guest.userId);
        const ask = server.beginUpload(guest.userId, owner.workspaceId, input);
        await expect(ask).rejects.toBeInstanceOf(driveRepository.UpgradedIdentityError);
        expect(store.let).toEqual([expect.stringMatching(/-1$/)]);

        // A database that goes away halfway through.
        store.opening = async () => {
            vi.spyOn(db, 'transaction').mockRejectedValueOnce(new Error('Connection terminated'));
        };
        await expect(begun(owner)).rejects.toThrow('Connection terminated');
        vi.restoreAllMocks();
        expect(store.let).toEqual([expect.any(String), expect.stringMatching(/-2$/)]);
        expect(await storage()).toEqual(NOTHING);
    });

    test('whose commit went through with its answer lost: the upload stays open, and goes on when asked again', async () => {
        const input = await uploadInput(guest, owner, project);
        const ask = () => server.beginUpload(guest.userId, owner.workspaceId, input);
        const lost = atCommit(() => {
            throw new Error('Connection terminated');
        });
        await expect(ask()).rejects.toThrow('Connection terminated');
        lost.mockRestore();
        expect(store.let).toEqual([]);
        const again = await ask();
        // On the first upload at the store, which has to be there still.
        for (const { url } of again.parts) expect(url).toMatch(/-1&part=/);
        expect(await complete(again.upload.id)).toMatchObject({ status: 'completed' });
    });

    test('asked again, and that answer lost as well: what was opened for the asking is still let go of', async () => {
        const input = await uploadInput(guest, owner, project);
        const ask = () => server.beginUpload(guest.userId, owner.workspaceId, input);
        await ask();
        const lost = atCommit(() => {
            throw new Error('Connection terminated');
        });
        await expect(ask()).rejects.toThrow('Connection terminated');
        lost.mockRestore();
        expect(store.let).toEqual([expect.stringMatching(/-2$/)]);
    });

    test('asked again by someone whose access ended since: refused', async () => {
        const input = await uploadInput(guest, owner, project);
        const ask = () => server.beginUpload(guest.userId, owner.workspaceId, input);
        await ask();
        await ended();
        await expect(ask()).rejects.toMatchObject({ code: 'not-found' });
    });

    test('a family member a manager paused meanwhile: the same, as a pause', async () => {
        const { groupId, areaIds } = await createTestFamily({ organizerId: owner.userId });
        const area = { ...owner, workspaceId: areaIds[0]! };
        await holdOwnWorkspace(area);
        const top = await root(area);
        const input = await uploadInput(owner, area, top);
        store.opening = async () => {
            await db.$client.query(
                `insert into group_holds (group_id, user_id, expires_at) values ($1, $2, now() + interval '1 day')`,
                [groupId, owner.userId],
            );
        };
        await expect(
            server.beginUpload(owner.userId, area.workspaceId, input),
        ).rejects.toMatchObject({ name: 'AccessEndedError', reason: 'held' });
        expect((await driveRepository.getStorage(area.workspaceId))!.reserved).toBe(0n);
        expect(store.dropped).toHaveLength(1);
    });
});

describe('completing', () => {
    test.each(changes)(
        '%s while the store finished the object: refused, nothing published or charged, the reservation gone',
        async (_how, change, refusal) => {
            const uploadId = await begun();
            store.meanwhile = change;
            await expect(complete(uploadId)).rejects.toMatchObject(refusal);
            expect(await files()).toBe(0);
            expect(await storage()).toEqual(NOTHING);
        },
    );

    test.each(changes)(
        '%s for someone completing another’s upload: it lands, and they are handed nothing of it',
        async (_how, change, refusal) => {
            const uploadId = await begun(owner);
            store.meanwhile = change;
            await expect(complete(uploadId)).rejects.toMatchObject(refusal);
            expect(await files()).toBe(1);
        },
    );

    test.each(changes)(
        '%s for someone completing another’s upload that conflicted: not told that either',
        async (_how, change, refusal) => {
            const uploadId = await begun(owner);
            store.meanwhile = async () => {
                await change();
                await rekeyed();
            };
            const answer = await complete(uploadId).catch((error: unknown) => error);
            expect(answer).toMatchObject(refusal);
            expect((answer as server.DriveError).data).toBeUndefined();
        },
    );

    test('nothing changed: the file lands, charged to the folder’s owner', async () => {
        expect(await complete(await begun())).toMatchObject({ status: 'completed' });
        expect(await files()).toBe(1);
        expect(await storage()).toEqual({ used: MiB, reserved: 0n });
    });

    test('an editor in a share can’t name a change number with it: the refusal would tell them where it stands', async () => {
        const uploadId = await begun();
        await expect(
            complete(uploadId, { ...(await nameOf(uploadId)), changeSeq: 1 }),
        ).rejects.toMatchObject({ code: 'invalid' });
        expect(await files()).toBe(0);
    });

    test('completed twice at the same moment: one file, published by one of them, counted once', async () => {
        const uploadId = await begun();
        const answers = await Promise.all([complete(uploadId), complete(uploadId)]);
        expect(answers.map((answer) => answer.status)).toEqual(['completed', 'completed']);
        expect(answers.filter((answer) => answer.published)).toHaveLength(1);
        expect(answers[0]!.node!.id).toBe(answers[1]!.node!.id);
        expect(await files()).toBe(1);
        expect(await storage()).toEqual({ used: MiB, reserved: 0n });
    });

    test('completed again, the file changed by someone else since: the answer says this request didn’t publish it', async () => {
        const uploadId = await begun();
        const first = await complete(uploadId);
        expect(first.published).toBe(true);
        await server.trashNode(owner.userId, owner.workspaceId, first.node!.id);
        const again = await complete(uploadId);
        expect(again).toMatchObject({ status: 'completed', published: false });
        expect(again.node!.trashedAt).not.toBeNull();
    });
});

/* The job finishes, an hour on, an upload that a route began to finish and never did. */
describe('the finishing job', () => {
    async function stranded(named = false) {
        const uploadId = await begun();
        const name = named ? await nameOf(uploadId) : undefined;
        store.meanwhile = async () => {
            throw new Error('The server stopped.');
        };
        await expect(complete(uploadId, name)).rejects.toThrow('The server stopped.');
        await db.$client.query(
            `update drive_uploads set completing_at = now() - interval '2 hours' where id = $1`,
            [uploadId],
        );
        return { uploadId, name };
    }
    const whole = async (): Promise<{ size: number } | null> => ({ size: Number(MiB) });
    const run = (head: (key: string) => ReturnType<typeof whole> = whole) =>
        finishUploads({
            primary: {
                head,
                abortMultipart: async () => {},
            } as unknown as ObjectStore,
        });

    test.each(changes)(
        '%s meanwhile: nothing published or charged, the reservation gone',
        async (_how, change) => {
            await stranded();
            await change();
            // Counted once, as let go of: an operator reads these.
            expect(await run()).toMatchObject({ examined: 1, letGo: 1, finished: 0 });
            expect(await files()).toBe(0);
            expect(await storage()).toEqual(NOTHING);
        },
    );

    test('nothing changed: it publishes the file', async () => {
        await stranded();
        expect(await run()).toMatchObject({ examined: 1, finished: 1 });
        expect(await files()).toBe(1);
        expect(await storage()).toEqual({ used: MiB, reserved: 0n });
    });

    test('leaves an upload for the next run when the store gives no answer, and goes on with the others', async () => {
        const left = await stranded();
        const { objectKey } = (await driveRepository.getUpload(owner.workspaceId, left.uploadId))!;
        await stranded();
        const answers = await run(async (key) => {
            if (key === objectKey) throw new Error('503');
            return whole();
        });
        expect(answers).toMatchObject({ finished: 1, letGo: 0, failed: 1 });
        expect(await storage()).toEqual({ used: MiB, reserved: MiB });
        await db.$client.query(
            `update drive_uploads set completing_at = now() - interval '2 hours' where status = 'completing'`,
        );
        expect(await run()).toMatchObject({ examined: 1, finished: 1, failed: 0 });
        expect(await files()).toBe(2);
    });

    test('leaves alone an upload that is being finished again since the store was asked', async () => {
        const { uploadId } = await stranded();
        // Without every part it finishes nothing, and is no attempt.
        await expect(
            server.completeUpload(guest.userId, owner.workspaceId, uploadId, []),
        ).rejects.toThrow('Every part must be listed exactly once.');
        const counts = await run(async () => {
            await driveRepository.startCompleting(owner.workspaceId, uploadId, guest.userId);
            return null;
        });
        expect(counts).toMatchObject({ examined: 1, letGo: 0, overtaken: 1 });
        store.meanwhile = async () => {};
        expect(await complete(uploadId)).toMatchObject({ status: 'completed', published: true });
        expect(await storage()).toEqual({ used: MiB, reserved: 0n });
    });

    test('the name record the route was sent lands with the file', async () => {
        const { name } = await stranded(true);
        expect(await run()).toMatchObject({ finished: 1 });
        const listed = await server.listChildren(owner.userId, owner.workspaceId, project.id);
        expect(listed.children[0]).toMatchObject({
            metadataVersion: 2,
            metadataEnvelope: name!.metadataEnvelope,
        });
    });

    test('drops the name record an older server left on an upload that ended, and no other', async () => {
        const COLUMNS =
            'name_version, name_key_epoch, name_envelope, name_signature, name_change_seq';
        const names = async () =>
            (await db.$client.query(`select status, name_version from drive_uploads`)).rows;
        await stranded(true);
        // Finishing, and not yet the job's to settle: the name is still to be published.
        await db.$client.query('update drive_uploads set completing_at = now()');
        await expireUploads({ primary: {} as ObjectStore, replica: null });
        expect(await names()).toEqual([{ status: 'completing', name_version: 1 }]);
        // What a server from before the columns does: it settles the upload and leaves them.
        for (const status of ['completed', 'aborted']) {
            const held = await db.$client.query(`select ${COLUMNS} from drive_uploads`);
            await db.$client.query(
                'update drive_uploads set status = $1, reserved_bytes = 0, completing_at = null',
                [status],
            );
            await expireUploads({ primary: {} as ObjectStore, replica: null });
            expect(await names()).toEqual([{ status, name_version: null }]);
            const values = Object.values(held.rows[0]);
            await db.$client.query(
                `update drive_uploads set (${COLUMNS}) = ($1, $2, $3, $4, $5)`,
                values,
            );
        }
    });
});

describe('cancelling', () => {
    const abort = (by: Account, uploadId: string) =>
        server.abortUpload(by.userId, owner.workspaceId, uploadId);

    test.each(changes)(
        '%s: whoever began it still may, and gets nothing else out of it',
        async (_how, change, refusal) => {
            const uploadId = await begun();
            await change();
            expect(await storage()).toEqual(RESERVED);
            // Only cancelling it: not its state, not where to send more, not finishing it.
            for (const more of [
                () => server.getUploadState(guest.userId, owner.workspaceId, uploadId),
                () => server.uploadPartUrls(guest.userId, owner.workspaceId, uploadId, 1, 1),
                () => complete(uploadId),
            ])
                await expect(more()).rejects.toMatchObject(refusal);
            expect(await abort(guest, uploadId)).toEqual({ aborted: true });
            expect(await storage()).toEqual(NOTHING);
            expect(store.dropped).toHaveLength(1);
        },
    );

    test.each(changes)(
        '%s: of one that is finishing, whoever began it learns nothing',
        async (_how, change, refusal) => {
            const uploadId = await begun();
            store.meanwhile = async () => {
                throw new Error('The server stopped.');
            };
            await expect(complete(uploadId)).rejects.toThrow('The server stopped.');
            // While they may still write there they are told to ask again.
            await expect(abort(guest, uploadId)).rejects.toMatchObject({
                code: 'conflict',
                data: { upload: 'completing' },
            });
            await change();
            const answer = await abort(guest, uploadId).catch((error: unknown) => error);
            expect(answer).toMatchObject(refusal);
            expect((answer as server.DriveError).data).toBeUndefined();
            // Word for word what an id that never was gets, with no access at all.
            if (refusal.status === 404)
                await expect(abort(guest, randomUUID())).rejects.toMatchObject({
                    message: (answer as Error).message,
                });
        },
    );

    test.each(changes)(
        '%s: an upload someone else began is refused and goes on',
        async (_how, change, refusal) => {
            const uploadId = await begun(owner);
            await change();
            await expect(abort(guest, uploadId)).rejects.toMatchObject(refusal);
            expect(await storage()).toEqual(RESERVED);
            expect(store.dropped).toEqual([]);
            // The owner's own still cancels.
            expect(await abort(owner, uploadId)).toEqual({ aborted: true });
        },
    );

    test('a finished upload stays, and says nothing once the access that made it ended', async () => {
        const uploadId = await begun();
        await complete(uploadId);
        await expect(abort(guest, uploadId)).rejects.toMatchObject({
            code: 'conflict',
            data: { upload: 'completed' },
        });
        await ended();
        await expect(abort(guest, uploadId)).rejects.toMatchObject({
            code: 'not-found',
            message: 'This upload no longer exists.',
        });
        expect(await files()).toBe(1);
        expect(await storage()).toEqual({ used: MiB, reserved: 0n });
    });
});

test('a move the store refused to finish, a part of it replaced: the worker doesn’t finish it either, and the original stays', async () => {
    const { areaIds } = await createTestFamily({ organizerId: owner.userId });
    const area = { ...owner, workspaceId: areaIds[0]! };
    await holdOwnWorkspace(area);
    const top = await root(area);
    const source = await file(owner, project);
    const { upload } = await server.beginUpload(owner.userId, area.workspaceId, {
        ...(await uploadInput(owner, area, top)),
        moveOf: {
            workspaceId: owner.workspaceId,
            nodeId: source.id,
            versionId: source.currentVersionId!,
            changeSeq: source.changeSeq!,
        },
    });
    store.meanwhile = async () => {
        throw new Error('InvalidPart');
    };
    const parts = [{ partNumber: 1, etag: 'its own' }];
    await expect(
        server.completeUpload(owner.userId, area.workspaceId, upload.id, parts),
    ).rejects.toThrow('InvalidPart');
    await db.$client.query(
        `update drive_uploads set completing_at = now() - interval '61 minutes' where id = $1`,
        [upload.id],
    );
    // As long as the part that was sent, so only the device's list would tell.
    const primary = {
        listParts: async () => [{ partNumber: 1, etag: 'another', size: Number(MiB) }],
        completeMultipart: async () => ({ size: Number(MiB) }),
        head: async () => null,
        abortMultipart: async () => {},
    } as unknown as ObjectStore;
    expect(await finishUploads({ primary })).toMatchObject({
        finished: 0,
        letGo: 1,
        incomplete: 1,
    });
    const { children } = await server.listChildren(owner.userId, area.workspaceId, top.id);
    expect(children).toEqual([]);
    expect(await files()).toBe(1);
    expect((await driveRepository.getStorage(area.workspaceId))!.reserved).toBe(0n);
});

/*
 * What a member may not delete for good they may not move out of the family's folder. The released apps go by this very
 * answer: with a word in `data.move` they show the sentence, try no more and keep the folder the file is in.
 */
test('a file that isn’t the mover’s alone stays in the family’s folder: told beforehand, at begin and at the end', async () => {
    const friend = await member();
    const { areaIds, groupId } = await createTestFamily({
        organizerId: owner.userId,
        members: [{ userId: guest.userId }, { userId: friend.userId }],
    });
    const area = areaIds[0]!;
    const inArea = (person: Account) => ({ ...person, workspaceId: area });
    await holdOwnWorkspace(guest);
    for (const person of [owner, guest, friend]) await holdOwnWorkspace(inArea(person));
    const top = await root(inArea(owner));
    const hers = await file(inArea(friend), top);
    const his = await file(inArea(guest), top);

    const asked = [hers.id, his.id];
    const stays = async (by: Account, ids = asked) =>
        (await server.checkMoveOut(by.userId, area, ids)).stays;
    expect(await stays(guest)).toEqual([hers.id]);
    expect(await stays(owner)).toEqual([]);
    await expect(stays(await member())).rejects.toMatchObject({ code: 'not-found', status: 404 });
    const tooMany = Array.from({ length: MAX_MOVE_OUT_CHECK + 1 }, () => randomUUID());
    await expect(stays(guest, tooMany)).rejects.toMatchObject({ code: 'invalid' });

    const into = new Map([
        [guest, await root(guest)],
        [owner, project],
    ]);
    const move = async (by: Account, item: typeof hers) =>
        server.beginUpload(by.userId, by.workspaceId, {
            ...(await uploadInput(by, by, into.get(by)!)),
            moveOf: {
                workspaceId: area,
                nodeId: item.id,
                versionId: item.currentVersionId!,
                changeSeq: item.changeSeq!,
            },
        });
    const refusal = {
        code: 'stale',
        status: 409,
        message: 'Only a family manager can move this out. Copy it, then move the copy.',
        data: { move: 'manager' },
    };
    await expect(move(guest, hers)).rejects.toMatchObject(refusal);
    expect(store.dropped).toHaveLength(1);
    await move(guest, his);

    // A manager when it began, and no longer.
    const { upload } = await move(owner, hers);
    await setTestMember({ groupId, userId: owner.userId, state: 'active', roles: [] });
    await setTestMember({ groupId, userId: guest.userId, state: 'active', roles: ['members'] });
    const parts = [{ partNumber: 1, etag: 'e' }];
    await expect(
        server.completeUpload(owner.userId, owner.workspaceId, upload.id, parts),
    ).rejects.toMatchObject(refusal);
    expect(await storage()).toEqual(NOTHING);
    const { children } = await server.listChildren(owner.userId, area, top.id);
    expect(children.map(({ id }) => id).sort()).toEqual([...asked].sort());
});

/*
 * A move out of My files into a family folder names its source as the mover's device listed it.
 * The client reads this very answer (`stale`, `data.move`): it ends the move in these words
 * instead of looking the folder it goes to up again.
 */
test('a move whose file was renamed since it was listed is refused before anything is copied', async () => {
    const { areaIds } = await createTestFamily({ organizerId: owner.userId });
    // The family folder, as a workspace the owner holds.
    const area = { ...owner, workspaceId: areaIds[0]! };
    await holdOwnWorkspace(area);
    const top = await root(area);
    const source = await file(owner, project);
    const move = async (changeSeq?: number) =>
        server.beginUpload(owner.userId, area.workspaceId, {
            ...(await uploadInput(owner, area, top)),
            moveOf: {
                workspaceId: owner.workspaceId,
                nodeId: source.id,
                versionId: source.currentVersionId!,
                changeSeq,
            },
        });
    const renamed = await signed.renameNode({
        workspaceId: owner.workspaceId,
        userId: owner.userId,
        nodeId: source.id,
        metadataVersion: source.metadataVersion,
        keyEpoch: source.keyEpoch,
        metadataEnvelope: randomBytes(100),
    });
    if (renamed.status !== 'ok') throw new Error(renamed.status);
    await expect(move(source.changeSeq!)).rejects.toMatchObject({
        code: 'stale',
        status: 409,
        message:
            'This file changed while it was being moved, so it stayed where it was. Nothing was copied.',
        data: { move: true },
    });
    expect(store.dropped).toHaveLength(1);
    expect((await driveRepository.getStorage(area.workspaceId))!.reserved).toBe(0n);
    // Listed again, it goes: but a new version of the file is on its way, which the move would
    // throw away. Said apart (`data.move`), since the same move goes through once that has ended.
    const going = await move(renamed.node.changeSeq!);
    const version = await signed.beginUpload({
        workspaceId: owner.workspaceId,
        userId: owner.userId,
        node: {
            existing: true,
            id: source.id,
            keyEpoch: source.keyEpoch,
            expectedVersionId: source.currentVersionId,
        },
        version: { id: randomUUID(), contentKeyEnvelope: randomBytes(84) },
        object: {
            id: randomUUID(),
            objectKey: `ws/${owner.workspaceId}/busy`,
            contentSuite: 3,
            chunkSize: Number(8n * MiB),
            chunkCount: 1,
            contentNonce: randomBytes(16),
            ciphertextSize: MiB,
        },
        multipartId: 'busy',
        expiresAt: new Date(Date.now() + 3600_000),
    });
    expect(version.status).toBe('ok');
    await expect(
        server.completeUpload(owner.userId, area.workspaceId, going.upload.id, [
            { partNumber: 1, etag: 'e' },
        ]),
    ).rejects.toMatchObject({
        code: 'stale',
        status: 409,
        message: 'This file is still uploading, so it wasn’t moved. Try again soon.',
        data: { move: 'busy' },
    });
});
