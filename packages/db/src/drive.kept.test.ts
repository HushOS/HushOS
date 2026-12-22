import { generateKey } from '@hushos/crypto/drive';
import { madeWith, nothingMade } from '@hushos/crypto/made';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, test } from 'vitest';
import {
    behindRow,
    closeDatabase,
    createTestFamily,
    deleteTestAccount,
    resetDatabase,
} from '../test/helpers';
import {
    account,
    driveOf,
    garbage,
    holdKey,
    rowOf,
    type Account,
    type Item,
} from '../test/kept-device';
import * as signed from '../test/signed';
import { db } from './client';
import * as drive from './drive';
import { keepKey } from './kept';
import * as keptRepair from './kept-repair';
import * as rotations from './rotations';
import {
    driveKeptKeys,
    driveKeptNames,
    driveKeptSteps,
    driveNodes,
    driveRotations,
    workspaces,
} from './schema';

/*
 * What a move, a restore to the top folder and a rename leave within the owner's reach (kept.ts),
 * with the real envelopes: an editor (Carol) of a shared folder can send a wrap that opens for
 * nobody, or a key of her own that opens, and the owner must still be able to open everything.
 */

let owner: Account;
let carol: Account;
let my: ReturnType<typeof driveOf>;
let root: Item;
/* The folder Carol may edit. */
let shared: Item;

beforeEach(async () => {
    await resetDatabase();
    owner = await account();
    carol = await account();
    await holdKey(owner.workspaceId, owner.userId);
    my = driveOf(owner.workspaceId, owner.userId);
    root = await my.root();
    shared = await my.folder(root, 'Shared');
});
afterAll(closeDatabase);

const ok = async (done: Promise<{ status: string }>) => expect((await done).status).toBe('ok');
const seqOf = async (id: string) => Number((await rowOf(id)).changeSeq);
const spoil = (item: Item, to: Item, by = carol.userId) =>
    ok(my.move(item, to, by, { envelope: garbage() }));
const keysOf = (id: string) => db.select().from(driveKeptKeys).where(eq(driveKeptKeys.nodeId, id));
const namesOf = (id: string) =>
    db.select().from(driveKeptNames).where(eq(driveKeptNames.nodeId, id));
async function deleteForever(id: string) {
    await ok(drive.trashNode({ workspaceId: owner.workspaceId, nodeId: id, writer: owner.userId }));
    await ok(drive.purgeNode({ workspaceId: owner.workspaceId, nodeId: id, writer: owner.userId }));
    while (await drive.purgeDescendants());
    // Past their window by either clock: `purged_at` is this machine's, now() the database's.
    while (await drive.deleteExpiredTombstones(-1));
}

/*
 * A key change of `item`, as a device of the owner's runs it. `targetEpoch`: one begun before targets
 * were drawn above every epoch a new node may name, and still running.
 */
async function start(item: Item, drawn?: number) {
    const started = await rotations.startRotation({
        workspaceId: owner.workspaceId,
        nodeId: item.id,
        startedBy: owner.userId,
    });
    if (started.status !== 'ok') throw new Error(started.status);
    const targetEpoch = drawn ?? started.rotation.targetEpoch;
    if (drawn) await db.update(driveRotations).set({ targetEpoch });
    const run = {
        workspaceId: owner.workspaceId,
        userId: owner.userId,
        rootId: item.id,
        targetEpoch,
    };
    return {
        targetEpoch,
        /* Gives one item a new key under its parent's present one. */
        async rekey(from: Item, parent: Item): Promise<Item> {
            const key = generateKey();
            const row = await rowOf(from.id);
            const next = { ...from, key, epoch: targetEpoch };
            const done = await signed.rotateNodes({
                ...run,
                nodes: [
                    {
                        id: from.id,
                        changeSeq: row.changeSeq!,
                        parentKeyEpoch: parent.epoch,
                        keyEnvelope: await my.wrapped(from.id, key, targetEpoch, parent),
                        rotated: {
                            metadataEnvelope: await my.named(
                                from.id,
                                key,
                                row.metadataVersion,
                                'Re-keyed',
                            ),
                            versions: await my.resealed(from, key),
                            shares: [],
                            links: [],
                            unsealableLinks: [],
                        },
                    },
                ],
            });
            expect(done[0]!.status).toBe('ok');
            return next;
        },
        async rewrap(item: Item, parent: Item) {
            const done = await signed.rotateNodes({
                ...run,
                nodes: [
                    {
                        id: item.id,
                        changeSeq: (await rowOf(item.id)).changeSeq!,
                        parentKeyEpoch: parent.epoch,
                        keyEnvelope: await my.wrapped(item.id, item.key, item.epoch, parent),
                        rotated: null,
                    },
                ],
            });
            expect(done[0]!.status).toBe('ok');
        },
        finish: () =>
            rotations.finishRotation({
                workspaceId: owner.workspaceId,
                rootId: item.id,
                targetEpoch,
            }),
    };
}

