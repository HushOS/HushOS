import { randomUUID } from 'node:crypto';
import { openVersion, sealVersion } from '@hushos/crypto/drive';
import { historyKeyId } from '@hushos/crypto/history';
import { eq, sql, type SQL } from 'drizzle-orm';
import { db } from '../src/client';
import { restoreAsNew } from '../src/restore';
import { fileVersions } from '../src/schema';
import { versionStatement } from '../src/signatures';
import { signerFor } from './helpers';
import { buffer, versionsOf } from './history-device';
import { rowOf, type driveOf, type Item } from './kept-device';

/* For the tests of a file that keeps many versions: what is there of one, and what a person does with it. */

type Drives = ReturnType<typeof driveOf>;
type Row = typeof fileVersions.$inferInsert;
/* What a test writes into a version's row: a value, or an expression of the database's. */
type Written = { [Column in Exclude<keyof Row, 'id'>]?: Row[Column] | SQL };

/* Its earlier versions that are there, the longest ago replaced first. */
export const earlierOf = async (item: Item) =>
    (await versionsOf(item.id))
        .filter((version) => version.status === 'ready' && version.supersededAt)
        .sort((a, b) => a.supersededAt!.getTime() - b.supersededAt!.getTime());
export const currentOf = async (item: Item) => (await rowOf(item.id)).currentVersionId!;
export async function versionRow(id: string) {
    const [row] = await db.select().from(fileVersions).where(eq(fileVersions.id, id));
    return row!;
}
export const setVersion = (id: string, to: Written) =>
    db.update(fileVersions).set(to).where(eq(fileVersions.id, id));

/* A save by `by`, and the version it made. */
export async function saveOver(
    drives: Drives,
    item: Item,
    by = drives.owner,
    editSession?: { id: string; amends: string | null },
) {
    const keyId = buffer(await historyKeyId(item.key));
    await (await drives.upload({ onto: item, keyId, editSession }, by)).finish();
    return currentOf(item);
}

/* An earlier version restored as a new one by `by`'s device, and the version that made. */
export async function restore(drives: Drives, item: Item, fromId: string, by = drives.owner) {
    const from = await versionRow(fromId);
    const file = await rowOf(item.id);
    const at = { workspaceId: drives.workspaceId, nodeId: item.id, objectId: from.objectId! };
    const opened = await openVersion(from.contentKeyEnvelope!, item.key, {
        ...at,
        versionId: fromId,
        suite: 2,
    });
    const versionId = randomUUID();
    const contentKeyEnvelope = buffer(
        await sealVersion(
            { contentKey: opened.contentKey, plaintextSize: 1000, thumbnailBytes: 0 },
            item.key,
            { ...at, versionId, suite: 2 },
        ),
    );
    const done = await restoreAsNew({
        workspaceId: drives.workspaceId,
        userId: by,
        nodeId: item.id,
        keyEnvelope: file.keyEnvelope!,
        fromVersionId: fromId,
        expectedVersionId: file.currentVersionId!,
        version: {
            id: versionId,
            contentKeyEnvelope,
            signature: signerFor(by).sign(
                versionStatement({ ...at, versionId, contentSuite: 2, contentKeyEnvelope }),
            ),
            keyId: buffer(await historyKeyId(item.key)),
        },
    });
    if (done.status !== 'ok') throw new Error(done.status);
    return versionId;
}

/*
 * So many earlier versions at once, copies of the row of one that is there: the bytes are its own, so a file is
 * charged once for all of them. `at` gives each what it is to have.
 */
export async function manyMore(like: string, count: number, at: (index: number) => Written) {
    const row = await versionRow(like);
    const rows = Array.from({ length: count }, (_, index) => ({
        ...row,
        ...at(index),
        id: randomUUID(),
    }));
    for (let i = 0; i < rows.length; i += 200)
        await db.insert(fileVersions).values(rows.slice(i, i + 200));
    return rows.map((each) => each.id);
}
export const ago = (time: string) => sql`now() - ${time}::interval`;
