import { SIGNED_CONTENT_SUITE } from '@hushos/crypto/drive';
import { isAlbum } from '@hushos/drive/album';
import type { DriveClient, DriveNode } from '@hushos/drive/client';
import type { NodeView } from '@hushos/drive/api';
import { COPY_ROOM_BYTES } from '@hushos/drive/copy-room';
import { createIndexedDbJournal, type JournalEntry, type QueuedEntry } from '@hushos/drive/journal';
import { abandonRuns, resultsWaiting } from '@hushos/drive/save-runs-live';
import {
    createTransferManager,
    type TransferManagerOptions,
    type TransfersState,
} from '@hushos/drive/transfers';
import type { QueryClient } from '@tanstack/react-query';
import { useSyncExternalStore } from 'react';
import { toast } from '@/components/ui/toast';
import { authClient } from '@/lib/auth/auth-client';
import { onSignedOutElsewhere } from '@/lib/account/device-data';
import { deviceSession, sessionNow } from '@/lib/account/device-session';
import { readPhoto } from '@/lib/images/photo-value';
import { capabilitiesQueryOptions } from '@/lib/families/families-shell';
import { signsVersion2 } from '@/lib/trust/contacts';
import { guardsKept } from '@/lib/trust/guard-turn';
import { renderThumbnail } from '@/lib/viewers/thumbnails';
import {
    clientFor,
    driveClient,
    driveKeys,
    groupOfSpace,
    inShare,
    invalidateFolders,
    nextName,
    putListed,
    refreshKeyChange,
    refuseWrite,
    settleAfterWrite,
    waitsForKeyChange,
} from '@/lib/drive/drive';
import { owedPhotos } from '@/lib/drive/owed-photos';
import { noteSaved } from '@/lib/drive/saved-here';
import { driveApi, writeGate } from '@/lib/drive/drive-api';
import { lostAccess, openForWriting, sharedRefusal } from '@/lib/drive/shared-folder';
import { askCollision } from '@/lib/drive/transfers/collisions';
import { createLanding } from '@/lib/drive/transfers/landing';
import { lateCancels } from '@/lib/drive/transfers/late-cancels';
import { createUploadsInto, NO_UPLOADS } from '@/lib/drive/transfers/uploads-into';
import { markUpload } from '@/lib/drive/transfers/upload-marks';
import { stashAvailable, uploadStash } from '@/lib/drive/transfers/stash';
import { waitsForRoom } from '@/lib/drive/transfers/transfer-headline';
import { backoffDelay } from '@/lib/groups/walks';
import { holdPageWhile } from '@/lib/platform/leave-guard';
import { reach } from '@/lib/platform/reach';

/*
 * One transfer manager for the whole app, created once and never tied to a route,
 * so a queue started in one folder keeps going while the person browses another.
 * Pages subscribe through `useTransfers`.
 */

let queryClient: QueryClient | undefined;
export function bindTransfersToQueries(client: QueryClient) {
    queryClient = client;
}

/*
 * For a journaled upload, opens the parent chain (which caches every key on the
 * way down) and, for a file node the server has not published yet, opens that
 * node from the envelopes the journal kept. A file that was only waiting has no
 * node yet and needs its parent (and the file it replaces) looked up.
 */
/*
 * One listing of a folder shared by every upload that looks it up within a
 * couple of seconds: a hundred files waiting out a key change in one folder,
 * each looking again after its pause, fetch it once a round, not a hundred
 * times. A failed fetch is not kept.
 */
const LOOK_SHARED_MS = 2_000;
const looks = new Map<string, { at: number; listing: ReturnType<DriveClient['listFolder']> }>();
/* `fresh`: never one held; `since`: only one held that was asked for at or after then. */
type Look = { fresh?: boolean; since?: number };
const holds = (held: { at: number } | undefined, { fresh, since = 0 }: Look) =>
    !fresh && held !== undefined && Date.now() - held.at < LOOK_SHARED_MS && held.at >= since;