describe('a key someone else replaced', () => {
    test('garbage sent again and again, then the old folder deleted forever: all of it still opens', async () => {
        const old = await my.folder(shared, 'Old');
        const album = await my.folder(old, 'Album');
        const inner = await my.folder(album, 'Inner');
        const photo = await my.file(inner, 'photo.jpg');
        for (let sent = 0; sent < 3; sent++) await spoil(album, shared);
        await deleteForever(old.id);
        expect(await rowOf(old.id)).toBeUndefined();

        expect(await my.opens(album.id, shared.key)).toBeNull();
        const [key] = await my.keptKeys(album.id);
        const innerKey = await my.opens(inner.id, key!);
        const photoKey = await my.opens(photo.id, innerKey!);
        expect(await my.version(photo.id, photoKey!)).toBe(1000);
    });

    test('a different key that opens is kept beside the first, with nothing written under it yet', async () => {
        const album = await my.folder(shared, 'Album');
        const photo = await my.file(album);
        const swapped = generateKey();
        await ok(my.move(album, shared, carol.userId, { key: swapped }));
        await spoil(album, shared);
        const keys = await my.keptKeys(album.id);
        expect(keys).toHaveLength(2);
        expect(my.among(keys, swapped)).toBe(true);
        expect(
            await my.opens(
                photo.id,
                keys.find((key) => my.among([key], album.key))!,
            ),
        ).not.toBe(null);
    });

    test('a version sent from a device that had her file key opens, sent after it was replaced', async () => {
        const doc = await my.file(shared);
        const hers = { ...doc, key: generateKey() };
        await ok(my.move(doc, shared, carol.userId, { key: hers.key }));
        await spoil(doc, shared);
        await (await my.upload({ onto: hers })).finish();
        const sizes = [];
        for (const key of await my.keptKeys(doc.id)) sizes.push(await my.version(doc.id, key));
        expect(sizes).toContain(1000);
    });

    test('an item moved out of a folder with her key opens through that key, the folder gone', async () => {
        const album = await my.folder(shared, 'Album');
        const hers = { ...album, key: generateKey() };
        await ok(my.move(album, shared, carol.userId, { key: hers.key }));
        const mine = await my.folder(root, 'Mine');
        await ok(my.move(mine, hers, owner.userId, { changeSeq: 'seen' }));
        await spoil(mine, shared);
        await deleteForever(album.id);
        expect(my.among(await my.keptKeys(mine.id), mine.key)).toBe(true);
    });

    test('a folder’s own bytes sent again under another folder don’t hide the wrap they were', async () => {
        const a = await my.folder(shared, 'A');
        const b = await my.folder(shared, 'B');
        const p = await my.folder(b, 'P');
        const child = await my.folder(p, 'Child');
        // Sealed under B, so garbage under A: equal bytes, another wrap.
        await ok(my.move(p, a, carol.userId, { envelope: (await rowOf(p.id)).keyEnvelope! }));
        await spoil(child, shared);
        await deleteForever(p.id);
        expect(my.among(await my.keptKeys(child.id), child.key)).toBe(true);
    });

    test('a wrap put in place before the key it opens under doesn’t end the path there', async () => {
        const a = await my.folder(shared, 'A');
        const b = await my.folder(shared, 'B');
        const p = await my.folder(a, 'P');
        const early = await my.folder(p, 'Early');
        const hersP = { ...p, key: generateKey() };
        const hersB = { ...b, key: generateKey() };
        // P goes under B wrapped with a key B doesn't have yet, and a child's path is copied then.
        await ok(
            my.move(p, b, carol.userId, {
                envelope: await my.wrapped(p.id, hersP.key, p.epoch, hersB),
            }),
        );
        await spoil(early, shared);
        // B gets that key: P opens now, and the owner's device writes under it.
        await ok(my.move(b, shared, carol.userId, { key: hersB.key }));
        const child = await my.folder(hersP, 'Child');
        await spoil(child, shared);
        await deleteForever(b.id);
        expect(my.among(await my.keptKeys(child.id), child.key)).toBe(true);
    });

    test('moved out and back, the way back garbage: it opens from where it was first', async () => {
        const a = await my.folder(shared, 'A');
        const b = await my.folder(shared, 'B');
        const item = await my.folder(a, 'Item');
        await ok(my.move(item, b, carol.userId));
        await spoil(item, a);
        expect(my.among(await my.keptKeys(item.id), item.key)).toBe(true);
        expect((await keysOf(item.id)).map((key) => key.parentId).sort()).toEqual(
            [a.id, b.id].sort(),
        );
    });

    test('a folder above moved between, with garbage: the path goes by the key kept for it', async () => {
        const a = await my.folder(shared, 'A');
        const b = await my.folder(a, 'B');
        const item = await my.folder(b, 'Item');
        await spoil(a, shared);
        await spoil(item, shared);
        await ok(my.move(b, shared, carol.userId));
        await deleteForever(a.id);
        expect(my.among(await my.keptKeys(item.id), item.key)).toBe(true);
        expect(my.among(await my.keptKeys(b.id), b.key)).toBe(true);
    });

    test('each kept key says whose write replaced it', async () => {
        const dan = await account();
        const item = await my.folder(shared);
        await spoil(item, shared);
        await spoil(item, shared, dan.userId);
        const by = (await keysOf(item.id)).sort((a, b) => a.replacedSeq - b.replacedSeq);
        expect(by.map((key) => key.replacedBy)).toEqual([carol.userId, dan.userId]);
    });

    test('what is in a folder with 10,000 kept keys can still be moved, and opens', async () => {
        const album = await my.folder(shared);
        const item = await my.folder(album);
        await spoil(album, shared);
        await db.execute(sql`
            insert into drive_kept_keys
            select node_id, -n, workspace_id, substr(key_envelope, 1, 64) || int8send(n), key_epoch,
                   parent_id, parent_key_epoch, replaced_by, by_other, repaired
            from drive_kept_keys, generate_series(1, 10000) n`);
        await spoil(item, shared);
        await deleteForever(album.id);
        expect(my.among(await my.keptKeys(item.id), item.key)).toBe(true);
    });

    test('a hundred times: then only the owner moves, restores or renames it, until it is settled', async () => {
        const old = await my.folder(shared, 'Old');
        const item = await my.folder(old, 'Item');
        const other = await my.folder(old, 'Other');
        await ok(my.rename(item, carol.userId, 'Hers'));
        for (let sent = 1; sent < drive.MAX_KEPT_BY_OTHERS; sent++) await spoil(item, old);
        const was = await rowOf(item.id);
        const refused = { status: 'too-many-kept' };
        const dan = await account();
        for (const by of [carol.userId, dan.userId]) {
            expect(await my.move(item, shared, by)).toEqual(refused);
            expect(await my.rename(item, by, 'Again')).toEqual(refused);
        }
        // Nothing was written, and nothing beside it is held up.
        expect(await rowOf(item.id)).toEqual(was);
        expect(await keysOf(item.id)).toHaveLength(drive.MAX_KEPT_BY_OTHERS - 1);
        await ok(my.move(other, shared, carol.userId));
        // The owner may, with a released app too, and that counts for nobody.
        await ok(my.move(item, old, owner.userId));
        await ok(my.rename(item, owner.userId, 'Mine'));
        expect(await my.move(item, old, carol.userId)).toEqual(refused);
        const toRoot = { parentKeyEpoch: root.epoch, keyEnvelope: garbage() };
        for (const id of [item.id, old.id])
            await ok(
                drive.trashNode({
                    workspaceId: owner.workspaceId,
                    nodeId: id,
                    writer: owner.userId,
                }),
            );
        const restore = (writer: string) =>
            drive.restoreNode({
                workspaceId: owner.workspaceId,
                writer,
                nodeId: item.id,
                toRoot,
            });
        expect(await restore(carol.userId)).toEqual(refused);
        await ok(restore(owner.userId));
        expect(await my.confirm(item.id, await seqOf(item.id))).toBe('confirmed');
        await ok(my.move(item, shared, carol.userId));
    });
});

