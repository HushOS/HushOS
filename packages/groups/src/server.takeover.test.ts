import { and, eq, sql } from 'drizzle-orm';
import { Client } from 'pg';
import { afterAll, afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { acceptStoredChain } from '@hushos/crypto/group-trust/server';
import { rosterDigest, signGroupTakeover, type GroupRole } from '@hushos/crypto/groups';
import { authRepository, groupsRepository } from '@hushos/db';
import { createAreaLedger } from '../../crypto/src/groups/area-ledger';
import { acceptedOf, groupKeyAt, type Person } from '../../crypto/src/groups/group-testkit';
import { pinAfter } from '../../crypto/src/groups/group-trust';
import {
    createGroupSession,
    type GroupHost,
    type GroupMessage,
    type GroupResults,
    type ListedSigner,
} from '../../crypto/src/groups/session-groups';
import { db } from '../../db/src/client';
import {
    accountIdentities,
    groupHolds,
    groupKeySuccessions,
    groupRosters,
    groupTakeovers,
    users,
} from '../../db/src/schema';
import { registered, signedIn } from '../../db/test/accounts';
import { closeDatabase, resetDatabase } from '../../db/test/helpers';
import {
    accepted,
    admitted,
    b64,
    entries,
    family,
    forgedRoster,
    grantWire,
    head,
    lockWaiters,
    member,
    nextRoster,
    rotationWire,
    sealWire,
    succeedIdentity,
    upgradeIdentity,
    wire,
    withEntry,
    type Family,
    type Member,
} from '../test/kit';
import * as groups from './server';

/*
 * A family's stand-in taking over (docs/groups-design.md 3.7), on a real database, every list and
 * statement signed by the real crypto core. What must hold: only the person the newest list names, only
 * after the 30 days, only what the statement and its list say, and any end leaves nothing to finish.
 */
const open = vi.hoisted(() => ({ identity: true }));
vi.mock('@hushos/env/identity-v3', () => ({ identityV3: open }));
beforeEach(resetDatabase);
afterEach(() => {
    open.identity = true;
});
afterAll(closeDatabase);

const HOUR = 3_600_000;
const DAYS_30 = 720 * HOUR;
const MANAGES: GroupRole[] = ['members'];

async function refusal(promise: Promise<unknown>) {
    try {
        await promise;
    } catch (error) {
        if (!(error instanceof groups.GroupError)) throw error;
        const data = error.data as { reason?: string; readyAt?: string | null } | undefined;
        return {
            code: error.code,
            ...(data?.reason === undefined ? {} : { reason: data.reason }),
            ...(data?.readyAt === undefined ? {} : { readyAt: data.readyAt }),
        };
    }
    throw new Error('Expected a refusal.');
}

/* The next list, naming `value`, signed by `by` and posted by them. */
async function naming(fam: Family, value: string, by: Member = fam.organizer) {
    fam.h.format = 3;
    fam.h.policies = [{ name: 'standIn', value }];
    const { call } = await nextRoster(fam, by, entries(fam.h));
    return groups.postRoster(by.userId, fam.groupId, call);
}
const undoList = (fam: Family) => {
    fam.h.rosters.pop();
    fam.h.statements.pop();
};
/* Walker: Maya manages it, and her newest list names Sam. */
async function walker(sam?: Member) {
    const fam = await family();
    const standIn = sam ?? (await member());
    await admitted(fam, standIn);
    await naming(fam, standIn.userId);
    return { fam, maya: fam.organizer, sam: standIn };
}
const ask = (fam: Family, who: Member) => groups.askTakeover(who.userId, fam.groupId);
const stop = (fam: Family, who: Member) => groups.stopTakeover(who.userId, fam.groupId);
const row = async (fam: Family) =>
    (await db.select().from(groupTakeovers).where(eq(groupTakeovers.groupId, fam.groupId)))[0];
const runs = async (fam: Family) => Boolean((await row(fam))?.standInUserId);
/* Time passes: the row's 30 days end `seconds` from now. */
const endsIn = (fam: Family, seconds: number) =>
    db
        .update(groupTakeovers)
        .set({
            beganAt: sql`now() + make_interval(secs => ${seconds}, hours => -720)`,
            readyAt: sql`now() + make_interval(secs => ${seconds})`,
        })
        .where(eq(groupTakeovers.groupId, fam.groupId));

/*
 * The call Sam's device makes: the statement tied to the newest list, the list after it under the new key,
 * and that key sealed to `holders`. `signer`: the identity the list before names, `as`: the one on the new
 * list. The kit's history goes on with it; undo with undoTakeover when it is refused.
 */
async function takingOver(
    fam: Family,
    sam: Member,
    options: {
        holders?: Member[];
        signer?: Person;
        as?: Person;
        roles?: GroupRole[];
        keySet?: 'ml-dsa-65' | 'ml-dsa-87';
    } = {},
) {
    const signer = options.signer ?? sam.who;
    const as = options.as ?? signer;
    const { revision } = await head(fam.groupId);
    const old = fam.h.keys.at(-1)!;
    const next = await groupKeyAt(fam.h.keys.length + 1, options.keySet);
    const takeover = await signGroupTakeover(
        {
            groupId: fam.groupId,
            oldVersion: fam.h.keys.length,
            newVersion: fam.h.keys.length + 1,
            oldEd25519PublicKey: old.publicKey.ed25519PublicKey,
            oldMlDsaPublicKey: old.publicKey.mlDsaPublicKey,
            newEd25519PublicKey: next.publicKey.ed25519PublicKey,
            newMlDsaPublicKey: next.publicKey.mlDsaPublicKey,
            lastRosterVersion: fam.h.rosters.length,
            lastRosterDigest: await rosterDigest(fam.h.rosters.at(-1)!.statement),
            signerUserId: sam.userId,
        },
        next,
        signer.signer,
    );
    fam.h.keys.push(next);
    fam.h.policies = [{ name: 'standIn', value: 'none' }];
    const signed = await fam.h.roster(signer, withEntry(fam.h, as.entry(options.roles ?? MANAGES)));
    const at = {
        rosterVersion: fam.h.statements.length,
        rosterDigest: await rosterDigest(signed.statement),
    };
    const seals = [];
    for (const holder of options.holders ?? [fam.organizer, sam])
        seals.push(
            await sealWire(
                fam.groupId,
                as,
                holder === sam ? as : holder.who,
                at,
                fam.h.keys.length,
            ),
        );
    return { expectedRevision: revision, takeover: wire(takeover), roster: wire(signed), seals };
}
const undoTakeover = (fam: Family, sam: Member) => {
    undoList(fam);
    fam.h.keys.pop();
    fam.h.policies = [{ name: 'standIn', value: sam.userId }];
};
const finish = (fam: Family, sam: Member, call: Awaited<ReturnType<typeof takingOver>>) =>
    groups.finishTakeover(sam.userId, fam.groupId, call);
/* Nothing of a refused take-over is stored: no list, no key, and what runs goes on. */
async function untouched(fam: Family, before: Awaited<ReturnType<typeof head>>) {
    expect(await head(fam.groupId)).toEqual(before);
    expect(
        await db
            .select({ version: groupRosters.version })
            .from(groupRosters)
            .where(
                and(
                    eq(groupRosters.groupId, fam.groupId),
                    sql`${groupRosters.version} > ${before.rosterVersion}`,
                ),
            ),
    ).toEqual([]);
    expect(
        await db
            .select({ to: groupKeySuccessions.newVersion })
            .from(groupKeySuccessions)
            .where(
                and(
                    eq(groupKeySuccessions.groupId, fam.groupId),
                    sql`${groupKeySuccessions.newVersion} > ${before.groupKeyVersion}`,
                ),
            ),
    ).toEqual([]);
}
/* What a device is served, checked from version 1. */
async function asServed(fam: Family, who: Member) {
    const page = await groups.getRosters(who.userId, fam.groupId, {});
    const bytes = (value: string) => new Uint8Array(Buffer.from(value, 'base64url'));
    const signed = (one: (typeof page.rosters)[number] | (typeof page.successions)[number]) => ({
        statement: bytes(one.statement),
        signature: { ed25519: bytes(one.signature.ed25519), mlDsa: bytes(one.signature.mlDsa) },
        signerSignature: bytes(one.signerSignature),
    });
    return acceptStoredChain({
        groupId: fam.groupId,
        firstKeys: page.firstKeys,
        rosters: page.rosters.map(signed),
        successions: page.successions.map(signed),
        mlDsaKeys: page.signerKeys,
        cache: null,
    });
}
/* A second member who manages the family, let in before anybody is named. */
async function withRita() {
    const fam = await family();
    const rita = await member();
    await admitted(fam, rita, MANAGES);
    const sam = await member();
    await admitted(fam, sam);
    await naming(fam, sam.userId);
    return { fam, maya: fam.organizer, rita, sam };
}

describe('asking', () => {
    test('only the person the newest list names, and the 30 days are 720 hours from then', async () => {
        const { fam, maya, sam } = await walker();
        const pat = await member();
        await admitted(fam, pat);
        const stranger = await member();
        expect(await refusal(ask(fam, stranger))).toEqual({ code: 'not-member' });
        expect(await refusal(ask(fam, pat))).toEqual({ code: 'forbidden' });
        expect(await refusal(ask(fam, maya))).toEqual({ code: 'forbidden' });
        expect(await runs(fam)).toBe(false);
        const before = Date.now();
        const asked = await ask(fam, sam);
        expect(asked.userId).toBe(sam.userId);
        const ready = Date.parse(asked.readyAt) - DAYS_30;
        expect(ready).toBeGreaterThan(before - 5_000);
        expect(ready).toBeLessThan(Date.now() + 5_000);
        // Sent again, or from another device: the same one, and no new 30 days.
        expect(await ask(fam, sam)).toEqual(asked);
    });

    test('every member sees it, and somebody who isn’t let in yet doesn’t', async () => {
        const { fam, maya, sam } = await walker();
        const waiting = await member();
        await accepted(fam, waiting);
        const seen = async (who: Member) => [
            (await groups.listGroups(who.userId)).groups[0]!.takeover,
            (await groups.getGroup(who.userId, fam.groupId)).takeover,
        ];
        expect(await seen(maya)).toEqual([undefined, undefined]);
        const asked = await ask(fam, sam);
        for (const who of [maya, sam]) expect(await seen(who)).toEqual([asked, asked]);
        expect(await seen(waiting)).toEqual([undefined, undefined]);
        await stop(fam, maya);
        expect(await seen(sam)).toEqual([undefined, undefined]);
    });

    test('again only 30 days after the last one began, however that one ended', async () => {
        const { fam, maya, sam } = await walker();
        const { readyAt } = await ask(fam, sam);
        await stop(fam, maya);
        expect(await refusal(ask(fam, sam))).toEqual({ code: 'takeover-wait', readyAt });
        await endsIn(fam, 1);
        expect((await refusal(ask(fam, sam))).code).toBe('takeover-wait');
        expect(await runs(fam)).toBe(false);
        await endsIn(fam, -1);
        const again = Date.parse((await ask(fam, sam)).readyAt) - Date.now();
        expect(again).toBeGreaterThan(DAYS_30 - HOUR);
    });

    test('somebody else named in the meantime waits for the same 30 days', async () => {
        const { fam, sam } = await walker();
        const pat = await member();
        await admitted(fam, pat);
        await ask(fam, sam);
        await naming(fam, pat.userId);
        expect(await runs(fam)).toBe(false);
        expect(await refusal(ask(fam, sam))).toEqual({ code: 'forbidden' });
        expect((await refusal(ask(fam, pat))).code).toBe('takeover-wait');
    });

    test('with the switch off nobody asks or takes over, and what runs can still be stopped', async () => {
        const { fam, maya, sam } = await walker();
        open.identity = false;
        expect(await refusal(ask(fam, sam))).toEqual({ code: 'unsupported' });
        expect(await runs(fam)).toBe(false);
        open.identity = true;
        await ask(fam, sam);
        await endsIn(fam, -1);
        const before = await head(fam.groupId);
        const call = await takingOver(fam, sam);
        open.identity = false;
        expect(await refusal(finish(fam, sam, call))).toEqual({ code: 'unsupported' });
        await untouched(fam, before);
        expect(await stop(fam, maya)).toEqual({ stopped: true });
        undoTakeover(fam, sam);
        // A family that names somebody already goes on with its list, and names nobody else.
        await expect(naming(fam, sam.userId)).resolves.toMatchObject({ version: 4 });
        const pat = await member();
        await admitted(fam, pat);
        expect(await refusal(naming(fam, pat.userId))).toEqual({
            code: 'invalid',
            reason: 'stand-in',
        });
    });
});

test('a list names a stand-in beside 99 managers and not beside 100, whose keys no call could carry', async () => {
    const { fam, maya } = await walker();
    // Checked before any signature, so the managers need no accounts: only their number counts.
    const beside = async (managers: number) => {
        const roster = await forgedRoster(fam, maya, (r) => ({
            ...r,
            members: [
                ...r.members,
                ...Array.from({ length: managers - 1 }, (_, i) => ({
                    ...maya.who.entry(MANAGES, r.rosterVersion),
                    userId: `ffffffff-ffff-4fff-8fff-${String(i).padStart(12, '0')}`,
                })),
            ].sort((a, b) => (a.userId < b.userId ? -1 : 1)),
        }));
        const { revision } = await head(fam.groupId);
        return refusal(
            groups.postRoster(maya.userId, fam.groupId, {
                expectedRevision: revision,
                roster: wire(roster),
            }),
        );
    };
    expect(await beside(100)).toEqual({ code: 'invalid', reason: 'stand-in-managers' });
    expect(await beside(99)).toEqual({ code: 'invalid', reason: 'roster-chain' });
});

describe('taking over', () => {
    test('a second before the time is up it is refused, a second after it is stored, and every device takes it', async () => {
        const { fam, maya, sam } = await walker();
        const before = await head(fam.groupId);
        await ask(fam, sam);
        const call = await takingOver(fam, sam);
        await endsIn(fam, 1);
        const { readyAt } = (await row(fam))!;
        expect(await refusal(finish(fam, sam, call))).toEqual({
            code: 'takeover-not-due',
            readyAt: readyAt.toISOString(),
        });
        await untouched(fam, before);
        await endsIn(fam, -1);
        expect(await finish(fam, sam, call)).toMatchObject({
            version: before.rosterVersion + 1,
            groupKeyVersion: before.groupKeyVersion + 1,
            revision: before.revision + 1,
            replayed: false,
        });
        // Whoever was away stays, with the new key; nothing runs any more.
        for (const who of [maya, sam]) {
            const chain = await asServed(fam, who);
            expect(
                chain.roster.members
                    .filter((entry) => entry.roles.includes('members'))
                    .map((entry) => entry.userId)
                    .sort(),
            ).toEqual([maya.userId, sam.userId].sort());
            expect(await groups.getKeySeal(who.userId, fam.groupId)).toMatchObject({
                groupKeyVersion: 2,
                sealerUserId: sam.userId,
            });
        }
        expect(await runs(fam)).toBe(false);
        // Sam manages the family from here on, and Maya still does.
        await expect(naming(fam, 'none', sam)).resolves.toMatchObject({ version: 5 });
        await expect(naming(fam, 'none', maya)).resolves.toMatchObject({ version: 6 });
        // The answer was lost: the same call again changes nothing, though it isn't due any more.
        expect(await finish(fam, sam, call)).toMatchObject({ version: 6, replayed: true });
    });

    test('without having asked, or after a stop, it is refused, for the manager too', async () => {
        const { fam, maya, sam } = await walker();
        const before = await head(fam.groupId);
        const call = await takingOver(fam, sam);
        const none = { code: 'takeover-not-due', readyAt: null };
        expect(await refusal(finish(fam, sam, call))).toEqual(none);
        await ask(fam, sam);
        await endsIn(fam, -1);
        expect(await refusal(groups.finishTakeover(maya.userId, fam.groupId, call))).toEqual(none);
        expect(await stop(fam, maya)).toEqual({ stopped: true });
        expect(await refusal(finish(fam, sam, call))).toEqual(none);
        await untouched(fam, before);
    });

    test('a manager’s list that still names them goes on in between; the call made before it is stale', async () => {
        const { fam, sam } = await walker();
        await ask(fam, sam);
        await endsIn(fam, -1);
        const call = await takingOver(fam, sam);
        undoTakeover(fam, sam);
        await naming(fam, sam.userId);
        expect(await runs(fam)).toBe(true);
        expect((await refusal(finish(fam, sam, call))).code).toBe('stale');
        await expect(finish(fam, sam, await takingOver(fam, sam))).resolves.toMatchObject({
            version: 5,
            groupKeyVersion: 2,
        });
    });

    test('the list changes their own role and nothing else', async () => {
        const { fam, maya, sam } = await walker();
        await ask(fam, sam);
        await endsIn(fam, -1);
        const before = await head(fam.groupId);
        const roles = await takingOver(fam, sam, { roles: ['billing', 'members'] });
        expect((await refusal(finish(fam, sam, roles))).code).toBe('invalid');
        undoTakeover(fam, sam);
        // The statement by itself, and with a list that isn't its own.
        const call = await takingOver(fam, sam);
        expect(
            (
                await refusal(
                    groups.postSuccession(maya.userId, fam.groupId, {
                        expectedRevision: call.expectedRevision,
                        succession: call.takeover,
                        seals: call.seals,
                    }),
                )
            ).code,
        ).toBe('invalid');
        undoTakeover(fam, sam);
        const plain = await nextRoster(fam, sam, entries(fam.h));
        undoList(fam);
        expect((await refusal(finish(fam, sam, { ...call, roster: plain.call.roster }))).code).toBe(
            'invalid',
        );
        await untouched(fam, before);
        expect(await runs(fam)).toBe(true);
    });

    test('the new key goes to exactly those who manage the family and are still in it', async () => {
        const { fam, maya, rita, sam } = await withRita();
        await ask(fam, sam);
        await endsIn(fam, -1);
        const before = await head(fam.groupId);
        const changed = { code: 'members-changed', reason: 'takeover-seals' };
        const call = await takingOver(fam, sam, { holders: [maya, rita, sam] });
        const without = { ...call, seals: call.seals.slice(1) };
        expect(await refusal(finish(fam, sam, without))).toEqual(changed);
        // Rita goes after Sam's device read the family: made again without her, it is taken.
        await groups.leave(rita.userId, fam.groupId);
        expect(await refusal(finish(fam, sam, call))).toEqual(changed);
        await untouched(fam, before);
        const left = call.seals.filter((seal) => seal.holderUserId !== rita.userId);
        await expect(finish(fam, sam, { ...call, seals: left })).resolves.toMatchObject({
            groupKeyVersion: 2,
        });
    });

    describe('a manager who deletes their account after the call was made is somebody who left too', () => {
        const made = async () => {
            const fam = await family();
            const account = await deletable();
            const rita = account.member;
            // Keys of the larger size, which nobody can tell of a seal once the account is gone.
            await upgradeIdentity(rita);
            await admitted(fam, rita, MANAGES);
            const sam = await member();
            await admitted(fam, sam);
            await naming(fam, sam.userId);
            await ask(fam, sam);
            await endsIn(fam, -1);
            const call = await takingOver(fam, sam, { holders: [fam.organizer, rita, sam] });
            return { fam, account, rita, sam, call };
        };
        const LEFT = { code: 'members-changed', reason: 'takeover-seals' };

        test('before it is sent', async () => {
            const { fam, account, rita, sam, call } = await made();
            expect(await account.remove()).toBe(true);
            expect(await refusal(finish(fam, sam, call))).toEqual(LEFT);
            const seals = call.seals.filter((seal) => seal.holderUserId !== rita.userId);
            await expect(finish(fam, sam, { ...call, seals })).resolves.toMatchObject({
                groupKeyVersion: 2,
            });
        });

        test('while it is checked, between who manages the family and what their keys are', async () => {
            const { fam, account, sam, call } = await made();
            const read = groupsRepository.listActiveMemberIds;
            const removed = vi.fn<(gone: Awaited<ReturnType<typeof account.remove>>) => void>();
            const spy = vi
                .spyOn(groupsRepository, 'listActiveMemberIds')
                .mockImplementationOnce(async (...asked) => {
                    const then = await read(...asked);
                    removed(await account.remove());
                    return then;
                });
            try {
                expect(await refusal(finish(fam, sam, call))).toEqual(LEFT);
                expect(removed).toHaveBeenCalledExactlyOnceWith(true);
            } finally {
                spy.mockRestore();
            }
        });
    });

    test('a seal of another version of the family’s key, or changed on the way, is wrong and nobody has left', async () => {
        const { fam, sam } = await walker();
        await ask(fam, sam);
        await endsIn(fam, -1);
        const call = await takingOver(fam, sam);
        const [first, ...others] = call.seals;
        const seals = [{ ...first!, groupKeyVersion: 1 }, ...others];
        expect(await refusal(finish(fam, sam, { ...call, seals }))).toEqual({
            code: 'invalid',
            reason: 'seal-key-version',
        });
        const envelope = Buffer.from(first!.envelope, 'base64url');
        envelope[envelope.length - 1]! ^= 1;
        const changed = [{ ...first!, envelope: envelope.toString('base64url') }, ...others];
        expect(await refusal(finish(fam, sam, { ...call, seals: changed }))).toEqual({
            code: 'invalid',
            reason: 'seal-signature',
        });
    });

    test('a departure waits on: the take-over settles none, and the new manager’s next list has to', async () => {
        const { fam, maya, rita, sam } = await withRita();
        await groups.leave(rita.userId, fam.groupId);
        await ask(fam, sam);
        await endsIn(fam, -1);
        await finish(fam, sam, await takingOver(fam, sam));
        const due = async () => (await groups.getGroup(sam.userId, fam.groupId)).due;
        expect((await due())!.markLeft).toEqual([rita.userId]);
        expect(await refusal(naming(fam, 'none', sam))).toEqual({ code: 'left-due' });
        undoList(fam);
        // Rita is marked left, with new folder keys and the family key she might have had replaced.
        const gone = entries(fam.h).find((entry) => entry.userId === rita.userId)!;
        const { at, call } = await nextRoster(
            fam,
            sam,
            withEntry(fam.h, { ...gone, status: 'left' }),
        );
        const succession = wire(await fam.h.succession(sam.who));
        const seals = [];
        const grants = [];
        for (const holder of [maya, sam]) {
            seals.push(await sealWire(fam.groupId, sam.who, holder.who, at, 3));
            grants.push(await grantWire(fam.groupId, fam.areaId, 2, sam.who, holder.who, at));
        }
        await groups.removeMember(sam.userId, fam.groupId, rita.userId, {
            ...call,
            succession,
            seals,
            grants,
            rotations: [await rotationWire(fam.areaId, sam.who, 1)],
        });
        expect((await due())!.markLeft).toEqual([]);
    });

    test('keys replaced since the list are put on it, signed with the ones it names', async () => {
        const { fam, sam } = await walker();
        const listed = sam.who;
        await succeedIdentity(sam);
        await ask(fam, sam);
        await endsIn(fam, -1);
        // Back to the listed keys' place: an entry with keys that aren't Sam's own is refused.
        const pat = await member();
        const foreign = await takingOver(fam, sam, {
            signer: listed,
            as: { ...pat.who, entry: (roles) => ({ ...pat.who.entry(roles), userId: sam.userId }) },
        });
        expect((await refusal(finish(fam, sam, foreign))).code).toBe('invalid');
        undoTakeover(fam, sam);
        const call = await takingOver(fam, sam, { signer: listed, as: sam.who });
        await finish(fam, sam, call);
        const chain = await asServed(fam, sam);
        expect(chain.roster.members.find((e) => e.userId === sam.userId)!.keyVersion).toBe(2);
        // What a device verifies the statement under is the key that signed it.
        const [stored] = await db
            .select()
            .from(groupKeySuccessions)
            .where(eq(groupKeySuccessions.groupId, fam.groupId));
        expect(b64(stored!.signerMlDsaPublicKey)).toBe(listed.served.mlDsaPublicKey);
    });

    test('the larger family key goes by the keys the new list gives them', async () => {
        const { fam, sam } = await walker();
        const listed = sam.who;
        await upgradeIdentity(sam);
        await ask(fam, sam);
        await endsIn(fam, -1);
        const small = await takingOver(fam, sam, { signer: listed, keySet: 'ml-dsa-87' });
        expect(await refusal(finish(fam, sam, small))).toEqual({
            code: 'invalid',
            reason: 'group-key',
        });
        undoTakeover(fam, sam);
        const large = await takingOver(fam, sam, {
            signer: listed,
            as: sam.who,
            keySet: 'ml-dsa-87',
        });
        await expect(finish(fam, sam, large)).resolves.toMatchObject({ groupKeyVersion: 2 });
    });

    test('the body of the call is read only from the stand-in, and only once it is due', async () => {
        const { fam, maya, sam } = await walker();
        const pat = await member();
        await admitted(fam, pat);
        const context = (who: Member, takeover = true) =>
            groups.rosterBodyContext(who.userId, fam.groupId, { takeover });
        const none = { code: 'takeover-not-due', readyAt: null };
        expect(await refusal(context(sam))).toEqual(none);
        await ask(fam, sam);
        expect((await refusal(context(sam))).code).toBe('takeover-not-due');
        await endsIn(fam, -1);
        expect(await context(sam)).toMatchObject({ status: 'ok', areas: 1 });
        expect(await refusal(context(pat))).toEqual(none);
        // Due or not, no other route takes a list from Sam.
        expect(await context(sam, false)).toEqual({ status: 'not-holder' });
        expect(await context(await member())).toEqual({ status: 'not-member' });
        // Once it has landed Sam manages the family, and may send the same call again.
        await finish(fam, sam, await takingOver(fam, sam));
        expect(await context(sam)).toMatchObject({ status: 'ok' });
        expect(await context(maya)).toMatchObject({ status: 'ok' });
    });
});

/*
 * Sam's device, set up anew: it knows the family only as routes 5 and 6 answer now. Gives the call it makes.
 */
async function onFreshDevice(fam: Family, sam: Member, people: Person[]) {
    const worker = createGroupSession({
        unlocked: () => ({ userId: sam.userId, root: new Uint8Array(32).fill(5), keyVersion: 1 }),
        identity: () => ({ userId: sam.userId, served: sam.who.served, history: [] }),
        hybridKeys: () => ({
            signingKey: sam.who.signer.signingKey.slice(),
            mlDsaSecretKey: sam.who.signer.mlDsaSecretKey.slice(),
        }),
        asListed: async (_chain: unknown, sign: (signer: ListedSigner) => unknown) =>
            sign({ keys: sam.who.signer, mlDsaPublicKey: sam.who.mlDsaPublicKey }),
        granteeSecrets: () => sam.who.secrets,
        ledger: createAreaLedger(),
    } as unknown as GroupHost);
    let id = 0;
    const call = <K extends keyof GroupResults>(operation: K, input: unknown) =>
        worker.handle({ id: ++id, operation, input } as GroupMessage) as Promise<GroupResults[K]>;
    const { groupId } = fam;
    const checkedAt = '2027-01-28T10:00:00.000Z';
    const pin = await pinAfter([], await acceptedOf(fam.h, people), checkedAt);
    worker.useSettings(sam.userId, { groups: { [groupId]: pin }, contacts: {} } as never);
    const accepted = await call('groupAccept', {
        userId: sam.userId,
        groupId,
        served: await groups.getRosters(sam.userId, groupId, {}),
        record: null,
        checkedAt,
    });
    expect(accepted.status).toBe('accepted');
    const { identities } = await groups.getIdentities(sam.userId, groupId, null);
    const kems = Object.fromEntries(
        identities.map((row) => [row.userId, row.listedKemPublicKey ?? row.identity!.kemPublicKey]),
    );
    const { revision } = await head(groupId);
    return { expectedRevision: revision, ...(await call('groupTakeover', { groupId, kems })) };
}

test.each([
    ['started over', succeedIdentity],
    ['upgraded', upgradeIdentity],
])(
    'the only manager %s and no list has their new keys: Sam still takes over, sealed to the ones it names',
    async (_, moves) => {
        const { fam, maya, sam } = await walker();
        const listed = maya.who;
        await moves(maya);
        const { identities } = await groups.getIdentities(sam.userId, fam.groupId, null);
        const row = (who: Member) => identities.find((at) => at.userId === who.userId)!;
        expect(row(maya).identity!.kemPublicKey).toBe(maya.who.served.kemPublicKey);
        expect(row(maya).listedKemPublicKey).toBe(listed.served.kemPublicKey);
        expect(row(sam)).not.toHaveProperty('listedKemPublicKey');
        await ask(fam, sam);
        await endsIn(fam, -1);
        const call = await onFreshDevice(fam, sam, [listed, sam.who]);
        expect(await groups.finishTakeover(sam.userId, fam.groupId, call)).toMatchObject({
            version: 4,
            groupKeyVersion: 2,
        });
        expect(await groups.getKeySeal(maya.userId, fam.groupId)).toMatchObject({
            groupKeyVersion: 2,
            holderKeyVersion: 1,
        });
    },
);

describe('what ends it', () => {
    test('a manager or the stand-in stops it, nobody else, and only in their own family', async () => {
        const [one, other] = [await walker(), await walker()];
        const pat = await member();
        await admitted(one.fam, pat);
        await ask(one.fam, one.sam);
        await ask(other.fam, other.sam);
        expect(await refusal(stop(one.fam, pat))).toEqual({ code: 'forbidden' });
        expect(await refusal(stop(one.fam, other.maya))).toEqual({ code: 'not-member' });
        expect(await runs(one.fam)).toBe(true);
        expect(await stop(one.fam, one.sam)).toEqual({ stopped: true });
        expect(await stop(one.fam, one.sam)).toEqual({ stopped: false });
        expect(await runs(other.fam)).toBe(true);
        expect(await stop(other.fam, other.maya)).toEqual({ stopped: true });
        expect(await stop(other.fam, other.maya)).toEqual({ stopped: false });
    });

    test('a list that names nobody, the stand-in leaving and their account deleted end it', async () => {
        const cleared = await walker();
        await ask(cleared.fam, cleared.sam);
        await naming(cleared.fam, 'none');
        expect(await runs(cleared.fam)).toBe(false);

        const left = await walker();
        await ask(left.fam, left.sam);
        await groups.leave(left.sam.userId, left.fam.groupId);
        expect(await runs(left.fam)).toBe(false);
        // Let in again, with the list still naming them, they wait as after any other end.
        expect(await stop(left.fam, left.maya)).toEqual({ stopped: false });

        const account = await deletable();
        const deleted = await walker(account.member);
        await ask(deleted.fam, account.member);
        expect(await account.remove()).toBe(true);
        expect(await row(deleted.fam)).toMatchObject({ standInUserId: null });
    });

    test('a manager who leaves ends nothing', async () => {
        const { fam, rita, sam } = await withRita();
        await ask(fam, sam);
        await groups.leave(rita.userId, fam.groupId);
        expect(await runs(fam)).toBe(true);
    });

    test('a suspension ends it for good, and nobody suspended asks', async () => {
        const { fam, sam } = await walker();
        await ask(fam, sam);
        await endsIn(fam, -1);
        await authRepository.setUserSuspended(sam.userId, true);
        expect(await runs(fam)).toBe(false);
        expect(await refusal(ask(fam, sam))).toEqual({ code: 'forbidden' });
        await authRepository.setUserSuspended(sam.userId, false);
        expect(await runs(fam)).toBe(false);
        expect((await refusal(finish(fam, sam, await takingOver(fam, sam)))).code).toBe(
            'takeover-not-due',
        );
        await expect(ask(fam, sam)).resolves.toMatchObject({ userId: sam.userId });
    });

    test('a manager’s suspension ends nothing', async () => {
        const { fam, maya, sam } = await walker();
        await ask(fam, sam);
        await authRepository.setUserSuspended(maya.userId, true);
        expect(await runs(fam)).toBe(true);
    });
});

test('a paused stand-in neither asks nor takes over, and does once the pause is over; what runs goes on', async () => {
    const { fam, maya, sam } = await walker();
    const pause = () => groups.hold(maya.userId, fam.groupId, sam.userId);
    const lapse = () => db.update(groupHolds).set({ expiresAt: sql`now() - interval '1 second'` });
    await pause();
    expect(await refusal(ask(fam, sam))).toEqual({ code: 'held' });
    expect(await runs(fam)).toBe(false);
    await lapse();
    await ask(fam, sam);
    await pause();
    await endsIn(fam, -1);
    const before = await head(fam.groupId);
    const call = await takingOver(fam, sam);
    expect(await refusal(finish(fam, sam, call))).toEqual({ code: 'held' });
    await untouched(fam, before);
    expect(await runs(fam)).toBe(true);
    await lapse();
    await expect(finish(fam, sam, call)).resolves.toMatchObject({ groupKeyVersion: 2 });
});

describe('an app too old to say it', () => {
    test('ends one when somebody who manages the family uses it, and nobody else’s does', async () => {
        const { fam, maya, sam } = await walker();
        const pat = await member();
        await admitted(fam, pat);
        const elsewhere = await walker();
        await ask(fam, sam);
        for (const who of [sam, pat, elsewhere.maya]) await groups.endTakeoversByOldApp(who.userId);
        expect(await runs(fam)).toBe(true);
        await groups.endTakeoversByOldApp(maya.userId);
        expect(await runs(fam)).toBe(false);
        expect((await refusal(ask(fam, sam))).code).toBe('takeover-wait');
    });

    test('doesn’t end the next one: it runs through while the same app goes on, and after it the count starts again', async () => {
        const { fam, maya, sam } = await walker();
        const pat = await member();
        await admitted(fam, pat);
        await ask(fam, sam);
        await groups.endTakeoversByOldApp(maya.userId);
        await endsIn(fam, -1);
        // The clean-up keeps what the next asking needs to know.
        await authRepository.cleanupExpired();
        await ask(fam, sam);
        await groups.endTakeoversByOldApp(maya.userId);
        expect(await runs(fam)).toBe(true);
        await endsIn(fam, -1);
        await groups.endTakeoversByOldApp(maya.userId);
        await finish(fam, sam, await takingOver(fam, sam));
        await naming(fam, pat.userId, sam);
        await endsIn(fam, -1);
        await ask(fam, pat);
        await groups.endTakeoversByOldApp(maya.userId);
        expect(await runs(fam)).toBe(false);
    });

    test('the next one is ended by a stop and by a list all the same', async () => {
        for (const end of [
            ({ fam, maya }: Awaited<ReturnType<typeof walker>>) => stop(fam, maya),
            ({ fam }: Awaited<ReturnType<typeof walker>>) => naming(fam, 'none'),
        ]) {
            const one = await walker();
            await ask(one.fam, one.sam);
            await groups.endTakeoversByOldApp(one.maya.userId);
            await endsIn(one.fam, -1);
            await ask(one.fam, one.sam);
            await end(one);
            expect(await runs(one.fam)).toBe(false);
        }
    });
});

test('an ended one is forgotten once the next may begin, what an old app did after a year, and a running one never', async () => {
    const { fam, maya, sam } = await walker();
    const swept = async () => {
        await authRepository.cleanupExpired();
        return (await row(fam)) === undefined;
    };
    const age = (hours: number) =>
        db.update(groupTakeovers).set({
            beganAt: sql`now() - make_interval(hours => ${hours})`,
            readyAt: sql`now() - make_interval(hours => ${hours - 720})`,
        });
    await ask(fam, sam);
    await age(24 * 400);
    expect(await swept()).toBe(false);
    await stop(fam, maya);
    await endsIn(fam, 60);
    expect(await swept()).toBe(false);
    await endsIn(fam, -1);
    expect(await swept()).toBe(true);
    await ask(fam, sam);
    await groups.endTakeoversByOldApp(maya.userId);
    await age(24 * 364);
    expect(await swept()).toBe(false);
    await age(24 * 366);
    expect(await swept()).toBe(true);
});

/* An account with a credential and a session, which it takes to delete one. */
async function deletable() {
    const { user, workspaceId } = await registered();
    // The kit makes them keys whose private halves it has.
    await db.delete(accountIdentities).where(eq(accountIdentities.userId, user.id));
    const account = await member({ userId: user.id, workspaceId, email: user.email });
    const sessionTokenHash = await signedIn(user.id);
    return {
        member: account,
        remove: () =>
            authRepository.deleteAccount({
                userId: user.id,
                credentialVersion: 1,
                sessionTokenHash,
            }),
    };
}

/*
 * Two calls at once. The family's row is held until both wait, in this order, for a lock: whatever they do
 * before it they have done by then, so a call that decides first and locks after decides wrongly here, and
 * two that lock in different orders stop each other.
 */
async function atOnce(
    fam: Family,
    first: () => Promise<unknown>,
    second: () => Promise<unknown>,
    /* The account whose row is held instead: for what waits for it with the family's lock in hand. */
    account?: Member,
) {
    const blocker = new Client({ connectionString: process.env.DATABASE_URL });
    await blocker.connect();
    const settled = (promise: Promise<unknown>) =>
        promise.then(
            (value) => value,
            (error: unknown) => {
                if (error instanceof groups.GroupError) return error.code;
                throw error;
            },
        );
    try {
        await blocker.query('begin');
        if (account)
            await blocker.query('select 1 from users where id = $1 for update', [account.userId]);
        else await blocker.query('select 1 from groups where id = $1 for update', [fam.groupId]);
        const one = settled(first());
        expect(await lockWaiters(blocker, 1)).toBe(1);
        const two = settled(second());
        expect(await lockWaiters(blocker, 2)).toBe(2);
        await blocker.query('rollback');
        return await Promise.all([one, two]);
    } finally {
        await blocker.end();
    }
}

describe('at the same moment, one of the two comes first and the other sees it', () => {
    const due = async (sam?: Member) => {
        const one = await walker(sam);
        await ask(one.fam, one.sam);
        await endsIn(one.fam, -1);
        const call = await takingOver(one.fam, one.sam);
        return { ...one, finishing: () => finish(one.fam, one.sam, call) };
    };

    test('stopping and taking over', async () => {
        const stopped = await due();
        expect(
            await atOnce(stopped.fam, () => stop(stopped.fam, stopped.maya), stopped.finishing),
        ).toEqual([{ stopped: true }, 'takeover-not-due']);
        const taken = await due();
        expect(await atOnce(taken.fam, taken.finishing, () => stop(taken.fam, taken.maya))).toEqual(
            [expect.objectContaining({ groupKeyVersion: 2 }), { stopped: false }],
        );
    });

    test('the same take-over twice: the second reads the family before the first is stored, and what runs after it', async () => {
        const one = await due();
        const [seals, running] = [0, 1].map(
            () => new Client({ connectionString: process.env.DATABASE_URL }),
        ) as [Client, Client];
        await Promise.all([seals.connect(), running.connect()]);
        try {
            // The first has ended what ran and waits to store the seals.
            await seals.query('begin');
            await seals.query('lock table group_key_seals in share row exclusive mode');
            const first = one.finishing();
            expect(await lockWaiters(seals, 1)).toBe(1);
            // Whoever asks what runs now waits until it is through.
            await running.query('begin');
            const held = running.query('lock table group_takeovers in access exclusive mode');
            expect(await lockWaiters(seals, 2)).toBe(2);
            const second = one.finishing();
            const body = groups.rosterBodyContext(one.sam.userId, one.fam.groupId, {
                takeover: true,
            });
            expect(await lockWaiters(seals, 4)).toBe(4);
            await seals.query('rollback');
            const landed = await first;
            await held;
            await running.query('rollback');
            expect(landed).toMatchObject({ replayed: false, version: 4 });
            expect(await second).toEqual({ ...landed, replayed: true });
            expect(await body).toMatchObject({ status: 'ok' });
        } finally {
            await Promise.all([seals.end(), running.end()]);
        }
    });

    test('a list that clears the name and taking over', async () => {
        for (const listFirst of [true, false]) {
            const one = await due();
            undoTakeover(one.fam, one.sam);
            const list = () => naming(one.fam, 'none');
            const landed = expect.objectContaining({ version: 4 });
            expect(
                await (listFirst
                    ? atOnce(one.fam, list, one.finishing)
                    : atOnce(one.fam, one.finishing, list)),
            ).toEqual([landed, 'stale']);
            expect(await head(one.fam.groupId)).toMatchObject({
                rosterVersion: 4,
                groupKeyVersion: listFirst ? 1 : 2,
            });
            expect(await runs(one.fam)).toBe(false);
        }
    });

    test('asking twice, and asking and stopping', async () => {
        const { fam, maya, sam } = await walker();
        const [one, two] = await atOnce(
            fam,
            () => ask(fam, sam),
            () => ask(fam, sam),
        );
        expect(one).toEqual(two);
        const next = await walker();
        expect(
            await atOnce(
                next.fam,
                () => ask(next.fam, next.sam),
                () => stop(next.fam, next.maya),
            ),
        ).toEqual([expect.objectContaining({ userId: next.sam.userId }), { stopped: true }]);
        expect(await stop(fam, maya)).toEqual({ stopped: true });
    });

    // The leaving itself: before it, leaving asks what it would come to and lets the lock go again.
    const leaving = ({ fam, sam }: { fam: Family; sam: Member }) =>
        groupsRepository.leaveGroup(fam.groupId, sam.userId);

    test('leaving and taking over', async () => {
        const gone = await due();
        expect(await atOnce(gone.fam, () => leaving(gone), gone.finishing)).toEqual([
            expect.objectContaining({ status: 'left' }),
            'not-member',
        ]);
        expect(await runs(gone.fam)).toBe(false);
        // The other way round Sam manages the family and leaves as anybody does who isn't its last manager.
        const taken = await due();
        expect(await atOnce(taken.fam, taken.finishing, () => leaving(taken))).toEqual([
            expect.objectContaining({ groupKeyVersion: 2 }),
            expect.objectContaining({ status: 'left' }),
        ]);
    });

    test('a suspension, with asking and with taking over', async () => {
        const suspend = (sam: Member) => () => authRepository.setUserSuspended(sam.userId, true);
        // The suspension looks before the asking is stored and doesn't find it; with the account's row, it does.
        const asking = await walker();
        const askNow = () => ask(asking.fam, asking.sam);
        const [asked] = await atOnce(asking.fam, askNow, suspend(asking.sam), asking.sam);
        expect(asked).toMatchObject({ userId: asking.sam.userId });
        expect(await runs(asking.fam)).toBe(false);
        const late = await walker();
        const askLate = () => ask(late.fam, late.sam);
        expect(await atOnce(late.fam, suspend(late.sam), askLate, late.sam)).toEqual([
            expect.objectContaining({ id: late.sam.userId }),
            'forbidden',
        ]);
        expect(await runs(late.fam)).toBe(false);
        const taking = await due();
        expect((await atOnce(taking.fam, suspend(taking.sam), taking.finishing))[1]).toBe(
            'takeover-not-due',
        );
    });

    test('a suspension that finds an asking late, while the next one holds the family: both end', async () => {
        const { fam, sam } = await walker();
        const blocker = new Client({ connectionString: process.env.DATABASE_URL });
        await blocker.connect();
        try {
            await blocker.query('begin');
            await blocker.query('select 1 from users where id = $1 for update', [sam.userId]);
            // The first asking has the family and waits for the account, the suspension waits after it.
            const first = ask(fam, sam);
            expect(await lockWaiters(blocker, 1)).toBe(1);
            const suspended = authRepository.setUserSuspended(sam.userId, true);
            expect(await lockWaiters(blocker, 2)).toBe(2);
            // The second gets the family next, and wants the account the suspension has by then.
            const second = ask(fam, sam).catch((error: groups.GroupError) => error.code);
            expect(await lockWaiters(blocker, 3)).toBe(3);
            await blocker.query('rollback');
            expect(await first).toMatchObject({ userId: sam.userId });
            expect(await suspended).toMatchObject({ id: sam.userId });
            expect(await second).not.toBe('unavailable');
        } finally {
            await blocker.end();
        }
        expect(await runs(fam)).toBe(false);
    });

    test('a suspension, with leaving and with deleting the account, neither stops the other', async () => {
        for (const suspendFirst of [true, false])
            for (const how of ['leave', 'delete'] as const) {
                const account = await deletable();
                const { fam, sam } = await walker(account.member);
                await ask(fam, sam);
                const suspend = () => authRepository.setUserSuspended(sam.userId, true);
                const going = () => (how === 'leave' ? leaving({ fam, sam }) : account.remove());
                const [one, two] = await (suspendFirst
                    ? atOnce(fam, suspend, going)
                    : atOnce(fam, going, suspend));
                const [suspended, gone] = suspendFirst ? [one, two] : [two, one];
                if (how === 'leave') expect(gone).toMatchObject({ status: 'left' });
                // The suspension ends the sessions, and a deletion needs one: whichever comes first.
                else expect(gone).toBe(!suspendFirst);
                const [account_] = await db.select().from(users).where(eq(users.id, sam.userId));
                expect(Boolean(suspended)).toBe(account_ !== undefined);
                expect(account_?.suspendedAt ?? null).toEqual(account_ ? expect.any(Date) : null);
                expect(await runs(fam)).toBe(false);
            }
    });

    test('an old app and the stand-in taking over', async () => {
        const one = await due();
        const old = () => groups.endTakeoversByOldApp(one.maya.userId);
        expect((await atOnce(one.fam, old, one.finishing))[1]).toBe('takeover-not-due');
        const other = await due();
        const oldToo = () => groups.endTakeoversByOldApp(other.maya.userId);
        expect((await atOnce(other.fam, other.finishing, oldToo))[0]).toMatchObject({
            groupKeyVersion: 2,
        });
    });
});

test('a take-over’s statement is stored by no other route, nor another statement by its own', async () => {
    const { fam, maya, sam } = await walker();
    await ask(fam, sam);
    await endsIn(fam, -1);
    const before = await head(fam.groupId);
    const succession = await fam.h.succession(maya.who);
    fam.h.keys.pop();
    const call = await takingOver(fam, sam);
    const bytes = (value: string) => Buffer.from(value, 'base64url');
    // Past the domain's own checks, as a fault there would hand it over.
    const stored = (statement: Buffer, signer: Member) =>
        ({
            statement,
            oldVersion: 1,
            newVersion: 2,
            lastRosterVersion: before.rosterVersion,
            lastRosterDigest: bytes(before.rosterDigest),
            newEd25519PublicKey: Buffer.alloc(32, 1),
            newMlDsaPublicKey: Buffer.alloc(1952, 1),
            signerUserId: signer.userId,
            signerMlDsaPublicKey: Buffer.from(signer.who.mlDsaPublicKey),
            ed25519Signature: Buffer.alloc(64),
            mlDsaSignature: Buffer.alloc(3309),
            signerSignature: Buffer.alloc(3373),
        }) as groupsRepository.ParsedSuccession;
    const write = { groupId: fam.groupId, expectedRevision: before.revision, cache: {} };
    expect(
        await groupsRepository.appendChain({
            ...write,
            uploaderUserId: maya.userId,
            route: { kind: 'succession' },
            succession: stored(bytes(call.takeover.statement), maya),
        }),
    ).toEqual({ status: 'invalid', reason: 'takeover-shape' });
    expect(
        await groupsRepository.appendChain({
            ...write,
            uploaderUserId: sam.userId,
            route: { kind: 'takeover' },
            roster: { signerUserId: sam.userId } as groupsRepository.ParsedRoster,
            succession: stored(Buffer.from(succession.statement), sam),
        }),
    ).toEqual({ status: 'invalid', reason: 'takeover-shape' });
    await untouched(fam, before);
});
