import type { GroupView } from '@hushos/crypto';
import type { GroupsApi } from '@/lib/groups/api';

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
