import * as groups from '@hushos/groups/server';
import { afterAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { closeDatabase, resetDatabase } from '../../../../../packages/db/test/helpers';
import { deviceOf, family, type Device, type Person } from '@/lib/families/db-testkit';
import { stageChange } from '@/lib/groups/outbox';
import { continueFoldIn, removeMember, runDue } from '@/lib/groups/removal';
import { syncGroup } from '@/lib/groups/sync';
import { pinOf } from '@/lib/groups/worker-testkit';

/*
 * Read when the domain loads, as packages/groups/test/setup.ts sets them: nothing here reaches
 * Polar, a mail server or the store, whose settings any well-formed values satisfy.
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

/*
 * A manager's device marks somebody who left and takes the members' new keys on one member list,
 * which the server stores and every device reads.
 */
describe('a departure and members’ new keys, on one member list', () => {
    const work = async (device: Device, groupId: string) => {
        const synced = await syncGroup(device.ctx, groupId);
        if (synced.status !== 'accepted') throw new Error(synced.status);
        return runDue(device.ctx, groupId, { manager: true, areas: synced.areas });
    };
    /* What Bob's own device reads of it, and that nothing is left for a manager to do. */
    const settled = async (f: Awaited<ReturnType<typeof family>>) => {
        const { synced } = await f.b.open(f.groupId);
        expect(await groups.getGroup(f.alice.userId, f.groupId)).toMatchObject({
            due: { markLeft: [], foldIn: [], grants: [], succession: false },
        });
        return (who: Person) => synced.view.members.find((member) => member.userId === who.userId);
    };

    test('the only manager’s own new keys', async () => {
        const f = await family();
        await f.a.open(f.groupId);
        await groups.leave(f.mallory.userId, f.groupId);
        await f.alice.replaceKeys(f.a);
        expect((await work(f.a, f.groupId)).done).toContain('mark-left');
        const entry = await settled(f);
        expect(entry(f.mallory)?.status).toBe('left');
        expect(entry(f.alice)).toMatchObject({
            keyVersion: 2,
            signingPublicKey: f.alice.now.identity.signingPublicKey,
        });
    });

    test('a manager left, and both others’ keys are new: they go on managing under them', async () => {
        const f = await family();
        for (const { userId } of [f.bob, f.mallory])
            expect(
                await stageChange(f.a.ctx, f.groupId, {
                    kind: 'roles',
                    userId,
                    roles: ['members'],
                }),
            ).toMatchObject({ outcome: { status: 'landed' } });
        await f.a.open(f.groupId);
        await groups.leave(f.mallory.userId, f.groupId);
        await f.alice.replaceKeys(f.a);
        await f.bob.replaceKeys(f.b);
        expect((await work(f.a, f.groupId)).done).toContain('mark-left');
        const entry = await settled(f);
        expect(entry(f.mallory)?.status).toBe('left');
        expect([entry(f.alice)?.keyVersion, entry(f.bob)?.keyVersion]).toEqual([2, 2]);
        // The family's new key reached Bob under his new keys: his device changes the family.
        expect(
            await stageChange(f.b.ctx, f.groupId, {
                kind: 'policies',
                policies: { sharing: 'managers' },
            }),
        ).toMatchObject({ status: 'sent', outcome: { status: 'landed' } });
    });

    test('a manager who stays gets the family’s key under their new keys when somebody else left', async () => {
        const f = await family();
        await stageChange(f.a.ctx, f.groupId, {
            kind: 'roles',
            userId: f.bob.userId,
            roles: ['members'],
        });
        await f.a.open(f.groupId);
        await groups.leave(f.mallory.userId, f.groupId);
        await f.bob.replaceKeys(f.b);
        expect((await work(f.a, f.groupId)).done).toContain('mark-left');
        expect(await groups.getKeySeal(f.bob.userId, f.groupId)).toMatchObject({
            holderKeyVersion: 2,
        });
        // A device of Bob's that never held the key.
        const another = await deviceOf(f.bob, []);
        expect(
            await stageChange(another.ctx, f.groupId, {
                kind: 'policies',
                policies: { sharing: 'managers' },
            }),
        ).toMatchObject({ status: 'sent', outcome: { status: 'landed' } });
    });

    test('somebody who left is not asked about, whatever their keys are now', async () => {
        const f = await family();
        await f.a.open(f.groupId);
        await f.mallory.startOver();
        await groups.leave(f.mallory.userId, f.groupId);
        await f.bob.replaceKeys(f.b);
        expect(await work(f.a, f.groupId)).toMatchObject({ needsCheck: [] });
        const entry = await settled(f);
        expect([entry(f.mallory)?.status, entry(f.bob)?.keyVersion]).toEqual(['left', 2]);
    });

    test('an account made anew waits for Continue, which marks the departure too', async () => {
        const f = await family();
        await f.a.open(f.groupId);
        await groups.leave(f.mallory.userId, f.groupId);
        await f.alice.replaceKeys(f.a);
        const bob = await f.bob.startOver();
        // Asked about, and nothing is sent before that. Removing him says the same.
        const { synced: before } = await f.a.open(f.groupId);
        const his = before.view.members.find((member) => member.userId === f.bob.userId)!;
        const sent = vi.spyOn(f.a.ctx.api, 'postRoster');
        const report = await work(f.a, f.groupId);
        expect(report).toMatchObject({ done: [], needsCheck: [f.bob.userId] });
        expect(await removeMember(f.a.ctx, f.groupId, { confirmed: his, first: 'Bob' })).toEqual({
            status: 'failed',
            message: 'Bob’s account changed. Press Continue first, then remove them.',
        });
        expect(sent).not.toHaveBeenCalled();
        const { settings, version } = await f.a.ctx.settings.read();
        await f.a.ctx.settings.write(version, {
            ...settings,
            contacts: { ...settings.contacts, [f.bob.userId]: await pinOf(bob) },
        });
        expect(await continueFoldIn(f.a.ctx, f.groupId, [f.bob.userId])).toMatchObject({
            status: 'sent',
            outcome: { status: 'landed' },
        });
        const synced = await syncGroup(f.a.ctx, f.groupId);
        if (synced.status !== 'accepted') throw new Error(synced.status);
        const entry = (who: Person) =>
            synced.view.members.find((member) => member.userId === who.userId);
        expect(entry(f.mallory)?.status).toBe('left');
        expect(entry(f.alice)?.keyVersion).toBe(2);
        expect(entry(f.bob)?.signingPublicKey).toBe(bob.served.signingPublicKey);
    });
});
