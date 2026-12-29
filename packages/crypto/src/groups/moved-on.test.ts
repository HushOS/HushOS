import { afterEach, expect, test, vi } from 'vitest';
import { NOT_THIS_ACCOUNT } from '../protocol';
import { ACCOUNT_KEY, rotationInput } from './removal-calls-testkit';
import { family, session } from './roster-calls-testkit';
import { acceptedOf, history, pattern, person, personOf, userIdOf } from './group-testkit';
import { sealGroupKey } from './groups';
import { encode } from '../primitives/keys';
import { browser } from './takeover-testkit';

/*
 * A manager's browser makes a call for the family while its list or its key moves on, or the account
 * is locked: made for what isn't there any more, so nothing is given back. The stand-in's own call is
 * in takeover-fixtures.test.ts.
 */
const FOLLOWING = 'does not follow the family’s member list';
type Session = Awaited<ReturnType<typeof session>>;

afterEach(() => {
    vi.restoreAllMocks();
});

/* `now` once the call to come has sealed its first key. */
const sealing = (call: Session, now: () => Promise<void>) => call.during(now);
/* `now` while the call to come works out a join code, the last thing an admission does. */
function joinCode(_call: Session, now: () => Promise<void>) {
    const digest = crypto.subtle.digest.bind(crypto.subtle);
    const spy = vi.spyOn(crypto.subtle, 'digest').mockImplementation(async (algorithm, data) => {
        if (Buffer.from(data as Uint8Array).includes('hushos/group/join-code/v1')) {
            spy.mockRestore();
            await now();
        }
        return digest(algorithm, data);
    });
}

/* `make`, prepared first, while each of these happens. The family is as it was before for each. */
async function whileItMoves(
    prepare: (call: Session) => Promise<() => Promise<unknown>>,
    at: typeof sealing = sealing,
) {
    const f = await family();
    const [one] = f.p;
    const rosters = [...f.h.rosters];
    const nextList = await f.h.roster(one!, f.h.statements.at(-1)!.members, 1, []);
    f.h.rosters.pop();
    f.h.statements.pop();
    const nextKey = await f.h.succession(one!);
    f.h.successions.pop();
    f.h.keys.pop();
    const during = async (happens: (call: Session) => unknown) => {
        const call = await session(1, { seed: true, area: true, accountKeyVersion: ACCOUNT_KEY });
        const make = await prepare(call);
        let happened = false;
        at(call, async () => {
            await happens(call);
            happened = true;
        });
        const made = await make().then(
            () => 'made',
            (error: Error) => error.message,
        );
        expect(happened).toBe(true);
        return made;
    };
    // Read again meanwhile, and nothing new.
    expect(await during((call) => call.sync(rosters))).toBe('made');
    expect(await during((call) => call.sync([...rosters, nextList]))).toContain(FOLLOWING);
    // Its key replaced alone, and its list as it was.
    expect(await during((call) => call.sync(rosters, [nextKey]))).toContain(FOLLOWING);
    // Unlocked again with the same family: still not the session it was asked in.
    const locked = await during((call) => {
        call.forget();
        return call.sync(rosters);
    });
    expect(locked).toBe(NOT_THIS_ACCOUNT);
}

const kemsOf = async () =>
    Object.fromEntries((await family()).p.map((p) => [p.userId, p.served.kemPublicKey]));

test('a change of the list', async () => {
    const f = await family();
    const kems = await kemsOf();
    await whileItMoves(
        async (call) => () =>
            call('groupStage', {
                groupId: f.groupId,
                expectedRevision: 7,
                op: { kind: 'roles', userId: f.p[1]!.userId, roles: ['members'] },
                kems,
            }),
    );
});

test('letting somebody in, until its join code is worked out', async () => {
    const f = await family();
    const { userId, served } = f.p[3]!;
    await whileItMoves(
        async (call) => () =>
            call('groupStage', {
                groupId: f.groupId,
                expectedRevision: 7,
                op: { kind: 'admit', userId, served, roles: [] },
                kems: {},
            }),
        joinCode,
    );
});

test('the family’s key sealed again to somebody who manages it', async () => {
    const f = await family();
    const { userId, served } = f.p[2]!;
    const holders = [{ userId, kemPublicKey: served.kemPublicKey }];
    await whileItMoves(async (call) => () => call('groupReseal', { groupId: f.groupId, holders }));
});

test('a kept change whose folder is read again', async () => {
    const f = await family();
    const kems = await kemsOf();
    const rotation = await rotationInput(0);
    await whileItMoves(async (call) => {
        const staged = await call('groupStage', {
            groupId: f.groupId,
            expectedRevision: 7,
            op: { kind: 'rotate', rotation },
            kems,
        });
        if (staged.outboxId === null) throw new Error('nothing staged');
        return () =>
            call('groupRestage', {
                groupId: f.groupId,
                stagedEnvelope: staged.stagedEnvelope,
                body: staged.body,
                rebuild: { rotations: [rotation], writers: [] },
            });
    });
});

test('folder keys somebody is owed', async () => {
    const f = await family();
    const two = f.p[1]!;
    const missing = [
        {
            workspaceId: f.areas[0]!.workspaceId,
            userId: two.userId,
            kemPublicKey: two.served.kemPublicKey,
        },
    ];
    await whileItMoves(async (call) => () => call('groupGrants', { groupId: f.groupId, missing }));
});

test('a larger key for the family', async () => {
    const seeds = {
        encryption: pattern(32, 201),
        signing: pattern(32, 202),
        mlDsa: pattern(32, 203),
        kem: pattern(64, 204),
    };
    const one = await personOf(1, userIdOf(1), 1, 3, seeds);
    const two = await person(2);
    const all = [one.entry(['billing', 'members']), two.entry([])];
    const during = async (change: 'none' | 'list' | 'key' | 'lock') => {
        const h = await history('family', { format: 3 });
        await h.roster(one, all);
        const device = await browser(h, one, [one, two]);
        const chain = await acceptedOf(h, [one, two]);
        const seal = {
            groupId: h.groupId,
            groupKeyVersion: 1,
            holderUserId: one.userId,
            holderKeyVersion: 1,
            sealerUserId: one.userId,
            rosterVersion: 1,
            rosterDigest: chain.rosterDigest,
        };
        const envelope = await sealGroupKey(pattern(64, 91), seal, {
            chain,
            holderKemPublicKey: one.kemPublicKey,
            sealer: one.signer,
        });
        const open = { groupId: h.groupId, seal: { ...seal, envelope: encode(envelope) } };
        await device.call('groupOpenSeal', {
            ...open,
            sealerMlDsaPublicKey: one.served.mlDsaPublicKey,
        });
        let happened = false;
        const made = await device.during(
            async () => {
                if (change === 'list') await h.roster(one, all);
                if (change === 'key') await h.succession(one);
                if (change === 'lock') device.forget();
                await device.sync();
                happened = true;
            },
            () => device.call('groupLargerKey', { groupId: h.groupId, kems: {} }),
        );
        expect(happened).toBe(true);
        return made;
    };
    expect(await during('none')).toMatchObject({ seals: [{ holderUserId: one.userId }] });
    // The family's next check looks whether one is still due.
    expect(await during('list')).toBeNull();
    expect(await during('key')).toBeNull();
    await expect(during('lock')).rejects.toThrow(NOT_THIS_ACCOUNT);
});