describe('the owner’s own moves', () => {
    test('naming the item’s change number keep nothing; a released app’s, naming none, do', async () => {
        const a = await my.folder(root, 'A');
        await ok(my.move(a, shared, owner.userId, { changeSeq: 'seen' }));
        await ok(my.rename(a, owner.userId, 'New', 'seen'));
        expect([await keysOf(a.id), await namesOf(a.id)]).toEqual([[], []]);
        const b = await my.folder(root, 'B');
        await ok(my.move(b, shared, owner.userId));
        await ok(my.rename(b, owner.userId, 'New'));
        expect(my.among(await my.keptKeys(b.id), b.key)).toBe(true);
        expect(await namesOf(b.id)).toHaveLength(1);
    });

    test('a phone that still holds her key moves the folder after the right one is back', async () => {
        const album = await my.folder(shared, 'Album');
        const inside = await my.folder(album);
        const hers = { ...album, key: generateKey() };
        await ok(my.move(album, shared, carol.userId, { key: hers.key }));
        const phoneSaw = await seqOf(album.id);
        await ok(my.move(album, shared, carol.userId));
        // Every device is shown that it was swapped meanwhile, though the right key is in place.
        expect(my.among(await my.keptKeys(album.id), hers.key)).toBe(true);
        // A newer phone names the number it opened the key at, and is sent to read again.
        const late = await my.move(hers, root, owner.userId, { changeSeq: phoneSaw });
        expect(late).toMatchObject({ status: 'stale', node: { changeSeq: await seqOf(album.id) } });
        expect((await my.rename(hers, owner.userId, 'Mine', phoneSaw)).status).toBe('stale');
        // A released one names only the epoch, which is the same for both keys.
        await ok(my.move(hers, root, owner.userId));
        expect(await my.opens(inside.id, hers.key)).toBeNull();
        expect(my.among(await my.keptKeys(album.id), album.key)).toBe(true);
    });

    test('on an item with a kept key, only wrapping the same one again leaves it to be confirmed', async () => {
        const after = async (how: { changeSeq?: 'seen'; sameKey?: boolean }) => {
            const item = await my.folder(shared);
            await ok(my.move(item, shared, carol.userId));
            await ok(my.move(item, shared, owner.userId, how));
            return my.confirm(item.id, await seqOf(item.id));
        };
        expect(await after({ changeSeq: 'seen', sameKey: true })).toBe('confirmed');
        // Not said, it may have put a kept key back, over garbage or another key alike.
        expect(await after({ changeSeq: 'seen' })).toBe('needs-new-keys');
        // A released app names no number: it only moved the item.
        expect(await after({})).toBe('confirmed');
    });

    test('putting a key back is refused once the item changed since it was looked at', async () => {
        const item = await my.folder(shared);
        await spoil(item, shared);
        const seen = await seqOf(item.id);
        await ok(my.move(item, shared, carol.userId));
        expect(await my.move(item, shared, owner.userId, { changeSeq: seen })).toMatchObject({
            status: 'stale',
            node: { id: item.id, changeSeq: await seqOf(item.id) },
        });
    });
});

/*
 * Two keys with one epoch: putting the right one back refuses nobody who still has the other, until
 * the folder has new keys. Her key may be long replaced by then, with nothing yet written under it.
 */
test.each(['over her key', 'over garbage she sent after it'])(
    'a key put back %s, a stale device writing under hers, finished by a third device',
    async (how) => {
        const album = await my.folder(shared, 'Album');
        const inside = await my.folder(album, 'Inside');
        const mine = await my.folder(root, 'Mine');
        const hers = { ...album, key: generateKey() };
        await ok(my.move(album, shared, carol.userId, { key: hers.key }));
        if (how !== 'over her key') await spoil(album, shared);
        // The laptop puts the folder right, then closes before it changes the keys.
        await ok(my.move(album, shared, owner.userId, { changeSeq: 'seen' }));
        // A phone opened the folder in between, and still has her key: new things, and an item of its own
        // whose number it names truly.
        const made = await my.folder(hers, 'Made');
        const sent = await (await my.upload({ into: hers })).finish();
        await ok(my.move(mine, hers, owner.userId, { changeSeq: 'seen' }));
        expect(await keysOf(mine.id)).toEqual([]);

        // Another device, with nothing but what is served.
        expect(await my.confirm(album.id, await seqOf(album.id))).toBe('needs-new-keys');
        const item = (await my.kept()).items.find((entry) => entry.node.id === album.id);
        expect(item?.needsNewKeys).toBe(true);
        const keys = await my.keptKeys(album.id);
        const opened = async (id: string) => {
            for (const key of keys) {
                const found = await my.opens(id, key);
                if (found) return found;
            }
            throw new Error('Lost.');
        };
        const inner: Item[] = [];
        for (const child of [inside, made, mine])
            inner.push({ ...child, key: await opened(child.id) });
        const run = await start(album);
        const now = await run.rekey(album, shared);
        // Passing over what doesn't open under the folder's own key is not finishing.
        await run.rekey(inner[0]!, now);
        expect(await run.finish()).toBe(false);
        expect(my.among(await my.keptKeys(album.id), hers.key)).toBe(true);
        for (const child of inner.slice(1)) await run.rekey(child, now);
        await run.rekey({ ...sent, key: await opened(sent.id) }, now);
        expect(await run.finish()).toBe(true);
        expect(await keysOf(album.id)).toEqual([]);
        for (const child of [inside, made, mine, sent])
            expect(await my.opens(child.id, now.key)).not.toBeNull();
        // And the phone is told at last.
        const x = await my.folder(root);
        expect((await my.move(x, hers, owner.userId, { changeSeq: 'seen' })).status).toBe('stale');
    },
);

