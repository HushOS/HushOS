import type { CryptoResults, GroupView } from '@hushos/crypto';
import { keyCommitment, pinKeysOfServed } from '@hushos/crypto/pins';
import {
    GroupApiError,
    isNotMember,
    isRefusal,
    lapsedPlansIn,
    NO_ANSWER,
    type LapsedPlanNamed,
} from './api';
import type { GroupContext } from './context';
import { errorCopy, namesInWords, refusalCopy } from './copy';
import {
    activeEntry,
    beingRemoved,
    continueWords,
    demotedEntry,
    goesOn,
    hasRemoval,
    holdsTo,
    keepRemoval,
    lapsedFor,
    tooLongAgo,
    loadRemovals,
    RemovalFirst,
    removedWords,
    sameEntry,
    stoppedWords,
    type FamilyEntry,
    type KeptRemoval,
    waits,
} from './kept-removals';
import {
    allNewKeys,
    ContinueFirst,
    FOLD_IN_PER_CALL,
    tooManyKeys,
    unlinkedMembers,
    writersFor,
    foldInCalls,
    owedKeys,
    changedMembers,
    fillGrants,
    loadOutbox,
    markDepartedLeft,
    renewHold,
    noneBeingRemoved,
    resealFolded,
    sessionOver,
    stageChange,
    takingKeys,
    type FoldInMember,
    type RemovalStage,
    type StageBuild,
    type StageOutcome,
} from './outbox';
import {
    fetchIdentities,
    openGroupKey,
    syncGroup,
    syncLocked,
    type AreaState,
    type SyncResult,
} from './sync';
import { waitsForList, waitsForUpdate } from './walks';

/*
 * Taking someone out of a family, and the work a manager's device does on its
 * own (1c step 7; the plan's section 2 "Remove", "Leave", "Areas" and
 * "Successions"; docs/groups-server.md 3 and 8).
 *
 * A removal goes hold, finish, remove, in that order: the hold (route 27)
 * stops the person's Drive writes, epoch draws and rotation starts in the
 * family's folders, so they can no longer put a node above the drawn target
 * epoch or start a walk the removal must wait on; then any walk already
 * running in a folder is finished; only then is the roster marking them left
 * staged, with every folder rotated, the succession when they managed the
 * family, and the grants, in one call (route 19). The walk of each folder
 * that follows runs in the background (lib/families/spaces.ts), from the server's
 * state, so it resumes after a reload.
 */

export type RemovalStep = 'demote' | 'hold' | 'finish' | 'remove';

export type RemovalOutcome =
    | { status: 'removed' }
    /*
     * Someone paused this person's changes (route 27 answered held). `heldBy`
     * is who, as route 3's `due.holds` lists it, or null when it does not say:
     * the client names nobody it was not told of. When it is the person being
     * removed and they manage the family too, the way out is to stop them
     * managing first (`demoteFirst`), which ends every hold they placed
     * (groups-server 8, "Equal holders race").
     */
    | { status: 'held'; heldBy: string | null; targetManages: boolean }
    /* They are not an active member any more (left, removed by someone else meanwhile). */
    | { status: 'changed' }
    /*
     * The server said the member list moved (`members-changed`) while they are still an active
     * member, or it couldn't be read again: nothing was changed, and the remover looks again.
     * Never said as them being gone.
     */
    | { status: 'moved' }
    /* Kept on this device and sent again later: an unknown outcome, or a fix it could not make now. */
    | { status: 'pending'; message: string }
    /* `code`: why, where the server or this device has one, for what is said without the sheet (stoppedWords). */
    | { status: 'failed'; message: string; code?: string }
    /* This person is not in the family any more. */
    | { status: 'wiped' }
    /*
     * They pay for the family's plans that give nothing (asked first, or route 19 answered
     * `ends-lapsed`): those end at once when they are removed, so the removal waits for the
     * remover to confirm them, by id (`endsLapsed`). Nothing was changed: asked before any
     * demotion, hold or walk. `carried` goes on once they're confirmed.
     */
    | { status: 'ends-lapsed'; plans: LapsedPlanNamed[]; carried: KeptRemoval };

const MAX_REBUILDS = 3;
/* How much of a hold's 15 minutes the reads made under it may take; past it, it is placed and they are made again. */
const HOLD_TRUSTED_MS = 10 * 60_000;

function manages(view: GroupView | null, userId: string) {
    const entry = view?.members.find((member) => member.userId === userId);
    return Boolean(entry && entry.status === 'active' && entry.roles.includes('members'));
}

/*
 * The server's `members-changed`, said as what the family is now (read again, so the page shows
 * it too): this account let go of is wiped, the person no longer active is changed, one who left
 * and isn't marked so yet waits for that, and anything else (still active, or a read that didn't
 * answer) is moved, never "isn't in the family" about someone who is.
 */
async function membersChanged(
    ctx: GroupContext,
    groupId: string,
    turn: Turn,
): Promise<RemovalOutcome> {
    const { userId, family } = turn.removal;
    const synced = await syncGroup(ctx, groupId, { own: userId }).catch(() => null);
    if (synced?.status === 'wiped') return { status: 'wiped' };
    const now = synced?.status === 'accepted' ? activeEntry(synced.view, userId) : null;
    if (synced?.status === 'accepted' && !now) return { status: 'changed' };
    // Not read, or still as confirmed: nothing says that this removal mustn't be made.
    turn.undecided = !now || holdsTo(turn.removal, now);
    if (!now) return { status: 'moved' };
    // They left a moment ago: the next look marks them left.
    if ((await ctx.api.group(groupId)).due?.markLeft?.includes(userId))
        return { status: 'pending', message: carriesOn(family) };
    return { status: 'moved' };
}

const continueFirst = (removal: KeptRemoval): RemovalOutcome => ({
    status: 'failed',
    code: 'continue',
    message: continueWords(removal),
});
/*
 * The same, where this step found whose keys no link leads to: offered on the page as well. `view`: where
 * it looked at some alone, everybody else's are looked at too, since Continue takes in all or none.
 */
async function offerContinue(
    ctx: GroupContext,
    groupId: string,
    removal: KeptRemoval,
    userIds: readonly string[],
    view?: GroupView,
) {
    const all = async () =>
        view ? unlinkedMembers(ctx, groupId, view, await fetchIdentities(ctx, groupId)) : [];
    const others = await all().catch((error): string[] => {
        if (sessionOver(error)) throw error;
        return [];
    });
    ctx.waitsForContinue?.(groupId, [...new Set([...userIds, ...others])]);
    return continueFirst(removal);
}

const TRY_AGAIN = 'Something went wrong. Try again in a moment.';
const carriesOn = (family: string) =>
    `This isn’t finished. HushOS carries on the next time you open ${family}.`;

