import { randomBytes, randomUUID } from 'node:crypto';
import { CREATED_METADATA_VERSION, madeWith, nothingMade } from '@hushos/crypto/made';
import { and, eq, isNotNull, isNull } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, test } from 'vitest';
import {
    closeDatabase,
    createTestAccount,
    createTestFamily,
    createTestIdentity,
    holdOwnWorkspace,
    resetDatabase,
    setTestMember,
    unchecked,
} from '../test/helpers';
import { account, driveOf, holdKey, rowOf, type Account, type Item } from '../test/kept-device';
import * as signed from '../test/signed';
import { sending } from '../test/uploads-v4';
import { onSigningVersion3 } from '../test/writing';
import { db } from './client';
import { mayDelete } from './deletes';
import * as drive from './drive';
import * as rotations from './rotations';
import { driveNodes, driveUploads, fileVersions } from './schema';
import { takeUnfinished } from './unfinished-uploads';

/*
 * Who may delete for good (deletes.ts): the owner of a drive or a family's manager anything, anyone
 * else only what is theirs alone. Maya manages the family; Ben and Cleo don't.
 */

let maya: Account;
let ben: Account;
let cleo: Account;
let family: { groupId: string; areaIds: string[] };
let folder: ReturnType<typeof driveOf>;
let top: Item;

beforeEach(async () => {
    await resetDatabase();
    [maya, ben, cleo] = [await account(), await account(), await account()];
    family = await createTestFamily({
        organizerId: maya.userId,
        members: [{ userId: ben.userId }, { userId: cleo.userId }],
        areas: 2,
    });
    const area = family.areaIds[0]!;
    for (const person of [maya, ben, cleo]) await holdKey(area, person.userId);
    folder = driveOf(area, maya.userId);
    top = await folder.root();
});
afterAll(closeDatabase);

const saveOver = async (item: Item, by: Account, where = folder) =>
    (await where.upload({ onto: item }, by.userId)).finish();
async function trash(...items: Item[]) {
    for (const item of items) {
        const done = await drive.trashNode({
            workspaceId: folder.workspaceId,
            nodeId: item.id,
            writer: maya.userId,
        });
        if (done.status !== 'ok') throw new Error(done.status);
    }
}
const purge = async (item: Item, by: Account) =>
    (
        await drive.purgeNode({
            workspaceId: folder.workspaceId,
            nodeId: item.id,
            writer: by.userId,
        })
    ).status;
async function purgeMany(items: Item[], by: Account) {
    const outcomes = await drive.purgeNodes({
        workspaceId: folder.workspaceId,
        nodeIds: items.map((item) => item.id),
        writer: by.userId,
    });
    return outcomes.map((one) => (one.status === 'refused' ? one.reason : one.status));
}
const gone = async (item: Item) => (await rowOf(item.id)).purgedAt !== null;
const versionsOf = async (item: Item) =>
    db
        .select()
        .from(fileVersions)
        .where(and(eq(fileVersions.nodeId, item.id), isNull(fileVersions.purgedAt)))
        .orderBy(fileVersions.readyAt);
const earlierOf = async (item: Item) => {
    const { currentVersionId } = await rowOf(item.id);
    return (await versionsOf(item)).find((version) => version.id !== currentVersionId)!;
};
/* What each person is told they may delete in the family's Trash. */
async function told(by: Account) {
    const { items } = await drive.listTrash({
        workspaceId: folder.workspaceId,
        asking: by.userId,
    });
    return new Set(items.filter((item) => item.mayDelete).map((item) => item.node.id));
}

