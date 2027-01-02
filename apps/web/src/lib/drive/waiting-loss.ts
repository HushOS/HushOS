import { waitingNow, type WaitingTold } from '@hushos/drive/api';
import type { DriveClient } from '@hushos/drive/client';
import { MAX_WAITING_LINKS } from '@hushos/drive/protocol';
import { useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { useId, useState } from 'react';
import { authClient } from '@/lib/auth/auth-client';
import { driveClient, driveKeys, driveOpenQueryOptions } from '@/lib/drive/drive';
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
    /* From more links than one delete can name (MAX_WAITING_LINKS). */
    | { state: 'many' }
    | {
          state: 'known';
          files: number;
          /* The same link by link, as every request of the delete sends it. */
          told: WaitingTold[];
          /* Asked again: `since`, after a number was said that is no longer right; `gone`, how many items went by then. */
          again?: { since: boolean; gone: number };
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
        (link) => link.workspaceId === workspaceId && link.trashed.length > 0,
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
    goes: (link: WaitingCount) => boolean;
    /* What the server refused with, in place of what was asked of it: for this question, or for the next. */
    now?: WaitingTold[];
    next?: WaitingTold[];
    /* The number last said, and how many items went before the refusal. */
    said: number;
    gone: number;
};

/* What is in the Trash and how much room everything takes: read again before the question is asked again. */
const readAgain = (queryClient: QueryClient) =>
    Promise.all(
        [driveKeys.trash, [...driveKeys.all, 'storage'], ['auth', 'storage']].map((queryKey) =>
            queryClient.invalidateQueries({ queryKey }),
        ),
    );

/*
 * `open`: whether the question is. `goes`: which of those `ask` found would go. Known to be none, at
 * once, where the server has no such links. As the question closes, it says what it said.
 *
 * `refused` takes what a delete failed with: true where more waits than was told, and then this question,
 * or the next where this one has closed, says what the server said there is, and how many items (`gone`) the
 * requests before it deleted. By then the lists are as they are now.
 */
export function useWaitingLoss(
    open: boolean,
    goes: (link: WaitingCount) => boolean = () => true,
    ask: (queryClient: QueryClient) => Promise<WaitingCount[]> = waitingAnywhere,
): { loss: WaitingLoss; refused: (error: unknown, gone?: number) => Promise<boolean> } {
    const queryClient = useQueryClient();
    const { data: can } = useQuery(capabilitiesQueryOptions);
    const page = useId();
    const [asked, setAsked] = useState<Question>({ open: false, count: 0, goes, said: 0, gone: 0 });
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
    const known = (told: WaitingTold[], again?: { since: boolean; gone: number }): WaitingLoss =>
        told.length > MAX_WAITING_LINKS
            ? { state: 'many' }
            : {
                  state: 'known',
                  files: told.reduce((sum, { files }) => sum + files, 0),
                  told,
                  again,
              };
    const found = () =>
        waiting
            .data!.filter(open ? goes : asked.goes)
            .map(({ linkId, files, until }) => ({ linkId, files, until }));
    const loss: WaitingLoss = asked.now
        ? known(asked.now, { since: asked.said > 0, gone: asked.gone })
        : none
          ? NO_LOSS
          : waiting.isFetching
            ? { state: 'asking' }
            : waiting.isError
              ? { state: 'failed', again: () => void waiting.refetch() }
              : waiting.data
                ? known(found())
                : { state: 'asking' };
    const refused = async (error: unknown, gone = 0) => {
        const now = waitingNow(error);
        if (!now) return false;
        const said = loss.state === 'known' ? loss.files : 0;
        await readAgain(queryClient);
        setAsked((at) => ({ ...at, [at.open ? 'now' : 'next']: now, said, gone }));
        return true;
    };
    return { loss, refused };
}
