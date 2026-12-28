import type { DriveClient, DriveNode } from '@hushos/drive/client';
import type { Query, QueryClient } from '@tanstack/react-query';

/* A folder's listing in the query cache (driveKeys.folder). */
export const folderKey = (folderId: string) => ['drive', 'folder', folderId] as const;

type Listing = Awaited<ReturnType<DriveClient['listFolder']>>;

/*
 * Rows a write's own answer gave (a folder made, a file uploaded), put into their folder's
 * listing rather than the folder being listed again, and kept for the listings already on their
 * way: one asked for before the write was answered may not know them yet, and takes them in as it
 * lands (`withConfirmed`, which every folder read goes through). Nothing on its way is called
 * off: a read that must see the folder as it is now (a drop checking its destination, a refresh
 * after a rename) lands as asked. Kept only while such a read is on its way, and never past the
 * session that wrote them: decrypted names are not left behind for a folder nobody reads.
 */
type Confirmed = {
    node: DriveNode;
    /* The reads asked for up to the moment it was put in (`asks`): those may predate it. */
    at: number;
    stands: () => boolean;
    relist: () => void;
    /* Whether the folder's query has a read on its way. */
    listing: () => boolean;
};
const confirmed = new Map<string, Map<string, Confirmed>>();
let asks = 0;

/* A folder read starting: the number it is known by, to tell whether it predates a write's rows. */
export function listingAsked() {
    return ++asks;
}

/*
 * The reads beside the query's that are on their way (`readBeside`), by folder, each by its number.
 * A row that one of them may not know stays held for it, whatever becomes of the query's own.
 */
const beside = new Map<string, Set<number>>();
const neededBeside = (folderId: string, { at }: Confirmed) =>
    [...(beside.get(folderId) ?? [])].some((asked) => asked <= at);
/* Lets the rows of a folder go that no read on its way may still need. */
function letGo(folderId: string) {
    const held = confirmed.get(folderId);
    if (!held) return;
    for (const [id, entry] of held)
        if (!entry.listing() && !neededBeside(folderId, entry)) held.delete(id);
    if (held.size === 0) confirmed.delete(folderId);
}
/*
 * A read of a folder of its own, beside the query's, as it lands: with the rows of every write that was
 * answered since it was asked for. It lets nothing go that the query's may need.
 */
export async function readBeside(folderId: string, list: () => Promise<Listing>): Promise<Listing> {
    const asked = listingAsked();
    const reads = beside.get(folderId) ?? new Set();
    beside.set(folderId, reads.add(asked));
    try {
        return withConfirmed(folderId, asked, await list(), true);
    } finally {
        reads.delete(asked);
        if (reads.size === 0) beside.delete(folderId);
        letGo(folderId);
    }
}

/* Which of two rows of one item is the later, by the change the server gave each; null when unknown. */
function later(a: DriveNode, b: DriveNode): boolean | null {
    if (typeof a.changeSeq !== 'number' || typeof b.changeSeq !== 'number') return null;
    return a.changeSeq > b.changeSeq;
}

/*
 * A read of `folderId` as it lands, with the write's rows it can't have known: one asked for
 * after them says for itself (a row it lacks has gone since), and the rows are let go. One asked
 * before keeps them, unless its own row of the item is the later; when which is later can't be
 * told, its row stands and the folder is listed again. `aside`: a read beside the query's, which
 * lets nothing go.
 */
export function withConfirmed(
    folderId: string,
    asked: number,
    listing: Listing,
    aside = false,
): Listing {
    const held = confirmed.get(folderId);
    if (!held) return listing;
    let children = listing.children;
    for (const [id, entry] of held) {
        if (!entry.stands() || asked > entry.at) {
            if (!aside && !neededBeside(folderId, entry)) held.delete(id);
            continue;
        }
        const listed = children.find((child) => child.id === id);
        if (!listed) {
            children = [...children, entry.node];
            continue;
        }
        const ours = later(entry.node, listed);
        if (ours) children = children.map((child) => (child.id === id ? entry.node : child));
        else if (ours === null && !aside) {
            if (!neededBeside(folderId, entry)) held.delete(id);
            setTimeout(entry.relist);
        }
    }
    if (held.size === 0) confirmed.delete(folderId);
    return children === listing.children ? listing : { ...listing, children };
}