describe('a restore to the top folder', () => {
    async function inTrash() {
        const old = await my.folder(shared, 'Old');
        const item = await my.folder(old, 'Item');
        for (const id of [item.id, old.id])
            await ok(
                drive.trashNode({
                    workspaceId: owner.workspaceId,
                    nodeId: id,
                    writer: owner.userId,
                }),
            );
        return { old, item };
    }
    test('from a newer app of the owner’s keeps nothing, and is refused once the item changed', async () => {
        const { item } = await inTrash();
        const toRoot = {
            parentKeyEpoch: root.epoch,
            keyEnvelope: await my.wrapped(item.id, item.key, item.epoch, root),
            keyEpoch: item.epoch,
        };
        const restore = (changeSeq: number) =>
            drive.restoreNode({
                workspaceId: owner.workspaceId,
                writer: owner.userId,
                nodeId: item.id,
                toRoot: { ...toRoot, changeSeq },
            });
        const seen = await seqOf(item.id);
        expect((await restore(seen - 1)).status).toBe('stale');
        await ok(restore(seen));
        expect(await keysOf(item.id)).toEqual([]);
    });
    test('from a released app, which names no number, keeps the key it replaces', async () => {
        const { old, item } = await inTrash();
        await ok(
            drive.restoreNode({
                workspaceId: owner.workspaceId,
                writer: owner.userId,
                nodeId: item.id,
                toRoot: { parentKeyEpoch: root.epoch, keyEnvelope: garbage() },
            }),
        );
        await ok(
            drive.purgeNode({
                workspaceId: owner.workspaceId,
                nodeId: old.id,
                writer: owner.userId,
            }),
        );
        expect(my.among(await my.keptKeys(item.id), item.key)).toBe(true);
    });
});

describe('a name', () => {
    test('replaced by garbage, twice, is kept once, with who wrote it', async () => {
        const item = await my.folder(shared, 'Taxes');
        const was = await rowOf(item.id);
        await ok(my.rename(item, carol.userId, garbage(296)));
        await ok(my.rename(item, carol.userId, garbage(296)));
        const names = await namesOf(item.id);
        expect(names).toHaveLength(1);
        expect(names[0]).toMatchObject({
            keyEpoch: item.epoch,
            metadataSignerId: owner.userId,
            metadataSignature: was.metadataSignature,
        });
        expect(
            await my.name(names[0]!.metadataEnvelope, item.id, names[0]!.metadataVersion, item.key),
        ).toBe('Taxes');
    });

    test('each person gave is kept from the next, and only one’s own later one goes', async () => {
        const dan = await account();
        const item = await my.folder(shared, 'First');
        await ok(my.rename(item, carol.userId, 'Carol’s'));
        await ok(my.rename(item, dan.userId, garbage(296)));
        await ok(my.rename(item, dan.userId, 'Dan’s'));
        await ok(my.rename(item, dan.userId, 'Dan’s again'));
        await ok(my.rename(item, owner.userId, 'Second'));
        await ok(my.rename(item, owner.userId, 'Third'));
        await ok(my.rename(item, carol.userId, garbage(296)));
        const names = await Promise.all(
            (await namesOf(item.id)).map((row) =>
                my.name(row.metadataEnvelope, item.id, row.metadataVersion, item.key),
            ),
        );
        expect(new Set(names)).toEqual(new Set(['First', 'Carol’s', 'Dan’s again', 'Third']));
        expect(names).toHaveLength(4);
    });

    test('of an item with a kept key is kept from the owner’s own rename: it says which key is right', async () => {
        const item = await my.folder(shared, 'Taxes');
        const hers = { ...item, key: generateKey() };
        // With nothing kept, the owner's newer app leaves no name behind.
        await ok(my.rename(item, owner.userId, 'Taxes 2026', 'seen'));
        expect(await namesOf(item.id)).toEqual([]);
        await ok(my.move(item, shared, carol.userId, { key: hers.key }));
        await ok(my.rename(hers, owner.userId, 'Mine', 'seen'));
        const [name, ...more] = await namesOf(item.id);
        expect(more).toEqual([]);
        expect(name!.byOther).toBe(false);
        const { metadataEnvelope, metadataVersion } = name!;
        expect(await my.name(metadataEnvelope, item.id, metadataVersion, item.key)).toBe(
            'Taxes 2026',
        );
    });

    test('refused as stale keeps nothing', async () => {
        const item = await my.folder(shared);
        const refused = await signed.renameNode({
            workspaceId: owner.workspaceId,
            nodeId: item.id,
            userId: carol.userId,
            metadataVersion: 7,
            keyEpoch: item.epoch,
            metadataEnvelope: garbage(296),
        });
        expect(refused.status).toBe('stale');
        expect(await namesOf(item.id)).toEqual([]);
    });
});