/* A stageChange outcome other than landed, as a removal says it (`changed`: a members-changed answer's). */
async function failure(
    staged: StageOutcome,
    turn: Turn,
    changed: () => Promise<RemovalOutcome>,
): Promise<RemovalOutcome | null> {
    const { family } = turn.removal;
    // The outbox's own reason is a sentence of its own (often the transport's), never spliced in.
    const later: RemovalOutcome = { status: 'pending', message: carriesOn(family) };
    if (staged.status === 'not-synced') {
        if (staged.sync.status === 'wiped') return { status: 'wiped' };
        turn.undecided = true;
        return {
            status: 'failed',
            message:
                staged.sync.status === 'fork'
                    ? `${family} looks different on this device.`
                    : `Couldn’t check ${family}. Try again.`,
        };
    }
    if (staged.status !== 'sent') {
        turn.undecided = true;
        return { status: 'failed', message: 'Nothing was changed.' };
    }
    const { outcome } = staged;
    switch (outcome.status) {
        case 'landed':
            return null;
        case 'pending':
            return later;
        case 'wiped':
            return { status: 'wiped' };
        case 'membership-moved':
            return goesOn(outcome.code) ? later : await changed();
        case 'stale':
            turn.undecided = true;
            return { status: 'failed', message: refusalCopy('stale', outcome.data, { family }) };
        case 'refused': {
            if (outcome.code === 'ends-lapsed')
                return {
                    status: 'ends-lapsed',
                    plans: lapsedPlansIn(outcome.data),
                    carried: turn.removal,
                };
            if (goesOn(outcome.code)) return later;
            turn.undecided = waits(outcome.code);
            return {
                status: 'failed',
                code: outcome.code,
                // Whoever pays is the person being removed: the server says how that stands.
                message:
                    outcome.code === 'payer'
                        ? outcome.message
                        : refusalCopy(outcome.code, outcome.data, { family }),
            };
        }
        default:
            turn.undecided = true;
            return { status: 'failed', message: 'Nothing was changed.' };
    }
}

/* The member list no longer has them as the manager confirmed: thrown before anything is signed over it. */
class NotConfirmed extends Error {
    constructor(readonly present: boolean) {
        super('Not the membership confirmed.');
    }
}

/* It was let go of while it went on by itself (another tab's sync heard its refusal, and said so). */
class LetGo extends Error {}

/* What ends with nothing definite said: no answer, the server's for now, or a wait for an update or a folder's list. */
function transient(error: unknown) {
    const { status, name } = (error ?? {}) as { status?: unknown; name?: unknown };
    if (typeof status === 'number')
        return status === 0 || [408, 426, 429].includes(status) || status >= 500;
    return (
        name === 'TimeoutError' ||
        waitsForUpdate(error) ||
        waitsForList(error) ||
        errorCopy(error) === NO_ANSWER
    );
}

/* The server's answer that this removal can't be made; a failure of anything else on the way isn't one. */
const saidNo = (error: unknown) => isRefusal(error) && !waits(error.code);

type RemovalOptions = {
    /*
     * Their entry as the page showed it when the manager confirmed (GroupView's): the removal is
     * held to exactly that, so somebody who left and was let in again in between stays.
     */
    confirmed: FamilyEntry;
    first?: string;
    family?: string;
    /* Take managing the family from them first (see removeInTurn). */
    demoteFirst?: boolean;
    /* The lapsed plans (ids) this person pays for that the remover confirmed end. */
    endsLapsed?: string[];
    /* The removal `ends-lapsed` handed back: it goes on as it was, with the plans confirmed since. */
    carried?: KeptRemoval;
    onStep?: (step: RemovalStep) => void;
};

/* One removal's turn: it as it was last kept, and whether it failed with nothing said for good. */
type Turn = { removal: KeptRemoval; pressed: boolean; undecided: boolean };

/* One removal of a family at a time in this browser, whether pressed or going on by itself. */
const inRemovalTurn = <T>(ctx: GroupContext, groupId: string, work: () => Promise<T>) =>
    ctx.lock(`removal:${groupId}`, work);

/* Removes `confirmed` from the family (removeInTurn), kept on this device until it ended (removeKept). */
export function removeMember(
    ctx: GroupContext,
    groupId: string,
    options: RemovalOptions,
): Promise<RemovalOutcome> {
    const { confirmed, carried, endsLapsed = [], onStep } = options;
    const { userId } = confirmed;
    return inRemovalTurn(ctx, groupId, async () => {
        const before = (await loadRemovals(ctx, groupId)).removals.find(
            (kept) => kept.userId === userId,
        );
        const removal: KeptRemoval =
            carried?.userId === userId
                ? { ...carried, endsLapsed, outboxId: null }
                : {
                      v: 1,
                      // Pressed again: the call kept for the earlier press is still this removal's,
                      // and so is the entry its own demotion was to leave.
                      id: before?.id ?? crypto.randomUUID(),
                      userId,
                      first: options.first ?? 'They',
                      family: options.family ?? 'The family',
                      endsLapsed,
                      demote: options.demoteFirst ?? false,
                      confirmed,
                      demoted:
                          before && sameEntry(before.confirmed, confirmed) ? before.demoted : null,
                      outboxId: before?.outboxId ?? null,
                  };
        return removeKept(ctx, groupId, removal, { pressed: true, onStep });
    });
}

/*
 * One removal, kept from before its first question until it ended for good. It stays only where there
 * was no answer or an update of HushOS is needed, or while a call of it is unresolved, and is then
 * `pending`, which the sheet says. Any other end lets go of it: after a "Try again" only a new press
 * removes anyone (`pressed`). One that went on by itself was said to be kept, so only the server's no
 * (`saidNo`), or another membership than the one confirmed, ends it; whatever else stops it leaves it
 * for the next time, but never for ever: it lapses (lapsedFor). It is then said that they weren't
 * removed. An account locked, or a tab closed, part way leaves it too. One going on by itself is only
 * ever the one the store has: let go of since `asked` was read, it is over and was said to be.
 */
