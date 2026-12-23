import type { DriveNode } from '@hushos/drive/client';
import { useQueryClient, type QueryClient } from '@tanstack/react-query';
import { useCallback, useState } from 'react';
import { driveKeys, folderQueryOptions, groupOfSpace } from '@/lib/drive/drive';
import { isRefusal } from '@/lib/drive/share-ended';
import { editTargetOf } from '@/lib/editor/text-save';

export const SAVE_TO_MINE = 'Save to My files';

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
 * Where an editor saves: into the file's own folder, or (`toMine`) as a new file at the top of the
 * person's own files, once they can't change it there: its share ended or only shows it now, or a
 * family's folder may only be read (`ended`), or the server said the folder is gone when a save asked
 * for it. A lost connection never says it. Nor does a family that let its person go: what was written
 * in it isn't carried out.
 */
export function useSavePlace(rootId: string, ended: boolean) {
    const queryClient = useQueryClient();
    const [refused, setRefused] = useState(false);
    // The copy in their own files is what the editor writes from then on.
    const [moved, setMoved] = useState(false);
    const toMine = !moved && (ended || refused);
    /* The file's folder and the file now; null for the file when either is gone. */
    const beside = useCallback(
        async (file: DriveNode) => {
            try {
                return await besideFile(queryClient, file);
            } catch (error) {
                if (!isRefusal(error) || groupOfSpace(file.workspaceId) !== null) throw error;
                setRefused(true);
                return { folder: null, file: null };
            }
        },
        [queryClient],
    );
    /* The folder a copy goes into, asked for afresh each time. */
    const copyFolder = useCallback(
        async (file: DriveNode) => {
            if (!toMine) return besideFile(queryClient, file);
            const listing = await queryClient.fetchQuery({
                ...folderQueryOptions(rootId),
                staleTime: 0,
            });
            return { folder: listing.folder, children: listing.children };
        },
        [queryClient, rootId, toMine],
    );
    const copied = useCallback(() => setMoved(toMine), [toMine]);
    /* A save that failed may mean the file is only shown to them now, which nothing here tells of: the list of shares says. */
    const askShares = useCallback(
        () => void queryClient.invalidateQueries({ queryKey: driveKeys.shared }),
        [queryClient],
    );
    return { toMine, beside, copyFolder, copied, askShares };
}
