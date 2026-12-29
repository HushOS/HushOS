import { randomUUID } from 'node:crypto';
import { generateKey, openVersion, sealVersion } from '@hushos/crypto/drive';
import { historyKeyId } from '@hushos/crypto/history';
import { eq } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, test } from 'vitest';
import {
    closeDatabase,
    createTestFamily,
    holdOwnWorkspace,
    resetDatabase,
    signerFor,
    unchecked,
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
import { buffer, change, older, readsPast, versionsOf } from '../test/history-device';
import { db } from './client';
import * as drive from './drive';
import { restoreAsNew, type RestoreInput } from './restore';
import { driveObjects, fileVersions, workspaces, workspaceStorage } from './schema';
import { versionStatement } from './signatures';

/*
 * An earlier version restored as a new one on top (restore.ts). The records are real: what the file opens as
 * afterwards is asked of its own key, and what it costs of the drive's own count and the nightly check.
 */
let owner: Account;
let own: ReturnType<typeof driveOf>;
let root: Item;
let folder: Item;
let file: Item;

beforeEach(async () => {
    await resetDatabase();
    owner = await account();
    await holdOwnWorkspace(owner);
    own = driveOf(owner.workspaceId, owner.userId);
    root = await own.root();
    folder = await own.folder(root);
    file = await own.file(folder);
});
afterAll(closeDatabase);

const used = async (workspaceId = own.workspaceId) => {
    const [row] = await db
        .select()
        .from(workspaceStorage)
        .where(eq(workspaceStorage.workspaceId, workspaceId));
    return row!.usedBytes;
};
type Past = { id: string; contentKey: Uint8Array };
/* A restore as a device makes it: `past`'s content key sealed again for the new version, under the file's key. */
async function restoring(
    drives: ReturnType<typeof driveOf>,
    item: Item,
    past: Past,
    how: Partial<RestoreInput> & { by?: string; envelope?: Buffer } = {},
): Promise<RestoreInput> {
    const { by = drives.owner, envelope, ...rest } = how;
    const row = await rowOf(item.id);
    const [from] = await db.select().from(fileVersions).where(eq(fileVersions.id, past.id));
    const id = randomUUID();
    const at = {
        workspaceId: drives.workspaceId,
        nodeId: item.id,
        versionId: id,
        objectId: from!.objectId!,
    };
    const contentKeyEnvelope =
        envelope ??
        buffer(
            await sealVersion(
                { contentKey: past.contentKey, plaintextSize: 10, thumbnailBytes: 0 },
                item.key,
                { ...at, suite: 2 },
            ),
        );
    return {
        workspaceId: drives.workspaceId,
        userId: by,
        nodeId: item.id,
        keyEnvelope: row.keyEnvelope!,
        fromVersionId: past.id,
        expectedVersionId: row.currentVersionId!,
        version: {
            id,
            contentKeyEnvelope,
            signature: signerFor(by).sign(
                versionStatement({ ...at, contentSuite: 2, contentKeyEnvelope }),
            ),
            keyId: buffer(await historyKeyId(item.key)),
        },
        ...rest,
    };
}
/* The content key the file has now, by its own key. */
async function present(drives: ReturnType<typeof driveOf>, item: Item) {
    const { currentVersionId } = await rowOf(item.id);
    const [row] = await db
        .select()
        .from(fileVersions)
        .where(eq(fileVersions.id, currentVersionId!));
    const opened = await openVersion(row!.contentKeyEnvelope!, item.key, {
        workspaceId: drives.workspaceId,
        nodeId: item.id,
        versionId: row!.id,
        objectId: row!.objectId!,
        suite: 2,
    });
    return { row: row!, contentKey: buffer(opened.contentKey).toString('hex') };
}
const hex = (bytes: Uint8Array) => buffer(bytes).toString('hex');

describe('a version restored', () => {
    test('is a new one of the same bytes, takes no space, and what it replaced can be restored', async () => {
        const past = await older(own, file, owner.userId);
        const before = await used();
        const original = await present(own, file);
        const was = original.row.id;
        const { versionChanges } = await rowOf(file.id);
        const done = await restoreAsNew(await restoring(own, file, past));
        expect(done.status).toBe('ok');
        // Whoever looked at the versions before it can't delete them all now (discardHistory).
        expect((await rowOf(file.id)).versionChanges).toBe(versionChanges + 1);
        const now = await present(own, file);
        expect(now.contentKey).toBe(hex(past.contentKey));
        expect(now.row.id).not.toBe(past.id);
        const rows = (await versionsOf(file.id)).filter((row) => row.status === 'ready');
        const superseded = new Map(rows.map((row) => [row.id, row.supersededAt !== null]));
        expect(superseded).toEqual(
            new Map([
                [now.row.id, false],
                [was, true],
            ]),
        );
        // The earlier row went, as the ones before the last always do, and the bytes it shares stayed.
        expect(await used()).toBe(before);
        expect(await drive.auditUsage()).toEqual([]);
        const [stored] = await db
            .select()
            .from(driveObjects)
            .where(eq(driveObjects.id, now.row.objectId!));
        expect(stored).toBeDefined();
        const replaced = { id: was, contentKey: Buffer.from(original.contentKey, 'hex') };
        expect((await restoreAsNew(await restoring(own, file, replaced))).status).toBe('ok');
        expect((await present(own, file)).contentKey).toBe(original.contentKey);
    });

    test('from under a past key opens with the file’s own, through the next key change too', async () => {
        const past = await older(own, file, owner.userId);
        const run = await change(own, folder);
        const above = await run.send(folder, root);
        const sent = await run.send(file, above.now);
        expect([sent.status, await run.finish()]).toEqual(['ok', true]);
        const read = await readsPast(own, sent.now, past);
        const done = await restoreAsNew(
            await restoring(own, sent.now, { id: past.id, contentKey: read.contentKey }),
        );
        expect(done.status).toBe('ok');
        expect((await present(own, sent.now)).contentKey).toBe(hex(past.contentKey));
        const again = await change(own, above.now);
        const top = await again.send(above.now, root);
        const next = await again.send(sent.now, top.now);
        expect([next.status, await again.finish()]).toEqual(['ok', true]);
        expect((await present(own, next.now)).contentKey).toBe(hex(past.contentKey));
    });

    test('shares its bytes with the one it came from: they go, and are given back, with the last of them', async () => {
        const past = await older(own, file, owner.userId);
        const objectOf = async () => (await present(own, file)).row.objectId!;
        await restoreAsNew(await restoring(own, file, past));
        const shared = await objectOf();
        // Both there, as they are once more than one earlier version is kept.
        await db
            .update(fileVersions)
            .set({
                status: 'ready',
                contentKeyEnvelope: garbage(84),
                signature: unchecked(garbage(64)),
                signerId: owner.userId,
                purgedAt: null,
            })
            .where(eq(fileVersions.id, past.id));
        const [stored] = await db.select().from(driveObjects).where(eq(driveObjects.id, shared));
        const before = await used();
        expect(await drive.auditUsage()).toEqual([]);
        // Deleting it frees nothing, and the page that offers that says so.
        const freed = (await drive.getStorageBreakdown(own.workspaceId)).supersededBytes;
        expect((await drive.discardVersion(own.workspaceId, past.id, owner.userId)).status).toBe(
            'ok',
        );
        expect(await used()).toBe(before);
        const left = (await drive.getStorageBreakdown(own.workspaceId)).supersededBytes;
        expect(left).toBe(freed);
        const kept = await db.select().from(driveObjects).where(eq(driveObjects.id, shared));
        expect(kept).toHaveLength(1);
        // And with the file itself, all of it.
        await drive.trashNodes({
            workspaceId: own.workspaceId,
            nodeIds: [file.id],
            writer: owner.userId,
        });
        await drive.purgeNodes({
            workspaceId: own.workspaceId,
            nodeIds: [file.id],
            writer: owner.userId,
        });
        expect(await used()).toBe(0n);
        expect(stored!.ciphertextSize > 0n).toBe(true);
        expect(await db.select().from(driveObjects).where(eq(driveObjects.id, shared))).toEqual([]);
    });

    test('stays the work of whoever wrote it: restoring it is no right to delete it', async () => {
        const manager = await account();
        const carol = await account();
        const made = await createTestFamily({
            organizerId: manager.userId,
            members: [{ userId: carol.userId }],
        });
        for (const person of [manager, carol]) await holdKey(made.areaIds[0]!, person.userId);
        const family = driveOf(made.areaIds[0]!, manager.userId);
        const theirs = await family.file(await family.root());
        const past = await older(family, theirs, manager.userId);
        const done = await restoreAsNew(
            await restoring(family, theirs, past, { by: carol.userId }),
        );
        expect(done.status).toBe('ok');
        const { row } = await present(family, theirs);
        expect([row.signerId, row.writtenBy]).toEqual([carol.userId, manager.userId]);
        // Once it is an earlier one again, she may not delete it, and he may.
        await (await family.upload({ onto: theirs })).finish();
        const discard = async (by: string) =>
            (await drive.discardVersion(family.workspaceId, row.id, by)).status;
        expect([await discard(carol.userId), await discard(manager.userId)]).toEqual([
            'forbidden',
            'ok',
        ]);
    });
});

describe('a restore asked for again, its answer lost', () => {
    const state = async (drives: ReturnType<typeof driveOf>, item: Item) => [
        await rowOf(item.id),
        await versionsOf(item.id),
        // The drive's change number too, which every device follows.
        await db.select().from(workspaces).where(eq(workspaces.id, drives.workspaceId)),
    ];
    test('is the one already made: answered as the first time, and nothing is made or counted anew', async () => {
        const past = await older(own, file, owner.userId);
        const input = await restoring(own, file, past);
        const first = await restoreAsNew(input);
        const before = await state(own, file);
        expect(await restoreAsNew(input)).toEqual(first);
        expect(await state(own, file)).toEqual(before);

        // Saved over in between: it was made all the same, and the file is answered as it is now.
        await (await own.upload({ onto: file })).finish();
        const now = (await rowOf(file.id)).currentVersionId;
        expect(now).not.toBe(input.version.id);
        expect(await restoreAsNew(input)).toMatchObject({
            status: 'ok',
            node: { id: file.id, currentVersionId: now },
        });
    });

    test('is no such thing from another person, or of or over another version', async () => {
        const manager = await account();
        const carol = await account();
        const made = await createTestFamily({
            organizerId: manager.userId,
            members: [{ userId: carol.userId }],
        });
        for (const person of [manager, carol]) await holdKey(made.areaIds[0]!, person.userId);
        const family = driveOf(made.areaIds[0]!, manager.userId);
        const theirs = await family.file(await family.root());
        const past = await older(family, theirs, manager.userId);
        const input = await restoring(family, theirs, past, { by: carol.userId });
        expect((await restoreAsNew(input)).status).toBe('ok');
        const before = await state(family, theirs);
        for (const other of [
            { userId: manager.userId },
            { fromVersionId: input.expectedVersionId },
            { expectedVersionId: past.id },
        ])
            expect(await restoreAsNew({ ...input, ...other }), JSON.stringify(other)).toEqual({
                status: 'stale',
                currentVersionId: input.version.id,
            });
        expect(await state(family, theirs)).toEqual(before);
    });
});

describe('a restore of a file as it no longer is, changes nothing', () => {
    const refused = async (input: RestoreInput) => {
        const before = [await rowOf(file.id), await versionsOf(file.id), await used()];
        const { status } = await restoreAsNew(input);
        expect([await rowOf(file.id), await versionsOf(file.id), await used()]).toEqual(before);
        return status;
    };
    test('saved over since', async () => {
        const past = await older(own, file, owner.userId);
        const input = await restoring(own, file, past);
        await (await own.upload({ onto: file })).finish();
        expect(await refused(input)).toBe('stale');
    });
    test('moved since with another key at the same epoch, by whoever saw it before', async () => {
        const past = await older(own, file, owner.userId);
        const input = await restoring(own, file, past);
        const other = generateKey();
        const moved = await own.move(file, folder, owner.userId, { key: other });
        expect([moved.status, (await rowOf(file.id)).keyEpoch]).toEqual(['ok', file.epoch]);
        expect(await refused(input)).toBe('stale');
    });
    test('given a new key since', async () => {
        const past = await older(own, file, owner.userId);
        const input = await restoring(own, file, past);
        const run = await change(own, folder);
        const above = await run.send(folder, root);
        // The folder has its new key and the file not yet: nothing new goes under the old one.
        expect(await refused(input)).toBe('rotating');
        const { now } = await run.send(file, above.now);
        await run.finish();
        expect(await refused(input)).toBe('stale');
        // Read again but for the key: a record is never put under one that ended.
        const { version, ...rest } = await restoring(own, now, past);
        const { keyId } = input.version;
        expect(await refused({ ...rest, version: { ...version, keyId } })).toBe('stale');
    });
    test('given a new key since, and nothing says that the one before had ended', async () => {
        const past = await older(own, file, owner.userId);
        const changed = async (item: Item) => {
            const run = await change(own, folder);
            const above = await run.send(folder, root);
            const { now } = await run.send(item, above.now);
            await run.finish();
            folder = above.now;
            return now;
        };
        const second = await changed(file);
        const input = await restoring(own, second, past);
        // No earlier version is under the key that ends now, so the file has no past key of that name.
        await changed(second);
        expect(await refused(input)).toBe('stale');
    });
    test('another file’s version, the present one, one deleted, or one that isn’t in its form', async () => {
        const past = await older(own, file, owner.userId);
        const other = await own.file(folder);
        const theirs = await older(own, other, owner.userId);
        expect(await refused(await restoring(own, file, theirs))).toBe('gone');
        const { currentVersionId } = await rowOf(file.id);
        const present = { id: currentVersionId!, contentKey: generateKey() };
        expect(await refused(await restoring(own, file, present))).toBe('not-superseded');
        expect(await refused(await restoring(own, file, past, { envelope: garbage(72) }))).toBe(
            'invalid',
        );
        const input = await restoring(own, file, past);
        await drive.discardVersion(own.workspaceId, past.id, owner.userId);
        expect(await refused(input)).toBe('gone');
    });
    test('signed by somebody else, asked by a stranger, or in the Trash', async () => {
        const past = await older(own, file, owner.userId);
        const input = await restoring(own, file, past);
        const forged = { ...input, version: { ...input.version, signature: garbage(64) } };
        expect(await refused(forged)).toBe('bad-signature');
        const stranger = await account();
        expect(await refused(await restoring(own, file, past, { by: stranger.userId }))).toBe(
            'not-found',
        );
        await drive.trashNodes({
            workspaceId: own.workspaceId,
            nodeIds: [file.id],
            writer: owner.userId,
        });
        expect(await refused(await restoring(own, file, past))).toBe('trashed');
    });
});

test('the swap of released apps is refused once the file has past keys, and only then', async () => {
    const past = await older(own, file, owner.userId);
    const swap = async (id: string) =>
        (await drive.restoreVersion(own.workspaceId, id, owner.userId)).status;
    const was = (await rowOf(file.id)).currentVersionId!;
    expect(await swap(past.id)).toBe('ok');
    expect(await swap(was)).toBe('ok');
    const run = await change(own, folder);
    const above = await run.send(folder, root);
    await run.send(file, above.now);
    await run.finish();
    expect(await swap(past.id)).toBe('outdated');
    expect((await rowOf(file.id)).currentVersionId).toBe(was);
});

test('a version saved names its key: the next key change needs nothing of it', async () => {
    const id = buffer(await historyKeyId(file.key));
    const past = await older(own, file, owner.userId);
    await restoreAsNew(await restoring(own, file, past));
    // The one it replaced came from an app that gives no name.
    const rows = (await versionsOf(file.id)).filter((row) => row.status === 'ready');
    const names = new Map(
        rows.map((row) => [row.supersededAt !== null, row.keyId?.equals(id) ?? null]),
    );
    expect(names).toEqual(
        new Map<boolean, boolean | null>([
            [false, true],
            [true, null],
        ]),
    );
});
