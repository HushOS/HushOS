import { DriveApiError, waitingNow, type WaitingTold } from '@hushos/drive/api';
import type { DriveClient, TrashItem } from '@hushos/drive/client';
import { MAX_WAITING_LINKS } from '@hushos/drive/protocol';
import { useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { useId, useMemo, useState } from 'react';
import { authClient } from '@/lib/auth/auth-client';
import { driveClient, driveKeys, driveOpenQueryOptions } from '@/lib/drive/drive';
import { trashKey } from '@/lib/drive/trash-place';
import { capabilitiesQueryOptions } from '@/lib/families/families-shell';
import { GroupApiError, groupsApi } from '@/lib/groups/api';

/*
 * What came through links, anybody's, and hasn't been added: it goes with the folder its link is on. Asked of
 * the server each time a question opens that would delete such a folder (components/drive/waiting-loss.tsx
 * says it), and sent back with the answer: with more there by then nothing is deleted, and the question is
 * asked again with the number there is.
 */
export type WaitingCount = Awaited<ReturnType<DriveClient['waitingCounts']>>[number];
export type WaitingLoss = (
    | { state: 'asking' }
    | { state: 'failed'; retry: () => void }
    /* From more links than one delete can name (MAX_WAITING_LINKS). */
    | { state: 'many' }
    | {
          state: 'known';
          files: number;
          /* The same link by link, as every request of the delete sends it. */
          told: WaitingTold[];
      }
) & {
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
/*
 * Those for what emptying this person's own Trash takes, however little of it is listed: with the `upTo` the
 * emptying is to have, so a folder put in since is in neither.
 */
export async function waitingInMyTrash(queryClient: QueryClient, upTo: string | undefined) {
    const userId = authClient.store.getState().unlockedUserId;
    if (!userId) throw new Error('Unlock your account first.');
    const { workspaceId } = await queryClient.fetchQuery(driveOpenQueryOptions(userId));
    return driveClient.waitingCounts({ workspaceId, upTo });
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

/*
 * How many wait in each folder that the Trash lists and this person may delete for good, in a folder inside it too:
 * those it stays for. The server asks that of the link's own folder, so a listed one is asked by its own answer.
 * Under the Trash's key, so it is read again whenever that is. `may`: whether any could wait, which is so until the
 * server has said that it has no such links; without an answer about the files, none is known.
 */
export function useWaitingInTrash(rows: readonly TrashItem[]) {
    const { data: can } = useQuery(capabilitiesQueryOptions);
    const { data: links } = useQuery({
        queryKey: [...driveKeys.trash, 'waiting'],
        queryFn: waitingAnywhere,
        enabled: can?.addLinks === true && rows.some(({ node }) => node.kind === 'folder'),
        retry: 1,
    });
    return useMemo(() => {
        const files = new Map<string, number>();
        const may = can === undefined || can.addLinks === true;
        if (!can?.addLinks || !links) return { files, may };
        const listed = new Set(
            rows.filter(({ mayDelete }) => mayDelete).map(({ node }) => trashKey(node)),
        );
        for (const link of links)
            for (const id of link.trashed) {
                const key = trashKey({ workspaceId: link.workspaceId, id });
                if (listed.has(key)) files.set(key, (files.get(key) ?? 0) + link.files);
            }
        return { files, may };
    }, [can, links, rows]);
}

type Question = {
    open: boolean;
    count: number;
    goes: (link: WaitingCount) => boolean;
    /* What the server refused the last answer with: for this question, or for the next. */
    now?: Refusal;
    next?: Refusal;
};
/* `since`: whether a number had been said; `gone`: how many items went before it; `upTo`: what the delete went by. */
type Refusal = { told: WaitingTold[]; since: boolean; gone: number; upTo?: string };

/* Links switched off: the server no longer says what waits, but refuses a delete that would take it. */
const notOffered = (error: unknown) => error instanceof DriveApiError && error.status === 404;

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
 *
 * `reading`: where what goes depends on a reading of its own (useTrashQuestion). What waits is asked of the server
 * once that one is there, and anew for the next one, also after a refusal: what the server said then was of the
 * reading before. Where it can't be asked, that is all there is, and holds with the `upTo` it was refused with (`by`).
 */
export function useWaitingLoss(
    open: boolean,
    goes: (link: WaitingCount) => boolean = () => true,
    ask: (queryClient: QueryClient) => Promise<WaitingCount[]> = waitingAnywhere,
    reading?: { id: number; ready: boolean; upTo: string | undefined },
): {
    loss: WaitingLoss;
    refused: (error: unknown, gone?: number) => Promise<boolean>;
    by?: { upTo?: string };
} {
    const queryClient = useQueryClient();
    const { data: can } = useQuery(capabilitiesQueryOptions);
    const page = useId();
    const [asked, setAsked] = useState<Question>({ open: false, count: 0, goes });
    if (asked.open !== open)
        setAsked(
            open
                ? { ...asked, open, count: asked.count + 1, goes, now: asked.next, next: undefined }
                : { ...asked, open },
        );
    const { now } = asked;
    const none = can !== undefined && !can.addLinks;
    const waiting = useQuery({
        queryKey: [...driveKeys.all, 'waiting', page, asked.count, reading?.id, reading?.upTo],
        queryFn: async () => {
            const { addLinks } = await queryClient.fetchQuery(capabilitiesQueryOptions);
            if (!addLinks) return null;
            return ask(queryClient).catch((error: unknown) => {
                if (notOffered(error)) return null;
                throw error;
            });
        },
        enabled: open && asked.open && !none && (reading ? reading.ready : !now),
        staleTime: Infinity,
        gcTime: 0,
        retry: 1,
    });
    const off = none || waiting.data === null;
    const by = now && (!reading || off) ? now : undefined;
    const known = (told: WaitingTold[]): WaitingLoss =>
        told.length > MAX_WAITING_LINKS
            ? { state: 'many' }
            : {
                  state: 'known',
                  files: told.reduce((sum, { files }) => sum + files, 0),
                  told,
              };
    const counted = () =>
        waiting
            .data!.filter(open ? goes : asked.goes)
            .map(({ linkId, files, until }) => ({ linkId, files, until }));
    const found: WaitingLoss = by
        ? known(by.told)
        : off
          ? NO_LOSS
          : waiting.isFetching
            ? { state: 'asking' }
            : waiting.isError
              ? { state: 'failed', retry: () => void waiting.refetch() }
              : waiting.data
                ? known(counted())
                : { state: 'asking' };
    const loss: WaitingLoss = now
        ? { ...found, again: { since: now.since, gone: now.gone } }
        : found;
    const refused = async (error: unknown, gone = 0) => {
        const told = waitingNow(error);
        if (!told) return false;
        const since = loss.state === 'known' && loss.files > 0;
        await readAgain(queryClient);
        const { upTo } = by ?? reading ?? {};
        const refusal: Refusal = { told, since, gone, upTo };
        setAsked((at) => ({ ...at, [at.open ? 'now' : 'next']: refusal }));
        return true;
    };
    return { loss, refused, by };
}
