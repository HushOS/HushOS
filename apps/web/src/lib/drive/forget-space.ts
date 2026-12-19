import type { QueryClient } from '@tanstack/react-query';
import { driveKeys } from '@/lib/drive/drive';
import { forgetThumbnails } from '@/lib/viewers/thumbnails';

/*
 * What was read through a family folder's client, once that client is let go of (the family
 * wiped from this device, the folder deleted): its decoded thumbnails, its tag list, how it opened
 * and every listing of a folder in it, names and all. They would otherwise stay in memory until the
 * query cache tidied up, and show again on a page that asks for them by key.
 */
export function forgetSpaceReads(queryClient: QueryClient, workspaceId: string) {
    forgetThumbnails(workspaceId);
    queryClient.removeQueries({
        queryKey: driveKeys.all,
        predicate: ({ queryKey, state }) =>
            queryKey.includes(workspaceId) ||
            (queryKey[1] === 'folder' &&
                (state.data as { folder?: { workspaceId?: string } } | undefined)?.folder
                    ?.workspaceId === workspaceId),
    });
}
