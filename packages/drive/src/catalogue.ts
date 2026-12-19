import type { NodeView } from './api';
import type { DriveNode } from './client';
import { ROOT_LABEL } from './protocol';
import type { TagRegistry } from './tags';
import { PENDING } from './trust';

/*
 * The catalogue: every opened node of a workspace in memory, indexed by parent
 * and by tag, with the names the worker opened. It is what answers "everything
 * tagged Home", "files named lease" and "this folder's children" without a
 * request. It lives only as long as the keys do: a lock empties it, and the
 * next unlock rebuilds it from the mirror on disk.
 */

/*
 * What a node is, as search's kind words name it. The app decides it (`kindOf`): the split is
 * what its viewer can show a file as, which this package doesn't know.
 */
export type NodeKind = 'folder' | 'image' | 'video' | 'document';
export type CatalogueQuery = {
    query: string;
    limit?: number;
    kindOf?: (node: DriveNode) => NodeKind | null;
    /*
     * What the top folder is called in a hit's path, and searched as path words: nothing to
     * search for one's own ("My files" names every file), a family folder's family and own name.
     */
    top?: (root: DriveNode) => string[];
};
export type CatalogueHit = { node: DriveNode; score: number; path: string[] };

/*
 * Query words that name a kind: "photos" finds every image, "folders" every folder. One is
 * worth an exact extension, so "photos" puts images ahead of what only has it in its path.
 */
export const KIND_WORDS: Readonly<Record<string, NodeKind>> = {
    image: 'image',
    images: 'image',
    photo: 'image',
    photos: 'image',
    picture: 'image',
    pictures: 'image',
    video: 'video',
    videos: 'video',
    document: 'document',
    documents: 'document',
    doc: 'document',
    docs: 'document',
    folder: 'folder',
    folders: 'folder',
};
const folderOnly = (node: DriveNode): NodeKind | null => (node.kind === 'folder' ? 'folder' : null);

/*
 * Search is over words, not strings: a name, a tag, a folder on the path and a
 * file's extension each become lowercase tokens, and a query word matches a
 * token whole, as a prefix, or one typo away once it is long enough to mean
 * something. Every query word must land somewhere; where it lands sets the weight.
 */
export function tokenize(text: string) {
    return text
        .replace(/([a-z])([A-Z])/g, '$1 $2')
        .toLowerCase()
        .split(/[^\p{L}\p{N}]+/u)
        .filter(Boolean);
}
function extensionOf(name: string) {
    const dot = name.lastIndexOf('.');
    return dot > 0 && dot < name.length - 1 ? name.slice(dot + 1).toLowerCase() : null;
}
/* Damerau-Levenshtein, capped at 1: an insertion, deletion, substitution or swapped pair. */
function withinOneEdit(a: string, b: string) {
    if (a === b) return true;
    const la = a.length,
        lb = b.length;
    if (Math.abs(la - lb) > 1) return false;
    let i = 0;
    while (i < la && i < lb && a[i] === b[i]) i++;
    if (la === lb) {
        if (a[i + 1] === b[i] && a[i] === b[i + 1]) return a.slice(i + 2) === b.slice(i + 2);
        return a.slice(i + 1) === b.slice(i + 1);
    }
    return la > lb ? a.slice(i + 1) === b.slice(i) : a.slice(i) === b.slice(i + 1);
}
function scoreWord(word: string, tokens: string[], weight: number) {
    let best = 0;
    for (const token of tokens) {
        if (token === word) return weight * 3;
        if (token.startsWith(word)) best = Math.max(best, weight * 2);
        else if (word.length >= 4 && withinOneEdit(word, token)) best = Math.max(best, weight);
        else if (word.length >= 4 && withinOneEdit(word, token.slice(0, word.length)))
            best = Math.max(best, weight * 0.5);
    }
    return best;
}

/*
 * Recent shows a folder once, not again for what it holds, as a window over what changed lately:
 * nodes are taken newest first by their own time, and one with a kept folder above it (at any
 * depth) is folded into that folder instead of kept. A folder kept later takes in what was kept
 * below it, so the topmost recent folder stands in for everything under it. The walk stops once
 * `limit` rows are kept, so a folder older than that window hides nothing: a file changed today
 * inside it shows on its own. `parentOf` walks up through folders not among `nodes`; one it
 * doesn't know ends the walk. Each row carries the newest change it stands for as `recentAt`,
 * which Recent sorts by and shows.
 */
