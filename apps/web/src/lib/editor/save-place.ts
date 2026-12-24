import { DriveApiError } from '@hushos/drive/api';
import type { DriveNode } from '@hushos/drive/client';
import { useQueryClient, type QueryClient } from '@tanstack/react-query';
import { useCallback, useState } from 'react';
import { clientFor, driveKeys, folderQueryOptions, groupOfSpace } from '@/lib/drive/drive';
import { isRefusal } from '@/lib/drive/share-ended';
import { editTargetOf, myFilesOf, type CheckNow } from '@/lib/editor/text-save';

export const SAVE_TO_MINE = 'Save to My files';

/* A copy into the person's own files that failed once its editor's page had gone: nothing else is there to say it. */
export const notSavedToMine = (name: string) => `Couldn’t save “${name}” to My files`;

/*
 * The file's folder and the file as the server lists them now, asked for in the file's own folder
 * and workspace and held to them (editTargetOf): the save path looks the file up there again
 * before sealing, and a listing answering for another folder is refused.
 */
async function besideFile(queryClient: QueryClient, file: DriveNode) {
    const listing = await queryClient.fetchQuery({
        ...folderQueryOptions(file.parentId!, file.workspaceId),
        staleTime: 0,
    });
    return { ...editTargetOf(listing, file), children: listing.children };
}

/*
 * The server's own answer that a file's folder can't be saved into any more: gone or no longer
 * theirs, or in the Trash. A lost connection never says it. Nor does a family's folder that isn't
 * there: the family may have let them go, and what was written in it isn't carried out.
 */
function folderGone(error: unknown, file: DriveNode) {
    if (error instanceof DriveApiError && error.code === 'trashed') return true;
    return isRefusal(error) && groupOfSpace(file.workspaceId) === null;
}

/*
 * Where an editor saves the file it writes now: into that file's own folder, or (`toMine`) as a new
 * file at the top of the person's own files, once they can't change it there: its share ended or
 * only shows it now, or a family's folder may only be read (`ended`, said of that same file), or the
 * server said the folder is gone when a save asked for it.
 */
export function useSavePlace(
    { workspaceId, rootId }: { workspaceId: string; rootId: string },
    ended: boolean,
) {
    const queryClient = useQueryClient();
    const [refused, setRefused] = useState(false);
    const toMine = ended || refused;
    /* The file's folder and the file now; null for the file when either is gone. */
    const beside = useCallback(
        async (file: DriveNode) => {
            try {
                return await besideFile(queryClient, file);
            } catch (error) {
                if (!folderGone(error, file)) throw error;
                setRefused(true);
                return { folder: null, file: null, children: [] };
            }
        },
        [queryClient],
    );
    /*
     * The folder a copy goes into, asked for afresh each time; null when it is gone. `mine`: the top
     * of the person's own files, settled by the button pressed, whatever is found out while it saves.
     */
    const copyFolder = useCallback(
        async (file: DriveNode, mine: boolean) => {
            if (!mine) return beside(file);
            const listing = await queryClient.fetchQuery({
                ...folderQueryOptions(rootId),
                staleTime: 0,
            });
            return myFilesOf(listing, { workspaceId, rootId });
        },
        [queryClient, beside, workspaceId, rootId],
    );
    /* A copy is what the editor writes from here: what was said of the folder before is not its. */
    const copied = useCallback(() => setRefused(false), []);
    /* A save that failed may mean the file is only shown to them now, which nothing here tells of: the list of shares says. */
    const askShares = useCallback(
        () => void queryClient.invalidateQueries({ queryKey: driveKeys.shared }),
        [queryClient],
    );
    return { toMine, beside, copyFolder, copied, askShares };
}

/*
 * Who wrote a copy's sources, as trust stands now: each asked of its own drive's client. The text may
 * come from someone else's drive and its name from the person's own.
 */
export const checkSources: CheckNow = async (nodes) =>
    clientFor(nodes[0]!.workspaceId).checkNow(nodes);
