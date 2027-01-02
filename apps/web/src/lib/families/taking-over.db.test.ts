import { afterAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { db } from '../../../../../packages/db/src/client';
import { closeDatabase, resetDatabase } from '../../../../../packages/db/test/helpers';
import * as groups from '@hushos/groups/server';
import { deviceOf, family, type Device, type Person } from '@/lib/families/db-testkit';
import { changeStandIn } from '@/lib/families/stand-in';
import { askSaid, takeOver, takeoverSaid } from '@/lib/families/taking-over';
import { takeoverDay } from '@/lib/families/takeover-time';
import { GroupApiError } from '@/lib/groups/api';
import { loadOutbox, resumeOutbox, stageChange } from '@/lib/groups/outbox';
import { closesFamily, failedSync } from '@/lib/groups/refused';
import { syncGroup } from '@/lib/groups/sync';

/* The stand-in taking a family over (docs/groups-design.md 3.7) on real devices against the real server. */
const serves = vi.hoisted(() => ({ identity: true, files: true }));
vi.mock('@hushos/env/identity-v3', () => ({ identityV3: serves }));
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
beforeEach(async () => {
    serves.identity = true;
    await resetDatabase();
});
afterAll(closeDatabase);

const LANDED = { status: 'sent', outcome: { status: 'landed' } };
const nameStandIn = async (by: Device, groupId: string, who: Person, replaces?: Person) =>
    expect(
        await changeStandIn(
            by.ctx,
            groupId,
            { kind: 'name', userId: who.userId, replaces: replaces?.userId ?? null },
            () => 'Someone',
        ),
    ).toMatchObject(LANDED);
/* Thirty days pass. */
const due = (groupId: string) =>
    db.$client.query(
        "update group_takeovers set began_at = began_at - interval '31 days', ready_at = ready_at - interval '31 days', reminded = 3 where group_id = $1",
        [groupId],
    );
/* Alice manages the family; Bob, its stand-in, asked for it 31 days ago, and Mallory is in it. */
async function walker() {
    const f = await family();
    await nameStandIn(f.a, f.groupId, f.bob);
    await f.b.ctx.api.askTakeover(f.groupId);
    await due(f.groupId);
    return { ...f, press: (on: Device = f.b) => takeOver(on.ctx, f.groupId, 'Lindqvist') };
}
const roles = async (device: Device, groupId: string, who: Person) => {
    const synced = await syncGroup(device.ctx, groupId);
    if (synced.status !== 'accepted') throw new Error(synced.status);
    return synced.view.members.find((at) => at.userId === who.userId)?.roles;
};
const kept = async (device: Device, groupId: string) =>
    (await loadOutbox(device.ctx, groupId)).entries.length;
/* What `device`'s take-overs say as they arrive; `happens` first, each once. */
const sending = (device: Device, ...happens: (() => Promise<unknown>)[]) => {
    const send = device.ctx.api.finishTakeover;
    return vi.spyOn(device.ctx.api, 'finishTakeover').mockImplementation(async (...call) => {
        await happens.shift()?.();
        return send(...call);
    });
};
const NONE = new GroupApiError('Unavailable.', 503, null, null);
const sealedTo = (call: { seals: { holderUserId: string }[] }) =>
    call.seals.map((seal) => seal.holderUserId).sort();

describe('kept without an answer', () => {
    test('goes out again for somebody who doesn’t manage, on a new page, and the app knows it manages', async () => {
        const f = await walker();
        const down = vi.spyOn(f.b.ctx.api, 'finishTakeover').mockRejectedValue(NONE);
        const pressed = await f.press();
        expect(takeoverSaid(pressed, 'Lindqvist')?.title).toBe('Saved on this device');
        const [, call] = down.mock.calls[0]!;
        // The page was closed; the next one has the same browser storage and a new worker.
        const next = await deviceOf(f.bob, []);
        const ended = vi.fn();
        Object.assign(next.ctx, { store: f.b.ctx.store, takeoverEnded: ended });
        const again = sending(next);
        await resumeOutbox(next.ctx);
        expect(again.mock.calls.map(([, body]) => body)).toEqual([call]);
        expect(ended).toHaveBeenCalledTimes(1);
        const [entry, outcome, manages] = ended.mock.calls[0]!;
        expect(manages).toBe(true);
        expect(entry.family).toBe('Lindqvist');
        expect(takeoverSaid(outcome, entry.family)?.title).toBe('You now manage Lindqvist');
        expect(outcome.sync.view.members).toContainEqual(
            expect.objectContaining({ userId: f.bob.userId, roles: ['members'] }),
        );
        expect(await kept(next, f.groupId)).toBe(0);
        // A manager's work, over the family's new key.
        expect(
            await stageChange(next.ctx, f.groupId, {
                kind: 'policies',
                policies: { sharing: 'off' },
            }),
        ).toMatchObject(LANDED);
    });

    test('that had landed is found so, and nothing new is signed', async () => {
        const f = await walker();
        const send = f.b.ctx.api.finishTakeover;
        vi.spyOn(f.b.ctx.api, 'finishTakeover').mockImplementation(async (...call) => {
            await send(...call);
            throw NONE;
        });
        expect(await f.press()).toMatchObject({ status: 'pending' });
        vi.restoreAllMocks();
        const again = sending(f.b);
        expect(await f.press()).toMatchObject({ status: 'manages' });
        expect(again).toHaveBeenCalledTimes(1);
        expect(await roles(f.a, f.groupId, f.bob)).toEqual(['members']);
    });

    test('that had landed is no word of who manages now: they were stopped from it since', async () => {
        for (const pressed of [false, true]) {
            await resetDatabase();
            const f = await walker();
            const ended = vi.fn();
            f.b.ctx.takeoverEnded = ended;
            const send = f.b.ctx.api.finishTakeover;
            vi.spyOn(f.b.ctx.api, 'finishTakeover').mockImplementation(async (...call) => {
                await send(...call);
                throw NONE;
            });
            expect(await f.press()).toMatchObject({ status: 'pending' });
            vi.restoreAllMocks();
            expect(
                await stageChange(f.a.ctx, f.groupId, {
                    kind: 'roles',
                    userId: f.bob.userId,
                    roles: [],
                }),
            ).toMatchObject(LANDED);
            if (pressed) {
                const end = await f.press();
                expect(takeoverSaid(end, 'Lindqvist')?.title).toBe(
                    'You’re not the stand-in any more.',
                );
                continue;
            }
            await resumeOutbox(f.b.ctx);
            expect(ended).toHaveBeenCalledExactlyOnceWith(
                expect.anything(),
                expect.objectContaining({ status: 'landed' }),
                false,
            );
        }
    });

    describe('that had landed, out of the family since', () => {
        /* Kept by the phone that sent it: it landed, and nobody heard. The server has them out of the family from here on. */
        async function out() {
            const f = await walker();
            const ended = vi.fn();
            const heard = vi.fn();
            const session = { now: 1 };
            Object.assign(f.b.ctx, { takeoverEnded: ended, heard, session: () => session.now });
            const send = f.b.ctx.api.finishTakeover;
            vi.spyOn(f.b.ctx.api, 'finishTakeover').mockImplementation(async (...call) => {
                await send(...call);
                throw NONE;
            });
            await f.press();
            vi.restoreAllMocks();
            const held = () => f.b.ctx.store.chain(f.bob.userId, f.groupId);
            expect(await held()).toBeTruthy();
            heard.mockClear();
            let locks = false;
            vi.spyOn(f.b.ctx.api, 'group').mockImplementation(async () => {
                if (locks) session.now = 2;
                throw new GroupApiError('No.', 404, 'not-member', null);
            });
            return { ...f, ended, heard, held, locksMeanwhile: () => (locks = true) };
        }

        test('it is let go of here', async () => {
            const f = await out();
            await resumeOutbox(f.b.ctx);
            expect(f.ended).toHaveBeenCalledExactlyOnceWith(
                expect.anything(),
                { status: 'wiped' },
                false,
            );
            expect(f.heard).toHaveBeenCalledWith(f.groupId, { status: 'wiped' });
            expect(await f.held()).toBeFalsy();
        });

        /* The browser was locked and opened by somebody else while it was asked: nothing of it is theirs to hear. */
        test('the next session hears nothing of it', async () => {
            const f = await out();
            f.locksMeanwhile();
            await resumeOutbox(f.b.ctx).catch(() => {});
            expect(f.heard).not.toHaveBeenCalled();
            expect(f.ended).not.toHaveBeenCalled();
        });

        /*
         * What the browser keeps of the family can't go yet, at its sync and at an opening. Fails if that is taken for
         * a family that goes on, or if the pages don't hear that it is over.
         */
        test('one that can’t be let go of yet is over all the same', async () => {
            for (const sync of [true, false]) {
                await resetDatabase();
                const f = await out();
                const { rpc } = f.b.ctx;
                f.b.ctx.guard.keep = async (_groupId, guard) => guard;
                f.b.ctx.rpc = (async (name: string, input: { guard: unknown }) =>
                    name === 'groupForget'
                        ? { forgotten: false, guard: input.guard, history: {}, unreadable: false }
                        : rpc(name as never, input as never)) as unknown as typeof rpc;
                if (sync)
                    expect(
                        await syncGroup(f.b.ctx, f.groupId).then(
                            ({ status }) => status,
                            (error: unknown) => closesFamily(failedSync(error)),
                        ),
                    ).toBe(true);
                else
                    expect([...(await resumeOutbox(f.b.ctx)).outcomes.values()]).toMatchObject([
                        { status: 'pending' },
                    ]);
                expect(await f.held()).toBeTruthy();
                expect(f.ended).toHaveBeenCalledExactlyOnceWith(
                    expect.anything(),
                    { status: 'wiped' },
                    false,
                );
            }
        });
    });

    test('is let go of once somebody who manages the family was here', async () => {
        const f = await walker();
        const ended = vi.fn();
        f.b.ctx.takeoverEnded = ended;
        vi.spyOn(f.b.ctx.api, 'finishTakeover').mockRejectedValue(NONE);
        await f.press();
        vi.restoreAllMocks();
        await f.a.ctx.api.stopTakeover(f.groupId);
        const again = sending(f.b);
        // Any check of the family sends it, and says how it ended.
        await syncGroup(f.b.ctx, f.groupId);
        await syncGroup(f.b.ctx, f.groupId);
        expect(again).toHaveBeenCalledTimes(1);
        const [[entry, outcome]] = ended.mock.calls as [[{ family: string }, never]];
        expect(ended).toHaveBeenCalledTimes(1);
        expect(takeoverSaid(outcome, entry.family)?.title).toBe('The takeover has ended.');
        expect(await roles(f.b, f.groupId, f.bob)).toEqual([]);
    });

    test('and pressed again: its own refusal is the answer, said once', async () => {
        const f = await walker();
        const ended = vi.fn();
        f.b.ctx.takeoverEnded = ended;
        vi.spyOn(f.b.ctx.api, 'finishTakeover').mockRejectedValue(NONE);
        await f.press();
        vi.restoreAllMocks();
        await f.a.ctx.api.stopTakeover(f.groupId);
        const again = sending(f.b);
        expect(await f.press()).toMatchObject({ status: 'refused', code: 'takeover-not-due' });
        expect(again).toHaveBeenCalledTimes(1);
        expect(ended).not.toHaveBeenCalled();
    });
});

describe('taking over', () => {
    test('everybody who manages the family holds its new key', async () => {
        const f = await walker();
        const sent = sending(f.b);
        expect(await f.press()).toMatchObject({ status: 'landed' });
        expect(sealedTo(sent.mock.calls[0]![1])).toEqual([f.alice.userId, f.bob.userId].sort());
        for (const device of [f.a, f.b])
            expect(
                await stageChange(device.ctx, f.groupId, {
                    kind: 'policies',
                    policies: { sharing: device === f.a ? 'off' : 'everyone' },
                }),
            ).toMatchObject(LANDED);
        // A page from before, pressed once more: it is so already, and nothing goes out.
        expect(await f.press()).toEqual({ status: 'manages' });
        expect(sent).toHaveBeenCalledTimes(1);
    });

    test('somebody who was replaced signs nothing, and nothing more when it happens on the way', async () => {
        const f = await walker();
        const sent = sending(f.b, () => nameStandIn(f.a, f.groupId, f.mallory, f.bob));
        const replaced = await f.press();
        expect(takeoverSaid(replaced, 'Lindqvist')?.title).toBe(
            'You’re not the stand-in any more.',
        );
        expect(sent).toHaveBeenCalledTimes(1);
        expect(await f.press()).toMatchObject({ status: 'refused', code: 'forbidden' });
        expect(sent).toHaveBeenCalledTimes(1);
        expect(await roles(f.a, f.groupId, f.bob)).toEqual([]);
    });

    test('a manager who names another, or removes the stand-in, ends what runs; another change of theirs doesn’t', async () => {
        for (const names of [true, false]) {
            await resetDatabase();
            const f = await walker();
            const runs = async () => (await f.a.ctx.api.group(f.groupId)).takeover?.userId;
            expect(
                await stageChange(f.a.ctx, f.groupId, {
                    kind: 'policies',
                    policies: { sharing: 'managers' },
                }),
            ).toMatchObject(LANDED);
            expect(await runs()).toBe(f.bob.userId);
            expect(
                await changeStandIn(
                    f.a.ctx,
                    f.groupId,
                    names
                        ? { kind: 'name', userId: f.mallory.userId, replaces: f.bob.userId }
                        : { kind: 'stop', userId: f.bob.userId },
                    () => 'Someone',
                ),
            ).toMatchObject(LANDED);
            expect(await runs()).toBeUndefined();
            expect(await f.press()).toMatchObject({ status: 'refused', code: 'forbidden' });
        }
    });

    test('goes over another change that came first', async () => {
        const f = await walker();
        // Alice's own change would end it: this one is of a page that was open all along.
        const sent = sending(f.b, () =>
            stageChange(f.a.ctx, f.groupId, { kind: 'policies', policies: { sharing: 'off' } }),
        );
        expect(await f.press()).toMatchObject({ status: 'landed' });
        expect(sent).toHaveBeenCalledTimes(2);
        expect(await syncGroup(f.a.ctx, f.groupId)).toMatchObject({
            view: { policies: { sharing: 'off', standIn: null } },
        });
    });

    test('a manager who leaves on the way gets no key', async () => {
        const f = await family();
        await stageChange(f.a.ctx, f.groupId, {
            kind: 'roles',
            userId: f.mallory.userId,
            roles: ['members'],
        });
        await nameStandIn(f.a, f.groupId, f.bob);
        await f.b.ctx.api.askTakeover(f.groupId);
        await due(f.groupId);
        const sent = sending(f.b, () => groups.leave(f.mallory.userId, f.groupId, {}));
        expect(await takeOver(f.b.ctx, f.groupId, 'Lindqvist')).toMatchObject({ status: 'landed' });
        const [first, second] = sent.mock.calls.map(([, call]) => sealedTo(call));
        expect(first).toContain(f.mallory.userId);
        expect(second).toEqual([f.alice.userId, f.bob.userId].sort());
    });

    test('with this account’s keys and a manager’s replaced since the list was made', async () => {
        const f = await walker();
        await f.bob.replaceKeys(await deviceOf(f.bob, []));
        await f.alice.replaceKeys(f.a);
        expect(await f.press()).toMatchObject({ status: 'landed' });
        for (const device of [f.b, f.a])
            expect(
                await stageChange(device.ctx, f.groupId, {
                    kind: 'policies',
                    policies: { sharing: device === f.b ? 'off' : 'everyone' },
                }),
            ).toMatchObject(LANDED);
    });

    test('before its time the day is said, as the server gives it', async () => {
        const f = await family();
        await nameStandIn(f.a, f.groupId, f.bob);
        const { readyAt } = await f.b.ctx.api.askTakeover(f.groupId);
        const early = await takeOver(f.b.ctx, f.groupId, 'Lindqvist');
        expect(takeoverSaid(early, 'Lindqvist')?.title).toBe(
            `You can take over from ${takeoverDay(readyAt)}.`,
        );
    });
});

test('what asking is refused with', async () => {
    const f = await family();
    await nameStandIn(f.a, f.groupId, f.bob);
    const refused = async (device: Device) =>
        askSaid(await device.ctx.api.askTakeover(f.groupId).catch((error) => error), 'Lindqvist');
    const { readyAt } = await f.b.ctx.api.askTakeover(f.groupId);
    await f.b.ctx.api.stopTakeover(f.groupId);
    expect((await refused(f.b)).title).toBe(
        `Someone asked recently. You can ask from ${takeoverDay(readyAt)}.`,
    );
    expect((await refused(f.m)).title).toBe('You’re not the stand-in any more.');
    serves.identity = false;
    expect((await refused(f.b)).title).toBe('This server doesn’t offer this yet.');
    expect(askSaid(NONE, 'Lindqvist')).toEqual({
        type: 'error',
        title: 'Couldn’t ask',
        description: 'Something went wrong. Try again in a moment.',
    });
});
