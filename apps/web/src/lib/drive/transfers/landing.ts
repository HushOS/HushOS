import type { NodeView } from '@hushos/drive/api';
import type { DriveNode } from '@hushos/drive/client';

/*
 * A finished upload's row goes into its folder's listing from the completion's own answer (the
 * server's node, opened and checked here as a listing's rows are), in place of the pending row,
 * rather than the folder being listed again. Those that finish together go in together, a burst
 * at a time per folder: one opening and one change to the listing, not one per file. A burst
 * whose rows won't open here, whole or any one of them, is left to a listing asked for again.
 */
export type Landing = {
    open: (nodes: NodeView[]) => Promise<DriveNode[]>;
    put: (parentId: string, rows: DriveNode[]) => Promise<void>;
    relist: (parentId: string) => Promise<void>;
    landed?: () => void;
};
export function createLanding(deps: Landing) {
    const waiting = new Map<string, NodeView[]>();
    async function land(parentId: string) {
        const nodes = waiting.get(parentId) ?? [];
        waiting.delete(parentId);
        try {
            const rows = await deps.open(nodes);
            // A row that didn't open here (its folder's keys not open on this device, say) would
            // draw as an unreadable item: the folder is listed again, which opens it on the way.
            if (rows.some((row) => row.openError))
                throw new Error(rows.find((row) => row.openError)!.openError!);
            await deps.put(parentId, rows);
            deps.landed?.();
        } catch {
            await deps.relist(parentId).catch(() => {});
        }
    }
    return (node: NodeView, parentId: string) => {
        const queued = waiting.get(parentId);
        if (queued) return void queued.push(node);
        waiting.set(parentId, [node]);
        // After whatever else finishes in this turn, so a burst goes in as one.
        setTimeout(() => void land(parentId));
    };
}
