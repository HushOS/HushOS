import * as drive from '@hushos/drive/server';
import * as groups from '@hushos/groups/server';
import { afterAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { closeDatabase, dropGrants, resetDatabase } from '../../../../../packages/db/test/helpers';
import { deviceOf, family, person, type Device, type Person } from '@/lib/families/db-testkit';
import { pinOf } from '@/lib/groups/worker-testkit';
import { invitedRolesFor, signedInvitation } from '@/lib/families/family-trust';
import { GroupApiError } from '@/lib/groups/api';
import {
    createFamily,
    loadOutbox,
    offerContinue,
    resumeOutbox,
    stageChange,
} from '@/lib/groups/outbox';
import { continueFoldIn, removeMember, runDue, takeLargerKey } from '@/lib/groups/removal';
import { activeEntry, keepRemoval, type KeptRemoval } from '@/lib/groups/kept-removals';
import { syncGroup, type AreaState } from '@/lib/groups/sync';
import { noAnswer } from '@/lib/groups/test-harness';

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
    // As many folders as a server can let a family have.
    process.env.GROUP_AREA_LIMIT = '50';
    process.env.GROUP_SEAT_LIMIT_DEFAULT = '10';
});
beforeEach(resetDatabase);
afterAll(closeDatabase);

/* A family whose members move to version 3 keys, on the server and in the apps as they run. */
type Family = Awaited<ReturnType<typeof family>>;
const synced = async (device: Device, groupId: string) => {
    const result = await syncGroup(device.ctx, groupId);
    if (result.status !== 'accepted') throw new Error(result.status);
    return result;
};
/* As the family's page starts it, from the list it just read. */
const due = async (device: Device, groupId: string) => {
    const { areas, view } = await synced(device, groupId);
    const largerKeyWaits = view.largerKeyWaits === true;
    return runDue(device.ctx, groupId, { manager: true, areas, largerKeyWaits });
};
const entry = async (device: Device, { groupId }: Family, who: Person) =>
    (await synced(device, groupId)).view.members.find((at) => at.userId === who.userId)!;
const sharing = (device: Device, { groupId }: Family, who: 'everyone' | 'managers') =>
    stageChange(device.ctx, groupId, { kind: 'policies', policies: { sharing: who } });
const removalOf = (who: Person, confirmed: KeptRemoval['confirmed']): KeptRemoval => ({
    v: 1,
    id: crypto.randomUUID(),
    userId: who.userId,
    first: 'Bob',
    family: 'L',
    at: Date.now(),
    endsLapsed: [],
    demote: false,
    confirmed,
    demoted: null,
    outboxId: null,
});
const landed = { status: 'sent', outcome: { status: 'landed' } };
const manages = async (f: Family, who: Person) =>
    expect(
        await stageChange(f.a.ctx, f.groupId, {
            kind: 'roles',
            userId: who.userId,
            roles: ['members'],
        }),
    ).toMatchObject(landed);

test('somebody who upgraded makes a family and a second folder, and both names read as theirs', async () => {
    const alice = await person();
    const a = await deviceOf(alice, []);
    await alice.upgradeKeys(a);
    const { groupId, outcome } = await createFamily(a.ctx, 'Lindqvist');
    expect(outcome.status).toBe('landed');
    // No answer comes to the second, and the tab closes: the next one sends it as it was kept.
    a.ctx.api.createArea = () => Promise.reject(noAnswer());
    expect(await stageChange(a.ctx, groupId, { kind: 'area', name: 'Papers' })).toMatchObject({
        status: 'sent',
        outcome: { status: 'pending' },
    });
    const reopened = await deviceOf(alice, []);
    const { outcomes } = await resumeOutbox({ ...reopened.ctx, store: a.ctx.store });
    expect([...outcomes.values()].map(({ status }) => status)).toEqual(['landed']);
    // On a device that made neither.
    const other = await deviceOf(alice, []);
    for (const folder of [0, 1]) {
        const { client, state } = await other.open(groupId, folder);
        const checked = await client.checkToSign(state.view.root as never);
        expect(checked).toMatchObject({ metadata: 'verified' });
    }
});