function lookUp(workspaceId: string, folderId: string, look: Look = {}) {
    const key = `${workspaceId}:${folderId}`;
    const held = looks.get(key);
    if (held && holds(held, look)) return held.listing;
    // A family folder's upload is opened by that folder's client, which checks by its member list.
    const listing = clientFor(workspaceId).listFolder(folderId);
    looks.set(key, { at: Date.now(), listing });
    listing.catch(() => {
        if (looks.get(key)?.listing === listing) looks.delete(key);
    });
    for (const [other, look] of looks)
        if (Date.now() - look.at >= LOOK_SHARED_MS) looks.delete(other);
    return listing;
}

/*
 * What is shared with this person, asked of the server now and each share's key opened, held as a
 * folder's listing is: a hundred files going into a shared folder ask once every couple of seconds.
 */
let sharesLook: { at: number; shares: ReturnType<DriveClient['mountShares']> } | undefined;
function sharesNow(look: Look) {
    if (sharesLook && holds(sharesLook, look)) return sharesLook.shares;
    const shares = driveClient.mountShares(true);
    const asked = { at: Date.now(), shares };
    sharesLook = asked;
    shares.catch(() => {
        if (sharesLook === asked) sharesLook = undefined;
    });
    return shares;
}
/*
 * A folder in someone else's drive as it may be written now (lib/drive/shared-folder.ts), with its
 * keys open. One this person may no longer add to throws in words, and what is on screen of it and
 * of the shares is read again, so nothing more is offered there.
 */
export async function sharedFolderNow(
    at: { workspaceId: string; folderId: string; replacesId?: string | null },
    look: Look = {},
) {
    try {
        return await openForWriting(at, {
            shares: () => sharesNow(look),
            list: (workspaceId, folderId) => lookUp(workspaceId, folderId, look),
        });
    } catch (error) {
        if (error instanceof Error && lostAccess(error.message)) shareChanged(at.folderId);
        throw error;
    }
}
function shareChanged(folderId: string) {
    void queryClient?.invalidateQueries({ queryKey: driveKeys.shared });
    void queryClient?.invalidateQueries({ queryKey: driveKeys.folder(folderId) });
}

async function openNodes(entry: JournalEntry | QueuedEntry, options: Look = {}) {
    const client = clientFor(entry.workspaceId);
    const replacesId =
        'uploadId' in entry ? (entry.newNode ? null : entry.nodeId) : entry.replacesId;
    // `fresh`: the server's answer now (telling a version race from a key change), shared from then on.
    const listing =
        entry.shared || inShare(entry)
            ? (
                  await sharedFolderNow(
                      { workspaceId: entry.workspaceId, folderId: entry.parentId, replacesId },
                      options,
                  )
              ).listing
            : await lookUp(entry.workspaceId, entry.parentId, options);
    if (!('uploadId' in entry)) {
        const replaces = replacesId
            ? listing.children.find((child) => child.id === replacesId)
            : undefined;
        return { parent: listing.folder, replaces };
    }
    const replaces = replacesId
        ? listing.children.find((child) => child.id === replacesId)
        : undefined;
    const unpublished = entry.newNode ? entry.node : null;
    const opened = async (node: NonNullable<typeof unpublished>) =>
        client.openNode({
            id: entry.nodeId,
            workspaceId: entry.workspaceId,
            parentId: entry.parentId,
            parentKeyEpoch: entry.parentKeyEpoch,
            keyEpoch: entry.keyEpoch,
            keyEnvelope: node.keyEnvelope,
            metadataVersion: node.metadataVersion,
            metadataEnvelope: node.metadataEnvelope,
        });
    try {
        if (unpublished) await opened(unpublished);
    } catch (error) {
        // Wrapped under the key its folder had when it was journaled, and the folder has another
        // now: it opens for nobody, and the folder itself is still where the file goes.
        if (listing.folder.keyEpoch === entry.parentKeyEpoch || listing.folder.openError)
            throw error;
        return { parent: listing.folder, replaces, unopened: true };
    }
    return { parent: listing.folder, replaces };
}

/*
 * A file that was waiting to replace another when an older version of the app closed, which did not
 * note the version chosen: asked again, over the file of its name that is there now.
 */
