import { randomUUID } from 'node:crypto';
import { and, eq, inArray, isNotNull, sql } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, test, vi } from 'vitest';
import {
    behindRow,
    closeDatabase,
    createTestAccount,
    createTestFamily,
    createTestIdentity,
    holdOwnWorkspace,
    resetDatabase,
    statements,
} from '../test/helpers';
import { change, entriesOf, older, versionsOf } from '../test/history-device';
import {
    account,
    driveOf,
    garbage,
    holdKey,
    partsOf,
    rowOf,
    type Account,
    type Item,
} from '../test/kept-device';
import { db } from './client';
import * as drive from './drive';
import {
    driveObjectDeletions,
    driveObjects,
    driveReplacedParts,
    fileVersions,
    groupHolds,
} from './schema';

/*
 * A file's earlier versions deleted, however many there are (purgeVersions, discardHistory): what goes, what it
 * gives back and whose it is. Bytes are asked of the drive's own count and of the nightly check.
 */
let owner: Account;
let own: ReturnType<typeof driveOf>;
let root: Item;

beforeEach(async () => {
    await resetDatabase();
    owner = await account();
    await holdOwnWorkspace(owner);
    own = driveOf(owner.workspaceId, owner.userId);
    root = await own.root();
});
afterAll(closeDatabase);

const SIZE = 1_048_576n;
const used = async (drives = own) => (await drive.getStorage(drives.workspaceId))!.used;
const readyOf = async (item: Item) =>
    (await versionsOf(item.id)).filter((version) => version.status === 'ready');
const idsOf = async (item: Item) => (await readyOf(item)).map((version) => version.id).sort();
const currentOf = async (item: Item) => (await rowOf(item.id)).currentVersionId!;
const queued = async (objectIds: string[]) =>
    (
        await db
            .select({ id: driveObjectDeletions.objectId })
            .from(driveObjectDeletions)
            .where(inArray(driveObjectDeletions.objectId, objectIds))
    ).map((row) => row.id);
/* A file with this many earlier versions, by its owner unless said. */
async function withEarlier(count: number, drives = own, into = root, by = drives.owner) {
    const item = await drives.file(into, 'file', by);
    const past: Awaited<ReturnType<typeof older>>[] = [];
    for (let i = 0; i < count; i++) past.push(await older(drives, item, by));
    return { item, past };
}
const save = async (item: Item, by = owner.userId, drives = own) =>
    (await drives.upload({ onto: item }, by)).finish();
/* The file's earlier version `past` as a present one restored from it is: a second version of the same bytes. */
async function twinOf(past: { id: string }) {
    const [row] = await db.select().from(fileVersions).where(eq(fileVersions.id, past.id));
    const id = randomUUID();
    await db.insert(fileVersions).values({ ...row!, id });
    return { id, objectId: row!.objectId! };
}
const age = (item: Item, days: number) =>
    db
        .update(fileVersions)
        .set({ supersededAt: sql`now() - make_interval(days => ${days})` })
        .where(and(eq(fileVersions.nodeId, item.id), isNotNull(fileVersions.supersededAt)));
/* What somebody who looks at the file's versions names when they delete them all. */
async function look(item: Item, drives = own, userId = drives.owner) {
    const asked = { workspaceId: drives.workspaceId, nodeId: item.id, userId };
    const page = await drive.listHistory({ ...asked, after: null, pastKeys: true });
    return { whileCurrent: page!.currentVersionId!, versionChanges: page!.versionChanges! };
}
const discardAll = async (
    item: Item,
    by: string,
    drives = own,
    looked?: Awaited<ReturnType<typeof look>>,
) =>
    drive.discardHistory({
        workspaceId: drives.workspaceId,
        nodeId: item.id,
        writer: by,
        ...(looked ?? (await look(item, drives))),
    });
/* The drive's row, whose lock everything that deletes takes first. */
const driveRow = () => ({
    text: 'select id from workspaces where id = $1 for update',
    values: [own.workspaceId],
});