describe('a family folder’s Trash', () => {
    test('a member deletes for good what is theirs, one or several, and never someone else’s', async () => {
        const his = await folder.file(top, 'his', ben.userId);
        const alsoHis = await folder.file(top, 'also his', ben.userId);
        const hers = await folder.file(top, 'hers', cleo.userId);
        const mothers = await folder.file(top, 'mothers', maya.userId);
        await trash(his, alsoHis, hers, mothers);
        expect(await told(ben)).toEqual(new Set([his.id, alsoHis.id]));

        expect(await purge(hers, ben)).toBe('forbidden');
        expect(await purgeMany([alsoHis, hers, mothers], ben)).toEqual([
            'purged',
            'forbidden',
            'forbidden',
        ]);
        expect(await purge(his, ben)).toBe('ok');
        expect(await gone(hers)).toBe(false);
        expect(await gone(mothers)).toBe(false);
        // Still whole: its version and the space it takes.
        expect(await versionsOf(hers)).toHaveLength(1);
    });

    test('a manager deletes anything, and stops being able to once they no longer manage', async () => {
        const [one, two] = [
            await folder.file(top, 'one', ben.userId),
            await folder.file(top, 'two', ben.userId),
        ];
        await trash(one, two);
        expect(await told(maya)).toEqual(new Set([one.id, two.id]));
        expect(await purge(one, maya)).toBe('ok');
        await setTestMember({ groupId: family.groupId, userId: ben.userId, state: 'active' });
        await setTestMember({
            groupId: family.groupId,
            userId: maya.userId,
            state: 'active',
            roles: ['billing'],
        });
        expect(await purge(two, maya)).toBe('forbidden');
        expect(await gone(two)).toBe(false);
    });

    test('a member’s own file that someone else saved over stays, until every version of it is theirs again', async () => {
        const doc = await folder.file(top, 'doc', ben.userId);
        await saveOver(doc, cleo);
        await trash(doc);
        expect(await purge(doc, ben)).toBe('forbidden');
        await drive.restoreNode({ workspaceId: folder.workspaceId, nodeId: doc.id });
        // Ben's save leaves Cleo's as the earlier version; his next one pushes it out.
        await saveOver(doc, ben);
        await trash(doc);
        expect(await purge(doc, ben)).toBe('forbidden');
        await drive.restoreNode({ workspaceId: folder.workspaceId, nodeId: doc.id });
        await saveOver(doc, ben);
        await trash(doc);
        expect(await purge(doc, ben)).toBe('ok');
    });

    test('a member’s own folder stays while anything of someone else’s is in it, however deep or already in the Trash', async () => {
        const outer = await folder.folder(top, 'outer', ben.userId);
        const inner = await folder.folder(outer, 'inner', ben.userId);
        await folder.file(inner, 'his', ben.userId);
        const hers = await folder.file(inner, 'hers', cleo.userId);
        const empty = await folder.folder(top, 'empty', ben.userId);
        await trash(outer, empty);
        expect(await told(ben)).toEqual(new Set([empty.id]));
        expect(await purgeMany([outer, empty], ben)).toEqual(['forbidden', 'purged']);

        // Hers in the Trash on its own, and then the folder: hers would go with the folder.
        await drive.restoreNode({ workspaceId: folder.workspaceId, nodeId: outer.id });
        await trash(hers, outer);
        expect(await purge(outer, ben)).toBe('forbidden');
        // Once hers is gone for good, all that is left is his.
        expect(await purge(hers, cleo)).toBe('ok');
        expect(await purge(outer, ben)).toBe('ok');
    });

    test('of a folder that stays and his own file in it, both in the Trash, the file goes', async () => {
        const box = await folder.folder(top, 'box', cleo.userId);
        const his = await folder.file(box, 'his', ben.userId);
        await trash(his, box);
        expect(await purgeMany([box, his], ben)).toEqual(['forbidden', 'purged']);
        expect(await gone(box)).toBe(false);
    });

    test('a clean-up keeps his folder whole once someone else added to it, his own file from it too', async () => {
        const box = await folder.folder(top, 'box', ben.userId);
        const his = await folder.file(box, 'his', ben.userId);
        await folder.file(box, 'hers', cleo.userId);
        await trash(his, box);
        const madeAs = async (item: Item, parent: Item) => {
            const row = await rowOf(item.id);
            const made = madeWith(nothingMade(), {
                id: item.id,
                parentId: parent.id,
                metadataVersion: CREATED_METADATA_VERSION,
                versionId: row.currentVersionId,
            });
            return [item.id, { ...made, trashedAt: row.trashedAt! }] as const;
        };
        // The file alone is still exactly what he made, and his: only the folder around it changed.
        const outcomes = await drive.purgeNodes({
            workspaceId: folder.workspaceId,
            nodeIds: [box.id, his.id],
            made: new Map([await madeAs(box, top), await madeAs(his, box)]),
            writer: ben.userId,
        });
        expect(outcomes).toEqual([
            { id: box.id, status: 'refused', reason: 'forbidden' },
            { id: his.id, status: 'refused', reason: 'changed' },
        ]);
        expect(await gone(his)).toBe(false);
    });

    test('a clean-up naming someone else’s file exactly as it is deletes nothing', async () => {
        const hers = await folder.file(top, 'hers', cleo.userId);
        await trash(hers);
        const row = await rowOf(hers.id);
        const made = madeWith(nothingMade(), {
            id: hers.id,
            parentId: top.id,
            metadataVersion: CREATED_METADATA_VERSION,
            versionId: row.currentVersionId!,
        });
        const [outcome] = await drive.purgeNodes({
            workspaceId: folder.workspaceId,
            nodeIds: [hers.id],
            made: new Map([[hers.id, { ...made, trashedAt: row.trashedAt! }]]),
            writer: ben.userId,
        });
        expect(outcome).toEqual({ id: hers.id, status: 'refused', reason: 'forbidden' });

        // Nor as a copy never shared, which would skip the Trash: it goes there instead.
        const other = await folder.file(top, 'other', cleo.userId);
        const removed = await drive.removeUnsharedCopy({
            workspaceId: folder.workspaceId,
            nodeId: other.id,
            versionId: (await rowOf(other.id)).currentVersionId!,
            parentId: top.id,
            metadataVersion: CREATED_METADATA_VERSION,
            writer: ben.userId,
        });
        expect(removed.status).toBe('trashed');
        expect(await gone(other)).toBe(false);
    });

    describe('moved out of a family folder', () => {
        let other: ReturnType<typeof driveOf>;
        let there: Item;
        beforeEach(async () => {
            for (const person of [maya, ben]) await holdKey(family.areaIds[1]!, person.userId);
            other = driveOf(family.areaIds[1]!, maya.userId);
            there = await other.root();
        });
        const mayaManages = async (roles: ['members'] | []) =>
            setTestMember({
                groupId: family.groupId,
                userId: maya.userId,
                state: 'active',
                roles,
            });
        const moveOf = async (file: Item) => ({
            workspaceId: folder.workspaceId,
            nodeId: file.id,
            versionId: (await rowOf(file.id)).currentVersionId!,
        });
        const inIt = async (into: Item) =>
            db.$count(
                driveNodes,
                and(eq(driveNodes.parentId, into.id), isNull(driveNodes.purgedAt)),
            );
        const reserved = async (workspaceId: string) =>
            (await drive.getStorage(workspaceId))!.reserved;
        const notTheirs = { status: 'move-not-theirs', released: true };
        /* The copy is let go of, its room given back, and the file is where it was with both its versions. */
        async function stayed(file: Item, to = { workspaceId: other.workspaceId, folder: there }) {
            expect(await inIt(to.folder)).toBe(0);
            expect(await reserved(to.workspaceId)).toBe(0n);
            expect(await rowOf(file.id)).toMatchObject({ purgedAt: null, trashedAt: null });
            expect(await versionsOf(file)).toHaveLength(2);
        }
        const cleosFile = async () => saveOver(await folder.file(top, 'hers', cleo.userId), cleo);

        test.each(['another family folder', 'their own files'])(
            'into %s a member takes only what is theirs alone, and a manager anything',
            async (to) => {
                await holdOwnWorkspace(ben);
                await holdOwnWorkspace(maya);
                const into = async (by: Account) => {
                    if (to === 'another family folder') return { drive: other, folder: there };
                    const own = driveOf(by.workspaceId, by.userId);
                    return { drive: own, folder: await own.root() };
                };
                const his = await saveOver(await folder.file(top, 'his', ben.userId), ben);
                const savedOver = await saveOver(await folder.file(top, 'both', ben.userId), cleo);
                const unknown = await saveOver(await folder.file(top, 'old', ben.userId), ben);
                await db
                    .update(fileVersions)
                    .set({ writtenBy: null })
                    .where(eq(fileVersions.id, (await earlierOf(unknown)).id));
                const hers = await cleosFile();

                const bens = await into(ben);
                const move = async (file: Item, where: typeof bens, by: Account) =>
                    where.drive.upload(
                        { into: where.folder, moveOf: await moveOf(file) },
                        by.userId,
                    );
                for (const file of [hers, savedOver, unknown]) {
                    await expect(move(file, bens, ben)).rejects.toThrow('move-not-theirs');
                    await stayed(file, {
                        workspaceId: bens.drive.workspaceId,
                        folder: bens.folder,
                    });
                }
                expect(await db.$count(driveUploads, isNotNull(driveUploads.moveNodeId))).toBe(0);

                const moved = await move(his, bens, ben);
                await moved.finish();
                expect(await gone(his)).toBe(true);
                // And it is still his to delete.
                const copy = { workspaceId: bens.drive.workspaceId, nodeId: moved.item.id };
                await drive.trashNode(copy);
                expect(await drive.purgeNode({ ...copy, writer: ben.userId })).toMatchObject({
                    status: 'ok',
                });

                const mayas = await into(maya);
                for (const file of [hers, savedOver, unknown]) {
                    await (await move(file, mayas, maya)).finish();
                    expect(await gone(file)).toBe(true);
                }
            },
        );

        /* How each way of ending a move ends this one. */
        const route = async (id: string) => {
            await drive.startCompleting(other.workspaceId, id);
            return drive.finishCompleting(other.workspaceId, id, 1_048_576n, maya.userId);
        };
        const worker = async (id: string, size = 1_048_576n) => {
            await drive.startCompleting(other.workspaceId, id);
            await db
                .update(driveUploads)
                .set({ completingAt: new Date(Date.now() - 2 * 3600_000) })
                .where(eq(driveUploads.id, id));
            const attempt = await takeUnfinished(id);
            if (!attempt) throw new Error('not the worker’s to finish');
            return drive.finishCompleting(other.workspaceId, id, size, undefined, attempt);
        };
        // Landing after a conflict, as another file beside it.
        const attach = async (id: string) => {
            await drive.startCompleting(other.workspaceId, id);
            await db
                .update(driveUploads)
                .set({ status: 'conflicted' })
                .where(eq(driveUploads.id, id));
            return signed.attachUpload(other.workspaceId, id, {
                userId: maya.userId,
                contentKeyEnvelope: randomBytes(72),
                mode: 'sibling',
                node: {
                    id: randomUUID(),
                    parentId: there.id,
                    keyEpoch: (await drive.allocateKeyEpochs(other.workspaceId, 1))!.from,
                    parentKeyEpoch: there.epoch,
                    keyEnvelope: randomBytes(72),
                    metadataEnvelope: randomBytes(100),
                },
            });
        };

        test.each([
            ['its device', route],
            ['the worker', worker],
            ['a device after a conflict', attach],
        ])(
            'a manager who stops managing while a move is under way moves nothing, ended by %s',
            async (_who, end) => {
                const file = await cleosFile();
                const begin = async () =>
                    (await other.upload({ into: there, moveOf: await moveOf(file) })).uploadId;
                const first = await begin();
                await mayaManages([]);
                expect(await end(first)).toMatchObject({ status: 'move-not-theirs' });
                await stayed(file);

                // The same move goes through for a manager.
                await mayaManages(['members']);
                expect(await end(await begin())).toMatchObject({ status: 'published' });
                expect(await gone(file)).toBe(true);
            },
        );

        test('nor one signed over all of its bytes, which the worker ends by itself', async () => {
            const file = await cleosFile();
            await onSigningVersion3(maya.userId);
            const copy = await sending(
                other.workspaceId,
                maya.userId,
                { into: there },
                { moveOf: await moveOf(file) },
            );
            const begun = await copy.begin([1], { with: 'signature' });
            if (begun.status !== 'ok') throw new Error(begun.status);
            // The store compared its parts: only such a move is the worker's.
            await db
                .update(driveUploads)
                .set({ partCheck: 'sha256-checksum' })
                .where(eq(driveUploads.id, begun.uploadId));
            await mayaManages([]);
            expect(await worker(begun.uploadId, copy.size)).toEqual(notTheirs);
            await stayed(file);
        });

        test('a member’s move that began before this was asked is asked as it ends', async () => {
            const file = await cleosFile();
            const { changeSeq } = await rowOf(file.id);
            const source = await moveOf(file);
            const { uploadId } = await other.upload({ into: there }, ben.userId);
            await db
                .update(driveUploads)
                .set({
                    moveWorkspaceId: source.workspaceId,
                    moveNodeId: source.nodeId,
                    moveVersionId: source.versionId,
                    moveChangeSeq: changeSeq,
                    moveFreedBytes: 2n * 1_048_576n,
                    moveBy: ben.userId,
                })
                .where(eq(driveUploads.id, uploadId));
            await drive.startCompleting(other.workspaceId, uploadId);
            expect(
                await drive.finishCompleting(other.workspaceId, uploadId, 1_048_576n, ben.userId),
            ).toEqual(notTheirs);
            await stayed(file);
        });

        test('somebody else’s save still on its way only makes a member’s move wait', async () => {
            const his = await saveOver(await folder.file(top, 'his', ben.userId), ben);
            const move = async () =>
                other.upload({ into: there, moveOf: await moveOf(his) }, ben.userId);
            const end = async (id: string) => {
                await drive.startCompleting(other.workspaceId, id);
                return drive.finishCompleting(other.workspaceId, id, 1_048_576n, ben.userId);
            };
            const save = await folder.upload({ onto: his }, cleo.userId);
            expect(await end((await move()).uploadId)).toEqual({
                status: 'move-busy',
                released: true,
            });
            expect(await gone(his)).toBe(false);
            const begun = await move();
            await drive.abortUpload(folder.workspaceId, save.uploadId, { by: cleo.userId });
            expect(await end(begun.uploadId)).toMatchObject({ status: 'published' });
            expect(await gone(his)).toBe(true);
        });

        test('a copy a member makes of it there is theirs to move, and the file stays', async () => {
            const file = await cleosFile();
            const copy = { ...file, id: randomUUID() };
            const made = await signed.copyFile({
                workspaceId: folder.workspaceId,
                userId: ben.userId,
                sourceNodeId: file.id,
                sourceVersionId: (await rowOf(file.id)).currentVersionId!,
                node: {
                    id: copy.id,
                    parentId: top.id,
                    envelopes: {
                        keyEpoch: (await drive.allocateKeyEpochs(folder.workspaceId, 1))!.from,
                        parentKeyEpoch: top.epoch,
                        keyEnvelope: randomBytes(72),
                        metadataEnvelope: randomBytes(100),
                    },
                },
                version: { id: randomUUID(), contentKeyEnvelope: randomBytes(84) },
            });
            expect(made.status).toBe('ok');
            await (
                await other.upload({ into: there, moveOf: await moveOf(copy) }, ben.userId)
            ).finish();
            expect(await gone(copy)).toBe(true);
            expect(await gone(file)).toBe(false);
            expect(await versionsOf(file)).toHaveLength(2);
        });
    });

    test('what is too big to look through is left to a manager', async () => {
        const box = await folder.folder(top, 'box', ben.userId);
        for (const name of ['a', 'b', 'c']) await folder.file(box, name, ben.userId);
        const small = await folder.folder(top, 'small', ben.userId);
        const loose = await folder.file(top, 'loose', ben.userId);
        const asked = [box.id, small.id, loose.id];
        const ask = (most: number) =>
            db.transaction((tx) => mayDelete(tx, folder.workspaceId, ben.userId, asked, most));
        expect(await ask(6)).toEqual(new Set(asked));
        // Past the limit no folder still being looked through counts as his; a file was settled.
        expect(await ask(5)).toEqual(new Set([loose.id]));
    });

    test('the 30-day sweep asks nobody', async () => {
        const hers = await folder.file(top, 'hers', cleo.userId);
        await trash(hers);
        await db
            .update(driveNodes)
            .set({ trashedAt: new Date(Date.now() - 31 * 86_400_000) })
            .where(eq(driveNodes.id, hers.id));
        expect(await drive.purgeExpiredTrash(30)).toBe(1);
        expect(await gone(hers)).toBe(true);
    });
});