async function askReplace({
    name,
    parent,
    over,
    children,
}: {
    name: string;
    parent: DriveNode;
    over: DriveNode;
    children: DriveNode[];
}): Promise<'replace' | { keep: string } | null> {
    const taken = new Set(children.map((child) => child.name));
    // Nothing in an album is replaced by what is added to it (enqueueDropped).
    if (isAlbum(parent)) return { keep: nextName(name, taken) };
    const at = { workspaceId: parent.workspaceId, folderId: parent.id };
    const decision = await askCollision({
        fileName: name,
        folderName: parent.name,
        suggested: nextName(name, taken),
        taken,
        remaining: 0,
        replaceable: !inShare(parent) || (await sharedFolderNow(at)).roles.editor(over),
    });
    if (decision.action === 'keep') return { keep: decision.name };
    return decision.action === 'replace' ? 'replace' : null;
}

/*
 * One pause of an upload waiting out a family folder's key change (or one the
 * server refused for it, 409 rotating): the first look goes at once, since the
 * walk is often done by then; each later one waits twice as long as the last,
 * by the walks' own backoff (lib/groups/walks.ts), from 5 seconds up to a
 * minute. Then the family is synced again, so this device knows where the run
 * is and walks it too when it should; the engine looks the folder up after.
 */
const KEY_CHANGE_FIRST_MS = 5_000;
const KEY_CHANGE_MOST_MS = 60_000;
async function keyChangePause(target: DriveNode, attempt: number) {
    if (attempt > 1)
        await new Promise((resolve) =>
            setTimeout(resolve, backoffDelay(attempt - 1, KEY_CHANGE_FIRST_MS, KEY_CHANGE_MOST_MS)),
        );
    await refreshKeyChange(target).catch(() => {});
}

// Stashes from before they were sealed held decrypted bytes on disk: they go, unread. An upload
// that still names one is reported lost, as when its stash is gone.
if (stashAvailable()) void uploadStash.dropPlaintext();

/*
 * This tab's hold on an upload while its rows are on disk: a Web Lock per upload, let go when the
 * rows go or the tab closes. Another tab's restore asks for it without waiting and, refused, leaves
 * the upload to the tab sending it, then asks again with `wait`: queued by the browser until that
 * tab lets go, or closes. Without Web Locks, every tab takes up every row, as before.
 */
function claimUpload(id: string, wait?: AbortSignal) {
    const locks = typeof navigator === 'undefined' ? undefined : navigator.locks;
    if (!locks) return { held: Promise.resolve(true), release: () => {} };
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    const held = new Promise<boolean>((resolve) => {
        locks
            .request(
                `hushos-upload:${id}`,
                wait ? { signal: wait } : { ifAvailable: true },
                (lock) => {
                    resolve(lock !== null);
                    return lock ? released : undefined;
                },
            )
            // Refused by the browser itself: as without Web Locks. A wait ends only by its signal.
            .catch(() => resolve(!wait));
    });
    return { held, release };
}

