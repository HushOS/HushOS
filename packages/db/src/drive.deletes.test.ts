import { randomBytes } from 'node:crypto';
import { CREATED_METADATA_VERSION, madeWith, nothingMade } from '@hushos/crypto/made';
import { and, eq, isNull } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, test } from 'vitest';
import {
    closeDatabase,
    createTestAccount,
    createTestFamily,
    createTestIdentity,
    resetDatabase,
    setTestMember,
} from '../test/helpers';
import { account, driveOf, holdKey, rowOf, type Account, type Item } from '../test/kept-device';
import * as signed from '../test/signed';
import { db } from './client';
import { mayDelete } from './deletes';
import * as drive from './drive';
import * as rotations from './rotations';
import { driveNodes, fileVersions } from './schema';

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

    test('moving someone else’s file between family folders doesn’t make it theirs to delete', async () => {
        for (const person of [maya, ben]) await holdKey(family.areaIds[1]!, person.userId);
        const other = driveOf(family.areaIds[1]!, maya.userId);
        const there = await other.root();
        const move = async (file: Item) => {
            const moved = await other.upload(
                {
                    into: there,
                    moveOf: {
                        workspaceId: folder.workspaceId,
                        nodeId: file.id,
                        versionId: (await rowOf(file.id)).currentVersionId!,
                    },
                },
                ben.userId,
            );
            await moved.finish();
            expect(await gone(file)).toBe(true);
            await drive.trashNode({ workspaceId: other.workspaceId, nodeId: moved.item.id });
            return (
                await drive.purgeNode({
                    workspaceId: other.workspaceId,
                    nodeId: moved.item.id,
                    writer: ben.userId,
                })
            ).status;
        };
        expect(await move(await folder.file(top, 'hers', cleo.userId))).toBe('forbidden');
        expect(await move(await folder.file(top, 'his', ben.userId))).toBe('ok');
    });

    test('what is too big to look through is left to a manager', async () => {
        const box = await folder.folder(top, 'box', ben.userId);
        for (const name of ['a', 'b', 'c']) await folder.file(box, name, ben.userId);
        const small = await folder.folder(top, 'small', ben.userId);
        const ask = (most: number) =>
            db.transaction((tx) =>
                mayDelete(tx, folder.workspaceId, ben.userId, [box.id, small.id], most),
            );
        expect(await ask(5)).toEqual(new Set([box.id, small.id]));
        // Past the limit nothing still being looked through counts as his.
        expect(await ask(4)).toEqual(new Set());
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
                signature: randomBytes(64),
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
        await db
            .update(fileVersions)
            .set({ writtenBy: null })
            .where(eq(fileVersions.id, old.id));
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
