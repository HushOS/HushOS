import { randomBytes, randomUUID } from 'node:crypto';
import { generateKey, sealVersion } from '@hushos/crypto/drive';
import { count, eq, isNull, sql } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, test } from 'vitest';
import { registered, signedIn } from '../test/accounts';
import {
    closeDatabase,
    createTestFamily,
    createTestIdentity,
    resetDatabase,
    unchecked,
} from '../test/helpers';
import {
    account,
    driveOf,
    garbage,
    holdKey,
    repairPassed,
    rowOf,
    type Account,
    type Item,
} from '../test/kept-device';
import * as signed from '../test/signed';
import * as auth from './auth';
import { db } from './client';
import { clearEarlierVersions } from './clear-versions';
import * as drive from './drive';
import { listRekeysDue, rekeyDue } from './family-shares';
import * as groups from './groups';
import * as keptRepair from './kept-repair';
import * as rotations from './rotations';
import {
    accountIdentities,
    areaGrants,
    driveNodes,
    driveReplacedKeys,
    driveReplacedParts,
    driveReplacedSteps,
    driveRotations,
    fileVersions,
    groupMemberships,
    groupRosters,
    users,
    workspaces,
} from './schema';

/* The worker's clean-up of earlier versions, with all the time it needs: how many went. */
const cleared = async () => (await clearEarlierVersions(60_000)).purged;

/*
 * What a member's batch of a key change replaces in a family folder (kept.ts, keepReplaced): kept until
 * a manager's device has compared it, put back from there, and gone after that. The envelopes are real:
 * a file that is lost here is lost.
 */
let manager: Account;
let carol: Account;
let groupId: string;
let family: ReturnType<typeof driveOf>;
let top: Item;
let area: Item;

beforeEach(async () => {
    await resetDatabase();
    manager = await account();
    carol = await account();
    const made = await createTestFamily({
        organizerId: manager.userId,
        members: [{ userId: carol.userId }],
    });
    groupId = made.groupId;
    for (const person of [manager, carol]) await holdKey(made.areaIds[0]!, person.userId);
    family = driveOf(made.areaIds[0]!, manager.userId);
    top = await family.root();
    area = { id: family.workspaceId, key: family.top, epoch: 1 };
});
afterAll(closeDatabase);

type Rotated = Omit<
    NonNullable<Parameters<typeof signed.rotateNodes>[0]['nodes'][number]['rotated']>,
    'shares' | 'links' | 'unsealableLinks'
>;
/*
 * A key change from `root` down, and one person's batch of one item. `drawn`: to an epoch from before,
 * so that an item made since has a key as new already and is only wrapped again.
 */
async function change(root: Item, drawn?: number, how: { repair?: boolean; by?: string } = {}) {
    const started = await rotations.startRotation({
        workspaceId: family.workspaceId,
        nodeId: root.id,
        startedBy: how.by ?? manager.userId,
        repair: how.repair,
    });
    if (started.status !== 'ok') throw new Error(started.status);
    const targetEpoch = drawn ?? started.rotation.targetEpoch;
    if (drawn) await db.update(driveRotations).set({ targetEpoch });
    const run = { workspaceId: family.workspaceId, rootId: root.id, targetEpoch };
    async function put(item: Item, parent: Item, by: string, key: Uint8Array, rotated: Rotated) {
        const [done] = await signed.rotateNodes({
            ...run,
            userId: by,
            // The folder's own key changes with the member list.
            byRoster: item.id === top.id,
            nodes: [
                {
                    id: item.id,
                    changeSeq: (await rowOf(item.id)).changeSeq!,
                    parentKeyEpoch: parent.epoch,
                    keyEnvelope: await family.wrapped(item.id, key, targetEpoch, parent),
                    rotated: { ...rotated, shares: [], links: [], unsealableLinks: [] },
                },
            ],
        });
        return { status: done!.status, now: { ...item, key, epoch: targetEpoch } };
    }
    return {
        ...run,
        put,
        finish: () => rotations.finishRotation(run),
        async send(item: Item, parent: Item, by: string) {
            const key = generateKey();
            const { metadataVersion, metadataEnvelope } = await rowOf(item.id);
            const name = await family.name(metadataEnvelope!, item.id, metadataVersion, item.key);
            return put(item, parent, by, key, {
                metadataEnvelope: await family.named(item.id, key, metadataVersion, name!),
                versions: await family.resealed(item, key),
            });
        },
        /* Records of the right lengths that nothing opens, as from a device that went wrong. */
        async sendUnreadable(item: Item, parent: Item, by: string) {
            const key = generateKey();
            return put(item, parent, by, key, {
                metadataEnvelope: garbage(296),
                versions: await unreadable(item),
            });
        },
        /* A manager's device: every record sealed again from what is kept, not from what is there. */
        async putBack(item: Item, parent: Item, by = manager.userId, over: Partial<Rotated> = {}) {
            const key = generateKey();
            const { replaced } = (await family.replaced([item.id])).items[0]!;
            const { metadataVersion } = await rowOf(item.id);
            const names = replaced.parts.filter((part) => part.metadata_version !== null);
            const last = names.at(-1)!;
            const same = last.metadata_version === metadataVersion;
            const versions = [];
            for (const part of replaced.parts.filter((each) => each.version_id !== null)) {
                const { contentKey, plaintextSize, thumbnailBytes, context } =
                    (await family.openPart(item.id, part))!.record!;
                versions.push({
                    id: part.version_id!,
                    contentKeyEnvelope: Buffer.from(
                        await sealVersion(
                            { contentKey, plaintextSize: plaintextSize!, thumbnailBytes },
                            key,
                            context,
                        ),
                    ),
                    fromReplaced: true,
                });
            }
            return put(item, parent, by, key, {
                metadataEnvelope: await family.named(
                    item.id,
                    key,
                    metadataVersion + (same ? 0 : 1),
                    (await family.openPart(item.id, last))!.name!,
                ),
                metadataFromReplaced: last.metadata_version,
                versions,
                ...over,
            });
        },
    };
}
async function unreadable(item: Item) {
    const versions = await db.select().from(fileVersions).where(eq(fileVersions.nodeId, item.id));
    return versions.map(({ id, contentKeyEnvelope }) => ({
        id,
        contentKeyEnvelope: garbage(contentKeyEnvelope!.length),
    }));
}
/* A key change of the whole folder in which `by` sends the item; what the folder's key is after it. */
async function throughAll(
    item: Item,
    by: string,
    how: 'send' | 'sendUnreadable' = 'send',
    from = top,
) {
    const run = await change(top);
    const root = await run.send(from, area, manager.userId);
    const sent = await run[how](item, root.now, by);
    expect([root.status, sent.status]).toEqual(['ok', 'ok']);
    expect(await run.finish()).toBe(true);
    return { top: root.now, item: sent.now };
}

