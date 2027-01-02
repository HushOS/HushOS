import { toast } from '@/components/ui/toast';
import { TAKEOVER_NEWS } from '@/lib/account/web-push';
import { errorCopy, outcomeCopy, takeoverCopy } from '@/lib/groups/copy';
import { GroupApiError } from '@/lib/groups/api';
import type { GroupContext } from '@/lib/groups/context';
import {
    changedMembers,
    loadOutbox,
    sendLocked,
    takingKeys,
    type OutboxEntry,
    type SendOutcome,
} from '@/lib/groups/outbox';
import { fetchIdentities, syncLocked, type SyncResult } from '@/lib/groups/sync';

/*
 * A family's stand-in taking it over (docs/groups-design.md 3.7). A call of the outbox like every other change
 * of the family, kept and sent again, though whoever makes it doesn't manage the family until it lands. The
 * iPhone's twin is FamilyTakingOver.swift, Android's FamilyTakeover.kt.
 */

/* How often it is made again over somebody else's change. */
const ROUNDS = 3;

export type TakeoverEnd =
    | SendOutcome
    /* The list just synced says that this account manages the family already. */
    | { status: 'manages' }
    | { status: 'not-synced'; sync: SyncResult };

const madeAgain = (outcome: SendOutcome) =>
    outcome.status === 'stale' || outcome.status === 'membership-moved';

/*
 * Whether this account is still the stand-in is asked of the list just synced, never of the page this was
 * pressed on. One kept here without an answer goes first, and how that ends is the answer; one that had
 * landed is no word of who manages now, which the list says.
 */
export function takeOver(ctx: GroupContext, groupId: string, family: string): Promise<TakeoverEnd> {
    return ctx.lock(groupId, async () => {
        for (const entry of (await loadOutbox(ctx, groupId)).entries) {
            if (entry.route.kind !== 'takeover') continue;
            const outcome = await sendLocked(ctx, entry, { pressed: true });
            if (outcome.status !== 'landed' && !madeAgain(outcome)) return outcome;
        }
        for (let round = 1; ; round++) {
            const sync = await syncLocked(ctx, groupId);
            if (sync.status !== 'accepted') return { status: 'not-synced', sync };
            const { view } = sync;
            const me = view.members.find((at) => at.userId === ctx.userId);
            if (me?.status === 'active' && me.roles.includes('members'))
                return { status: 'manages' };
            if (view.policies.standIn !== ctx.userId)
                return { status: 'refused', code: 'forbidden', message: '', data: null };
            const outcome = await send(ctx, groupId, family, view);
            if (!madeAgain(outcome) || round === ROUNDS) return outcome;
        }
    });
}

/* Signed over `view`, kept, and sent. It takes nobody else's new keys and opens no family key: a stand-in can do neither. */
async function send(
    ctx: GroupContext,
    groupId: string,
    family: string,
    view: Extract<SyncResult, { status: 'accepted' }>['view'],
): Promise<SendOutcome> {
    const [detail, identities] = await Promise.all([
        ctx.api.group(groupId),
        fetchIdentities(ctx, groupId),
    ]);
    const { head } = detail;
    if (head.version !== view.rosterVersion || head.groupKeyVersion !== view.groupKeyVersion)
        return { status: 'stale', data: null };
    // Who manages by the list but left, or whose account is gone: the family's new key isn't for them.
    const here = new Set(
        detail.members.filter((at) => at.state === 'active').map((at) => at.userId),
    );
    const left = view.members
        .filter((at) => at.status === 'active' && at.roles.includes('members'))
        .map((at) => at.userId)
        .filter((id) => !here.has(id));
    // Each other manager's key is the one their entry names: an earlier one where they replaced theirs since.
    const kems: Record<string, string> = {};
    for (const [id, member] of identities) {
        const kem = member.listedKemPublicKey ?? member.identity?.kemPublicKey;
        if (kem) kems[id] = kem;
    }
    // This account's own earlier keys sign it where the list still names those.
    const others = new Set(view.members.map((at) => at.userId).filter((id) => id !== ctx.userId));
    const own = await changedMembers(view, identities, others);
    const { history } = await takingKeys(ctx, groupId, own);
    const call = await ctx.rpc('groupTakeover', {
        groupId,
        kems,
        left,
        ...(own[0] && history ? { links: own[0].links, history } : {}),
    });
    const entry: OutboxEntry = {
        v: 1,
        id: crypto.randomUUID(),
        groupId,
        route: { kind: 'takeover' },
        body: { expectedRevision: head.revision, ...call },
        family,
        stagedEnvelope: '',
        state: 'ready',
        attempts: 0,
        joinCode: null,
    };
    return sendLocked(ctx, entry, { pressed: true });
}

/* ------------------------------------------------------------------------ */
/* Words                                                                     */
/* ------------------------------------------------------------------------ */

type Said = { type: 'success' | 'error'; title: string; description?: string };

export function takeoverSaid(end: TakeoverEnd, family: string): Said | null {
    switch (end.status) {
        case 'landed':
        case 'manages':
            return { type: 'success', title: `You now manage ${family}` };
        // The family's page says it.
        case 'wiped':
            return null;
        case 'pending':
            return {
                type: 'error',
                title: 'Saved on this device',
                description: outcomeCopy(end, { family })!,
            };
        case 'not-synced':
            return end.sync.status === 'wiped'
                ? null
                : { type: 'error', title: `Couldn’t check ${family}. Try again.` };
        case 'refused': {
            const own = takeoverCopy(end.code, end.data);
            if (own) return { type: 'error', title: own };
        }
    }
    return {
        type: 'error',
        title: 'Couldn’t take over',
        description: outcomeCopy(end, { family }) ?? undefined,
    };
}

/* Why asking was refused, or came to nothing. */
export function askSaid(error: unknown, family: string): Said {
    const own =
        error instanceof GroupApiError && error.code ? takeoverCopy(error.code, error.data) : null;
    return own
        ? { type: 'error', title: own }
        : {
              type: 'error',
              title: 'Couldn’t ask',
              description: errorCopy(error, { family }),
          };
}

/*
 * One sent again by itself, at an opening or before a check: how it ended is said wherever this person is, and
 * the list of families is read again. Who manages is that list's word, so nothing of a manager's begins before it.
 * One that somebody else's change got ahead of says nothing: the button is there as it was. Nor does one that
 * landed earlier, where this account doesn't manage the family any more.
 */
export function takeoverEnded(entry: OutboxEntry, outcome: SendOutcome, manages: boolean) {
    if (outcome.status === 'pending') return;
    const nothing = outcome.status === 'stale' || (outcome.status === 'landed' && !manages);
    const said = nothing ? null : takeoverSaid(outcome, entry.family ?? '');
    if (said) void toast.add(said);
    if (typeof window !== 'undefined')
        window.dispatchEvent(new CustomEvent(TAKEOVER_NEWS, { detail: entry.groupId }));
}
