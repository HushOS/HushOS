import {
    mergeHits,
    recentAcross,
    type CatalogueHit,
    type DriveClient,
    type DriveNode,
    type NodeKind,
    type RecentNode,
} from '@hushos/drive/client';
import { ROOT_LABEL } from '@hushos/drive/protocol';

/*
 * Search and Recent over everything this person has open on this device: their own Drive and
 * each family folder, every one of which has a Drive client and catalogue of its own
 * (lib/families/spaces.ts). Hits are ranked as one list by the catalogue's own order, Recent is
 * one window collapsed under one set of rules, and each answer says where it lives and where it
 * opens. Kept free of the app's clients (lib/drive/drive.ts binds them), so it is tested on its own.
 */

export type Searchable = Pick<
    DriveClient,
    | 'search'
    | 'recentNodes'
    | 'parentOf'
    | 'ancestorsOf'
    | 'catalogueState'
    | 'settling'
    | 'rowSettled'
>;

/* A family folder as search and Recent reach it. */
export type FamilySpace = {
    workspaceId: string;
    groupId: string;
    client: Searchable;
    /* The family's name and the folder's own, when known. */
    family: string | null;
    folder: string | null;
    /* Whether the family's latest sync accepted it with its key open: otherwise nothing of it shows. */
    searchable: boolean;
};

/* The family folders search and Recent may read now. */
const reachable = (spaces: readonly FamilySpace[]) => spaces.filter((space) => space.searchable);

/* A search hit, with the family it is in (null for one's own Drive). */
export type PlacedHit = CatalogueHit & { groupId: string | null };

/*
 * The folders above a node, top first, as words: one's own top folder is "My files"; a family
 * folder's top is the family, then the folder's name (FolderView's breadcrumbs there).
 */
export function pathOf(client: Searchable, node: DriveNode, space: FamilySpace | null) {
    return client.ancestorsOf(node.id).flatMap((ancestor) => {
        if (ancestor.parentId !== null) return [ancestor.name];
        return space ? topOf(space)(ancestor) : [ROOT_LABEL];
    });
}
/* A family folder's top as a path names it, and as search matches it: the family, then the folder. */
function topOf(space: FamilySpace) {
    return (root: DriveNode) =>
        [space.family, space.folder ?? root.name].filter((word): word is string => Boolean(word));
}

export function searchAcross(
    own: Searchable,
    spaces: readonly FamilySpace[],
    query: string,
    limit: number,
    kindOf?: (node: DriveNode) => NodeKind | null,
): PlacedHit[] {
    const lists: PlacedHit[][] = [
        own.search(query, limit, kindOf).map((hit) => ({ ...hit, groupId: null })),
        ...reachable(spaces).map((space) =>
            // The family and folder names are path words too: "House lease" finds House's lease.
            space.client
                .search(query, limit, kindOf, topOf(space))
                .map((hit) => ({ ...hit, groupId: space.groupId })),
        ),
    ];
    return mergeHits(lists, limit);
}

/*
 * Whether an answer may still grow: one's own catalogue or a family folder's still building, or
 * a family whose folders are yet to be opened (`pending`, from lib/families/spaces.ts). An empty
 * answer then reads as "not yet", never as "no matches".
 */
export function buildingAcross(own: Searchable, spaces: readonly FamilySpace[], pending: boolean) {
    // Not built yet, or holding rows not settled yet (DriveClient.settling). One that failed isn't
    // on its way: it is said apart (`failedAcross`).
    const building = (client: Searchable) =>
        client.settling() && client.catalogueState.phase !== 'failed';
    return pending || building(own) || reachable(spaces).some((space) => building(space.client));
}

/*
 * The catalogues that couldn't be built, which answer nothing: an empty answer is then no "no
 * matches" either. One's own has no `workspaceId` here; a family folder's is named by its own.
 */
export function failedAcross(own: Searchable, spaces: readonly FamilySpace[]) {
    return [{ workspaceId: null, client: own }, ...reachable(spaces)].flatMap(
        ({ workspaceId, client }) =>
            client.catalogueState.phase === 'failed'
                ? [{ workspaceId, error: client.catalogueState.error }]
                : [],
    );
}

/*
 * Recent across them all. `keep` and `fresher` are one's own Drive's (Home's tag, rows trashed
 * or put back from it, its top folder's listing); a family folder's rows pass `keep` too.
 */