export function collapseRecent(
    nodes: Iterable<DriveNode>,
    limit: number,
    parentOf: (id: string) => string | null | undefined = () => null,
): RecentNode[] {
    const held = new Map<string, DriveNode>();
    for (const node of nodes) held.set(node.id, node);
    const parent = (id: string) => held.get(id)?.parentId ?? parentOf(id);
    // Newest first; things changed in the same moment by name, then id, so the order never shuffles.
    const newer = (a: { node: DriveNode; at: number }, b: { node: DriveNode; at: number }) =>
        b.at - a.at ||
        a.node.name.localeCompare(b.node.name) ||
        (a.node.id < b.node.id ? -1 : a.node.id > b.node.id ? 1 : 0);
    // Kept rows by id, with the newest change each stands for, as it was written.
    const kept = new Map<string, { node: DriveNode; at: number; iso: string }>();
    // The kept folder above an id, if any: on any line of folders at most one is kept.
    const keptAbove = (id: string) => {
        const walked = new Set<string>();
        for (let current = parent(id); current && !walked.has(current); current = parent(current)) {
            walked.add(current);
            const row = kept.get(current);
            if (row) return row;
        }
        return undefined;
    };
    const order = [...held.values()]
        .map((node) => ({ node, at: Date.parse(node.updatedAt) || 0 }))
        .sort(newer);
    for (const { node, at } of order) {
        if (kept.size >= limit) break;
        const above = keptAbove(node.id);
        if (above) {
            if (at > above.at) Object.assign(above, { at, iso: node.updatedAt });
            continue;
        }
        const row = { node, at, iso: node.updatedAt };
        kept.set(node.id, row);
        if (node.kind === 'folder')
            for (const [id, below] of kept)
                if (id !== node.id && keptAbove(id) === row) {
                    kept.delete(id);
                    if (below.at > row.at) Object.assign(row, { at: below.at, iso: below.iso });
                }
    }
    return [...kept.values()].sort(newer).map((row) => ({ ...row.node, recentAt: row.iso }));
}

/*
 * What Recent must have opened to answer as `collapseRecent` would over the whole tree
 * (docs/fast-open-design.md, rule 8), picked from the device's rows without opening any: their
 * times, parents and kinds are plain. Rows are taken newest first a whole moment at a time,
 * since names (sealed here) break ties, until the rows taken stand for at least `limit` (a row
 * with a taken folder above it counts for none, whatever the order, and one below a folder
 * taken for a later change is not needed at all). Every live row from then on is older than all
 * of them, so `collapseRecent` never reaches it. Returns those rows' ids
 * and the folders above each, whose keys they open under. Rows not reached from the top
 * folder are left out, as Recent leaves them out.
 */
export function recentWanted(rows: Iterable<NodeView>, limit: number) {
    const byId = new Map<string, NodeView>();
    for (const row of rows) byId.set(row.id, row);
    const live = new Map<string, boolean>();
    const isLive = (row: NodeView): boolean => {
        const known = live.get(row.id);
        if (known !== undefined) return known;
        live.set(row.id, false);
        const parent = row.parentId === null ? undefined : byId.get(row.parentId);
        const value = !row.trashedAt && (row.parentId === null || (!!parent && isLive(parent)));
        live.set(row.id, value);
        return value;
    };
    const order = [...byId.values()]
        .filter((row) => row.parentId !== null && isLive(row))
        .map((row) => ({ row, at: Date.parse(row.updatedAt) || 0 }))
        .sort((a, b) => b.at - a.at);
    // When each row taken changed.
    const taken = new Map<string, number>();
    // The taken rows with no taken folder above them: what Recent's rows stand for.
    const tops = new Set<string>();
    // The folders above `id`, its parent first.
    function* up(id: string) {
        for (
            let at = byId.get(id)?.parentId ?? null;
            at !== null;
            at = byId.get(at)?.parentId ?? null
        )
            yield at;
    }
    const below = (id: string, folder: string) => {
        for (const at of up(id)) if (at === folder) return true;
        return false;
    };
    for (let index = 0; index < order.length && tops.size < limit;) {
        const at = order[index]!.at;
        for (; index < order.length && order[index]!.at === at; index++) {
            const { row } = order[index]!;
            const above = [...up(row.id)].flatMap((folder) => taken.get(folder) ?? []);
            // Below a folder taken for a later change, it is folded into that folder whatever
            // its name: Recent never needs it opened. One changed in the same moment as the
            // folder may come first by name, and count towards the limit before the folder does.
            if (above.some((folderAt) => folderAt > at)) continue;
            taken.set(row.id, at);
            if (above.length) continue;
            if (row.kind === 'folder')
                for (const top of tops) if (below(top, row.id)) tops.delete(top);
            tops.add(row.id);
        }
    }
    const wanted = new Set(taken.keys());
    for (const id of taken.keys()) for (const folder of up(id)) wanted.add(folder);
    return wanted;
}