describe('members who upgraded', () => {
    test('go on the list before the next change to it, the one who makes it first', async () => {
        const f = await family();
        await f.alice.upgradeKeys(f.a);
        await f.bob.upgradeKeys(f.b);
        expect(await sharing(f.a, f, 'managers')).toMatchObject(landed);
        for (const who of [f.alice, f.bob])
            expect(await entry(f.m, f, who)).toMatchObject({
                keyVersion: 2,
                encryptionPublicKey: who.now.identity.encryptionPublicKey,
            });
        // Nothing of it is left for the family's own work.
        expect(await groups.getGroup(f.alice.userId, f.groupId)).toMatchObject({
            due: { foldIn: [], grants: [] },
        });
        expect((await due(f.a, f.groupId)).needsCheck).toEqual([]);
        // Bob opens the folder with them, on a device that never saw it.
        const { ws } = await (await deviceOf(f.bob, [])).open(f.groupId);
        expect(ws).toBe((await f.a.open(f.groupId)).ws);
    });

    test('somebody no signed link reaches stays as they are, and holds no change up', async () => {
        const f = await family();
        await f.alice.upgradeKeys(f.a);
        await f.mallory.startOver();
        expect(await sharing(f.a, f, 'managers')).toMatchObject(landed);
        expect(await entry(f.a, f, f.mallory)).toMatchObject({ keyVersion: 1 });
        expect(await entry(f.a, f, f.alice)).toMatchObject({ keyVersion: 2 });
    });

    test('an invitation is signed with the keys another device gave the account meanwhile', async () => {
        const f = await family();
        // Opened, and synced, before the upgrade.
        const tab = await deviceOf(f.alice, []);
        await synced(tab, f.groupId);
        await f.alice.upgradeKeys(f.a);
        const { email } = f.carol;
        const signed = await signedInvitation(tab.ctx, f.groupId, email, ['members']);
        await expect(
            groups.invite(f.alice.userId, f.groupId, { email, roles: ['members'], ...signed }),
        ).resolves.toBeDefined();
    });

    test('somebody a manager confirmed the removal of gets nothing new, and holds no change up', async () => {
        const f = await family();
        await f.alice.upgradeKeys(f.a);
        await f.bob.upgradeKeys(f.b);
        const { view } = await synced(f.a, f.groupId);
        const confirmed = activeEntry(view, f.bob.userId)!;
        await keepRemoval(f.a.ctx, f.groupId, removalOf(f.bob, confirmed));
        expect(await sharing(f.a, f, 'managers')).toMatchObject(landed);
        expect(await entry(f.a, f, f.alice)).toMatchObject({ keyVersion: 2 });
        expect(await entry(f.a, f, f.bob)).toMatchObject({ keyVersion: 1 });
    });

    describe('one of them owed a folder’s key since before', () => {
        const owes = (who: Person) => dropGrants(who.userId);
        const kept = async (f: Family) => (await loadOutbox(f.a.ctx, f.groupId)).entries;

        test('goes on the list with the one who invites', async () => {
            const f = await family();
            await f.alice.upgradeKeys(f.a);
            await f.bob.upgradeKeys(f.b);
            await owes(f.bob);
            await signedInvitation(f.a.ctx, f.groupId, f.carol.email, ['members']);
            for (const who of [f.alice, f.bob])
                expect(await entry(f.a, f, who)).toMatchObject({ keyVersion: 2 });
            expect(await groups.getGroup(f.alice.userId, f.groupId)).toMatchObject({
                due: { foldIn: [], grants: [] },
            });
        });

        test('goes on it with the family’s own work, whoever does that', async () => {
            const f = await family();
            await f.bob.upgradeKeys(f.b);
            await owes(f.bob);
            await owes(f.mallory);
            // One who doesn't manage can't put him on it: what she can't give holds nothing up.
            const { areas } = await synced(f.m, f.groupId);
            const report = await runDue(f.m.ctx, f.groupId, { manager: false, areas });
            expect(report.done).toEqual([]);
            // A manager gives the others theirs all the same.
            expect((await due(f.a, f.groupId)).done).toEqual(['grants', 'fold-in']);
            expect(await groups.getGroup(f.alice.userId, f.groupId)).toMatchObject({
                due: { foldIn: [], grants: [] },
            });
        });

        test('is told as soon as a change needs Continue, and only for whoever no link leads to', async () => {
            const f = await family();
            await f.bob.upgradeKeys(f.b);
            await f.mallory.startOver();
            await owes(f.bob);
            await owes(f.mallory);
            const offered: string[][] = [];
            const ctx = {
                ...f.a.ctx,
                waitsForContinue: (_: string, ids: readonly string[]) =>
                    void offered.push([...ids]),
            };
            const change = { kind: 'policies', policies: { sharing: 'managers' } } as const;
            await expect(stageChange(ctx, f.groupId, change)).rejects.toThrow('Press Continue');
            expect(new Set(offered.flat())).toEqual(new Set([f.mallory.userId]));
            offered.length = 0;
            await f.alice.upgradeKeys(f.a);
            const invited = signedInvitation(ctx, f.groupId, f.carol.email, ['members']);
            await expect(invited).rejects.toThrow('Press Continue');
            expect(new Set(offered.flat())).toEqual(new Set([f.mallory.userId]));
        });

        test('is offered Continue where they started over only once the list of new keys is made', async () => {
            const f = await family();
            const device = await deviceOf(f.alice, []);
            await manages(f, f.mallory);
            await f.mallory.upgradeKeys(f.m);
            await owes(f.mallory);
            await f.alice.upgradeKeys(device);
            const waitsForContinue = vi.fn();
            const api = Object.create(device.ctx.api) as typeof device.ctx.api;
            let reads = 0;
            api.identities = async (...asked) => {
                // The change’s own reads have the link to their new keys, the one its list is made from doesn’t.
                if (++reads === 4) await f.mallory.startOver();
                return device.ctx.api.identities(...asked);
            };
            const change = { kind: 'policies', policies: { sharing: 'managers' } } as const;
            await expect(
                stageChange({ ...device.ctx, api, waitsForContinue }, f.groupId, change),
            ).rejects.toThrow('Press Continue');
            expect(waitsForContinue).toHaveBeenCalledWith(f.groupId, [f.mallory.userId]);
        });

        test('ends the removal of that very person with words, and goes on the list after it', async () => {
            const f = await family();
            await manages(f, f.bob);
            await f.bob.upgradeKeys(f.b);
            await owes(f.bob);
            const remove = async () =>
                removeMember(f.a.ctx, f.groupId, {
                    confirmed: activeEntry((await synced(f.a, f.groupId)).view, f.bob.userId)!,
                    family: 'L',
                    demoteFirst: true,
                });
            expect(await remove()).toMatchObject({
                status: 'failed',
                message: 'Something went wrong. Try again in a moment.',
            });
            await due(f.a, f.groupId);
            expect(await entry(f.a, f, f.bob)).toMatchObject({ keyVersion: 2 });
            expect((await remove()).status).toBe('removed');
        });

        test('ends it as no longer in the family where the server says so while it looks for whom Continue takes in', async () => {
            const f = await family();
            await manages(f, f.bob);
            await f.bob.startOver();
            await owes(f.bob);
            const api = Object.create(f.a.ctx.api) as typeof f.a.ctx.api;
            let reads = 0;
            let last = Infinity;
            api.identities = async (...asked) => {
                if (++reads === last) throw new GroupApiError('No.', 404, 'not-member', null);
                return f.a.ctx.api.identities(...asked);
            };
            const remove = async () =>
                removeMember({ ...f.a.ctx, api }, f.groupId, {
                    confirmed: activeEntry((await synced(f.a, f.groupId)).view, f.bob.userId)!,
                    family: 'L',
                    demoteFirst: true,
                });
            expect(await remove()).toMatchObject({ status: 'failed', code: 'continue' });
            // The same once more, its last read answered so.
            [last, reads] = [reads, 0];
            expect(await remove()).toEqual({ status: 'wiped' });
        });

        test('ends it with Continue’s words where no link leads to their keys', async () => {
            const f = await family();
            await manages(f, f.bob);
            await f.bob.startOver();
            await owes(f.bob);
            const waitsForContinue = vi.fn();
            const { view } = await synced(f.a, f.groupId);
            const gone = await removeMember({ ...f.a.ctx, waitsForContinue }, f.groupId, {
                confirmed: activeEntry(view, f.bob.userId)!,
                family: 'L',
                demoteFirst: true,
            });
            expect(gone).toMatchObject({ status: 'failed', code: 'continue' });
            expect(waitsForContinue).toHaveBeenCalledWith(f.groupId, [f.bob.userId]);
        });

        test('goes on it with everyone else’s, in a family of more folders than one call gives keys of', async () => {
            const f = await family();
            const more = [f.carol, f.dave, await person()];
            const device = await deviceOf(f.alice, more);
            for (const who of more) await f.admit(who, [], device);
            for (let at = 1; at < 43; at++)
                expect(
                    await stageChange(device.ctx, f.groupId, { kind: 'area', name: `F${at}` }),
                ).toMatchObject(landed);
            const all = [f.alice, f.bob, f.mallory, ...more];
            for (const who of all) {
                await who.upgradeKeys(who === f.alice ? device : await deviceOf(who, []));
                // She gives them the keys, so hers aren't owed.
                if (who !== f.alice) await owes(who);
            }
            await due(device, f.groupId);
            for (let at = 0; at < 3; at++) await due(device, f.groupId);
            for (const who of all)
                expect(await entry(device, f, who)).toMatchObject({ keyVersion: 2 });
            expect(await groups.getGroup(f.alice.userId, f.groupId)).toMatchObject({
                due: { foldIn: [], grants: [] },
            });
        }, 240_000);

        test('with everyone else’s, says so where one of theirs needs Continue, or is being removed', async () => {
            const f = await family();
            const [gone, ...more] = [f.carol, f.dave, await person(), await person()];
            const device = await deviceOf(f.alice, [gone!, ...more]);
            for (const who of [gone!, ...more]) await f.admit(who, [], device);
            const change = { kind: 'roles' as const, userId: gone!.userId };
            expect(
                await stageChange(device.ctx, f.groupId, { ...change, roles: ['members'] }),
            ).toMatchObject(landed);
            for (let at = 1; at < 43; at++)
                expect(
                    await stageChange(device.ctx, f.groupId, { kind: 'area', name: `F${at}` }),
                ).toMatchObject(landed);
            for (const who of [f.alice, f.bob, f.mallory, ...more]) {
                await who.upgradeKeys(who === f.alice ? device : await deviceOf(who, []));
                if (who !== f.alice) await owes(who);
            }
            // Owed nothing, and no link leads to these.
            await gone!.startOver();
            const waits = 'Press Continue first';
            const signed = signedInvitation(device.ctx, f.groupId, 'new@example.com', ['members']);
            await expect(signed).rejects.toThrow(waits);
            await expect(sharing(device, f, 'managers')).rejects.toThrow(waits);
            expect((await due(device, f.groupId)).needsCheck).toContain(gone!.userId);
            const { view } = await synced(device, f.groupId);
            const removed = await removeMember(device.ctx, f.groupId, {
                confirmed: activeEntry(view, gone!.userId)!,
                family: 'L',
                demoteFirst: true,
            });
            expect(removed).toMatchObject({ status: 'failed', code: 'continue' });
            const left = await loadOutbox(device.ctx, f.groupId);
            expect(left.entries).toEqual([]);
            expect(await device.ctx.store.removals(f.alice.userId, f.groupId)).toEqual([]);
            expect(await entry(device, f, f.alice)).toMatchObject({ keyVersion: 1 });
        }, 240_000);

        test('takes nothing from the others owed one, on the device of somebody who doesn’t manage', async () => {
            const f = await family();
            const device = await deviceOf(f.alice, [f.carol]);
            await f.admit(f.carol, [], device);
            await f.bob.upgradeKeys(f.b);
            await owes(f.bob);
            await owes(f.carol);
            const { areas } = await synced(f.m, f.groupId);
            await runDue(f.m.ctx, f.groupId, { manager: false, areas });
            const { due: left } = await groups.getGroup(f.alice.userId, f.groupId);
            expect(left!.grants.map((grant) => grant.userId)).toEqual([f.bob.userId]);
        });

        test('goes on the list with the one who removes somebody', async () => {
            const f = await family();
            await f.alice.upgradeKeys(f.a);
            await manages(f, f.mallory);
            await f.bob.upgradeKeys(f.b);
            await owes(f.bob);
            const { view } = await synced(f.a, f.groupId);
            const gone = await removeMember(f.a.ctx, f.groupId, {
                confirmed: activeEntry(view, f.mallory.userId)!,
                family: 'L',
                demoteFirst: true,
            });
            expect(gone.status).toBe('removed');
            expect(await entry(f.a, f, f.bob)).toMatchObject({ keyVersion: 2 });
        });

        test('with no link to their keys, keeps nothing that can’t land', async () => {
            const f = await family();
            await f.alice.upgradeKeys(f.a);
            await f.mallory.startOver();
            await owes(f.mallory);
            await synced(f.a, f.groupId);
            const invited = signedInvitation(f.a.ctx, f.groupId, f.carol.email, ['members']);
            await expect(invited).rejects.toThrow('Press Continue first');
            expect(await kept(f)).toEqual([]);
            expect(await entry(f.a, f, f.alice)).toMatchObject({ keyVersion: 1 });
            expect((await due(f.a, f.groupId)).needsCheck).toEqual([f.mallory.userId]);
            expect(await kept(f)).toEqual([]);
        });

        test('with no link to their keys, no other change is kept before Continue', async () => {
            const f = await family();
            await manages(f, f.bob);
            await f.mallory.startOver();
            await owes(f.mallory);
            for (let i = 0; i < 2; i++) {
                await expect(sharing(f.a, f, 'managers')).rejects.toThrow(
                    'Someone’s account changed. Press Continue first, then try again.',
                );
                expect(await kept(f)).toEqual([]);
            }
            const { view } = await synced(f.a, f.groupId);
            const gone = await removeMember(f.a.ctx, f.groupId, {
                confirmed: activeEntry(view, f.bob.userId)!,
                family: 'L',
                demoteFirst: true,
            });
            expect(gone).toMatchObject({ status: 'failed', code: 'continue' });
            expect(await kept(f)).toEqual([]);
            // Nobody is owed the key of a folder that goes.
            const { workspaceId } = (await synced(f.a, f.groupId)).areas[0]!;
            expect(
                await stageChange(f.a.ctx, f.groupId, { kind: 'retire', workspaceId }),
            ).toMatchObject(landed);
        });

        test('goes on it before another folder is deleted', async () => {
            const f = await family();
            expect(
                await stageChange(f.a.ctx, f.groupId, { kind: 'area', name: 'Photos' }),
            ).toMatchObject(landed);
            const { workspaceId } = (await synced(f.a, f.groupId)).areas[0]!;
            await f.bob.upgradeKeys(f.b);
            await owes(f.bob);
            expect(
                await stageChange(f.a.ctx, f.groupId, { kind: 'retire', workspaceId }),
            ).toMatchObject(landed);
            expect(await entry(f.a, f, f.bob)).toMatchObject({ keyVersion: 2 });
        });

        test('while a manager removes them, another change waits for that, not for Continue', async () => {
            const f = await family();
            await f.alice.upgradeKeys(f.a);
            await f.bob.upgradeKeys(f.b);
            await owes(f.bob);
            const { view } = await synced(f.a, f.groupId);
            await keepRemoval(
                f.a.ctx,
                f.groupId,
                removalOf(f.bob, activeEntry(view, f.bob.userId)!),
            );
            await expect(sharing(f.a, f, 'managers')).rejects.toThrow(
                'Removing Bob isn’t finished',
            );
            expect(await kept(f)).toEqual([]);
        });

        test('with no link to their keys, no list with the others’ new ones is tried either', async () => {
            const f = await family();
            const more = [f.carol, f.dave, await person()];
            const device = await deviceOf(f.alice, more);
            for (const who of more) await f.admit(who, [], device);
            for (const who of [f.alice, f.bob, ...more])
                await who.upgradeKeys(await deviceOf(who, []));
            // Continue takes both back at once, so both are named, whichever call they are in.
            await f.mallory.startOver();
            for (const who of more) await who.startOver();
            await owes(f.mallory);
            const { needsCheck } = await due(f.a, f.groupId);
            const all = [f.mallory, ...more].map((who) => who.userId);
            expect([...needsCheck].sort()).toEqual(all.sort());
            expect(await kept(f)).toEqual([]);
            await expect(sharing(f.a, f, 'managers')).rejects.toThrow('Press Continue first');
        });
    });

    test('hold up no deleting of a folder that doesn’t open here', async () => {
        const f = await family();
        await f.bob.upgradeKeys(f.b);
        await dropGrants(f.alice.userId);
        const device = await deviceOf(f.alice, []);
        const [{ workspaceId, opened }] = (await synced(device, f.groupId)).areas as [AreaState];
        expect(opened).toBeNull();
        expect(
            await stageChange(device.ctx, f.groupId, { kind: 'retire', workspaceId }),
        ).toMatchObject(landed);
    });

    test('are put on the list again where another change got ahead of theirs', async () => {
        const f = await family();
        await f.alice.upgradeKeys(f.a);
        vi.spyOn(f.a.ctx.api, 'postRoster').mockRejectedValueOnce(
            new GroupApiError('Another change landed first.', 409, 'stale', null),
        );
        expect(await sharing(f.a, f, 'managers')).toMatchObject(landed);
        expect(await entry(f.a, f, f.alice)).toMatchObject({ keyVersion: 2 });
    });

    test('a new folder, sealed to everybody, waits for Continue where no link leads to somebody’s keys', async () => {
        for (const owed of [true, false]) {
            const f = await family();
            await f.mallory.startOver();
            if (owed) await dropGrants(f.mallory.userId);
            const waitsForContinue = vi.fn();
            const folder = { kind: 'area', name: 'New' } as const;
            await expect(
                stageChange({ ...f.a.ctx, waitsForContinue }, f.groupId, folder),
            ).rejects.toThrow('Press Continue');
            expect(waitsForContinue).toHaveBeenCalledWith(f.groupId, [f.mallory.userId]);
            expect((await loadOutbox(f.a.ctx, f.groupId)).entries).toEqual([]);
        }
    });

    test('a new folder waits for the removal of somebody with new keys', async () => {
        const f = await family();
        await f.bob.upgradeKeys(f.b);
        const { view } = await synced(f.a, f.groupId);
        const removal = removalOf(f.bob, activeEntry(view, f.bob.userId)!);
        await keepRemoval(f.a.ctx, f.groupId, removal);
        const folder = { kind: 'area', name: 'New' } as const;
        await expect(stageChange(f.a.ctx, f.groupId, folder)).rejects.toThrow('isn’t finished');
    });

    test('an invitation leaves nobody without a folder’s key, where one call can’t bring them all', async () => {
        const f = await family();
        const more = [f.carol, f.dave, await person()];
        const device = await deviceOf(f.alice, more);
        for (const who of more) await f.admit(who, [], device);
        for (let at = 1; at < 43; at++)
            expect(
                await stageChange(device.ctx, f.groupId, { kind: 'area', name: `F${at}` }),
            ).toMatchObject(landed);
        for (const who of [f.alice, f.bob, f.mallory, ...more]) {
            await who.upgradeKeys(who === f.alice ? device : await deviceOf(who, []));
            if (who !== f.alice) await dropGrants(who.userId);
        }
        await signedInvitation(device.ctx, f.groupId, 'new@example.com', []);
        expect(await groups.getGroup(f.alice.userId, f.groupId)).toMatchObject({
            due: { foldIn: [], grants: [] },
        });
    }, 240_000);

    test('an invitation by somebody who no longer manages the family is refused as that', async () => {
        const f = await family();
        await manages(f, f.bob);
        await synced(f.b, f.groupId);
        await f.bob.upgradeKeys(f.b);
        const roles = [] as never[];
        expect(
            await stageChange(f.a.ctx, f.groupId, { kind: 'roles', userId: f.bob.userId, roles }),
        ).toMatchObject(landed);
        await expect(
            signedInvitation(f.b.ctx, f.groupId, f.carol.email, ['members']),
        ).rejects.toThrow(/manage/i);
    });

    test('an invitation is signed with the keys the list names', async () => {
        const f = await family();
        await f.alice.upgradeKeys(f.a);
        // A tab opened on Invite someone, which hasn't read the family yet.
        const tab = await deviceOf(f.alice, []);
        const signed = await signedInvitation(tab.ctx, f.groupId, f.carol.email, ['members']);
        expect(await entry(f.b, f, f.alice)).toMatchObject({ keyVersion: 2 });
        await groups.invite(f.alice.userId, f.groupId, {
            email: f.carol.email,
            roles: ['members'],
            ...signed,
        });
        // Whoever lets her in applies the role it names.
        await synced(f.a, f.groupId);
        await expect(
            invitedRolesFor(f.a.ctx, f.groupId, {
                email: f.carol.email,
                invitation: { ...signed, invitedBy: f.alice.userId },
            } as never),
        ).resolves.toEqual({ roles: ['members'], refused: false });
    });
});