/*
 * A query cache whose folder listings let their rows go once no read of them is on its way (`letGo`: the
 * reads that may predate them have all landed and taken them in) or once removed (a lock, a
 * sign-out).
 */
const watched = new WeakSet<object>();
function watch(queryClient: QueryClient) {
    const cache = queryClient.getQueryCache();
    if (watched.has(cache)) return;
    watched.add(cache);
    cache.subscribe((event) => {
        const [drive, kind, folderId] = event.query.queryKey as unknown[];
        if (drive !== 'drive' || kind !== 'folder') return;
        if (event.type === 'removed' || event.query.state.fetchStatus !== 'fetching')
            letGo(folderId as string);
    });
}

/* Every write's rows held for reads on their way: the session they were for has ended. */
export function forgetConfirmed() {
    confirmed.clear();
}

/* Until `query` has no read on its way, or is gone (a removed query's read is dropped unanswered). */
function settled(queryClient: QueryClient, query: Query) {
    return new Promise<void>((resolve) => {
        const off = queryClient.getQueryCache().subscribe((event) => {
            if (
                event.query === query &&
                (event.type === 'removed' || query.state.fetchStatus !== 'fetching')
            ) {
                off();
                resolve();
            }
        });
        if (query.state.fetchStatus !== 'fetching') {
            off();
            resolve();
        }
    });
}

/*
 * Puts a write's rows into `parentId`'s listing. A row of the same item is replaced only by a
 * later one; when which is later can't be told, the listing's stands and the folder is listed
 * again. The listing keeps how fresh it was and whether it was due to be read again: the rows
 * say nothing of the rest of the folder. With no listing held yet but one on its way, the rows go
 * in as it lands. They are held only while a read that may predate them is on its way. `swap`
 * runs as the rows are in what the page draws, so pending rows they replace go then, never
 * before. `stands`: whether the session that made the write is still the one here.
 */
export async function putListed(
    queryClient: QueryClient,
    parentId: string,
    nodes: DriveNode[],
    { swap, stands = () => true }: { swap?: () => void; stands?: () => boolean } = {},
) {
    // An answer that came after its session ended changes nothing here.
    if (!stands()) {
        swap?.();
        return;
    }
    watch(queryClient);
    const key = folderKey(parentId);
    const relist = () => void queryClient.invalidateQueries({ queryKey: key });
    const query = queryClient.getQueryCache().find({ queryKey: key, exact: true });
    const listing = () => queryClient.getQueryState(key)?.fetchStatus === 'fetching';
    if (listing() || beside.has(parentId)) {
        let held = confirmed.get(parentId);
        if (!held) confirmed.set(parentId, (held = new Map()));
        for (const node of nodes) {
            const before = held.get(node.id);
            if (before && later(before.node, node)) continue;
            held.set(node.id, { node, at: asks, stands, relist, listing });
        }
    }
    const state = queryClient.getQueryState<Listing>(key);
    if (state?.data) {
        let unknown = false;
        queryClient.setQueryData<Listing>(
            key,
            (listing) => {
                if (!listing) return listing;
                let children = listing.children;
                for (const node of nodes) {
                    const listed = children.find((child) => child.id === node.id);
                    if (!listed) children = [...children, node];
                    else {
                        const ours = later(node, listed);
                        if (ours)
                            children = children.map((child) =>
                                child.id === node.id ? node : child,
                            );
                        else if (ours === null) unknown = true;
                    }
                }
                return children === listing.children ? listing : { ...listing, children };
            },
            { updatedAt: state.dataUpdatedAt },
        );
        // Due to be read again before (left while something else changed it): it still is.
        if (state.isInvalidated)
            void queryClient.invalidateQueries({ queryKey: key, exact: true, refetchType: 'none' });
        swap?.();
        if (unknown) relist();
        return;
    }
    // The first listing, on its way while the page draws the device's copy: the rows go in with it.
    if (query?.state.fetchStatus === 'fetching') await settled(queryClient, query);
    swap?.();
    // Shown, with nothing held and nothing on its way (a read that failed): listed again.
    if (query && query.getObserversCount() > 0 && !queryClient.getQueryData(key)) relist();
}
