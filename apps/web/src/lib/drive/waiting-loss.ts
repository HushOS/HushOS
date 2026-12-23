import type { DriveClient } from '@hushos/drive/client';
import { useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { useId, useState } from 'react';
import { authClient } from '@/lib/auth/auth-client';
import { driveClient, driveKeys, driveOpenQueryOptions } from '@/lib/drive/drive';
import { capabilitiesQueryOptions } from '@/lib/families/families-shell';
import { groupsApi } from '@/lib/groups/api';

/*
 * What came through this person's links and hasn't been added: it goes with the folder its link is on,
 * and nobody else can open it. Asked of the server each time a question opens that would delete such a
 * folder, or give it up (components/drive/waiting-loss.tsx says it).
 */
export type WaitingCount = Awaited<ReturnType<DriveClient['waitingCounts']>>[number];
export type WaitingLoss =
    | { state: 'asking' }
    | { state: 'failed'; again: () => void }
    | { state: 'known'; files: number };

const waitingAnywhere = () => driveClient.waitingCounts();
/* Those in a family's folders, by the family's own list of them: one may not be open in this tab. */
export async function waitingInFamily(groupId: string) {
    const [waiting, { spaces }] = await Promise.all([waitingAnywhere(), groupsApi.spaces()]);
    const folders = new Set(
        spaces
            .filter(({ space }) => space.kind === 'group' && space.groupId === groupId)
            .flatMap(({ areas }) => areas.map(({ workspaceId }) => workspaceId)),
    );
    return waiting.filter(({ workspaceId }) => folders.has(workspaceId));
}
/* Those for what is in this person's own Trash: all of it, however little of it is listed. */
export async function waitingInMyTrash(queryClient: QueryClient) {
    const userId = authClient.store.getState().unlockedUserId;
    if (!userId) throw new Error('Unlock your account first.');
    const { workspaceId } = await queryClient.fetchQuery(driveOpenQueryOptions(userId));
    return (await driveClient.waitingCounts()).filter(
        (link) => link.workspaceId === workspaceId && link.trashed.length > 0,
    );
}

/*
 * `open`: whether the question is. `goes`: which of those `ask` found would go. Known to be none, at
 * once, where the server has no such links. As the question closes, it says what it said.
 */
export function useWaitingLoss(
    open: boolean,
    goes: (link: WaitingCount) => boolean = () => true,
    ask: (queryClient: QueryClient) => Promise<WaitingCount[]> = waitingAnywhere,
): WaitingLoss {
    const queryClient = useQueryClient();
    const { data: can } = useQuery(capabilitiesQueryOptions);
    const page = useId();
    const [opening, setOpening] = useState({ open: false, count: 0, goes });
    if (opening.open !== open)
        setOpening(open ? { open, count: opening.count + 1, goes } : { ...opening, open });
    const none = can !== undefined && !can.addLinks;
    const waiting = useQuery({
        queryKey: [...driveKeys.all, 'waiting', page, opening.count],
        queryFn: async () => {
            const { addLinks } = await queryClient.fetchQuery(capabilitiesQueryOptions);
            return addLinks ? ask(queryClient) : [];
        },
        enabled: open && opening.open && !none,
        staleTime: Infinity,
        gcTime: 0,
        retry: 1,
    });
    if (none) return { state: 'known', files: 0 };
    if (waiting.isFetching) return { state: 'asking' };
    if (waiting.isError) return { state: 'failed', again: () => void waiting.refetch() };
    if (!waiting.data) return { state: 'asking' };
    return {
        state: 'known',
        files: waiting.data
            .filter(open ? goes : opening.goes)
            .reduce((total, { files }) => total + files, 0),
    };
}
