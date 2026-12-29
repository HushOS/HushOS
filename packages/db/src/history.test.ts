import { createHash } from 'node:crypto';
import { generateKey, openVersion, sealVersion } from '@hushos/crypto/drive';
import { historyKeyId, openHistoryEntry, sealHistoryEntry } from '@hushos/crypto/history';
import { judgePast } from '@hushos/crypto/replaced-history';
import { and, eq, inArray, isNotNull } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, test } from 'vitest';
import {
    closeDatabase,
    createTestFamily,
    holdOwnWorkspace,
    reading,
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
import * as signed from '../test/signed';
import { db } from './client';
import * as drive from './drive';
import { pastPage, type RingInput } from './history';
import * as keptRepair from './kept-repair';
import * as rotations from './rotations';
import {
    driveNodes,
    driveReplacedHistory,
    driveReplacedKeys,
    driveReplacedParts,
    fileVersions,
} from './schema';
import { historyListStatement, listedVersion } from './signatures';

import {
    buffer,
    change,
    entriesOf,
    older,
    readsPast,
    ringOf,
    sealedUnder,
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

/* The rows of versions that the database hands over while `work` runs, by their records. */
async function recordsRead(work: () => Promise<unknown>) {
    const seen = new Set<string>();
    await reading(({ rows }) => {
        for (const row of rows) if (row.content_key_envelope) seen.add(row.id);
    }, work);
    return seen;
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

    test('but not while the file has a version nobody named the key of, which may be under it', async () => {
        const start = await own.file(folder);
        const first = await older(own, start, owner.userId);
        const second = await older(own, start, owner.userId);
        const file = await through(start);
        // Sealed again under its key, which takes its name (file_versions_clear_key_id).
        const { contentKey, context } = second;
        const record = { contentKey, plaintextSize: 10, thumbnailBytes: 0 };
        const contentKeyEnvelope = buffer(await sealVersion(record, start.key, context));
        await db
            .update(fileVersions)
            .set({ contentKeyEnvelope })
            .where(eq(fileVersions.id, second.id));
        expect((await versionsOf(file.id)).find(({ id }) => id === second.id)!.keyId).toBeNull();
        await drive.discardVersion(own.workspaceId, first.id, owner.userId);
        expect(await entriesOf(file.id)).toHaveLength(1);
        // The entry is all that a device has of that key.
        const now = await through(file);
        const read = await readsPast(own, now, second);
        expect(buffer(read.contentKey).equals(buffer(second.contentKey))).toBe(true);
    });

    /* Ten versions under a key that ended before, and one saved since. */
    async function longClosed() {
        const start = await own.file(folder);
        const past = [];
        for (let i = 0; i < 10; i++) past.push(await older(own, start, owner.userId));
        const file = await through(start);
        return { file, past, since: await older(own, file, owner.userId) };
    }
    test('reads the records only of what is still to be closed, and every version opens after it', async () => {
        const { file, past, since } = await longClosed();
        const run = await change(own, folder);
        const above = await run.send(folder, root);
        const read = await recordsRead(() => run.work(file.id));
        expect(past.some(({ id }) => read.has(id))).toBe(false);
        expect(read.has(since.id)).toBe(true);
        const taken = await recordsRead(async () => {
            const sent = await run.send(file, above.now);
            expect(sent.status).toBe('ok');
            Object.assign(file, sent.now);
        });
        expect(past.some(({ id }) => taken.has(id))).toBe(false);
        expect(await run.finish()).toBe(true);
        for (const each of [...past, since]) {
            const opened = await readsPast(own, file, each);
            expect(opened.listed).toBe(true);
            expect(buffer(opened.contentKey).equals(buffer(each.contentKey))).toBe(true);
        }
    });

    test('hands out a page of files up to a number of versions, a file never split and none left out', async () => {
        const [a, b, c] = [
            await own.file(folder),
            await own.file(folder),
            await own.file(folder),
        ].sort((x, y) => (x.id < y.id ? -1 : 1));
        for (const [file, many] of [
            [a!, 2],
            [b!, 4],
            [c!, 1],
        ] as const)
            for (let i = 0; i < many; i++) await older(own, file, owner.userId);
        const run = await change(own, folder);
        const pages = async (how: { pastKeys?: 'every'; versions: number }) => {
            const all: string[][] = [];
            for (let after: Page['nextCursor'] = null; ;) {
                const page: Page = await rotations.listRotationWork({ ...run, ...how, after });
                all.push(page.nodes.map((node) => node.id));
                if (!page.nextCursor) return all;
                after = page.nextCursor;
            }
        };
        type Page = Awaited<ReturnType<typeof rotations.listRotationWork>>;
        const whole = [[folder.id, a!.id, b!.id, c!.id]];
        for (const pastKeys of ['every', undefined] as const) {
            expect(await pages({ pastKeys, versions: 7 })).toEqual(whole);
            // The second goes past it with the first, and is more than it by itself.
            expect(await pages({ pastKeys, versions: 3 })).toEqual([
                [folder.id, a!.id],
                [b!.id],
                [c!.id],
            ]);
        }
        // What a list closes already is not read, and doesn't count; a device without past keys gets it all.
        const above = await run.send(folder, root);
        for (const file of [a!, b!, c!]) await run.send(file, above.now);
        await run.finish();
        folder = above.now;
        Object.assign(run, await change(own, folder));
        expect(await pages({ pastKeys: 'every', versions: 0 })).toEqual(whole);
        expect(await pages({ versions: 3 })).toHaveLength(3);

        // But for those that wait to be compared, or have a record kept: they are read all the same.
        const all = [folder.id, a!.id, b!.id, c!.id];
        const every = { pastKeys: 'every', versions: 1 } as const;
        await db
            .update(fileVersions)
            .set({ keyIdWaits: true })
            .where(and(eq(fileVersions.nodeId, a!.id), isNotNull(fileVersions.supersededAt)));
        expect(await pages(every)).toEqual([[folder.id], [a!.id], [b!.id, c!.id]]);
        const kept = (await versionsOf(b!.id)).filter((version) => version.supersededAt);
        await db.insert(driveReplacedParts).values(
            kept.map(({ id }) => ({
                workspaceId: own.workspaceId,
                nodeId: b!.id,
                kind: 'version' as const,
                versionId: id,
                keyEpoch: b!.epoch,
                envelope: garbage(84),
                replacedBy: [owner.userId],
            })),
        );
        expect(await pages(every)).toEqual(all.map((id) => [id]));
        await db.delete(driveReplacedParts);
        await db.update(fileVersions).set({ keyIdWaits: false });
        expect(await pages(every)).toEqual([all]);
    });

    test('counts what is under a key this change ended itself, for a file that comes up again', async () => {
        const file = await own.file(folder);
        const other = await own.file(folder);
        for (let i = 0; i < 3; i++) await older(own, file, owner.userId);
        const run = await change(own, folder);
        const above = await run.send(folder, root);
        for (const each of [file, other]) await run.send(each, above.now);
        // Their folder got a key again since, as after one that opened for nobody.
        await db
            .update(driveNodes)
            .set({ parentKeyEpoch: folder.epoch })
            .where(inArray(driveNodes.id, [file.id, other.id]));
        const both = [file.id, other.id].sort();
        const page = async (versions: number) => {
            const work = await rotations.listRotationWork({ ...run, pastKeys: 'every', versions });
            return work.nodes.map((node) => node.id);
        };
        expect(await page(3)).toEqual(both);
        expect(await page(2)).toEqual(both[0] === file.id ? [file.id] : [other.id]);
        const read = await recordsRead(() => page(3));
        const past = (await versionsOf(file.id)).filter((version) => version.supersededAt);
        expect(past.every(({ id }) => read.has(id))).toBe(true);
    });

    test('its list goes with the first page that has a version under it, for whoever asks for it once', async () => {
        const start = await own.file(folder);
        // Fifty to a page: the older key's versions are all on the second.
        const first = await older(own, start, owner.userId);
        let file = await through(start);
        const second = [];
        for (let i = 0; i < 53; i++) second.push(await older(own, file, owner.userId));
        file = await through(file);
        const [old, long] = [first, second[0]!].map(
            async ({ id }) => (await versionsOf(file.id)).find((row) => row.id === id)!.keyId!,
        );
        const page = async (after: string | null, listsOnce?: boolean) => {
            const asked = { workspaceId: own.workspaceId, nodeId: file.id, userId: owner.userId };
            return (await drive.listHistory({ ...asked, after, pastKeys: true, listsOnce }))!;
        };
        const lists = ({ pastKeys }: Awaited<ReturnType<typeof page>>) =>
            new Map(pastKeys.map((key) => [key.keyId.toString('hex'), key.listed?.length ?? null]));
        const [oldId, longId] = [(await old!).toString('hex'), (await long!).toString('hex')];
        const top = await page(null, true);
        expect(top.versions).toHaveLength(50);
        expect(lists(top)).toEqual(new Map([[longId, 53 * 32]]));
        const next = await page(top.nextCursor, true);
        expect(lists(next)).toEqual(
            new Map([
                [longId, null],
                [oldId, 32],
            ]),
        );
        // An app that doesn't ask gets every list on every page.
        expect(lists(await page(top.nextCursor))).toEqual(
            new Map([
                [longId, 53 * 32],
                [oldId, 32],
            ]),
        );
    });

    test('a save can’t name a key that ended as the file’s', async () => {
        const start = await own.file(folder);
        await older(own, start, owner.userId);
        const file = await through(start);
        const save = async (key: Uint8Array) =>
            own.upload({ onto: file, keyId: buffer(await historyKeyId(key)) });
        await expect(save(start.key)).rejects.toThrow('stale');
        await older(own, file, owner.userId);
        // Nor one that began before the key ended, when it is sent for the new one.
        const begun = await save(file.key);
        const now = await through(file);
        await expect(begun.finish()).rejects.toThrow('conflicted');
        const attach = async (key: Uint8Array) => {
            const attached = await signed.attachUpload(own.workspaceId, begun.uploadId, {
                mode: 'same-node',
                userId: owner.userId,
                keyEpoch: now.epoch,
                contentKeyEnvelope: garbage(84),
                keyId: buffer(await historyKeyId(key)),
            });
            return attached.status;
        };
        expect(await attach(file.key)).toBe('stale');
        expect(await attach(now.key)).toBe('published');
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

test('a key that a list closed before can neither be left out of a batch nor be the file’s again', async () => {
    const start = await own.file(folder);
    const past = await older(own, start, owner.userId);
    const file = await through(start);
    const run = await change(own, folder);
    const above = await run.send(folder, root);
    const ended = buffer(await historyKeyId(start.key));
    const before = [await versionsOf(file.id), await entriesOf(file.id)];
    for (const ring of [
        (sent: RingInput) => ({ ...sent, entries: [] }),
        (sent: RingInput) => ({ ...sent, keyId: ended }),
    ])
        expect((await run.send(file, above.now, { ring })).status).toBe('stale');
    expect([await versionsOf(file.id), await entriesOf(file.id)]).toEqual(before);
    const sent = await run.send(file, above.now);
    expect([sent.status, await run.finish()]).toEqual(['ok', true]);
    expect((await readsPast(own, sent.now, past)).listed).toBe(true);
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
        const since = async () =>
            (await family.replaced([start.id])).items[0]!.past!.kept.map((entry) => [
                entry.key_id.toString('hex'),
                entry.since,
            ]);
        expect(await since()).toEqual([[mine!.keyId.toString('hex'), false]]);

        // Her second one: the first entry stays the one that counts, and the key it ended is kept beside the other.
        await older(family, third, carol.userId);
        await walked(third, carol.userId);
        const twice = await keptOf(start.id);
        expect(twice.entries.find((row) => row.keyId.equals(mine!.keyId))).toEqual(once.entries[0]);
        // That of the key her first one closed was hers as well.
        const hers = buffer(await historyKeyId(second.key)).toString('hex');
        expect(new Map((await since()) as [string, boolean][])).toEqual(
            new Map([
                [mine!.keyId.toString('hex'), false],
                [hers, true],
            ]),
        );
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

    test('is compared by the versions it closed a key over, without those of the lists before it', async () => {
        const start = await family.file(top);
        const first = await older(family, start, carol.userId);
        const second = await walked(start, manager.userId);
        const hers = await older(family, second, carol.userId);
        await walked(second, carol.userId);
        const page = () => db.transaction((tx) => pastPage(tx, [start.id]));
        const past = (await page()).get(start.id)!;
        const entries = new Map(past.entries.map((entry) => [entry.ofEpoch, entry]));
        expect(entries.get(start.epoch)).toMatchObject({ waits: false, rest: null });
        const closed = entries.get(second.epoch)!;
        expect(closed.waits).toBe(true);
        expect(closed.rest).toHaveLength(32);
        expect(closed.rest).toEqual(closed.listed);
        const read = await recordsRead(page);
        expect([read.has(first.id), read.has(hers.id)]).toEqual([false, true]);
    });

    test('keeps what opens the first entry when a second batch replaces it too, before anybody looked', async () => {
        const start = await family.file(top);
        const past = await older(family, start, carol.userId);
        const other = await older(family, start, carol.userId, { unnamed: true });
        const second = await walked(start, carol.userId);
        const keyId = buffer(await historyKeyId(start.key));
        await walked(second, carol.userId, {
            ring: (ring) => ({ ...ring, entries: [{ keyId, keyEnvelope: garbage(168) }] }),
        });
        // One of the versions is deleted for good meanwhile, which takes nothing another needs.
        await drive.discardVersion(family.workspaceId, other.id, manager.userId);

        // A manager's device, from what was kept alone.
        const { items, replacedSteps } = await family.replaced([start.id]);
        const keys = await family.keysFrom(items[0]!.replaced.keys, replacedSteps);
        const [entry] = (await keptOf(start.id)).entries;
        const opened = await Promise.all(
            keys.map((key) => openHistoryEntry(entry!, key, entry!.keyEnvelope).catch(() => null)),
        );
        const found = opened.find((each) => each !== null)!;
        const row = (await versionsOf(start.id)).find((version) => version.id === past.id)!;
        const read = await openVersion(row.contentKeyEnvelope!, found.key, past.context);
        expect(buffer(read.contentKey).equals(buffer(past.contentKey))).toBe(true);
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

        expect(await setAside(run, file)).toBe('ok');
        expect((await rowOf(file.id)).keyEpoch).toBe(file.epoch);
        expect(await entriesOf(file.id)).toEqual(before);
        expect((await readsPast(family, file, past)).listed).toBe(true);
    });

    async function setAside(run: Awaited<ReturnType<typeof change>>, file: Item) {
        const { workspaceId, rootId, targetEpoch } = run;
        const { changeSeq } = await rowOf(file.id);
        const nodes = [{ id: file.id, changeSeq: changeSeq! }];
        const by = { userId: manager.userId, nodes };
        const [aside] = await rotations.freezeNodes({ workspaceId, rootId, targetEpoch, ...by });
        return aside!.status;
    }

    const linesOf = async (fileId: string, ...ids: string[]) =>
        Buffer.concat(
            (await Promise.all(ids.map((id) => linesFor(id, fileId)))).sort((a, b) => a.compare(b)),
        );

    test('whose list a manager signs again has that back too when the file is set aside', async () => {
        const start = await family.file(top);
        const past = await older(family, start, carol.userId);
        const hers = await walked(start, carol.userId);
        const before = await entriesOf(start.id);
        // With one that came since on it as well.
        const late = await older(family, start, carol.userId);
        const statement = historyListStatement(1, {
            workspaceId: family.workspaceId,
            nodeId: start.id,
            keyId: before[0]!.keyId,
            signerId: manager.userId,
            signerKeyVersion: 1,
            listed: await linesOf(start.id, past.id, late.id),
        });
        const signature = signerFor(manager.userId).sign(statement);
        const signs = (ring: RingInput): RingInput => ({
            ...ring,
            closes: [{ keyId: before[0]!.keyId, signature }],
        });
        const run = await change(family, top, manager.userId);
        const above = await run.send(top, area);
        expect((await run.send(hers, above.now, { ring: signs })).status).toBe('ok');
        expect((await entriesOf(start.id))[0]).toMatchObject({
            signerId: manager.userId,
            prevSignerId: carol.userId,
        });
        expect(await setAside(run, start)).toBe('ok');
        expect(await entriesOf(start.id)).toEqual(before);
        expect((await readsPast(family, hers, past)).listed).toBe(true);
    });

    test('and once the change is over, only the new list is there', async () => {
        const start = await family.file(top);
        const past = await older(family, start, carol.userId);
        const hers = await walked(start, carol.userId);
        const listed = await linesFor(past.id, start.id);
        await walked(hers, manager.userId, {
            ring: (ring) => {
                const { keyId } = ring.entries[0]!;
                const at = { workspaceId: family.workspaceId, nodeId: start.id, keyId };
                const by = { signerId: manager.userId, signerKeyVersion: 1 };
                const statement = historyListStatement(1, { ...at, ...by, listed });
                const signature = signerFor(manager.userId).sign(statement);
                return { ...ring, closes: [{ keyId, signature }] };
            },
        });
        expect((await entriesOf(start.id))[0]).toMatchObject({
            signerId: manager.userId,
            prevListed: null,
            prevSignerId: null,
            prevSignerKeyVersion: null,
            prevSignature: null,
        });
    });

    test('and stays the one signed last in a folder set aside, whatever a later batch says of its entries', async () => {
        const inner = await family.folder(top);
        const start = await family.file(inner);
        const past = await older(family, start, carol.userId);
        const run = await change(family, top, manager.userId);
        const above = await run.send(top, area);
        const folder = await run.send(inner, above.now);
        const hers = await run.send(start, folder.now, { by: carol.userId });
        expect([hers.status, await run.finish()]).toEqual(['ok', true]);
        const { keyId } = (await entriesOf(start.id))[0]!;

        // The manager's batch signs its list again, and the folder is set aside with the file in it.
        const next = await change(family, above.now, manager.userId);
        const top2 = await next.send(above.now, area);
        const folder2 = await next.send(folder.now, top2.now);
        const statement = historyListStatement(1, {
            workspaceId: family.workspaceId,
            nodeId: start.id,
            keyId,
            signerId: manager.userId,
            signerKeyVersion: 1,
            listed: await linesOf(start.id, past.id),
        });
        const signature = signerFor(manager.userId).sign(statement);
        // As a device does, with an entry that names the list it signs.
        const key = generateKey();
        const keyEnvelope = buffer(
            await sealHistoryEntry(
                {
                    workspaceId: family.workspaceId,
                    nodeId: start.id,
                    keyId,
                    keyEpoch: next.targetEpoch,
                },
                key,
                {
                    key: start.key,
                    list: createHash('sha256').update(statement).digest(),
                    upgrade: null,
                    reserved: null,
                },
            ),
        );
        const his = await next.send(hers.now, folder2.now, {
            key,
            ring: (ring) => ({
                ...ring,
                entries: ring.entries.map((entry) =>
                    entry.keyId.equals(keyId) ? { keyId, keyEnvelope } : entry,
                ),
                closes: [...ring.closes, { keyId, signature }],
            }),
        });
        expect(his.status).toBe('ok');
        expect(await setAside(next, folder.now)).toBe('ok');
        expect(await next.finish()).toBe(true);
        const entry = async () =>
            (await entriesOf(start.id)).find((each) => each.keyId.equals(keyId))!;
        expect((await entry()).prevSignerId).toBe(carol.userId);

        const thaw = await change(family, folder.now, manager.userId, 'every', true);
        const again = await thaw.send(folder.now, top2.now, { before: folder2.now });
        const last = await thaw.send(his.now, again.now, {
            by: carol.userId,
            ring: (ring) => ({ ...ring, fromBefore: true }),
        });
        expect([again.status, last.status]).toEqual(['ok', 'ok']);
        expect((await entry()).signerId).toBe(manager.userId);
        expect((await readsPast(family, last.now, past)).listed).toBe(true);
    });

    test('of a file given a second key in the change leaves no entry for its own key when it is set aside', async () => {
        const file = await family.file(top);
        const past = await older(family, file, carol.userId);
        const run = await change(family, top, manager.userId);
        const above = await run.send(top, area);
        const hers = await run.send(file, above.now, { by: carol.userId });
        const { from } = (await drive.allocateKeyEpochs(family.workspaceId, 1))!;
        const his = await run.send(hers.now, above.now, { again: from });
        expect([his.status, (await entriesOf(file.id)).length]).toEqual(['ok', 1]);
        expect(await setAside(run, file)).toBe('ok');
        // The version is under the file's own key again, which is no past one.
        expect(await entriesOf(file.id)).toEqual([]);
        const row = (await versionsOf(file.id)).find((version) => version.id === past.id)!;
        expect(row.keyId!.equals(buffer(await historyKeyId(file.key)))).toBe(true);
    });

    test.each([
        ['a member’s batch', () => carol.userId],
        ['a manager’s', () => manager.userId],
    ])('of a file %s gave a dead key come back with the key it had before', async (_who, by) => {
        const start = await family.file(top);
        const first = await older(family, start, carol.userId);
        const file = await walked(start, manager.userId);
        const second = await older(family, file, carol.userId);
        const [had] = await entriesOf(file.id);

        const run = await change(family, top, manager.userId);
        const above = await run.send(top, area);
        const dead = await run.send(file, above.now, { by: by(), dead: true });
        expect([dead.status, (await entriesOf(file.id)).length]).toEqual(['ok', 2]);
        const { from: again } = (await drive.allocateKeyEpochs(family.workspaceId, 1))!;
        const back = await run.send(file, above.now, { again, before: dead.now });
        expect(back.status).toBe('ok');
        // The key that was ended for nobody is ended by this one, with a list of its own.
        const key = buffer(await historyKeyId(file.key));
        const ended = (await entriesOf(file.id)).find((entry) => entry.keyId.equals(key))!;
        expect(ended.signerId).toBe(manager.userId);
        const other = (await entriesOf(file.id)).find((entry) => !entry.keyId.equals(key))!;
        expect([other.listed, other.signature]).toEqual([had!.listed, had!.signature]);
        expect(await run.finish()).toBe(true);
        top = above.now;
        const now = await walked(back.now, carol.userId);
        for (const past of [first, second]) {
            const read = await readsPast(family, now, past);
            expect(buffer(read.contentKey).equals(buffer(past.contentKey))).toBe(true);
            expect(read.listed).toBe(true);
        }
    });

    test('of a file given its key again after a dead one leaves it as it was when it is set aside', async () => {
        const start = await family.file(top);
        const first = await older(family, start, carol.userId);
        const file = await walked(start, manager.userId);
        const second = await older(family, file, carol.userId);
        const before = await entriesOf(file.id);

        const run = await change(family, top, manager.userId);
        const above = await run.send(top, area);
        const dead = await run.send(file, above.now, { by: carol.userId, dead: true });
        const { from: again } = (await drive.allocateKeyEpochs(family.workspaceId, 1))!;
        const back = await run.send(file, above.now, { again, before: dead.now });
        expect([dead.status, back.status]).toEqual(['ok', 'ok']);
        expect(await entriesOf(file.id)).toHaveLength(2);

        expect(await setAside(run, file)).toBe('ok');
        expect((await rowOf(file.id)).keyEpoch).toBe(file.epoch);
        expect(await entriesOf(file.id)).toEqual(before);
        expect((await readsPast(family, file, first)).listed).toBe(true);
        const row = (await versionsOf(file.id)).find((version) => version.id === second.id)!;
        const read = await openVersion(row.contentKeyEnvelope!, file.key, second.context);
        expect(buffer(read.contentKey).equals(buffer(second.contentKey))).toBe(true);
    });

    /*
     * The key of an earlier version is only among what was kept. A manager's batch finds it, names the version with it
     * and closes it, and the file is set aside in the same change: its entry goes, and only what was kept has the key.
     */
    test.each(['replaced by a member’s batch', 'replaced by a member’s move'])(
        'that a file set aside needs for its past is held until it has new keys: a key %s',
        async (what) => {
            const batch = what.includes('batch');
            const start = await family.file(top);
            const past = await older(family, start, carol.userId, { unnamed: true });
            // Hers leaves it without a name, as the change before had to.
            if (batch)
                await db
                    .update(fileVersions)
                    .set({ unopened: true })
                    .where(eq(fileVersions.id, past.id));
            const file = batch
                ? await walked(start, carol.userId, {
                      ring: (ring) => ({
                          ...ring,
                          entries: [],
                          closes: [],
                          named: ring.named.map((each) => ({ ...each, key: null })),
                      }),
                  })
                : await besides(start);
            const run = await change(family, top, manager.userId);
            const above = await run.send(top, area);
            const his = await run.send(file, above.now, { held: [start] });
            expect(his.status).toBe('ok');
            expect(await setAside(run, file)).toBe('ok');
            expect(await run.finish()).toBe(true);
            top = above.now;
            const keyId = buffer(await historyKeyId(start.key));
            const named = async () =>
                (await versionsOf(file.id)).find((version) => version.id === past.id)!.keyId;
            expect(await named()).toEqual(keyId);
            expect((await entriesOf(file.id)).some((entry) => entry.keyId.equals(keyId))).toBe(
                false,
            );

            // A manager’s device that compared it doesn’t let go of the key.
            const { changeSeq } = await rowOf(file.id);
            if (batch) expect(await confirm(file.id)).toBe('unnamed');
            else expect(await family.confirm(file.id, changeSeq!)).toBe('needs-new-keys');
            const keys = batch
                ? await family.keysFrom(
                      (await family.replaced([file.id])).items[0]!.replaced.keys,
                      (await family.replaced([file.id])).replacedSteps,
                  )
                : await family.keptKeys(file.id);
            expect(family.among(keys, start.key)).toBe(true);

            // Its next new keys, with what was kept, put it right.
            const next = await change(family, file, manager.userId, 'every', true);
            const sent = await next.send(file, top, {
                held: keys.map((key) => ({ ...start, key })),
                // Its name and its present version went with his batch.
                before: his.now,
            });
            expect([sent.status, await next.finish()]).toEqual(['ok', true]);
            const read = await readsPast(family, sent.now, past);
            expect(buffer(read.contentKey).equals(buffer(past.contentKey))).toBe(true);
            expect(read.listed).toBe(true);
        },
    );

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

    /* Her batch gives a version of no known key the name of one that doesn't open it. */
    async function misnamed(start: Item, versionId: string) {
        const [key, other] = [generateKey(), generateKey()];
        const keyId = buffer(await historyKeyId(other));
        const at = { workspaceId: family.workspaceId, nodeId: start.id, keyId };
        const now = await walked(start, carol.userId, {
            key,
            ring: async (ring) => {
                const statement = historyListStatement(1, {
                    ...at,
                    signerId: carol.userId,
                    signerKeyVersion: 1,
                    listed: await linesFor(versionId, start.id),
                });
                const entry = { key: other, list: null, upgrade: null, reserved: null };
                const envelope = await sealHistoryEntry({ ...at, keyEpoch: 1 }, key, entry);
                return {
                    ...ring,
                    entries: [{ keyId, keyEnvelope: buffer(envelope) }],
                    closes: [{ keyId, signature: signerFor(carol.userId).sign(statement) }],
                    named: [{ versionId, key: { id: keyId, epoch: start.epoch } }],
                };
            },
        });
        return { now };
    }

    test('that a version lost its name after isn’t confirmed until it has one', async () => {
        const start = await family.file(top);
        const past = await older(family, start, carol.userId, { unnamed: true });
        const { now } = await misnamed(start, past.id);
        // A manager's device takes the wrong name off, and may not have had the kept key.
        const again = await walked(now, manager.userId, {
            ring: (ring) => ({ ...ring, named: [{ versionId: past.id, key: null }] }),
        });
        const waits = async () =>
            (await versionsOf(start.id)).find((version) => version.id === past.id)!.keyIdWaits;
        expect([await confirm(start.id), await waits()]).toEqual(['unnamed', true]);
        // Nor does a member's change in between end that.
        const hers = await walked(again, carol.userId);
        expect([await confirm(start.id), await waits()]).toEqual(['unnamed', true]);
        expect((await keptOf(start.id)).keys).not.toHaveLength(0);
        // It names it with the key that was kept.
        const named = await walked(hers, manager.userId, { held: [start] });
        expect((await readsPast(family, named, past)).listed).toBe(true);
        expect(await confirm(start.id)).toBe('confirmed');
        expect((await keptOf(start.id)).keys).toHaveLength(0);
    });

    /* The file under another key of its epoch, its own kept beside it. */
    async function besides(file: Item) {
        const other = { ...file, key: generateKey() };
        const moved = await family.move(file, top, carol.userId, { key: other.key });
        expect(moved.status).toBe('ok');
        await sealedUnder(family, file, other.key, carol.userId);
        const { metadataVersion } = await rowOf(file.id);
        await db
            .update(driveNodes)
            .set({
                metadataEnvelope: await family.named(file.id, other.key, metadataVersion, 'New'),
            })
            .where(eq(driveNodes.id, file.id));
        return other;
    }

    /*
     * A file whose past is sealed under a key that is kept beside its present one of the same epoch: whoever's device
     * walks it without that key, it stays, and gives the versions back later.
     */
    test.each([
        ['a member’s device', () => carol.userId, ['unsupported', 'ok']],
        ['a manager’s', () => manager.userId, ['ok']],
    ])('of %s that lacks a kept key costs the file nothing of its past', async (_who, by, said) => {
        const start = await family.file(top);
        const first = await older(family, start, carol.userId);
        const file = await walked(start, manager.userId);
        const second = await older(family, file, carol.userId);
        const third = await older(family, file, carol.userId, { unnamed: true });
        const other = await besides(file);

        // What a member's device can't open waits for a manager's, as with anything else that doesn't open.
        const run = await change(family, top, manager.userId);
        const above = await run.send(top, area);
        let sent = await run.send(other, above.now, { by: by() });
        const answers = [sent.status];
        if (sent.status !== 'ok') {
            sent = await run.send(other, above.now, { by: manager.userId });
            answers.push(sent.status);
        }
        expect(answers).toEqual(said);
        expect(await run.finish()).toBe(true);
        top = above.now;
        const kept = await family.keptKeys(file.id);
        expect(family.among(kept, file.key)).toBe(true);
        // Nor does a manager's device that finds the name and the key in order let go of it.
        await family.confirm(file.id, (await rowOf(file.id)).changeSeq!);
        expect(await family.keptKeys(file.id)).toHaveLength(kept.length);

        const held = kept.map((key) => ({ ...file, key }));
        const now = await walked(sent.now, manager.userId, { held });
        // The list of the key the second is under was made without the third, which nobody had named the key of.
        for (const [past, listed] of [
            [first, true],
            [second, true],
            [third, false],
        ] as const) {
            const read = await readsPast(family, now, past);
            expect(buffer(read.contentKey).equals(buffer(past.contentKey))).toBe(true);
            expect(read.listed).toBe(listed);
        }
        // With nothing left that needs it, it goes.
        expect(await family.keptKeys(file.id)).toHaveLength(0);
    });

    test('of a member finishes what a manager’s left unopened, and the first list stays when the key is there', async () => {
        const file = await family.file(top);
        const past = await older(family, file, carol.userId);
        const his = await walked(await besides(file), manager.userId);
        const [first] = await entriesOf(file.id);
        expect([first!.keyEnvelope, first!.signerId]).toEqual([null, manager.userId]);
        // Hers has no more of it than his had, and the change is finished all the same.
        const hers = await walked(his, carol.userId);
        expect((await rowOf(file.id)).keyEpoch).toBe(hers.epoch);
        expect(await entriesOf(file.id)).toEqual([first]);
        expect(family.among(await family.keptKeys(file.id), file.key)).toBe(true);
        // The key is only ever given to a manager's device: from hers it isn't taken.
        const run = await change(family, top, manager.userId);
        const above = await run.send(top, area);
        type Ring = (ring: RingInput) => RingInput;
        const send = (by: string, ring?: Ring) =>
            run.send(hers, above.now, { by, held: [file], ring });
        expect((await send(carol.userId)).status).toBe('unsupported');
        // Nor another list for it, a manager's either.
        const statement = historyListStatement(1, {
            workspaceId: family.workspaceId,
            nodeId: file.id,
            keyId: first!.keyId,
            signerId: manager.userId,
            signerKeyVersion: 1,
            listed: await linesFor(past.id, file.id),
        });
        const signature = signerFor(manager.userId).sign(statement);
        const again: Ring = (ring) => ({ ...ring, closes: [{ keyId: first!.keyId, signature }] });
        expect((await send(manager.userId, again)).status).toBe('stale');
        expect(await entriesOf(file.id)).toEqual([first]);
        expect((await send(manager.userId)).status).toBe('ok');
        const list = { listed: first!.listed, signature: first!.signature, waits: false };
        expect(await entriesOf(file.id)).toMatchObject([list]);
        // Set aside in the same change, it is as it was before, and the list too.
        expect([await setAside(run, file), await entriesOf(file.id)]).toEqual(['ok', [first]]);
    });

    test('and with the key there, the versions open, and one that came since isn’t on the list', async () => {
        const file = await family.file(top);
        const past = await older(family, file, carol.userId);
        const his = await walked(await besides(file), manager.userId);
        const [first] = await entriesOf(file.id);
        const late = await older(family, file, carol.userId);
        const kept = await family.keptKeys(file.id);
        const now = await walked(his, manager.userId, {
            held: kept.map((key) => ({ ...file, key })),
        });
        for (const [version, listed] of [
            [past, true],
            [late, false],
        ] as const) {
            const read = await readsPast(family, now, version);
            expect(buffer(read.contentKey).equals(buffer(version.contentKey))).toBe(true);
            expect(read.listed).toBe(listed);
        }
        const [after] = await entriesOf(file.id);
        expect([after!.listed, after!.signature]).toEqual([first!.listed, first!.signature]);
        // It goes along with the next change like any other, whoever's.
        expect((await readsPast(family, await walked(now, carol.userId), past)).listed).toBe(true);
    });

    test('that names a version leaves what else may open it until that is confirmed', async () => {
        const file = await family.file(top);
        const past = await older(family, file, carol.userId, { unnamed: true });
        const his = await walked(await besides(file), manager.userId);
        const has = async () => family.among(await family.keptKeys(file.id), file.key);
        expect(await has()).toBe(true);
        await misnamed(his, past.id);
        expect((await versionsOf(file.id)).find(({ id }) => id === past.id)!.keyIdWaits).toBe(true);
        expect(await has()).toBe(true);
        const look = async () =>
            family.confirm(file.id, (await rowOf(file.id)).changeSeq!).then(has);
        expect(await look()).toBe(true);
        // Compared by a manager's device, the name stands, and nothing needs the key any more.
        expect(await confirm(file.id)).toBe('confirmed');
        expect(await look()).toBe(false);
    });

    test('that named a version has every list handed out whole until that is confirmed: another key may open it', async () => {
        const start = await family.file(top);
        const past = await older(family, start, carol.userId, { unnamed: true });
        const { now } = await misnamed(start, past.id);
        await older(family, now, carol.userId);
        const run = await change(family, top, manager.userId);
        const lists = async () =>
            (await run.work(start.id)).history!.open.map(({ count, listed }) => [
                count,
                listed?.length ?? null,
            ]);
        expect(await lists()).toEqual([[1, 32]]);
        expect(await confirm(start.id)).toBe('confirmed');
        expect(await lists()).toEqual([[1, null]]);
    });

    test('leaves behind only what a manager’s device already did', async () => {
        const start = await family.file(top);
        await older(family, start, carol.userId);
        const file = await walked(start, manager.userId);
        const drop = (ring: RingInput): RingInput => ({
            ...ring,
            entries: ring.entries.map((entry) => ({ ...entry, keyEnvelope: null })),
        });
        const run = await change(family, top, manager.userId);
        const above = await run.send(top, area);
        const send = (item: Item, by: string, ring?: typeof drop) =>
            run.send(item, above.now, { by, ring });
        const rows = [await versionsOf(file.id), await entriesOf(file.id)];
        expect((await send(file, carol.userId, drop)).status).toBe('unsupported');
        expect([await versionsOf(file.id), await entriesOf(file.id)]).toEqual(rows);
        const envelope = garbage(84);
        const lost = await older(family, file, carol.userId, { unnamed: true, envelope });
        expect((await send(file, carol.userId)).status).toBe('unsupported');
        const his = await send(file, manager.userId, drop);
        expect(his.status).toBe('ok');
        expect(await run.finish()).toBe(true);
        top = above.now;

        // Now hers may: nobody has to wait for a manager each time.
        const hers = await walked(his.now, carol.userId, { ring: drop });
        expect((await rowOf(file.id)).keyEpoch).toBe(hers.epoch);
        expect((await versionsOf(file.id)).find(({ id }) => id === lost.id)!.keyId).toBeNull();
    });

    test('that named a version is put right by a manager’s, and by nobody else’s', async () => {
        const start = await family.file(top);
        const past = await older(family, start, carol.userId, { unnamed: true });
        const { now } = await misnamed(start, past.id);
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

    test.each([
        ['with another version under that key', true],
        ['with nothing else under it', false],
    ])(
        'that named a version of an earlier key by the file’s own is put right once set aside, %s',
        async (_, more) => {
            const start = await family.file(top);
            const first = await older(family, start, carol.userId);
            const file = await walked(start, manager.userId);
            const found = await older(family, start, carol.userId, { unnamed: true });
            const own = more ? await older(family, file, carol.userId) : null;
            const keyId = buffer(await historyKeyId(file.key));
            const run = await change(family, top, manager.userId);
            const above = await run.send(top, area);
            const hers = await run.send(file, above.now, {
                by: carol.userId,
                ring: async (ring) => {
                    const ids = [found.id, ...(own ? [own.id] : [])];
                    const lines = await Promise.all(ids.map((id) => linesFor(id, file.id)));
                    const statement = historyListStatement(1, {
                        workspaceId: family.workspaceId,
                        nodeId: file.id,
                        keyId,
                        signerId: carol.userId,
                        signerKeyVersion: 1,
                        listed: Buffer.concat(lines.sort((a, b) => a.compare(b))),
                    });
                    const others = ring.entries.filter((entry) => !entry.keyId.equals(keyId));
                    return {
                        ...ring,
                        entries: [...others, { keyId, keyEnvelope: garbage(168) }],
                        closes: [{ keyId, signature: signerFor(carol.userId).sign(statement) }],
                        named: [{ versionId: found.id, key: { id: keyId, epoch: file.epoch } }],
                    };
                },
            });
            expect(hers.status).toBe('ok');
            expect(await setAside(run, file)).toBe('ok');
            expect(await run.finish()).toBe(true);
            top = above.now;

            // The manager's device compares, and its next change puts the name right.
            const text = (value: Buffer) => value.toString('base64url');
            const past = (await db.transaction((tx) => pastPage(tx, [file.id]))).get(file.id)!;
            expect(past.versions).toEqual([{ id: found.id, keyId }]);
            const [row] = (await versionsOf(file.id)).filter(({ id }) => id === found.id);
            const at = { workspaceId: family.workspaceId, nodeId: file.id };
            const { repair, wait } = await judgePast({
                ...at,
                past: {
                    entries: past.entries.map((entry) => ({
                        keyId: text(entry.key_id),
                        keyEnvelope: entry.key_envelope && text(entry.key_envelope),
                        keyEpoch: entry.key_epoch,
                        ofEpoch: entry.ofEpoch,
                        waits: entry.waits,
                        listed: text(entry.listed),
                        signerId: entry.signer_id,
                        signerKeyVersion: entry.signer_key_version,
                        signature: text(entry.signature),
                        rest: entry.rest && text(entry.rest),
                    })),
                    kept: [],
                    versions: [
                        {
                            id: found.id,
                            objectId: row!.objectId!,
                            contentSuite: 2,
                            contentKeyEnvelope: text(row!.contentKeyEnvelope!),
                            plaintextSize: null,
                            signer: row!.signerId,
                            signature: text(row!.signature!),
                            keyId: text(keyId),
                        },
                    ],
                },
                present: [file.key],
                had: [file],
                missing: false,
                checked: async () => null,
                here: () => true,
            });
            expect(wait).toBeNull();
            const next = await change(family, file, manager.userId, 'every', true);
            const key = generateKey();
            const his = await next.send(file, top, {
                by: manager.userId,
                key,
                // Its present version went with her batch, and its name came back.
                before: hers.now,
                ring: async () => {
                    const { history } = await next.work(file.id);
                    const to = { key, epoch: next.targetEpoch };
                    return ringOf(family, file, manager.userId, to, history, [], repair);
                },
            });
            expect(his.status).toBe('ok');
            for (const each of [first, found, ...(own ? [own] : [])]) {
                const read = await readsPast(family, his.now, each);
                expect(buffer(read.contentKey).equals(buffer(each.contentKey))).toBe(true);
                // One that was never on the first key's list opens, and isn't confirmed.
                expect(read.listed).toBe(each !== found);
            }
            expect(await entriesOf(file.id)).toHaveLength(more ? 2 : 1);
        },
    );

    async function linesFor(versionId: string, nodeId: string) {
        const row = (await versionsOf(nodeId)).find((version) => version.id === versionId)!;
        return listedVersion(1, {
            bytes: 'unread',
            ...row,
            versionId,
            objectId: row.objectId!,
            contentSuite: 2,
            contentKeyEnvelope: row.contentKeyEnvelope!,
        })!;
    }
});
