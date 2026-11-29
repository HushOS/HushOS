import type { DriveNode } from '@hushos/drive/client';

/*
 * Which files Extract is offered on (docs/file-tools-design.md, feature (d)): a zip, by its type or
 * its name, whose bytes are in the store. Kept apart from the engine, so the menus load none of it.
 * tar and tar.gz join with (g).
 */
export function isExtractable(node: DriveNode) {
    if (node.kind !== 'file' || !node.currentVersion) return false;
    if (node.currentVersion.objectStatus === 'missing') return false;
    const mime = node.metadata?.mime?.toLowerCase();
    if (mime === 'application/zip' || mime === 'application/x-zip-compressed') return true;
    return node.name.toLowerCase().endsWith('.zip');
}

/* An archive asked to be extracted into a folder that isn't the one it is in, in its own workspace: nothing is made. */
export const DESTINATION_MISMATCH =
    'This archive isn’t in that folder any more. Open its folder again, then try again.';

/*
 * Whether `folder` is the folder `archive` is in, in the archive's own workspace: a listing answered
 * for another (a folder id cached from another mounted workspace) is never written into.
 */
export function isArchiveFolder(archive: DriveNode, folder: DriveNode) {
    return archive.parentId === folder.id && archive.workspaceId === folder.workspaceId;
}
