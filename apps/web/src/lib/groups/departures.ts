import type { GroupView } from '@hushos/crypto';
import type { GroupsApi } from '@/lib/groups/api';
import type { GroupContext } from '@/lib/groups/context';
import { syncGroup } from '@/lib/groups/sync';

/*
 * Whether the family's member list as accepted here (`view`) no longer says who is in it: another
 * version is the server's head (someone may have left and been marked so, or let back in, since), or
 * someone has left whom it still says is in it: named to a
 * manager (route 3's `due.markLeft`), and seen by everyone as a member the server no longer lists as
 * active. Until a manager marks them left they hold the folders' keys, so what a folder's list of
 * shares says meanwhile isn't what they shared while they were here.
 */
export function someoneLeft(
    view: Pick<GroupView, 'members' | 'rosterVersion'>,
    served: Pick<Awaited<ReturnType<GroupsApi['group']>>, 'head' | 'members' | 'due'>,
) {
    if (served.head.version !== view.rosterVersion) return true;
    if (served.due?.markLeft?.length) return true;
    const active = new Set(
        served.members.filter((member) => member.state === 'active').map(({ userId }) => userId),
    );
    return view.members.some((member) => member.status === 'active' && !active.has(member.userId));
}

/*
 * Who is in the family no more, by its member list asked for and checked now: for a manager's device alone,
 * and it throws for anybody else's, or without the list. Somebody removed stays on it as `left`. Somebody who
 * left is in it until a manager's device has marked that.
 */
export async function goneFrom(ctx: GroupContext, groupId: string) {
    const now = await syncGroup(ctx, groupId);
    if (now.status !== 'accepted') throw new Error('The family’s member list isn’t checked yet.');
    const active = new Map(
        now.view.members
            .filter(({ status }) => status === 'active')
            .map(({ userId, roles }) => [userId.toLowerCase(), roles]),
    );
    if (!active.get(ctx.userId.toLowerCase())?.includes('members'))
        throw new Error('Only somebody who manages the family can do this.');
    return (userId: string) => !active.has(userId.toLowerCase());
}
