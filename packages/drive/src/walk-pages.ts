import type { Unopened } from '@hushos/crypto';

/*
 * Which page of a key change's work is walked next, and what was passed over on the way.
 *
 * The server lists every item still to be re-keyed, parents first, a page at a time. What can't
 * take a new key stays in that list for good, and an editor can plant pages of it. So an item
 * passed over never holds up the ones after it, and is one of two kinds:
 *
 * - shut: its envelope fails its authentication (`Unopened`), or it is inside such an item. No
 *   later try opens it, so it is passed for the rest of the walk, unless it changes meanwhile.
 * - late: anything else (its parent isn't re-keyed yet, the server refused it, a format this
 *   client doesn't read). Only the pages with a late item are read again, four rounds in a row
 *   with nothing re-keyed at most, and in one round nothing under a late item is tried.
 *
 * Once nothing is late the work is read from its top again, for what moved up meanwhile. The walk
 * ends when that round re-keys nothing.
 */
type WorkNode = {
    id: string;
    parentId: string | null;
    changeSeq?: number | null;
    currentVersion?: { id: string } | null;
};
/* An item that doesn't open, and what of it: its key, its name, or a version (the one it has now, or an earlier one). */
export type UnopenedItem = {
    id: string;
    parentId: string | null;
    what: 'key' | 'name' | 'version' | 'earlier-version';
};
type Cursor = string | null;

/*
 * Whether only a newer version of the app can finish a change that stopped: every item still in its
 * work (`left`, parents first) is one the server last answered `unsupported`, at the change number it
 * has now, or is inside such an item. The phones ask the same (fixtures/update-finishes-cases.json).
 */
export function updateFinishes(
    left: readonly WorkNode[],
    unsupported: ReadonlyMap<string, number>,
) {
    const waits = new Set<string>();
    for (const { id, parentId, changeSeq } of left)
        if (unsupported.get(id) === (changeSeq ?? 0) || (parentId !== null && waits.has(parentId)))
            waits.add(id);
        else return false;
    return left.length > 0;
}

const IDLE_ROUNDS = 3;

export function createWalkPages(rootId: string) {
    /* Each shut item with its change number when it failed, or null for one inside another shut one. */
    const shut = new Map<string, { changeSeq: number; item: UnopenedItem } | null>();
    let late = new Set<string>();
    /* This round's pages with a late item. */
    let again: Cursor[] = [];
    /* The pages this round still has to read; null while it reads the whole work. */
    let ahead: Cursor[] | null = null;
    let cursor: Cursor = null;
    let moved = false;
    let idle = 0;
    let round = 0;
    let end: 'late' | 'shut' | null = null;

    const inside = (node: WorkNode, items: { has(id: string): boolean }) =>
        node.parentId !== null && items.has(node.parentId);

    function nextRound() {
        round++;
        idle = moved ? 0 : idle + 1;
        late = new Set();
        if (again.length) {
            if (idle > IDLE_ROUNDS) end = 'late';
            [ahead, again] = [again, []];
            cursor = ahead.shift()!;
        } else {
            if (ahead === null && !moved) end = 'shut';
            [ahead, cursor] = [null, null];
        }
        moved = false;
    }

    return {
        /* Where the next page starts. */
        cursor: () => cursor,
        /* Changes whenever the work, or what was late in it, starts to be read again. */
        round: () => round,
        /* Why the walk can go no further: only shut items are left, or late ones too. Null while it can. */
        end: () => (shut.has(rootId) ? 'shut' : end),
        /* The items that don't open themselves, those inside them left out. */
        unopened: () => [...shut.values()].flatMap((failed) => (failed ? [failed.item] : [])),
        /* An item whose envelope failed its authentication, and the folders below it on the way to another. */
        shut(
            node: WorkNode,
            unopened: Unopened,
            { versionId, below = [] }: { versionId?: string; below?: readonly WorkNode[] } = {},
        ) {
            const earlier = unopened === 'version' && versionId !== node.currentVersion?.id;
            shut.set(node.id, {
                changeSeq: node.changeSeq ?? 0,
                item: {
                    id: node.id,
                    parentId: node.parentId,
                    what: earlier ? 'earlier-version' : unopened,
                },
            });
            for (const folder of below) shut.set(folder.id, null);
        },
        /*
         * Items a look found a way through (a key change can carry what doesn't open of them now): tried
         * again, with what is in them, from the next page on.
         */
        reopen(ids: Iterable<string>) {
            for (const id of ids) shut.delete(id);
            end = null;
        },
        /* The nodes of a page worth trying now. */
        worthTrying<N extends WorkNode>(nodes: readonly N[]): N[] {
            return nodes.filter((node) => {
                const failed = shut.get(node.id);
                if (inside(node, shut)) {
                    if (failed === undefined) shut.set(node.id, null);
                    return false;
                }
                if (failed && failed.changeSeq === (node.changeSeq ?? 0)) return false;
                shut.delete(node.id);
                return !inside(node, late);
            });
        },
        /* A page was walked, and the server took `applied` of it: on to the next one. */
        walked(
            page: { nodes: readonly WorkNode[]; nextCursor: Cursor },
            applied: ReadonlySet<string>,
        ) {
            const left: string[] = [];
            let ready = false;
            for (const node of page.nodes) {
                if (applied.has(node.id) || shut.has(node.id)) continue;
                if (inside(node, shut)) shut.set(node.id, null);
                else left.push(node.id);
                ready ||= inside(node, applied);
            }
            moved ||= applied.size > 0;
            // Held back for their parents, which have their new keys now: the same page again.
            if (ready) return;
            for (const id of left) late.add(id);
            // Empty from the very top, yet the server doesn't call it done: asked again.
            if (left.length || (!page.nodes.length && cursor === null)) again.push(cursor);
            const next: Cursor | undefined =
                ahead === null ? (page.nextCursor ?? undefined) : ahead.shift();
            if (next === undefined) nextRound();
            else cursor = next;
        },
    };
}
