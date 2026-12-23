import type { DriveClient, DriveNode } from '@hushos/drive/client';
import { DRIVE_CLOSED, WriteRefused } from '@hushos/drive/write-gate';

/*
 * What someone pressed for, once the feed has caught up: asked first of all, before anything is read or
 * planned, since a page just opened is still taking its feed in. Every place is waited for at once, a few
 * seconds at most (DriveClient.awaitFeed), and only when the last is in are they all compared with what
 * was on screen: what is sent then follows at once. `left` goes on as it is. `held` stays, and why: all of
 * a place that didn't catch up or was closed meanwhile, whatever becomes of it a moment later; and what
 * changed since it was drawn, with every picked folder it is in, which would take it along, and what was
 * picked inside such a folder, which goes with its folder or not at all.
 */
export async function asShown(
    nodes: DriveNode[],
    how: {
        clientFor: (workspaceId: string) => Pick<DriveClient, 'awaitFeed' | 'changedSince'>;
        /* Why nothing may be changed in a workspace now: nothing waits there, and the send says it. */
        refuse?: (workspaceId: string) => string | null;
        /* The folders an item sits in, as far as this device knows; any order. */
        above: (node: DriveNode) => { id: string }[];
    },
) {
    const picked = new Map<string, DriveNode[]>();
    for (const node of nodes) {
        const here = picked.get(node.workspaceId);
        if (here) here.push(node);
        else picked.set(node.workspaceId, [node]);
    }
    type Client = ReturnType<typeof how.clientFor>;
    const places = [...picked]
        .filter(([workspaceId]) => !how.refuse?.(workspaceId))
        .map(([workspaceId, here]) => ({ workspaceId, here, client: null as Client | null }));
    const waits = await Promise.allSettled(
        places.map(async (place) => {
            place.client = how.clientFor(place.workspaceId);
            return place.client.awaitFeed(place.workspaceId, {
                items: place.here.map(({ id }) => id),
            });
        }),
    );
    const held = new Map<DriveNode, unknown>();
    // Nothing waited for: what was on screen is what the press is for, as ever.
    if (waits.some((wait) => wait.status === 'rejected' || wait.value))
        // From here on nothing is awaited, so no place moves on while another is looked at.
        for (const [index, { workspaceId, here, client }] of places.entries()) {
            const wait = waits[index]!;
            let changed: ReadonlySet<string>;
            try {
                if (wait.status === 'rejected') throw wait.reason;
                // Let go of and opened again: another client, which knows nothing of this press.
                if (how.clientFor(workspaceId) !== client) throw new WriteRefused(DRIVE_CLOSED);
                changed = client!.changedSince(workspaceId, here);
            } catch (error) {
                const refused = how.refuse?.(workspaceId);
                for (const node of here) held.set(node, refused ? new Error(refused) : error);
                continue;
            }
            if (!changed.size) continue;
            const ids = new Set(here.map(({ id }) => id));
            const stay = new Set(changed);
            for (const node of here)
                if (changed.has(node.id))
                    for (const { id } of how.above(node)) if (ids.has(id)) stay.add(id);
            for (const node of here)
                if (stay.has(node.id) || how.above(node).some(({ id }) => stay.has(id)))
                    held.set(node, new WriteRefused());
        }
    return {
        left: nodes.filter((node) => !held.has(node)),
        held: [...held].map(([node, error]) => ({ node, error })),
    };
}