describe('confirming', () => {
    test('drops what was kept for that item, and the steps only it needed', async () => {
        const a = await my.folder(shared, 'A');
        const deep = await my.folder(a, 'Deep');
        const one = await my.folder(deep);
        const two = await my.folder(a);
        await ok(my.move(one, shared, carol.userId));
        await ok(my.move(two, shared, carol.userId));
        await ok(my.rename(one, carol.userId, 'Hers'));
        expect(await my.confirm(one.id, await seqOf(one.id))).toBe('confirmed');
        expect(await keysOf(one.id)).toEqual([]);
        expect(await namesOf(one.id)).toEqual([]);
        const steps = await db.select().from(driveKeptSteps);
        expect(new Set(steps.map((step) => step.nodeId))).toEqual(
            new Set([a.id, shared.id, root.id]),
        );
        expect(my.among(await my.keptKeys(two.id), two.key)).toBe(true);
        expect(await my.confirm(two.id, await seqOf(two.id))).toBe('confirmed');
        expect(await db.select().from(driveKeptSteps)).toEqual([]);
        // Again, from another device.
        expect(await my.confirm(two.id, await seqOf(two.id))).toBe('confirmed');
    });

    test('frees steps that lead round in a circle', async () => {
        const a = await my.folder(shared, 'A');
        const b = await my.folder(a, 'B');
        const inB = await my.folder(b);
        const inA = await my.folder(a);
        await ok(my.move(inB, shared, carol.userId)); // B under A
        await ok(my.move(b, shared, owner.userId, { changeSeq: 'seen' }));
        await ok(my.move(a, b, owner.userId, { changeSeq: 'seen' }));
        await ok(my.move(inA, shared, carol.userId)); // A under B
        expect(my.among(await my.keptKeys(inA.id), inA.key)).toBe(true);
        expect(await my.confirm(inA.id, await seqOf(inA.id))).toBe('confirmed');
        expect(my.among(await my.keptKeys(inB.id), inB.key)).toBe(true);
        expect(await my.confirm(inB.id, await seqOf(inB.id))).toBe('confirmed');
        expect(await db.select().from(driveKeptSteps)).toEqual([]);
    });

    test('loses a race with a garbage move: the key stays', async () => {
        const item = await my.folder(shared);
        await ok(my.move(item, shared, carol.userId));
        const seen = await seqOf(item.id);
        const late = await seqOf(root.id);
        expect(late).toBeLessThan(seen);
        // Her move holds the workspace's lock while the confirm waits for it.
        const outcome = await behindRow(
            {
                text: 'select 1 from workspaces where id = $1 for update',
                values: [owner.workspaceId],
            },
            () => my.confirm(item.id, seen),
            (held) =>
                held.query(
                    `with w as (update workspaces set change_seq = change_seq + 1 where id = $1
                                returning change_seq)
                     update drive_nodes set key_envelope = $3, change_seq = (select change_seq from w)
                     where id = $2`,
                    [owner.workspaceId, item.id, garbage()],
                ),
        );
        expect(outcome).toBe('stale');
        expect(my.among(await my.keptKeys(item.id), item.key)).toBe(true);
    });

    test('won by the confirm, the garbage move after it keeps the confirmed key', async () => {
        const item = await my.folder(shared);
        await ok(my.move(item, shared, carol.userId));
        expect(await my.confirm(item.id, await seqOf(item.id))).toBe('confirmed');
        await spoil(item, shared);
        expect(my.among(await my.keptKeys(item.id), item.key)).toBe(true);
    });

    test('names the item’s own number, no later one, and isn’t held up by what came into it', async () => {
        const album = await my.folder(shared);
        await ok(my.move(album, shared, carol.userId));
        const seen = await seqOf(album.id);
        const child = await my.folder(album);
        await my.upload({ into: album });
        expect(await my.confirm(album.id.toUpperCase(), await seqOf(child.id))).toBe('stale');
        expect(await keysOf(album.id)).toHaveLength(1);
        expect(await my.confirm(album.id, seen)).toBe('confirmed');
        expect(await my.opens(child.id, album.key)).not.toBeNull();
    });

    test('and reading are the owner’s alone', async () => {
        const item = await my.folder(shared);
        await spoil(item, shared);
        const ws = owner.workspaceId;
        expect(await keptRepair.listKept({ workspaceId: ws, userId: carol.userId })).toEqual({
            status: 'not-holder',
        });
        expect(await my.confirm(item.id, await seqOf(item.id), carol.userId)).toBe('not-holder');
        expect(await keptRepair.anyKept(ws, carol.userId)).toBe(false);
        expect(await keptRepair.anyKept(ws, owner.userId)).toBe(true);
        expect(await keysOf(item.id)).toHaveLength(1);
        // Nor does the owner of another drive confirm an item of this one.
        await holdKey(carol.workspaceId, carol.userId);
        const other = await keptRepair.confirmKept({
            workspaceId: carol.workspaceId,
            userId: carol.userId,
            items: [{ id: item.id, changeSeq: 1 }],
        });
        expect(other).toMatchObject({ results: [{ reason: 'not-found' }] });
        expect(await keysOf(item.id)).toHaveLength(1);
    });
});

