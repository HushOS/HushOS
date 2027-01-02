import type { QueryClient } from '@tanstack/react-query';
import { driveKeys, lookedAt } from '@/lib/drive/drive';
import { forgetThumbnails } from '@/lib/viewers/thumbnails';

/*
 * What was read through a family folder's client, as that client is let go of (the family wiped
 * from this device, the folder deleted): its decoded thumbnails, what was found of the items
 * looked at, its tag list, how it opened, and
 * everything kept by one of its items (a folder's listing, names and all, a file's versions, its
 * shares and links, the name offered for a zip). Most are keyed by the item alone, so `knows` (what
 * the client has listed) says whose they are. They would otherwise stay in memory until the query
 * cache tidied up, and show again on a page that asks for them by key.
 */
export function forgetSpaceReads(
    queryClient: QueryClient,
    workspaceId: string,
    knows: (nodeId: string) => boolean,
) {
    forgetThumbnails(workspaceId);
    lookedAt.clear(workspaceId);
    queryClient.removeQueries({
        queryKey: driveKeys.all,
        predicate: ({ queryKey }) =>
            queryKey.some(
                (part) => typeof part === 'string' && (part === workspaceId || knows(part)),
            ),
    });
    // Where a move can go names every folder there is.
    queryClient.removeQueries({ queryKey: [...driveKeys.all, 'move-places'] });
}
