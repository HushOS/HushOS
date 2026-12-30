import { queryOptions, type QueryClient } from '@tanstack/react-query';
import { sessionNow } from '@/lib/account/device-session';
import {
    driveClient,
    driveOpenQueryOptions,
    formatBytes,
    invalidateFolders,
    stillWanted,
} from '@/lib/drive/drive';
import { driveApi } from '@/lib/drive/drive-api';
import { goesWhenRefused, noAnswer } from '@/lib/platform/no-answer';
import type { StorageBreakdown } from '@hushos/drive/api';
import { drainTrash } from '@/lib/drive/trash-place';
import { storageQueryOptions } from '@/lib/billing/queries';

/*
 * What fills the space: files, earlier versions of files and the trash. The
 * server counts all three against the allowance; the sidebar's total is their
 * sum. Opening Drive first lets this work from any page.
 */

const BREAKDOWN = ['drive', 'storage', 'breakdown'];
export const storageBreakdownQueryOptions = (queryClient: QueryClient, userId: string) =>
    queryOptions({
        queryKey: BREAKDOWN,
        queryFn: async () => {
            await queryClient.fetchQuery(driveOpenQueryOptions(userId));
            return driveClient.storageBreakdown();
        },
        staleTime: 0,
        retry: false,
    });
/* The same of a family's folder. */
export const folderBreakdownQueryOptions = (workspaceId: string) =>
    queryOptions({
        queryKey: [...BREAKDOWN, workspaceId],
        queryFn: () => driveApi.storageBreakdown(workspaceId),
        staleTime: 0,
        ...goesWhenRefused,
    });

/*
 * What Remove earlier versions deletes. A server from before `removableBytes` deletes those of files in the
 * Trash too, and has no size of them: `bytes` is then the least it is (`all` false), and at 0 there may
 * still be some. So there may where one has the same bytes as the file itself, which `removableUpTo` tells of.
 */
export function removableVersions(breakdown: StorageBreakdown | undefined) {
    const all = !breakdown || breakdown.removableBytes !== undefined;
    const bytes = BigInt(breakdown?.removableBytes ?? breakdown?.supersededBytes ?? '0');
    const { removableUpTo: upTo } = breakdown ?? {};
    return { bytes, all, any: upTo === undefined ? bytes > 0n || !all : upTo !== null };
}

/*
 * The question's words. A server that can't tell all of it has only the least it is. `shown` is the figure beside it,
 * which leaves out those of files in the Trash where the server counts them with the Trash.
 */
export function removeWords(
    { bytes, all }: { bytes: bigint; all: boolean },
    of: { shown: number } | { family: string },
) {
    const what =
        bytes === 0n ? 'every earlier version' : `${all ? '' : 'at least '}${formatBytes(bytes)}`;
    const where =
        'family' in of
            ? ` in ${of.family}`
            : !all || bytes > BigInt(of.shown)
              ? ', including from files in the Trash,'
              : '';
    return `This deletes ${what}${where} and can’t be undone.`;
}

/* What the storage page lists. `own`: what this account's files take, with their earlier versions unless those `makeRoom`. */
export function storageParts(breakdown: StorageBreakdown, own: number, makeRoom: boolean) {
    const versions = Number(breakdown.supersededBytes);
    const trash = Number(breakdown.trashBytes);
    if (!makeRoom) return { files: Math.max(0, own - trash - versions), versions, trash };
    // Those of files in the Trash are with the others then, so that files and the Trash are what is used.
    const all = Number(removableVersions(breakdown).bytes);
    const binned = Math.max(0, trash - (all - versions));
    return { files: Math.max(0, own - binned), versions: all, trash: binned };
}

/*
 * Every earlier version there is, those of files in the Trash too, where the server counts them: of this account's own
 * drive, or of `folder`, a family's. `upTo` is the breakdown's: one saved over since they were shown stays.
 */
export const drainEarlierVersions = (
    stands: () => boolean,
    upTo?: string | null,
    folder?: string,
) =>
    drainTrash(async (check) => {
        const wanted = () => {
            check();
            if (folder) stillWanted(stands, folder)();
        };
        const done = await driveClient.discardSupersededVersions(wanted, upTo ?? undefined, folder);
        return { purged: done.purged, remaining: done.removable ?? done.remaining };
    }, stands);

/* A drive whose earlier versions go: a family's folder, or without one this account's own. */
export type Emptied = { folder?: string; upTo?: string | null };

/*
 * Every earlier version of every file there, a batch at a time. A folder that fails leaves the others to go on, unless
 * nothing is answered at all. Returns how many went, with the first failure and how much is left after one (null where
 * that can't be told); null when the session it began in ended first, and then nothing more is sent and nothing is to
 * be said.
 */
export async function removeEarlierVersions(
    queryClient: QueryClient,
    userId: string,
    drives: readonly Emptied[],
    stands = sessionNow(),
) {
    let purged = 0;
    let failure: { cause: unknown; left: Left | null } | null = null;
    try {
        await queryClient.fetchQuery(driveOpenQueryOptions(userId));
        for (const { folder, upTo } of drives) {
            try {
                const went = await drainEarlierVersions(stands, upTo, folder);
                if (went === null) return null;
                purged += went;
            } catch (cause) {
                failure ??= { cause, left: null };
                if (noAnswer(cause)) break;
            }
        }
        await Promise.all([
            invalidateFolders(queryClient),
            queryClient.invalidateQueries({ queryKey: storageQueryOptions.queryKey }),
            queryClient.invalidateQueries({ queryKey: BREAKDOWN }),
        ]);
        if (failure && stands()) failure.left = await leftIn(queryClient, userId, drives);
        // Ended while those were read again, or what failed failed for it: nobody's here to hear.
        return stands() ? { purged, failure } : null;
    } catch (error) {
        if (!stands()) return null;
        throw error;
    }
}
type Left = { bytes: bigint; any: boolean };
async function leftIn(
    queryClient: QueryClient,
    userId: string,
    drives: readonly Emptied[],
): Promise<Left | null> {
    try {
        const now = await Promise.all(
            drives.map(({ folder }) =>
                folder
                    ? queryClient.fetchQuery(folderBreakdownQueryOptions(folder))
                    : queryClient.fetchQuery(storageBreakdownQueryOptions(queryClient, userId)),
            ),
        );
        const each = now.map(removableVersions);
        return {
            bytes: each.reduce((sum, { bytes }) => sum + bytes, 0n),
            any: each.some(({ any }) => any),
        };
    } catch {
        return null;
    }
}
