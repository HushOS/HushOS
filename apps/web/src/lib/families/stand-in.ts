import type { GroupView } from '@hushos/crypto';
import type { GroupContext } from '@/lib/groups/context';
import { stageChange, type StageOutcome } from '@/lib/groups/outbox';

/*
 * A family's stand-in (docs/groups-design.md 3.7), named by somebody who manages it: a policy on the
 * member list, staged and kept as every other change of the list.
 */

export type StandInChange =
    /* `replaces`: whom the question said they replace, or null where nobody was named. */
    { kind: 'name'; userId: string; replaces: string | null } | { kind: 'stop'; userId: string };

/* How often it is made again over another manager's change. */
const ROUNDS = 3;

/*
 * Whether there is anything to sign over `view`, the list just synced. The page this was pressed on may
 * be older than it, so who manages, who is there and who is named are asked of the list alone. Throws the
 * reason where it may not be made.
 */
export function standInNeeds(
    view: GroupView,
    me: string,
    change: StandInChange,
    nameOf: (userId: string) => string,
) {
    const entryOf = (userId: string) =>
        view.members.find((member) => member.userId === userId && member.status === 'active');
    if (!entryOf(me)?.roles.includes('members'))
        throw new Error('Only someone who manages the family can change this.');
    if (view.unknownPolicies) throw new Error('Update HushOS to change these settings.');
    const named = view.policies.standIn;
    if (change.kind === 'stop') return named === change.userId;
    if (named === change.userId) return false;
    const entry = entryOf(change.userId);
    if (!entry) throw new Error(`${nameOf(change.userId)} isn’t in the family any more.`);
    if (entry.roles.includes('members'))
        throw new Error(`${nameOf(change.userId)} manages the family now.`);
    // The question spoke of somebody else, or of nobody: this one isn't replaced unasked.
    if (named !== null && named !== change.replaces)
        throw new Error(`${nameOf(named)} was just made the stand-in. Try again.`);
    return true;
}

export async function changeStandIn(
    ctx: GroupContext,
    groupId: string,
    change: StandInChange,
    nameOf: (userId: string) => string,
): Promise<StageOutcome> {
    for (let round = 1; ; round++) {
        const staged = await stageChange(
            ctx,
            groupId,
            {
                kind: 'policies',
                policies: { standIn: change.kind === 'name' ? change.userId : 'none' },
            },
            { needed: (view) => standInNeeds(view, ctx.userId, change, nameOf) },
        );
        const overtaken =
            staged.status === 'sent'
                ? staged.outcome.status === 'stale'
                : staged.status === 'not-synced' && staged.sync.status === 'accepted';
        if (!overtaken || round === ROUNDS) return staged;
    }
}
