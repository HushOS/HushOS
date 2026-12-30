import { waitingNow, type WaitingIn } from '@hushos/drive/api';
import type { DriveClient } from '@hushos/drive/client';
import { useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { useId, useState } from 'react';
import { authClient } from '@/lib/auth/auth-client';
import { driveClient, driveKeys, driveOpenQueryOptions } from '@/lib/drive/drive';
import { byDrive } from '@/lib/drive/waiting-told';
import { capabilitiesQueryOptions } from '@/lib/families/families-shell';
import { GroupApiError, groupsApi } from '@/lib/groups/api';

/*
 * What came through links, anybody's, and hasn't been added: it goes with the folder its link is on. Asked of
 * the server each time a question opens that would delete such a folder (components/drive/waiting-loss.tsx
 * says it), and sent back with the answer: with more there by then nothing is deleted, and the question is
 * asked again with the number there is.
 */
export type WaitingCount = Awaited<ReturnType<DriveClient['waitingCounts']>>[number];
export type WaitingLoss =
    | { state: 'asking' }
    | { state: 'failed'; again: () => void }
    | {
          state: 'known';
          files: number;
          /* The same by drive, as the delete sends it. */
          told: WaitingIn[];
          /* Asked again: `since`, after a number was said that is no longer right. */
          again?: { since: boolean };
      };
export const NO_LOSS: WaitingLoss = { state: 'known', files: 0, told: [] };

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
    return (await waitingAnywhere()).filter(
        (folder) => folder.workspaceId === workspaceId && folder.trashed.length > 0,
    );
}
/* Those an account's deletion takes: in its own drive, and in a family nobody else is in. */
export async function waitingWithAccount() {
    const waiting = await waitingAnywhere();
    if (!waiting.length) return waiting;
    const { spaces } = await groupsApi.spaces().catch((error: unknown) => {
        if (error instanceof GroupApiError && error.status === 501) return { spaces: [] };
        throw error;
    });
    const stays = new Set<string>();
    for (const { space, areas } of spaces) {
        if (space.kind !== 'group') continue;
        const { members } = await groupsApi.group(space.groupId);
        if (members.filter(({ state }) => state === 'active').length > 1)
            for (const { workspaceId } of areas) stays.add(workspaceId);
    }
    return waiting.filter(({ workspaceId }) => !stays.has(workspaceId));
}

type Question = {
    open: boolean;
    count: number;
    goes: (folder: WaitingCount) => boolean;
    /* What the server refused with, in place of what was asked of it: for this question, or for the next. */
    now?: WaitingIn[];
    next?: WaitingIn[];
    /* The number last said. */
    said: number;
};

/*
 * `open`: whether the question is. `goes`: which of those `ask` found would go. Known to be none, at
 * once, where the server has no such links. As the question closes, it says what it said.
 *
 * `refused` takes what a delete failed with: true where more waits than was told, and then this question,
 * or the next where this one has closed, says what the server said there is.
 */
export function useWaitingLoss(
    open: boolean,
    goes: (folder: WaitingCount) => boolean = () => true,
    ask: (queryClient: QueryClient) => Promise<WaitingCount[]> = waitingAnywhere,
): { loss: WaitingLoss; refused: (error: unknown) => boolean } {
    const queryClient = useQueryClient();
    const { data: can } = useQuery(capabilitiesQueryOptions);
    const page = useId();
    const [asked, setAsked] = useState<Question>({ open: false, count: 0, goes, said: 0 });
    if (asked.open !== open)
        setAsked(
            open
                ? { ...asked, open, count: asked.count + 1, goes, now: asked.next, next: undefined }
                : { ...asked, open },
        );
    const none = can !== undefined && !can.addLinks;
    const waiting = useQuery({
        queryKey: [...driveKeys.all, 'waiting', page, asked.count],
        queryFn: async () => {
            const { addLinks } = await queryClient.fetchQuery(capabilitiesQueryOptions);
            return addLinks ? ask(queryClient) : [];
        },
        enabled: open && asked.open && !none && !asked.now,
        staleTime: Infinity,
        gcTime: 0,
        retry: 1,
    });
    const known = (told: WaitingIn[]) => ({
        state: 'known' as const,
        files: told.reduce((total, { files }) => total + files, 0),
        told,
    });
    const found = () => byDrive(waiting.data!.filter(open ? goes : asked.goes));
    const loss: WaitingLoss = asked.now
        ? { ...known(asked.now), again: { since: asked.said > 0 } }
        : none
          ? NO_LOSS
          : waiting.isFetching
            ? { state: 'asking' }
            : waiting.isError
              ? { state: 'failed', again: () => void waiting.refetch() }
              : waiting.data
                ? known(found())
                : { state: 'asking' };
    const refused = (error: unknown) => {
        const now = waitingNow(error);
        if (!now) return false;
        const said = loss.state === 'known' ? loss.files : 0;
        setAsked((at) => (at.open ? { ...at, now, said } : { ...at, next: now, said }));
        return true;
    };
    return { loss, refused };
}