describe('however many earlier versions a file has, the same statements', () => {
    const ways: Record<string, (item: Item) => Promise<unknown>> = {
        'saved over': (item) => save(item),
        'deleted forever': (item) =>
            drive.purgeNode({
                workspaceId: own.workspaceId,
                nodeId: item.id,
                writer: owner.userId,
            }),
        'its whole history deleted': (item) => discardAll(item, owner.userId),
        'cleaned up by age': () => drive.purgeExpiredSupersededVersions(30),
    };
    for (const [what, work] of Object.entries(ways))
        test(what, async () => {
            const other = await withEarlier(1);
            const counts: number[] = [];
            for (const many of [3, 25]) {
                const { item, past } = await withEarlier(many);
                await age(item, 40);
                if (what === 'deleted forever')
                    await drive.trashNode({ workspaceId: own.workspaceId, nodeId: item.id });
                const objects = (await readyOf(item)).map((version) => version.objectId!);
                counts.push(await statements(() => work(item)));
                const left = await idsOf(item);
                for (const { id } of past) expect(left).not.toContain(id);
                // The version it had stays, as the present one or the one before the save.
                const stays = what === 'deleted forever' ? 0 : 1;
                expect(await queued(objects)).toHaveLength(many + 1 - stays);
                expect(await drive.auditUsage()).toEqual([]);
            }
            expect(counts[1]).toBe(counts[0]);
            expect(await idsOf(other.item)).toHaveLength(2);
        });
});

