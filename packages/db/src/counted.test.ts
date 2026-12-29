import { randomBytes, randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, test, vi } from 'vitest';

vi.mock('@hushos/env/versions', () => ({ versionsEnv: { DRIVE_KEEP_VERSIONS_ENABLED: true } }));
vi.mock('@hushos/env/billing', async (importOriginal) => ({
    ...(await importOriginal<object>()),
    billingEnv: { BILLING_PROVIDER: 'polar' },
}));

import { linksOf } from '../test/family-links';
import { closeDatabase, resetDatabase } from '../test/helpers';
import { change } from '../test/history-device';
import { currentOf, familyPays, restore, saveOver } from '../test/keep-versions';
import { driveOf, type Item } from '../test/kept-device';
import { familyOf } from '../test/sharing-family';
import * as signed from '../test/signed';
import {
    DAY,
    familyWith,
    fileOf,
    GIB,
    heldBy,
    MIB,
    person,
    save,
    setStorage,
    storageOf,
    thereIs,
    type Place,
} from '../test/space';
import { driveWithInbox, MB } from '../test/taking';
import { getStorageAllowance } from './auth';
import { countDrives, liveBytes } from './counted';
import { db } from './client';
import * as drive from './drive';
import { driveNodes, driveSentFiles, fileVersions } from './schema';

/*
 * What a drive's files are now, in bytes, kept beside what it holds in all (`present_bytes`). After whatever changes
 * either, both are held against the rows themselves, and against a number written here.
 */
beforeEach(resetDatabase);
afterAll(closeDatabase);

/* In MiB: all there is, and what the files are now. */
async function holds(place: { workspaceId: string }, used: number, present: number) {
    expect(await heldBy(place)).toEqual({ used, present, reserved: 0 });
    expect(await drive.auditUsage()).toEqual([]);
}
async function deleted(own: Place, item: Item) {
    const which = { workspaceId: own.workspaceId, nodeId: item.id, writer: own.userId };
    expect((await drive.trashNode(which)).status).toBe('ok');
    expect(await drive.auditUsage()).toEqual([]);
    expect((await drive.purgeNode(which)).status).toBe('ok');
}