/* A row of Recent: the node, and when Recent says it changed (`collapseRecent`). */
export type RecentNode = DriveNode & { recentAt: string };

export class Catalogue {
    private readonly nodes = new Map<string, DriveNode>();
    private readonly children = new Map<string, Set<string>>();
    /* From the registry, not the nodes: which nodes carry each tag, and each tag's name. */
    private readonly byTagId = new Map<string, Set<string>>();
    private readonly tagsByNode = new Map<string, string[]>();
    private readonly tagNames = new Map<string, string>();

    get size() {
        return this.nodes.size;
    }

    get(id: string) {
        return this.nodes.get(id) ?? null;
    }

    has(id: string) {
        return this.nodes.has(id);
    }

    /* Every node held, in no particular order. */
    values() {
        return [...this.nodes.values()];
    }

    /*
     * How many rows held wait for their check (`integrity` PENDING): kept as rows come and go, so
     * asking whether any does (search's "still getting ready") costs no walk of the tree.
     */
    private pending = 0;
    get pendingChecks() {
        return this.pending;
    }

    upsert(node: DriveNode) {
        this.remove(node.id);
        this.nodes.set(node.id, node);
        if (node.integrity === PENDING) this.pending++;
        if (node.parentId) {
            const siblings = this.children.get(node.parentId) ?? new Set<string>();
            siblings.add(node.id);
            this.children.set(node.parentId, siblings);
        }
    }

    /* The registry's word on tags replaces whatever was known. */
    setTags(registry: TagRegistry) {
        this.byTagId.clear();
        this.tagsByNode.clear();
        this.tagNames.clear();
        for (const tag of registry.tags) {
            this.tagNames.set(tag.id, tag.name);
            const ids = registry.items[tag.id] ?? [];
            this.byTagId.set(tag.id, new Set(ids));
            for (const id of ids) {
                const list = this.tagsByNode.get(id) ?? [];
                list.push(tag.id);
                this.tagsByNode.set(id, list);
            }
        }
    }

    tagsOf(nodeId: string) {
        return this.tagsByNode.get(nodeId) ?? [];
    }

    /* True when the node was here. */
    remove(id: string) {
        const previous = this.nodes.get(id);
        if (!previous) return false;
        this.nodes.delete(id);
        if (previous.integrity === PENDING) this.pending--;
        if (previous.parentId) {
            const siblings = this.children.get(previous.parentId);
            siblings?.delete(id);
            if (siblings?.size === 0) this.children.delete(previous.parentId);
        }
        return true;
    }

    /* Every node held below `id`, at any depth, in the Trash or not. */
    below(id: string) {
        const ids = [id];
        for (let index = 0; index < ids.length; index++)
            for (const child of this.children.get(ids[index]!) ?? []) ids.push(child);
        return ids.slice(1);
    }

    /*
     * A purged node and everything below it. The server tombstones what was inside a purged
     * folder only when its background fan-out reaches it, minutes later, and until then
     * those rows would hang here without a parent: unreachable, yet live by their own word.
     * Returns how many nodes it removed.
     */
    removeTree(id: string) {
        let removed = 0;
        for (const each of [id, ...this.below(id)]) {
            if (this.remove(each)) removed++;
            this.children.delete(each);
        }
        return removed;
    }

    /* Everything, keys and tags alike: what a lock calls for. */
    clear() {
        this.clearNodes();
        this.byTagId.clear();
        this.tagsByNode.clear();
        this.tagNames.clear();
    }

    /* The rows alone: a rebuild refiles them, and the registry's word on tags still stands. */
    clearNodes() {
        this.nodes.clear();
        this.pending = 0;
        this.children.clear();
    }

    /* A folder's live children, or null when the folder itself is not here. */
    listing(folderId: string) {
        const folder = this.nodes.get(folderId);
        if (!folder) return null;
        const ids = this.children.get(folderId) ?? new Set<string>();
        const children: DriveNode[] = [];
        for (const id of ids) {
            const child = this.nodes.get(id);
            if (child && !child.trashedAt) children.push(child);
        }
        return { folder, ancestors: this.ancestors(folderId), children };
    }

    /* Root first, the folder's parent last; stops at whatever is not here. */
    ancestors(id: string) {
        const chain: DriveNode[] = [];
        let current = this.nodes.get(id);
        while (current?.parentId) {
            const parent = this.nodes.get(current.parentId);
            if (!parent) break;
            chain.unshift(parent);
            current = parent;
        }
        return chain;
    }

