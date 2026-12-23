import { generateKey } from '@hushos/crypto/drive';
import { historyKeyId, openHistoryEntry } from '@hushos/crypto/history';
import { eq } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, test } from 'vitest';
import {
    closeDatabase,
    createTestFamily,
    holdOwnWorkspace,
    resetDatabase,
    signerFor,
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
import { db } from './client';
import * as drive from './drive';
import type { RingInput } from './history';
import * as keptRepair from './kept-repair';
import * as rotations from './rotations';
import { driveReplacedHistory, driveReplacedKeys, fileVersions, driveNodes } from './schema';
import { historyListStatement, listedVersion } from './signatures';

import {
    buffer,
    change,
    entriesOf,
    older,
    readsPast,
    ringOf,
    versionsOf,
} from '../test/history-device';
/*
 * A file's past keys in a key change (history.ts). The keys, records, entries and lists are real, and the devices
 * here have only what the server gives them: a version that is lost here is lost.
 */
let owner: Account;
let own: ReturnType<typeof driveOf>;
let root: Item;
let folder: Item;

beforeEach(async () => {
    await resetDatabase();
    owner = await account();
    await holdOwnWorkspace(owner);
    own = driveOf(owner.workspaceId, owner.userId);
    root = await own.root();
    folder = await own.folder(root);
});
afterAll(closeDatabase);

/* A whole change of the folder and the file in it. */
async function through(
    file: Item,
    how: Parameters<Awaited<ReturnType<typeof change>>['send']>[2] = {},
) {
    const run = await change(own, folder);
    const above = await run.send(folder, root);
    const sent = await run.send(file, above.now, how);
    expect([above.status, sent.status]).toEqual(['ok', 'ok']);
    expect(await run.finish()).toBe(true);
    folder = above.now;
    return sent.now;
}

describe('a key change of a file with earlier versions', () => {
    test('leaves them as they are, and they open through every change since, on the list of their time', async () => {
        let file = await own.file(folder);
        const first = await older(own, file, owner.userId);
        const before = (await versionsOf(file.id)).find((row) => row.id === first.id)!;
        file = await through(file);
        const second = await older(own, file, owner.userId);
        const lists: Buffer[] = [];
        for (let round = 0; round < 3; round++) {
            file = await through(file);
            for (const each of [first, second]) {
                const read = await readsPast(own, file, each);
                expect(buffer(read.contentKey).equals(buffer(each.contentKey))).toBe(true);
                expect(read.listed).toBe(true);
            }
            lists.push(...(await entriesOf(file.id)).map((entry) => entry.signature));
        }
        // Closed once each: no later change signed one again.
        expect(new Set(lists.map((each) => each.toString('hex'))).size).toBe(2);
        const after = (await versionsOf(file.id)).find((row) => row.id === first.id)!;
        expect(after).toEqual(before);
        expect(await own.version(file.id, file.key)).toBe(1000);
        // Finished: nothing is left under the key from before.
        for (const entry of await entriesOf(file.id))
            expect(entry).toMatchObject({ prevKeyEnvelope: null, prevKeyEpoch: null });
        expect((await rotationsLeft()).nodes).toHaveLength(0);
    });

    test('names the key of versions from apps that don’t, and one that nothing opens holds nothing up', async () => {
        let file = await own.file(folder);
        const quiet = await older(own, file, owner.userId, { unnamed: true });
        const loud = await older(own, file, owner.userId);
        const unsigned = await older(own, file, owner.userId, { unnamed: true, unsigned: true });
        const gone = await older(own, file, owner.userId, { unnamed: true, left: true });
        const noise = await older(own, file, owner.userId, {
            unnamed: true,
            envelope: garbage(84),
        });
        file = await through(file);
        for (const each of [quiet, loud])
            expect((await readsPast(own, file, each)).listed).toBe(true);
        // They open, and are on no list: nobody signed the one, and nobody can be named for the other.
        for (const each of [unsigned, gone]) {
            const read = await readsPast(own, file, each);
            expect(buffer(read.contentKey).equals(buffer(each.contentKey))).toBe(true);
            expect(read.listed).toBe(false);
        }
        const row = (await versionsOf(file.id)).find((version) => version.id === noise.id)!;
        expect([row.keyId, row.contentKeyEnvelope!.length]).toEqual([null, 84]);
        expect(await entriesOf(file.id)).toHaveLength(1);
    });

    test('a key a device doesn’t have goes along, and opens again for one that has it', async () => {
        const start = await own.file(folder);
        const past = await older(own, start, owner.userId);
        const second = await through(start);
        const drop = (ring: RingInput): RingInput => ({
            ...ring,
            entries: ring.entries.map((entry) => ({ ...entry, keyEnvelope: null })),
        });
        const [had] = await entriesOf(start.id);
        const third = await through(second, { ring: drop });
        const [left] = await entriesOf(start.id);
        // As it was, and said to be under the key it is under.
        expect(left).toMatchObject({ keyEnvelope: had!.keyEnvelope, keyEpoch: second.epoch });
        const opened = await openHistoryEntry(left!, second.key, left!.keyEnvelope!);
        expect(buffer(opened.key).equals(buffer(start.key))).toBe(true);
        expect(await own.version(third.id, third.key)).toBe(1000);
        // The next device still has the key it is sealed under.
        const fourth = await through(third, { held: [second] });
        const read = await readsPast(own, fourth, past);
        expect(buffer(read.contentKey).equals(buffer(past.contentKey))).toBe(true);
        expect(read.listed).toBe(true);
    });

    test('a version found under a key that ended before opens, and isn’t on that key’s list', async () => {
        const start = await own.file(folder);
        const known = await older(own, start, owner.userId);
        let file = await through(start);
        const late = await older(own, start, owner.userId, { unnamed: true });
        file = await through(file);
        const read = await readsPast(own, file, late);
        expect(buffer(read.contentKey).equals(buffer(late.contentKey))).toBe(true);
        // The epoch the file had with that key: without it a record that a family sealed again can’t be checked.
        expect([read.listed, read.row.keyEpoch]).toEqual([false, start.epoch]);
        expect((await readsPast(own, file, known)).listed).toBe(true);
    });

    test('a look at the file has its present version alone, as only that says whether it opens', async () => {
        const plain = await own.file(folder);
        await older(own, plain, owner.userId);
        const run = await change(own, folder);
        const above = await run.send(folder, root);
        const seen = async (pastKeys?: 'every') => {
            const page = await keptRepair.lookAt({
                workspaceId: own.workspaceId,
                userId: owner.userId,
                items: [plain.id],
                had: [],
                pastKeys,
            });
            if (page.status !== 'ok') throw new Error(page.status);
            return page.items[0]!.versions.map((version) => version.id).sort();
        };
        const present = (await rowOf(plain.id)).currentVersionId!;
        expect([await seen(), await seen('every')]).toEqual([
            (await versionsOf(plain.id)).map((version) => version.id).sort(),
            [present],
        ]);
        await run.send(plain, above.now);
        expect(await seen()).toEqual([present]);
    });

    test('a past key goes with the last version under it', async () => {
        let file = await own.file(folder);
        const first = await older(own, file, owner.userId);
        const second = await older(own, file, owner.userId);
        file = await through(file);
        const discard = (id: string) => drive.discardVersion(own.workspaceId, id, owner.userId);
        await discard(first.id);
        // The list still says what was there, so the other is on it.
        expect((await readsPast(own, file, second)).listed).toBe(true);
        await discard(second.id);
        expect(await entriesOf(file.id)).toHaveLength(0);
    });
});

describe('a batch that isn’t of what is there is refused, and changes nothing', () => {
    type Bad = [
        what: string,
        status: string,
        ring: (ring: RingInput, file: Item) => RingInput | null | Promise<RingInput>,
    ];
    const other = async () => buffer(await historyKeyId(generateKey()));
    const cases: Bad[] = [
        ['a past key left out', 'stale', (ring) => ({ ...ring, entries: [] })],
        [
            'one more past key',
            'stale',
            async (ring) => ({
                ...ring,
                entries: [...ring.entries, { ...ring.entries[0]!, keyId: await other() }],
            }),
        ],
        [
            'a past key twice',
            'stale',
            (ring) => ({ ...ring, entries: [...ring.entries, ring.entries[0]!] }),
        ],
        ['a key that nothing closes', 'stale', (ring) => ({ ...ring, closes: [] })],
        [
            'a list somebody else signed',
            'bad-signature',
            (ring) => ({
                ...ring,
                closes: ring.closes.map((each) => ({ ...each, signature: garbage(64) })),
            }),
        ],
        ['a version nobody named left out', 'stale', (ring) => ({ ...ring, named: [] })],
        [
            'a version that has its name',
            'stale',
            async (ring, file) => ({
                ...ring,
                named: [
                    ...ring.named,
                    {
                        versionId: (await versionsOf(file.id)).find((row) => row.keyId)!.id,
                        key: ring.named[0]!.key,
                    },
                ],
            }),
        ],
        [
            'the new key for a past one',
            'stale',
            (ring) => ({ ...ring, keyId: ring.entries[0]!.keyId }),
        ],
        // The server was set to carry them since the device read the work.
        ['no past at all', 'stale', () => null],
    ];
    test.each(cases)('%s', async (_what, status, ring) => {
        const file = await own.file(folder);
        await older(own, file, owner.userId);
        await older(own, file, owner.userId, { unnamed: true });
        const run = await change(own, folder);
        const above = await run.send(folder, root);
        const before = [await rowOf(file.id), await versionsOf(file.id)];
        const sent = await run.send(file, above.now, { ring: (made) => ring(made, file) });
        expect(sent.status).toBe(status);
        expect([await rowOf(file.id), await versionsOf(file.id)]).toEqual(before);
        expect(await entriesOf(file.id)).toHaveLength(0);
        // And the change goes on.
        expect((await run.send(file, above.now)).status).toBe('ok');
    });

    test('a list of the versions there were before one was deleted', async () => {
        const file = await own.file(folder);
        await older(own, file, owner.userId);
        const gone = await older(own, file, owner.userId);
        const run = await change(own, folder);
        const above = await run.send(folder, root);
        const sent = await run.send(file, above.now, {
            ring: async (ring) => {
                await drive.discardVersion(own.workspaceId, gone.id, owner.userId);
                return ring;
            },
        });
        expect(['stale', 'bad-signature']).toContain(sent.status);
        expect(await entriesOf(file.id)).toHaveLength(0);
        expect((await run.send(file, above.now)).status).toBe('ok');
    });

    test('every version sealed again, as before there were past keys, once the file has one', async () => {
        let file = await own.file(folder);
        await older(own, file, owner.userId);
        file = await through(file);
        const run = await change(own, folder);
        const above = await run.send(folder, root);
        const sent = await run.send(file, above.now, { old: true, ring: () => null });
        expect(sent.status).toBe('unsupported');
        expect((await run.send(file, above.now)).status).toBe('ok');
    });

    test('a folder’s: its past key opens what was moved out of it', async () => {
        const run = await change(own, folder);
        const ring = {
            keyId: await other(),
            entries: [],
            closes: [],
            named: [],
        };
        const sent = await run.send(folder, root, { ring: () => ring });
        expect(sent.status).toBe('unsupported');
    });
});

test('a record sealed again by a server from before has no key named', async () => {
    const file = await own.file(folder);
    const past = await older(own, file, owner.userId);
    await db
        .update(fileVersions)
        .set({ contentKeyEnvelope: garbage(84) })
        .where(eq(fileVersions.id, past.id));
    const row = (await versionsOf(file.id)).find((version) => version.id === past.id)!;
    expect([row.keyId, row.keyEpoch]).toEqual([null, null]);
});

const rotationsLeft = async () =>
    rotations.listRotationWork({
        workspaceId: own.workspaceId,
        rootId: folder.id,
        targetEpoch: folder.epoch,
        pastKeys: 'every',
    });

test('a release from before past keys can’t give the file another key, or swap a version back', async () => {
    let file = await own.file(folder);
    const past = await older(own, file, owner.userId);
    file = await through(file);
    const plain = await own.file(folder);
    const other = await older(own, plain, owner.userId);
    const refused = { cause: { code: '55000' } };
    const newKey = (item: Item) =>
        db
            .update(driveNodes)
            .set({ keyEpoch: item.epoch + 1, keyEnvelope: garbage(72) })
            .where(eq(driveNodes.id, item.id));
    const swap = async (item: Item, to: string) => {
        const present = (await rowOf(item.id)).currentVersionId!;
        await db.transaction(async (tx) => {
            const set = (id: string, supersededAt: Date | null) =>
                tx.update(fileVersions).set({ supersededAt }).where(eq(fileVersions.id, id));
            await set(present, new Date());
            await set(to, null);
        });
    };
    await expect(newKey(file)).rejects.toMatchObject(refused);
    await expect(swap(file, past.id)).rejects.toMatchObject(refused);
    // Anything else of it goes on, and a file without past keys isn't held up.
    await own.rename(file, owner.userId, 'plan');
    expect((await readsPast(own, file, past)).listed).toBe(true);
    await newKey(plain);
    await swap(plain, other.id);
});

describe('in a family, a member’s batch', () => {
    let manager: Account;
    let carol: Account;
    let family: ReturnType<typeof driveOf>;
    let top: Item;
    beforeEach(async () => {
        manager = await account();
        carol = await account();
        const made = await createTestFamily({
            organizerId: manager.userId,
            members: [{ userId: carol.userId }],
        });
        for (const person of [manager, carol]) await holdKey(made.areaIds[0]!, person.userId);
        family = driveOf(made.areaIds[0]!, manager.userId);
        top = await family.root();
        area = { id: family.workspaceId, key: family.top, epoch: 1 };
    });
    let area: Item;
    async function walked(
        file: Item,
        by: string,
        how: Parameters<Awaited<ReturnType<typeof change>>['send']>[2] = {},
    ) {
        const run = await change(family, top, manager.userId);
        const above = await run.send(top, area);
        const sent = await run.send(file, above.now, { ...how, by });
        expect([above.status, sent.status]).toEqual(['ok', 'ok']);
        expect(await run.finish()).toBe(true);
        top = above.now;
        return sent.now;
    }
    const confirm = async (id: string, pastKeys = true) => {
        const done = await keptRepair.confirmReplaced({
            workspaceId: family.workspaceId,
            userId: manager.userId,
            items: [{ id, changeSeq: (await rowOf(id)).changeSeq! }],
            pastKeys,
        });
        if (done.status !== 'ok') throw new Error(done.status);
        const [result] = done.results;
        return result!.status === 'confirmed' ? 'confirmed' : result!.reason;
    };
    const keptOf = async (nodeId: string) => ({
        entries: await db
            .select()
            .from(driveReplacedHistory)
            .where(eq(driveReplacedHistory.nodeId, nodeId)),
        keys: await db.select().from(driveReplacedKeys).where(eq(driveReplacedKeys.nodeId, nodeId)),
    });

    test('has what it replaced kept until it is confirmed: the first entry, and every key it ended', async () => {
        const start = await family.file(top);
        await older(family, start, carol.userId);
        const second = await walked(start, manager.userId);
        const [mine] = await entriesOf(start.id);
        // By the manager's own batch nothing waits.
        expect(mine!.waits).toBe(false);
        expect(await keptOf(start.id)).toEqual({ entries: [], keys: [] });

        await older(family, second, carol.userId);
        const third = await walked(second, carol.userId);
        const once = await keptOf(start.id);
        expect(once.entries).toHaveLength(1);
        expect(once.entries[0]).toMatchObject({
            keyId: mine!.keyId,
            keyEnvelope: mine!.keyEnvelope,
            keyEpoch: second.epoch,
        });
        const waits = new Map(
            (await entriesOf(start.id)).map((row) => [row.keyId.toString('hex'), row.waits]),
        );
        expect(waits.get(mine!.keyId.toString('hex'))).toBe(false);
        expect([...waits.values()].filter(Boolean)).toHaveLength(1);
        expect(waits.size).toBe(2);

        // Her second one: the first entry stays the one that counts, and the key it ended is kept beside the other.
        await older(family, third, carol.userId);
        await walked(third, carol.userId);
        const twice = await keptOf(start.id);
        expect(twice.entries.find((row) => row.keyId.equals(mine!.keyId))).toEqual(once.entries[0]);
        const opened = await family.keysFrom(
            (await family.replaced([start.id])).items[0]!.replaced.keys,
            (await family.replaced([start.id])).replacedSteps,
        );
        for (const { key } of [second, third]) expect(family.among(opened, key)).toBe(true);

        // An app from before past keys compared the rest of it, and lets go of nothing.
        expect(await confirm(start.id, false)).toBe('past-keys');
        expect(await keptOf(start.id)).toEqual(twice);
        expect(await confirm(start.id)).toBe('confirmed');
        expect(await keptOf(start.id)).toEqual({ entries: [], keys: [] });
        for (const row of await entriesOf(start.id)) expect(row.waits).toBe(false);
    });

    test('goes back whole when the file is set aside in the same change', async () => {
        const start = await family.file(top);
        const past = await older(family, start, carol.userId);
        const file = await walked(start, manager.userId);
        await older(family, file, carol.userId);
        const before = await entriesOf(file.id);
        const run = await change(family, top, manager.userId);
        const above = await run.send(top, area);
        const hers = await run.send(file, above.now, { by: carol.userId });
        expect([hers.status, (await entriesOf(file.id)).length]).toEqual(['ok', 2]);

        const [aside] = await rotations.freezeNodes({
            workspaceId: run.workspaceId,
            rootId: run.rootId,
            targetEpoch: run.targetEpoch,
            userId: manager.userId,
            nodes: [{ id: file.id, changeSeq: (await rowOf(file.id)).changeSeq! }],
        });
        expect(aside!.status).toBe('ok');
        expect((await rowOf(file.id)).keyEpoch).toBe(file.epoch);
        expect(await entriesOf(file.id)).toEqual(before);
        expect((await readsPast(family, file, past)).listed).toBe(true);
    });

    test('that waits doesn’t hold up the next change when the last version under a past key is gone', async () => {
        const start = await family.file(top);
        const past = await older(family, start, carol.userId);
        const hers = await walked(start, carol.userId);
        await drive.discardVersion(family.workspaceId, past.id, manager.userId);
        const [entry] = await entriesOf(start.id);
        const next = await walked(hers, manager.userId);
        const [after] = await entriesOf(start.id);
        expect([after!.keyId, after!.keyEpoch]).toEqual([entry!.keyId, next.epoch]);
        expect(await confirm(start.id)).toBe('confirmed');
        expect(await entriesOf(start.id)).toHaveLength(0);
    });

    test('that left a version without a name isn’t confirmed until it has one, or is gone', async () => {
        const start = await family.file(top);
        const past = await older(family, start, carol.userId, { unnamed: true });
        const now = await walked(start, carol.userId, {
            ring: (ring) => ({
                ...ring,
                entries: [],
                closes: [],
                named: [{ versionId: past.id, key: null }],
            }),
        });
        expect(await confirm(start.id)).toBe('unnamed');
        // Nor when a manager's own walk finds nothing for it: that device may not have had the kept key.
        const again = await walked(now, manager.userId);
        expect(await confirm(start.id)).toBe('unnamed');
        expect((await keptOf(start.id)).keys).not.toHaveLength(0);
        // It names it with the key that was kept.
        const named = await walked(again, manager.userId, { held: [start] });
        expect((await readsPast(family, named, past)).listed).toBe(true);
        expect(await confirm(start.id)).toBe('confirmed');
        expect((await keptOf(start.id)).keys).toHaveLength(0);
    });

    test('that named a version is put right by a manager’s, and by nobody else’s', async () => {
        const start = await family.file(top);
        const past = await older(family, start, carol.userId, { unnamed: true });
        const wrong = buffer(await historyKeyId(generateKey()));
        const now = await walked(start, carol.userId, {
            ring: async (ring) => {
                const listed = await linesFor(past.id, start.id);
                const statement = historyListStatement({
                    workspaceId: family.workspaceId,
                    nodeId: start.id,
                    keyId: wrong,
                    signerId: carol.userId,
                    signerKeyVersion: 1,
                    listed,
                });
                return {
                    ...ring,
                    entries: [{ keyId: wrong, keyEnvelope: null }],
                    closes: [{ keyId: wrong, signature: signerFor(carol.userId).sign(statement) }],
                    named: [{ versionId: past.id, key: { id: wrong, epoch: start.epoch } }],
                };
            },
        });
        const right = async (ring: RingInput): Promise<RingInput> => {
            const made = await ringOf(
                family,
                now,
                manager.userId,
                {
                    key: rightKey,
                    epoch: (await db.select().from(driveNodes).where(eq(driveNodes.id, top.id)))[0]!
                        .keyEpoch,
                },
                { entries: [], open: [], unnamed: [past.id] },
                [start],
            );
            return { ...made, keyId: ring.keyId };
        };
        const rightKey = generateKey();
        const run = await change(family, top, manager.userId);
        const above = await run.send(top, area);
        const hers = await run.send(now, above.now, {
            by: carol.userId,
            ring: right,
            key: rightKey,
        });
        expect(hers.status).toBe('unsupported');
        const his = await run.send(now, above.now, {
            by: manager.userId,
            ring: right,
            key: rightKey,
        });
        expect(his.status).toBe('ok');
        expect((await readsPast(family, his.now, past)).listed).toBe(true);
    });

    async function linesFor(versionId: string, nodeId: string) {
        const row = (await versionsOf(nodeId)).find((version) => version.id === versionId)!;
        return listedVersion({
            ...row,
            versionId,
            objectId: row.objectId!,
            contentSuite: 2,
            contentKeyEnvelope: row.contentKeyEnvelope!,
        })!;
    }
});
