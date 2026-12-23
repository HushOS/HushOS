import type { GroupView } from '@hushos/crypto';
import { db } from '@hushos/db';
import { workspaces } from '@hushos/db/schema';
import * as groups from '@hushos/groups/server';
import { afterAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { closeDatabase, resetDatabase } from '../../../../../packages/db/test/helpers';
import { deviceOf, family, type Device } from '@/lib/families/db-testkit';
import { GroupApiError } from '@/lib/groups/api';
import { stageChange } from '@/lib/groups/outbox';
import { continueFoldIn, continueRemovals, removeMember, runDue } from '@/lib/groups/removal';
import { syncGroup } from '@/lib/groups/sync';
import { pinOf } from '@/lib/groups/worker-testkit';

/* Read when the domain loads, as departure.db.test.ts sets them: nothing here leaves this machine. */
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
const FAMILY = 'Lindqvist';
const busy = (status = 503) => new GroupApiError('Unavailable.', status, null, null);

const entryOf = (view: GroupView, who: { userId: string }) =>
    view.members.find((member) => member.userId === who.userId)!;
const listed = async (device: Device, groupId: string) => {
    const synced = await syncGroup(device.ctx, groupId);
    if (synced.status !== 'accepted') throw new Error(synced.status);
    return synced;
};
const due = async (device: Device, groupId: string) =>
    runDue(device.ctx, groupId, { manager: true, areas: (await listed(device, groupId)).areas });
/* Bob's removal as the page showed it, pressed while the first question gets no answer. */
const keptRemoval = async (f: Family, who = f.bob, first = 'Bob') => {
    const { view } = await listed(f.a, f.groupId);
    vi.spyOn(f.a.ctx.api, 'removalPreview').mockRejectedValueOnce(busy());
    expect(
        await removeMember(f.a.ctx, f.groupId, {
            confirmed: entryOf(view, who),
            first,
            family: FAMILY,
        }),
    ).toMatchObject({ status: 'pending' });
};
const remove = (
    device: Device,
    groupId: string,
    view: GroupView,
    who: { userId: string },
    first = 'Bob',
) =>
    removeMember(device.ctx, groupId, {
        confirmed: entryOf(view, who),
        first,
        family: FAMILY,
    });
const pin = async (device: Device, who: Parameters<typeof pinOf>[0]) => {
    const { settings, version } = await device.ctx.settings.read();
    const contacts = { ...settings.contacts, [who.userId]: await pinOf(who) };
    await device.ctx.settings.write(version, { ...settings, contacts });
};
const ends = (device: Device) => {
    const said: string[] = [];
    device.ctx.removalEnded = (words) => void said.push(words);
    return said;
};

describe('a confirmed removal is finished before anything else', () => {
    test('new keys of whoever it is about wait for it, and nobody else’s do', async () => {
        const f = await family();
        const said = ends(f.a);
        await f.a.open(f.groupId);
        await keptRemoval(f);
        await f.bob.replaceKeys(f.b);
        await f.mallory.replaceKeys(f.m);
        expect((await due(f.a, f.groupId)).done).toEqual(['fold-in']);
        const { view } = await listed(f.a, f.groupId);
        expect([f.bob, f.mallory].map((who) => entryOf(view, who).keyVersion)).toEqual([1, 2]);
        expect(await continueRemovals(f.a.ctx, f.groupId, FAMILY)).toBe(true);
        expect(said).toEqual([`Bob is no longer in ${FAMILY}.`]);
        expect(entryOf((await listed(f.a, f.groupId)).view, f.bob).status).toBe('left');
    });

    test('a departure waits as well, and goes on the removal’s own list', async () => {
        const f = await family();
        const said = ends(f.a);
        await f.a.open(f.groupId);
        await keptRemoval(f);
        await f.bob.replaceKeys(f.b);
        await groups.leave(f.mallory.userId, f.groupId);
        expect((await due(f.a, f.groupId)).done).toEqual([]);
        await continueRemovals(f.a.ctx, f.groupId, FAMILY);
        expect(said).toEqual([`Bob is no longer in ${FAMILY}.`]);
        const { view } = await listed(f.a, f.groupId);
        expect([f.bob, f.mallory].map((who) => entryOf(view, who).status)).toEqual([
            'left',
            'left',
        ]);
    });

    test('of two, whoever has new keys goes first', async () => {
        const f = await family();
        const said = ends(f.a);
        await f.a.open(f.groupId);
        await keptRemoval(f, f.mallory, 'Mallory');
        await keptRemoval(f);
        await f.bob.replaceKeys(f.b);
        // Pressed again, the other one waits: a list without only her would take Bob's keys in.
        const { view } = await listed(f.a, f.groupId);
        expect(await remove(f.a, f.groupId, view, f.mallory, 'Mallory')).toMatchObject({
            status: 'pending',
        });
        await continueRemovals(f.a.ctx, f.groupId, FAMILY);
        expect(said).toEqual([
            `Bob is no longer in ${FAMILY}.`,
            `Mallory is no longer in ${FAMILY}.`,
        ]);
    });

    test('one pressed where a departure waits for somebody else’s new keys goes on later', async () => {
        const f = await family();
        const said = ends(f.a);
        await pin(f.a, f.carol);
        await f.admit(f.carol);
        await f.a.open(f.groupId);
        await keptRemoval(f);
        await f.bob.replaceKeys(f.b);
        await groups.leave(f.mallory.userId, f.groupId);
        const { view } = await listed(f.a, f.groupId);
        expect(await remove(f.a, f.groupId, view, f.carol, 'Carol')).toMatchObject({
            status: 'pending',
        });
        await continueRemovals(f.a.ctx, f.groupId, FAMILY);
        expect(said).toEqual([
            `Bob is no longer in ${FAMILY}.`,
            `Carol is no longer in ${FAMILY}.`,
        ]);
    });

    test('a folder owed new keys waits for it, and gets them with it', async () => {
        const f = await family();
        const said = ends(f.a);
        await f.a.open(f.groupId);
        await keptRemoval(f);
        await f.bob.replaceKeys(f.b);
        await db.update(workspaces).set({ rotationDueAt: new Date() });
        expect((await f.a.ctx.api.group(f.groupId)).due?.rotations).toHaveLength(1);
        expect((await due(f.a, f.groupId)).done).toEqual([]);
        await continueRemovals(f.a.ctx, f.groupId, FAMILY);
        expect(said).toEqual([`Bob is no longer in ${FAMILY}.`]);
        expect((await f.a.ctx.api.group(f.groupId)).due?.rotations ?? []).toEqual([]);
    });

    test('one confirmed while this account’s own keys are read for a list goes before it', async () => {
        const f = await family();
        await f.a.open(f.groupId);
        await f.alice.replaceKeys(f.a);
        await f.bob.replaceKeys(f.b);
        const { view } = await listed(f.a, f.groupId);
        const { ctx } = f.a;
        const opened = ctx.openIdentity.bind(ctx);
        let removal: ReturnType<typeof remove> | undefined;
        vi.spyOn(ctx, 'openIdentity').mockImplementation(async () => {
            removal ??= remove(f.a, f.groupId, view, f.bob);
            await vi.waitFor(async () =>
                expect(await ctx.store.removals(ctx.userId, f.groupId)).toHaveLength(1),
            );
            return opened();
        });
        expect((await due(f.a, f.groupId)).done).toEqual([]);
        expect(await removal).toEqual({ status: 'removed' });
    });

    test('nor is a list sent that was being signed when it was confirmed', async () => {
        const f = await family();
        await f.a.open(f.groupId);
        await f.bob.replaceKeys(f.b);
        const { view } = await listed(f.a, f.groupId);
        const { ctx } = f.a;
        const rpc = ctx.rpc;
        let removal: ReturnType<typeof remove> | undefined;
        ctx.rpc = async (operation, input) => {
            const answer = await rpc(operation, input);
            if (operation === 'groupStage' && !removal) {
                removal = remove(f.a, f.groupId, view, f.bob);
                await vi.waitFor(async () =>
                    expect(await ctx.store.removals(ctx.userId, f.groupId)).toHaveLength(1),
                );
            }
            return answer;
        };
        const taken = vi.spyOn(ctx.api, 'postRoster');
        expect((await due(f.a, f.groupId)).done).toEqual([]);
        expect(await removal).toEqual({ status: 'removed' });
        expect(taken).not.toHaveBeenCalled();
    });

    test('of two with new keys, one that lapsed makes way for the other', async () => {
        const f = await family();
        const said = ends(f.a);
        await f.a.open(f.groupId);
        await keptRemoval(f, f.mallory, 'Mallory');
        const { ctx } = f.a;
        const [lapsed] = await ctx.store.removals(ctx.userId, f.groupId);
        const later = Date.now() + 3 * 24 * 60 * 60_000 + 60_000;
        vi.spyOn(ctx, 'now').mockImplementation(() => new Date(later));
        await keptRemoval(f);
        await f.bob.replaceKeys(f.b);
        await f.mallory.replaceKeys(f.m);
        // The browser's store gives them in no order that means anything: the lapsed one last.
        const removals = ctx.store.removals.bind(ctx.store);
        vi.spyOn(ctx.store, 'removals').mockImplementation(async (...asked) =>
            (await removals(...asked)).sort(
                (a, b) => Number(a.id === lapsed!.id) - Number(b.id === lapsed!.id),
            ),
        );
        await continueRemovals(ctx, f.groupId, FAMILY);
        expect(said).toEqual([
            `Mallory wasn’t removed from ${FAMILY}. Remove them again if you still want to.`,
            `Bob is no longer in ${FAMILY}.`,
        ]);
    });

    test('two that both have new keys can be removed again after they lapsed', async () => {
        const f = await family();
        const said = ends(f.a);
        await f.a.open(f.groupId);
        await keptRemoval(f, f.mallory, 'Mallory');
        await keptRemoval(f);
        await f.bob.replaceKeys(f.b);
        await f.mallory.replaceKeys(f.m);
        // Each waits for the other.
        expect(await continueRemovals(f.a.ctx, f.groupId, FAMILY)).toBe(false);
        const later = Date.now() + 3 * 24 * 60 * 60_000 + 60_000;
        vi.spyOn(f.a.ctx, 'now').mockImplementation(() => new Date(later));
        await continueRemovals(f.a.ctx, f.groupId, FAMILY);
        expect(said).toHaveLength(2);
        for (const [who, first] of [
            [f.mallory, 'Mallory'],
            [f.bob, 'Bob'],
        ] as const) {
            const { view } = await listed(f.a, f.groupId);
            expect(await remove(f.a, f.groupId, view, who, first)).toEqual({ status: 'removed' });
        }
    });

    test('keys replaced while a departure is marked first go with the removal, on one list', async () => {
        const f = await family();
        const { synced } = await f.a.open(f.groupId);
        await groups.leave(f.mallory.userId, f.groupId);
        const rotations = f.a.ctx.rotations!;
        const read = rotations.read.bind(rotations);
        vi.spyOn(rotations, 'read').mockImplementationOnce(async (...asked) => {
            await f.bob.replaceKeys(f.b);
            return read(...asked);
        });
        const marked = vi.spyOn(f.a.ctx.api, 'postRoster');
        expect(await remove(f.a, f.groupId, synced.view, f.bob)).toEqual({ status: 'removed' });
        expect(marked).not.toHaveBeenCalled();
        const { view } = await listed(f.a, f.groupId);
        expect(entryOf(view, f.mallory).status).toBe('left');
    });

    test('somebody else’s removal and a departure wait for it too, and so does Continue', async () => {
        const f = await family();
        await pin(f.a, f.carol);
        await f.admit(f.carol);
        await f.a.open(f.groupId);
        await keptRemoval(f);
        await f.bob.replaceKeys(f.b);
        await groups.leave(f.mallory.userId, f.groupId);
        const sent = [vi.spyOn(f.a.ctx.api, 'postRoster'), vi.spyOn(f.a.ctx.api, 'removeMember')];
        const { view } = await listed(f.a, f.groupId);
        await pin(f.a, await f.carol.startOver());
        await expect(continueFoldIn(f.a.ctx, f.groupId, [f.carol.userId])).rejects.toThrow(
            'Removing Bob isn’t finished. Reload, then try again.',
        );
        expect(await remove(f.a, f.groupId, view, f.carol, 'Carol')).toMatchObject({
            status: 'pending',
        });
        for (const call of sent) expect(call).not.toHaveBeenCalled();
    });
});

describe('a confirmed removal goes on until it ended', () => {
    /* The family opened once more: what goes on by itself, then whatever is due. */
    const opensAgain = async (f: Family) => {
        await continueRemovals(f.a.ctx, f.groupId, FAMILY);
        await due(f.a, f.groupId);
    };
    const signedOnce = (sent: {
        mock: { calls: Parameters<Device['ctx']['api']['postRoster']>[] };
    }) => new Set(sent.mock.calls.map(([, call]) => call.roster.statement)).size === 1;
    const managed = async () => {
        const f = await family();
        await f.a.open(f.groupId);
        await stageChange(f.a.ctx, f.groupId, {
            kind: 'roles',
            userId: f.bob.userId,
            roles: ['members'],
        });
        return f;
    };
    const demoteAndRemove = async (f: Family) =>
        removeMember(f.a.ctx, f.groupId, {
            confirmed: entryOf((await listed(f.a, f.groupId)).view, f.bob),
            first: 'Bob',
            family: FAMILY,
            demoteFirst: true,
        });

    test('a manager is stopped managing first by somebody whose own keys are new', async () => {
        const f = await managed();
        await f.alice.replaceKeys(f.a);
        expect(await demoteAndRemove(f)).toEqual({ status: 'removed' });
        const { view } = await listed(f.a, f.groupId);
        expect(entryOf(view, f.alice).keyVersion).toBe(2);
    });

    test('and goes on later where taking those in got no answer', async () => {
        const f = await managed();
        const said = ends(f.a);
        await f.alice.replaceKeys(f.a);
        const unanswered = vi.spyOn(f.a.ctx.api, 'postRoster').mockRejectedValue(busy());
        expect(await demoteAndRemove(f)).toMatchObject({ status: 'pending' });
        // However often it is tried, the one call signed for it is the one sent.
        const { ctx } = f.a;
        await f.mallory.replaceKeys(f.m);
        for (let at = 0; at < 2; at++) await opensAgain(f);
        expect(await ctx.store.outbox(ctx.userId, f.groupId)).toHaveLength(1);
        expect(signedOnce(unanswered)).toBe(true);
        unanswered.mockRestore();
        await continueRemovals(ctx, f.groupId, FAMILY);
        expect(said).toEqual([`Bob is no longer in ${FAMILY}.`]);
    });

    test('and ends where the server refuses them for good', async () => {
        const f = await managed();
        const said = ends(f.a);
        await f.alice.replaceKeys(f.a);
        const no = new GroupApiError('No.', 403, 'forbidden', null);
        const refused = vi.spyOn(f.a.ctx.api, 'postRoster').mockRejectedValue(no);
        expect(await demoteAndRemove(f)).toMatchObject({ status: 'failed' });
        expect(await f.a.ctx.store.removals(f.a.ctx.userId, f.groupId)).toEqual([]);
        refused.mockRejectedValue(busy());
        expect(await demoteAndRemove(f)).toMatchObject({ status: 'pending' });
        refused.mockRejectedValue(no);
        await syncGroup(f.a.ctx, f.groupId);
        expect(said).toEqual([`Bob wasn’t removed from ${FAMILY}.`]);
        expect(await continueRemovals(f.a.ctx, f.groupId, FAMILY)).toBe(false);
    });

    test('only this account’s own new keys go on the list before it', async () => {
        const f = await managed();
        await f.alice.replaceKeys(f.a);
        await f.bob.replaceKeys(f.b);
        const taken = vi.spyOn(f.a.ctx.api, 'postRoster');
        expect(await demoteAndRemove(f)).toEqual({ status: 'removed' });
        expect(taken).toHaveBeenCalledTimes(1);
        const { view } = await listed(f.a, f.groupId);
        expect([f.alice, f.bob].map((who) => entryOf(view, who).keyVersion)).toEqual([2, 1]);
    });

    test('one of somebody changed since makes way for the other', async () => {
        const f = await family();
        const said = ends(f.a);
        await f.a.open(f.groupId);
        await keptRemoval(f, f.mallory, 'Mallory');
        const { ctx } = f.a;
        const [changed] = await ctx.store.removals(ctx.userId, f.groupId);
        await keptRemoval(f);
        await stageChange(ctx, f.groupId, {
            kind: 'roles',
            userId: f.mallory.userId,
            roles: ['billing'],
        });
        await f.bob.replaceKeys(f.b);
        await f.mallory.replaceKeys(f.m);
        // The browser's store gives them in no order that means anything: the changed one last.
        const removals = ctx.store.removals.bind(ctx.store);
        vi.spyOn(ctx.store, 'removals').mockImplementation(async (...asked) =>
            (await removals(...asked)).sort(
                (a, b) => Number(a.id === changed!.id) - Number(b.id === changed!.id),
            ),
        );
        await continueRemovals(ctx, f.groupId, FAMILY);
        expect(said).toEqual([
            `Mallory wasn’t removed from ${FAMILY}. Remove them again if you still want to.`,
            `Bob is no longer in ${FAMILY}.`,
        ]);
        expect(entryOf((await listed(f.a, f.groupId)).view, f.mallory).status).toBe('active');
    });

    test('whoever leaves by themselves while it waits is out, and said to be', async () => {
        const f = await family();
        const said = ends(f.a);
        await f.a.open(f.groupId);
        await keptRemoval(f);
        await groups.leave(f.bob.userId, f.groupId);
        await continueRemovals(f.a.ctx, f.groupId, FAMILY);
        expect(said).toEqual([`Bob is no longer in ${FAMILY}.`]);
        expect(entryOf((await listed(f.a, f.groupId)).view, f.bob).status).toBe('left');
    });

    test('and is said to be once, where the list marking that got no answer', async () => {
        const f = await family();
        const said = ends(f.a);
        await f.a.open(f.groupId);
        await keptRemoval(f);
        await groups.leave(f.bob.userId, f.groupId);
        const unanswered = vi.spyOn(f.a.ctx.api, 'postRoster').mockRejectedValue(busy());
        for (let at = 0; at < 2; at++) await opensAgain(f);
        expect(said).toEqual([]);
        expect(signedOnce(unanswered)).toBe(true);
        unanswered.mockRestore();
        await syncGroup(f.a.ctx, f.groupId);
        await continueRemovals(f.a.ctx, f.groupId, FAMILY);
        expect(said).toEqual([`Bob is no longer in ${FAMILY}.`]);
    });

    test('nor is a folder’s own key change signed beside its call', async () => {
        const f = await family();
        const said = ends(f.a);
        const { synced } = await f.a.open(f.groupId);
        const unanswered = vi.spyOn(f.a.ctx.api, 'removeMember').mockRejectedValue(busy());
        expect(await remove(f.a, f.groupId, synced.view, f.bob)).toMatchObject({
            status: 'pending',
        });
        await db.update(workspaces).set({ rotationDueAt: new Date() });
        const changed = vi.spyOn(f.a.ctx.api, 'rotateArea');
        await opensAgain(f);
        expect(changed).not.toHaveBeenCalled();
        unanswered.mockRestore();
        await opensAgain(f);
        expect(said).toEqual([`Bob is no longer in ${FAMILY}.`]);
    });

    test('one who leaves right before their changes are paused is marked at the next look', async () => {
        const f = await family();
        const { synced } = await f.a.open(f.groupId);
        vi.spyOn(f.a.ctx.api, 'removalPreview').mockImplementationOnce(async () => {
            await groups.leave(f.bob.userId, f.groupId);
            return { plans: [] };
        });
        expect(await remove(f.a, f.groupId, synced.view, f.bob)).toMatchObject({
            status: 'pending',
        });
        expect(await continueRemovals(f.a.ctx, f.groupId, FAMILY)).toBe(true);
        expect(entryOf((await listed(f.a, f.groupId)).view, f.bob).status).toBe('left');
    });
});

describe('a member’s keys come from one answer', () => {
    test('keys replaced once more while somebody is removed are the ones taken', async () => {
        const f = await family();
        await f.a.open(f.groupId);
        await f.mallory.replaceKeys(f.m);
        const { view } = await listed(f.a, f.groupId);
        // Between the look at who has new keys and the call that takes them.
        const rotations = f.a.ctx.rotations!;
        const read = rotations.read.bind(rotations);
        vi.spyOn(rotations, 'read').mockImplementationOnce(async (...asked) => {
            await f.mallory.replaceKeys(f.m);
            return read(...asked);
        });
        expect(await remove(f.a, f.groupId, view, f.bob)).toEqual({ status: 'removed' });
        expect(entryOf((await listed(f.a, f.groupId)).view, f.mallory).keyVersion).toBe(3);
    });

    test.each([408, 429, 503])('a %i about one’s own keys keeps the removal', async (status) => {
        const f = await family();
        const { synced } = await f.a.open(f.groupId);
        await f.alice.replaceKeys(f.a);
        const identities = vi.spyOn(f.a.ctx, 'identities').mockRejectedValueOnce(busy(status));
        expect(await remove(f.a, f.groupId, synced.view, f.bob)).toMatchObject({
            status: 'pending',
        });
        expect(identities).toHaveBeenCalled();
        expect(await continueRemovals(f.a.ctx, f.groupId, FAMILY)).toBe(true);
    });
});

describe('a member list is judged by this account’s newest keys', () => {
    /* A second device of Alice's, open since before her keys were replaced on the first. */
    const opened = async () => {
        const f = await family();
        await f.a.open(f.groupId);
        const other = await deviceOf(f.alice, [f.bob, f.mallory]);
        await other.open(f.groupId);
        return { ...f, other };
    };

    test('a list that names them is right here too, and stays so', async () => {
        const f = await opened();
        await f.alice.replaceKeys(f.a);
        expect((await due(f.a, f.groupId)).done).toContain('fold-in');
        const { view } = await listed(f.other, f.groupId);
        expect(entryOf(view, f.alice).keyVersion).toBe(2);
        expect(view.ownEntryWrongAt).toEqual([]);
        await stageChange(f.a.ctx, f.groupId, {
            kind: 'policies',
            policies: { sharing: 'managers' },
        });
        expect((await listed(f.other, f.groupId)).view.ownEntryWrongAt).toEqual([]);
    });

    test('keys replaced again between two answers keep a removal for the next look', async () => {
        const f = await opened();
        await f.alice.replaceKeys(f.a);
        const { view } = await listed(f.other, f.groupId);
        const open = f.other.ctx.openIdentity.bind(f.other.ctx);
        vi.spyOn(f.other.ctx, 'openIdentity').mockImplementationOnce(async () => {
            await f.alice.replaceKeys(f.a);
            return open();
        });
        expect(await remove(f.other, f.groupId, view, f.bob)).toMatchObject({ status: 'pending' });
        expect(await continueRemovals(f.other.ctx, f.groupId, FAMILY)).toBe(true);
        const after = (await listed(f.other, f.groupId)).view;
        expect(entryOf(after, f.bob).status).toBe('left');
        expect(entryOf(after, f.alice).keyVersion).toBe(3);
    });

    test('a device open since before removes somebody under them', async () => {
        const f = await opened();
        await f.alice.replaceKeys(f.a);
        const { view } = await listed(f.other, f.groupId);
        expect(await remove(f.other, f.groupId, view, f.bob)).toEqual({ status: 'removed' });
        expect(entryOf((await listed(f.other, f.groupId)).view, f.alice).keyVersion).toBe(2);
    });
});