const reads = (file: Item) => family.version(file.id, file.key);
async function nameOf(item: Item) {
    const row = await rowOf(item.id);
    return family.name(row.metadataEnvelope!, item.id, row.metadataVersion, item.key);
}
async function rows() {
    const of = async (
        table: typeof driveReplacedKeys | typeof driveReplacedParts | typeof driveReplacedSteps,
    ) => (await db.select({ n: count() }).from(table))[0]!.n;
    return {
        keys: await of(driveReplacedKeys),
        parts: await of(driveReplacedParts),
        steps: await of(driveReplacedSteps),
    };
}
const NONE = { keys: 0, parts: 0, steps: 0 };
async function confirm(id: string, by = manager.userId, changeSeq?: number) {
    const done = await keptRepair.confirmReplaced({
        workspaceId: family.workspaceId,
        userId: by,
        items: [{ id, changeSeq: changeSeq ?? (await rowOf(id)).changeSeq! }],
    });
    if (done.status !== 'ok') return done.status;
    const [result] = done.results;
    return result!.status === 'confirmed' ? 'confirmed' : result!.reason;
}
/* One more member of the family, who doesn't manage it. */
async function joins() {
    const person = await account();
    await db.insert(groupMemberships).values({
        groupId,
        groupKind: 'family',
        userId: person.userId,
        state: 'active',
        roles: [],
        admittedAt: new Date(),
    });
    await holdKey(family.workspaceId, person.userId);
    return person;
}
const manage = (userId: string) =>
    db
        .update(groupMemberships)
        .set({ roles: ['members'] })
        .where(eq(groupMemberships.userId, userId));
const used = async () => (await drive.getStorage(family.workspaceId))!.used;

/* A change that a manager's device starts to put something back in. */
const repairOf = (root: Item) => change(root, undefined, { repair: true });
const until = async () =>
    (await db.select().from(driveRotations).where(isNull(driveRotations.finishedAt)))[0]!
        .repairUntil;