async function removeKept(
    ctx: GroupContext,
    groupId: string,
    asked: KeptRemoval,
    { pressed, onStep }: { pressed: boolean; onStep?: (step: RemovalStep) => void },
): Promise<RemovalOutcome> {
    const began = ctx.session?.();
    // Counted from the press; one kept without a time from now, as one a clock set back since put ahead.
    const now = ctx.now().getTime();
    const at = pressed ? now : Math.min(asked.at ?? now, now);
    const turn: Turn = { removal: { ...asked, at }, pressed, undecided: false };
    // A press is noted at once: whatever holds the family's lock now looks for it before it signs.
    if (pressed) await keepRemoval(ctx, groupId, turn.removal);
    // Then under that lock, as every sync that may let go of it.
    if (!(await ctx.lock(groupId, () => keepRemoval(ctx, groupId, turn.removal, !pressed))))
        return { status: 'changed' };
    const later: RemovalOutcome = { status: 'pending', message: carriesOn(asked.family) };
    let outcome: RemovalOutcome;
    try {
        outcome = await removeInTurn(ctx, groupId, turn, onStep);
        if (turn.undecided && !pressed) outcome = later;
    } catch (error) {
        if (error instanceof LetGo) return { status: 'changed' };
        if (error instanceof NotConfirmed)
            outcome = { status: error.present ? 'moved' : 'changed' };
        else if (isNotMember(error)) {
            await syncGroup(ctx, groupId);
            return { status: 'wiped' };
        } else if (ctx.session?.() !== began) throw error;
        else if (transient(error) || (await unresolved(ctx, groupId, turn.removal)))
            outcome = later;
        else if (pressed) {
            await ctx.store.deleteRemoval(asked.id);
            throw error;
        } else if (saidNo(error))
            outcome = {
                status: 'failed',
                code: (error as GroupApiError).code ?? undefined,
                message: errorCopy(error, { family: asked.family }),
            };
        else outcome = later;
    }
    if (outcome.status !== 'pending') await ctx.store.deleteRemoval(asked.id);
    return outcome;
}

/* Whether a call of this removal is still kept: it may have landed, and is sent again as it is. What can't be read counts. */
async function unresolved(ctx: GroupContext, groupId: string, removal: KeptRemoval) {
    try {
        return (await loadOutbox(ctx, groupId)).entries.some(
            ({ id, route }) =>
                id === removal.outboxId ||
                (route.kind === 'remove' && route.userId === removal.userId),
        );
    } catch {
        return true;
    }
}

/*
 * The removals that stopped part way, each as it was confirmed, after a sync on the device that kept
 * them (lib/families/family-work.ts), a manager's still or not: one of someone who isn't any more is
 * let go of there. Whoever has other keys than the list names goes first: removing anyone else would
 * take those in (RemovalFirst). Before all go those only to be let go of: kept too long, or of a
 * membership that is another one now. True when one ended, so the family is read again.
 */
export async function continueRemovals(
    ctx: GroupContext,
    groupId: string,
    family: string,
): Promise<boolean> {
    if (!ctx.rotations || (await ctx.store.removals(ctx.userId, groupId)).length === 0)
        return false;
    return inRemovalTurn(ctx, groupId, async () => {
        let { removals, lost } = await loadRemovals(ctx, groupId);
        if (lost > 0) ctx.removalEnded?.(stoppedWords({ first: '', family }, 'lost', null), false);
        let ended = false;
        let changed: readonly string[] = [];
        let synced: SyncResult | null = null;
        if (removals.length > 1) {
            changed = (await ctx.api.group(groupId)).due?.foldIn ?? [];
            synced = await syncGroup(ctx, groupId);
            // That sync sends the calls kept for them, and lets go of one the server refused.
            const before = removals.length;
            ({ removals } = await loadRemovals(ctx, groupId));
            ended = removals.length < before;
        }
        const over = async (removal: KeptRemoval) => {
            if (tooLongAgo(ctx, removal)) return true;
            if (synced?.status !== 'accepted') return false;
            const now = activeEntry(synced.view, removal.userId);
            return !(now && holdsTo(removal, now)) && !(await unresolved(ctx, groupId, removal));
        };
        const turns = await Promise.all(
            removals.map(async (removal) => ({
                removal,
                turn: (await over(removal)) ? 0 : changed.includes(removal.userId) ? 1 : 2,
            })),
        );
        for (const { removal } of turns.sort((a, b) => a.turn - b.turn)) {
            const outcome = await removeKept(ctx, groupId, removal, { pressed: false });
            if (outcome.status === 'pending' || outcome.status === 'wiped') break;
            ended = true;
            const words = continuedWords(outcome, removal);
            if (words) ctx.removalEnded?.(words, outcome.status === 'removed');
        }
        return ended;
    });
}

/*
 * How one that went on by itself ended; null for someone found gone already. No sheet is open that
 * says whom it was about, so the words do.
 */
function continuedWords(outcome: RemovalOutcome, removal: KeptRemoval) {
    const { first, family } = removal;
    switch (outcome.status) {
        case 'removed':
            return removedWords(first, family);
        case 'failed':
            return stoppedWords(removal, outcome.code ?? '', null, outcome.message);
        case 'moved':
            return stoppedWords(removal, 'members-changed', null);
        case 'ends-lapsed':
            return stoppedWords(removal, 'ends-lapsed', null);
        case 'held':
            return heldWords(first, family);
        default:
            return null;
    }
}

/*
 * Hold, finish, remove, held at every step to the membership confirmed. A removal's `demote` takes
 * `members` from them before the hold (the equal-holders way out: once they no longer manage the
 * family, every hold they placed ends, and they can no longer rewrite a folder's documents to keep
 * the removal stale).
 */
