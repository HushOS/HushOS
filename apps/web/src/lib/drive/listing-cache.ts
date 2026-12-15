import type { DriveClient, DriveNode } from '@hushos/drive/client';
import type { QueryClient } from '@tanstack/react-query';

/* A folder's listing in the query cache (driveKeys.folder). */
export const folderKey = (folderId: string) => ['drive', 'folder', folderId] as const;

/*
 * Rows a write's own answer gave (a folder made, a file uploaded), put into their folder's
 * listing where one is held, rather than listing the folder again: the server's rows, opened and
 * checked here as a listing's are. A row of the same id is replaced. A listing on its way was
 * asked for before the write and would draw the folder without the row, so it is called off; the
 * feed still reconciles behind (catchUpCatalogues). With no listing held yet, the one on its way
 * may predate the write: it is asked for again.
 */
export async function putListed(
    queryClient: QueryClient,
    parentId: string,
    nodes: DriveNode[],
    /* Run in the same turn as the rows go in: pending rows they replace go then, never apart. */
    swap?: () => void,
) {
    const key = folderKey(parentId);
    type Listing = Awaited<ReturnType<DriveClient['listFolder']>>;
    if (!queryClient.getQueryData<Listing>(key)) {
        swap?.();
        await queryClient.invalidateQueries({ queryKey: key });
        return;
    }
    await queryClient.cancelQueries({ queryKey: key });
    queryClient.setQueryData<Listing>(key, (listing) => {
        if (!listing) return listing;
        const ids = new Set(nodes.map((node) => node.id));
        return {
            ...listing,
            children: [...listing.children.filter((child) => !ids.has(child.id)), ...nodes],
        };
    });
    swap?.();
}
