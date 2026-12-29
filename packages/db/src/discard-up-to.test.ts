import { historyKeyId } from '@hushos/crypto/history';
import { sql } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, test, vi } from 'vitest';

const setting = vi.hoisted(() => ({ keep: true }));
vi.mock('@hushos/env/versions', () => ({
    versionsEnv: {
        get DRIVE_KEEP_VERSIONS_ENABLED() {
            return setting.keep;
        },
    },
}));

import { closeDatabase, resetDatabase } from '../test/helpers';
import { buffer } from '../test/history-device';
import {
    currentOf,
    earlierOf,
    restore,
    setVersion,
    versionRow,
    waited,
} from '../test/keep-versions';
import type { Item } from '../test/kept-device';
import { fileOf, GIB, MIB, person, save, thereIs, type Place } from '../test/space';
import { db } from './client';
import * as drive from './drive';

/*
 * "Remove earlier versions" of a whole drive: what the question counted goes, and nothing that was saved over since
 * (docs/version-history-design.md 3). An app from before it says nothing of when, and goes on as it did.
 */
let ana: Place;
beforeEach(async () => {
    setting.keep = true;
    await resetDatabase();
    ana = await person(GIB);
});
afterAll(closeDatabase);

const asked = () => drive.getStorageBreakdown(ana.workspaceId);
const left = (upTo?: string) => drive.countSupersededVersions(ana.workspaceId, upTo);
const remove = (upTo?: string, limit?: number) =>
    drive.discardSupersededVersions(ana.workspaceId, ana.userId, { upTo, limit });

test('what somebody saves over after the question stays, and isn’t counted as left', async () => {
    const { item, earlier } = await fileOf(ana, [MIB, MIB, MIB]);
    const other = await fileOf(ana, [MIB, MIB]);
    const { removableUpTo, removableVersions } = await asked();
    expect(removableVersions).toBe(3);
    await save(ana, item, MIB);
    await save(ana, other.item, MIB);
    const since = [item, other.item].map(async (each) => (await earlierOf(each)).at(-1)!.id);
    const [one, two] = await Promise.all(since);

    // In batches: what is left to remove is of what was asked about, or an app would never come to an end.
    expect(await remove(removableUpTo!, 2)).toMatchObject({ purged: 2 });
    expect(await left(removableUpTo!)).toEqual({ superseded: 1, removable: 1 });
    expect(await remove(removableUpTo!, 2)).toMatchObject({ purged: 1 });
    expect(await left(removableUpTo!)).toEqual({ superseded: 0, removable: 0 });
    expect(await left()).toEqual({ superseded: 2, removable: 2 });
    expect([await thereIs(item), await thereIs(other.item)]).toEqual([[one], [two]]);
    expect(earlier).toHaveLength(2);
});

test('the last one counted goes too, whatever of a second it was replaced at', async () => {
    const { item, earlier } = await fileOf(ana, [MIB, MIB, MIB]);
    await setVersion(earlier[0]!, { supersededAt: sql`'2026-03-01T10:00:00.123455Z'` });
    await setVersion(earlier[1]!, { supersededAt: sql`'2026-03-01T10:00:00.123456Z'` });
    const { removableUpTo } = await asked();
    expect(removableUpTo).toBe('2026-03-01T10:00:00.123456Z');
    await remove('2026-03-01T10:00:00.123455Z');
    expect(await thereIs(item)).toEqual([earlier[1]]);
    await remove(removableUpTo!);
    expect(await thereIs(item)).toEqual([]);
});

test('a time that is still to come, or none, is everything that is there', async () => {
    for (const upTo of ['2999-01-01T00:00:00.000000Z', undefined]) {
        const { item } = await fileOf(ana, [MIB, MIB, MIB]);
        await save(ana, item, MIB);
        expect(await remove(upTo)).toEqual({ status: 'ok', purged: 3 });
        expect(await thereIs(item)).toEqual([]);
    }
});

test('one that was the file again for a while since the question is another one now, and stays', async () => {
    const { item, earlier } = await fileOf(ana, [MIB, MIB]);
    const { removableUpTo } = await asked();
    setting.keep = false;
    await drive.restoreVersion(ana.workspaceId, earlier[0]!, ana.userId);
    await save(ana, item, MIB);
    await remove(removableUpTo!);
    expect((await versionRow(earlier[0]!)).status).toBe('ready');
});

/*
 * Whoever saves takes the drive's lock first and looks at the clock then. One that waited for the lock, and looked
 * before, would say that its version was replaced before those that were counted meanwhile: it would go with them.
 */
describe('a save that waited for the drive while the question was answered', () => {
    // Each up to the transaction that does it, which then waits.
    test.each([
        [
            'a save',
            async (own: Place, item: Item) => {
                const keyId = buffer(await historyKeyId(item.key));
                const upload = await own.upload({ onto: item, keyId, size: MIB });
                return () => upload.finish();
            },
        ],
        [
            'a restore as a new one',
            async (own: Place, item: Item, from: string) => () => restore(own, item, from),
        ],
        [
            'a restore as released apps make it',
            async (own: Place, _: Item, from: string) => () =>
                drive.restoreVersion(own.workspaceId, from, own.userId),
        ],
    ])('the version it replaces stays: %s', async (_, prepare) => {
        const { item, earlier } = await fileOf(ana, [MIB, MIB]);
        const present = await currentOf(item);
        const other = await fileOf(ana, [MIB, MIB]);
        const change = await prepare(ana, item, earlier[0]!);
        let changing!: Promise<unknown>;
        await db.transaction(async (tx) => {
            await drive.lockWorkspace(tx, ana.workspaceId);
            changing = change();
            await waited();
            // Somebody else's save, whose version is in the figures.
            await tx.execute(
                sql`update file_versions set superseded_at = clock_timestamp() where id = ${other.earlier[0]}`,
            );
        });
        const counted = (await versionRow(other.earlier[0]!)).supersededAt!;
        await changing;
        const upTo = `${counted.toISOString().slice(0, -1)}999Z`;
        await remove(upTo);
        expect((await versionRow(present)).status).toBe('ready');
        expect((await versionRow(other.earlier[0]!)).status).toBe('purged');
    });
});

test('what is left is counted as the storage page counts it, the trash apart', async () => {
    const { item } = await fileOf(ana, [2n * MIB, MIB, MIB]);
    await fileOf(ana, [MIB, MIB]);
    const which = { workspaceId: ana.workspaceId, nodeId: item.id, writer: ana.userId };
    await drive.trashNode(which);
    const { supersededVersions, removableVersions, removableUpTo } = await asked();
    expect([supersededVersions, removableVersions]).toEqual([1, 3]);
    const all = { superseded: supersededVersions, removable: removableVersions };
    expect([await left(), await left(removableUpTo!)]).toEqual([all, all]);
});