async function removeInTurn(
    ctx: GroupContext,
    groupId: string,
    turn: Turn,
    onStep?: (step: RemovalStep) => void,
): Promise<RemovalOutcome> {
    const { userId, family, demote, endsLapsed } = turn.removal;
    const own = userId;
    const changed = () => membersChanged(ctx, groupId, turn);
    const later: RemovalOutcome = { status: 'pending', message: carriesOn(family) };
    const rotations = ctx.rotations;
    if (!rotations)
        return { status: 'failed', message: 'Open the family’s folders, then try again.' };
    const unsure = (message: string): RemovalOutcome => {
        turn.undecided = true;
        return { status: 'failed', message };
    };
    const couldntCheck = () => unsure(`Couldn’t check ${family}. Try again.`);
    const note = async (change: Partial<KeptRemoval>) => {
        turn.removal = { ...turn.removal, ...change };
        if (!(await keepRemoval(ctx, groupId, turn.removal, !turn.pressed))) throw new LetGo();
    };
    const requireConfirmed = (view: GroupView) => {
        const now = activeEntry(view, userId);
        if (!now || !holdsTo(turn.removal, now)) throw new NotConfirmed(Boolean(now));
        return now;
    };
    /* Every call this turn signs: over the member list confirmed, and noted with the removal before it is kept. */
    const stage: RemovalStage = {
        userId,
        over: async (view) => void requireConfirmed(view),
        link: (outboxId) => note({ outboxId }),
    };

    const earlier = await unresolved(ctx, groupId, turn.removal);
    // Going on by itself, the end of a call kept for it is its own, as in any other sync, and said there.
    let synced = await syncGroup(ctx, groupId, turn.pressed ? { own } : {});
    if (synced.status === 'wiped') return { status: 'wiped' };
    if (!turn.pressed && !(await hasRemoval(ctx, groupId, turn.removal.id))) throw new LetGo();
    if (synced.status !== 'accepted') return couldntCheck();
    // A call kept for an earlier press went with that sync: its landing is this removal's too.
    if (earlier && !activeEntry(synced.view, userId)) return { status: 'removed' };
    const waiting = await unresolved(ctx, groupId, turn.removal);
    if (!turn.pressed && !waiting && activeEntry(synced.view, userId)) {
        const code = lapsedFor(ctx, turn.removal, synced.view);
        if (code)
            return { status: 'failed', code, message: stoppedWords(turn.removal, code, null) };
    }
    requireConfirmed(synced.view);
    // Still no answer to it: nothing new is signed beside it.
    if (waiting) return later;

    /*
     * Whoever left and isn't marked so yet. A list that keeps the one being removed gives them the
     * folders' new keys, so theirs would have to be judged; nobody accepts someone's keys to remove
     * them. With new keys of theirs, one list therefore marks the departed and removes them
     * (`together`).
     */
    const others = async () => {
        if (synced.status !== 'accepted')
            throw new Error('Nothing is removed over no member list.');
        const { view } = synced;
        const [identities, detail] = await Promise.all([
            fetchIdentities(ctx, groupId),
            ctx.api.group(groupId),
        ]);
        const departed = (detail.due?.markLeft ?? []).filter((id) => activeEntry(view, id));
        const moved = await changedMembers(view, identities, new Set(departed));
        return {
            departed,
            together: departed.length > 0 && moved.some((member) => member.userId === userId),
        };
    };

    /* The family as it is now, for the next try; what the removal came to when it needs none. */
    const resynced = async (): Promise<RemovalOutcome | null> => {
        const again = await syncGroup(ctx, groupId, { own });
        if (again.status !== 'accepted')
            return failure({ status: 'not-synced', sync: again }, turn, changed);
        synced = again;
        if (!activeEntry(synced.view, userId)) return { status: 'removed' };
        requireConfirmed(synced.view);
        return null;
    };
    /*
     * Marked left first (with every folder rotated), then the removal again; if they left
     * themselves meanwhile, marking them left is the whole removal. `again`: their keys are new since
     * they were looked at, so one list marks the departed and removes them.
     */
    const markedLeft = async (departed: string[]): Promise<RemovalOutcome | 'again' | null> => {
        const here = synced.status === 'accepted' ? synced.view : null;
        const still = departed.filter((id) => here && activeEntry(here, id));
        // Another manager's device marked them meanwhile: nothing to write, only the family to read.
        if (still.length === 0) return resynced();
        let marked: Awaited<ReturnType<typeof markDepartedLeft>>;
        try {
            marked = await markDepartedLeft(ctx, groupId, still, stage);
        } catch (error) {
            if (!(error instanceof RemovalFirst)) throw error;
            return error.people.has(userId) ? 'again' : later;
        }
        if (marked.status === 'nothing' && marked.needsCheck.length > 0)
            return offerContinue(ctx, groupId, turn.removal, marked.needsCheck);
        if (marked.status !== 'sent' || marked.outcome.status !== 'landed') {
            const stopped = await failure(marked as StageOutcome, turn, changed);
            return stopped ?? { status: 'failed', message: 'Nothing was changed.' };
        }
        return departed.includes(userId) ? { status: 'removed' } : resynced();
    };

    const leaving = await others();
    if (leaving.departed.includes(userId)) {
        // They left by themselves meanwhile: marking them left is the whole removal.
        const ended = await markedLeft(leaving.departed);
        return !ended || ended === 'again' ? later : ended;
    }

    // Asked first, before anything changes (a demotion, a hold, a walk): the plans they pay for
    // that give nothing, which removing them ends. One not yet confirmed stops here; a plan that
    // can't be ended (a checkout waiting on the bank, one paid again just now) is said as it is.
    let preview: { plans: LapsedPlanNamed[] };
    try {
        preview = await ctx.api.removalPreview(groupId, userId);
    } catch (error) {
        if (error instanceof GroupApiError && error.code === 'payer')
            return { status: 'failed', code: error.code, message: error.message };
        throw error;
    }
    const agreed = new Set(endsLapsed);
    if (preview.plans.some((plan) => !agreed.has(plan.id)))
        return { status: 'ends-lapsed', plans: preview.plans, carried: turn.removal };

    // With a departure waiting on a list that would keep them, the removal takes the role as well.
    if (demote && manages(synced.view, userId) && !leaving.together) {
        onStep?.('demote');
        // A change of roles is signed with the keys the list names: this account's own new ones
        // go on it first.
        const detail = await ctx.api.group(groupId);
        const renewed = detail.due?.foldIn ?? [];
        const owed = owedKeys(detail);
        const first = renewed.filter((id) => id === ctx.userId || owed.has(id));
        // Owed a folder's key, and with new keys: no list lands before one that takes those in, and a
        // removal kept here holds that one up. It ends, and the next check lists them, or offers Continue.
        // The same where everyone's new keys go on it at once (allNewKeys).
        const together = owed.has(userId) || tooManyKeys(synced.view, first.length);
        if (renewed.includes(userId) && together) {
            const member = (await fetchIdentities(ctx, groupId)).get(userId);
            const entry = activeEntry(synced.view, userId)!;
            const { foldInEntry } = await import('@hushos/crypto/group-trust');
            const linked =
                !member?.identity ||
                !(await foldInEntry(entry, member.identity, member.links, 1)).needsCheck;
            if (linked) return { status: 'failed', message: TRY_AGAIN };
            return offerContinue(ctx, groupId, turn.removal, [userId], synced.view);
        }
        if (renewed.includes(ctx.userId)) {
            // With whoever has to go with them (foldInCalls).
            const mine = await foldInSome(ctx, groupId, first, stage);
            if (mine.needsCheck.length > 0) {
                return offerContinue(ctx, groupId, turn.removal, mine.needsCheck, synced.view);
            }
            if (!mine.staged || mine.staged.status === 'nothing') return later;
            const stopped = await failure(mine.staged, turn, changed);
            if (stopped) return stopped;
        }
        const entry = activeEntry(synced.view, userId)!;
        let demoted: StageOutcome;
        try {
            demoted = await stageChange(
                ctx,
                groupId,
                {
                    kind: 'roles',
                    userId,
                    roles: entry.roles.filter((role) => role !== 'members'),
                },
                {
                    removal: {
                        ...stage,
                        // The entry this leaves if it lands, kept before it is signed.
                        over: async (view) =>
                            note({
                                demoted: demotedEntry(requireConfirmed(view), view.rosterVersion),
                            }),
                    },
                },
            );
        } catch (error) {
            if (error instanceof ContinueFirst) return continueFirst(turn.removal);
            // Owed to the very person, since a moment ago.
            if (error instanceof RemovalFirst) return later;
            throw error;
        }
        const stopped = await failure(demoted, turn, changed);
        if (stopped) return stopped;
        // Read again: the view from before the demotion would still say they manage the family.
        synced = await syncGroup(ctx, groupId, { own });
        if (synced.status === 'wiped') return { status: 'wiped' };
        if (synced.status !== 'accepted') return couldntCheck();
        requireConfirmed(synced.view);
    }

    onStep?.('hold');
    /* The hold placed, or placed again; a refusal ends the removal with what it means. */
    const hold = async (): Promise<RemovalOutcome | null> => {
        const refused = await renewHold(ctx, groupId, userId);
        if (!refused) return null;
        if (refused.code === 'held')
            return {
                status: 'held',
                heldBy: await whoHolds(ctx, groupId),
                // Not offered to be stopped managing first where that can't land either: someone
                // else left, and marking them left needs the folders this manager is kept from.
                targetManages:
                    synced.status === 'accepted' &&
                    manages(synced.view, userId) &&
                    !(await others()).together,
            };
        if (refused.code === 'members-changed') return changed();
        if (transient(refused)) return later;
        turn.undecided = !saidNo(refused);
        return {
            status: 'failed',
            code: refused.code ?? undefined,
            message: refusalCopy(refused.code ?? '', refused.data, { family }),
        };
    };
    const paused = await hold();
    if (paused) return paused;

    // Finish: a walk running in a folder would make the removal answer `rotating`, and one that
    // re-keyed anything cannot be taken over (groups-server 8). Said as a step only when a walk
    // was running: otherwise nothing was finished.
    synced = await syncGroup(ctx, groupId, { own });
    if (synced.status === 'wiped') return { status: 'wiped' };
    if (synced.status !== 'accepted') return couldntCheck();
    requireConfirmed(synced.view);
    let finishing = false;
    for (const area of synced.areas) {
        const running = area.view.rotation;
        if (!running) continue;
        if (!finishing) onStep?.('finish');
        finishing = true;
        // Placed again before each folder's walk: walks of large folders add up past 15 minutes.
        const lapsed = await hold();
        if (lapsed) return lapsed;
        // The walk keeps every writer's record re-keyed, the person being removed included:
        // their records never come back as the walker's, whatever the committed chain says.
        await rotations.finish(groupId, {
            workspaceId: area.workspaceId,
            rotationId: running.id,
            nodeId: running.nodeId,
            targetEpoch: running.targetEpoch,
        });
    }

    onStep?.('remove');
    for (let attempt = 0; attempt < MAX_REBUILDS; attempt++) {
        const areas = Object.keys(synced.view.areas).map((workspaceId) => ({
            workspaceId,
            kinds: [],
        }));
        // Anyone who left meanwhile is marked left first: the lists of shares read below count as
        // seen only while everyone on the member list is still here, and the removal itself is
        // refused until then (left-due).
        // Not where the one being removed has other keys now (`together`): the removal itself marks
        // whoever left then, and what is on those lists isn't counted as seen.
        const { departed, together } = await others();
        if (departed.length > 0 && !together) {
            const ended = await markedLeft(departed);
            if (ended === 'again') continue;
            if (ended) return ended;
        }
        // The hold placed again right before the folders are read: a long finish (or a rebuild
        // round) must not let it lapse. What they shared until then outlives them, so the lists are
        // read under it, while the member list still has them; again if it could have run out.
        let seen: 'seen' | 'left' | undefined;
        for (let reads = 0; reads < MAX_REBUILDS; reads++) {
            // Counted from before it is asked: the server's own count starts before its answer gets here.
            const placed = Date.now();
            const lapsed = await hold();
            if (lapsed) return lapsed;
            if (together) break;
            // Read past the hold, they count for nothing and stop nothing, as with no answer.
            const holds = () => Date.now() - placed <= HOLD_TRUSTED_MS;
            seen = await rotations.seeShares?.(groupId, synced.view, holds).catch(() => undefined);
            if (holds()) break;
        }
        if (seen === 'left') {
            // Someone left while they were read, so nothing was kept: marked left on the next try.
            const ended = await resynced();
            if (ended) return ended;
            continue;
        }
        const left = together ? departed : [];
        const read = await rotations.read(groupId, areas);
        let members: FoldInMember[] = [];
        const removing = stageChange(
            ctx,
            groupId,
            async (view, identities) => {
                members = await changedMembers(view, identities, new Set([...left, userId]));
                return {
                    kind: 'remove',
                    userId,
                    rotations: read,
                    ...(endsLapsed.length ? { endsLapsed } : {}),
                    members,
                    ...(together ? { left } : {}),
                    ...(await takingKeys(ctx, groupId, members)),
                };
            },
            {
                writers: await rotations.writers(groupId),
                // The server answered `rotating`: a walk that started meanwhile is finished first.
                walking: (running) => onStep?.(running ? 'finish' : 'remove'),
                removal: stage,
            },
        );
        let staged: StageOutcome;
        try {
            staged = await removing;
        } catch (error) {
            if (error instanceof RemovalFirst) return later;
            throw error;
        }
        if (staged.status === 'sent' && staged.outcome.status === 'membership-moved') {
            // left-due: someone left since they were asked for, and is marked so on the next try.
            if (staged.outcome.code !== 'left-due') return changed();
        } else if (staged.status === 'sent' && staged.outcome.status === 'stale') {
            // Another manager's change landed first: built again on top of it.
        } else {
            if (staged.status === 'nothing' && staged.needsCheck.length > 0)
                return offerContinue(ctx, groupId, turn.removal, staged.needsCheck);
            const stopped = await failure(staged, turn, changed);
            if (!stopped) await resealFolded(ctx, staged, members);
            return stopped ?? { status: 'removed' };
        }
        const ended = await resynced();
        if (ended) return ended;
    }
    return unsure(`${family} kept changing. Try again in a moment.`);
}

