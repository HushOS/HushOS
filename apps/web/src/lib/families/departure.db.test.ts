import type { GroupView, RosterCallBody } from '@hushos/crypto';
import * as groups from '@hushos/groups/server';
import { afterAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { closeDatabase, resetDatabase } from '../../../../../packages/db/test/helpers';
import { deviceOf, family, type Device, type Person } from '@/lib/families/db-testkit';
import { goneFrom } from '@/lib/groups/departures';
import { joinStatus } from '@/lib/groups/join';
import { markDepartedLeft, stageChange } from '@/lib/groups/outbox';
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

    /* Continue, or a first look at somebody: this account's own pin of the keys served for them now. */
    const pin = async (device: Device, who: Parameters<typeof pinOf>[0]) => {
        const { settings, version } = await device.ctx.settings.read();
        const contacts = { ...settings.contacts, [who.userId]: await pinOf(who) };
        expect(await device.ctx.settings.write(version, { ...settings, contacts })).toBe(true);
    };
    const entryOf = (view: GroupView, who: { userId: string }) =>
        view.members.find((member) => member.userId === who.userId)!;
    /* Every call that writes the member list, or gives anybody a key, as it was sent. */
    const sending = ({ ctx: { api } }: Device) => {
        const calls = [
            vi.spyOn(api, 'postRoster'),
            vi.spyOn(api, 'patchMember'),
            vi.spyOn(api, 'removeMember'),
            vi.spyOn(api, 'putKeySeals'),
        ];
        return () => calls.flatMap((call) => call.mock.calls.map((sent) => sent.at(-1)));
    };

    test('somebody removed is gone, somebody who left once that is marked, and nobody else', async () => {
        const f = await family();
        const { synced } = await f.a.open(f.groupId);
        const people = [f.alice, f.bob, f.mallory];
        const gone = async () => {
            const isGone = await goneFrom(f.a.ctx, f.groupId);
            return people.map(({ userId }) => isGone(userId));
        };
        expect(await gone()).toEqual([false, false, false]);
        expect(
            await removeMember(f.a.ctx, f.groupId, { confirmed: entryOf(synced.view, f.bob) }),
        ).toEqual({ status: 'removed' });
        expect(await gone()).toEqual([false, true, false]);
        await groups.leave(f.mallory.userId, f.groupId);
        expect(await gone()).toEqual([false, true, false]);
        expect((await work(f.a, f.groupId)).done).toContain('mark-left');
        expect(await gone()).toEqual([false, true, true]);
    });

    test('a member who doesn’t manage the family, or is out of it, says of nobody that they are gone', async () => {
        const f = await family();
        const { synced } = await f.a.open(f.groupId);
        await expect(goneFrom(f.m.ctx, f.groupId)).rejects.toThrow('manages');
        await removeMember(f.a.ctx, f.groupId, { confirmed: entryOf(synced.view, f.bob) });
        await expect(goneFrom(f.b.ctx, f.groupId)).rejects.toThrow();
    });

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

    test('a manager whose new keys nobody vouched for keeps nobody else from the family’s key', async () => {
        const f = await family();
        for (const { userId } of [f.bob, f.mallory])
            await stageChange(f.a.ctx, f.groupId, { kind: 'roles', userId, roles: ['members'] });
        await f.bob.startOver();
        await f.mallory.replaceKeys(f.m);
        await work(f.a, f.groupId);
        expect(await groups.getKeySeal(f.mallory.userId, f.groupId)).toMatchObject({
            holderKeyVersion: 2,
        });
    });

    test('a departure marked stays marked when the family’s key can’t be sealed after it, and the manager with new keys goes on managing', async () => {
        const f = await family();
        await stageChange(f.a.ctx, f.groupId, {
            kind: 'roles',
            userId: f.bob.userId,
            roles: ['members'],
        });
        await groups.leave(f.mallory.userId, f.groupId);
        await f.bob.replaceKeys(f.b);
        const put = vi.spyOn(f.a.ctx.api, 'putKeySeals').mockRejectedValue(new Error('offline'));
        expect(await markDepartedLeft(f.a.ctx, f.groupId, [f.mallory.userId])).toMatchObject({
            status: 'sent',
            outcome: { status: 'landed' },
        });
        expect(put).toHaveBeenCalledOnce();
        // The seal Bob has names the keys he had: a device of his that never held the family's key opens it.
        expect(await groups.getKeySeal(f.bob.userId, f.groupId)).toMatchObject({
            holderKeyVersion: 1,
        });
        const another = await deviceOf(f.bob, []);
        expect(
            await stageChange(another.ctx, f.groupId, {
                kind: 'policies',
                policies: { sharing: 'managers' },
            }),
        ).toMatchObject({ status: 'sent', outcome: { status: 'landed' } });
    });

    test('a pause by the manager being removed offers no first step that can’t land', async () => {
        const f = await family();
        for (const { userId } of [f.bob, f.mallory])
            await stageChange(f.a.ctx, f.groupId, { kind: 'roles', userId, roles: ['members'] });
        const { synced } = await f.a.open(f.groupId);
        const removal = { confirmed: entryOf(synced.view, f.bob), first: 'Bob' };
        await f.b.ctx.api.hold(f.groupId, f.alice.userId);
        // Bob can be stopped managing first, until somebody else has left and he has other keys.
        expect(await removeMember(f.a.ctx, f.groupId, removal)).toEqual({
            status: 'held',
            heldBy: f.bob.userId,
            targetManages: true,
        });
        await groups.leave(f.mallory.userId, f.groupId);
        await f.bob.startOver();
        const sent = sending(f.a);
        expect(
            await removeMember(f.a.ctx, f.groupId, { ...removal, demoteFirst: true }),
        ).toMatchObject({ status: 'held', targetManages: false });
        expect(sent()).toEqual([]);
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
        // Asked about, and nothing is sent before that.
        const sent = vi.spyOn(f.a.ctx.api, 'postRoster');
        const report = await work(f.a, f.groupId);
        expect(report).toMatchObject({ done: [], needsCheck: [f.bob.userId] });
        expect(sent).not.toHaveBeenCalled();
        await pin(f.a, bob);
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

    test('somebody is removed without anybody accepting their new keys, and the departure marked with it', async () => {
        const f = await family();
        // Mallory managed the family as well, so its key goes with her.
        for (const { userId } of [f.bob, f.mallory])
            await stageChange(f.a.ctx, f.groupId, { kind: 'roles', userId, roles: ['members'] });
        await pin(f.a, f.carol);
        await f.admit(f.carol);
        const c = await deviceOf(f.carol, []);
        expect((await joinStatus(c.ctx, f.groupId)).status).toBe('joined');
        const { synced: before } = await f.a.open(f.groupId);
        const [area] = Object.values(before.view.areas);
        await groups.leave(f.mallory.userId, f.groupId);
        await f.alice.replaceKeys(f.a);
        await f.bob.startOver();
        // As the page answers while a departure isn't marked: nothing on the lists of shares counts.
        f.a.ctx.rotations!.seeShares = async () => 'left';
        const sent = sending(f.a);
        expect(
            await removeMember(f.a.ctx, f.groupId, {
                confirmed: entryOf(before.view, f.bob),
                first: 'Bob',
                // As when he paused this manager: the removal takes the role along.
                demoteFirst: true,
            }),
        ).toEqual({ status: 'removed' });
        // One call, with no key made for Bob or Mallory in it.
        expect(sent()).toHaveLength(1);
        const { grants, seals } = sent()[0] as unknown as Pick<RosterCallBody, 'grants' | 'seals'>;
        expect(grants!.map((grant) => grant.granteeUserId).sort()).toEqual(
            [f.alice.userId, f.carol.userId].sort(),
        );
        expect(seals!.map((seal) => seal.holderUserId)).toEqual([f.alice.userId]);
        const { synced } = await c.open(f.groupId);
        expect(entryOf(synced.view, f.bob).status).toBe('left');
        expect(entryOf(synced.view, f.mallory).status).toBe('left');
        expect(entryOf(synced.view, f.alice).keyVersion).toBe(2);
        expect(Object.values(synced.view.areas)).toEqual([area! + 1]);
        expect(synced.view.groupKeyVersion).toBe(before.view.groupKeyVersion + 1);
    });

    test('a removal takes in the others’ new keys, a manager’s with the family’s key', async () => {
        const f = await family();
        const { synced } = await f.a.open(f.groupId);
        await stageChange(f.a.ctx, f.groupId, {
            kind: 'roles',
            userId: f.mallory.userId,
            roles: ['members'],
        });
        await f.alice.replaceKeys(f.a);
        await f.mallory.replaceKeys(f.m);
        expect(
            await removeMember(f.a.ctx, f.groupId, { confirmed: entryOf(synced.view, f.bob) }),
        ).toEqual({ status: 'removed' });
        const { synced: after } = await f.m.open(f.groupId);
        expect(entryOf(after.view, f.bob).status).toBe('left');
        expect(entryOf(after.view, f.alice).keyVersion).toBe(2);
        expect(entryOf(after.view, f.mallory).keyVersion).toBe(2);
        expect(await groups.getKeySeal(f.mallory.userId, f.groupId)).toMatchObject({
            holderKeyVersion: 2,
        });
    });

    test('a manager’s own departure is refused before anything is sent', async () => {
        const f = await family();
        const before = (await groups.getGroup(f.alice.userId, f.groupId)).head;
        await expect(markDepartedLeft(f.a.ctx, f.groupId, [f.alice.userId])).rejects.toThrow(
            'another holder signs a departure',
        );
        expect((await groups.getGroup(f.alice.userId, f.groupId)).head).toEqual(before);
    });

    test('another member whose account was started over is asked about before somebody is removed', async () => {
        const f = await family();
        await pin(f.a, f.carol);
        await f.admit(f.carol);
        const { synced } = await f.a.open(f.groupId);
        await f.carol.startOver();
        const remove = () =>
            removeMember(f.a.ctx, f.groupId, {
                confirmed: entryOf(synced.view, f.bob),
                first: 'Bob',
            });
        const sent = sending(f.a);
        const asked = {
            status: 'failed',
            code: 'continue',
            message: 'Someone’s account changed. Press Continue first, then remove Bob.',
        };
        // Asked for by the removal, by the marking before it, and by the removal that marks.
        expect(await remove()).toEqual(asked);
        await groups.leave(f.mallory.userId, f.groupId);
        expect(await remove()).toEqual(asked);
        await f.bob.startOver();
        expect(await remove()).toEqual(asked);
        expect(sent()).toEqual([]);
    });

    test('Continue marks whoever it was pressed for who left meanwhile, and gives them nothing', async () => {
        const f = await family();
        await f.a.open(f.groupId);
        await stageChange(f.a.ctx, f.groupId, {
            kind: 'roles',
            userId: f.mallory.userId,
            roles: ['members'],
        });
        await pin(f.a, await f.bob.startOver());
        await pin(f.a, await f.mallory.startOver());
        await groups.leave(f.mallory.userId, f.groupId);
        const sent = sending(f.a);
        expect(
            await continueFoldIn(f.a.ctx, f.groupId, [f.bob.userId, f.mallory.userId]),
        ).toMatchObject({ status: 'sent', outcome: { status: 'landed' } });
        const { grants, seals } = sent()[0] as unknown as Pick<RosterCallBody, 'grants' | 'seals'>;
        expect(grants!.map((grant) => grant.granteeUserId)).not.toContain(f.mallory.userId);
        expect(seals!.map((seal) => seal.holderUserId)).toEqual([f.alice.userId]);
        const { synced } = await f.a.open(f.groupId);
        // As the list last had them: nobody took their new keys in.
        expect(entryOf(synced.view, f.mallory)).toMatchObject({
            status: 'left',
            signingPublicKey: f.mallory.served.signingPublicKey,
        });
        expect(entryOf(synced.view, f.bob).status).toBe('active');
        // Mallory managed the family: its key is a new one.
        expect(synced.view.groupKeyVersion).toBe(2);
    });
});
