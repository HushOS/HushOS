import { afterAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { closeDatabase, resetDatabase } from '../../../../../packages/db/test/helpers';
import { deviceOf, family, type Device, type Person } from '@/lib/families/db-testkit';
import { changeStandIn, type StandInChange } from '@/lib/families/stand-in';
import { GroupApiError } from '@/lib/groups/api';
import { refusalCopy } from '@/lib/groups/copy';
import { stageChange } from '@/lib/groups/outbox';
import { syncGroup } from '@/lib/groups/sync';
import { pinOf } from '@/lib/groups/worker-testkit';

/* Naming a stand-in (docs/groups-design.md 3.7) on real devices against the real server. */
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

/* Alice manages the family with Mallory; Bob and Carol are in it. */
async function walker() {
    const f = await family();
    const { settings, version } = await f.a.ctx.settings.read();
    const contacts = { ...settings.contacts, [f.carol.userId]: await pinOf(f.carol) };
    await f.a.ctx.settings.write(version, { ...settings, contacts });
    await f.admit(f.carol);
    await manages(f.a, f.groupId, f.mallory);
    const names = new Map([
        [f.alice.userId, 'Alice'],
        [f.bob.userId, 'Bob'],
        [f.mallory.userId, 'Mallory'],
        [f.carol.userId, 'Carol'],
    ]);
    const change = (device: Device, to: StandInChange) =>
        changeStandIn(device.ctx, f.groupId, to, (id) => names.get(id)!);
    const name = (device: Device, who: Person, replaces: Person | null = null) =>
        change(device, { kind: 'name', userId: who.userId, replaces: replaces?.userId ?? null });
    const stop = (device: Device, who: Person) =>
        change(device, { kind: 'stop', userId: who.userId });
    return { ...f, name, stop };
}
const LANDED = { status: 'sent', outcome: { status: 'landed' } };
const manages = async (by: Device, groupId: string, who: Person) =>
    expect(
        await stageChange(by.ctx, groupId, {
            kind: 'roles',
            userId: who.userId,
            roles: ['members'],
        }),
    ).toMatchObject(LANDED);
const named = async (device: Device, groupId: string) => {
    const synced = await syncGroup(device.ctx, groupId);
    if (synced.status !== 'accepted') throw new Error(synced.status);
    return synced.view.policies.standIn;
};
/* Something happens at the server after `device` signed its list and before it arrives. */
const justBefore = (device: Device, happens: () => Promise<unknown>) => {
    const send = device.ctx.api.postRoster;
    return vi.spyOn(device.ctx.api, 'postRoster').mockImplementationOnce(async (...call) => {
        await happens();
        return send(...call);
    });
};

describe('naming a stand-in', () => {
    test('is on everybody’s list, is replaced by the next, and ends', async () => {
        const f = await walker();
        expect(await f.name(f.a, f.bob)).toMatchObject(LANDED);
        expect(await named(f.b, f.groupId)).toBe(f.bob.userId);
        expect(await f.name(f.m, f.carol, f.bob)).toMatchObject(LANDED);
        expect(await named(f.b, f.groupId)).toBe(f.carol.userId);
        expect(await f.stop(f.a, f.carol)).toMatchObject(LANDED);
        expect(await named(f.b, f.groupId)).toBeNull();
    });

    test('goes over another manager’s change that came first', async () => {
        const f = await walker();
        const sent = justBefore(f.a, () =>
            stageChange(f.m.ctx, f.groupId, { kind: 'policies', policies: { sharing: 'off' } }),
        );
        expect(await f.name(f.a, f.bob)).toMatchObject(LANDED);
        expect(sent).toHaveBeenCalledTimes(2);
        const synced = await syncGroup(f.b.ctx, f.groupId);
        expect(synced).toMatchObject({
            view: { policies: { sharing: 'off', standIn: f.bob.userId } },
        });
    });

    test('never replaces somebody the question didn’t name', async () => {
        const f = await walker();
        await f.name(f.m, f.carol);
        await expect(f.name(f.a, f.bob)).rejects.toThrow('Carol was just made the stand-in.');
        // The same while it is on its way.
        await f.stop(f.a, f.carol);
        justBefore(f.a, () => f.name(f.m, f.carol));
        await expect(f.name(f.a, f.bob)).rejects.toThrow('Carol was just made the stand-in.');
        expect(await named(f.b, f.groupId)).toBe(f.carol.userId);
    });

    test('ending it leaves somebody named since', async () => {
        const f = await walker();
        await f.name(f.a, f.bob);
        await f.name(f.m, f.carol, f.bob);
        expect(await f.stop(f.a, f.bob)).toMatchObject({ status: 'nothing' });
        expect(await named(f.b, f.groupId)).toBe(f.carol.userId);
    });

    test('not somebody who manages by now, nor somebody who was removed', async () => {
        const f = await walker();
        justBefore(f.a, () => manages(f.m, f.groupId, f.bob));
        await expect(f.name(f.a, f.bob)).rejects.toThrow('Bob manages the family now.');
        const gone = await deviceOf(f.dave, []);
        await expect(f.name(f.a, gone.who)).rejects.toThrow('isn’t in the family any more.');
        expect(await named(f.a, f.groupId)).toBeNull();
    });

    test('nothing leaves the device of somebody who doesn’t manage', async () => {
        const f = await walker();
        const sent = vi.spyOn(f.b.ctx.api, 'postRoster');
        await expect(f.name(f.b, f.carol)).rejects.toThrow(
            'Only someone who manages the family can change this.',
        );
        expect(sent).not.toHaveBeenCalled();
    });

    test('without an answer it is kept, and the same list goes again', async () => {
        const f = await walker();
        const posted = vi
            .spyOn(f.a.ctx.api, 'postRoster')
            .mockRejectedValue(new GroupApiError('Unavailable.', 503, null, null));
        expect(await f.name(f.a, f.bob)).toMatchObject({ outcome: { status: 'pending' } });
        const [, kept] = posted.mock.calls[0]!;
        posted.mockRestore();
        const again = vi.spyOn(f.a.ctx.api, 'postRoster');
        expect(await named(f.a, f.groupId)).toBe(f.bob.userId);
        expect(again.mock.calls.map(([, call]) => call)).toEqual([kept]);
    });

    test('before the switch nobody is named, and the words say why', async () => {
        const f = await walker();
        serves.identity = false;
        const staged = await f.name(f.a, f.bob);
        expect(staged).toMatchObject({ outcome: { status: 'refused', code: 'invalid' } });
        const { outcome } = staged as { outcome: { code: string; data: unknown } };
        expect(refusalCopy(outcome.code, outcome.data)).toBe('This server doesn’t offer this yet.');
        expect(await named(f.a, f.groupId)).toBeNull();
    });

    test('with the switch off again, whoever is named can be let go', async () => {
        const f = await walker();
        await f.name(f.a, f.bob);
        serves.identity = false;
        expect(await f.stop(f.a, f.bob)).toMatchObject(LANDED);
        expect(await named(f.b, f.groupId)).toBeNull();
    });
});