/* Who paused this manager, so `first` wasn't removed; nobody is named on a guess. */
export const heldWords = (first: string, family: string, holder?: string | null) =>
    holder
        ? `${holder} paused your changes in ${family}, so ${first} wasn’t removed. Ask ${holder}, or try later.`
        : `Your changes in ${family} are paused, so ${first} wasn’t removed. Ask another manager, or try later.`;

/* Who holds this person, from route 3's `due.holds` (listed to every holder); null when unknown. */
async function whoHolds(ctx: GroupContext, groupId: string) {
    try {
        const holds = (await ctx.api.group(groupId)).due?.holds ?? [];
        const mine = holds.filter((hold) => hold.userId === ctx.userId);
        return mine.length === 1 ? (mine[0]!.heldBy ?? null) : null;
    } catch {
        return null;
    }
}

/*
 * "Replace keys" on a family folder (route 24): a new key for the folder on
 * the member list, its top folder re-keyed and its documents sealed again in
 * the same call, then walked in the background like a removal's.
 */
export async function replaceKeys(ctx: GroupContext, groupId: string, workspaceId: string) {
    const rotations = ctx.rotations;
    if (!rotations) throw new Error('Open the family’s folders, then try again.');
    const [rotation] = await rotations.read(groupId, [{ workspaceId, kinds: [] }]);
    return stageChange(
        ctx,
        groupId,
        { kind: 'rotate', rotation: rotation! },
        { writers: await rotations.writers(groupId), due: true },
    );
}

