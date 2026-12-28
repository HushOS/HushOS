import { queryOptions, type QueryClient } from '@tanstack/react-query';
import { sessionNow } from '@/lib/account/device-session';
import { driveClient, driveOpenQueryOptions, invalidateFolders } from '@/lib/drive/drive';
import type { StorageBreakdown } from '@hushos/drive/api';
import { drainTrash } from '@/lib/drive/trash-place';
import { storageQueryOptions } from '@/lib/billing/queries';

/*
 * What fills the space: files, earlier versions of files and the trash. The
 * server counts all three against the allowance; the sidebar's total is their
 * sum. Opening Drive first lets this work from any page.
 */

export const storageBreakdownQueryOptions = (queryClient: QueryClient, userId: string) =>
    queryOptions({
        queryKey: ['drive', 'storage', 'breakdown'],
        queryFn: async () => {
            await queryClient.fetchQuery(driveOpenQueryOptions(userId));
            return driveClient.storageBreakdown();
        },
        staleTime: 0,
        retry: false,
    });

/*
 * What Remove earlier versions deletes. A server from before `removableBytes` deletes those of files in the
 * Trash too, and has no size of them: `bytes` is then the least it is (`all` false), and at 0 there may
 * still be some.
 */
export function removableVersions(breakdown: StorageBreakdown | undefined) {
    const all = !breakdown || breakdown.removableBytes !== undefined;
    const bytes = BigInt(breakdown?.removableBytes ?? breakdown?.supersededBytes ?? '0');
    return { bytes, all, any: bytes > 0n || !all };
}

/* Every earlier version there is, those of files in the Trash too, where the server counts them. */
export const drainEarlierVersions = (stands: () => boolean) =>
    drainTrash(async (check) => {
        const done = await driveClient.discardSupersededVersions(check);
        return { purged: done.purged, remaining: done.removable ?? done.remaining };
    }, stands);

/*
 * Every earlier version of every file, a batch at a time. Returns how many went; null when the
 * session it began in ended first, and then nothing more is sent and nothing is to be said.
 */
export async function removeEarlierVersions(
    queryClient: QueryClient,
    userId: string,
    stands = sessionNow(),
) {
    try {
        await queryClient.fetchQuery(driveOpenQueryOptions(userId));
        const purged = await drainEarlierVersions(stands);
        if (purged === null) return null;
        await Promise.all([
            invalidateFolders(queryClient),
            queryClient.invalidateQueries({ queryKey: storageQueryOptions.queryKey }),
            queryClient.invalidateQueries({ queryKey: ['drive', 'storage', 'breakdown'] }),
        ]);
        // Ended while those were read again, or what failed failed for it: nobody's here to hear.
        return stands() ? purged : null;
    } catch (error) {
        if (!stands()) return null;
        throw error;
    }
}
