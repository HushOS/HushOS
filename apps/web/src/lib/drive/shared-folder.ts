import { DriveApiError, heldCode, LostAccessError } from '@hushos/drive/api';
import type { DriveNode, FolderListing } from '@hushos/drive/client';

/*
 * Writing into a folder in someone else's drive, as the phones do (Android EditRights, iOS
 * EditRights): what is added is made under the folder's key in its owner's workspace, signed by
 * this account and counted towards the owner's storage. Who this person is there is the server's
 * to say (packages/db accessFor); this asks first, right before anything is sealed, so a share
 * ended or turned into a viewer's since the folder was listed fails in words, and what is sealed
 * is sealed under the folder's key as it is now. Kept free of the drive client, to be tested on
 * its own.
 */

/* A share this person received: where it is (its workspace and item) and what it lets them do. */
export type Grant = {
    workspaceId: string;
    node: { id: string };
    role: 'viewer' | 'editor';
};
type Placed = { id: string; workspaceId: string };

/* In the phones' words: Android's for a 404 and a 403, and every client's for a save run with no room. */
export const SHARE_ENDED = 'This folder was moved, deleted, or isn’t shared with you any more.';
export const SHARE_VIEW_ONLY = 'You don’t have permission for this. Ask whoever shared it.';
/* A move out of someone else's drive, or into it from elsewhere: never made, whatever was picked. */
export const SHARE_STAYS = 'Something shared with you can only move inside the shared folder.';
export const SHARE_NO_ROOM = 'There isn’t enough room in this shared folder for this.';

/*
 * Who this person is in a shared folder, as the server decides it: the grant nearest an item
 * counts (its own, then each folder up); two on one item are the viewer's. `up`: the folder, then
 * each folder above it as far as the share shows. Worked out once for the folder, not once per row.
 */
export function sharedRoles(grants: readonly Grant[], up: readonly Placed[]) {
    const byItem = new Map<string, 'viewer' | 'editor'>();
    const key = (workspaceId: string, id: string) => `${workspaceId}:${id}`;
    for (const grant of grants) {
        const at = key(grant.workspaceId, grant.node.id);
        byItem.set(at, byItem.get(at) === 'viewer' ? 'viewer' : grant.role);
    }
    const on = (item: Placed) => byItem.get(key(item.workspaceId, item.id));
    /* The folder's own role: null once nothing on its path is shared with this person. */
    const folder = up.map(on).find((role) => role !== undefined) ?? null;
    return {
        folder,
        /* Whether an item in the folder (or the folder itself) is an editor's, with a folder's grant above it. */
        editor: (item: Placed) => folder !== null && (on(item) ?? folder) === 'editor',
        /* Whether something may also be added beside it: in the folder. */
        besideIt: (item: Placed) => folder === 'editor' && (on(item) ?? folder) === 'editor',
    };
}

/* What a refusal means in someone else's folder; null for one that says it itself. */
export function sharedRefusal(error: unknown) {
    if (!(error instanceof DriveApiError)) return null;
    if (error.code === 'over-quota') return SHARE_NO_ROOM;
    if (error.status === 404 || error.status === 410) return SHARE_ENDED;
    // A family manager's pause is a wait, and says so; nothing about the share ended.
    if (error.status === 403 && !heldCode(error.code, error.message)) return SHARE_VIEW_ONLY;
    return null;
}

/* Whether that is this person's access, which the lists on screen then no longer show right. */
export const lostAccess = (words: string | null) =>
    words === SHARE_ENDED || words === SHARE_VIEW_ONLY;

/* How often, and how far apart, a new folder is tried again while its owner's key change is on its way. */
const KEY_CHANGE_TRIES = 5;
const KEY_CHANGE_PAUSE_MS = 1_000;

/*
 * New folders in someone else's drive (`make`, into `parent` as it was looked up a moment ago). One
 * the server refuses because the owner's key change has reached `parent` since is made again under
 * the key found by a fresh `look`, which throws once this person may no longer add to it. Any
 * other refusal says what became of the share.
 */
export async function makeSharedFolders<T>(
    parent: DriveNode,
    make: (into: DriveNode) => Promise<T>,
    look: () => Promise<DriveNode>,
    pause: (ms: number) => Promise<void> = (ms) =>
        new Promise((resolve) => setTimeout(resolve, ms)),
): Promise<T> {
    let into = parent;
    for (let tried = 1; ; tried++) {
        try {
            return await make(into);
        } catch (error) {
            const moved =
                error instanceof DriveApiError &&
                (error.code === 'stale' || error.code === 'rotating');
            if (!moved || tried >= KEY_CHANGE_TRIES) {
                const words = sharedRefusal(error);
                throw words ? new Error(words, { cause: error }) : error;
            }
        }
        if (tried > 1) await pause(KEY_CHANGE_PAUSE_MS);
        into = await look();
    }
}

/*
 * A folder in someone else's drive as it may be written now, with the file an upload there
 * replaces: the shares asked for first, which opens each one's current key (the owner's key change
 * seals it again to this account), then the folder, listed under it. Throws LostAccessError, in
 * words, when this person may not add to it any more. A folder of another workspace is never the answer, whatever
 * the server lists.
 */
export async function openForWriting(
    at: { workspaceId: string; folderId: string; replacesId?: string | null },
    deps: {
        shares: () => Promise<readonly Grant[]>;
        list: (workspaceId: string, folderId: string) => Promise<FolderListing>;
    },
): Promise<{
    listing: FolderListing;
    parent: DriveNode;
    replaces?: DriveNode;
    roles: ReturnType<typeof sharedRoles>;
}> {
    const grants = await deps.shares();
    if (!grants.some((grant) => grant.workspaceId === at.workspaceId))
        throw new LostAccessError(SHARE_ENDED);
    let listing: FolderListing;
    try {
        listing = await deps.list(at.workspaceId, at.folderId);
    } catch (error) {
        const words = sharedRefusal(error);
        throw words
            ? new (lostAccess(words) ? LostAccessError : Error)(words, { cause: error })
            : error;
    }
    const { folder } = listing;
    if (folder.workspaceId !== at.workspaceId || folder.id !== at.folderId)
        throw new LostAccessError(SHARE_ENDED);
    const roles = sharedRoles(grants, [folder, ...[...listing.ancestors].reverse()]);
    if (roles.folder === null) throw new LostAccessError(SHARE_ENDED);
    const replaces = at.replacesId
        ? listing.children.find((child) => child.id === at.replacesId)
        : undefined;
    // A file shared on its own as a viewer's stays one, inside a folder this person may add to.
    if (!(replaces ? roles.editor(replaces) : roles.folder === 'editor'))
        throw new LostAccessError(SHARE_VIEW_ONLY);
    if (folder.openError) throw new Error(folder.openError);
    return { listing, parent: folder, replaces, roles };
}
