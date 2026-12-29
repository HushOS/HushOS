import { eq, sql } from 'drizzle-orm';
import { Client } from 'pg';
import { expect } from 'vitest';
import { rosterDigest, signGroupTakeover, type GroupRole } from '@hushos/crypto/groups';
import { authRepository } from '@hushos/db';
import { groupKeyAt, type Person } from '../../crypto/src/groups/group-testkit';
import { db } from '../../db/src/client';
import { accountIdentities, groupTakeovers } from '../../db/src/schema';
import { registered, signedIn } from '../../db/test/accounts';
import * as groups from '../src/server';
import {
    admitted,
    entries,
    family,
    head,
    lockWaiters,
    member,
    nextRoster,
    sealWire,
    wire,
    withEntry,
    type Family,
    type Member,
} from './kit';

/* A family with a stand-in, what the stand-in's device sends to take it over, and time passing. */

export const MANAGES: GroupRole[] = ['members'];

export async function refusal(promise: Promise<unknown>) {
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
export async function naming(fam: Family, value: string, by: Member = fam.organizer) {
    fam.h.format = 3;
    fam.h.policies = [{ name: 'standIn', value }];
    const { call } = await nextRoster(fam, by, entries(fam.h));
    return groups.postRoster(by.userId, fam.groupId, call);
}
export const undoList = (fam: Family) => {
    fam.h.rosters.pop();
    fam.h.statements.pop();
};
/* Walker: Maya manages it, and her newest list names Sam. */
export async function walker(sam?: Member) {
    const fam = await family();
    const standIn = sam ?? (await member());
    await admitted(fam, standIn);
    await naming(fam, standIn.userId);
    return { fam, maya: fam.organizer, sam: standIn };
}
export const ask = (fam: Family, who: Member) => groups.askTakeover(who.userId, fam.groupId);
export const stop = (fam: Family, who: Member) => groups.stopTakeover(who.userId, fam.groupId);
export const row = async (fam: Family) =>
    (await db.select().from(groupTakeovers).where(eq(groupTakeovers.groupId, fam.groupId)))[0];
export const runs = async (fam: Family) => Boolean((await row(fam))?.standInUserId);
/* Time passes: the row's 30 days end `seconds` from now, and its last reminder was out a day before that. */
export const endsIn = (fam: Family, seconds: number) =>
    db
        .update(groupTakeovers)
        .set({
            beganAt: sql`now() + make_interval(secs => ${seconds}, hours => -720)`,
            readyAt: sql`now() + make_interval(secs => ${seconds})`,
            reminded: 3,
        })
        .where(eq(groupTakeovers.groupId, fam.groupId));

/*
 * The call Sam's device makes: the statement tied to the newest list, the list after it under the new key,
 * and that key sealed to `holders`. `signer`: the identity the list before names, `as`: the one on the new
 * list. The kit's history goes on with it; undo with undoTakeover when it is refused.
 */
export async function takingOver(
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
export const undoTakeover = (fam: Family, sam: Member) => {
    undoList(fam);
    fam.h.keys.pop();
    fam.h.policies = [{ name: 'standIn', value: sam.userId }];
};
export const finish = (fam: Family, sam: Member, call: Awaited<ReturnType<typeof takingOver>>) =>
    groups.finishTakeover(sam.userId, fam.groupId, call);
/* A second member who manages the family, let in before anybody is named. */
export async function withRita() {
    const fam = await family();
    const rita = await member();
    await admitted(fam, rita, MANAGES);
    const sam = await member();
    await admitted(fam, sam);
    await naming(fam, sam.userId);
    return { fam, maya: fam.organizer, rita, sam };
}

/* An account with a credential and a session, which it takes to delete one. */
export async function deletable() {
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
export async function atOnce(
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
