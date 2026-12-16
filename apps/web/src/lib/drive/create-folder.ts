import type { DriveNode } from '@hushos/drive/client';
import type { QueryClient } from '@tanstack/react-query';
import { addPendingFolders, dropPendingRows, landPendingRow } from '@/lib/drive/pending-rows';

/*
 * Making folders from the New folder dialog without waiting on screen for the server: the rows
 * are drawn pending as Create is pressed (lib/drive/pending-rows.ts), the folders are sealed and
 * sent in one request in this account's own drive (no epochs asked for there, and the people this
 * person trusts loaded as the dialog opened, DriveClient.prepareFolders; a family folder or a
 * share still asks for its epochs first), and the server's answer is put into the folder's
 * listing in their place, with no listing asked for again. A failure takes the rows away and
 * says why.
 *
 * Timed by User Timing marks: `create:submitted` as Create is pressed, `create:row-shown` once a
 * pending row is on screen (usePendingRows), `create:confirmed` once the server's row replaced it.
 */
export type CreateMark = 'create:submitted' | 'create:row-shown' | 'create:confirmed';
export function markCreate(name: CreateMark) {
    if (typeof performance !== 'undefined' && performance.mark) performance.mark(name);
}

export type CreateFolderSteps = {
    /* The folders made, parents first (makeFolders, in a folder that may be written now). */
    make: (parent: DriveNode, names: string[]) => Promise<DriveNode[]>;
    /* The made rows into their folder's listing (putListed), and what else a write settles. */
    put: (
        queryClient: QueryClient,
        parentId: string,
        nodes: DriveNode[],
        options: { swap: () => void; stands: () => boolean },
    ) => Promise<void>;
    /*
     * Whether the session Create was pressed in is still the one here. Once it has ended (a lock, a
     * sign-out) the answer changes nothing on screen and says nothing; its pending rows still go.
     */
    stands: () => boolean;
    settle: (queryClient: QueryClient) => void;
    done: (nodes: DriveNode[]) => void;
    failed: (error: unknown) => void;
};

export async function createFolderRows(
    queryClient: QueryClient,
    parent: DriveNode,
    names: string[],
    steps: CreateFolderSteps,
) {
    markCreate('create:submitted');
    const pending = addPendingFolders(parent, names);
    let nodes: DriveNode[];
    try {
        nodes = await steps.make(parent, names);
    } catch (error) {
        dropPendingRows(pending);
        if (steps.stands()) steps.failed(error);
        return null;
    }
    if (!steps.stands()) {
        dropPendingRows(pending);
        return null;
    }
    // As the listing takes the server's row: the pending one stays drawn until the page draws that
    // row in its place (usePendingRows), so the folder never blinks out. An answer after the
    // session ended changes nothing, and its rows go.
    await steps
        .put(queryClient, parent.id, nodes.slice(0, 1), {
            swap: () => {
                if (!steps.stands()) return dropPendingRows(pending);
                landPendingRow(pending, nodes[0]!.id);
                markCreate('create:confirmed');
            },
            stands: steps.stands,
        })
        // Made all the same: the feed brings the row, and the pending one doesn't stay.
        .catch(() => dropPendingRows(pending));
    if (!steps.stands()) return null;
    steps.settle(queryClient);
    steps.done(nodes);
    return nodes;
}
