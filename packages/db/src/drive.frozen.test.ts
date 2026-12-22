import { randomBytes, randomUUID } from 'node:crypto';
import { generateKey } from '@hushos/crypto/drive';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, test } from 'vitest';
import { judgeKept } from '../../crypto/src/drive/kept';
import { judgeLook, type LookInput, type LookVerdict } from '../../crypto/src/drive/look';
import { closeDatabase, createTestFamily, resetDatabase, onVersion3 } from '../test/helpers';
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
import { listRekeysDue, rekeyDue } from './family-shares';
import * as keptRepair from './kept-repair';
import * as rotations from './rotations';
import {
    driveKeptKeys,
    driveKeptNames,
    driveKeptSteps,
    driveLinks,
    driveNodes,
    driveRotations,
    driveShares,
    driveUploads,
    fileVersions,
    workspaces,
} from './schema';

/*
 * Items that don't open in a key change (docs/drive-design.md): what the server lets a device do about
 * them, what it refuses from then on, and that the change ends. The envelopes are real ones, and what a
 * device makes of the server's look at them is the clients' own judgement (judgeLook).
 */
let owner: Account;
let carol: Account;
let my: ReturnType<typeof driveOf>;
let root: Item;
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

type Device = ReturnType<typeof driveOf>;
const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64url');
const seqOf = async (id: string) => (await rowOf(id)).changeSeq!;
const statusOf = async (done: Promise<{ status: string }>) => (await done).status;
async function family() {
    const { areaIds } = await createTestFamily({
        organizerId: owner.userId,
        members: [{ userId: carol.userId }],
    });
    for (const person of [owner, carol]) await holdKey(areaIds[0]!, person.userId);
    const folder = driveOf(areaIds[0]!, owner.userId);
    return { folder, top: await folder.root() };
}

/* What the server has for a device about these items, as the device is sent it. */
async function look(
    on: Device,
    items: readonly Item[],
    options: {
        by?: string;
        had?: { item: Item; keys: Uint8Array[]; whole?: boolean; changeSeq?: number }[];
        topKey?: Uint8Array;
    } = {},
) {
    const page = await keptRepair.lookAt({
        workspaceId: on.workspaceId,
        userId: options.by ?? on.owner,
        items: items.map(({ id }) => id),
        had: await Promise.all(
            (options.had ?? []).map(async ({ item, changeSeq }) => ({
                nodeId: item.id,
                keyEpoch: item.epoch,
                changeSeq: changeSeq ?? (await seqOf(item.id)),
            })),
        ),
    });
    if (page.status !== 'ok') throw new Error(page.status);
    const signer = (id: string | null) => (id ? { id } : null);
    const view = ({ node, needsNewKeys, keys, names }: (typeof page.above)[number]) => ({
        node: {
            id: node.id,
            parentId: node.parentId,
            keyEpoch: node.keyEpoch,
            parentKeyEpoch: node.parentKeyEpoch,
            keyEnvelope: b64(node.keyEnvelope!),
            prevKeyEnvelope: node.prevKeyEnvelope && b64(node.prevKeyEnvelope),
            prevKeyEpoch: node.prevKeyEpoch,
            prevParentKeyEpoch: node.prevParentKeyEpoch,
            metadataVersion: node.metadataVersion,
            metadataEnvelope: b64(node.metadataEnvelope!),
            metadataSigner: signer(node.metadataSignerId),
            metadataUnopened: node.metadataUnopened,
            origin: node.metadataOriginEnvelope && b64(node.metadataOriginEnvelope),
            trashedAt: node.trashedAt?.toISOString() ?? null,
            changeSeq: Number(node.changeSeq),
            envelopeSuite: 1,
        },
        needsNewKeys,
        keys: keys.map((key) => ({
            keyEpoch: key.key_epoch,
            keyEnvelope: b64(key.key_envelope),
            parentId: key.parent_id,
            parentKeyEpoch: key.parent_key_epoch,
            replacedBy: signer(key.replaced_by),
        })),
        names: names.map((name) => ({
            keyEpoch: name.key_epoch,
            metadataVersion: name.metadata_version,
            metadataEnvelope: b64(name.metadata_envelope),
            unopened: name.unopened,
        })),
    });
    const input: LookInput = {
        workspaceId: on.workspaceId,
        workspaceKeys: [{ version: 1, key: on.top }],
        family: options.topKey ? { version: 1, topKey: options.topKey } : null,
        known: (options.had ?? []).map(({ item, keys, whole = true }) => ({
            nodeId: item.id,
            keyEpoch: item.epoch,
            keys,
            whole,
        })),
        page: {
            items: page.items.map((item) => ({
                ...view(item),
                versions: item.versions.map((version) => ({
                    id: version.id,
                    objectId: version.object_id,
                    contentSuite: version.content_suite,
                    contentKeyEnvelope: b64(version.content_key_envelope),
                    origin: version.origin_envelope && b64(version.origin_envelope),
                    unopened: version.unopened,
                })),
                nameBefore: item.nameBefore && {
                    metadataVersion: item.nameBefore.metadataVersion,
                    metadataEnvelope: b64(item.nameBefore.envelope),
                },
            })),
            above: page.above.map(view),
            steps: page.steps.map((step) => ({
                nodeId: step.node_id,
                keyEpoch: step.key_epoch,
                keyEnvelope: b64(step.key_envelope),
                parentId: step.parent_id,
                parentKeyEpoch: step.parent_key_epoch,
                previous: step.previous,
            })),
            cut: page.cut,
        },
    };
    const { looks } = await judgeLook(input);
    return { page, input, looks };
}
/* A verdict without the item's id and number. */
const verdict = ({ id: _id, changeSeq: _seq, ...what }: LookVerdict) => what;
const judged = async (...args: Parameters<typeof look>) => (await look(...args)).looks.map(verdict);

/* A key change of `item` by one of `on`'s people. */
async function start(on: Device, item: Item, options: { by?: string; thaw?: boolean } = {}) {
    const userId = options.by ?? on.owner;
    const started = await rotations.startRotation({
        workspaceId: on.workspaceId,
        nodeId: item.id,
        startedBy: userId,
        frozen: options.thaw,
    });
    if (started.status !== 'ok') throw new Error(started.status);
    const { targetEpoch } = started.rotation;
    const run = { workspaceId: on.workspaceId, rootId: item.id, targetEpoch };
    type Sent = Partial<NonNullable<rotations.RotatedNodeInput['rotated']>>;
    /* One item's new key under its folder's, as sent; `epoch` for another than the target. */
    async function send(
        from: Item,
        parent: Item,
        options: { by?: string; epoch?: number; envelope?: Buffer; sent?: Sent } = {},
    ) {
        const key = generateKey();
        const row = await rowOf(from.id);
        const epoch = options.epoch ?? targetEpoch;
        const [done] = await signed.rotateNodes({
            ...run,
            userId: options.by ?? userId,
            nodes: [
                {
                    id: from.id,
                    changeSeq: row.changeSeq!,
                    parentKeyEpoch: parent.epoch,
                    keyEnvelope:
                        options.envelope ?? (await on.wrapped(from.id, key, epoch, parent)),
                    rotated: {
                        metadataEnvelope: await on.named(from.id, key, row.metadataVersion, 'Now'),
                        metadataSignature: null,
                        versions: await on
                            .resealed(from, key)
                            .then((all) => all.map((each) => ({ ...each, signature: null }))),
                        shares: [],
                        links: [],
                        unsealableLinks: [],
                        ...options.sent,
                    },
                },
            ],
        });
        return { status: done!.status, now: { ...from, key, epoch } };
    }
    return {
        ...run,
        send,
        async rekey(...args: Parameters<typeof send>) {
            const { status, now } = await send(...args);
            expect(status).toBe('ok');
            return now;
        },
        async freeze(target: Item, by = userId, changeSeq?: number) {
            const [done] = await rotations.freezeNodes({
                ...run,
                userId: by,
                nodes: [{ id: target.id, changeSeq: changeSeq ?? (await seqOf(target.id)) }],
            });
            return done!.status;
        },
        work: async () => (await rotations.listRotationWork(run)).nodes.map(({ id }) => id),
        finish: () => rotations.finishRotation(run),
    };
}
/* A folder in `into` whose key opens for nobody, as an editor plants one. */
async function planted(on: Device, into: Item, by: string): Promise<Item> {
    const id = randomUUID();
    const key = generateKey();
    const epoch = (await drive.allocateKeyEpochs(on.workspaceId, 1))!.from;
    const made = await signed.createFolders({
        workspaceId: on.workspaceId,
        userId: by,
        folders: [
            {
                id,
                parentId: into.id,
                envelopes: {
                    keyEpoch: epoch,
                    parentKeyEpoch: into.epoch,
                    keyEnvelope: garbage(),
                    metadataEnvelope: await on.named(id, key, 1, 'Planted'),
                },
            },
        ],
    });
    if (made.status !== 'created') throw new Error(made.status);
    return { id, key, epoch };
}
/*
 * As many of those as `count`: one made as an editor makes it, and the rest that row again, each with its
 * own id, epoch and place in the feed. One write each took most of a big test's time.
 */