/*
 * Folds in members whose served identity moved on from their entry (route 3's
 * `due.foldIn`), each followed through their signed succession links, then
 * seals the family key to those who manage the family under their new keys
 * (route 9). One's own fold-in is signed with the keys the old entry names
 * (the worker opens them from the history envelopes for that roster only).
 * Members no chain reaches come back in `needsCheck`: their words need
 * comparing again. Whoever is `owed` a folder's key goes in the first call (foldInCalls).
 *
 * At most FOLD_IN_PER_CALL people a call: each is owed every live folder's
 * key under their new identity, which route 3 never names again, so those
 * grants must all fit in the call's 256 (the worker refuses a fold-in whose
 * grants don't, rather than cut them). Five people at the most folders a
 * family may have (GROUP_AREA_LIMIT_MAX, 50) is 250: sized for that ceiling,
 * never for a folder count read before the worker syncs again. A fold-in
 * rotates nothing, so this account is owed nothing beside them. The next call goes once one has landed.
 */
export async function foldIn(
    ctx: GroupContext,
    groupId: string,
    userIds: readonly string[],
    onLanded?: () => void,
    owed: ReadonlySet<string> = new Set(),
) {
    const needsCheck: string[] = [];
    let landed = false;
    const take = async (people: readonly string[]) => {
        const some = await foldInSome(ctx, groupId, people);
        needsCheck.push(...some.needsCheck.filter((userId) => !needsCheck.includes(userId)));
        landed ||= some.landed;
        if (some.landed) onLanded?.();
        return some;
    };
    const calls = foldInCalls(ctx, userIds, (userId) => userId, owed);
    for (const [at, people] of calls.entries()) {
        const some = await take(people);
        if (some.blocked) {
            // None lands before Continue, which takes back everyone it is for at once: the others are
            // looked at for that alone, beside this account, whose own keys sign.
            const own = userIds.filter((userId) => userId === ctx.userId);
            const rest = calls.slice(at + 1).flat();
            for (let from = 0; from < rest.length; from += FOLD_IN_PER_CALL - 1) {
                const next = await take([...own, ...rest.slice(from, from + FOLD_IN_PER_CALL - 1)]);
                // One that was sent after all, the folder it waited for gone meanwhile, and has no answer.
                if (next.stop && !next.blocked) break;
            }
        }
        if (some.stop) break;
    }
    return { needsCheck, landed };
}

/* `removal`: this account's own new keys, as a step of a removal, whose kept call is waited for like its others. */
async function foldInSome(
    ctx: GroupContext,
    groupId: string,
    userIds: readonly string[],
    removal?: RemovalStage,
) {
    let members: FoldInMember[] = [];
    let staged: StageOutcome;
    try {
        const build: StageBuild = async (view, identities) => {
            members = userIds.flatMap((userId) => {
                const member = identities.get(userId);
                return member?.identity
                    ? [{ userId, served: member.identity, links: member.links }]
                    : [];
            });
            if (members.length === 0) return null;
            const all = await allNewKeys(ctx, groupId, view, identities, members);
            if (all) members = all.members;
            const keys = await takingKeys(ctx, groupId, members);
            return { kind: 'foldIn', members, ...all, ...keys };
        };
        staged = await stageChange(ctx, groupId, build, {
            ...(removal ? { removal } : { due: true }),
            ...(await writersFor(ctx, groupId, userIds.length)),
        });
    } catch (error) {
        // A removal of one of them was kept here since they were found due, or a call of one has no
        // answer yet.
        if (error instanceof RemovalFirst)
            return { needsCheck: [], landed: false, stop: true, blocked: false, staged: null };
        throw error;
    }
    if (staged.status === 'nothing')
        return {
            needsCheck: staged.needsCheck,
            landed: false,
            stop: staged.blocked === true,
            blocked: staged.blocked === true,
            staged,
        };
    // Not landed (kept, refused, overtaken): nothing more is staged over it now.
    if (staged.status !== 'sent' || staged.outcome.status !== 'landed')
        return {
            needsCheck: staged.status === 'sent' ? staged.needsCheck : [],
            landed: false,
            stop: true,
            blocked: false,
            staged,
        };
    await resealFolded(ctx, staged, members);
    return { needsCheck: staged.needsCheck, landed: true, stop: false, blocked: false, staged };
}

/*
 * A family folder whose previous top-folder key (option A) does not open
 * with its current key, while its walk runs: a manager whose device held the
 * old key puts one that opens (route 28), so a member given only the new key
 * reads the part the walk has not reached.
 */
export async function repairPreviousRoots(
    ctx: GroupContext,
    groupId: string,
    areas: readonly AreaState[],
) {
    let repaired = 0;
    for (const area of areas) {
        const { rotation, root } = area.view;
        if (!rotation || !root?.prevKeyEnvelope) continue;
        const checked = await ctx.rpc('groupPreviousRoot', {
            groupId,
            workspaceId: area.workspaceId,
            root: {
                id: root.id,
                parentKeyEpoch: root.parentKeyEpoch,
                prevKeyEnvelope: root.prevKeyEnvelope,
                prevKeyEpoch: root.prevKeyEpoch,
                prevParentKeyEpoch: root.prevParentKeyEpoch,
            },
        });
        if (checked.status !== 'repair') continue;
        await ctx.api.putPreviousRoot(groupId, area.workspaceId, {
            rotationId: rotation.id,
            previousRootKeyEnvelope: checked.previousRootKeyEnvelope,
        });
        repaired++;
    }
    return repaired;
}

export type DueReport = {
    /* Members whose words need comparing again before their new keys are taken. */
    needsCheck: string[];
    /* What was done quietly, for tests and the family page. */
    done: ('grants' | 'mark-left' | 'fold-in' | 'rotations' | 'repair' | 'larger-key')[];
};