describe('what the files are now', () => {
    test('goes with every save, restore, copy and deletion, the Trash counted as files', async () => {
        const own = await person(100n * MIB);
        const { item, earlier } = await fileOf(own, [5n * MIB, 2n * MIB]);
        await holds(own, 7, 2);
        const again = await restore(own, item, earlier[0]!);
        await holds(own, 7, 5);
        // The old way, which swaps the two.
        const [, second] = await thereIs(item);
        await drive.restoreVersion(own.workspaceId, second!, own.userId);
        await holds(own, 7, 2);
        const session = randomUUID();
        const first = await saveOver(own, item, own.userId, { id: session, amends: null });
        await holds(own, 8, 1);
        await saveOver(own, item, own.userId, { id: session, amends: first });
        await holds(own, 8, 1);
        const copied = await signed.copyFile({
            workspaceId: own.workspaceId,
            userId: own.userId,
            sourceNodeId: item.id,
            sourceVersionId: await currentOf(item),
            node: {
                id: randomUUID(),
                parentId: own.base.id,
                envelopes: {
                    keyEpoch: (await drive.allocateKeyEpochs(own.workspaceId, 1))!.from,
                    parentKeyEpoch: own.base.epoch,
                    keyEnvelope: randomBytes(72),
                    metadataEnvelope: randomBytes(100),
                },
            },
            version: { id: randomUUID(), contentKeyEnvelope: randomBytes(84) },
        });
        expect(copied.status).toBe('ok');
        await holds(own, 9, 2);
        await drive.discardVersion(own.workspaceId, earlier[0]!, own.userId);
        await drive.discardVersion(own.workspaceId, again, own.userId);
        await holds(own, 4, 2);
        await deleted(own, item);
        await holds(own, 1, 1);
    });
    test('goes along when a file moves into a family’s folder, and back', async () => {
        const { ana, folder } = await familyWith(10n * GIB);
        const { item } = await fileOf(ana, [2n * GIB, GIB]);
        const move = async (from: Place, to: Place, what: Item) => {
            const moveOf = {
                workspaceId: from.workspaceId,
                nodeId: what.id,
                versionId: await currentOf(what),
            };
            return (await to.upload({ into: to.base, moveOf, size: GIB }, ana.userId)).finish();
        };
        const there = await move(ana, folder, item);
        await holds(ana, 0, 0);
        await holds(folder, 1024, 1024);
        await move(folder, ana, there);
        await holds(ana, 1024, 1024);
        await holds(folder, 0, 0);
    });
    test('is the same after a key change', async () => {
        const own = await person(100n * MIB);
        const folder = await own.folder(own.base);
        const item = await own.file(folder);
        await save(own, item, 4n * MIB);
        const run = await change(own, folder);
        const above = await run.send(folder, own.base);
        const sent = await run.send(item, above.now);
        expect([above.status, sent.status, await run.finish()]).toEqual(['ok', 'ok', true]);
        await holds(own, 5, 4);
        await save(own, sent.now, 2n * MIB);
        await holds(own, 7, 2);
    });
    test('has a file that waits from a link beside it, and has it once it is taken in', async () => {
        const inbox = await driveWithInbox();
        const own = { workspaceId: inbox.owner.workspaceId };
        await setStorage(own, { baseQuotaBytes: 10n * MIB });
        const sent = await inbox.waiting(await inbox.link(), 3n * MB);
        await holds(own, 3, 0);
        // It is no earlier version: nothing makes room for an upload over it.
        const free = async () => (await getStorageAllowance(inbox.owner.userId))!.availableBytes;
        expect(await free()).toBe(String(7n * MIB));
        await inbox.takenIn(sent);
        await holds(own, 3, 3);
        expect(await free()).toBe(String(7n * MIB));
    });
    test('has one that a family’s link brought once, also while the device that took it in reads it back', async () => {
        const f = await familyOf('everyone');
        const end = new Date(Date.now() + 100 * DAY);
        await familyPays(f.groupId, { until: end, quotaBytes: 10n * GIB });
        const [links, by] = [linksOf(f), f.creator.userId];
        const folder = { ...driveOf(f.areaId, by), userId: by };
        const base = { ...f.root, epoch: f.root.keyEpoch, key: randomBytes(32) };
        await fileOf({ ...folder, base }, [5n * MIB, 2n * MIB]);
        const sent = await links.sent(await links.made(f.creator), { size: 3n * MIB });
        const live = async () => {
            const { rows } = await db.execute<{ live: string }>(sql`
                select ${liveBytes(sql`s`)} as live from workspace_storage s
                where s.workspace_id = ${folder.workspaceId}`);
            return Number(BigInt(rows[0]!.live) / MIB);
        };
        await holds(folder, 10, 2);
        expect(await live()).toBe(5);
        const { input } = await links.takenIn(f.creator, sent, true);
        expect(await db.select().from(driveSentFiles)).toMatchObject([{ status: 'taken' }]);
        await holds(folder, 10, 5);
        expect(await live()).toBe(5);
        const taken = { workspaceId: folder.workspaceId, nodeId: input.node.id, writer: by };
        expect((await drive.trashNode(taken)).status).toBe('ok');
        expect((await drive.purgeNode(taken)).status).toBe('ok');
        await holds(folder, 7, 2);
        expect(await db.select().from(driveSentFiles)).toEqual([]);
    });
});

describe('a drive that isn’t counted', () => {
    test('stays so whatever is done in it, and is right once it is', async () => {
        const own = await person(100n * MIB);
        const { item } = await fileOf(own, [5n * MIB, 2n * MIB]);
        await setStorage(own, { presentBytes: null });
        await save(own, item, 3n * MIB);
        expect((await storageOf(own.workspaceId)).presentBytes).toBeNull();
        expect(await countDrives(60_000)).toBe(1);
        await holds(own, 10, 3);
        expect(await countDrives(60_000)).toBe(0);
        // Wrong in all, it is left so for the nightly check: that is no matter of this count.
        await setStorage(own, { presentBytes: null, usedBytes: 11n * MIB });
        await countDrives(60_000);
        expect(await heldBy(own)).toEqual({ used: 11, present: 3, reserved: 0 });
        expect(await drive.auditUsage()).toHaveLength(1);
    });
    test('is what a server from before leaves, that deletes a version before the file is another', async () => {
        const own = await person(100n * MIB);
        const { item, earlier } = await fileOf(own, [5n * MIB, 2n * MIB]);
        const present = eq(fileVersions.id, await currentOf(item));
        await db.transaction(async (tx) => {
            await drive.lockWorkspace(tx, own.workspaceId);
            await drive.purgeVersions(tx, own.workspaceId, item.id, present, 'person');
            await tx
                .update(driveNodes)
                .set({ currentVersionId: earlier[0]! })
                .where(eq(driveNodes.id, item.id));
        });
        expect((await storageOf(own.workspaceId)).presentBytes).toBeNull();
        await countDrives(60_000);
        await holds(own, 5, 5);
    });
});
