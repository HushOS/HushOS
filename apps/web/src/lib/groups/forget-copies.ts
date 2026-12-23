import { photoThumbnails } from '@/lib/photos/thumbnail-store';
import { deleteAreaMirrors } from './store';

/*
 * The copies this browser keeps of family folders that anyone could make again: their mirrors, with the photo
 * indexes in them, and the thumbnails Photos kept. For a folder deleted from a family this account stays in
 * (sync.ts forgetRetired), and with the rest of a family's (forget-folders.ts). Rejects while any of it is
 * left, so it is tried again.
 */
export async function forgetCopies(workspaceIds: readonly string[]) {
    for (const workspaceId of workspaceIds) await photoThumbnails.forget(workspaceId);
    await deleteAreaMirrors(workspaceIds);
}