describe('a file’s whole history deleted', () => {
    test('leaves the present version, gives the rest back, and takes the keys only they were under', async () => {
        const folder = await own.folder(root);
        const { item, past } = await withEarlier(3, own, folder);
        const run = await change(own, folder);
        const above = await run.send(folder, root);
        const sent = await run.send(item, above.now);
        expect([sent.status, await run.finish()]).toEqual(['ok', true]);
        expect(await entriesOf(item.id)).toHaveLength(1);
        const other = await withEarlier(2);
        const before = await used();
        const current = await currentOf(item);

        expect(await discardAll(item, owner.userId)).toEqual({ status: 'ok', discarded: 3 });
        expect(await idsOf(item)).toEqual([current]);
        expect(await entriesOf(item.id)).toEqual([]);
        expect(await used()).toBe(before - 3n * SIZE);
        expect(await drive.auditUsage()).toEqual([]);
        // What went is no longer readable from the row: neither its key nor who signed it.
        const row = (await versionsOf(item.id)).find((version) => version.id === past[0]!.id)!;
        expect(row).toMatchObject({ contentKeyEnvelope: null, signature: null, signerId: null });
        expect(await idsOf(other.item)).toHaveLength(3);
        // And again: there is nothing more to delete.
        expect(await discardAll(item, owner.userId)).toEqual({ status: 'ok', discarded: 0 });
        expect(await used()).toBe(before - 3n * SIZE);
    });

    test('keeps the bytes the present version shares with one, and those of a copy of another', async () => {
        const { item, past } = await withEarlier(3);
        // The present version is the first one restored; another file is a copy of the second.
        const objectOf = async (id: string) =>
            (await versionsOf(item.id)).find((version) => version.id === id)!.objectId!;
        const [restored, copied, alone] = await Promise.all(past.map(({ id }) => objectOf(id)));
        const present = await currentOf(item);
        const own1 = await objectOf(present);
        await db
            .update(fileVersions)
            .set({ objectId: restored! })
            .where(eq(fileVersions.id, present));
        await db.delete(driveObjects).where(eq(driveObjects.id, own1));
        await db.transaction((tx) => drive.adjustStorage(tx, own.workspaceId, -SIZE, 0n));
        const copy = await own.file(root, 'copy');
        const copys = (await readyOf(copy))[0]!;
        await db
            .update(fileVersions)
            .set({ objectId: copied! })
            .where(eq(fileVersions.id, copys.id));
        await db.delete(driveObjects).where(eq(driveObjects.id, copys.objectId!));
        expect(await drive.auditUsage()).toEqual([]);
        expect(await used()).toBe(4n * SIZE);

        expect(await discardAll(item, owner.userId)).toEqual({ status: 'ok', discarded: 3 });
        // Two of the three were this file's alone to pay for; the copy pays for its own.
        expect(await used()).toBe(2n * SIZE);
        expect(await drive.auditUsage()).toEqual([]);
        expect(await queued([restored!, copied!, alone!])).toEqual([alone]);
    });

    test('nothing goes once somebody saved: what was looked at is an earlier version now', async () => {
        const { item } = await withEarlier(2);
        const looked = await look(item);
        await save(item);
        const now = await idsOf(item);
        expect(now).toContain(looked.whileCurrent);
        expect(await discardAll(item, owner.userId, own, looked)).toEqual({
            status: 'moved',
            currentVersionId: await currentOf(item),
        });
        expect(await idsOf(item)).toEqual(now);

        // Nor under one that was to stay and isn't the present one, whatever else the request has right.
        const { versionChanges } = await look(item);
        const { whileCurrent } = looked;
        expect(
            (await discardAll(item, owner.userId, own, { whileCurrent, versionChanges })).status,
        ).toBe('moved');
        expect(await idsOf(item)).toEqual(now);
    });

    test('nor when what was looked at is the present one again: what was saved in between stays', async () => {
        const { item, past } = await withEarlier(2);
        const looked = await look(item);
        const restore = async (id: string) =>
            expect((await drive.restoreVersion(own.workspaceId, id)).status).toBe('ok');
        // By way of the one that was replaced last, too: then the newest earlier one is the same as well.
        await db.insert(driveReplacedParts).values(
            past.map(({ id }) => ({
                workspaceId: own.workspaceId,
                nodeId: item.id,
                kind: 'version' as const,
                versionId: id,
                keyEpoch: item.epoch,
                envelope: garbage(84),
                replacedBy: [owner.userId],
            })),
        );
        const stays = async (saved: string) => {
            const now = await idsOf(item);
            expect(now).toContain(saved);
            expect(await discardAll(item, owner.userId, own, looked)).toEqual({
                status: 'moved',
                currentVersionId: await currentOf(item),
            });
            expect(await idsOf(item)).toEqual(now);
        };
        // The server that takes them is an hour behind the one that took the rest.
        vi.useFakeTimers({ toFake: ['Date'], now: Date.now() - 3_600_000 });
        let saved: string;
        try {
            await save(item);
            saved = await currentOf(item);
            for (const id of [past[1]!.id, looked.whileCurrent]) {
                await restore(id);
                await stays(saved);
            }
            // With the one gone that was replaced last.
            await drive.discardVersion(own.workspaceId, past[1]!.id, owner.userId);
            await stays(saved);
        } finally {
            vi.useRealTimers();
        }
        // Looked at again, it goes with the rest.
        expect(await discardAll(item, owner.userId)).toEqual({ status: 'ok', discarded: 2 });
        expect(await idsOf(item)).toEqual([looked.whileCurrent]);
    });

    test('nor when a server from before this saved and restored in between', async () => {
        const { item, past } = await withEarlier(1);
        const looked = await look(item);
        for (const id of [past[0]!.id, looked.whileCurrent])
            await db.execute(
                sql`update drive_nodes set current_version_id = ${id} where id = ${item.id}`,
            );
        expect((await discardAll(item, owner.userId, own, looked)).status).toBe('moved');
        expect(await idsOf(item)).toHaveLength(2);
    });

    test('a new name, or an earlier version gone already, is no reason to refuse', async () => {
        const { item, past } = await withEarlier(3);
        const looked = await look(item);
        await drive.discardVersion(own.workspaceId, past[2]!.id, owner.userId);
        await db.execute(
            sql`update drive_nodes set change_seq = change_seq + 1, metadata_version = metadata_version + 1 where id = ${item.id}`,
        );
        expect(await discardAll(item, owner.userId, own, looked)).toEqual({
            status: 'ok',
            discarded: 2,
        });
    });

    test('nor when the save lands while it waits', async () => {
        const { item, past } = await withEarlier(2);
        const looked = await look(item);
        const now = await idsOf(item);
        const done = await behindRow(
            driveRow(),
            () => discardAll(item, owner.userId, own, looked),
            async (held) => {
                await held.query('update file_versions set superseded_at = now() where id = $1', [
                    looked.whileCurrent,
                ]);
                await held.query('update file_versions set superseded_at = null where id = $1', [
                    past[0]!.id,
                ]);
                await held.query('update drive_nodes set current_version_id = $1 where id = $2', [
                    past[0]!.id,
                    item.id,
                ]);
            },
        );
        expect(done).toEqual({ status: 'moved', currentVersionId: past[0]!.id });
        expect(await idsOf(item)).toEqual(now);
    });

    test('an upload under way onto the file goes on, and lands', async () => {
        const { item } = await withEarlier(2);
        const going = await own.upload({ onto: item });
        expect(await discardAll(item, owner.userId)).toEqual({ status: 'ok', discarded: 2 });
        await going.finish();
        expect(await idsOf(item)).toHaveLength(2);
        expect(await drive.auditUsage()).toEqual([]);
    });

    test('an editor’s only when they wrote every one of them, and never a viewer’s or a stranger’s', async () => {
        const guest = await createTestAccount();
        await createTestIdentity(guest.userId);
        const { item, past } = await withEarlier(2);
        const all = await idsOf(item);
        expect(await discardAll(item, guest.userId)).toEqual({ status: 'not-found' });
        const share = async (role: 'viewer' | 'editor') => {
            const made = await drive.createShare({
                workspaceId: own.workspaceId,
                nodeId: item.id,
                granterUserId: owner.userId,
                granteeUserId: guest.userId,
                role,
                keyEpoch: item.epoch,
                shareEnvelope: garbage(drive.SHARE_ENVELOPE_BYTES),
            });
            if (made.status !== 'ok') throw new Error(made.status);
        };
        const written = (id: string, by: string | null) =>
            db.update(fileVersions).set({ writtenBy: by }).where(eq(fileVersions.id, id));
        await written(past[0]!.id, guest.userId);
        await share('editor');
        // One is the owner's: not even the guest's own goes.
        expect(await discardAll(item, guest.userId)).toEqual({
            status: 'not-theirs',
            family: false,
        });
        // One whose writer nobody noted is nobody's.
        await written(past[1]!.id, null);
        expect((await discardAll(item, guest.userId)).status).toBe('not-theirs');
        expect(await idsOf(item)).toEqual(all);

        // The owner's own present version is not in the way.
        await written(past[1]!.id, guest.userId);
        const current = await currentOf(item);
        await db.execute(
            sql`update drive_shares set role = 'viewer' where grantee_user_id = ${guest.userId}`,
        );
        expect(await discardAll(item, guest.userId)).toEqual({ status: 'forbidden' });
        expect(await idsOf(item)).toEqual(all);
        await db.execute(
            sql`update drive_shares set role = 'editor' where grantee_user_id = ${guest.userId}`,
        );
        expect(await discardAll(item, guest.userId)).toEqual({ status: 'ok', discarded: 2 });
        expect(await idsOf(item)).toEqual([current]);
    });

    test('in a family folder a manager’s, or whoever wrote all of it, but not while a manager paused them', async () => {
        const ben = await account();
        const { groupId, areaIds } = await createTestFamily({
            organizerId: owner.userId,
            members: [{ userId: ben.userId }],
        });
        for (const person of [owner, ben]) await holdKey(areaIds[0]!, person.userId);
        const shared = driveOf(areaIds[0]!, owner.userId);
        const top = await shared.root();
        const his = await withEarlier(2, shared, top, ben.userId);
        const mixed = await withEarlier(1, shared, top, ben.userId);
        await older(shared, mixed.item, owner.userId);
        const all = await idsOf(his.item);

        expect(await discardAll(mixed.item, ben.userId, shared)).toEqual({
            status: 'not-theirs',
            family: true,
        });
        await db.insert(groupHolds).values({
            groupId,
            userId: ben.userId,
            expiresAt: new Date(Date.now() + 86_400_000),
        });
        await expect(discardAll(his.item, ben.userId, shared)).rejects.toMatchObject({
            reason: 'held',
        });
        expect(await idsOf(his.item)).toEqual(all);
        await db.delete(groupHolds);
        expect((await discardAll(his.item, ben.userId, shared)).status).toBe('ok');
        expect(await discardAll(mixed.item, owner.userId, shared)).toEqual({
            status: 'ok',
            discarded: 2,
        });
    });

    test('of a folder, or of a file named in another drive, is none', async () => {
        const folder = await own.folder(root);
        const ask = (nodeId: string, workspaceId: string, whileCurrent: string) =>
            drive.discardHistory({
                workspaceId,
                nodeId,
                writer: owner.userId,
                whileCurrent,
                versionChanges: 1,
            });
        expect((await ask(folder.id, own.workspaceId, randomUUID())).status).toBe('not-found');
        const { item } = await withEarlier(1);
        const { areaIds } = await createTestFamily({ organizerId: owner.userId });
        await holdKey(areaIds[0]!, owner.userId);
        expect((await ask(item.id, areaIds[0]!, await currentOf(item))).status).toBe('not-found');
        expect(await idsOf(item)).toHaveLength(2);
    });
});