describe('putting something back', () => {
    test('goes in before anything another device sends', async () => {
        const file = await family.file(top, 'Will');
        const lost = await throughAll(file, carol.userId, 'sendUnreadable');
        const run = await repairOf(file);
        expect((await run.sendUnreadable(lost.item, lost.top, carol.userId)).status).toBe('repair');
        const back = await run.putBack(lost.item, lost.top);
        expect(back.status).toBe('ok');
        expect(await run.finish()).toBe(true);
        expect(await reads(back.now)).toBe(1000);
        expect(await nameOf(back.now)).toBe('Will');
    });

    test('left half done is anybody’s to finish ten minutes after its last batch', async () => {
        const folder = await family.folder(top, 'Papers');
        const file = await family.file(folder, 'Will');
        const start = await change(top);
        const root = await start.send(top, area, manager.userId);
        const outer = await start.send(folder, root.now, manager.userId);
        const lost = await start.sendUnreadable(file, outer.now, carol.userId);
        expect(await start.finish()).toBe(true);
        // What is kept is of the file: the folder above it may be the one whose keys change.
        const run = await repairOf(folder);
        expect(await until()).not.toBeNull();
        await db.update(driveRotations).set({ repairUntil: new Date(Date.now() + 60_000) });
        const opened = await run.send(outer.now, root.now, manager.userId);
        expect((await until())!.getTime()).toBeGreaterThan(Date.now() + 9 * 60_000);
        // Asked for again and again, it is no longer theirs for that.
        const stays = await until();
        await db.update(driveRotations).set({ walkedAt: new Date(0) });
        await rotations.listRotationWork(run);
        expect(await until()).toEqual(stays);
        const turn = () => run.sendUnreadable(lost.now, opened.now, carol.userId);
        expect((await turn()).status).toBe('repair');
        await repairPassed();
        expect((await turn()).status).toBe('ok');
        // For good: no batch after that makes it theirs again.
        expect((await until())!.getTime()).toBeLessThan(Date.now());
        expect(await run.finish()).toBe(true);
        // What it replaced first is kept still, for the next look.
        expect((await rows()).parts).toBeGreaterThan(0);
    });

    test('is over an hour after its start, however lately a batch of it landed', async () => {
        const folder = await family.folder(top, 'Papers');
        const file = await family.file(folder, 'Will');
        const start = await change(top);
        const root = await start.send(top, area, manager.userId);
        const outer = await start.send(folder, root.now, manager.userId);
        const lost = await start.sendUnreadable(file, outer.now, carol.userId);
        expect(await start.finish()).toBe(true);
        const run = await repairOf(folder);
        // Begun 55 minutes ago, and walked ever since.
        const startedAt = new Date(Date.now() - 55 * 60_000);
        await db.update(driveRotations).set({ startedAt }).where(isNull(driveRotations.finishedAt));
        const opened = await run.send(outer.now, root.now, manager.userId);
        expect(opened.status).toBe('ok');
        expect((await until())!.getTime()).toBe(startedAt.getTime() + 60 * 60_000);
        const turn = () => run.sendUnreadable(lost.now, opened.now, carol.userId);
        expect((await turn()).status).toBe('repair');
        await repairPassed();
        expect((await turn()).status).toBe('ok');
    });

    test('finished by another manager’s device that put nothing back: all that was kept is still kept', async () => {
        const file = await family.file(top, 'Will');
        const lost = await throughAll(file, carol.userId, 'sendUnreadable');
        const other = await joins();
        await manage(other.userId);
        const before = await rows();
        const run = await repairOf(file);
        // As a device that only finishes what runs, before a removal: what is there goes along as it is.
        const sent = await run.sendUnreadable(lost.item, lost.top, other.userId);
        expect([sent.status, await run.finish()]).toEqual(['ok', true]);
        expect(await rows()).toEqual(before);
        expect((await family.replaced()).items.map(({ node }) => node.id)).toEqual([file.id]);
        // The next look starts from the same, by either of them.
        const again = await repairOf(file);
        const back = await again.putBack(sent.now, lost.top, other.userId);
        expect([back.status, await again.finish()]).toEqual(['ok', true]);
        expect([await reads(back.now), await nameOf(back.now)]).toEqual([1000, 'Will']);
    });

    test('left before anything went back ends by itself: the next change starts, by anybody', async () => {
        const file = await family.file(top, 'Will');
        const lost = await throughAll(file, carol.userId, 'sendUnreadable');
        const other = await family.file(lost.top, 'Other');
        await db.transaction((tx) =>
            rekeyDue(tx, [{ workspaceId: family.workspaceId, nodeId: other.id }]),
        );
        const all = async () => [await rowOf(file.id), await rows(), await family.replaced()];
        const before = await all();
        const run = await repairOf(file);
        const next = () =>
            rotations.startRotation({
                workspaceId: family.workspaceId,
                nodeId: other.id,
                startedBy: carol.userId,
            });
        expect((await next()).status).toBe('active');
        await repairPassed();
        expect(await rotations.getRotation(family.workspaceId, file.id)).toBeNull();
        expect((await run.putBack(lost.item, lost.top)).status).toBe('not-found');
        expect((await next()).status).toBe('ok');
        expect(await until()).toBeNull();
        // The item, and all that is kept of it, as before: the next look starts from the same.
        expect(await all()).toEqual(before);
    });

    test('holds up no other change: one a manager starts and leaves, a member finishes at once', async () => {
        const file = await family.file(top, 'Will');
        const { item, top: now } = await throughAll(file, carol.userId);
        expect((await rows()).parts).toBeGreaterThan(0);
        const run = await change(file);
        const sent = await run.send(item, now, carol.userId);
        expect([sent.status, await run.finish()]).toEqual(['ok', true]);
    });

    test('is a manager’s to begin, and only where something is kept', async () => {
        const file = await family.file(top, 'Will');
        const { top: now } = await throughAll(file, carol.userId);
        const other = await family.file(now, 'Other');
        const start = (nodeId: string, startedBy: string) =>
            rotations.startRotation({
                workspaceId: family.workspaceId,
                nodeId,
                startedBy,
                repair: true,
            });
        // Also of an item whose new keys are owed, which anybody may start the change of.
        await db.transaction((tx) =>
            rekeyDue(tx, [{ workspaceId: family.workspaceId, nodeId: file.id }]),
        );
        expect(await start(file.id, carol.userId)).toEqual({ status: 'forbidden' });
        expect(
            await db.select().from(driveRotations).where(isNull(driveRotations.finishedAt)),
        ).toEqual([]);
        expect((await start(other.id, manager.userId)).status).toBe('ok');
        expect(await until()).toBeNull();
    });
});