describe('an invitation to manage, signed before the inviter’s keys moved on', () => {
    /* Bob, who manages the family beside Alice, asks for Carol to manage it too. */
    async function invited() {
        const f = await family();
        await manages(f, f.bob);
        await synced(f.b, f.groupId);
        const signed = await signedInvitation(f.b.ctx, f.groupId, f.carol.email, ['members']);
        const invitation = { ...signed, invitedBy: f.bob.userId };
        await f.bob.upgradeKeys(f.b);
        const gives = (device: Device) =>
            invitedRolesFor(device.ctx, f.groupId, { email: f.carol.email, invitation } as never);
        return { f, gives };
    }

    test('holds before the list has the new keys, and after', async () => {
        const { f, gives } = await invited();
        const holds = async (keyVersion: number) => {
            expect(await entry(f.a, f, f.bob)).toMatchObject({ keyVersion });
            for (const device of [f.a, f.b])
                expect(await gives(device)).toEqual({ roles: ['members'], refused: false });
        };
        await holds(1);
        expect(await sharing(f.a, f, 'managers')).toMatchObject(landed);
        await holds(2);
    }, 240_000);

    test('counts by the keys on the list alone where a link in the reply can’t be read', async () => {
        const { f, gives } = await invited();
        const { identities } = f.a.ctx.api;
        f.a.ctx.api.identities = async (...asked) => {
            const reply = await identities(...asked);
            for (const member of reply.identities) member.links.unshift(null as never);
            return reply;
        };
        const without = { roles: [], refused: true, withoutManaging: true };
        expect(await gives(f.a)).toEqual(without);
    }, 240_000);

    test('gives nothing once the inviter stopped managing, and it is said', async () => {
        const { f, gives } = await invited();
        const roles = [] as never[];
        expect(
            await stageChange(f.a.ctx, f.groupId, { kind: 'roles', userId: f.bob.userId, roles }),
        ).toMatchObject(landed);
        const without = { roles: [], refused: true, withoutManaging: true };
        expect(await gives(f.a)).toEqual(without);
    }, 240_000);
});