export function recentAcrossSpaces(
    own: Searchable,
    spaces: readonly FamilySpace[],
    limit: number,
    keep: (node: DriveNode) => boolean = () => true,
    fresher: DriveNode[] = [],
): RecentNode[] {
    return recentAcross(
        [
            { nodes: own.recentNodes(keep, fresher, limit), parentOf: (id) => own.parentOf(id) },
            ...reachable(spaces).map(({ client }) => ({
                nodes: client.recentNodes(keep, [], limit),
                parentOf: (id: string) => client.parentOf(id),
            })),
        ],
        limit,
    );
}

/* What came with a folder: made within a day of it, by whoever made it. */
const CAME_WITH_MS = 24 * 60 * 60_000;

/* Something added: when, and whether it may be acted on yet (DriveClient.rowSettled). */
export type Added = { node: DriveNode; at: string; settled: boolean };

/*
 * Whether an item's name is the one it was made with: its first, or a large file's second, which its
 * uploader sealed as the upload ended (packages/drive transfers.ts, recordAtEnd). A second name on the
 * version the file was made with is that one, or a rename: only by the uploader does it count.
 */
function asMade(node: DriveNode) {
    if (node.metadataVersion === 1) return true;
    const version = node.currentVersion;
    if (node.metadataVersion !== 2 || version?.createdAt !== node.createdAt) return false;
    // Whoever changed the keys since signed both records again: the writers are the origins'.
    const named = (node.metadataRekey?.origin.signer ?? node.metadataSigner)?.id;
    return !!named && named === (version.rekey?.origin.signer ?? version.signer)?.id;
}

/*
 * What other people added to the family folders open here, newest first, as Home's From others
 * says it: items as they were made (`asMade`, so their name's writer is who made them), where `madeBy` names someone. A folder and what came with it are one row, the folder,
 * at the newest of them. What was added to it later, or by somebody else, is a row of its own:
 * the folder says neither who nor when.
 */
export function addedAcross(
    spaces: readonly FamilySpace[],
    madeBy: (node: DriveNode) => string | null,
    limit: number,
): Added[] {
    const made = reachable(spaces)
        .flatMap(({ client }) =>
            client
                .recentNodes((node) => asMade(node) && madeBy(node) !== null)
                .map((node) => ({
                    node,
                    client,
                    by: madeBy(node),
                    at: Date.parse(node.createdAt),
                })),
        )
        .sort((a, b) => b.at - a.at);
    const byId = new Map(made.map((entry) => [entry.node.id, entry]));
    /* The topmost folder an item came with, or itself; the day is the item's own, whatever is between. */
    const cameWith = (entry: (typeof made)[number]) => {
        for (const { id } of entry.client.ancestorsOf(entry.node.id)) {
            const folder = byId.get(id);
            if (folder?.by === entry.by && Math.abs(entry.at - folder.at) <= CAME_WITH_MS)
                return folder;
        }
        return entry;
    };
    // Newest first, so each row is met at the newest thing it stands for.
    const rows = new Map<string, Added>();
    for (const entry of made) {
        if (rows.size === limit) break;
        const { node, client } = cameWith(entry);
        if (!rows.has(node.id))
            rows.set(node.id, {
                node,
                at: entry.node.createdAt,
                settled: client.rowSettled(node.id),
            });
    }
    return [...rows.values()];
}

/*
 * After the people this person trusts changed (or a check is tried again): every record each
 * catalogue holds is judged again, one's own and every family folder's, so a family hit's
 * "Couldn’t check" goes once a check runs, as one's own does. Family folders are judged by
 * their own clients (the family's member list), never by one's own rules.
 */
export function recheckAcross(
    own: Pick<DriveClient, 'recheckIntegrity'>,
    spaces: readonly { client: Pick<DriveClient, 'recheckIntegrity'> }[],
) {
    return Promise.all(
        [own, ...spaces.map((space) => space.client)].map((client) =>
            client.recheckIntegrity().catch(() => {}),
        ),
    ).then(() => {});
}

/* Where a folder's page is: one's own Drive, or a family folder's under the family's folders. */
export function folderTarget(folderId: string, here: { rootId: string | null; family: boolean }) {
    if (here.family) return { to: '/app/family/folders/$folderId', params: { folderId } } as const;
    return folderId === here.rootId
        ? ({ to: '/app/drive' } as const)
        : ({ to: '/app/drive/f/$folderId', params: { folderId } } as const);
}

/* Where a node opens: a folder by going in, a file previewed in its folder. Null for a top folder. */
export function nodeTarget(
    node: Pick<DriveNode, 'id' | 'kind' | 'parentId'>,
    here: { rootId: string | null; family: boolean },
) {
    if (node.kind === 'folder') return folderTarget(node.id, here);
    if (!node.parentId) return null;
    return { ...folderTarget(node.parentId, here), search: { preview: node.id } };
}
