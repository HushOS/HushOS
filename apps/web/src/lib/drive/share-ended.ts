import { toast } from '@/components/ui/toast';
import { driveKeys, sharedQueryOptions } from '@/lib/drive/drive';
import { sharedRoles } from '@/lib/drive/shared-folder';
import { DriveApiError } from '@hushos/drive/api';
import type { DriveNode, FolderListing } from '@hushos/drive/client';
import { useQuery, type QueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useState } from 'react';

/*
 * Who this person is in someone else's folder (`path`: its top first, itself last; empty for a
 * folder that isn't shared with them), and whether they still are anyone there.
 *
 * `ended`: the server listed what is shared with them, and the folder this page was let into is no
 * longer in it. Nothing else says so: a lost connection or a server error leaves the last list
 * as it was, and a list from before the share was made never held the folder.
 * `lost`: that, or the server's own answer that the folder isn't there for them. What was listed
 * before is no longer theirs to read, so nothing more is drawn from it.
 */
export function useSharedFolder(path: readonly DriveNode[], error: unknown) {
    const shared = path.length > 0;
    const mounts = useQuery({ ...sharedQueryOptions, enabled: shared });
    // Worked out once for the folder's path, not once per selected row.
    const roles = useMemo(
        () => sharedRoles(mounts.data ?? [], [...path].reverse()),
        [mounts.data, path],
    );
    const [held, setHeld] = useState(false);
    if (!held && roles.folder !== null) setHeld(true);
    const ended = shared && held && mounts.data !== undefined && roles.folder === null;
    const lost = ended || (shared && error instanceof DriveApiError && error.code === 'not-found');
    return { mounts: mounts.data, roles, ended, lost };
}

/* A file shared on its own, open from a list of what is shared with this person: the viewer closes with its share. */
export function useClosesWithShare(viewing: DriveNode | null, close: () => void) {
    const { data } = useQuery({ ...sharedQueryOptions, enabled: viewing !== null });
    const ended =
        viewing !== null &&
        data !== undefined &&
        !data.some(
            ({ node }) => node.id === viewing.id && node.workspaceId === viewing.workspaceId,
        );
    const name = viewing?.name;
    useEffect(() => {
        if (!ended) return;
        sayEnded(name!);
        close();
    }, [ended, name, close]);
}

export const sayEnded = (name: string) =>
    toast.add({ title: `“${name}” is no longer shared with you.` });

/*
 * Lets go of the folders listed in a drive where nothing more is shared with this person, or that
 * no share covers now: Back would draw them again before the server is asked.
 */
export function forgetShared(queryClient: QueryClient, workspaceId: string) {
    const grants = queryClient.getQueryData(sharedQueryOptions.queryKey) ?? [];
    for (const [queryKey, listing] of queryClient.getQueriesData<FolderListing>({
        queryKey: [...driveKeys.all, 'folder'],
    })) {
        if (listing?.folder.workspaceId !== workspaceId) continue;
        const up = [listing.folder, ...[...listing.ancestors].reverse()];
        if (sharedRoles(grants, up).folder === null)
            queryClient.removeQueries({ queryKey, exact: true });
    }
}
