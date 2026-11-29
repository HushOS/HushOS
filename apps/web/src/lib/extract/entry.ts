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