export const transfers = createTransferManager({
    rpc: authClient.rpc,
    claim: claimUpload,
    // Each destination's own client confirms it first (DriveClient.ready): one's own drive, a
    // share's (through one's own client), or a family folder's. Then, while that client's feed is
    // behind the server's head, it brings the feed in and waits, and is refused if it can't
    // (rule 9): nothing is sealed meanwhile, and the gate on every request asks again as it goes.
    writable: async (workspaceId) => {
        const client = clientFor(workspaceId);
        await client.ready(workspaceId);
        await client.admitWrite(workspaceId);
        // Waited for here rather than on being refused: an upload cancelled meanwhile seals nothing.
        await guardsKept(groupOfSpace(workspaceId));
    },
    keysSettled: async (workspaceId) => clientFor(workspaceId).keysSettled(workspaceId),
    signsParts: async () => {
        const userId = authClient.store.getState().unlockedUserId;
        if (!queryClient || !userId || !signsVersion2(userId)) return null;
        const { contentSuites, partMd5 } = await queryClient.fetchQuery(capabilitiesQueryOptions);
        return contentSuites.includes(SIGNED_CONTENT_SUITE) ? { md5: partMd5 === true } : null;
    },
    lateCancels,
    onCancelledTooLate: () => toast.add({ title: 'An upload you cancelled had already finished.' }),
    api: driveApi,
    reach,
    // A run's record, and the cancel and lock checks, made where the request leaves the write gate.
    dispatch: writeGate.dispatch,
    journal: typeof indexedDB === 'undefined' ? undefined : createIndexedDbJournal(),
    // Nothing is queued from a sign-out until the next sign-in, nor by work begun before one.
    session: deviceSession,
    stash: stashAvailable() ? uploadStash : undefined,
    copyRoom: COPY_ROOM_BYTES,
    openNodes,
    // A family folder that may not be written fails the upload at prepare; one a key change has
    // not reached yet makes it wait, and it goes once the walk has re-keyed the folder.
    refuseWrite,
    waitsForKeyChange,
    // Into someone else's drive: the share is asked about again before anything is sealed there, and
    // a refusal says what became of it, or that its owner's storage has no room for this.
    inShare,
    failureWords: (error, item) => (item.shared ? sharedRefusal(error) : null),
    askReplace,
    childrenNow: async (folder) =>
        (await lookUp(folder.workspaceId, folder.id, { fresh: true })).children,
    // A refusal this device had not foreseen (409 rotating) waits too: the upload is looked up and
    // sealed again under the folder's new keys once the walk is done, and goes by itself.
    keyChangePause,
    thumbnail: (file, mime) => renderThumbnail(file, mime),
    readPhoto,
    sealPhotoRecord: (node, photo, version) =>
        clientFor(node.workspaceId).sealPhotoRecord(node, photo, version),
    takesOut: (node, said) => clientFor(node.workspaceId).takesOut(node, said),
    owedPhotos,
    onPublished: (node, parentId) => {
        markUpload('upload:complete');
        if (!queryClient) return;
        putPublished(queryClient, node, node.parentId ?? parentId);
        // A new version of a file whose Versions are open: the list read while it was still on its
        // way is stale (it showed the old version as current and no earlier one). A first list not
        // in yet is called off too: only invalidated, it would land as if it were up to date.
        const versions = { queryKey: driveKeys.versions(node.id) };
        const queries = queryClient;
        void queries.cancelQueries(versions).then(() => queries.invalidateQueries(versions));
    },
    onEvent: (event) => {
        // Every new version made here ends in this: the editors' and the tools' saves, a replaced file.
        // One found done on a retry may have landed long ago, with newer saves since: looked up.
        if (event.type === 'done' && event.item.nodeId)
            noteSaved(event.item.nodeId, event.item.node ? (event.item.versionId ?? null) : null);
        if (event.type === 'done' && event.item.move) void settleMove();
        // The share ended, or became a viewer's, while the bytes were on their way.
        if (event.type === 'failed' && event.item.shared && lostAccess(event.item.error))
            shareChanged(event.item.parentId);
        for (const listener of listeners) listener(event);
    },
});

// Another tab is signing out: uploads here stop, writing nothing to the journal it deletes, and
// release what they reserved on the server before that tab ends the session.
// A tool's runs stop with them, their results let go and nothing written to the journal.
onSignedOutElsewhere(() => {
    abandonRuns();
    return transfers.releaseAll();
});

/*
 * A move's copy is in place (lib/drive/move-across.ts): the server deleted the source
 * in the same transaction, wherever it was listed, which the feed would say only
 * later.
 */
async function settleMove() {
    if (!queryClient) return;
    await queryClient.invalidateQueries({ queryKey: [...driveKeys.all, 'folder'] });
    await invalidateFolders(queryClient);
}

/*
 * A finished upload's row goes into its folder's listing from the completion's answer
 * (transfers/landing.ts), not by listing the folder again. What else an upload changes is settled
 * once for a burst: the room used, Shared's By me, and Recent, search and tags through the feed.
 */