describe('a member’s batch', () => {
    test('that nothing opens: the file comes back once a manager’s device looks, however late', async () => {
        const file = await family.file(top, 'Will');
        const before = await used();
        const first = await throughAll(file, manager.userId);
        const second = await throughAll(first.item, carol.userId, 'sendUnreadable', first.top);
        // The change ended without anybody waiting, and what is there now is lost.
        expect((await rowOf(file.id)).prevKeyEnvelope).toBeNull();
        expect(await reads(second.item)).toBeNull();
        expect(await used()).toBe(before);
        expect(await keptRepair.anyReplaced(family.workspaceId, manager.userId)).toBe(true);

        const run = await change(file);
        const back = await run.putBack(second.item, second.top);
        expect(back.status).toBe('ok');
        expect(await run.finish()).toBe(true);
        expect(await reads(back.now)).toBe(1000);
        expect(await nameOf(back.now)).toBe('Will');
        // Putting back drops nothing: the look after it does, and only then.
        expect(await rows()).not.toEqual(NONE);
        expect(await confirm(file.id)).toBe('confirmed');
        expect(await rows()).toEqual(NONE);
        expect(await keptRepair.anyReplaced(family.workspaceId, manager.userId)).toBe(false);
    });

    test('starts and ends the change that is due, of anybody’s item, with no manager’s device about', async () => {
        const folder = await family.folder(top, 'Papers');
        const file = await family.file(folder, 'Will');
        await db.transaction((tx) =>
            rekeyDue(tx, [{ workspaceId: family.workspaceId, nodeId: folder.id }]),
        );
        expect(await drive.mayStartRotation(carol.userId, family.workspaceId, folder.id)).toBe(
            true,
        );
        const run = await change(folder);
        const outer = await run.send(folder, top, carol.userId);
        const inside = await run.send(file, outer.now, carol.userId);
        expect([outer.status, inside.status, await run.finish()]).toEqual(['ok', 'ok', true]);
        expect(await listRekeysDue(family.workspaceId)).toEqual([]);
        expect(await reads(inside.now)).toBe(1000);
        // What it replaced is still there for a manager's, whenever that comes.
        expect((await rows()).parts).toBe(3);
    });

    test('that is right is confirmed by a manager alone, and then nothing is left of it', async () => {
        const file = await family.file(top, 'Will');
        const { item } = await throughAll(file, carol.userId);
        expect(await reads(item)).toBe(1000);
        const ask = { workspaceId: family.workspaceId };
        expect(await keptRepair.anyReplaced(ask.workspaceId, carol.userId)).toBe(false);
        expect(await keptRepair.listReplaced({ ...ask, userId: carol.userId })).toEqual({
            status: 'not-holder',
        });
        expect(await confirm(file.id, carol.userId)).toBe('not-holder');
        // Nor is anybody else in it told, who sent none of it.
        const will = await joins();
        expect(await keptRepair.anyReplaced(ask.workspaceId, will.userId)).toBe(false);
        const [entry] = (await family.replaced()).items;
        const [name, version] = entry!.replaced.parts;
        expect((await family.openPart(file.id, name!))!.name).toBe('Will');
        expect((await family.openPart(file.id, version!))!.record!.plaintextSize).toBe(1000);
        expect(entry!.replaced.parts.map((part) => part.replaced_by)).toEqual([
            [carol.userId],
            [carol.userId],
        ]);
        expect(await confirm(file.id)).toBe('confirmed');
        expect(await rows()).toEqual(NONE);
        // Again, as after an answer that was lost.
        expect(await confirm(file.id)).toBe('confirmed');
    });

    test('for a folder: what is in it comes back with the folder', async () => {
        const folder = await family.folder(top, 'Papers');
        const file = await family.file(folder, 'Will');
        const run = await change(top);
        const root = await run.send(top, area, manager.userId);
        const lost = await run.sendUnreadable(folder, root.now, carol.userId);
        const inside = await run.sendUnreadable(file, lost.now, carol.userId);
        expect([lost.status, inside.status]).toEqual(['ok', 'ok']);
        expect(await run.finish()).toBe(true);
        const repair = await change(folder);
        const back = await repair.putBack(lost.now, root.now);
        const fileBack = await repair.putBack(inside.now, back.now);
        expect(await repair.finish()).toBe(true);
        expect(await nameOf(back.now)).toBe('Papers');
        expect(await reads(fileBack.now)).toBe(1000);
        for (const { id } of [folder, file]) expect(await confirm(id)).toBe('confirmed');
        expect(await rows()).toEqual(NONE);
    });

    test('after another’s, before anybody looked: the first record stays, and both are named', async () => {
        const will = await joins();
        const file = await family.file(top, 'Will');
        const first = await throughAll(file, carol.userId, 'sendUnreadable');
        const held = await rows();
        const [part] = await db.select().from(driveReplacedParts);
        const run = await change(file);
        expect((await run.sendUnreadable(file, first.top, will.userId)).status).toBe('ok');
        await run.finish();
        expect(await rows()).toEqual(held);
        const [after] = await db.select().from(driveReplacedParts);
        expect(after).toEqual({ ...part, replacedBy: [carol.userId, will.userId] });
        const repair = await change(file);
        const back = await repair.putBack(file, first.top);
        expect(await reads(back.now)).toBe(1000);
    });

    test('and a name given since that nothing opens: the older one goes back as a new version', async () => {
        const file = await family.file(top, 'Will');
        const { top: now, item } = await throughAll(file, carol.userId, 'sendUnreadable');
        const given = garbage(296);
        const renamed = await signed.renameNode({
            workspaceId: family.workspaceId,
            nodeId: file.id,
            userId: carol.userId,
            metadataVersion: 1,
            keyEpoch: item.epoch,
            metadataEnvelope: given,
        });
        expect(renamed.status).toBe('ok');
        const run = await change(file);
        // Without it, the rest goes back beside the name that is there.
        const carried = { metadataEnvelope: null, metadataFromReplaced: null };
        const back = await run.putBack(item, now, undefined, carried);
        expect(back.status).toBe('ok');
        expect(await run.finish()).toBe(true);
        expect(await reads(back.now)).toBe(1000);
        const row = await rowOf(file.id);
        expect([row.metadataVersion, row.metadataEnvelope]).toEqual([2, given]);

        // A version made since is as it was made: nothing of it is kept beside the name.
        await (await family.upload({ onto: back.now }, manager.userId)).finish();
        const again = await change(file);
        const key = generateKey();
        const [made] = await family.resealed(back.now, key);
        const all = await db.select().from(fileVersions).where(eq(fileVersions.nodeId, file.id));
        const named = await again.put(back.now, now, manager.userId, key, {
            metadataEnvelope: await family.named(file.id, key, 3, 'Will'),
            metadataFromReplaced: 1,
            versions: all.map(({ id }) =>
                id === made!.id ? made! : { id, contentKeyEnvelope: null },
            ),
        });
        expect(named.status).toBe('ok');
        expect((await rowOf(file.id)).metadataVersion).toBe(3);
        expect(await nameOf(named.now)).toBe('Will');
        // The one it took the place of is kept beside it until the item is confirmed.
        const { parts } = (await family.replaced([file.id])).items[0]!.replaced;
        expect(parts.map((part) => [part.metadata_version, part.replaced_by])).toEqual([
            [1, [carol.userId]],
            [2, []],
            [null, [carol.userId]],
        ]);
        expect(parts[1]!.envelope).toEqual(given);
        expect(await confirm(file.id)).toBe('confirmed');
        expect(await rows()).toEqual(NONE);
    });

    test('five in a row, put right, and once more: no more is kept than of the first, and that first', async () => {
        const folder = await family.folder(top, 'Papers');
        const file = await family.file(folder, 'Will');
        // The folder's own new keys, so that each change is wrapped under another key of it.
        const breaks = async (at: { root: Item; folder: Item }) => {
            const run = await change(top);
            const root = await run.send(at.root, area, manager.userId);
            const inside = await run.send(at.folder, root.now, manager.userId);
            const sent = await run.sendUnreadable(file, inside.now, carol.userId);
            expect([root.status, inside.status, sent.status]).toEqual(['ok', 'ok', 'ok']);
            expect(await run.finish()).toBe(true);
            return { root: root.now, folder: inside.now };
        };
        const kept = async () => ({
            keys: await db.select().from(driveReplacedKeys),
            parts: await db
                .select()
                .from(driveReplacedParts)
                .orderBy(sql`${driveReplacedParts.versionId} nulls first`),
            steps: await db.select().from(driveReplacedSteps),
        });
        let at = await breaks({ root: top, folder });
        const first = await kept();
        // One key, its name and its version, and one step for each folder above it.
        expect(await rows()).toEqual({ keys: 1, parts: 2, steps: 2 });
        for (let more = 0; more < 4; more++) at = await breaks(at);
        expect(await kept()).toEqual(first);

        const repair = await change(file);
        expect((await repair.putBack(file, at.folder)).status).toBe('ok');
        expect(await repair.finish()).toBe(true);
        at = await breaks(at);
        expect(await kept()).toEqual(first);
        const again = await change(file);
        const back = await again.putBack(file, at.folder);
        expect(await again.finish()).toBe(true);
        expect([await nameOf(back.now), await reads(back.now)]).toEqual(['Will', 1000]);
    });

    test('for every new name and version one record and one key at the most, however many changes', async () => {
        const file = await family.file(top, 'Will');
        let at: { top: Item; item: Item } = { top, item: file };
        for (let turn = 1; turn <= 5; turn++) {
            at = await throughAll(
                { ...at.item, id: file.id },
                carol.userId,
                'sendUnreadable',
                at.top,
            );
            const { metadataVersion } = await rowOf(file.id);
            const renamed = await signed.renameNode({
                workspaceId: family.workspaceId,
                nodeId: file.id,
                userId: carol.userId,
                metadataVersion,
                keyEpoch: at.item.epoch,
                metadataEnvelope: garbage(296),
            });
            expect(renamed.status).toBe('ok');
            // The version once, a name for each turn, and a key and its folder's for each of those.
            expect(await rows()).toEqual({ keys: turn, parts: turn + 1, steps: turn });
        }
    });

    test('takes along what a move and a rename left waiting, which the change ends', async () => {
        const folder = await family.folder(top, 'Papers');
        const file = await family.file(top, 'Will');
        expect(
            (await family.move(file, folder, carol.userId, { envelope: garbage() })).status,
        ).toBe('ok');
        expect((await family.rename(file, carol.userId, garbage(296))).status).toBe('ok');
        const run = await change(top);
        const root = await run.send(top, area, manager.userId);
        const inside = await run.send(folder, root.now, manager.userId);
        const sent = await run.sendUnreadable(file, inside.now, carol.userId);
        expect(sent.status).toBe('ok');
        expect(await run.finish()).toBe(true);
        expect((await family.kept()).items).toEqual([]);
        const parts = (await family.replaced([file.id])).items[0]!.replaced.parts;
        expect(parts.map((part) => [part.metadata_version, part.replaced_by.length])).toEqual([
            [1, 0],
            [2, 1],
            [null, 1],
        ]);
        // The name and the version from before the move, under the key it had there.
        expect((await family.openPart(file.id, parts[0]!))!.name).toBe('Will');
        expect((await family.openPart(file.id, parts[2]!))!.record!.plaintextSize).toBe(1000);
    });

    test('only wraps an item again: its key from before is kept, however much is kept for it already', async () => {
        const folder = await family.folder(top, 'Papers');
        const drawn = (await drive.allocateKeyEpochs(family.workspaceId, 1))!.from;
        const inner = await family.folder(folder, 'Inner');
        const run = await change(folder, drawn);
        await db.execute(sql`
            insert into drive_kept_names (node_id, metadata_version, workspace_id, key_epoch,
                metadata_envelope, by_other)
            select ${inner.id}, 1000 + n, ${family.workspaceId}, ${inner.epoch},
                   decode(repeat('00', 296), 'hex'), true
            from generate_series(1, 100) n`);
        const outer = await run.send(folder, top, manager.userId);
        const [wrapped] = await signed.rotateNodes({
            workspaceId: run.workspaceId,
            rootId: run.rootId,
            targetEpoch: run.targetEpoch,
            userId: carol.userId,
            nodes: [
                {
                    id: inner.id,
                    changeSeq: (await rowOf(inner.id)).changeSeq!,
                    parentKeyEpoch: outer.now.epoch,
                    keyEnvelope: garbage(),
                    rotated: null,
                },
            ],
        });
        expect(wrapped!.status).toBe('ok');
        expect(await family.opens(inner.id, outer.now.key)).toBeNull();
        const keys = await family.keptKeys(inner.id);
        expect(family.among(keys, inner.key)).toBe(true);
    });

    test('a manager’s own batch, and the folder’s own new key, keep nothing', async () => {
        const file = await family.file(top, 'Will');
        const now = await throughAll(file, manager.userId);
        expect(await rows()).toEqual(NONE);
        const run = await change(top);
        expect((await run.send(now.top, area, carol.userId)).status).toBe('ok');
        expect(await rows()).toEqual(NONE);
    });
});

