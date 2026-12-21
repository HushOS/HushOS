import { readFileSync } from 'node:fs';
import { eq } from 'drizzle-orm';
import { afterAll, beforeEach, expect, test } from 'vitest';
import { closeDatabase, createTestFamily, resetDatabase } from '../test/helpers';
import { account, driveOf, holdKey } from '../test/kept-device';
import { db } from './client';
import { driveRotations, fileVersions, workspaces } from './schema';

/*
 * What the version_writer migration says of versions from before the column: its own UPDATE, run on rows
 * as they were then. A version a key change may have sealed again, or a move sent again, must stay "not
 * known": its signer is whoever did that, who could otherwise delete someone else's version.
 */

const fill = readFileSync(
    new URL('../drizzle/20261221230549_version_writer/migration.sql', import.meta.url),
    'utf8',
)
    .split('--> statement-breakpoint')
    .at(-1)!;

beforeEach(resetDatabase);
afterAll(closeDatabase);

test('a signer counts as the writer only where no key change can have come between', async () => {
    const owner = await account();
    await holdKey(owner.workspaceId, owner.userId);
    const drive = driveOf(owner.workspaceId, owner.userId);
    const root = await drive.root();
    const at = (minute: number) => new Date(Date.UTC(2026, 11, 1, 12, minute));
    const versionAt = async (name: string, minute: number, row = {}) => {
        const file = await drive.file(root, name);
        await db
            .update(fileVersions)
            .set({ writtenBy: null, createdAt: at(minute), ...row })
            .where(eq(fileVersions.nodeId, file.id));
        return file.id;
    };
    const before = await versionAt('before', 0);
    const during = await versionAt('during', 12);
    const after = await versionAt('after', 21);
    const dropped = await versionAt('dropped', 22, {
        droppedSignerId: owner.userId,
        originDroppedBy: owner.userId,
    });
    const unsigned = await versionAt('unsigned', 23, { signerId: null, signature: null });
    // A family folder's, where a member may have moved it in from another one.
    const { areaIds } = await createTestFamily({ organizerId: owner.userId });
    await holdKey(areaIds[0]!, owner.userId);
    const shared = driveOf(areaIds[0]!, owner.userId);
    const familys = (await shared.file(await shared.root(), 'family')).id;
    const known = async () => {
        await db.update(fileVersions).set({ writtenBy: null });
        await db.execute(fill);
        const rows = await db
            .select({ nodeId: fileVersions.nodeId, writtenBy: fileVersions.writtenBy })
            .from(fileVersions);
        return new Map(rows.map((row) => [row.nodeId, row.writtenBy]));
    };

    await db.insert(driveRotations).values({
        workspaceId: owner.workspaceId,
        nodeId: root.id,
        targetEpoch: 5,
        startedAt: at(10),
        finishedAt: at(20),
    });
    expect(await known()).toEqual(
        new Map([
            [before, null],
            [during, null],
            [after, owner.userId],
            [dropped, null],
            [unsigned, null],
            [familys, null],
        ]),
    );
    // A changed folder's tombstone has gone since, and the record of its key change with it.
    const dropped90 = (through: number) =>
        db
            .update(workspaces)
            .set({ tombstonesDroppedThrough: through })
            .where(eq(workspaces.id, owner.workspaceId));
    await dropped90(3);
    expect((await known()).get(after)).toBeNull();
    await dropped90(0);
    // One still going may seal anything again at any moment.
    await db.insert(driveRotations).values({
        workspaceId: owner.workspaceId,
        nodeId: root.id,
        targetEpoch: 6,
        startedAt: at(15),
    });
    expect((await known()).get(after)).toBeNull();
});
