import type { DriveNode } from '@hushos/drive/client';

/*
 * Which files the viewer offers the image editor for (docs/editing-design.md, section 2, "Formats"):
 * JPEG, PNG and WebP, saved again in their own format, and HEIC or HEIF, saved as a new JPEG beside
 * them; at most 64 MiB (larger ones are refused before anything is read). Decided by the type or
 * the name here; the editor still reads the bytes and refuses anything else. Imports nothing of the
 * editor's, so the viewer can ask without fetching it.
 */

export const IMAGE_EDIT_MAX_BYTES = 64 * 1024 * 1024;
const TYPES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'image/heif']);
const EXTENSIONS = new Set(['jpg', 'jpeg', 'jpe', 'png', 'webp', 'heic', 'heif']);

export function editableImage(node: DriveNode) {
    if (node.kind !== 'file' || !node.currentVersion) return false;
    if (node.currentVersion.objectStatus === 'missing') return false;
    const mime = node.metadata?.mime?.toLowerCase();
    if (mime && TYPES.has(mime)) return true;
    // A type that names another kind wins over the name: a PNG renamed .jpg is still taken by its bytes.
    if (mime && mime.startsWith('image/') && mime !== 'image/jpg') return false;
    const dot = node.name.lastIndexOf('.');
    return dot > 0 && EXTENSIONS.has(node.name.slice(dot + 1).toLowerCase());
}
