import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useId, useState } from 'react';
import { useSessionQuestion } from '@/lib/account/session-question';
import { authClient } from '@/lib/auth/auth-client';
import { BREAKDOWN, emptyTrashText } from '@/lib/billing/storage';
import { driveClient, driveKeys, driveOpenQueryOptions } from '@/lib/drive/drive';
import { myTrashWords } from '@/lib/drive/trash-place';
import { NO_LOSS, useWaitingLoss, waitingInMyTrash } from '@/lib/drive/waiting-loss';
import {
    activeFamily,
    familiesQueryOptions,
    useGroupsEnabled,
} from '@/lib/families/families-shell';

/* Where there was no reading: a count from before could be too small. */
export const EVERYTHING_GOES = 'Everything in the Trash is deleted for good. This can’t be undone.';
export const NOTHING_THERE = 'The Trash is empty.';

/*
 * What the question before My files' Trash is emptied says, wherever it is asked. The server empties all of it,
 * whatever this device lists, so it is read anew each time the question opens (`open`) and a count is only ever from
 * that reading. `upTo` is that reading's, for the emptying: what comes in after it stays. Without one (no reading, or
 * a server up to 1.16.0) everything goes, and no count is said. `ready`: whether it may be answered yet. What it said
 * stays as it closes, and through a refresh.
 * `loss`: what waits in what it counted, sent through links; also part of `ready`. `refused` as useWaitingLoss's:
 * the Trash is then read anew for the question after it too, this one where it stays open. Where the server can't be
 * asked what waits, that question is of what was refused, and says no count.
 * `end` closes it when the session it was asked in is over; `stands` is whether that one is still here.
 */
export function useTrashQuestion(open: boolean, end: () => void) {
    const queryClient = useQueryClient();
    const stands = useSessionQuestion(open, end);
    const page = useId();
    const [opening, setOpening] = useState({ open: false, count: 0 });
    if (opening.open !== open)
        setOpening({ open, count: open ? opening.count + 1 : opening.count });
    const now = useQuery({
        // Not among Drive's own, which are all read again after any change.
        queryKey: ['trash-question', page, opening.count],
        queryFn: async () => {
            const userId = authClient.store.getState().unlockedUserId;
            if (!userId) throw new Error('Unlock your account first.');
            await queryClient.fetchQuery(driveOpenQueryOptions(userId));
            return driveClient.storageBreakdown();
        },
        enabled: open && opening.open,
        staleTime: Infinity,
        gcTime: 0,
        retry: false,
        // Offline it fails at once and says so, rather than wait for a connection.
        networkMode: 'always',
    });
    const { data } = now;
    const nothing = data?.trashItems === 0;
    const read = data?.trashUpTo ?? undefined;
    const waiting = useWaitingLoss(open, undefined, (client) => waitingInMyTrash(client, read), {
        id: opening.count,
        ready: !now.isPending && !nothing,
        upTo: read,
    });
    const { by } = waiting;
    const upTo = by ? by.upTo : read;
    const refused = async (error: unknown, gone: number) => {
        if (!(await waiting.refused(error, gone))) return false;
        setOpening((at) => (at.open ? { ...at, count: at.count + 1 } : at));
        return true;
    };
    useEffect(() => {
        // The figures beside the question are then these too. Not once it is closed: they may be older, or nobody's here.
        if (!open || !data || !stands()) return;
        queryClient.setQueryData(BREAKDOWN, data);
        // Restored elsewhere, which the feed doesn't say: a list on screen still has what was there.
        if (data.trashItems === 0)
            void queryClient.invalidateQueries({ queryKey: driveKeys.trash });
    }, [open, data, stands, queryClient]);
    const loss = nothing ? { ...NO_LOSS, again: waiting.loss.again } : waiting.loss;
    return {
        stands,
        upTo,
        says: nothing
            ? NOTHING_THERE
            : data && upTo && !by
              ? emptyTrashText(data)
              : EVERYTHING_GOES,
        ready: !now.isPending && !nothing && loss.state === 'known',
        loss,
        refused,
    };
}

/* Its title: which Trash it is, for somebody whose family has one beside it. */
export function useTrashTitle(userId: string, open: boolean) {
    const groups = useGroupsEnabled();
    const families = useQuery({ ...familiesQueryOptions(userId), enabled: open && groups });
    return myTrashWords(groups && activeFamily(families.data) !== undefined).emptyTitle;
}
