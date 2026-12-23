import type { GroupView } from '@hushos/crypto';
import { sameSession, type GroupContext } from './context';
import { noticeCopy, refusalCopy } from './copy';
import type { RemovalRow } from './store';

/*
 * A removal a manager confirmed that hasn't ended: whom, the plans they agreed to end, and whether
 * to stop them managing the family first. Kept sealed on this device before anything is asked of
 * the server, and let go of only when it ended for good, so one that stopped part way (a demotion
 * or a departure with no answer, a tab closed) goes on by itself (removal.ts, continueRemovals).
 * The phones keep the same (FamilyRemoval.swift, FamilyRemoval.kt).
 */

export type FamilyEntry = GroupView['members'][number];

export type KeptRemoval = {
    v: 1;
    id: string;
    userId: string;
    /* Their first name and the family's, for the sentence it ends with. */
    first: string;
    family: string;
    /* When the manager confirmed it (ms), or when one kept without a time was first seen. */
    at?: number;
    endsLapsed: string[];
    demote: boolean;
    /*
     * Their entry on the member list as the manager was shown it, and the one this removal's own
     * demotion leaves, kept before that is signed. Any other entry is one nobody confirmed: a
     * role or key change since, or being let in again.
     */
    confirmed: FamilyEntry;
    demoted: FamilyEntry | null;
    /* The outbox entry it staged last: its end may be the removal's too. */
    outboxId: string | null;
};

/* An entry's every field, so nothing of it can have moved unseen. */
const fields = (entry: FamilyEntry) =>
    JSON.stringify([
        entry.userId,
        entry.status,
        entry.sinceVersion,
        [...entry.roles].sort(),
        entry.keyVersion,
        entry.encryptionPublicKey,
        entry.signingPublicKey,
        entry.mlDsaPublicKeyDigest,
        entry.kemPublicKeyDigest,
    ]);
export const sameEntry = (a: FamilyEntry, b: FamilyEntry) => fields(a) === fields(b);

/* Whether `now` is the entry the manager confirmed, or the one this removal's own demotion left. */
export function holdsTo(removal: KeptRemoval, now: FamilyEntry) {
    if (sameEntry(now, removal.confirmed)) return true;
    return removal.demote && removal.demoted !== null && sameEntry(now, removal.demoted);
}

/* The entry taking `members` from them leaves, on the member list's next version. */
export const demotedEntry = (entry: FamilyEntry, rosterVersion: number): FamilyEntry => ({
    ...entry,
    roles: entry.roles.filter((role) => role !== 'members'),
    sinceVersion: rosterVersion + 1,
});

export const activeEntry = (view: GroupView, userId: string) =>
    view.members.find((member) => member.userId === userId && member.status === 'active');

function isKept(value: unknown, id: string): value is KeptRemoval {
    const kept = value as KeptRemoval | null;
    return (
        typeof kept === 'object' &&
        kept !== null &&
        kept.v === 1 &&
        kept.id === id &&
        typeof kept.userId === 'string' &&
        Array.isArray(kept.confirmed?.roles)
    );
}

export async function keepRemoval(ctx: GroupContext, groupId: string, removal: KeptRemoval) {
    const began = ctx.session?.();
    const { envelope } = await ctx.rpc('groupStoreSeal', {
        userId: ctx.userId,
        groupId,
        store: 'removals',
        value: removal,
    });
    sameSession(ctx, began);
    await ctx.store.putRemoval({ id: removal.id, userId: ctx.userId, groupId, envelope });
}

/*
 * The removals under way. One that no longer opens (sealed before a master-key change) can never go
 * on: deleted, and counted in `lost`. A worker that fails for another reason (locked) throws, and
 * leaves the row: never read as none.
 */
export async function loadRemovals(ctx: GroupContext, groupId: string) {
    const removals: KeptRemoval[] = [];
    let lost = 0;
    for (const row of await ctx.store.removals(ctx.userId, groupId)) {
        const kept = await open(ctx, row);
        if (kept) removals.push(kept);
        else {
            await ctx.store.deleteRemoval(row.id);
            lost++;
        }
    }
    return { removals, lost };
}

/*
 * Whom the removals kept on this device are about, with their first name. One that no longer opens
 * can never go on, so is about nobody (loadRemovals lets go of it, and says so); a worker that fails
 * for another reason throws, never read as none.
 */
export async function beingRemoved(ctx: GroupContext, groupId: string) {
    const people = new Map<string, string>();
    for (const row of await ctx.store.removals(ctx.userId, groupId)) {
        const kept = await open(ctx, row);
        if (kept) people.set(kept.userId, kept.first);
    }
    return people;
}

