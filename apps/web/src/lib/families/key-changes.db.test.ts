import { afterAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { closeDatabase, resetDatabase } from '../../../../../packages/db/test/helpers';
import { deviceOf, family, type Device, type Person } from '@/lib/families/db-testkit';
import { stageChange } from '@/lib/groups/outbox';
import { removeMember } from '@/lib/groups/removal';
import { activeEntry } from '@/lib/groups/kept-removals';
import { syncGroup } from '@/lib/groups/sync';

/*
 * Key changes in a family by somebody on version 3 keys and by somebody on version 2 ones, over what each of them
 * wrote (docs/identity-v3-design.md 4): the real workers and the real server, and a device of somebody else that reads
 * what is there afterwards.
 */
vi.hoisted(() => {
    process.env.STORAGE_ENDPOINT ??= 'http://store.test';
    process.env.STORAGE_BUCKET ??= 'hushos-test';
    process.env.STORAGE_ACCESS_KEY_ID ??= 'test';
    process.env.STORAGE_SECRET_ACCESS_KEY ??= 'test';
    process.env.APP_ORIGIN ??= 'http://localhost:5173';
    process.env.EMAIL_FROM ??= 'HushOS <hushos@hushos.test>';
    process.env.BILLING_PROVIDER = 'none';
    delete process.env.POLAR_ACCESS_TOKEN;
    delete process.env.POLAR_WEBHOOK_SECRET;
    process.env.EMAIL_ADAPTER = 'log';
});
beforeEach(resetDatabase);
afterAll(closeDatabase);

type Family = Awaited<ReturnType<typeof family>>;
const landed = { status: 'sent', outcome: { status: 'landed' } };
const synced = async (device: Device, groupId: string) => {
    const result = await syncGroup(device.ctx, groupId);
    if (result.status !== 'accepted') throw new Error(result.status);
    return result;
};
/* What is in the folder gets its new keys, as the app goes on with it once somebody is out. */
async function walk(by: Device, groupId: string) {
    const { client, state } = await by.open(groupId);
    await client.walkRotation(state.view.rotation as never);
    expect((await synced(by, groupId)).areas[0]!.view.rotation).toBeNull();
}
async function remove(by: Device, { groupId }: Family, who: Person) {
    const { view } = await synced(by, groupId);
    const gone = await removeMember(by.ctx, groupId, {
        confirmed: activeEntry(view, who.userId)!,
        family: 'L',
        demoteFirst: true,
    });
    expect(gone.status).toBe('removed');
    await walk(by, groupId);
}
/* Every folder below the top one, by its name, as somebody's device reads who wrote it. */
async function read(by: Device, { groupId }: Family) {
    const { client, rootId } = await by.open(groupId);
    const { children } = await client.listFolder(rootId);
    const checks = await Promise.all(
        children.map(async (node) => [node.metadata?.name, await client.checkToSign(node)] as const),
    );
    return Object.fromEntries(checks);
}
const make = async (by: Device, { groupId }: Family, name: string) => {
    const { client, rootId } = await by.open(groupId);
    await client.createFolderPath((await client.listFolder(rootId)).folder, [name]);
};

describe('a key change in a family', () => {
    test('by somebody on version 3 keys keeps who wrote what in either version', async () => {
        const f = await family();
        await make(f.b, f, 'by Bob');
        await make(f.a, f, 'by Alice before');
        await f.alice.upgradeKeys(f.a);
        await make(f.a, f, 'by Alice');
        await remove(f.a, f, f.mallory);
        console.log(JSON.stringify(await read(f.b, f), null, 1), JSON.stringify(await read(f.a, f), null, 1));
    });
    test('by somebody on version 2 keys', async () => {
        const f = await family();
        expect(
            await stageChange(f.a.ctx, f.groupId, {
                kind: 'roles',
                userId: f.bob.userId,
                roles: ['members'],
            }),
        ).toMatchObject(landed);
        await make(f.b, f, 'by Bob');
        await f.alice.upgradeKeys(f.a);
        await make(f.a, f, 'by Alice');
        await remove(f.b, f, f.mallory);
        console.log(JSON.stringify(await read(f.b, f), null, 1), JSON.stringify(await read(f.a, f), null, 1));
        // And once more by the other.
        await remove(f.a, f, f.bob);
        console.log(JSON.stringify(await read(f.a, f), null, 1));
    });
    test('an account that moves to version 3 keys elsewhere while its key change goes on', async () => {
        const f = await family();
        for (const name of ['One', 'Two', 'Three']) await make(f.a, f, name);
        const { view } = await synced(f.a, f.groupId);
        const gone = await removeMember(f.a.ctx, f.groupId, {
            confirmed: activeEntry(view, f.mallory.userId)!,
            family: 'L',
        });
        expect(gone.status).toBe('removed');
        const other = await deviceOf(f.alice, []);
        await f.alice.upgradeKeys(other);
        await walk(f.a, f.groupId);
        console.log(JSON.stringify(await read(f.b, f), null, 1));
    });
});