describe('putting back', () => {
    test('is a manager’s alone, and only from what is kept', async () => {
        const file = await family.file(top, 'Will');
        const other = await family.file(top, 'Photo');
        const started = await change(top);
        const now = (await started.send(top, area, manager.userId)).now;
        const item = (await started.sendUnreadable(file, now, carol.userId)).now;
        const photo = (await started.send(other, now, manager.userId)).now;
        expect(await started.finish()).toBe(true);
        // Nothing of this one is kept.
        const [version] = await family.resealed(photo, photo.key);
        const next = await change(other);
        const key = generateKey();
        const sent = await next.put(photo, now, manager.userId, key, {
            metadataEnvelope: await family.named(other.id, key, 1, 'Photo'),
            versions: [{ ...version!, fromReplaced: true }],
        });
        expect(sent.status).toBe('stale');
        await db.delete(driveRotations);
        const run = await change(file);
        expect((await run.putBack(item, now, carol.userId)).status).toBe('unsupported');
        expect((await run.putBack(item, now, undefined, { metadataFromReplaced: 7 })).status).toBe(
            'stale',
        );
    });

    test('keeps whose the record is where a batch dropped that, and ends the note that it did', async () => {
        const file = await family.file(top, 'Will');
        // Given a new key by a manager once: the owner's signature is its origin from then on.
        const first = await throughAll(file, manager.userId);
        const origins = async () => {
            const [version] = await db
                .select()
                .from(fileVersions)
                .where(eq(fileVersions.nodeId, file.id));
            const row = await rowOf(file.id);
            return {
                name: [row.metadataOriginSignature, row.metadataOriginSignerId],
                version: [version!.originSignature, version!.originSignerId],
                dropped: [row.metadataDroppedSignerId, version!.droppedSignerId],
            };
        };
        const before = await origins();
        expect(before.name[1]).toBe(manager.userId);
        expect(before.version[1]).toBe(manager.userId);
        const second = await throughAll(first.item, carol.userId, 'sendUnreadable', first.top);
        // As a released app's batch left a record it signed as its own.
        const gone = {
            originEnvelope: null,
            originKeyEnvelope: null,
            originSignerId: null,
            originSignature: null,
        };
        await db
            .update(driveNodes)
            .set({
                metadataOriginEnvelope: null,
                metadataOriginKeyEnvelope: null,
                metadataOriginSignerId: null,
                metadataOriginSignature: null,
                metadataRekeySignature: null,
                metadataSignature: unchecked(randomBytes(64)),
                metadataDroppedSignerId: manager.userId,
                metadataOriginDroppedBy: carol.userId,
            })
            .where(eq(driveNodes.id, file.id));
        await db
            .update(fileVersions)
            .set({
                ...gone,
                rekeySignature: null,
                signature: unchecked(randomBytes(64)),
                droppedSignerId: manager.userId,
                originDroppedBy: carol.userId,
            })
            .where(eq(fileVersions.nodeId, file.id));
        const run = await change(file);
        expect((await run.putBack(second.item, second.top)).status).toBe('ok');
        expect(await origins()).toEqual({ ...before, dropped: [null, null] });
    });
});

