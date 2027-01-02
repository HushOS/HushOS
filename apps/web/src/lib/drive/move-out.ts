import type { DriveNode } from '@hushos/drive/client';
import { MAX_MOVE_OUT_CHECK } from '@hushos/drive/protocol';
import { driveApi } from '@/lib/drive/drive-api';

/*
 * What of a move out of a family folder stays, said before it starts: someone who doesn't manage the family moves out
 * only what is theirs alone (docs/drive-design.md, "Moves across workspaces"), and only the server knows who wrote
 * every version. It decides again as each file goes; this keeps a folder from being moved in part, and files from
 * being read for nothing.
 */

/* Each item the person picked with what goes along with it (a Live Photo's video stands right behind it). */
export function withTheirs(nodes: readonly DriveNode[], picked: readonly DriveNode[]) {
    const chosen = new Set(picked.map(({ id }) => id));
    const groups: DriveNode[][] = [];
    for (const node of nodes) {
        if (groups.length && !chosen.has(node.id)) groups.at(-1)!.push(node);
        else groups.push([node]);
    }
    return groups;
}

/*
 * Those of `groups` that stay, by their first item's id. One with a file in it that may not go, however deep,
 * stays whole. Where the server or a listing gives no answer, what is known by then still stays; of the rest the
 * move itself finds out. `childrenOf` is asked about each folder in them.
 */
export async function staying(
    groups: readonly DriveNode[][],
    childrenOf: (folder: DriveNode) => Promise<readonly DriveNode[]>,
    signal?: AbortSignal,
) {
    const files: { id: string; workspaceId: string; group: string }[] = [];
    for (const group of groups) {
        const stack = [...group];
        const its = group[0]!.id;
        // Listings of different moments may have two folders in each other.
        const seen = new Set<string>();
        while (stack.length) {
            signal?.throwIfAborted();
            const node = stack.pop()!;
            if (seen.has(node.id)) continue;
            seen.add(node.id);
            if (node.kind === 'file')
                files.push({ id: node.id, workspaceId: node.workspaceId, group: its });
            else for (const child of await childrenOf(node).catch(() => [])) stack.push(child);
        }
    }
    const stays = new Set<string>();
    for (let at = 0; at < files.length;) {
        signal?.throwIfAborted();
        // Nothing more is asked of a folder that is known to stay.
        const some: typeof files = [];
        for (; at < files.length && some.length < MAX_MOVE_OUT_CHECK; at += 1)
            if (!stays.has(files[at]!.group)) some.push(files[at]!);
        if (!some.length) break;
        const ids = some.map(({ id }) => id);
        const said = await driveApi.checkMoveOut(some[0]!.workspaceId, ids).catch(() => null);
        if (!said) break;
        const answer = new Set(said.stays);
        for (const { id, group } of some) if (answer.has(id)) stays.add(group);
    }
    signal?.throwIfAborted();
    return stays;
}

/* What the dialog says of it: of `picked` items, those that stay. */
export function staysWords(stays: readonly DriveNode[], picked: number) {
    if (!stays.length) return null;
    if (stays.length === picked)
        return picked === 1
            ? 'Only a family manager can move this out. Copy it instead.'
            : 'Only a family manager can move these out. Copy them instead.';
    return stays.length === 1
        ? `“${stays[0]!.name}” stays. Only a family manager can move it out.`
        : `${stays.length} items stay. Only a family manager can move them out.`;
}