async function plantedMany(on: Device, into: Item, by: string, count: number): Promise<Item[]> {
    const first = await planted(on, into, by);
    const { from } = (await drive.allocateKeyEpochs(on.workspaceId, count - 1))!;
    const rest = Array.from({ length: count - 1 }, (_, n) => ({
        id: randomUUID(),
        key: generateKey(),
        epoch: from + n,
    }));
    const seq = await seqOf(first.id);
    await db.execute(sql`
        insert into drive_nodes
        select (jsonb_populate_record(n, jsonb_build_object(
            'id', i.id, 'key_epoch', ${from}::int + i.at - 1, 'change_seq', ${seq}::bigint + i.at))).*
        from drive_nodes n,
             unnest(string_to_array(${rest.map(({ id }) => id).join(',')}, ',')::uuid[])
                 with ordinality i(id, at)
        where n.id = ${first.id}
    `);
    await db
        .update(workspaces)
        .set({ changeSeq: seq + rest.length })
        .where(eq(workspaces.id, on.workspaceId));
    return [first, ...rest];
}
/* The shared folder re-keyed, and what nothing opens in it frozen, to the end of that change. */
async function frozenIn(on: Device, folder: Item, above: Item, item: Item) {
    const run = await start(on, folder);
    const now = await run.rekey(folder, above);
    expect(await run.freeze(item)).toBe('ok');
    return { run, now };
}
const sure = { do: 'freeze', sure: true };
const rekey = { do: 'rekey', again: false, name: 'own', carried: [], partial: false };

describe('an item whose key opens for nobody', () => {
    test('is frozen, and the key change closes around it and what is in it', async () => {
        const item = await planted(my, shared, carol.userId);
        await planted(my, item, carol.userId);
        const other = await my.folder(shared, 'Other');
        const run = await start(my, shared);
        const now = await run.rekey(shared, root);
        await run.rekey(other, now);
        expect(await judged(my, [item])).toEqual([sure]);
        expect(await run.finish()).toBe(false);
        const before = await seqOf(item.id);
        expect(await run.freeze(item)).toBe('ok');
        expect(await seqOf(item.id)).toBeGreaterThan(before);
        expect(await run.work()).toEqual([]);
        expect(await run.finish()).toBe(true);
        expect(await drive.activeRotation(db, my.workspaceId)).toBeNull();
        const { children } = (await drive.listChildren({
            workspaceId: my.workspaceId,
            parentId: shared.id,
        })) as { children: drive.NodeRow[] };
        expect(children.filter((child) => child.frozen).map(({ id }) => id)).toEqual([item.id]);

        // The next change is free to run, and any app's walk is spared the item.
        const next = await start(my, shared);
        const again = await next.rekey(now, root);
        expect(await next.work()).toEqual([other.id]);
        await next.rekey({ ...other, ...(await opened(other, now)) }, again);
        expect(await next.finish()).toBe(true);
        // The key its envelope names went with the first. The path kept with it still leads there.
        expect(await judged(my, [item])).toEqual([sure]);
    });

    test('only the owner’s device says so, of the item as it is, in a folder that has its keys', async () => {
        const { folder, top } = await family();
        const from = await folder.folder(top, 'From');
        const item = await planted(folder, from, carol.userId);
        const elsewhere = await planted(folder, top, carol.userId);
        const run = await start(folder, from);
        expect(await run.freeze(item)).toBe('parent-not-ready');
        await run.rekey(from, top);
        expect(await run.freeze(item, carol.userId)).toBe('forbidden');
        expect(await run.freeze(item, owner.userId, (await seqOf(item.id)) - 1)).toBe('stale');
        expect(await run.freeze(elsewhere)).toBe('not-found');
        expect(await run.freeze(top)).toBe('not-found');
        await expect(look(folder, [item], { by: carol.userId })).rejects.toThrow('not-holder');
        expect(await run.freeze(item)).toBe('ok');
        expect(await run.finish()).toBe(true);
        const late = await rotations.freezeNodes({
            ...run,
            userId: owner.userId,
            nodes: [{ id: elsewhere.id, changeSeq: await seqOf(elsewhere.id) }],
        });
        expect(late[0]!.status).toBe('not-found');
    });

    test('a batch from a page read before finds it, and what is in it, stale', async () => {
        const item = await my.folder(shared, 'Good after all');
        const inner = await my.folder(item, 'Inner');
        const run = await start(my, shared);
        const now = await run.rekey(shared, root);
        expect(await run.freeze(item)).toBe('ok');
        expect((await run.send(item, now)).status).toBe('stale');
        // Its own number never moved; what is above it did.
        expect((await run.send(inner, { ...item, epoch: run.targetEpoch })).status).not.toBe('ok');
        expect((await rowOf(inner.id)).keyEpoch).toBe(inner.epoch);
        expect(await run.freeze(inner)).toBe('parent-not-ready');
    });
});

/* The key an item has under its folder's. */
async function opened(item: Item, parent: Item) {
    const key = await my.opens(item.id, parent.key);
    return { key: key!, epoch: (await rowOf(item.id)).keyEpoch };
}