describe('a version whose record waits for a manager’s device', () => {
    /* As a member's key change leaves it: what it replaced of the version is kept (kept.ts). */
    async function waiting() {
        const { item, past } = await withEarlier(2);
        await db.insert(driveReplacedParts).values({
            workspaceId: own.workspaceId,
            nodeId: item.id,
            kind: 'version',
            versionId: past[0]!.id,
            keyEpoch: item.epoch,
            envelope: garbage(84),
            replacedBy: [owner.userId],
        });
        return { item, waits: past[0]!.id, other: past[1]!.id };
    }

    test('stays through a save and the clean-up by age', async () => {
        const { item, waits, other } = await waiting();
        await age(item, 40);
        expect(await drive.purgeExpiredSupersededVersions(30)).toBe(1);
        expect(await idsOf(item)).not.toContain(other);
        const was = await currentOf(item);
        await save(item);
        expect(await idsOf(item)).toEqual([waits, was, await currentOf(item)].sort());
        expect(await partsOf(item.id)).toHaveLength(1);
        expect(await drive.auditUsage()).toEqual([]);
    });

    test('goes when a person deletes it, with what was kept of it', async () => {
        for (const all of [true, false]) {
            const { item, waits, other } = await waiting();
            if (all) await discardAll(item, owner.userId);
            else await drive.discardVersion(own.workspaceId, waits, owner.userId);
            expect(await idsOf(item)).toEqual(
                [await currentOf(item), ...(all ? [] : [other])].sort(),
            );
            expect(await partsOf(item.id)).toEqual([]);
        }
    });

    test('and what was kept of it stays when another one is deleted', async () => {
        const { item, other } = await waiting();
        await drive.discardVersion(own.workspaceId, other, owner.userId);
        expect(await partsOf(item.id)).toHaveLength(1);
    });
});

