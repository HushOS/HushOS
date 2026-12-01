import type { DriveNode } from '@hushos/drive/client';
import { archiveFormatOf } from '@/lib/archives/format';

/*
 * Which files Extract is offered on (docs/file-tools-design.md, features (d) and (g)): a zip, a tar
 * or a tar.gz, by its type or its name, whose bytes are in the store. Kept apart from the engine, so
 * the menus load none of it.
 */
export function isExtractable(node: DriveNode) {
    if (node.kind !== 'file' || !node.currentVersion) return false;
    if (node.currentVersion.objectStatus === 'missing') return false;
    return archiveFormatOf(node.name, node.metadata?.mime) !== null;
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