let landing: ReturnType<typeof createLanding> | undefined;
function putPublished(client: QueryClient, node: NodeView, parentId: string) {
    landing ??= createLanding({
        open: (nodes) => clientFor(nodes[0]!.workspaceId).openRows(nodes),
        put: (folderId, rows, stands) => putListed(client, folderId, rows, { stands }),
        relist: (folderId) => invalidateFolders(client, folderId),
        landed: () => markUpload('upload:row-shown'),
    });
    // The session it was published in, held from now: not the one here when it is opened.
    landing(node, parentId, sessionNow());
    settleSoon(client);
}
let settling: ReturnType<typeof setTimeout> | undefined;
const SETTLE_AFTER_MS = 400;
function settleSoon(client: QueryClient) {
    clearTimeout(settling);
    settling = setTimeout(() => {
        settling = undefined;
        settleAfterWrite(client);
        // Shared's By me lists files too, and would wait for the feed.
        void client.invalidateQueries({ queryKey: driveKeys.mine });
    }, SETTLE_AFTER_MS);
}

const begun = new Set<string>();
transfers.subscribe(() => {
    for (const item of transfers.getState().uploads)
        if (item.status === 'uploading' && !begun.has(item.id)) {
            begun.add(item.id);
            markUpload('upload:begin');
        }
});

/* Anything in the app that wants to react to an upload's fate, such as a refusal for lack of room. */
export type TransferEvent = Parameters<NonNullable<TransferManagerOptions['onEvent']>>[0];
const listeners = new Set<(event: TransferEvent) => void>();
export function onTransferEvent(listener: (event: TransferEvent) => void) {
    listeners.add(listener);
    return () => {
        listeners.delete(listener);
    };
}

/* Once per workspace open: bring back what this device was uploading before. */
const restored = new Map<string, Promise<unknown>>();
export async function restoreTransfers(workspaceId: string) {
    if (restored.has(workspaceId)) return;
    const restoring = transfers.restore(workspaceId).catch(() => restored.delete(workspaceId));
    restored.set(workspaceId, restoring);
    await restoring;
}

/*
 * A family folder let go of on this device: its uploads stop, and their rows (file names and all)
 * and stashes go. After a restore of them still under way, which would take up rows it had read.
 */
export async function forgetTransfers(workspaceId: string) {
    await restored.get(workspaceId);
    restored.delete(workspaceId);
    await transfers.forgetWorkspace(workspaceId);
}

/*
 * Once Drive is open, the same for uploads into folders in other people's drives. One whose share
 * ended meanwhile comes back too, and says so when its file is chosen.
 */
let sharedRestored = false;
export async function restoreSharedTransfers() {
    if (sharedRestored) return;
    sharedRestored = true;
    await transfers.restore({ shared: true }).catch(() => {
        sharedRestored = false;
    });
}

// A lock, or a sign-out: no other tab's upload is taken up here until Drive opens again, which
// restores as a page load does (restoreTransfers).
authClient.store.subscribe((state, previous) => {
    if (state.unlockedUserId === previous.unlockedUserId || !previous.unlockedUserId) return;
    transfers.stopRestoring();
    transfers.deviceLocked();
    restored.clear();
    sharedRestored = false;
});

const EMPTY: TransfersState = { uploads: [], active: 0, bytesPerSecond: 0 };

/* The uploads into one folder, for its pending rows (transfers/uploads-into.ts). */
const into = createUploadsInto(transfers.getState, transfers.subscribe);
export function useUploadsInto(folderId: string | undefined) {
    return useSyncExternalStore(
        transfers.subscribe,
        () => into.of(folderId),
        () => NO_UPLOADS,
    );
}

export function useTransfers() {
    return useSyncExternalStore(transfers.subscribe, transfers.getState, () => EMPTY);
}

/*
 * Leaving the page abandons in-flight uploads; ask before that happens. A tool's
 * results are never kept to resume (no plaintext on disk), so one still waiting
 * to upload, even queued behind others, asks too (docs/file-tools-design.md, the
 * owner's decision on question 4).
 */
let guarding = false;
export function guardUnloadWhileUploading() {
    if (guarding) return;
    guarding = true;
    // The one prompt a tool's unreleased results ask through too (lib/platform/leave-guard.ts).
    // One that waits for room moves nothing, but leaving loses its file just the same.
    const under = () => {
        const { active, uploads } = transfers.getState();
        return active > 0 || uploads.some(waitsForRoom);
    };
    holdPageWhile(() => under() || resultsWaiting());
}