/*
 * The folder keys owed, all together, or, where this device can't seal one of them, person by person:
 * a member who doesn't manage isn't told whose new keys the list doesn't name yet. Fails where one failed.
 */
async function fillEach(
    ctx: GroupContext,
    groupId: string,
    missing: { workspaceId: string; userId: string }[],
) {
    const identities = await fetchIdentities(ctx, groupId);
    const fill = (some: typeof missing) =>
        ctx.lock(groupId, () => fillGrants(ctx, groupId, { missing: some }, identities));
    const people = new Set(missing.map((grant) => grant.userId));
    let failed: unknown;
    try {
        return await fill(missing);
    } catch (error) {
        if (sessionOver(error) || error instanceof GroupApiError || people.size < 2) throw error;
    }
    for (const userId of people)
        try {
            await fill(missing.filter((grant) => grant.userId === userId));
        } catch (error) {
            if (sessionOver(error) || error instanceof GroupApiError) throw error;
            failed = error;
        }
    if (failed) throw failed;
}

/*
 * What route 3 says is due, done quietly (the plan, section 2): grants any
 * member can fill; and for those who manage the family, departures marked
 * left (every folder rotated, with the succession when the person managed
 * the family: route 7), fold-ins, folders whose keys are owed a change (a
 * share or link stopped there), and a previous top-folder key to repair.
 * Each step reads route 3 again, since the one before may have cleared it;
 * an answer that says nothing of what is due ends the pass.
 *
 * A removal confirmed on this device comes before the new keys of whoever it
 * is about: continueRemovals goes on with it right before this, and while it
 * still waits they aren't taken in, nor is a departure marked on a list that
 * would. While a call of a removal has no answer, nothing else is signed: the
 * same call goes again first. A folder's own key change waits for members' new
 * keys: it goes to the keys the member list names. `onLanded` hears of each change as it lands, so
 * one is known where a later step throws.
 */
export async function runDue(
    ctx: GroupContext,
    groupId: string,
    options: {
        manager: boolean;
        areas: readonly AreaState[];
        /* False where the family as just read says that its key needs no change of its own. */
        largerKeyWaits?: boolean;
        onLanded?: () => void;
    },
): Promise<DueReport> {
    const report: DueReport = { needsCheck: [], done: [] };
    let due = (await ctx.api.group(groupId)).due;
    if (!due) return report;
    // Not to somebody whose new keys the list doesn't name yet: theirs come with those (foldIn). What
    // can't be given now stays due, and holds nothing else up.
    const renewed = new Set(due.foldIn);
    const missing = due.grants.filter((grant) => !renewed.has(grant.userId));
    if (missing.length > 0)
        try {
            await fillEach(ctx, groupId, missing);
            report.done.push('grants');
        } catch (error) {
            if (sessionOver(error)) throw error;
        }
    if (!options.manager) return report;
    if (due.markLeft && due.markLeft.length > 0) {
        let marked: Awaited<ReturnType<typeof markDepartedLeft>>;
        try {
            marked = await markDepartedLeft(ctx, groupId, due.markLeft);
        } catch (error) {
            // The removal, or its call, goes first, and marks them with it. Until then the server
            // takes no other member list.
            if (error instanceof RemovalFirst) return report;
            throw error;
        }
        if (marked.status === 'sent' && marked.outcome.status === 'landed') {
            report.done.push('mark-left');
            options.onLanded?.();
        }
        // Marked with Continue, which the family's page offers for them. Nothing goes before it.
        if (marked.status === 'nothing') return { ...report, needsCheck: marked.needsCheck };
        due = (await ctx.api.group(groupId)).due;
        if (!due) return report;
    }
    let ownTaken = false;
    const removing = await beingRemoved(ctx, groupId);
    const changed = (due.foldIn ?? []).filter((userId) => !removing.has(userId));
    if (changed.length > 0) {
        const folded = await foldIn(ctx, groupId, changed, options.onLanded, owedKeys({ due }));
        report.needsCheck = folded.needsCheck;
        if (folded.landed) report.done.push('fold-in');
        ownTaken = folded.landed && changed.includes(ctx.userId);
        due = (await ctx.api.group(groupId)).due;
        if (!due) return report;
    }
    for (const workspaceId of due.foldIn?.length ? [] : (due.rotations ?? [])) {
        const staged = await replaceKeys(ctx, groupId, workspaceId).catch((error) => {
            if (error instanceof RemovalFirst) return null;
            throw error;
        });
        if (!staged) break;
        if (staged.status === 'sent' && staged.outcome.status === 'landed') {
            report.done.push('rotations');
            options.onLanded?.();
        }
    }
    if ((await repairPreviousRoots(ctx, groupId, options.areas)) > 0) report.done.push('repair');
    const waiting = due.markLeft?.length || due.foldIn?.length || due.rotations?.length;
    // One's own new keys taken in just now may be of an upgrade this browser hadn't heard of.
    const larger = options.largerKeyWaits !== false || ownTaken;
    if (!waiting && larger && (await takeLargerKey(ctx, groupId))) {
        report.done.push('larger-key');
        options.onLanded?.();
    }
    return report;
}

/*
 * The family key's own change to the larger size, once this account is on the member list with
 * version 3 keys (docs/identity-v3-design.md 3), which the worker judges from the list. Managers
 * still on version 2 get it under the keys they have. Not while a folder's key change runs. No
 * member list is written and no folder gets a new key. Nothing is kept of the call either: where it
 * landed, this account's own seal came with it, whether or not the answer did, and where another
 * manager's came first (`stale`), the next sync takes theirs and none is due any more. Nobody asked
 * for it: what can't be opened yet leaves it for later without a word, and one that wasn't taken
 * rests a while, never a new key at every check.
 */
const refusedAt = new Map<string, number>();
const LARGER_KEY_REST_MS = 30_000;