describe('a frozen item', () => {
    test('moved with a wrap that opens is still frozen, isn’t confirmed, and gets new keys', async () => {
        const item = await planted(my, shared, carol.userId);
        const { run, now } = await frozenIn(my, shared, root, item);
        expect(await run.finish()).toBe(true);

        // Carol, let back in, has the key she planted, and sends it wrapped as it should be.
        const hers = await my.move(item, now, carol.userId);
        expect(hers).toMatchObject({ status: 'ok', node: { frozen: true } });
        expect(await my.opens(item.id, now.key)).toEqual(item.key);
        // The owner's device finds every key of it the same, and still may not call it settled.
        const { page } = await look(my, [item]);
        expect(page.items[0]!.needsNewKeys).toBe(true);
        expect(await my.confirm(item.id, await seqOf(item.id))).toBe('needs-new-keys');
        expect((await db.select().from(driveKeptKeys)).length).toBe(2);
        expect(await statusOf(my.rename(item, owner.userId, 'Mine'))).toBe('frozen');
        expect(await judged(my, [item])).toEqual([rekey]);

        const thaw = await start(my, item, { thaw: true });
        expect(await thaw.work()).toEqual([item.id]);
        const rekeyed = await thaw.rekey(item, now);
        expect(await thaw.finish()).toBe(true);
        expect((await drive.selectNodes(db as never, [item.id]))[0]).toMatchObject({
            frozen: false,
            keyEpoch: thaw.targetEpoch,
        });
        expect(await db.select().from(driveKeptKeys)).toEqual([]);
        expect(await db.select().from(driveKeptSteps)).toEqual([]);
        expect(await statusOf(my.rename(rekeyed, owner.userId, 'Mine'))).toBe('ok');
    });

    test('a kept row alone, with no freeze on it, is confirmed as ever', async () => {
        const item = await my.folder(shared);
        expect(await statusOf(my.move(item, shared, carol.userId))).toBe('ok');
        expect(await my.confirm(item.id, await seqOf(item.id))).toBe('confirmed');
    });

    test('moved with garbage, or to the top folder, it stays frozen wherever it goes', async () => {
        const item = await planted(my, shared, carol.userId);
        const { run, now } = await frozenIn(my, shared, root, item);
        expect(await run.finish()).toBe(true);
        expect(await statusOf(my.move(item, now, carol.userId, { envelope: garbage() }))).toBe(
            'ok',
        );
        expect(await statusOf(my.move(item, root, owner.userId))).toBe('ok');
        expect(await statusOf(tryFolder(my, item))).toBe('frozen');
        const next = await start(my, root);
        await next.rekey(root, { id: my.workspaceId, key: my.top, epoch: 1 });
        expect(await next.work()).toEqual([shared.id]);
    });

    test('a change started on it, or in it, by an app that can’t tell has nothing to do', async () => {
        const item = await planted(my, shared, carol.userId);
        const inner = await planted(my, item, carol.userId);
        const { run } = await frozenIn(my, shared, root, item);
        expect(await run.finish()).toBe(true);
        for (const at of [item, inner]) {
            const started = await start(my, at);
            expect(await started.work()).toEqual([]);
            expect(await started.finish()).toBe(true);
        }
        expect(await statusOf(tryFolder(my, inner))).toBe('frozen');
    });

    test('a thaw is a holder’s to start, and ends where the item doesn’t open after all', async () => {
        const { folder, top } = await family();
        const from = await folder.folder(top, 'From');
        const item = await planted(folder, from, carol.userId);
        const { run } = await frozenIn(folder, from, top, item);
        expect(await run.finish()).toBe(true);
        // A member who ended a share on it may start a change on it, and no more.
        await db.transaction((tx) =>
            rekeyDue(tx, [{ workspaceId: folder.workspaceId, nodeId: item.id }]),
        );
        const theirs = await start(folder, item, { by: carol.userId, thaw: true });
        expect(await theirs.work()).toEqual([]);
        expect(await theirs.finish()).toBe(true);

        // Nor is it served to anyone by itself, as work is, while it is frozen.
        const asked = { workspaceId: folder.workspaceId, rootId: from.id, itemIds: [item.id] };
        expect(await rotations.rotationItems(asked)).toEqual([]);
        const thaw = await start(folder, item, { thaw: true });
        expect(await thaw.work()).toEqual([item.id]);
        expect(await thaw.freeze(item)).toBe('ok');
        expect(await thaw.work()).toEqual([]);
        expect(await thaw.finish()).toBe(true);
        expect((await drive.selectNodes(db as never, [item.id]))[0]!.frozen).toBe(true);
    });

    test('stays due in a family, and isn’t named as work for anyone', async () => {
        const { folder, top } = await family();
        const from = await folder.folder(top, 'From');
        const item = await planted(folder, from, carol.userId);
        const inner = await planted(folder, item, carol.userId);
        const due = [item, inner, from].map(({ id: nodeId }) => ({
            workspaceId: folder.workspaceId,
            nodeId,
        }));
        const { run } = await frozenIn(folder, from, top, item);
        expect(await run.finish()).toBe(true);
        await db.transaction((tx) => rekeyDue(tx, due));
        expect(await listRekeysDue(folder.workspaceId)).toEqual([{ nodeId: from.id }]);
    });

    test('deleted forever, it takes its rows along', async () => {
        const item = await planted(my, shared, carol.userId);
        const { run } = await frozenIn(my, shared, root, item);
        expect(await run.finish()).toBe(true);
        const at = { workspaceId: my.workspaceId, nodeId: item.id, writer: owner.userId };
        expect(await statusOf(drive.trashNode(at))).toBe('ok');
        expect(await statusOf(drive.restoreNode(at))).toBe('ok');
        expect(await statusOf(drive.trashNode(at))).toBe('ok');
        expect(await statusOf(drive.purgeNode(at))).toBe('ok');
        expect(await db.select().from(driveKeptKeys)).toEqual([]);
        expect(await db.select().from(driveKeptSteps)).toEqual([]);
    });
    test('in a family, a member deletes it for good only while all in it is theirs', async () => {
        const { folder, top } = await family();
        const within = await folder.folder(top, 'Within');
        const [hers, shut] = [
            await planted(folder, within, carol.userId),
            await planted(folder, within, carol.userId),
        ];
        // Somebody else's work, shut in the folder with the key that opens for nobody.
        await planted(folder, shut, owner.userId);
        const run = await start(folder, within);
        await run.rekey(within, top);
        for (const item of [hers, shut]) expect(await run.freeze(item)).toBe('ok');
        expect(await run.finish()).toBe(true);
        const purge = async (item: Item, writer: string) => {
            const at = { workspaceId: folder.workspaceId, nodeId: item.id, writer };
            expect(await statusOf(drive.trashNode({ ...at, writer: owner.userId }))).toBe('ok');
            return statusOf(drive.purgeNode(at));
        };
        expect(await purge(hers, carol.userId)).toBe('ok');
        expect(await purge(shut, carol.userId)).toBe('forbidden');
        expect((await rowOf(shut.id)).purgedAt).toBeNull();
        // Nor for being set aside, as it was found: that says nothing of who may delete it.
        const found = { workspaceId: folder.workspaceId, frozen: await seqOf(shut.id) };
        const batch = async (writer: string) =>
            (await drive.purgeNodes({ ...found, nodeIds: [shut.id], writer }))[0];
        expect(await batch(carol.userId)).toMatchObject({ status: 'refused', reason: 'forbidden' });
        expect((await rowOf(shut.id)).purgedAt).toBeNull();
        expect(await batch(owner.userId)).toMatchObject({ status: 'purged' });
    });

    test('deleted for not opening only while it is still frozen, as it was found', async () => {
        const [gone, thawed, moved] = [
            await planted(my, shared, carol.userId),
            await planted(my, shared, carol.userId),
            await planted(my, shared, carol.userId),
        ];
        const { run, now } = await frozenIn(my, shared, root, gone);
        for (const item of [thawed, moved]) expect(await run.freeze(item)).toBe('ok');
        expect(await run.finish()).toBe(true);
        const at = (item: Item) => ({
            workspaceId: my.workspaceId,
            nodeId: item.id,
            writer: owner.userId,
        });
        const found = new Map<string, number>();
        for (const item of [gone, thawed, moved]) {
            expect(await statusOf(drive.trashNode(at(item)))).toBe('ok');
            found.set(item.id, await seqOf(item.id));
        }
        const purge = async (item: Item) =>
            (
                await drive.purgeNodes({
                    workspaceId: my.workspaceId,
                    nodeIds: [item.id],
                    writer: owner.userId,
                    frozen: found.get(item.id)!,
                })
            )[0];

        // Another device opened one after all, and gave it its keys back.
        const thaw = await start(my, thawed, { thaw: true });
        await thaw.rekey(thawed, now);
        expect(await thaw.finish()).toBe(true);
        // One was put back and is in the Trash again: frozen still, and not as it was found.
        expect(await statusOf(drive.restoreNode(at(moved)))).toBe('ok');
        expect(await statusOf(drive.trashNode(at(moved)))).toBe('ok');

        expect(await purge(gone)).toMatchObject({ status: 'purged' });
        for (const item of [thawed, moved])
            expect(await purge(item)).toMatchObject({ status: 'refused', reason: 'changed' });
        for (const { id } of [thawed, moved]) expect((await rowOf(id)).purgedAt).toBeNull();
        // The number alone isn't enough: one never frozen, or no longer.
        found.set(thawed.id, await seqOf(thawed.id));
        expect(await purge(thawed)).toMatchObject({ status: 'refused', reason: 'changed' });
        found.set(moved.id, await seqOf(moved.id));
        expect(await purge(moved)).toMatchObject({ status: 'purged' });
    });
});

const tryFolder = async (on: Device, into: Item, by = on.owner) => {
    const id = randomUUID();
    const key = generateKey();
    const epoch = (await drive.allocateKeyEpochs(on.workspaceId, 1))!.from;
    return signed.createFolders({
        workspaceId: on.workspaceId,
        userId: by,
        folders: [
            {
                id,
                parentId: into.id,
                envelopes: {
                    keyEpoch: epoch,
                    parentKeyEpoch: into.epoch,
                    keyEnvelope: await on.wrapped(id, key, epoch, into),
                    metadataEnvelope: await on.named(id, key, 1, 'New'),
                },
            },
        ],
    });
};