/*
 * Continue takes back everybody it is for, or is refused. So whatever says "Press Continue first", and whoever
 * it met, pressing it for everybody offered lands. Mallory and Carol started over; `owed` are owed a folder's
 * key; `upgraded`: Alice's own new keys, which sign, aren't listed yet either.
 */
describe('Continue, as it is offered', () => {
    type Offering = {
        f: Family;
        ctx: Device['ctx'];
        remove: (who: Person) => Promise<unknown>;
        pass: () => Promise<unknown>;
    };
    /* As the page's Continue: the keys served are this account's pins of whom it names. */
    const pinned = async ({ ctx }: Device, who: Awaited<ReturnType<Person['startOver']>>[]) => {
        const { settings, version } = await ctx.settings.read();
        const pins = await Promise.all(who.map(async (p) => [p.userId, await pinOf(p)] as const));
        const contacts = { ...settings.contacts, ...Object.fromEntries(pins) };
        expect(await ctx.settings.write(version, { ...settings, contacts })).toBe(true);
    };
    const says = async (change: Promise<unknown>) =>
        expect(change).rejects.toThrow('Press Continue first');
    const ends = async (removal: Promise<unknown>) =>
        expect(await removal).toMatchObject({ status: 'failed', code: 'continue' });
    const cases: [string, ('mallory' | 'carol')[], boolean, (at: Offering) => Promise<unknown>][] =
        [
            [
                'a change to the family',
                ['mallory'],
                false,
                ({ f, ctx }) =>
                    says(
                        stageChange(ctx, f.groupId, {
                            kind: 'policies',
                            policies: { sharing: 'managers' },
                        }),
                    ),
            ],
            [
                'a new folder',
                [],
                false,
                ({ f, ctx }) => says(stageChange(ctx, f.groupId, { kind: 'area', name: 'New' })),
            ],
            [
                'an invitation',
                ['mallory'],
                true,
                ({ f, ctx }) => says(signedInvitation(ctx, f.groupId, f.dave.email, ['members'])),
            ],
            [
                'a removal of somebody else',
                ['mallory'],
                true,
                ({ f, remove }) => ends(remove(f.bob)),
            ],
            [
                'a removal of one of them',
                ['mallory'],
                true,
                ({ f, remove }) => ends(remove(f.mallory)),
            ],
            [
                'a removal of the other, owed nothing',
                ['mallory'],
                true,
                ({ f, remove }) => ends(remove(f.carol)),
            ],
            ['a check with nothing it can list', ['mallory'], true, ({ pass }) => pass()],
            [
                'a check that lists somebody else’s',
                [],
                false,
                async ({ f, pass }) => {
                    await f.bob.upgradeKeys(f.b);
                    expect(await pass()).toMatchObject({ done: ['fold-in'] });
                },
            ],
        ];
    test.each(cases)('after %s takes everybody back in', async (_, owed, upgraded, act) => {
        const f = await family();
        const device = await deviceOf(f.alice, [f.carol]);
        await f.admit(f.carol, [], device);
        for (const who of [f.bob, f.mallory, f.carol]) await manages(f, who);
        let offered: readonly string[] = [];
        const ctx = {
            ...device.ctx,
            waitsForContinue: (_: string, ids: readonly string[]) => void (offered = ids),
        };
        const now = [await f.mallory.startOver(), await f.carol.startOver()];
        for (const who of owed) await dropGrants(f[who].userId);
        if (upgraded) await f.alice.upgradeKeys(device);
        await act({
            f,
            ctx,
            remove: async (who) =>
                removeMember(ctx, f.groupId, {
                    confirmed: activeEntry((await synced(device, f.groupId)).view, who.userId)!,
                    family: 'L',
                    demoteFirst: true,
                }),
            pass: async () => {
                const { areas } = await synced(device, f.groupId);
                const report = await runDue(ctx, f.groupId, { manager: true, areas });
                expect(new Set(report.needsCheck)).toEqual(new Set(offered));
                return report;
            },
        });
        expect((await loadOutbox(device.ctx, f.groupId)).entries).toEqual([]);
        await pinned(
            device,
            now.filter((who) => offered.includes(who.userId)),
        );
        expect(await continueFoldIn(ctx, f.groupId, offered)).toMatchObject(landed);
        expect(await groups.getGroup(f.alice.userId, f.groupId)).toMatchObject({
            due: { foldIn: [], grants: [] },
        });
    });

    test('is for more people than one call names', async () => {
        const f = await family();
        const more = [f.carol, f.dave, await person()];
        const device = await deviceOf(f.alice, more);
        for (const who of more) await f.admit(who, [], device);
        const now: Awaited<ReturnType<Person['startOver']>>[] = [];
        for (const who of [f.bob, f.mallory, ...more]) now.push(await who.startOver());
        await dropGrants(f.mallory.userId);
        await f.alice.upgradeKeys(device);
        const { needsCheck } = await due(device, f.groupId);
        await pinned(device, now);
        expect(await continueFoldIn(device.ctx, f.groupId, needsCheck)).toMatchObject(landed);
    });

    test('is offered where somebody outside the first call holds it up', async () => {
        const f = await family();
        const last = await person();
        const more = [f.carol, f.dave, last];
        const device = await deviceOf(f.alice, more);
        for (const who of more) await f.admit(who, [], device);
        for (const who of [f.bob, f.mallory, f.carol, f.dave])
            await who.upgradeKeys(await deviceOf(who, []));
        await f.alice.upgradeKeys(device);
        await last.startOver();
        await dropGrants(last.userId);
        const { areas } = await synced(device, f.groupId);
        const api = Object.create(device.ctx.api) as typeof device.ctx.api;
        let first = true;
        // The key is owed only once what is due was read.
        api.group = async (id) => {
            const read = await device.ctx.api.group(id);
            if (!first || !read.due) return read;
            first = false;
            const foldIn = read.due.foldIn!.filter((userId) => userId !== last.userId);
            return { ...read, due: { ...read.due, grants: [], foldIn: [...foldIn, last.userId] } };
        };
        const report = await runDue({ ...device.ctx, api }, f.groupId, { manager: true, areas });
        expect(report).toMatchObject({ done: [], needsCheck: [last.userId] });
    });

    test('is taken back once nobody waits for it any more', async () => {
        const f = await family();
        const waitsForContinue = vi.fn();
        await offerContinue({ ...f.a.ctx, waitsForContinue }, f.groupId, null);
        expect(waitsForContinue).toHaveBeenCalledWith(f.groupId, []);
    });

    test('isn’t said to whoever is out of the family by then', async () => {
        const f = await family();
        await manages(f, f.bob);
        await f.bob.startOver();
        await dropGrants(f.bob.userId);
        const api = Object.create(f.a.ctx.api) as typeof f.a.ctx.api;
        let reads = 0;
        let last = Infinity;
        api.rosters = async (...asked) => {
            if (++reads >= last) throw new GroupApiError('No.', 404, 'not-member', null);
            return f.a.ctx.api.rosters(...asked);
        };
        const confirmed = activeEntry((await synced(f.a, f.groupId)).view, f.bob.userId)!;
        const remove = () =>
            removeMember({ ...f.a.ctx, api }, f.groupId, {
                confirmed,
                family: 'L',
                demoteFirst: true,
            });
        expect(await remove()).toMatchObject({ status: 'failed', code: 'continue' });
        [last, reads] = [reads, 0];
        expect(await remove()).toEqual({ status: 'wiped' });
    });

    test('isn’t said where the others couldn’t be looked for: the removal goes on later', async () => {
        const f = await family();
        await manages(f, f.bob);
        await f.bob.startOver();
        await dropGrants(f.bob.userId);
        const api = Object.create(f.a.ctx.api) as typeof f.a.ctx.api;
        let reads = 0;
        let last = Infinity;
        api.identities = async (...asked) => {
            if (++reads === last) throw new GroupApiError('No answer.', 0, null, null);
            return f.a.ctx.api.identities(...asked);
        };
        const waitsForContinue = vi.fn();
        const remove = async () =>
            removeMember({ ...f.a.ctx, api, waitsForContinue }, f.groupId, {
                confirmed: activeEntry((await synced(f.a, f.groupId)).view, f.bob.userId)!,
                family: 'L',
                demoteFirst: true,
            });
        expect(await remove()).toMatchObject({ status: 'failed', code: 'continue' });
        waitsForContinue.mockClear();
        // The same once more, with no answer to its last read.
        [last, reads] = [reads, 0];
        expect(await remove()).toMatchObject({ status: 'pending' });
        expect(waitsForContinue).not.toHaveBeenCalled();
    });
});

