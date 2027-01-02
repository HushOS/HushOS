import type { GroupView } from '@hushos/crypto';
import type { AddLinkAnswers } from './api';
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
    /* What the manager chose for links they made, by the links' ids: it stands however late this ends. */
    addLinks?: AddLinkAnswers;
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
    /* A kept call that took them out landed; said once the member list was read (sayRemoved). */
    landed?: true;
    /*
     * They are out, and `addLinks` is still to be done in these folders of the family: no removal any
     * more (keptRemovals), and let go of once that is done (settleOut). `left`: the version of the member
     * list that has them as gone, so that it is never done for another time they left.
     */
    out?: { folders: string[]; left?: number };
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

const entryOf = (view: GroupView, userId: string) =>
    view.members.find((member) => member.userId === userId);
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

export const hasRemoval = async (ctx: GroupContext, groupId: string, id: string) =>
    (await ctx.store.removals(ctx.userId, groupId)).some((row) => row.id === id);

/* False, and nothing written, where `still` and this device no longer keeps it: whatever let go of it said so. */
export async function keepRemoval(
    ctx: GroupContext,
    groupId: string,
    removal: KeptRemoval,
    still = false,
) {
    const began = ctx.session?.();
    const { envelope } = await ctx.rpc('groupStoreSeal', {
        userId: ctx.userId,
        groupId,
        store: 'removals',
        value: removal,
    });
    if (still && !(await hasRemoval(ctx, groupId, removal.id))) return false;
    sameSession(ctx, began);
    await ctx.store.putRemoval({ id: removal.id, userId: ctx.userId, groupId, envelope });
    return true;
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
 * The removals kept on this device, for whoever only looks. One that no longer opens can never go on,
 * so isn't one (loadRemovals lets go of it, and says so); a worker that fails for another reason
 * throws, never read as none.
 */
export async function keptRemovals(ctx: GroupContext, groupId: string) {
    const rows = await ctx.store.removals(ctx.userId, groupId);
    const kept = await Promise.all(rows.map((row) => open(ctx, row)));
    return kept.filter((removal) => removal !== null).filter((removal) => !removal.out);
}

/* Whom they are about, with their first name. */
export const beingRemoved = async (ctx: GroupContext, groupId: string) =>
    new Map((await keptRemovals(ctx, groupId)).map(({ userId, first }) => [userId, first]));

/*
 * A member list would take in the keys of someone whose removal a manager confirmed here (`people`,
 * by first name), or what is due would be signed beside a call of theirs that has no answer yet: that
 * removal goes first. Thrown before anything is kept or sent, so their entry stays the one it was
 * confirmed over.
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
 * read since no longer has them. A call may have landed long ago, and they were let in again. Kept
 * until then: where that list couldn't be read, the next one says it.
 */
export async function sayRemoved(
    ctx: GroupContext,
    groupId: string,
    ended: readonly KeptRemoval[],
    view: GroupView,
) {
    for (const { landed: _, ...removal } of ended) {
        const { id, userId, first, family } = removal;
        const gone = !activeEntry(view, userId);
        // Done by the next pass (continueRemovals): a sync waits for nothing but its own family.
        if (gone && asksOfLinks(ctx, removal))
            await keepRemoval(ctx, groupId, {
                ...removal,
                out: {
                    folders: Object.keys(view.areas),
                    left: entryOf(view, userId)?.sinceVersion,
                },
            });
        else await ctx.store.deleteRemoval(id);
        if (gone) ctx.removalEnded?.(removedWords(first, family), true);
    }
}

/* Whether something was chosen for links of theirs that no call has told the server. */
const asksOfLinks = (ctx: GroupContext, { addLinks }: KeptRemoval) =>
    Boolean(ctx.settleLinks && addLinks && (addLinks.keep.length || addLinks.stop.length));

/*
 * Lets go of a removal whose person is out. They may have left by themselves, or another manager's
 * device taken them off the list: what was chosen for their links here is done first, and kept until
 * there was an answer, for as long as a removal would be.
 */
export async function letOut(
    ctx: GroupContext,
    groupId: string,
    removal: KeptRemoval,
    folders: readonly string[],
    /* The member list as it is now; without one it is done the next time. */
    now: () => Promise<GroupView | null>,
) {
    if (!asksOfLinks(ctx, removal)) return ctx.store.deleteRemoval(removal.id);
    const out = { ...removal, out: { folders: [...folders] } };
    await keepRemoval(ctx, groupId, out);
    const view = await now();
    if (view) await settleOut(ctx, groupId, out, view);
}
/* Goes on with one, over the member list as it is now: a folder that gives no answer waits for the next time. */
export async function settleOut(
    ctx: GroupContext,
    groupId: string,
    removal: KeptRemoval,
    view: GroupView,
) {
    const entry = entryOf(view, removal.userId);
    const { folders, left } = removal.out!;
    const gone = entry?.status === 'left' ? entry.sinceVersion : undefined;
    // Let in again since, and perhaps gone again: what becomes of their links then is asked anew.
    const another =
        entry?.status === 'active' ? !holdsTo(removal, entry) : left !== undefined && gone !== left;
    if (another || tooLongAgo(ctx, removal) || !asksOfLinks(ctx, removal))
        return ctx.store.deleteRemoval(removal.id);
    // Which departure it is for is kept before anything is asked: a tab may close in between.
    const keep = (still: readonly string[]) =>
        keepRemoval(ctx, groupId, { ...removal, out: { folders: [...still], left: gone } }, true);
    if (left === undefined) await keep(folders);
    const open = await ctx.settleLinks!(folders, removal.addLinks!).catch(() => folders);
    if (!open.length) return ctx.store.deleteRemoval(removal.id);
    await keep(open);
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
 * manage the family any more, or confirmed it too long ago; as a code for stoppedWords. Null while it may.
 */
export function lapsedFor(ctx: GroupContext, removal: KeptRemoval, view: GroupView) {
    if (!activeEntry(view, ctx.userId)?.roles.includes('members')) return 'forbidden';
    return tooLongAgo(ctx, removal) ? 'too-long' : null;
}

export function tooLongAgo(ctx: GroupContext, removal: KeptRemoval) {
    const now = ctx.now().getTime();
    return now - (removal.at ?? now) > GOES_ON_MS;
}

/* What no other press mends before somebody else did something: said with why (refusalCopy). */
const NEEDS_MORE = ['root-mid-rotation', 'last-holder', 'organizer', 'too-large'];

/* Everyone who stays gets the folders' new keys: another member the page offers Continue for is let back in first. */
export const continueWords = ({ first }: Pick<KeptRemoval, 'first'>) =>
    `Someone’s account changed. Press Continue first, then remove ${first}.`;

/*
 * Why a removal nobody was waiting on stopped for good: whoever reads it no longer has its sheet open,
 * so it always names them. `said`: the server's own sentence, which for a plan they pay for is what to
 * do about it.
 */
export function stoppedWords(
    { first, family }: Pick<KeptRemoval, 'first' | 'family'>,
    code: string,
    data: unknown,
    said?: string,
) {
    if (code === 'lost') return noticeCopy({ kind: 'changes-lost', groupId: '', count: 1 }, family);
    if (code === 'ends-lapsed')
        return `${first} wasn’t removed: that would end a plan they pay for. Remove them again to confirm.`;
    if (code === 'continue') return continueWords({ first });
    if (code === 'payer')
        return said
            ? `${notRemoved({ first, family }, false)} ${said}`
            : refusalCopy(code, data, { family, person: first });
    if (NEEDS_MORE.includes(code))
        return `${notRemoved({ first, family }, false)} ${refusalCopy(code, data, { family })}`;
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