describe('in a frozen folder', () => {
    /* A frozen folder whose keys this device has all the same, so nothing but the freeze refuses it. */
    async function scene() {
        const item = await my.folder(shared, 'Frozen');
        const inner = await my.folder(item, 'Inner');
        const file = await my.file(inner, 'report');
        const open = await my.folder(root, 'Open');
        const loose = await my.file(open, 'loose');
        return { item, inner, file, open, loose };
    }
    async function freeze(item: Item) {
        const { run, now } = await frozenIn(my, shared, root, item);
        expect(await run.finish()).toBe(true);
        return now;
    }

    test('nothing is made, put, renamed, shared or moved out, by anyone', async () => {
        const { item, inner, file, open, loose } = await scene();
        await freeze(item);
        const ws = my.workspaceId;
        expect(await statusOf(tryFolder(my, item))).toBe('frozen');
        expect(await statusOf(tryFolder(my, inner, carol.userId))).toBe('frozen');
        await expect(my.upload({ into: inner })).rejects.toThrow('frozen');
        await expect(my.upload({ onto: file })).rejects.toThrow('frozen');
        expect(await statusOf(my.rename(inner, owner.userId, 'Renamed'))).toBe('frozen');
        expect(await statusOf(my.move(loose, inner, owner.userId))).toBe('frozen');
        // Dragged out, it would keep the key it had in there, and nothing would say so.
        expect(await statusOf(my.move(file, open, carol.userId))).toBe('frozen');
        expect(await statusOf(my.move(file, open, owner.userId, { changeSeq: 'seen' }))).toBe(
            'frozen',
        );
        const grant = { workspaceId: ws, nodeId: file.id, granterUserId: owner.userId };
        const shareEnvelope = randomBytes(4565);
        expect(
            await statusOf(
                drive.createShare({
                    ...grant,
                    granteeUserId: carol.userId,
                    role: 'viewer',
                    keyEpoch: file.epoch,
                    shareEnvelope,
                }),
            ),
        ).toBe('frozen');
        expect(await statusOf(drive.createLink(link(file)))).toBe('frozen');
        // Where it isn't, all of it goes.
        expect(await statusOf(tryFolder(my, open))).toBe('created');
        expect(await statusOf(my.move(loose, root, owner.userId))).toBe('ok');
        expect(await statusOf(drive.createLink(link(loose)))).toBe('ok');
    });

    const link = (item: Item) => ({
        id: randomUUID(),
        workspaceId: my.workspaceId,
        nodeId: item.id,
        granterUserId: owner.userId,
        tokenHash: randomBytes(32),
        keyEpoch: item.epoch,
        linkEnvelope: randomBytes(72),
        linkSalt: randomBytes(16),
        secretEnvelope: randomBytes(136),
        hasPassword: false,
        expiresAt: null,
    });

    test('a share and a link it had stand, take no new seal, and can be stopped', async () => {
        const { item, file } = await scene();
        const share = await drive.createShare({
            workspaceId: my.workspaceId,
            nodeId: file.id,
            granterUserId: owner.userId,
            granteeUserId: carol.userId,
            role: 'viewer',
            keyEpoch: file.epoch,
            shareEnvelope: randomBytes(4565),
        });
        if (share.status !== 'ok') throw new Error(share.status);
        const made = link(file);
        expect(await statusOf(drive.createLink(made))).toBe('ok');
        await freeze(item);
        const grants = { workspaceId: my.workspaceId, keyEpoch: file.epoch };
        expect(
            await statusOf(
                drive.resealShare({
                    ...grants,
                    shareId: share.share.id,
                    granterUserId: owner.userId,
                    shareEnvelope: randomBytes(4565),
                }),
            ),
        ).toBe('frozen');
        expect(
            await statusOf(
                drive.updateLink({
                    ...grants,
                    linkId: made.id,
                    userId: owner.userId,
                    expiresAt: new Date(Date.now() + 1000),
                }),
            ),
        ).toBe('frozen');
        expect(
            await db
                .select()
                .from(driveShares)
                .where(and(eq(driveShares.nodeId, file.id), isNull(driveShares.revokedAt))),
        ).toHaveLength(1);
        const { workspaceId } = my;
        expect(await drive.revokeShare(workspaceId, share.share.id, owner.userId)).toBeTruthy();
        expect(await drive.revokeLink(workspaceId, made.id, owner.userId)).toBeTruthy();
        expect(await db.select().from(driveLinks).where(isNull(driveLinks.revokedAt))).toEqual([]);
    });

    test('an upload begun before is let go of as it finishes, its space with it', async () => {
        const { item, inner, file } = await scene();
        const used = (await drive.getStorage(my.workspaceId))!;
        const fresh = await my.upload({ into: inner });
        const version = await my.upload({ onto: file });
        await freeze(item);
        await expect(fresh.finish()).rejects.toThrow('frozen');
        await expect(version.finish()).rejects.toThrow('frozen');
        expect(new Set((await db.select().from(driveUploads)).map((row) => row.status))).toEqual(
            new Set(['completed', 'aborted']),
        );
        const after = (await drive.getStorage(my.workspaceId))!;
        expect([after.used, after.reserved]).toEqual([used.used, used.reserved]);
        expect((await drive.listVersions(my.workspaceId, file.id))!.versions).toHaveLength(1);
    });

    test('nothing is copied or attached into it, and nothing in it comes back to the top folder', async () => {
        const { item, inner, file, loose } = await scene();
        // An upload onto the loose file that another one overtook: it is attached elsewhere, or nowhere.
        const first = await my.upload({ onto: loose });
        await (await my.upload({ onto: loose })).finish();
        await expect(first.finish()).rejects.toThrow('conflicted');
        await freeze(item);
        const ws = my.workspaceId;
        const sourceVersionId = (await rowOf(loose.id)).currentVersionId!;
        const epoch = (await drive.allocateKeyEpochs(ws, 1))!.from;
        const made = (id = randomUUID()) => ({
            id,
            parentId: inner.id,
            keyEpoch: epoch,
            parentKeyEpoch: inner.epoch,
            keyEnvelope: garbage(),
            metadataEnvelope: garbage(296),
        });
        const copied = await signed.copyFile({
            workspaceId: ws,
            userId: owner.userId,
            sourceNodeId: loose.id,
            sourceVersionId,
            node: { id: randomUUID(), parentId: inner.id, envelopes: made() },
            version: { id: randomUUID(), contentKeyEnvelope: garbage(84) },
        });
        expect(copied.status).toBe('frozen');
        const attached = await signed.attachUpload(ws, first.uploadId, {
            mode: 'sibling',
            userId: owner.userId,
            contentKeyEnvelope: garbage(84),
            node: made(),
        });
        expect(attached.status).toBe('frozen');
        for (const id of [file.id, inner.id])
            expect(
                await statusOf(
                    drive.trashNode({ workspaceId: ws, nodeId: id, writer: owner.userId }),
                ),
            ).toBe('ok');
        const toTop = await drive.restoreNode({
            workspaceId: ws,
            writer: owner.userId,
            nodeId: file.id,
            toRoot: { parentKeyEpoch: root.epoch, keyEnvelope: garbage(), keyEpoch: file.epoch },
        });
        expect(toTop.status).toBe('frozen');
    });

    test('an earlier version isn’t brought back; the Trash and back in place go', async () => {
        const { item, inner, file } = await scene();
        const first = (await rowOf(file.id)).currentVersionId!;
        await (await my.upload({ onto: file })).finish();
        await freeze(item);
        const ws = my.workspaceId;
        expect(await statusOf(drive.restoreVersion(ws, first, owner.userId))).toBe('frozen');
        const at = { workspaceId: ws, nodeId: inner.id, writer: owner.userId };
        expect(await statusOf(drive.trashNode(at))).toBe('ok');
        expect(await statusOf(drive.restoreNode(at))).toBe('ok');
    });

    test('a kept item comes out by the repair alone, and then needs new keys', async () => {
        const item = await planted(my, shared, carol.userId);
        const photos = await my.folder(root, 'Photos');
        const good = await my.folder(photos, 'Good');
        expect(await statusOf(my.move(good, item, carol.userId, { envelope: garbage() }))).toBe(
            'ok',
        );
        const { run } = await frozenIn(my, shared, root, item);
        // Not before the change is over: nothing leaves it while it runs.
        const seen = { changeSeq: 'seen' as const };
        expect(await statusOf(my.move(good, root, owner.userId, seen))).toBe('rotating');
        expect(await run.finish()).toBe(true);
        expect(await statusOf(my.move(good, root, carol.userId))).toBe('frozen');
        expect(await statusOf(my.move(good, root, carol.userId, seen))).toBe('frozen');
        expect(await statusOf(my.move(good, root, owner.userId))).toBe('frozen');
        expect(await statusOf(my.move(good, root, owner.userId, { ...seen, sameKey: true }))).toBe(
            'frozen',
        );
        expect(await statusOf(my.move(good, root, owner.userId, seen))).toBe('ok');
        expect(await my.confirm(good.id, await seqOf(good.id))).toBe('needs-new-keys');
        expect(await my.opens(good.id, root.key)).toEqual(good.key);
    });
});