describe('reading', () => {
    const rowsOn = (id: string, n: number) =>
        db.execute(sql`
            insert into drive_kept_keys
            select node_id, -n, workspace_id, key_envelope, key_epoch, parent_id, parent_key_epoch,
                   replaced_by, by_other, repaired
            from drive_kept_keys, generate_series(1, ${n}) n where node_id = ${id}`);
    const page = async (ask: { after?: string; item?: string } = {}) => {
        const next = await keptRepair.listKept({
            workspaceId: owner.workspaceId,
            userId: owner.userId,
            ...ask,
        });
        if (next.status !== 'ok') throw new Error(next.status);
        return next;
    };

    test('a page ends once it has many rows, and never splits an item', async () => {
        const items = [];
        for (let at = 0; at < 3; at++) items.push(await my.folder(shared));
        items.sort((a, b) => (a.id < b.id ? -1 : 1));
        for (const item of items) await spoil(item, shared);
        await rowsOn(items[0]!.id, 600);
        await rowsOn(items[1]!.id, 600);
        await rowsOn(items[2]!.id, 2 * keptRepair.KEPT_PAGE_ROWS);
        const sizes = [];
        let after: string | undefined;
        do {
            const next = await page({ after });
            sizes.push(next.items.map((item) => item.keys.length));
            after = next.nextCursor ?? undefined;
        } while (after);
        expect(sizes).toEqual([[601], [601], [2 * keptRepair.KEPT_PAGE_ROWS + 1]]);
    });

    /* As many more wraps above what was kept from `folder`, numbered from `from`. */
    const stepsFor = (folder: Item, from: number, rows: number) =>
        db.execute(sql`
            insert into drive_kept_steps
            select s.*, n.* from (
                select workspace_id, node_id, key_epoch from drive_kept_steps
                where node_id = ${folder.id} limit 1) s,
            lateral (
                select substr(key_envelope, 1, 64) || int8send(n), parent_id, parent_key_epoch, previous
                from generate_series(${from}::int, ${from + rows - 1}::int) n,
                     (select * from drive_kept_steps where node_id = ${folder.id} limit 1) t) n`);

    test('a page has every folder above its items as it is now, with what is kept for it', async () => {
        const album = await my.folder(shared, 'Album');
        const [item, beside] = [await my.folder(album), await my.folder(album)];
        await ok(my.move(album, shared, carol.userId, { key: generateKey() }));
        await ok(my.rename(album, carol.userId, garbage(296)));
        await spoil(item, album);
        const next = await page();
        expect(next.items.map(({ node }) => node.id).sort()).toEqual([album.id, item.id].sort());
        expect(next.above.map(({ node }) => node.id).sort()).toEqual([root.id, shared.id].sort());
        // Alone, its folder is above it, with the one right key that opens the item's own.
        const alone = await page({ item: item.id });
        expect(alone.items.map(({ node }) => node.id)).toEqual([item.id]);
        expect(alone.nextCursor).toBeNull();
        const folder = alone.above.find(({ node }) => node.id === album.id)!;
        expect([folder.keys.length, folder.names.length]).toEqual([1, 1]);
        const key = await my.keyUnder(folder.keys[0]!, shared.key);
        expect(my.among([key!], album.key)).toBe(true);
        expect((await page({ item: beside.id })).items).toEqual([]);
    });

    test('too much above several items makes smaller pages; above one alone, it is cut', async () => {
        const items = [];
        const folders = [];
        for (let at = 0; at < 4; at++) {
            const folder = await my.folder(shared);
            const item = await my.folder(folder);
            await spoil(item, shared);
            folders.push(folder);
            items.push(item.id);
        }
        items.sort();
        for (const folder of folders) await stepsFor(folder, 1, keptRepair.KEPT_PAGE_AROUND * 0.4);
        const pages = [];
        for (let after: string | undefined; ;) {
            const next = await page({ after });
            expect(next.cut).toBe(false);
            expect(next.steps.length).toBeLessThanOrEqual(keptRepair.KEPT_PAGE_AROUND);
            pages.push(next.items.map(({ node }) => node.id));
            if (!next.nextCursor) break;
            after = next.nextCursor;
        }
        expect(pages).toEqual([items.slice(0, 2), items.slice(2)]);

        const most = keptRepair.KEPT_ALONE_AROUND;
        await stepsFor(folders[0]!, 1 + keptRepair.KEPT_PAGE_AROUND * 0.4, most);
        const alone = [];
        for (const id of items) alone.push(await page({ item: id }));
        expect(alone.filter(({ cut }) => cut)).toHaveLength(1);
        for (const { steps } of alone) expect(steps.length).toBeLessThanOrEqual(most + 1);
    }, 60_000);

    test('of a path too long to send, the nearest steps are there and the farthest are not', async () => {
        const near = await my.folder(shared, 'Near');
        const item = await my.folder(near);
        await spoil(item, shared);
        await stepsFor(root, 1, keptRepair.KEPT_ALONE_AROUND + 10);
        const { cut, steps } = await page({ item: item.id });
        expect(cut).toBe(true);
        const at = steps.map((step) => step.node_id);
        expect(at.slice(0, 2)).toEqual([near.id, shared.id]);
        expect(new Set(at.slice(2))).toEqual(new Set([root.id]));
    }, 60_000);

    test('a folder an item came from is above it too, for as long as it has the key it had', async () => {
        const outer = await my.folder(shared, 'Outer');
        const from = await my.folder(outer, 'From');
        const item = await my.folder(from);
        await spoil(item, root, owner.userId);
        const above = async () =>
            new Set((await page({ item: item.id })).above.map(({ node }) => node.id));
        expect(await above()).toEqual(new Set([root.id, shared.id, outer.id, from.id]));
        const change = await start(from);
        await change.rekey(from, outer);
        await change.finish();
        expect(await above()).toEqual(new Set([root.id]));
    });

    test('passes over, and isn’t announced for, what is inside a folder deleted forever', async () => {
        const gone = await my.folder(shared, 'Gone');
        const inside = await my.folder(gone);
        await spoil(inside, gone);
        const ws = owner.workspaceId;
        await ok(drive.trashNode({ workspaceId: ws, nodeId: gone.id, writer: owner.userId }));
        await ok(drive.purgeNode({ workspaceId: ws, nodeId: gone.id, writer: owner.userId }));
        // The worker hasn't come to what was inside.
        expect(await keysOf(inside.id)).toHaveLength(1);
        expect((await page()).items).toEqual([]);
        expect(await keptRepair.anyKept(ws, owner.userId)).toBe(false);
        const item = await my.folder(shared);
        await spoil(item, shared);
        expect((await page()).items.map(({ node }) => node.id)).toEqual([item.id]);
        expect(await keptRepair.anyKept(ws, owner.userId)).toBe(true);
    });
});