    /* Live nodes carrying every one of `tagIds`; none inside a trashed folder. */
    byTags(tagIds: string[]) {
        if (tagIds.length === 0) return [];
        const sets = tagIds.map((id) => this.byTagId.get(id) ?? new Set<string>());
        sets.sort((a, b) => a.size - b.size);
        const isLive = this.liveCheck();
        const out: DriveNode[] = [];
        for (const id of sets[0]!) {
            if (!sets.every((set) => set.has(id))) continue;
            const node = this.nodes.get(id);
            if (node && isLive(node)) out.push(node);
        }
        return out;
    }

    /*
     * A check for "live": not trashed, no trashed folder above it, and every folder
     * above it here. Trashing a folder marks only the folder, so what is inside it
     * must be ruled out by its ancestors. Answers are remembered for the life of
     * the check.
     */
    private liveCheck() {
        const live = new Map<string, boolean>();
        const isLive = (node: DriveNode): boolean => {
            const known = live.get(node.id);
            if (known !== undefined) return known;
            // A parent that is not here was purged (or never arrived): nothing reaches this node.
            const parent = node.parentId ? this.nodes.get(node.parentId) : undefined;
            const value =
                !node.trashedAt &&
                (node.parentId === null || (parent !== undefined && isLive(parent)));
            live.set(node.id, value);
            return value;
        };
        return isLive;
    }

    /*
     * What changed lately, newest first: live nodes below the top folder that `keep` lets
     * through, a folder standing in for what it holds (`collapseRecent`). `fresher` rows (a
     * listing or a restore the catalogue has yet to file) take the place of its own.
     */
    recent(
        limit: number,
        keep: (node: DriveNode) => boolean = () => true,
        fresher: Iterable<DriveNode> = [],
    ) {
        return collapseRecent(this.recentNodes(keep, fresher), limit, (id) => this.parentOf(id));
    }

    /*
     * What Recent picks from, before any folder stands in for what it holds: live nodes below
     * the top folder that `keep` lets through, `fresher` rows in place of their own. Recent across
     * several workspaces collapses the union of these (`recentAcross`).
     */
    recentNodes(
        keep: (node: DriveNode) => boolean = () => true,
        fresher: Iterable<DriveNode> = [],
    ) {
        const isLive = this.liveCheck();
        const found = new Map<string, DriveNode>();
        for (const node of this.nodes.values())
            if (node.parentId && isLive(node) && keep(node)) found.set(node.id, node);
        for (const node of fresher)
            if (node.parentId && !node.trashedAt && keep(node)) found.set(node.id, node);
        return [...found.values()];
    }

    /* A node's parent as the catalogue holds it; undefined for a node not here. */
    parentOf(id: string) {
        return this.nodes.get(id)?.parentId;
    }

    /* How many live nodes carry each tag, for the sidebar. */
    tagCounts(keep: (node: DriveNode) => boolean = () => true) {
        const counts = new Map<string, number>();
        const isLive = this.liveCheck();
        for (const [tagId, ids] of this.byTagId) {
            let count = 0;
            for (const id of ids) {
                const node = this.nodes.get(id);
                if (node && isLive(node) && keep(node)) count++;
            }
            if (count) counts.set(tagId, count);
        }
        return counts;
    }

    /*
     * Every live node every query word lands on (none inside a trashed folder), best first; folders
     * above files at a tie, then by name. A word in `KIND_WORDS` also lands on every node of its kind.
     */
    search({ query, limit = 50, kindOf = folderOnly, top }: CatalogueQuery): CatalogueHit[] {
        const words = tokenize(query);
        if (!words.length) return [];
        const hits: CatalogueHit[] = [];
        const isLive = this.liveCheck();
        const kinds = words.map((word) => KIND_WORDS[word] ?? null);
        const anyKind = kinds.some((kind) => kind !== null);
        for (const node of this.nodes.values()) {
            if (!node.parentId || !isLive(node)) continue;
            const name = tokenize(node.name);
            const extension = extensionOf(node.name);
            const kind = anyKind ? kindOf(node) : null;
            const tags = this.tagsOf(node.id).flatMap((id) =>
                tokenize(this.tagNames.get(id) ?? ''),
            );
            const chain = this.ancestors(node.id);
            const named = (ancestor: DriveNode) =>
                ancestor.parentId ? [ancestor.name] : top ? top(ancestor) : [];
            const path = chain.flatMap((ancestor) => named(ancestor).flatMap(tokenize));
            let score = 0;
            for (const [index, word] of words.entries()) {
                const found = Math.max(
                    scoreWord(word, name, 4),
                    extension === word || (kind !== null && kinds[index] === kind) ? 8 : 0,
                    scoreWord(word, tags, 2),
                    scoreWord(word, path, 1),
                );
                if (!found) {
                    score = 0;
                    break;
                }
                score += found;
            }
            if (score)
                hits.push({
                    node,
                    score,
                    path: chain.flatMap((ancestor) =>
                        ancestor.parentId || top ? named(ancestor) : [ROOT_LABEL],
                    ),
                });
        }
        hits.sort(compareHits);
        return hits.slice(0, limit);
    }
}

