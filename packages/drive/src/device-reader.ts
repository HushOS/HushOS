import type { CryptoRequests, CryptoResults } from '@hushos/crypto';
import type { DriveApi, NodeView } from './api';
import { createDriveClient, type DriveClient, type FolderListing, type Rpc } from './client';
import { createMemoryMirror } from './mirror';

/*
 * A family folder read from this device's own copy before the server is asked
 * (docs/family-fast-open-design.md, section 3): the listing of each folder the screen wants, opened
 * under the keys this device kept, from the rows as they were read once at the launch.
 *
 * It answers as a Drive client does whose feed has yet to answer (`localListing`), so a page draws it
 * as it draws one's own drive from the device: nothing in it is settled, so nothing on it acts, and
 * nobody's records are judged yet. Anything else asked of it is refused: it reaches no server, takes
 * no write, and never reads the mirror again, which the live client's pull may be writing by then.
 */

/* Said by whatever is asked of a folder only drawn from the device. */
export const NOT_CHECKED_YET = 'HushOS is still checking this family. Try again in a moment.';

export type OpenDeviceNodes = (
    nodes: CryptoRequests['driveOpenNodes']['nodes'],
) => Promise<CryptoResults['driveOpenNodes']>;

const never = () => new Promise<never>(() => {});
const refuse = () => Promise.reject(new Error(NOT_CHECKED_YET));

export function createDeviceReader(
    workspaceId: string,
    rows: readonly NodeView[],
    open: OpenDeviceNodes,
): DriveClient {
    const byId = new Map(rows.map((row) => [row.id, row]));
    const childrenOf = new Map<string, NodeView[]>();
    for (const row of rows) {
        if (row.parentId === null) continue;
        const siblings = childrenOf.get(row.parentId) ?? [];
        siblings.push(row);
        childrenOf.set(row.parentId, siblings);
    }
    const rpc = (async (operation: string, input: CryptoRequests['driveOpenNodes']) => {
        if (operation !== 'driveOpenNodes') return refuse();
        const { nodes } = await open(input.nodes);
        return {
            // No thumbnail is fetched for these: it would be opened with keys the server hasn't confirmed.
            nodes: nodes.map((node) =>
                'error' in node || !node.content
                    ? node
                    : { ...node, content: { ...node.content, thumbnailBytes: 0 } },
            ),
        };
    }) as unknown as Rpc;
    // The feed never answers, so no row settles; everything else is refused.
    const api = new Proxy({} as DriveApi, {
        get: (_, property) => (property === 'changes' ? never : refuse),
    });
    // What a write or anything but a listing is asked of.
    const base = createDriveClient(rpc, api, { verify: refuse });

    /* The folder, the folders above it and what is in it; null where the copy doesn't reach the top. */
    function rowsFor(folderId: string) {
        const chain: NodeView[] = [];
        for (let row = byId.get(folderId); ; row = byId.get(row.parentId)) {
            if (!row || chain.includes(row)) return null;
            chain.unshift(row);
            if (row.parentId === null) return [...chain, ...(childrenOf.get(folderId) ?? [])];
        }
    }

    let closed = false;
    const folders = new Map<string, DriveClient>();
    const listeners = new Set<Parameters<DriveClient['subscribeCatalogue']>[0]>();
    function openFolder(folderId: string) {
        const wanted = closed || folders.has(folderId) ? null : rowsFor(folderId);
        if (!wanted) return;
        const mirror = createMemoryMirror();
        // Never judged here, so each row's check stays open rather than failed.
        const folder = createDriveClient(rpc, api, { mirror, verify: never });
        folders.set(folderId, folder);
        folder.subscribeCatalogue((state) => {
            for (const listener of listeners) listener(state);
        });
        const changes = wanted.map((node) => ({
            kind: 'node' as const,
            changeSeq: Math.max(1, node.changeSeq ?? 0),
            node,
        }));
        const head = Math.max(...changes.map((change) => change.changeSeq));
        void mirror
            .apply(workspaceId, 0, changes, head)
            .then(() => (closed ? undefined : folder.buildCatalogue(workspaceId)));
    }
    /*
     * One that doesn't open says nothing here: whether it is damaged is the live client's to find,
     * with the server's help.
     */
    function localListing(folderId: string): FolderListing | null {
        const listing = folders.get(folderId)?.localListing(folderId);
        if (!listing || [listing.folder, ...listing.ancestors].some((node) => node.openError))
            return null;
        return { ...listing, children: listing.children.filter((node) => !node.openError) };
    }
    return Object.assign(Object.create(base) as DriveClient, {
        want(target: Parameters<DriveClient['want']>[0]) {
            if (target && 'folder' in target) openFolder(target.folder);
        },
        localListing,
        settledListing: () => null,
        subscribeCatalogue(listener: Parameters<DriveClient['subscribeCatalogue']>[0]) {
            listeners.add(listener);
            return () => {
                listeners.delete(listener);
            };
        },
        knows: (nodeId: string) => byId.has(nodeId),
        keeps: async (_: string, nodeId: string) => byId.has(nodeId),
        close() {
            closed = true;
            for (const folder of folders.values()) folder.close();
            folders.clear();
            byId.clear();
            childrenOf.clear();
            base.close();
        },
    });
}
