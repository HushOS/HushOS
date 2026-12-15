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
    put: (parentId: string, rows: DriveNode[], stands: () => boolean) => Promise<void>;
    relist: (parentId: string) => Promise<void>;
    landed?: () => void;
};
/*
 * Each node comes with the session it was published in (`stands`), held from the moment it is
 * queued: a lock and an unlock while it waits or opens make it another session's, and it then
 * changes nothing, neither the listing nor a listing asked for again.
 */
export function createLanding(deps: Landing) {
    const waiting = new Map<string, { node: NodeView; stands: () => boolean }[]>();
    async function land(parentId: string) {
        const queued = waiting.get(parentId) ?? [];
        waiting.delete(parentId);
        let live = queued.filter((entry) => entry.stands());
        if (!live.length) return;
        const stands = () => live.every((entry) => entry.stands());
        try {
            const rows = await deps.open(live.map((entry) => entry.node));
            live = live.filter((entry) => entry.stands());
            if (!live.length) return;
            const kept = new Set(live.map((entry) => entry.node.id));
            const shown = rows.filter((row) => kept.has(row.id));
            // A row that didn't open here (its folder's keys not open on this device, say) would
            // draw as an unreadable item: the folder is listed again, which opens it on the way.
            if (shown.some((row) => row.openError))
                throw new Error(shown.find((row) => row.openError)!.openError!);
            await deps.put(parentId, shown, stands);
            if (stands()) deps.landed?.();
        } catch {
            if (live.some((entry) => entry.stands())) await deps.relist(parentId).catch(() => {});
        }
    }
    return (node: NodeView, parentId: string, stands: () => boolean) => {
        const queued = waiting.get(parentId);
        if (queued) return void queued.push({ node, stands });
        waiting.set(parentId, [{ node, stands }]);
        // After whatever else finishes in this turn, so a burst goes in as one.
        setTimeout(() => void land(parentId));
    };
}