describe('a part that opens under no key', () => {
    test('a name goes along as it is, its writer’s still, and is marked until there is a new one', async () => {
        const item = await my.folder(shared, 'Plans');
        // As it was from the start, so there is none to put in its place.
        const noise = garbage(296);
        await db
            .update(driveNodes)
            .set({ metadataEnvelope: noise })
            .where(eq(driveNodes.id, item.id));
        const inner = await my.folder(item, 'Inner');
        const run = await start(my, shared);
        const now = await run.rekey(shared, root);
        expect(await judged(my, [item])).toEqual([{ ...rekey, name: 'carried' }]);
        const before = await rowOf(item.id);
        const carried = { metadataEnvelope: null };
        const plans = await run.rekey(item, now, { sent: carried });
        await run.rekey(inner, plans);
        expect(await run.finish()).toBe(true);
        const { metadataEnvelope, metadataSignerId, metadataSignature, metadataVersion } = before;
        expect(await rowOf(item.id)).toMatchObject({
            keyEpoch: run.targetEpoch,
            metadataUnopened: true,
            metadataEnvelope,
            metadataSignerId,
            metadataSignature,
            metadataVersion,
        });
        expect(await statusOf(my.rename(plans, owner.userId, 'Plans again'))).toBe('ok');
        expect((await rowOf(item.id)).metadataUnopened).toBe(false);
    });

    test('only a holder says so of one that isn’t marked; anyone’s walk takes one that is', async () => {
        const { folder, top } = await family();
        const item = await folder.folder(top, 'From');
        const carried = { by: carol.userId, sent: { metadataEnvelope: null } };
        await db.transaction((tx) =>
            rekeyDue(tx, [{ workspaceId: folder.workspaceId, nodeId: item.id }]),
        );
        const run = await start(folder, item, { by: carol.userId });
        expect((await run.send(item, top, carried)).status).toBe('unsupported');
        expect((await run.send(item, top, { by: carol.userId, sent: { hold: true } })).status).toBe(
            'unsupported',
        );
        await db
            .update(driveNodes)
            .set({ metadataUnopened: true })
            .where(eq(driveNodes.id, item.id));
        expect((await run.send(item, top, carried)).status).toBe('ok');
    });

    test('a version goes along by itself, the one before it sealed again', async () => {
        const file = await my.file(shared, 'report');
        await (await my.upload({ onto: file })).finish();
        const { currentVersionId: broken } = await rowOf(file.id);
        await db
            .update(fileVersions)
            .set({ contentKeyEnvelope: garbage(84) })
            .where(eq(fileVersions.id, broken!));
        const run = await start(my, shared);
        const now = await run.rekey(shared, root);
        expect(await judged(my, [file])).toEqual([{ ...rekey, carried: [broken] }]);
        const all = (await drive.listVersions(my.workspaceId, file.id))!;
        const earlier = all.versions.find((version) => version.id !== broken)!;
        const versions = [
            { id: broken!, contentKeyEnvelope: null, signature: null },
            { id: earlier.id, contentKeyEnvelope: garbage(84), signature: null },
        ];
        await run.rekey(file, now, { sent: { versions } });
        const rows = await db.select().from(fileVersions).where(eq(fileVersions.nodeId, file.id));
        expect(Object.fromEntries(rows.map((row) => [row.id, row.unopened]))).toEqual({
            [broken!]: true,
            [earlier.id]: false,
        });
        expect(await run.finish()).toBe(true);
    });

    test('noise over a name, or junk sealed under the item’s own key: the kept one goes back', async () => {
        for (const junk of [false, true]) {
            const item = await my.folder(shared, 'Plans');
            const at = { workspaceId: my.workspaceId, nodeId: item.id, metadataVersion: 2 };
            const over = junk ? await sealedText(at, item.key, 'no name at all') : garbage(296);
            expect(await statusOf(my.rename(item, carol.userId, over))).toBe('ok');
            const run = await start(my, item);
            expect(await judged(my, [item])).toEqual([{ ...rekey, name: 1 }]);
            const key = generateKey();
            const epoch = run.targetEpoch;
            const sent = {
                metadataFromKept: 1,
                metadataEnvelope: await my.named(item.id, key, 3, 'Plans'),
            };
            const envelope = await my.wrapped(item.id, key, epoch, shared);
            const wrong = { ...sent, metadataFromKept: 2 };
            expect((await run.send(item, shared, { envelope, sent: wrong })).status).toBe('stale');
            await run.rekey(item, shared, { envelope, sent });
            const row = await rowOf(item.id);
            expect(row).toMatchObject({ metadataVersion: 3, metadataSignerId: owner.userId });
            expect(await my.name(row.metadataEnvelope!, item.id, 3, key)).toBe('Plans');
            expect(await db.select().from(driveKeptNames)).toEqual([]);
            expect(await run.finish()).toBe(true);
        }
    });

    test('what is kept stays while something out of reach may open it, and goes with that part', async () => {
        const item = await my.folder(shared, 'Plans');
        expect(await statusOf(my.move(item, shared, carol.userId))).toBe('ok');
        expect(await statusOf(my.rename(item, carol.userId, garbage(296)))).toBe('ok');
        const run = await start(my, item);
        const sent = { metadataEnvelope: null, hold: true };
        const now = await run.rekey(item, shared, { sent });
        expect(await run.finish()).toBe(true);
        const counts = async () =>
            Promise.all([driveKeptKeys, driveKeptNames].map(async (t) => await db.$count(t)));
        expect(await counts()).toEqual([1, 1]);
        expect(await my.confirm(item.id, await seqOf(item.id))).toBe('confirmed');
        expect(await counts()).toEqual([1, 1]);
        expect(await statusOf(my.rename(now, owner.userId, 'Plans', 'seen'))).toBe('ok');
        const next = await start(my, item);
        await next.rekey(now, shared);
        expect(await next.finish()).toBe(true);
        expect(await counts()).toEqual([0, 0]);
    });
});
async function sealedText(
    at: { workspaceId: string; nodeId: string; metadataVersion: number },
    key: Uint8Array,
    text: string,
) {
    const { metadataContext } = await import('../../crypto/src/drive/drive');
    const { encryptKey } = await import('../../crypto/src/primitives/aead');
    const nonce = randomBytes(24);
    const body = await encryptKey(Buffer.from(text.padEnd(256)), key, nonce, metadataContext(at));
    return Buffer.concat([nonce, body]);
}

