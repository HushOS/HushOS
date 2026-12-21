import { afterAll, beforeEach, expect, test } from 'vitest';
import {
    closeDatabase,
    createTestFamily,
    resetDatabase,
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
let doc: Item;

beforeEach(async () => {
    await resetDatabase();
    [maya, ben] = [await account(), await account()];
    const { areaIds } = await createTestFamily({
        organizerId: maya.userId,
        members: [{ userId: ben.userId }],
    });
    for (const person of [maya, ben]) await holdKey(areaIds[0]!, person.userId);
    folder = driveOf(areaIds[0]!, maya.userId);
    doc = await folder.file(await folder.root(), 'doc');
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
    });
    expect(await server.emptyTrash(maya.userId, ws())).toEqual({ purged: 1, remaining: 0 });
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