describe('the clean-up of earlier versions', () => {
    test('leaves one that became the present version after it was picked', async () => {
        const { item, past } = await withEarlier(2);
        await age(item, 40);
        const was = await currentOf(item);
        const back = past[0]!.id;
        const count = await behindRow(
            driveRow(),
            () => drive.purgeExpiredSupersededVersions(30),
            async (held) => {
                await held.query('update file_versions set superseded_at = now() where id = $1', [
                    was,
                ]);
                await held.query('update drive_nodes set current_version_id = $1 where id = $2', [
                    back,
                    item.id,
                ]);
            },
        );
        expect(count).toBe(1);
        expect(await idsOf(item)).toEqual([was, back].sort());
        expect(await drive.auditUsage()).toEqual([]);
    });

    test('takes as many as it was asked, the longest ago replaced first, over several files', async () => {
        const [a, b] = [await withEarlier(3), await withEarlier(2)];
        const since = (id: string, days: number) =>
            db
                .update(fileVersions)
                .set({ supersededAt: sql`now() - make_interval(days => ${days})` })
                .where(eq(fileVersions.id, id));
        const days = [90, 50, 20];
        for (const [i, { id }] of a.past.entries()) await since(id, days[i]!);
        for (const [i, { id }] of b.past.entries()) await since(id, [70, 40][i]!);
        const ready = async () => new Set([...(await idsOf(a.item)), ...(await idsOf(b.item))]);
        expect(await drive.purgeExpiredSupersededVersions(30, 3)).toBe(3);
        const left = await ready();
        expect([a.past[0], b.past[0], a.past[1]].some((each) => left.has(each!.id))).toBe(false);
        expect([b.past[1], a.past[2]].every((each) => left.has(each!.id))).toBe(true);
        expect(await drive.purgeExpiredSupersededVersions(30, 3)).toBe(1);
        // The youngest isn't due by age, and goes when the person deletes them all.
        expect(await ready()).toHaveLength(3);
        expect(await drive.discardSupersededVersions(own.workspaceId, owner.userId)).toEqual({
            status: 'ok',
            purged: 1,
        });
        expect(await used()).toBe(2n * SIZE);
        expect(await drive.auditUsage()).toEqual([]);
    });

    test('two versions of the same bytes give them back once, together or one after the other', async () => {
        for (const together of [true, false]) {
            const { item, past } = await withEarlier(2);
            const twin = await twinOf(past[0]!);
            const before = await used();
            expect(await drive.auditUsage()).toEqual([]);
            if (!together) {
                await drive.discardVersion(own.workspaceId, past[0]!.id, owner.userId);
                expect(await used()).toBe(before);
                expect(await queued([twin.objectId])).toEqual([]);
            }
            await discardAll(item, owner.userId);
            expect(await used()).toBe(before - 2n * SIZE);
            expect(await queued([twin.objectId])).toEqual([twin.objectId]);
            expect(await drive.auditUsage()).toEqual([]);
        }
    });
});