export async function takeLargerKey(ctx: GroupContext, groupId: string) {
    return ctx.lock(groupId, async () => {
        const refused = refusedAt.get(`${ctx.userId} ${groupId}`);
        if (refused !== undefined && ctx.now().getTime() - refused < LARGER_KEY_REST_MS)
            return false;
        if ((await loadOutbox(ctx, groupId)).entries.length > 0) return false;
        const sync = await syncLocked(ctx, groupId);
        if (sync.status !== 'accepted' || !sync.view.largerKeyWaits) return false;
        if (sync.areas.some((area) => area.view.rotation)) return false;
        const identities = await fetchIdentities(ctx, groupId);
        const kems: Record<string, string> = {};
        for (const [userId, { identity }] of identities)
            if (identity) kems[userId] = identity.kemPublicKey;
        const { head } = await ctx.api.group(groupId);
        if (
            head.version !== sync.view.rosterVersion ||
            head.groupKeyVersion !== sync.view.groupKeyVersion
        )
            return false;
        let made: CryptoResults['groupLargerKey'];
        let asked = false;
        const rest = () => refusedAt.set(`${ctx.userId} ${groupId}`, ctx.now().getTime());
        try {
            const seal = await ctx.api.keySeal(groupId);
            await openGroupKey(ctx, groupId, { seal, identities });
            // The settings as they are now: the sync's may be the copy of a moment ago.
            await ctx.settings.read({ fresh: true });
            asked = true;
            made = await ctx.rpc('groupLargerKey', { groupId, kems });
        } catch (error) {
            if (sessionOver(error)) throw error;
            // Made, and not taken here: no other at the next check either.
            if (asked) rest();
            return false;
        }
        if (!made) return false;
        try {
            await ctx.api.postSuccession(groupId, {
                expectedRevision: head.revision,
                ...made,
            });
        } catch (error) {
            if (!(error instanceof GroupApiError)) throw error;
            if (error.status !== 0) rest();
            return false;
        }
        await syncLocked(ctx, groupId);
        return true;
    });
}

/*
 * Another member waiting on their own Continue: their account changed and
 * their entry still names the keys they had. Every family folder's new key
 * is owed to every active member, to the keys their entry names, and this
 * device has only those keys' digests, never the keys: so while one is
 * waiting, no other can be let back in alone (docs/optional-verification.md
 * 3.3). Said up front, naming them, rather than refused by the worker.
 */
export class AnotherChangeWaitsError extends Error {
    override name = 'AnotherChangeWaitsError';
    constructor(
        readonly other: string,
        readonly who: string,
    ) {
        super(`${other}’s account changed too. Reload, then continue with everyone together.`);
    }
}

/*
 * The member list as this device accepts it and what route 3 says is due, both of the same version:
 * a change that landed between the two reads is read again, or somebody it marks left is in neither.
 */
async function listAndDue(ctx: GroupContext, groupId: string) {
    for (let read = 0; read < 4; read++) {
        const synced = await syncGroup(ctx, groupId);
        if (synced.status !== 'accepted') break;
        const { head, due } = await ctx.api.group(groupId);
        if (head.version === synced.view.rosterVersion) return { view: synced.view, due };
    }
    throw new Error('HushOS couldn’t check this right now.');
}

/*
 * Whom Continue lets back in, read before this account's pin of anybody moves: only for somebody
 * who manages the family now, only those active on the member list, never those who left meanwhile
 * (`left`, whoever they are), and nobody a removal kept here is about (`RemovalFirst`, thrown).
 */
export async function whoComesBack(ctx: GroupContext, groupId: string, userIds: readonly string[]) {
    const { view, due } = await listAndDue(ctx, groupId);
    // Who left is told to managers alone: without it this account manages the family no more.
    if (!due?.markLeft || !activeEntry(view, ctx.userId)?.roles.includes('members'))
        throw new GroupApiError(
            'Only someone who manages the group can do that.',
            403,
            'forbidden',
            null,
        );
    const left = due.markLeft.filter((userId) => activeEntry(view, userId));
    const back = userIds.filter((userId) => activeEntry(view, userId) && !left.includes(userId));
    await noneBeingRemoved(
        ctx,
        groupId,
        [...back, ...(due.foldIn ?? [])]
            .filter((userId) => !left.includes(userId))
            .map((userId) => ({ userId })),
    );
    return { view, left, back };
}

/* HushOS serves other keys for them than the ones just checked. */
export class NotTheCheckedKeysError extends Error {
    override name = 'NotTheCheckedKeysError';
}

/*
 * Continue on members' account changes (6.9), once this account pins the
 * keys HushOS serves for each of them now: one roster that writes those keys
 * into their entries and gives every family folder new keys (3.3), however
 * many are let back in, on POST rosters. A manager among them keeps the role,
 * and gets the family key sealed to their new keys, only over a verified pin;
 * otherwise the same roster takes the role (the server allows that there for
 * an entry with new keys), so nothing of the family's is sealed to keys
 * nobody checked. Everyone whose account changed is let back in together:
 * every folder's new keys go to every member, so one left out would be sealed
 * to the keys their account no longer has. A change waiting for someone not
 * named is refused, naming them, before anything is signed. `checked`: the only keys (their
 * commitment) one of them may come back with; served others, nothing is signed (`NotTheCheckedKeysError`).
 */
export async function continueFoldIn(
    ctx: GroupContext,
    groupId: string,
    userIds: readonly string[],
    names: Record<string, string> = {},
    checked: { userId: string; keys: string } | null = null,
) {
    const rotations = ctx.rotations;
    if (!rotations) throw new Error('Open the family’s folders, then try again.');
    if (userIds.length === 0) throw new Error('No one is waiting to be let back in.');
    // Whoever left meanwhile is marked so on the same roster.
    const { view, left, back: continued } = await whoComesBack(ctx, groupId, userIds);
    const areas = Object.keys(view.areas).map((workspaceId) => ({ workspaceId, kinds: [] }));
    const read = await rotations.read(groupId, areas);
    let members: FoldInMember[] = [];
    const staged = await stageChange(
        ctx,
        groupId,
        async (now, identities) => {
            if (checked && continued.includes(checked.userId)) {
                const served = identities.get(checked.userId)?.identity;
                const now = served
                    ? await keyCommitment(await pinKeysOfServed(served, 'seen'))
                    : null;
                if (now !== checked.keys) throw new NotTheCheckedKeysError();
            }
            const named = continued.map((userId) => {
                const served = identities.get(userId);
                if (!served?.identity)
                    throw new Error('HushOS couldn’t load their keys. Try again.');
                return { userId, served: served.identity, links: served.links };
            });
            // Everyone else whose keys moved on along signed links comes along, this account included.
            members = [
                ...named,
                ...(await changedMembers(now, identities, new Set([...continued, ...left]))),
            ];
            return {
                kind: 'foldIn',
                members,
                continued,
                ...(left.length > 0 ? { left } : {}),
                rotations: read,
                ...(await takingKeys(ctx, groupId, members)),
            };
        },
        { writers: await rotations.writers(groupId) },
    );
    if (staged.status === 'nothing' && staged.needsCheck.length > 0)
        throw new AnotherChangeWaitsError(
            names[staged.needsCheck[0]!] ?? 'Someone else in the family',
            namesInWords(userIds.map((userId) => names[userId] ?? 'them')),
        );
    await resealFolded(ctx, staged, members);
    return staged;
}