describe('the family’s key', () => {
    test('goes with the list that names the new keys, in one pass', async () => {
        const f = await family();
        await f.alice.upgradeKeys(f.a);
        expect((await due(f.a, f.groupId)).done).toEqual(['fold-in', 'larger-key']);
    });

    test('goes with that list in a tab opened before the upgrade', async () => {
        const f = await family();
        const tab = await deviceOf(f.alice, []);
        await synced(tab, f.groupId);
        await f.alice.upgradeKeys(f.a);
        expect((await due(tab, f.groupId)).done).toEqual(['fold-in', 'larger-key']);
    });

    test('is asked about no more once nothing is due', async () => {
        const f = await family();
        expect((await due(f.a, f.groupId)).done).toEqual([]);
        const asked = vi.spyOn(f.a.ctx.api, 'identities');
        await synced(f.a, f.groupId);
        const once = asked.mock.calls.length;
        await due(f.a, f.groupId);
        expect(asked).toHaveBeenCalledTimes(2 * once);
    });

    test('becomes the larger one with the first manager on the list with version 3 keys', async () => {
        const f = await family();
        await manages(f, f.bob);
        await f.alice.upgradeKeys(f.a);
        const before = (await synced(f.a, f.groupId)).view.rosterVersion;
        // Bob has nothing to do with it, whose own keys are of the smaller size.
        expect((await due(f.b, f.groupId)).done).toEqual(['fold-in']);
        expect((await due(f.a, f.groupId)).done).toEqual(['larger-key']);
        const { view } = await synced(f.a, f.groupId);
        expect(view).toMatchObject({ groupKeyVersion: 2, rosterVersion: before + 1 });
        expect((await due(f.a, f.groupId)).done).toEqual([]);
        // He changes the family with it all the same, on a device that never had the one before.
        const change = async (who: Person, now: 'everyone' | 'managers') =>
            expect(await sharing(await deviceOf(who, []), f, now)).toMatchObject(landed);
        await change(f.bob, 'managers');
        // His own upgrade makes no other.
        await f.bob.upgradeKeys(f.b);
        expect((await due(f.b, f.groupId)).done).toEqual(['fold-in']);
        await change(f.alice, 'everyone');
        await change(f.bob, 'managers');
        // And a member on version 2 keys reads it.
        expect((await synced(f.m, f.groupId)).view.groupKeyVersion).toBe(2);
    });

    test('changed by another manager right before a change is signed, is taken first', async () => {
        const f = await family();
        await manages(f, f.bob);
        await f.alice.upgradeKeys(f.a);
        expect(await sharing(f.a, f, 'managers')).toMatchObject(landed);
        const { group } = f.b.ctx.api;
        let made = false;
        f.b.ctx.api.group = async (id) => {
            made ||= await takeLargerKey(f.a.ctx, id);
            return group(id);
        };
        expect((await sharing(f.b, f, 'everyone')).status).toBe('not-synced');
        expect(made).toBe(true);
        expect(await sharing(f.b, f, 'everyone')).toMatchObject(landed);
    });

    test('waits without a word while this browser can’t open it or read its settings', async () => {
        const f = await family();
        await f.alice.upgradeKeys(f.a);
        expect(await sharing(f.a, f, 'managers')).toMatchObject(landed);
        const { api, settings } = f.a.ctx;
        const keySeal = api.keySeal.bind(api);
        const read = settings.read.bind(settings);
        const post = vi.spyOn(api, 'postSuccession');
        api.keySeal = async (id) => {
            const seal = await keySeal(id);
            return { ...seal, envelope: seal.envelope.replace(/^.{8}/, 'AAAAAAAA') };
        };
        expect((await due(f.a, f.groupId)).done).toEqual([]);
        // Read for the sync a moment before, and not again right before it is made.
        api.keySeal = async (id) => {
            settings.read = async (options) => {
                if (options?.fresh) throw new Error('No answer.');
                return read(options);
            };
            return keySeal(id);
        };
        expect((await due(f.a, f.groupId)).done).toEqual([]);
        expect(post).not.toHaveBeenCalled();
        api.keySeal = keySeal;
        settings.read = read;
        expect((await due(f.a, f.groupId)).done).toEqual(['larger-key']);
    });

    test('refused by the server, rests before another is made', async () => {
        const f = await family();
        await f.alice.upgradeKeys(f.a);
        expect(await sharing(f.a, f, 'managers')).toMatchObject(landed);
        const post = vi
            .spyOn(f.a.ctx.api, 'postSuccession')
            .mockRejectedValueOnce(new GroupApiError('No.', 400, 'invalid', null));
        for (let check = 0; check < 3; check++)
            expect((await due(f.a, f.groupId)).done).toEqual([]);
        expect(post).toHaveBeenCalledTimes(1);
        const later = Date.now() + 31_000;
        f.a.ctx.now = () => new Date(later);
        expect((await due(f.a, f.groupId)).done).toEqual(['larger-key']);
    });

    test('made and not taken here, rests before another is made', async () => {
        const f = await family();
        await f.alice.upgradeKeys(f.a);
        expect(await sharing(f.a, f, 'managers')).toMatchObject(landed);
        const { rpc } = f.a.ctx;
        const made = vi.fn();
        f.a.ctx.rpc = (async (method: string, input: never) => {
            if (method !== 'groupLargerKey' || made.mock.calls.length > 0)
                return rpc(method as never, input);
            made();
            throw new Error('The family’s new key would not be taken.');
        }) as unknown as typeof rpc;
        expect((await due(f.a, f.groupId)).done).toEqual([]);
        expect((await due(f.a, f.groupId)).done).toEqual([]);
        expect(made).toHaveBeenCalledTimes(1);
        const later = Date.now() + 31_000;
        f.a.ctx.now = () => new Date(later);
        expect((await due(f.a, f.groupId)).done).toEqual(['larger-key']);
    });

    test('waits for a folder’s key change that is running', async () => {
        const f = await family();
        await f.alice.upgradeKeys(f.a);
        const a = await f.a.open(f.groupId);
        const { folder } = await a.client.listFolder(a.rootId);
        const [one] = await a.client.createFolderPath(folder, ['One']);
        await drive.startRotation(f.alice.userId, a.ws, one!.id);
        expect((await due(f.a, f.groupId)).done).not.toContain('larger-key');
        const at = await f.b.open(f.groupId);
        const { nodeId, targetEpoch } = at.state.view.rotation!;
        await at.client.walkRotation({ nodeId, targetEpoch });
        expect((await due(f.a, f.groupId)).done).toEqual(['larger-key']);
    });

    test('made by two devices at once, is one of theirs, which both go on with', async () => {
        const f = await family();
        await manages(f, f.bob);
        await f.alice.upgradeKeys(f.a);
        await f.bob.upgradeKeys(f.b);
        expect(await sharing(f.a, f, 'managers')).toMatchObject(landed);
        await synced(f.b, f.groupId);
        const made = await Promise.all([
            takeLargerKey(f.a.ctx, f.groupId),
            takeLargerKey(f.b.ctx, f.groupId),
        ]);
        expect(made.filter(Boolean)).toHaveLength(1);
        expect((await synced(f.a, f.groupId)).view.groupKeyVersion).toBe(2);
        expect(await sharing(f.b, f, 'everyone')).toMatchObject(landed);
        expect(await sharing(f.a, f, 'managers')).toMatchObject(landed);
    });
});