describe('a key change by an app that knows nothing of kept rows', () => {
    test('the old key is never put back, and a later garbage move is still repaired', async () => {
        const item = await my.folder(shared);
        await ok(my.move(item, shared, carol.userId));
        await ok(my.rename(item, carol.userId, 'Hers'));
        const run = await start(item);
        const now = await run.rekey(item, shared);
        // The name is under a key the item no longer has; the key stays for what is inside.
        expect(await namesOf(item.id)).toEqual([]);
        expect(my.among(await my.keptKeys(item.id), item.key)).toBe(true);
        expect(await my.confirm(item.id, await seqOf(item.id))).toBe('rotating');
        expect((await my.move(item, shared, owner.userId)).status).toBe('stale');
        expect(await run.finish()).toBe(true);
        expect(await keysOf(item.id)).toEqual([]);
        expect(await db.select().from(driveKeptSteps)).toEqual([]);
        // The key Carol had, sent back by a device that still has it.
        const refused = await my.move(item, shared, owner.userId, {
            changeSeq: await seqOf(item.id),
        });
        expect(refused).toMatchObject({ status: 'stale', node: { keyEpoch: run.targetEpoch } });
        await spoil(now, shared);
        expect(my.among(await my.keptKeys(item.id), now.key)).toBe(true);
    });

    test('re-keyed from her key, then stuck: the first key still opens what is inside', async () => {
        const album = await my.folder(shared);
        const inner = await my.folder(album, 'Inner');
        const hers = { ...album, key: generateKey() };
        await ok(my.move(album, shared, carol.userId, { key: hers.key }));
        const run = await start(album);
        const now = await run.rekey(hers, shared);
        expect(await run.finish()).toBe(false);
        const [first] = await my.keptKeys(album.id);
        const innerKey = await my.opens(inner.id, first!);
        expect(innerKey).not.toBeNull();
        // A newer device finishes with it.
        await run.rekey({ ...inner, key: innerKey! }, now);
        expect(await run.finish()).toBe(true);
        expect(await keysOf(album.id)).toEqual([]);
    });

    test('an item it only wraps again keeps its rows: the key is still the item’s', async () => {
        const high = await my.folder(shared, 'High', carol.userId, drive.LOW_EPOCH_MAX);
        await ok(my.rename(high, carol.userId, 'Hers'));
        await ok(my.move(high, shared, carol.userId));
        const run = await start(shared, 50);
        const now = await run.rekey(shared, root);
        await run.rewrap(high, now);
        expect(await run.finish()).toBe(true);
        expect(await namesOf(high.id)).toHaveLength(1);
        expect(my.among(await my.keptKeys(high.id), high.key)).toBe(true);
    });

    test('moved while its folder is re-keyed and it isn’t: the path goes by the previous key', async () => {
        const album = await my.folder(shared);
        const item = await my.folder(album);
        const run = await start(shared);
        const sharedNow = await run.rekey(shared, root);
        await run.rekey(album, sharedNow);
        await spoil(item, sharedNow);
        expect(my.among(await my.keptKeys(item.id), item.key)).toBe(true);
    });
});

describe('a family’s folder', () => {
    async function family() {
        const { areaIds } = await createTestFamily({
            organizerId: owner.userId,
            members: [{ userId: carol.userId }],
        });
        const area = areaIds[0]!;
        await holdKey(area, owner.userId);
        await holdKey(area, carol.userId);
        const folder = driveOf(area, owner.userId);
        return { folder, top: await folder.root() };
    }

    test('keeps what a member replaces and not what a manager does; managers alone read it', async () => {
        const { folder, top } = await family();
        const a = await folder.folder(top);
        const b = await folder.folder(top);
        await ok(folder.move(a, b, owner.userId, { changeSeq: 'seen' }));
        expect(await keysOf(a.id)).toEqual([]);
        await ok(folder.move(b, top, carol.userId, { envelope: garbage() }));
        await ok(folder.rename(b, carol.userId, garbage(296)));
        expect(folder.among(await folder.keptKeys(b.id), b.key)).toBe(true);
        expect(await namesOf(b.id)).toHaveLength(1);
        const area = folder.workspaceId;
        expect(await keptRepair.listKept({ workspaceId: area, userId: carol.userId })).toEqual({
            status: 'not-holder',
        });
        expect(await folder.confirm(b.id, await seqOf(b.id), carol.userId)).toBe('not-holder');
        expect(await keptRepair.anyKept(area, carol.userId)).toBe(false);
    });

    test('managing one family exempts nobody in another drive', async () => {
        // Carol manages a family of her own; the owner's drive is not its folder.
        await createTestFamily({ organizerId: carol.userId });
        const item = await my.folder(shared);
        await ok(my.move(item, shared, carol.userId, { changeSeq: 'seen' }));
        expect(await keysOf(item.id)).toHaveLength(1);
    });

    test('a member’s restore to the top folder keeps the key it replaces', async () => {
        const { folder, top } = await family();
        const old = await folder.folder(top);
        const item = await folder.folder(old);
        for (const id of [item.id, old.id])
            await ok(
                drive.trashNode({
                    workspaceId: folder.workspaceId,
                    nodeId: id,
                    writer: carol.userId,
                }),
            );
        await ok(
            drive.restoreNode({
                workspaceId: folder.workspaceId,
                writer: carol.userId,
                nodeId: item.id,
                toRoot: {
                    parentKeyEpoch: top.epoch,
                    keyEnvelope: garbage(),
                    keyEpoch: item.epoch,
                },
            }),
        );
        expect(folder.among(await folder.keptKeys(item.id), item.key)).toBe(true);
    });
});