describe('a confirmation', () => {
    test('is refused for an item that changed since it was compared, and drops nothing', async () => {
        const file = await family.file(top, 'Will');
        const { item } = await throughAll(file, carol.userId);
        const seen = (await rowOf(file.id)).changeSeq!;
        const held = await rows();
        expect((await family.rename(item, carol.userId, 'Testament')).status).toBe('ok');
        expect(await confirm(file.id, manager.userId, seen)).toBe('stale');
        expect(await rows()).toEqual(held);
        expect(await confirm(file.id)).toBe('confirmed');
    });

    test('is never of one’s own batch while somebody else manages the family too', async () => {
        const file = await family.file(top, 'Will');
        await throughAll(file, carol.userId);
        await manage(carol.userId);
        const ask = { workspaceId: family.workspaceId, userId: carol.userId };
        expect(await keptRepair.anyReplaced(ask.workspaceId, ask.userId)).toBe(false);
        expect(await keptRepair.listReplaced(ask)).toMatchObject({ status: 'ok', items: [] });
        expect(await confirm(file.id, carol.userId)).toBe('yours');
        // Left alone with it, nobody else could.
        await db
            .update(groupMemberships)
            .set({ state: 'removed', leftAt: new Date() })
            .where(eq(groupMemberships.userId, manager.userId));
        expect(await keptRepair.anyReplaced(ask.workspaceId, ask.userId)).toBe(true);
        expect(await confirm(file.id, carol.userId)).toBe('confirmed');
    });
});

