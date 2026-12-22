import type { GroupView } from '@hushos/crypto';
import { someoneLeft } from '@/lib/groups/departures';

/*
 * Reads each of a family's folders' list of shares, so this device's mark holds what is on it now:
 * what someone shared before they leave is carried only by a device that saw it listed while they
 * were in the family (docs/family-sharing-design.md 3, "The removal window").
 *
 * Nothing is kept while someone has left whom the member list (`view`) still says is in it, when the
 * lists are read or right after (`left`): they hold the folders' keys until a key change, so a record
 * they added since would be taken for one from before they left, and the next key change would hand
 * its recipient the new key. So the lists are read first and kept by nobody, and only a second look at
 * who is here keeps them; no look, nothing kept. Both looks and every list are held to the one member
 * list version of `view`: were a list marking someone left accepted between them, the second look would
 * find nobody departing, and what they listed on the way out would count.
 */
export async function seeSharesWith(
    view: Pick<GroupView, 'members' | 'rosterVersion'>,
    deps: {
        group: () => Promise<Parameters<typeof someoneLeft>[1]>;
        /* The family's folders open here as this is asked, each by its workspace. */
        folders: () => string[];
        /*
         * That folder as it is now, for its own list: null once this device let go of it, or it may
         * not be written here any more. Asked for each, never kept from the start: a sync while
         * another's list was read may have moved it, and it must not be opened again for this.
         */
        folder: (workspaceId: string) => {
            seenFamilyShares(
                workspaceId: string,
            ): Promise<{ rosterVersion: number | null; keep: () => void }>;
        } | null;
        /* Whether what keeps the lists still (a removal's hold) is still in force. */
        holds?: () => boolean;
    },
): Promise<'seen' | 'left'> {
    const left = async () => someoneLeft(view, await deps.group());
    if (await left()) return 'left';
    const seen: { keep: () => void }[] = [];
    for (const workspaceId of deps.folders()) {
        const folder = deps.folder(workspaceId);
        if (!folder) continue;
        try {
            const list = await folder.seenFamilyShares(workspaceId);
            if (list.rosterVersion === view.rosterVersion) seen.push(list);
        } catch {
            // Seen at the next check instead.
        }
    }
    if (seen.length > 0 && (await left())) return 'left';
    // Outlasted, what was read may be from after it: nothing counts, as with no second look.
    if (deps.holds?.() === false) return 'seen';
    for (const list of seen) list.keep();
    return 'seen';
}
