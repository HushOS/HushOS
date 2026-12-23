import type { DriveClient, DriveNode } from '@hushos/drive/client';

/*
 * What someone pressed for, once the feed has caught up: asked first of all, before anything is read or
 * planned, since a page just opened is still taking its feed in (DriveClient.changedSince: a few seconds
 * at most, every place at once). `left` goes on as it is; `changed` is what another device changed since
 * it was drawn, and what was picked inside such a folder, which goes with its folder or not at all.
 */
export async function asShown(
    nodes: DriveNode[],
    how: {
        clientFor: (workspaceId: string) => Pick<DriveClient, 'changedSince'>;
        /* Why nothing may be changed in a workspace now: nothing waits there, and the send says it. */
        refuse?: (workspaceId: string) => string | null;
        /* The folders an item sits in, as far as this device knows; any order. */
        above: (node: DriveNode) => { id: string }[];
    },
) {
    const places = new Map<string, DriveNode[]>();
    for (const node of nodes)
        places.set(node.workspaceId, [...(places.get(node.workspaceId) ?? []), node]);
    const changed = new Set<DriveNode>();
    await Promise.all(
        [...places].map(async ([workspaceId, here]) => {
            if (how.refuse?.(workspaceId)) return;
            // Locked meanwhile, or let go of: `refuse` says so where the request leaves.
            const ids = await how
                .clientFor(workspaceId)
                .changedSince(workspaceId, here)
                .catch(() => new Set<string>());
            if (!ids.size) return;
            for (const node of here)
                if (ids.has(node.id) || how.above(node).some(({ id }) => ids.has(id)))
                    changed.add(node);
        }),
    );
    return {
        left: nodes.filter((node) => !changed.has(node)),
        changed: nodes.filter((node) => changed.has(node)),
    };
}