describe('until it is compared', () => {
    test('no device is told for certain that the item is lost', async () => {
        const folder = await family.folder(top, 'Papers');
        const file = await family.file(folder, 'Will');
        const other = await family.file(top, 'Photo');
        const run = await change(top);
        const root = await run.send(top, area, manager.userId);
        const lost = await run.sendUnreadable(folder, root.now, carol.userId);
        await run.send(file, lost.now, manager.userId);
        await run.send(other, root.now, manager.userId);
        await run.finish();
        const look = async (...items: Item[]) => {
            const page = await keptRepair.lookAt({
                workspaceId: family.workspaceId,
                userId: manager.userId,
                items: items.map(({ id }) => id),
                had: [],
            });
            if (page.status !== 'ok') throw new Error(page.status);
            return { ids: page.items.map((item) => item.node.id), cut: page.cut, left: page.left };
        };
        expect(await look(folder, other)).toEqual({
            ids: [other.id],
            cut: false,
            left: [folder.id],
        });
        expect(await look(folder)).toEqual({ ids: [folder.id], cut: true, left: [] });
        // What is in it is shut only for as long as the folder is, which a look sees for itself.
        expect(await look(file)).toEqual({ ids: [file.id], cut: false, left: [] });
        // One that isn't there makes nothing uncertain.
        expect(await look({ ...file, id: randomUUID() })).toEqual({
            ids: [],
            cut: false,
            left: [],
        });
        await confirm(folder.id);
        expect(await look(folder)).toMatchObject({ ids: [folder.id], cut: false });
    });

    test('nor is an item inside deleted for one that nothing opens', async () => {
        const folder = await family.folder(top, 'Papers');
        const file = await family.file(folder, 'Will');
        const run = await change(top);
        const root = await run.send(top, area, manager.userId);
        await run.sendUnreadable(folder, root.now, carol.userId);
        const [set] = await rotations.freezeNodes({
            ...run,
            userId: manager.userId,
            nodes: [{ id: file.id, changeSeq: (await rowOf(file.id)).changeSeq! }],
        });
        expect(set).toMatchObject({ status: 'ok' });
        expect(await run.finish()).toBe(true);
        const ask = { workspaceId: family.workspaceId, nodeIds: [file.id], writer: manager.userId };
        await drive.trashNodes(ask);
        const remove = async () =>
            (await drive.purgeNodes({ ...ask, frozen: (await rowOf(file.id)).changeSeq! }))[0];
        expect(await remove()).toMatchObject({ status: 'refused', reason: 'changed' });
        await confirm(folder.id);
        expect(await remove()).toMatchObject({ status: 'purged' });
    });

    test('what waits counts towards the most that others may leave of an item', async () => {
        const file = await family.file(top, 'Will');
        const { item } = await throughAll(file, carol.userId);
        const room = drive.MAX_KEPT_BY_OTHERS - 3;
        await db.execute(sql`
            insert into drive_replaced_parts
                (workspace_id, node_id, kind, metadata_version, key_epoch, envelope, replaced_by)
            select ${family.workspaceId}::uuid, ${file.id}::uuid, 'name', 1000 + n, 1,
                   decode(repeat('00', 296), 'hex'), '{}'
            from generate_series(1, ${room}) n`);
        expect((await family.rename(item, carol.userId, 'Testament')).status).toBe('ok');
        const again = { ...item };
        expect((await family.rename(again, manager.userId, 'Will')).status).toBe('ok');
        expect((await family.rename(again, carol.userId, 'Testament')).status).toBe(
            'too-many-kept',
        );
    });

    test('is not lost to the versions saved since, and goes with the next one once confirmed', async () => {
        const file = await family.file(top, 'Will');
        const [first] = await db
            .select()
            .from(fileVersions)
            .where(eq(fileVersions.nodeId, file.id));
        const { item } = await throughAll(file, carol.userId, 'sendUnreadable');
        const save = async () => (await family.upload({ onto: item }, carol.userId)).finish();
        const ready = async () => {
            const versions = await db
                .select()
                .from(fileVersions)
                .where(eq(fileVersions.nodeId, file.id));
            return versions.filter(({ status }) => status === 'ready').map(({ id }) => id);
        };
        await save();
        await save();
        // The second one's displaced version stays as ever; the first of all because it waits.
        expect(await ready()).toHaveLength(3);
        expect(await ready()).toContain(first!.id);
        const parts = async () => (await family.replaced([file.id])).items[0]!.replaced.parts;
        expect((await family.openPart(file.id, (await parts()).at(-1)!))!.record).toBeTruthy();
        // One that has nothing kept goes as before.
        await save();
        expect(await ready()).toHaveLength(3);
        expect(await confirm(file.id)).toBe('confirmed');
        await save();
        expect(await ready()).toHaveLength(2);
        expect(await ready()).not.toContain(first!.id);
    });

    test('the clean-ups pass it over; somebody who may delete it still can, and nothing stays', async () => {
        const folder = await family.folder(top, 'Papers');
        const file = await family.file(folder, 'Will');
        await (await family.upload({ onto: file }, manager.userId)).finish();
        const run = await change(top);
        const root = await run.send(top, area, manager.userId);
        const outer = await run.send(folder, root.now, manager.userId);
        const sent = await run.sendUnreadable(file, outer.now, carol.userId);
        expect(sent.status).toBe('ok');
        await run.finish();
        await db.execute(sql`update file_versions set superseded_at = now() - interval '40 days'
                             where superseded_at is not null`);
        expect(await cleared()).toBe(0);
        // And holds up none of the others.
        const other = await family.file(root.now, 'Other');
        await (await family.upload({ onto: other }, manager.userId)).finish();
        await db.execute(sql`update file_versions set superseded_at = now() - interval '35 days'
                             where node_id = ${other.id} and superseded_at is not null`);
        expect(await cleared()).toBe(1);
        // Asked for by a person: that version's record goes, the others stay.
        expect(
            (await drive.discardSupersededVersions(family.workspaceId, manager.userId)).purged,
        ).toBe(1);
        const left = (await family.replaced()).items[0]!.replaced.parts;
        expect(left).toHaveLength(2);
        // The key that opened that one opens the others as well, so it is there still.
        expect((await family.openPart(file.id, left[0]!))!.name).toBe('Will');
        await drive.trashNodes({
            workspaceId: family.workspaceId,
            nodeIds: [other.id],
            writer: manager.userId,
        });
        await drive.trashNodes({
            workspaceId: family.workspaceId,
            nodeIds: [folder.id],
            writer: manager.userId,
        });
        await db.execute(sql`update drive_nodes set trashed_at = now() - interval '40 days'
                             where id = ${folder.id}`);
        expect(await drive.purgeExpiredTrash(30)).toBe(0);
        await db.execute(sql`update drive_nodes set trashed_at = now() - interval '35 days'
                             where id = ${other.id}`);
        expect(await drive.purgeExpiredTrash(30, 1)).toBe(1);
        const [gone] = await drive.purgeNodes({
            workspaceId: family.workspaceId,
            nodeIds: [folder.id],
            writer: manager.userId,
        });
        expect(gone).toMatchObject({ id: folder.id, status: 'purged' });
        await drive.purgeDescendants();
        expect(await rows()).toEqual(NONE);
    });
});