describe('a folder given a dead key by a batch', () => {
    /* In a family, a member's batch leaves a folder at the target with a key nobody has. */
    async function dead() {
        const { folder, top } = await family();
        const from = await folder.folder(top, 'From');
        const child = await folder.folder(from, 'Child');
        const run = await start(folder, from);
        const theirs = await run.send(from, top, { by: carol.userId, envelope: garbage() });
        expect(theirs.status).toBe('ok');
        return { folder, top, from, child, run };
    }
    const next = async (on: Device) => (await drive.allocateKeyEpochs(on.workspaceId, 1))!.from;

    test('holds the change up for every released app, until a manager’s gives it another at a fresh epoch', async () => {
        const { folder, top, from, child, run } = await dead();
        // It is at the target, so it is no work; what is in it is, and can't be wrapped.
        expect(await run.work()).toEqual([child.id]);
        // Asked for by itself, it is served as work is, and nothing outside the change is.
        const at = { workspaceId: folder.workspaceId, rootId: from.id };
        const items = await rotations.rotationItems({ ...at, itemIds: [top.id, from.id, from.id] });
        expect(items.map(({ id }) => id)).toEqual([from.id]);
        expect(await run.finish()).toBe(false);
        expect(await judged(folder, [from], { topKey: top.key })).toEqual([
            // Its name opens with the key before: the batch kept what its writer sealed beside its own.
            { ...rekey, again: true },
        ]);
        const epoch = await next(folder);
        expect(epoch).toBeGreaterThan(run.targetEpoch);
        const sent = { againAt: epoch, metadataEnvelope: null };
        const now = await run.rekey(from, top, { epoch, sent });

        // A released app wraps what is in a folder at the target, whatever epoch the folder has.
        const released = { ...now, epoch: run.targetEpoch };
        expect((await run.send(child, released)).status).toBe('stale');
        expect(await run.work()).toEqual([child.id]);
        expect(await run.finish()).toBe(false);
        // One that goes by the folder's own finishes, with the folder above the target.
        const moved = await run.rekey(child, now);
        expect(await run.finish()).toBe(true);
        expect(await drive.activeRotation(db, folder.workspaceId)).toBeNull();
        expect(await rowOf(from.id)).toMatchObject({ keyEpoch: epoch, prevKeyEnvelope: null });
        expect(await folder.opens(from.id, top.key)).toEqual(now.key);
        // As any app reads it: by the epochs its rows name.
        expect(await folder.opens(child.id, now.key)).toEqual(moved.key);

        // The next change, by a released app, takes both at its own target as it always did.
        const later = await start(folder, from);
        const again = await later.rekey({ ...now }, top);
        await later.rekey(moved, again);
        expect(await later.finish()).toBe(true);
    });

    test('frozen as it is, it is frozen with the envelope it had before, which the finish leaves it', async () => {
        const { folder, top, from, child, run } = await dead();
        // Her batch gave what is in it a key as well, under the folder's dead one.
        const dead_ = { ...from, key: generateKey(), epoch: run.targetEpoch };
        expect((await run.send(child, dead_, { by: carol.userId })).status).toBe('ok');
        const before = (await rowOf(child.id)).prevKeyEnvelope;
        expect(before).not.toBeNull();
        // A look cut short can't call it shut for certain: it is frozen all the same.
        expect(await run.freeze(from)).toBe('ok');
        expect(await run.work()).toEqual([]);
        expect(await run.finish()).toBe(true);
        expect(await rowOf(from.id)).toMatchObject({ keyEpoch: from.epoch, prevKeyEnvelope: null });
        expect(await folder.opens(from.id, top.key)).toEqual(from.key);
        // What is in it keeps the envelope from before, the only one that opens.
        expect((await rowOf(child.id)).prevKeyEnvelope).toEqual(before);
        // So a later look finds that it opens, with the name it had, and it gets new keys.
        expect(await judged(folder, [from], { topKey: top.key })).toEqual([rekey]);
    });

    test('frozen as it is, it has its name back, and Try again after its folder had new keys keeps it', async () => {
        const { folder, top } = await family();
        const mid = await folder.folder(top, 'Mid');
        const from = await folder.folder(mid, 'From');
        const run = await start(folder, from);
        // A member's batch gives it a key that opens for nobody, and a name under that key.
        expect((await run.send(from, mid, { by: carol.userId, envelope: garbage() })).status).toBe(
            'ok',
        );
        expect(await run.freeze(from)).toBe('ok');
        expect(await run.finish()).toBe(true);
        const frozen = await rowOf(from.id);
        expect(frozen.prevMetadataEnvelope).toBeNull();
        expect(
            await folder.name(frozen.metadataEnvelope!, from.id, frozen.metadataVersion, from.key),
        ).toBe('From');
        // Its folder has new keys since: only the steps kept with it reach its key now.
        const above = await start(folder, mid);
        const nowMid = await above.rekey(mid, top);
        expect(await above.finish()).toBe(true);
        expect(await judged(folder, [from], { topKey: top.key })).toEqual([rekey]);
        // Try again: a thaw gives it new keys, its name sealed again from the one that opens.
        const thaw = await start(folder, from, { thaw: true });
        const now = await thaw.rekey(from, nowMid);
        expect(await thaw.finish()).toBe(true);
        expect(await rowOf(from.id)).toMatchObject({ keyEpoch: thaw.targetEpoch });
        expect(await folder.opens(from.id, nowMid.key)).toEqual(now.key);
    });

    test('the name from before a member’s batch is kept for the change only', async () => {
        const { folder, top, from, child, run } = await dead();
        expect((await rowOf(from.id)).prevMetadataEnvelope).not.toBeNull();
        // Nor for a manager's batch, whose keys their own device checked.
        expect((await rowOf(child.id)).prevMetadataEnvelope).toBeNull();
        const epoch = await next(folder);
        const sent = { againAt: epoch, metadataEnvelope: null };
        const now = await run.rekey(from, top, { epoch, sent });
        await run.rekey(child, now);
        expect((await rowOf(child.id)).prevMetadataEnvelope).toBeNull();
        expect(await run.finish()).toBe(true);
        expect((await rowOf(from.id)).prevMetadataEnvelope).toBeNull();
    });

    /* A folder and two folders in it; her batch gives it, and the first of them, keys that open for nobody. */
    async function deadWithChild() {
        const { folder, top } = await family();
        const from = await folder.folder(top, 'From');
        const child = await folder.folder(from, 'Child');
        const other = await folder.folder(from, 'Other');
        const run = await start(folder, from);
        const theirs = await run.send(from, top, { by: carol.userId, envelope: garbage() });
        expect(theirs.status).toBe('ok');
        const dead_ = { ...from, key: generateKey(), epoch: run.targetEpoch };
        expect((await run.send(child, dead_, { by: carol.userId })).status).toBe('ok');
        return { folder, top, from, child, other, run, theirs: theirs.now };
    }

    test('given a key again, what her batch wrapped under its dead one is work again', async () => {
        const { folder, top, from, child, other, run } = await deadWithChild();
        const epoch = await next(folder);
        const sent = { againAt: epoch, metadataEnvelope: null };
        const now = await run.rekey(from, top, { epoch, sent });
        expect((await run.work()).sort()).toEqual([child.id, other.id].sort());
        expect(await run.finish()).toBe(false);
        // It too gets a key again, from the one it had before, and the change ends.
        const again = await next(folder);
        await run.rekey(child, now, {
            epoch: again,
            sent: { againAt: again, metadataEnvelope: null },
        });
        await run.rekey(other, now);
        expect(await run.work()).toEqual([]);
        expect(await run.finish()).toBe(true);
        expect(await folder.opens(child.id, now.key)).not.toBeNull();
    });

    test('the previous envelope a batch names is taken from a manager only', async () => {
        const { folder, top } = await family();
        const from = await folder.folder(top, 'From');
        const was = (await rowOf(from.id)).keyEnvelope;
        const run = await start(folder, from);
        const sent = { prevKeyEnvelope: garbage() };
        expect((await run.send(from, top, { by: carol.userId, sent })).status).toBe('ok');
        expect((await rowOf(from.id)).prevKeyEnvelope).toEqual(was);
    });

    test('a change started inside a frozen folder clears nothing in it', async () => {
        const { folder, from, child, run } = await deadWithChild();
        const before = (await rowOf(child.id)).prevKeyEnvelope;
        expect(await run.freeze(from)).toBe('ok');
        expect(await run.finish()).toBe(true);
        const inside = await start(folder, child);
        expect(await inside.work()).toEqual([]);
        expect(await inside.finish()).toBe(true);
        expect((await rowOf(child.id)).prevKeyEnvelope).toEqual(before);
    });

    test('frozen by a cut look though her key was good: what was made under it since still opens', async () => {
        const { folder, top } = await family();
        const from = await folder.folder(top, 'From');
        const run = await start(folder, from);
        const theirs = await run.rekey(from, top, { by: carol.userId });
        const made = await folder.folder(theirs, 'Made since', carol.userId);
        const other = await folder.folder(theirs, 'Moved since', owner.userId);
        expect(await statusOf(folder.move(other, theirs, carol.userId))).toBe('ok');
        expect(await run.freeze(from)).toBe('ok');
        const row = await rowOf(from.id);
        expect([row.keyEpoch, row.prevKeyEnvelope]).toEqual([from.epoch, null]);
        // One in there deleted forever, with a key kept under that one: the others need it still.
        const at = { workspaceId: folder.workspaceId, nodeId: other.id, writer: owner.userId };
        expect(await statusOf(drive.trashNode(at))).toBe('ok');
        expect(await statusOf(drive.purgeNode(at))).toBe('ok');
        // Its own label names the key the freeze took out of the folder, and nothing else has it.
        expect(await judged(folder, [made], { topKey: top.key })).toEqual([rekey]);
        expect(await run.finish()).toBe(true);
        // It goes with the freeze: new keys for all of it.
        const thaw = await start(folder, from, { thaw: true });
        const now = await thaw.rekey(from, top);
        await thaw.rekey(made, now);
        expect(await thaw.finish()).toBe(true);
        expect(await db.$count(driveKeptSteps)).toBe(0);
    });

    test('renamed after her batch, then frozen: the later name stays, and the one from before is kept beside it', async () => {
        const { folder, top, from, run, theirs } = await deadWithChild();
        const version = (await rowOf(from.id)).metadataVersion;
        expect(await statusOf(folder.rename(theirs, carol.userId, 'Hers'))).toBe('ok');
        expect(await run.freeze(from)).toBe('ok');
        const row = await rowOf(from.id);
        // Never backwards for a reader, and the later one not lost: it may be someone's honest name.
        expect(row.metadataVersion).toBe(version + 1);
        expect(await folder.name(row.metadataEnvelope!, theirs.id, version + 1, theirs.key)).toBe(
            'Hers',
        );
        const kept = await db
            .select()
            .from(driveKeptNames)
            .where(eq(driveKeptNames.nodeId, from.id));
        const saved = kept.find((name) => name.metadataVersion === version)!;
        expect(saved.keyEpoch).toBe(from.epoch);
        expect(await folder.name(saved.metadataEnvelope, from.id, version, from.key)).toBe('From');
        // So a look puts it back, as it puts back any kept name.
        expect(await judged(folder, [from], { topKey: top.key })).toEqual([
            { ...rekey, name: version },
        ]);
    });

    test('deleted forever once frozen, all in it goes too', async () => {
        const { folder, from, child, run } = await deadWithChild();
        expect(await run.freeze(from)).toBe('ok');
        expect(await run.finish()).toBe(true);
        expect((await rowOf(child.id)).prevKeyEnvelope).not.toBeNull();
        const at = { workspaceId: folder.workspaceId, nodeId: from.id, writer: owner.userId };
        expect(await statusOf(drive.trashNode(at))).toBe('ok');
        expect(await statusOf(drive.purgeNode(at))).toBe('ok');
        await drive.purgeDescendants();
        expect((await rowOf(child.id)).purgedAt).not.toBeNull();
    });

    test('in a second change, given a key again: its name from before is what opens', async () => {
        const { folder, top } = await family();
        const from = await folder.folder(top, 'From');
        const first = await start(folder, from);
        const was = await first.rekey(from, top);
        expect(await first.finish()).toBe(true);
        const run = await start(folder, from);
        expect((await run.send(was, top, { by: carol.userId, envelope: garbage() })).status).toBe(
            'ok',
        );
        expect(await judged(folder, [was], { topKey: top.key })).toEqual([
            { ...rekey, again: true },
        ]);
    });

    test('a rename by an app that knows nothing of the mark clears it', async () => {
        const { folder, top } = await family();
        const from = await folder.folder(top, 'From');
        await db
            .update(driveNodes)
            .set({ metadataUnopened: true })
            .where(eq(driveNodes.id, from.id));
        await db.execute(sql`update drive_nodes set metadata_envelope = ${garbage(296)},
            metadata_version = metadata_version + 1 where id = ${from.id}::uuid`);
        expect((await rowOf(from.id)).metadataUnopened).toBe(false);
    });

    test('only a manager, only for a fresh epoch, and only while the key before it is held', async () => {
        const { folder, top, from, child, run } = await dead();
        const at = async (by: string, epoch: number) =>
            (await run.send(from, top, { by, epoch, sent: { againAt: epoch } })).status;
        const fresh = await next(folder);
        expect(await at(carol.userId, fresh)).toBe('unsupported');
        expect(await at(owner.userId, run.targetEpoch)).toBe('stale');
        expect(await at(owner.userId, fresh + 1)).toBe('stale');
        // Something the change hasn't reached is re-keyed the ordinary way.
        const other = await run.send(child, from, { epoch: fresh, sent: { againAt: fresh } });
        expect(other.status).not.toBe('ok');
        await db
            .update(driveNodes)
            .set({ prevKeyEnvelope: null, prevKeyEpoch: null, prevParentKeyEpoch: null })
            .where(eq(driveNodes.id, from.id));
        expect(await at(owner.userId, fresh)).toBe('unsupported');
        // Or a kept one of its epoch, as one made since the change began has once it is moved.
        const kept = { nodeId: from.id, replacedSeq: 1, workspaceId: folder.workspaceId };
        const row = await rowOf(from.id);
        await db.insert(driveKeptKeys).values({
            ...kept,
            keyEnvelope: garbage(),
            keyEpoch: row.keyEpoch,
            parentId: top.id,
            parentKeyEpoch: row.parentKeyEpoch,
            byOther: true,
            repaired: false,
        });
        expect(await at(carol.userId, fresh)).toBe('unsupported');
        expect(await at(owner.userId, fresh)).toBe('ok');
    });

    test('a name a container of the release before left behind is no later change’s', async () => {
        const { folder, top } = await family();
        const from = await folder.folder(top, 'From');
        const first = await start(folder, from);
        const { status, now } = await first.send(from, top, { by: carol.userId });
        expect(status).toBe('ok');
        const {
            prevMetadataKeyEpoch,
            prevMetadataVersion,
            prevMetadataEnvelope,
            prevMetadataSignerId,
            prevMetadataSignature,
        } = await rowOf(from.id);
        expect(await first.finish()).toBe(true);
        const run = await start(folder, from);
        await run.rekey(now, top);
        // That container's finish cleared the previous key alone, and its batch saved no name.
        await db
            .update(driveNodes)
            .set({
                prevMetadataKeyEpoch,
                prevMetadataVersion,
                prevMetadataEnvelope,
                prevMetadataSignerId,
                prevMetadataSignature,
            })
            .where(eq(driveNodes.id, from.id));
        const { page } = await look(folder, [from], { topKey: top.key });
        expect(page.items[0]!.nameBefore ?? null).toBeNull();
        const before = await rowOf(from.id);
        expect(before.metadataEnvelope).not.toEqual(prevMetadataEnvelope);
        expect(await run.freeze(from)).toBe('ok');
        // Neither in the place of the name it has, nor beside it.
        const after = await rowOf(from.id);
        expect(after.metadataEnvelope).toEqual(before.metadataEnvelope);
        expect(after.prevMetadataEnvelope).toBeNull();
        const names = await db
            .select()
            .from(driveKeptNames)
            .where(eq(driveKeptNames.nodeId, from.id));
        expect(names).toEqual([]);
    });

    test('a share the dead key was sealed to falls behind, and ends', async () => {
        const { folder, top } = await family();
        const from = await folder.folder(top, 'From');
        const guest = await account();
        const [share] = await db
            .insert(driveShares)
            .values({
                workspaceId: folder.workspaceId,
                nodeId: from.id,
                granterUserId: owner.userId,
                granteeUserId: guest.userId,
                role: 'viewer',
                keyEpoch: from.epoch,
                shareEnvelope: randomBytes(4565),
            })
            .returning();
        const run = await start(folder, from);
        const shares = [{ id: share!.id, shareEnvelope: randomBytes(4565) }];
        const sent = { by: carol.userId, envelope: garbage(), sent: { shares } };
        expect((await run.send(from, top, sent)).status).toBe('ok');
        const live = async () =>
            (await db.select().from(driveShares).where(eq(driveShares.id, share!.id)))[0]!;
        expect(await live()).toMatchObject({ keyEpoch: run.targetEpoch, revokedAt: null });
        const epoch = await next(folder);
        await run.rekey(from, top, { epoch, sent: { againAt: epoch } });
        expect((await live()).revokedAt).not.toBeNull();
    });

    test.each([
        ['version 2', 4565],
        ['version 3', 6363],
    ])(
        'frozen as it is, a share between people on %s keys still opens with the key it has again; new keys take it along and end a link',
        async (on, length) => {
            const { folder, top } = await family();
            const from = await folder.folder(top, 'From');
            const guest = await account();
            if (on === 'version 3')
                for (const { userId } of [owner, carol, guest]) await onVersion3(userId);
            const granted = {
                workspaceId: folder.workspaceId,
                nodeId: from.id,
                granterUserId: owner.userId,
                keyEpoch: from.epoch,
            };
            const hers = randomBytes(length);
            const [share] = await db
                .insert(driveShares)
                .values({
                    ...granted,
                    granteeUserId: guest.userId,
                    role: 'viewer',
                    shareEnvelope: hers,
                })
                .returning();
            const [link] = await db
                .insert(driveLinks)
                .values({
                    ...granted,
                    tokenHash: randomBytes(32),
                    linkEnvelope: randomBytes(72),
                    linkSalt: randomBytes(16),
                    secretEnvelope: randomBytes(136),
                    hasPassword: false,
                })
                .returning();
            const run = await start(folder, from);
            // A member’s app seals the share again under the new key, and under the one before it.
            const sent = {
                shares: [
                    { id: share!.id, shareEnvelope: randomBytes(length), prevShareEnvelope: hers },
                ],
                links: [
                    {
                        id: link!.id,
                        linkEnvelope: randomBytes(72),
                        secretEnvelope: randomBytes(136),
                    },
                ],
            };
            const theirs = await run.send(from, top, {
                by: carol.userId,
                envelope: garbage(),
                sent,
            });
            expect(theirs.status).toBe('ok');
            expect(await run.freeze(from)).toBe('ok');
            expect(await run.finish()).toBe(true);
            // The one that opens the key the folder has again is the share's own; a link has only one seal.
            const served = async () =>
                (await drive.listSharesForGrantee(guest.userId)).find(({ id }) => id === share!.id);
            expect(await served()).toMatchObject({
                shareEnvelope: hers,
                keyEpoch: (await rowOf(from.id)).keyEpoch,
                prevShareEnvelope: null,
            });
            const linkNow = async () =>
                (await db.select().from(driveLinks).where(eq(driveLinks.id, link!.id)))[0]!;
            expect(await linkNow()).toMatchObject({ keyEpoch: run.targetEpoch, revokedAt: null });
            // New keys take the share along. The link’s secret opens under neither key: it ends.
            const thaw = await start(folder, from, { thaw: true });
            await thaw.rekey(from, top, {
                sent: {
                    shares: [{ id: share!.id, shareEnvelope: randomBytes(length) }],
                    unsealableLinks: [link!.id],
                },
            });
            expect(await thaw.finish()).toBe(true);
            expect(await served()).toMatchObject({ keyEpoch: thaw.targetEpoch });
            expect((await linkNow()).revokedAt).not.toBeNull();
        },
    );

    test('is never the way in a personal drive, where only the owner sends batches', async () => {
        const run = await start(my, shared);
        expect((await run.send(shared, root, { envelope: garbage() })).status).toBe('ok');
        const epoch = run.targetEpoch + 1;
        const sent = { againAt: epoch };
        expect((await run.send(shared, root, { epoch, sent })).status).toBe('unsupported');
    });
});