describe('a share out of a family folder', () => {
    test('is kept for somebody outside who upgraded, when the folder’s keys change', async () => {
        const f = await family();
        await f.alice.upgradeKeys(f.a);
        const a = await f.a.open(f.groupId);
        const { folder } = await a.client.listFolder(a.rootId);
        const [one] = await a.client.createFolderPath(folder, ['One']);
        const { userId, served } = f.carol;
        await a.client.share(one!, { userId, ...served }, 'viewer');
        const [had] = (await drive.listSharedWithMe(userId)).shares;
        const carol = await deviceOf(f.carol, []);
        await f.carol.upgradeKeys(carol);

        const { view } = await synced(f.a, f.groupId);
        const gone = await removeMember(f.a.ctx, f.groupId, {
            confirmed: activeEntry(view, f.mallory.userId)!,
            family: 'L',
        });
        expect(gone.status).toBe('removed');
        const at = await f.a.open(f.groupId);
        const run = at.state.view.rotation;
        if (run) await at.client.walkRotation({ nodeId: run.nodeId, targetEpoch: run.targetEpoch });
        const [has] = (await drive.listSharedWithMe(userId)).shares;
        expect(has!.node.keyEpoch).toBeGreaterThan(had!.node.keyEpoch);
        const { granter } = has!;
        await carol.call('driveOpenShare', {
            workspaceId: a.ws,
            nodeId: one!.id,
            keyEpoch: has!.node.keyEpoch,
            granterUserId: f.alice.userId,
            granterKeyVersion: granter.keyVersion,
            granterSigningPublicKey: granter.signingPublicKey,
            granterMlDsaPublicKey: granter.mlDsaPublicKey!,
            granteeUserId: userId,
            shareEnvelope: has!.shareEnvelope,
        });
    });
});