/* Best first; folders above files at a tie, then by name: one order for every workspace's hits. */
export function compareHits(a: CatalogueHit, b: CatalogueHit) {
    return (
        b.score - a.score ||
        (a.node.kind === b.node.kind ? 0 : a.node.kind === 'folder' ? -1 : 1) ||
        a.node.name.localeCompare(b.node.name)
    );
}

/*
 * Several workspaces' hits as one answer (one's own Drive and each family folder): each list is
 * already its workspace's best `limit`, so the best `limit` of them all is among them.
 */
export function mergeHits<H extends CatalogueHit>(lists: readonly (readonly H[])[], limit: number) {
    return lists.flat().sort(compareHits).slice(0, limit);
}

/*
 * Recent across several workspaces (one's own Drive and each family folder): the union of what
 * each would pick from (`Catalogue.recentNodes`), collapsed once under `collapseRecent`'s rules,
 * so the window of `limit` rows is the same one window over everything. Collapsing each tree on
 * its own first would let a tree's older folder take in a file the shared window shows alone.
 * Node ids are unique across workspaces, so a parent is asked of whichever source knows it.
 */
export function recentAcross(
    sources: readonly {
        nodes: Iterable<DriveNode>;
        parentOf: (id: string) => string | null | undefined;
    }[],
    limit: number,
) {
    const parentOf = (id: string) => {
        for (const source of sources) {
            const parent = source.parentOf(id);
            if (parent !== undefined) return parent;
        }
        return undefined;
    };
    return collapseRecent(
        sources.flatMap((source) => [...source.nodes]),
        limit,
        parentOf,
    );
}

/*
 * Orders mirror rows so every parent comes before its children, which is what
 * the worker needs to open keys. Two kinds are returned apart: `hidden`, what was inside a folder
 * deleted forever (`purged`) and waits for its own tombstone, and `orphans`, whose parent is
 * missing otherwise: a mirror with those is one that missed a page and should be rebuilt.
 */
export function parentsFirst(rows: NodeView[], purged: Iterable<string> = []) {
    const byParent = new Map<string | null, NodeView[]>();
    for (const row of rows) {
        const list = byParent.get(row.parentId) ?? [];
        list.push(row);
        byParent.set(row.parentId, list);
    }
    // Everything below `tops`, parents first, leaving in `byParent` what nothing reached.
    const below = (tops: Iterable<string | null>) => {
        const found: NodeView[] = [];
        const take = (parent: string | null) => {
            for (const row of byParent.get(parent) ?? []) found.push(row);
            byParent.delete(parent);
        };
        for (const top of tops) take(top);
        for (let index = 0; index < found.length; index++) take(found[index]!.id);
        return found;
    };
    const ordered = below([null]);
    const hidden = below(purged);
    return { ordered, hidden, orphans: [...byParent.values()].flat() };
}

/*
 * Orders a batch of changes so a node comes after its parent whenever the parent is in the
 * batch too, keeping change order otherwise; what is not in the batch is taken as opened.
 * A node the batch holds twice (it changed again between two pages of one pull, or a pull
 * went back over what it had) is kept at its last copy, in the place of that copy.
 */
export function parentsBefore(rows: NodeView[]) {
    const byId = new Map<string, NodeView>();
    for (const row of rows) {
        byId.delete(row.id);
        byId.set(row.id, row);
    }
    const placed = new Set<string>();
    const ordered: NodeView[] = [];
    for (const row of byId.values()) {
        // Up the chain to the first ancestor placed or outside the batch, then back down.
        const chain: NodeView[] = [];
        for (
            let at: NodeView | undefined = row;
            at && !placed.has(at.id);
            at = at.parentId === null ? undefined : byId.get(at.parentId)
        ) {
            placed.add(at.id);
            chain.push(at);
        }
        for (let index = chain.length - 1; index >= 0; index--) ordered.push(chain[index]!);
    }
    return ordered;
}