describe('a target', () => {
    test('is above every epoch a new node may name, so what is made meanwhile gets new keys', async () => {
        const inner = await my.folder(shared, 'Inner');
        const run = await start(my, shared);
        expect(run.targetEpoch).toBe(drive.LOW_EPOCH_MAX + 1);
        // A walk that stopped long enough ago holds no writes: things are made meanwhile.
        await db
            .update(driveRotations)
            .set({ walkedAt: new Date(Date.now() - drive.ROTATION_WALKED_MS - 1_000) })
            .where(eq(driveRotations.workspaceId, my.workspaceId));
        const high = await my.folder(inner, 'High', carol.userId, drive.LOW_EPOCH_MAX);
        const child = await my.folder(high, 'In it', carol.userId);
        let parent = await run.rekey(shared, root);
        for (const item of [inner, high, child]) {
            expect(await run.work()).toContain(item.id);
            parent = await run.rekey(item, parent);
        }
        expect(await run.finish()).toBe(true);
        expect((await rowOf(child.id)).keyEpoch).toBe(run.targetEpoch);
        // One more each time from there, and a new node is made as low as ever.
        expect((await start(my, shared)).targetEpoch).toBe(run.targetEpoch + 1);
        expect((await drive.allocateKeyEpochs(my.workspaceId, 1))!.from).toBe(1);
    });
});

