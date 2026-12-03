import type { DriveNode } from '@hushos/drive/client';

/*
 * The version each file was last given from this tab. A row names the version that Download, a copy
 * and the file tools read, and the lists that show it catch up with a save a moment later, each by
 * itself: until then a row still names the version before it. Reading that one would hand out what
 * the save took away: a photo with its location, right after it was removed.
 */
const saved = new Map<string, string>();

/* `versionId` null: saved, but the answer that named the version was lost, so any row is looked up. */
export function noteSaved(nodeId: string, versionId: string | null) {
    saved.set(nodeId, versionId ?? '');
}

/* Signing out: nothing of the account's files stays, their ids included. */
export function forgetSaved() {
    saved.clear();
}

/* Whether a row may be from before a save made here. It may also be newer: somebody else's since. */
export function maybeBeforeSave(node: DriveNode) {
    const known = saved.get(node.id);
    return known !== undefined && node.kind === 'file' && node.currentVersion?.id !== known;
}

/*
 * `node` as it is now, where its row may be from before a save made here: asked of the server by
 * `look` (the drive client's nodeNow). A look that fails fails what asked: never the older version.
 */
export async function asSaved(
    node: DriveNode,
    look: (node: DriveNode) => Promise<DriveNode | undefined>,
) {
    let row = node;
    while (maybeBeforeSave(row)) {
        const known = saved.get(node.id);
        const now = await look(row);
        if (!now) throw new Error(`“${node.name}” is no longer there.`);
        row = now;
        // Saved again here while this looked: the answer may be from before that, so it is asked again.
        if (saved.get(node.id) === known) saved.set(node.id, now.currentVersion?.id ?? '');
    }
    return row;
}