describe('earlier versions', () => {
    const discard = async (version: string, by: Account, where = folder) =>
        drive.discardVersion(where.workspaceId, version, by.userId);
    /* The versions a person is told they may delete. */
    const mine = async (item: Item, by: Account, where = folder) =>
        (await drive.listVersions(where.workspaceId, item.id, by.userId))!.versions
            .filter((version) => version.mayDelete && version.supersededAt)
            .map((version) => version.id);

    test('a member who saves over a file can’t delete what they saved over; who wrote it, and a manager, can', async () => {
        const doc = await folder.file(top, 'doc', cleo.userId);
        await saveOver(doc, ben);
        const hers = await earlierOf(doc);
        expect(await mine(doc, ben)).toEqual([]);
        expect(await discard(hers.id, ben)).toEqual({ status: 'forbidden', family: true });
        expect((await versionsOf(doc)).map((version) => version.id)).toContain(hers.id);

        expect(await mine(doc, cleo)).toEqual([hers.id]);
        expect(await discard(hers.id, cleo)).toEqual({ status: 'ok' });

        await saveOver(doc, cleo);
        const his = await earlierOf(doc);
        expect(await mine(doc, maya)).toEqual([his.id]);
        expect(await discard(his.id, maya)).toEqual({ status: 'ok' });
    });

    test('a key change by a member makes nobody else’s version theirs', async () => {
        const doc = await folder.file(top, 'doc', cleo.userId);
        await saveOver(doc, maya);
        const hers = await earlierOf(doc);
        // Ben's device seals the file again, both versions, as after a share of it ends.
        const started = await rotations.startRotation({
            workspaceId: folder.workspaceId,
            nodeId: doc.id,
            startedBy: ben.userId,
        });
        if (started.status !== 'ok') throw new Error(started.status);
        const row = await rowOf(doc.id);
        const outcomes = await signed.rotateNodes({
            workspaceId: folder.workspaceId,
            rootId: doc.id,
            targetEpoch: started.rotation.targetEpoch,
            userId: ben.userId,
            nodes: [
                {
                    id: doc.id,
                    changeSeq: row.changeSeq!,
                    parentKeyEpoch: row.parentKeyEpoch,
                    keyEnvelope: randomBytes(72),
                    rotated: {
                        metadataEnvelope: randomBytes(100),
                        versions: (await versionsOf(doc)).map((version) => ({
                            id: version.id,
                            contentKeyEnvelope: randomBytes(84),
                        })),
                        shares: [],
                        links: [],
                        unsealableLinks: [],
                    },
                },
            ],
        });
        expect(outcomes).toEqual([{ id: doc.id, status: 'ok' }]);
        expect((await earlierOf(doc)).signerId).toBe(ben.userId);

        expect((await discard(hers.id, ben)).status).toBe('forbidden');
        expect(await mine(doc, ben)).toEqual([]);
        // Nor when nothing in the version's signatures names her any more: two key changes that each
        // drop what they were to keep leave Ben in both.
        await db
            .update(fileVersions)
            .set({
                originEnvelope: null,
                originKeyEnvelope: null,
                originSignerId: null,
                originSignature: null,
                rekeySignature: null,
                signature: unchecked(randomBytes(64)),
                droppedSignerId: ben.userId,
                originDroppedBy: ben.userId,
            })
            .where(eq(fileVersions.id, hers.id));
        expect((await discard(hers.id, ben)).status).toBe('forbidden');
        expect((await discard(hers.id, cleo)).status).toBe('ok');
    });

    test('a version from before writers were noted is left to a manager, whoever signed it', async () => {
        const doc = await folder.file(top, 'doc', ben.userId);
        await saveOver(doc, ben);
        const old = await earlierOf(doc);
        await db.update(fileVersions).set({ writtenBy: null }).where(eq(fileVersions.id, old.id));
        expect(await mine(doc, ben)).toEqual([]);
        expect((await discard(old.id, ben)).status).toBe('forbidden');
        await trash(doc);
        expect(await told(ben)).toEqual(new Set());
        expect(await purge(doc, ben)).toBe('forbidden');
        await drive.restoreNode({ workspaceId: folder.workspaceId, nodeId: doc.id });
        expect((await discard(old.id, maya)).status).toBe('ok');
    });

    test('an editor of a shared file can’t delete the owner’s version, and can their own', async () => {
        await holdKey(maya.workspaceId, maya.userId);
        const own = driveOf(maya.workspaceId, maya.userId);
        const doc = await own.file(await own.root(), 'doc');
        const guest = await createTestAccount();
        await createTestIdentity(guest.userId);
        const shared = await drive.createShare({
            workspaceId: own.workspaceId,
            nodeId: doc.id,
            granterUserId: maya.userId,
            granteeUserId: guest.userId,
            role: 'editor',
            keyEpoch: doc.epoch,
            shareEnvelope: randomBytes(drive.SHARE_ENVELOPE_BYTES),
        });
        if (shared.status !== 'ok') throw new Error(shared.status);

        await saveOver(doc, guest, own);
        const owners = await earlierOf(doc);
        expect(await mine(doc, guest, own)).toEqual([]);
        expect(await discard(owners.id, guest, own)).toEqual({
            status: 'forbidden',
            family: false,
        });
        await saveOver(doc, maya, own);
        const guests = await earlierOf(doc);
        expect(await mine(doc, guest, own)).toEqual([guests.id]);
        expect(await discard(guests.id, guest, own)).toEqual({ status: 'ok' });

        // The owner may delete any, an editor's too.
        await saveOver(doc, guest, own);
        await saveOver(doc, maya, own);
        expect((await discard((await earlierOf(doc)).id, maya, own)).status).toBe('ok');
    });
});