describe('a look', () => {
    test('has what is kept and the folders above, in the Trash or not, and nothing of a stranger’s', async () => {
        const item = await my.folder(shared, 'Plans');
        expect(await statusOf(my.move(item, shared, carol.userId, { envelope: garbage() }))).toBe(
            'ok',
        );
        const at = { workspaceId: my.workspaceId, nodeId: shared.id, writer: owner.userId };
        expect(await statusOf(drive.trashNode(at))).toBe('ok');
        const theirs = driveOf(carol.workspaceId, carol.userId);
        await holdKey(carol.workspaceId, carol.userId);
        const elsewhere = await theirs.root();
        const { page, looks } = await look(my, [item, elsewhere]);
        expect(page.above.map(({ node }) => node.id).sort()).toEqual([root.id, shared.id].sort());
        expect(looks.map(verdict)).toEqual([rekey]);
        await expect(look(my, [item], { by: carol.userId })).rejects.toThrow('not-holder');
    });

    test('leaves out what is kept for the folders whose keys the device has, until something above changes', async () => {
        const item = await planted(my, shared, carol.userId);
        const had = { item: shared, keys: [shared.key] };
        // Something kept for the folder, which the device needn't have again.
        expect(await statusOf(my.move(shared, root, carol.userId))).toBe('ok');
        const kept = (page: Awaited<ReturnType<typeof look>>['page']) =>
            page.above.flatMap(({ keys }) => keys).length + page.steps.length;
        expect(kept((await look(my, [item])).page)).toBeGreaterThan(0);
        const { page, looks } = await look(my, [item], { had: [had] });
        // The folders as they are now come every time: what the item is in, and that one's present key.
        expect(page.above.map(({ node }) => node.id).sort()).toEqual([root.id, shared.id].sort());
        expect(kept(page)).toBe(0);
        expect(looks.map(verdict)).toEqual([sure]);
        const from = await look(my, [item], { had: [{ ...had, whole: false }] });
        expect(from.looks.map(verdict)).toEqual([{ do: 'freeze', sure: false }]);

        // The folder's key swapped since: what the device has may not be all of them.
        const changeSeq = await seqOf(shared.id);
        const other = generateKey();
        expect(await statusOf(my.move(shared, root, carol.userId, { key: other }))).toBe('ok');
        const under = { ...shared, key: other };
        const named = await my.folder(under, 'Under the other');
        const again = await look(my, [named], { had: [{ ...had, changeSeq }] });
        expect(kept(again.page)).toBeGreaterThan(0);
        expect(again.looks.map(verdict)).toEqual([rekey]);
    });

    test('has it all again for a device that has the key an item names, but not its folder’s present one', async () => {
        const item = await planted(my, shared, carol.userId);
        expect(await statusOf(my.move(shared, root, carol.userId))).toBe('ok');
        const now = await (await start(my, shared)).rekey(shared, root);
        const [before, present] = [shared, now].map((folder) => ({
            item: folder,
            keys: [folder.key],
        }));
        const kept = async (had: NonNullable<Parameters<typeof look>[2]>['had']) =>
            (await look(my, [item], { had })).page.above.flatMap(({ keys }) => keys).length;
        expect(await kept([before!])).toBeGreaterThan(0);
        expect(await kept([before!, present!])).toBe(0);
    });

    test('200 known items on 200 deep paths of their own are more than one look', async () => {
        const [paths, deep] = [200, 62];
        // One folder and item as an app makes them, and their rows again: each path its own, to the item.
        const folder = await my.folder(shared, 'Folder');
        const seq = await seqOf(folder.id);
        const id = (path: string, level: string) =>
            sql.raw(`md5('${folder.id}' || ${path} || '-' || ${level})::uuid`);
        await db.execute(sql`
            insert into drive_nodes
            select (jsonb_populate_record(n, jsonb_build_object(
                'id', ${id('p', 'l')}, 'change_seq', ${seq}::bigint + (p - 1) * ${deep} + l,
                'parent_id', case when l = 1 then n.parent_id else ${id('p', '(l - 1)')} end))).*
            from drive_nodes n, generate_series(1, ${paths}::int) p, generate_series(1, ${deep}::int) l
            where n.id = ${folder.id} order by p, l
        `);
        await db
            .update(workspaces)
            .set({ changeSeq: seq + paths * deep })
            .where(eq(workspaces.id, my.workspaceId));
        const found = await db.execute<{ id: string; parent_id: string; seq: string }>(sql`
            select ${id('p', String(deep))} as id, ${id('p', String(deep - 1))} as parent_id,
                   ${seq}::bigint + p * ${deep} - 1 as seq
            from generate_series(1, ${paths}::int) p`);
        const page = await keptRepair.lookAt({
            workspaceId: my.workspaceId,
            userId: owner.userId,
            items: found.rows.map((row) => row.id),
            had: found.rows.map((row) => ({
                nodeId: row.parent_id,
                keyEpoch: folder.epoch,
                changeSeq: Number(row.seq),
            })),
        });
        if (page.status !== 'ok') throw new Error(page.status);
        expect(page.above.length).toBeLessThanOrEqual(keptRepair.KEPT_PAGE_AROUND);
        expect(page.cut).toBe(false);
        // None forgotten: what isn't on the page is to be asked for again.
        expect(page.items.length).toBeGreaterThan(0);
        expect([...page.items.map(({ node }) => node.id), ...page.left].sort()).toEqual(
            found.rows.map((row) => row.id).sort(),
        );
    });

    test('200 garbage items under one buried path are one look, and say nothing is certain', async () => {
        const deep = await my.folder(shared, 'Deep');
        const items = await plantedMany(my, deep, carol.userId, 200);
        await db.insert(driveKeptKeys).values(
            Array.from({ length: 5_000 }, (_, n) => ({
                nodeId: deep.id,
                replacedSeq: 1_000_000 + n,
                workspaceId: my.workspaceId,
                keyEnvelope: garbage(),
                keyEpoch: deep.epoch,
                parentId: shared.id,
                parentKeyEpoch: shared.epoch,
                replacedBy: carol.userId,
                byOther: true,
                repaired: false,
            })),
        );
        // Four such folders above one another are more than a page of one path has room for.
        let above = deep;
        for (let n = 0; n < 4; n++) {
            above = await my.folder(above, `Deeper ${n}`);
            await db.execute(
                (await import('drizzle-orm')).sql`
                    insert into drive_kept_keys
                        (node_id, replaced_seq, workspace_id, key_envelope, key_epoch, parent_id,
                         parent_key_epoch, replaced_by, by_other, repaired)
                    select ${above.id}::uuid, replaced_seq, workspace_id, key_envelope,
                           ${above.epoch}, parent_id, parent_key_epoch, replaced_by, by_other, repaired
                    from drive_kept_keys where node_id = ${deep.id}::uuid`,
            );
        }
        const buried = await plantedMany(my, above, carol.userId, 200);
        const cut = await look(my, buried);
        expect(cut.page.cut).toBe(true);
        expect(cut.page.left).toEqual([]);
        expect(cut.looks).toHaveLength(200);
        expect(cut.looks.every((each) => each.do === 'freeze' && !each.sure)).toBe(true);
        // Beside items under another folder, those are answered for and the others named.
        const near = items.slice(0, 2).map(({ id }) => id);
        const far = buried.slice(0, 2).map(({ id }) => id);
        const both = await look(my, [...items.slice(0, 2), ...buried.slice(0, 2)]);
        // Those under one folder answered together, and those under the other left for the next look.
        const answered = both.looks.map(({ id }) => id).sort();
        const split = [answered, [...both.page.left].sort()];
        expect([[...near].sort(), [...far].sort()]).toContainEqual(split[0]);
        expect(split[0]).not.toEqual(split[1]);
        expect([...split[0]!, ...split[1]!].sort()).toEqual([...near, ...far].sort());
    });

    test('judgeKept and the look agree on an item that was put right', async () => {
        const item = await my.folder(shared, 'Plans');
        expect(await statusOf(my.move(item, shared, carol.userId))).toBe('ok');
        const { input } = await look(my, [item]);
        const { verdicts } = await judgeKept({ ...input, known: [] });
        expect(verdicts.map((each) => each.do)).toEqual(['confirm']);
    });
});