/* What a clean-up that found the item with nothing to compare does when a batch came before its lock. */
describe('a clean-up under way', () => {
    async function meanwhile(file: Item, sweep: () => Promise<number>) {
        const { id: versionId } = (
            await db.select().from(fileVersions).where(eq(fileVersions.nodeId, file.id))
        ).find((version) => version.supersededAt) ?? { id: null };
        let swept: Promise<number>;
        await db.transaction(async (tx) => {
            await drive.lockWorkspace(tx, family.workspaceId, carol.userId);
            swept = sweep();
            // Only once it waits for the lock, its list made.
            for (;;) {
                const waits = await db.execute<{ any: boolean }>(
                    sql`select exists (select 1 from pg_stat_activity where wait_event_type = 'Lock'
                        and datname = current_database()) as any`,
                );
                if (waits.rows[0]!.any) break;
                await new Promise((done) => setTimeout(done, 10));
            }
            await tx.insert(driveReplacedParts).values({
                workspaceId: family.workspaceId,
                nodeId: file.id,
                kind: versionId ? 'version' : 'name',
                ...(versionId ? { versionId } : { metadataVersion: 1 }),
                keyEpoch: 1,
                envelope: randomBytes(versionId ? 84 : 296),
                replacedBy: [carol.userId],
            });
        });
        return swept!;
    }
    test('of the Trash leaves it', async () => {
        const file = await family.file(top, 'Will');
        await drive.trashNodes({
            workspaceId: family.workspaceId,
            nodeIds: [file.id],
            writer: manager.userId,
        });
        await db.execute(sql`update drive_nodes set trashed_at = now() - interval '40 days'
                             where id = ${file.id}`);
        expect(await meanwhile(file, () => drive.purgeExpiredTrash(30))).toBe(0);
        expect((await rowOf(file.id)).purgedAt).toBeNull();
    });
    test('of earlier versions leaves it', async () => {
        const file = await family.file(top, 'Will');
        await (await family.upload({ onto: file }, manager.userId)).finish();
        await db.execute(sql`update file_versions set superseded_at = now() - interval '40 days'
                             where superseded_at is not null`);
        expect(await meanwhile(file, cleared)).toBe(0);
    });
});

describe('what goes with it', () => {
    async function waiting() {
        const file = await family.file(top, 'Will');
        await throughAll(file, carol.userId);
        const held = await rows();
        expect(Object.values(held).every((n) => n > 0)).toBe(true);
        return held;
    }
    test('a family folder deleted for good takes all of it', async () => {
        const held = await waiting();
        await db
            .update(workspaces)
            .set({ deletedAt: sql`now() - interval '29 days'` })
            .where(eq(workspaces.id, family.workspaceId));
        expect(await groups.purgeDeletedAreas(30)).toBe(0);
        expect(await rows()).toEqual(held);
        expect(await groups.purgeDeletedAreas(28)).toBe(1);
        expect(await rows()).toEqual(NONE);
    });

    test('a member’s account deleted leaves the family’s, as it leaves the family’s files', async () => {
        const { user, workspaceId } = await registered();
        await db.delete(accountIdentities).where(eq(accountIdentities.userId, user.id));
        await createTestIdentity(user.id);
        await db
            .update(groupMemberships)
            .set({ userId: user.id })
            .where(eq(groupMemberships.userId, carol.userId));
        carol = { userId: user.id, email: user.email, workspaceId };
        await holdKey(family.workspaceId, user.id);
        const held = await waiting();
        expect(
            await auth.deleteAccount({
                userId: user.id,
                credentialVersion: 1,
                sessionTokenHash: await signedIn(user.id),
            }),
        ).toBe(true);
        expect(await db.select().from(users).where(eq(users.id, user.id))).toEqual([]);
        expect(await rows()).toEqual(held);
        const [entry] = (await family.replaced()).items;
        expect(entry!.replaced.parts[0]!.replaced_by).toEqual([carol.userId]);
        expect((await family.openPart(entry!.node.id, entry!.replaced.parts[0]!))!.name).toBe(
            'Will',
        );
    });
});

test('a page has the person’s own grants of the earlier keys its steps name, and no others', async () => {
    const file = await family.file(top, 'Will');
    await throughAll(file, carol.userId);
    const digest = randomBytes(32);
    await db.insert(groupRosters).values({
        groupId,
        version: 1,
        digest,
        previousDigest: null,
        groupKeyVersion: 1,
        signerUserId: manager.userId,
        signerMlDsaPublicKey: randomBytes(1952),
        statement: randomBytes(8),
        ed25519Signature: randomBytes(64),
        mlDsaSignature: randomBytes(3309),
        signerSignature: randomBytes(3373),
    });
    const grant = (workspaceKeyVersion: number, granteeUserId: string, granteeKeyVersion = 1) => ({
        workspaceId: family.workspaceId,
        workspaceKeyVersion,
        granteeUserId,
        granteeKeyVersion,
        groupId,
        granterUserId: carol.userId,
        rosterVersion: 1,
        rosterDigest: digest,
        envelope: randomBytes(4565),
    });
    await db
        .insert(areaGrants)
        .values([
            grant(1, manager.userId),
            grant(1, manager.userId, 2),
            grant(1, carol.userId),
            grant(2, manager.userId),
            grant(3, manager.userId),
        ]);
    // The steps name the folder's first key, which is still its present one here.
    expect((await family.replaced()).grants).toEqual([]);
    await db
        .update(workspaces)
        .set({ workspaceKeyVersion: 3 })
        .where(eq(workspaces.id, family.workspaceId));
    const { grants } = await family.replaced();
    expect(grants.map((row) => [row.workspace_key_version, row.grantee_key_version])).toEqual([
        [1, 2],
        [1, 1],
    ]);
});
