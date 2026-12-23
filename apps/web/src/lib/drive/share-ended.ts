import { toast } from '@/components/ui/toast';
import { clientFor, driveKeys, groupOfSpace, sharedQueryOptions } from '@/lib/drive/drive';
import { sharedRoles } from '@/lib/drive/shared-folder';
import { DriveApiError } from '@hushos/drive/api';
import type { DriveNode, FolderListing, ShareMount } from '@hushos/drive/client';
import { useQuery, type QueryClient, type UseQueryResult } from '@tanstack/react-query';
import { useEffect, useMemo, useState } from 'react';

/* How soon the server is asked again whether something is still this person's to open. */
const ASK_AGAIN_MS = 8_000;

/* The server's own answer that this isn't there for them; anything else says nothing about access. */
export const isRefusal = (error: unknown) =>
    error instanceof DriveApiError && error.code === 'not-found';

/*
 * Who this person is in someone else's folder (`path`: its top first, itself last; empty for a
 * folder that isn't shared with them), and whether they still are anyone there.
 *
 * `ended`: the server listed what is shared with them, and the folder this page was let into is no
 * longer in it. Nothing else says so: a lost connection or a server error leaves the last list
 * as it was, and a list from before the share was made never held the folder. The path starts at
 * the nearest share, so one further up may still cover the folder: while anything else of that
 * drive is shared, the folder is asked for afresh, and only the server's no ends it.
 * `lost`: that, or the server's no by itself, which stands until it serves the folder again. What
 * was listed before is no longer theirs to read, so nothing more is drawn from it.
 */
export function useSharedFolder(
    path: readonly DriveNode[],
    {
        error,
        dataUpdatedAt,
        refetch,
    }: Pick<UseQueryResult<FolderListing>, 'error' | 'dataUpdatedAt' | 'refetch'>,
) {
    const shared = path.length > 0;
    const mounts = useQuery({ ...sharedQueryOptions, enabled: shared });
    // Worked out once for the folder's path, not once per selected row.
    const roles = useMemo(
        () => sharedRoles(mounts.data ?? [], [...path].reverse()),
        [mounts.data, path],
    );
    const [held, setHeld] = useState(false);
    if (!held && roles.folder !== null) setHeld(true);
    // The listing the server's no was about, by when it was served: a later failure to answer
    // (Try again, and a 503) doesn't take the no back.
    const [refusedAt, setRefusedAt] = useState<number | null>(null);
    if (shared && isRefusal(error) && refusedAt !== dataUpdatedAt) setRefusedAt(dataUpdatedAt);
    const refused = shared && refusedAt === dataUpdatedAt;
    const uncovered = shared && held && mounts.data !== undefined && roles.folder === null;
    const others =
        uncovered && mounts.data!.some((mount) => mount.workspaceId === path[0]!.workspaceId);
    const ended = uncovered && (!others || refused);
    const asking = others && !refused && dataUpdatedAt <= mounts.dataUpdatedAt;
    useEffect(() => {
        if (!asking) return;
        const ask = () => void refetch({ cancelRefetch: false });
        ask();
        const timer = window.setInterval(ask, ASK_AGAIN_MS);
        return () => window.clearInterval(timer);
    }, [asking, refetch]);
    return { mounts: mounts.data, roles, ended, lost: ended || refused };
}

/*
 * What is open over a list of the shares received (the viewer, a dialog) closes when that item's
 * share ends. An item no longer listed may still be in a folder that is shared: while anything else
 * of that drive is, the server is asked, and only its no closes anything.
 */
export function useClosesWithShare(open: readonly DriveNode[], close: () => void) {
    const { data, dataUpdatedAt } = useQuery({ ...sharedQueryOptions, enabled: open.length > 0 });
    const unlisted =
        data &&
        open.find(
            (node) =>
                !data.some(
                    (mount) =>
                        mount.node.id === node.id && mount.node.workspaceId === node.workspaceId,
                ),
        );
    const others =
        unlisted !== undefined && data!.some((mount) => mount.workspaceId === unlisted.workspaceId);
    const opens = useQuery({
        queryKey: [
            ...driveKeys.all,
            'still-opens',
            unlisted?.workspaceId,
            unlisted?.id,
            dataUpdatedAt,
        ],
        queryFn: () => stillOpens(unlisted!),
        enabled: others,
        retry: false,
        staleTime: Infinity,
        gcTime: 0,
        refetchInterval: ({ state }) => (state.status === 'error' ? ASK_AGAIN_MS : false),
    });
    const ended = unlisted !== undefined && (!others || opens.data === false);
    const name = unlisted?.name;
    useEffect(() => {
        if (!ended) return;
        sayEnded(name!);
        close();
    }, [ended, name, close]);
}

async function stillOpens(node: DriveNode) {
    const client = clientFor(node.workspaceId);
    try {
        await (node.kind === 'file' ? client.versionsNow(node) : client.listFolder(node.id));
        return true;
    } catch (error) {
        if (isRefusal(error)) return false;
        throw error;
    }
}

export const sayEnded = (name: string) =>
    toast.add({ title: `“${name}” is no longer shared with you.` });

/*
 * Lets go of the folders listed in other people's drives that none of `shares`, as just listed,
 * covers: Back would draw their names again before the server is asked. One on screen is its page's
 * to close, which calls this as it goes. A folder still covered from further up is read again.
 */
export function forgetUnshared(
    queryClient: QueryClient,
    ownWorkspaceId: string,
    shares: readonly ShareMount[] = queryClient.getQueryData(sharedQueryOptions.queryKey) ?? [],
) {
    queryClient.removeQueries({
        queryKey: [...driveKeys.all, 'folder'],
        type: 'inactive',
        predicate: ({ state }) => {
            const listing = state.data as FolderListing | undefined;
            if (!listing) return false;
            const { workspaceId } = listing.folder;
            if (workspaceId === ownWorkspaceId || groupOfSpace(workspaceId) !== null) return false;
            const up = [listing.folder, ...[...listing.ancestors].reverse()];
            return sharedRoles(shares, up).folder === null;
        },
    });
}