/*
 * A member list would take in the keys of someone whose removal a manager confirmed here (`people`,
 * by first name): that removal goes first. Thrown before anything is signed, so their entry stays the
 * one it was confirmed over.
 */
export class RemovalFirst extends Error {
    override name = 'RemovalFirst';
    constructor(readonly people: ReadonlyMap<string, string>) {
        super(`Removing ${[...people.values()][0]} isn’t finished. Reload, then try again.`);
    }
}

async function open(ctx: GroupContext, row: RemovalRow) {
    const opened = await ctx.rpc('groupStoreOpen', {
        userId: ctx.userId,
        groupId: row.groupId,
        store: 'removals',
        envelope: row.envelope,
    });
    return 'value' in opened && isKept(opened.value, row.id) ? opened.value : null;
}

/* What a removal says once they're out, wherever it ended. */
export const removedWords = (first: string, family: string) =>
    `${first} is no longer in ${family}.`;

/*
 * Kept calls that removed someone landed with nobody waiting on them: said once, if the member list
 * read since no longer has them. A call may have landed long ago, and they were let in again.
 */
export function sayRemoved(ctx: GroupContext, ended: readonly KeptRemoval[], view: GroupView) {
    for (const { userId, first, family } of ended)
        if (!activeEntry(view, userId)) ctx.removalEnded?.(removedWords(first, family), true);
}

/* How long a removal may go on by itself: past this, only the manager asking again removes anyone. */
const GOES_ON_MS = 3 * 24 * 60 * 60_000;

/* Said once of a removal let go of before it was made; `again` where the manager can still ask for it. */
export const notRemoved = (
    { first, family }: Pick<KeptRemoval, 'first' | 'family'>,
    again: boolean,
) =>
    `${first} wasn’t removed from ${family}.${again ? ' Remove them again if you still want to.' : ''}`;

/*
 * Why a removal no call of which may still land mustn't go on by itself: whoever confirmed it doesn't
 * manage the family any more, or confirmed it too long ago. Null while it may.
 */
export function lapsedWords(ctx: GroupContext, removal: KeptRemoval, view: GroupView) {
    if (!activeEntry(view, ctx.userId)?.roles.includes('members'))
        return notRemoved(removal, false);
    return tooLongAgo(ctx, removal) ? notRemoved(removal, true) : null;
}

export function tooLongAgo(ctx: GroupContext, removal: KeptRemoval) {
    const now = ctx.now().getTime();
    return now - (removal.at ?? now) > GOES_ON_MS;
}

/* Why a removal nobody was waiting on stopped for good: whoever reads it no longer has its sheet open, so it always names them. */
export function stoppedWords(
    { first, family }: Pick<KeptRemoval, 'first' | 'family'>,
    code: string,
    data: unknown,
) {
    if (code === 'lost') return noticeCopy({ kind: 'changes-lost', groupId: '', count: 1 }, family);
    if (code === 'ends-lapsed')
        return `${first} wasn’t removed: that would end a plan they pay for. Remove them again to confirm.`;
    if (code === 'payer') return refusalCopy(code, data, { family, person: first });
    return notRemoved({ first, family }, code !== 'forbidden');
}

/*
 * A refusal that only means "not yet": someone else's leaving to finish first, a plan busy for a
 * moment, or an update of HushOS. It ends the call, never the removal.
 */
export const goesOn = (code: string) => ['left-due', 'busy', 'unsupported'].includes(code);

/* The family or a folder of it moved meanwhile, or somebody else has something to finish in it first. */
const MEANWHILE = [
    'stale',
    'members-changed',
    'succession-due',
    'no-seal',
    'grants-due',
    'rotating',
    'not-rotating',
    'epoch-stale',
    'root-moved',
    'document-stale',
    'area-moved',
];

/*
 * The same for a removal nobody waits on: what its sheet would answer with "Try again" is tried again
 * the next time, for as long as it may go on (tooLongAgo), and held to the membership confirmed.
 */
export const waits = (code: string) => goesOn(code) || MEANWHILE.includes(code);

/* A removal whose call can't be read any more was said to be lost: nothing makes it again unasked. */
export async function dropRemovalOf(ctx: GroupContext, groupId: string, outboxId: string) {
    for (const removal of (await loadRemovals(ctx, groupId)).removals)
        if (removal.outboxId === outboxId) await ctx.store.deleteRemoval(removal.id);
}
