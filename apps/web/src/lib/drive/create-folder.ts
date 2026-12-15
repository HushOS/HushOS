import type { DriveNode } from '@hushos/drive/client';
import type { QueryClient } from '@tanstack/react-query';
import { addPendingFolders, dropPendingRows } from '@/lib/drive/pending-rows';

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
        swap: () => void,
    ) => Promise<void>;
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
        steps.failed(error);
        return null;
    }
    // In the same turn as the listing takes the server's rows: the pending ones never blink out.
    await steps
        .put(queryClient, parent.id, nodes.slice(0, 1), () => {
            dropPendingRows(pending);
            markCreate('create:confirmed');
        })
        // Made all the same: the feed brings the row, and the pending one doesn't stay.
        .catch(() => dropPendingRows(pending));
    steps.settle(queryClient);
    steps.done(nodes);
    return nodes;
}