describe('deleting', () => {
    test('an item forever takes its rows, and leaves the steps another needs', async () => {
        const a = await my.folder(shared);
        const gone = await my.folder(a);
        const stays = await my.folder(a);
        await spoil(gone, shared);
        await ok(my.rename(gone, carol.userId, garbage(296)));
        await spoil(stays, shared);
        await ok(
            drive.trashNode({
                workspaceId: owner.workspaceId,
                nodeId: gone.id,
                writer: owner.userId,
            }),
        );
        await ok(
            drive.purgeNode({
                workspaceId: owner.workspaceId,
                nodeId: gone.id,
                writer: owner.userId,
            }),
        );
        expect(await keysOf(gone.id)).toEqual([]);
        expect(await namesOf(gone.id)).toEqual([]);
        expect(my.among(await my.keptKeys(stays.id), stays.key)).toBe(true);
    });

    test('a clean-up of what a run made takes their rows too, for good as the Trash does', async () => {
        const ws = owner.workspaceId;
        const top = await my.folder(shared, 'Extracted');
        const inside = await my.file(top);
        const copy = await my.file(shared, 'Copy');
        // Moved to where they were: kept rows, and still where and as they were made.
        for (const [item, into] of [
            [top, shared],
            [inside, top],
            [copy, shared],
        ] as const)
            await spoil(item, into);
        const versionOf = async (item: Item) => (await rowOf(item.id)).currentVersionId!;
        const made = madeWith(
            madeWith(nothingMade(), {
                id: top.id,
                parentId: shared.id,
                metadataVersion: 1,
                versionId: null,
            }),
            {
                id: inside.id,
                parentId: top.id,
                metadataVersion: 1,
                versionId: await versionOf(inside),
            },
        );
        const trashed = await drive.trashNode({
            workspaceId: ws,
            nodeId: top.id,
            writer: owner.userId,
        });
        if (trashed.status !== 'ok') throw new Error(trashed.status);
        const [outcome] = await drive.purgeNodes({
            workspaceId: ws,
            nodeIds: [top.id],
            writer: owner.userId,
            made: new Map([[top.id, { ...made, trashedAt: trashed.node.trashedAt! }]]),
        });
        expect(outcome).toMatchObject({ status: 'purged' });
        expect(await keysOf(top.id)).toEqual([]);
        while (await drive.purgeDescendants());
        const removed = await drive.removeUnsharedCopy({
            workspaceId: ws,
            nodeId: copy.id,
            versionId: await versionOf(copy),
            parentId: shared.id,
            metadataVersion: 1,
            writer: owner.userId,
        });
        expect(removed.status).toBe('deleted');
        for (const table of [driveKeptKeys, driveKeptSteps]) expect(await db.$count(table)).toBe(0);
    });

    test('the drive takes all of it, and the account of whoever replaced a key takes none', async () => {
        const item = await my.folder(shared);
        await spoil(item, shared);
        await ok(my.rename(item, carol.userId, garbage(296)));
        await deleteTestAccount(carol.userId);
        expect(my.among(await my.keptKeys(item.id), item.key)).toBe(true);
        await db.delete(workspaces).where(eq(workspaces.id, owner.workspaceId));
        for (const table of [driveKeptKeys, driveKeptNames, driveKeptSteps])
            expect(await db.$count(table)).toBe(0);
    });
});

test('2,000 items moved out of one folder share one path, and 200 are confirmed at once', async () => {
    const album = await my.folder(shared);
    const ids = Array.from({ length: 2000 }, () => crypto.randomUUID());
    const first = await my.folder(album);
    const seq = await seqOf(first.id);
    await db.execute(sql`
        insert into drive_nodes (id, workspace_id, parent_id, kind, key_epoch, parent_key_epoch,
                                 key_envelope, metadata_envelope, change_seq)
        select i.id, n.workspace_id, n.parent_id, 'folder', n.key_epoch, n.parent_key_epoch,
               n.key_envelope, n.metadata_envelope, ${seq} + i.at
        from drive_nodes n,
             unnest(string_to_array(${ids.join(',')}, ',')::uuid[]) with ordinality i(id, at)
        where n.id = ${first.id}
    `);
    await db
        .update(workspaces)
        .set({ changeSeq: seq + ids.length })
        .where(eq(workspaces.id, owner.workspaceId));
    // What a move does before it writes, for all of them in one transaction: only the keeping counts here.
    await db.transaction(async (tx) => {
        for (const [at, nodeId] of ids.entries())
            await keepKey(tx, {
                workspaceId: owner.workspaceId,
                nodeId,
                writer: carol.userId,
                above: [root.id, shared.id, album.id],
                seen: false,
                changeSeq: seq + ids.length + at + 1,
            });
    });
    expect(await db.$count(driveKeptKeys)).toBe(2000);
    // The album, the shared folder and the top one.
    expect(await db.$count(driveKeptSteps)).toBe(3);
    const { items, steps } = await my.kept();
    expect(new Set(items.map((item) => item.node.id))).toEqual(new Set(ids));
    expect(steps).toHaveLength(3 * (2000 / keptRepair.KEPT_PAGE));
    for (let at = 0; at < ids.length; at += drive.MAX_NODE_BATCH) {
        const done = await keptRepair.confirmKept({
            workspaceId: owner.workspaceId,
            userId: owner.userId,
            items: ids
                .slice(at, at + drive.MAX_NODE_BATCH)
                .map((id, n) => ({ id, changeSeq: seq + at + n + 1 })),
        });
        if (done.status !== 'ok') throw new Error(done.status);
        expect(done.results.every((result) => result.status === 'confirmed')).toBe(true);
    }
    for (const table of [driveKeptKeys, driveKeptSteps]) expect(await db.$count(table)).toBe(0);
    expect(await db.$count(driveNodes)).toBeGreaterThan(2000);
}, 60_000);
