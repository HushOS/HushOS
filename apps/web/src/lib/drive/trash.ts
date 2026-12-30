import { DriveApiError, type WaitingIn } from '@hushos/drive/api';
import { useQueryClient, type QueryClient } from '@tanstack/react-query';
import {
    driveClient,
    driveError,
    driveKeys,
    driveOpenQueryOptions,
    beginTrash,
    refreshFolders,
    trashQueryOptions,
} from '@/lib/drive/drive';
import { sessionNow } from '@/lib/account/device-session';
import { folderCapabilities } from '@/lib/drive/folder-capabilities';
import { drainTrash, myTrashWords, type TrashPlace } from '@/lib/drive/trash-place';
import { toldIn } from '@/lib/drive/waiting-told';
import { KEY_CHANGE_WAIT } from '@/lib/families/key-change-words';

/*
 * Empties the trash a batch at a time until the server reports nothing left.
 * Opens Drive first, so it works from any page, and refreshes every listing
 * after each batch so the person watches it drain, then the catalogue behind
 * Recent and search. Returns what was purged; null when the session it began in
 * ended first, and then nothing more is sent and nothing is to be said. `told`: what the person was told
 * waits in it, sent through links.
 */
export async function emptyTrashAll(
    queryClient: QueryClient,
    userId: string,
    told: WaitingIn[],
    onProgress?: (purged: number) => void,
    stands = sessionNow(),
) {
    const { workspaceId } = await queryClient.fetchQuery(driveOpenQueryOptions(userId));
    const purged = await drainTrash(
        (check) => driveClient.emptyTrash(check, toldIn(told, workspaceId)),
        stands,
        (gone) => {
            onProgress?.(gone);
            return queryClient.invalidateQueries({ queryKey: driveKeys.all });
        },
    );
    if (purged === null) return null;
    // Recent, search and tags too, now rather than at the next poll (from the palette as from Trash).
    await refreshFolders(queryClient);
    return purged;
}

/* Why a restore or a deletion failed, in the person's words. */
export function trashError(error: unknown) {
    return error instanceof DriveApiError && error.code === 'rotating'
        ? KEY_CHANGE_WAIT
        : driveError(error);
}

/*
 * My files' Trash, for the one Trash view (components/drive/trash-view.tsx): everything in it is
 * this person's to restore and delete. `tabs`: the family's Trash is a tab beside it. The family's
 * place is lib/families/trash-place.ts, which loads the families layer.
 */
export function useMyTrash(
    { userId, rootId }: { userId: string; rootId: string },
    tabs: boolean,
): TrashPlace {
    const queryClient = useQueryClient();
    return {
        kind: 'mine',
        query: trashQueryOptions,
        refused: () => (folderCapabilities({ kind: 'mine' }).restore ? null : 'read-only'),
        top: () => ({ id: rootId, name: 'My files' }),
        begin: () => beginTrash(null),
        // The server empties it whole, a step at a time: a folder's contents go with it, so it can
        // count more than the rows listed.
        empty: async (run, going, onGone, told) => {
            await emptyTrashAll(
                queryClient,
                userId,
                told,
                (purged) => onGone(Math.min(purged, going.length)),
                run.stands,
            );
            return { gone: going.length, error: null };
        },
        words: myTrashWords(tabs),
    };
}
