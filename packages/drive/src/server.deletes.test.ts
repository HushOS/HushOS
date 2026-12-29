import { afterAll, beforeEach, expect, test } from 'vitest';
import { db } from '../../db/src/client';
import { groupHolds } from '../../db/src/schema';
import {
    closeDatabase,
    createTestFamily,
    resetDatabase,
    setTestMember,
} from '../../db/test/helpers';
import {
    account,
    driveOf,
    holdKey,
    rowOf,
    type Account,
    type Item,
} from '../../db/test/kept-device';
import * as server from './server';

/*
 * Deleting for good through the routes' domain: what a member who doesn't manage the family is told,
 * in words an app from before the rule shows as they are, and that a refused step deletes nothing.
 */

let maya: Account;
let ben: Account;
let folder: ReturnType<typeof driveOf>;
let top: Item;
let doc: Item;
let groupId: string;

beforeEach(async () => {
    await resetDatabase();
    [maya, ben] = [await account(), await account()];
    const family = await createTestFamily({
        organizerId: maya.userId,
        members: [{ userId: ben.userId }],
    });
    const { areaIds } = family;
    groupId = family.groupId;
    for (const person of [maya, ben]) await holdKey(areaIds[0]!, person.userId);
    folder = driveOf(areaIds[0]!, maya.userId);
    top = await folder.root();
    doc = await folder.file(top, 'doc');
    await (await folder.upload({ onto: doc }, ben.userId)).finish();
});
afterAll(closeDatabase);

const ws = () => folder.workspaceId;
async function refusal(call: Promise<unknown>) {
    const error = await call.then(
        () => null,
        (failure: unknown) => failure,
    );
    if (!(error instanceof server.DriveError)) throw new Error(`not refused: ${String(error)}`);
    return [error.status, error.code, error.message];
}

test('a member can’t empty the Trash or everyone’s earlier versions; a manager can', async () => {
    await server.trashNode(maya.userId, ws(), doc.id);
    expect(await refusal(server.emptyTrash(ben.userId, ws()))).toEqual([
        403,
        'forbidden',
        'Only a family manager can empty this Trash.',
    ]);
    expect(await refusal(server.discardSupersededVersions(ben.userId, ws()))).toEqual([
        403,
        'forbidden',
        'Only a family manager can delete everyone’s earlier versions.',
    ]);
    expect((await server.listVersions(maya.userId, ws(), doc.id)).versions).toHaveLength(2);
    expect(await server.discardSupersededVersions(maya.userId, ws())).toEqual({
        purged: 1,
        remaining: 0,
        removable: 0,
    });
    expect(await server.emptyTrash(maya.userId, ws())).toEqual({ purged: 1, remaining: 0 });
});

test('`remaining` is 0 once none is left outside the Trash, where the released phone apps stop; `removable` has the rest', async () => {
    const other = await folder.file(top, 'other');
    await (await folder.upload({ onto: other }, ben.userId)).finish();
    await server.trashNode(maya.userId, ws(), other.id);
    const step = () => server.discardSupersededVersions(maya.userId, ws(), { batch: 1 });
    expect(await step()).toEqual({ purged: 1, remaining: 0, removable: 1 });
    expect(await step()).toEqual({ purged: 1, remaining: 0, removable: 0 });
});

/* Runs `ask` with Maya's role taken away as soon as the first row of `table` is purged. */
async function demotedAfterOne<T>(table: 'file_versions' | 'drive_nodes', ask: () => Promise<T>) {
    await db.execute(
        `create function test_demote() returns trigger language plpgsql as $$ begin
            update group_memberships set roles = '{}' where user_id = '${maya.userId}'; return new;
        end $$`,
    );
    await db.execute(
        `create trigger test_demote after update on ${table} for each row
            when (new.purged_at is not null and old.purged_at is null)
            execute function test_demote()`,
    );
    try {
        return await ask();
    } finally {
        await db.execute(`drop function test_demote() cascade`);
    }
}

test('a manager who stops managing between two earlier versions deletes no more, and is told', async () => {
    const other = await folder.file(top, 'other');
    await (await folder.upload({ onto: other }, ben.userId)).finish();
    const answer = await demotedAfterOne('file_versions', () =>
        refusal(server.discardSupersededVersions(maya.userId, ws())),
    );
    expect(answer).toEqual([
        403,
        'forbidden',
        'Only a family manager can delete everyone’s earlier versions.',
    ]);
    const left = [doc, other].map(
        async (item) => (await server.listVersions(ben.userId, ws(), item.id)).versions.length,
    );
    expect(new Set(await Promise.all(left))).toEqual(new Set([1, 2]));
});

test('a manager who stops managing while the Trash empties empties no more of it, their own file neither', async () => {
    const hers = [await folder.file(top, 'one'), await folder.file(top, 'two')];
    for (const item of hers) await server.trashNode(maya.userId, ws(), item.id);
    const answer = await demotedAfterOne('drive_nodes', () =>
        refusal(server.emptyTrash(maya.userId, ws())),
    );
    expect(answer).toEqual([403, 'forbidden', 'Only a family manager can empty this Trash.']);
    const gone = await Promise.all(hers.map(async (item) => (await rowOf(item.id)).purgedAt));
    expect(gone.map((at) => at !== null)).toEqual([true, false]);
});

test('a manager whose changes are paused deletes no earlier version', async () => {
    await setTestMember({ groupId, userId: ben.userId, state: 'active', roles: ['members'] });
    await db.insert(groupHolds).values({
        groupId,
        userId: maya.userId,
        heldBy: ben.userId,
        expiresAt: new Date(Date.now() + 3600_000),
    });
    await expect(server.discardSupersededVersions(maya.userId, ws())).rejects.toMatchObject({
        reason: 'held',
    });
    expect((await server.listVersions(maya.userId, ws(), doc.id)).versions).toHaveLength(2);
});

test('one item, several and a version each say who can', async () => {
    const { versions } = await server.listVersions(ben.userId, ws(), doc.id);
    const earlier = versions.find((version) => !version.current)!;
    expect(earlier.mayDelete).toBe(false);
    expect(await refusal(server.discardVersion(ben.userId, ws(), earlier.id))).toEqual([
        403,
        'forbidden',
        'Only a family manager can delete this version.',
    ]);
    await server.trashNode(ben.userId, ws(), doc.id);
    const words = 'Only a family manager can delete this for good.';
    expect(await refusal(server.purgeNode(ben.userId, ws(), doc.id))).toEqual([
        403,
        'forbidden',
        words,
    ]);
    expect((await server.purgeNodes(ben.userId, ws(), [doc.id])).results).toEqual([
        { id: doc.id, status: 'refused', reason: 'forbidden', message: words },
    ]);
    expect((await rowOf(doc.id)).purgedAt).toBeNull();
    expect((await server.listTrash(ben.userId, ws())).items[0]!.mayDelete).toBe(false);
    expect((await server.listTrash(maya.userId, ws())).items[0]!.mayDelete).toBe(true);
});
