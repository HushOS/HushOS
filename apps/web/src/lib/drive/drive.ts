import {
    lastChanged,
    contentSize,
    createDriveClient,
    createIndexedDbMirror,
    fileKindRank,
    type DriveClient,
    type DriveClientOptions,
    type DriveNode,
    type NodeKind,
} from '@hushos/drive/client';
import { notCancelled, type RoomWait } from '@hushos/drive/making-room';
import { ROOT_LABEL } from '@hushos/drive/protocol';
import { queryOptions, type QueryClient } from '@tanstack/react-query';
import { useEffect, useSyncExternalStore } from 'react';
import { authClient } from '@/lib/auth/auth-client';
import {
    marksKeyReady,
    identityInUse,
    signsVersion2,
    openIdentity,
    renewIdentity,
    resealAll,
    resealedAll,
    resealedTo,
    resealPending,
    sharingLedger,
    trustedSigners,
    trustGrantee,
    trustGranters,
    onGuardMovedElsewhere,
} from '@/lib/trust/contacts';
import { deviceSession, sessionNow } from '@/lib/account/device-session';
import { driveApi, linkApi, reportApi, signWith, viaLink, writeGate } from '@/lib/drive/drive-api';
import { keyChangeWords } from '@/lib/families/key-change-words';
import { asShown } from '@/lib/drive/as-shown';
import { asSaved } from '@/lib/drive/saved-here';
import {
    heldToSession,
    outermostOf,
    restoreBatch,
    trashBatch,
    type TrashParts,
} from '@/lib/drive/trash-batch';
import { trashRun, type TrashPlace } from '@/lib/drive/trash-place';
import { halfway } from '@/lib/drive/halfway';
import { sharedRefusal } from '@/lib/drive/shared-folder';
import {
    folderKey,
    forgetConfirmed,
    listingAsked,
    readBeside,
    withConfirmed,
} from '@/lib/drive/listing-cache';
export { putListed } from '@/lib/drive/listing-cache';
import { copyNames } from '@/lib/drive/free-name';
import { linksSeen } from '@/lib/drive/links-seen';
import { createSpaceRegistry } from '@/lib/drive/space-registry';
import {
    buildingAcross,
    failedAcross,
    pathOf,
    addedAcross,
    recentAcrossSpaces,
    recheckAcross,
    searchAcross,
} from '@/lib/drive/everywhere';
import { sayWaiting } from '@/lib/drive/wait-notice';
import { createLookedAt } from '@/lib/trust/looked-at';
import { isNetworkFailure, OFFLINE_WORDS } from '@/lib/platform/network';
import { goesWhenRefused } from '@/lib/platform/no-answer';

/*
 * The browser's Drive client and its query layer. Folder listings live in the
 * query cache keyed by folder id; every mutation invalidates the folders it
 * touched. Keys stay in the crypto worker, so nothing here is sensitive.
 */

function unlockedUser() {
    const userId = authClient.store.getState().unlockedUserId;
    if (!userId) throw new Error('Unlock your account first.');
    return userId;
}

/*
 * Whether others' moves and renames left something to check in a drive, as its feed last said: this
 * account's own, and each family folder's (lib/drive/kept-items.ts listens).
 */
type KeptSaid = NonNullable<DriveClientOptions['onKept']>;
const keptListeners = new Set<KeptSaid>();
export const saidKept: KeptSaid = (workspaceId, kept) => {
    for (const listener of keptListeners) listener(workspaceId, kept);
};
export function onKeptSaid(listener: KeptSaid) {
    keptListeners.add(listener);
    return () => void keptListeners.delete(listener);
}

signWith({
    asNow: (signatures) => authClient.rpc('driveSignatures', { signatures }),
    ofKeyChange: async (signatures) =>
        (await authClient.rpc('driveRotateHalves', { signatures })).halves,
    renew: () => renewIdentity(unlockedUser()),
    keep: (signatures) => authClient.rpc('driveSignaturesKeep', { signatures }),
});
export const driveClient = createDriveClient(authClient.rpc, driveApi, {
    // The drive it opens is this account's own, a personal drive: its new folders need not ask for epochs.
    lowEpochs: true,
    // Only a sign-out deletes it, in whichever tab: it counts as one here too, heard or not.
    mirror:
        typeof indexedDB === 'undefined'
            ? undefined
            : createIndexedDbMirror(undefined, {
                  mayMake: () => deviceSession.open(),
                  deleted: () => deviceSession.signedOut(),
              }),
    writeGate,
    onWait: sayWaiting,
    onKept: saidKept,
    trustAt: () => lookedAt.trustAt(),
    trustGranters,
    // The server names the grantee here (a rotation, the re-seal pass): a legacy pin whose
    // migration can't be saved for room is sealed to its own keys unsaved, never left out.
    trustGrantee: async (granteeUserId, served) =>
        trustGrantee(unlockedUser(), granteeUserId, served, { sealUnsaved: true }),
    signers: async () => trustedSigners(unlockedUser()),
    openIdentity: (userId) => openIdentity(userId),
    renewIdentity: (userId) => renewIdentity(userId),
    identityInUse: (userId) => identityInUse(userId),
    signsVersion2: (userId) => signsVersion2(userId),
    resealPending: async () => resealPending(unlockedUser()),
    resealedTo: async (ids) => resealedTo(unlockedUser(), ids),
    resealAll: async () => resealAll(unlockedUser()),
    resealedAll: async () => resealedAll(unlockedUser()),
    linkApi,
    viaLink,
    reportApi,
    openSettingsKey: (userId, create) => marksKeyReady(userId, create, null),
    linksSeen: linksSeen(() => authClient.store.getState().unlockedUserId),
    ledger: sharingLedger(() => authClient.store.getState().unlockedUserId),
});
// A lock, an unlock or a sign-out: no write's rows are held over from the session before.
authClient.store.subscribe((state, previous) => {
    if (state.unlockedUserId !== previous.unlockedUserId) forgetConfirmed();
});
// Another tab continued, checked or added someone: the catalogue's verdicts are judged again.
onGuardMovedElsewhere(() => void recheckAllIntegrity());

/*
 * What this page found of the items somebody looks at (lib/trust/looked-at.ts). A lock, an unlock or a
 * sign-out empties it, a drive let go of takes its own with it (forget-space.ts), and with other
 * people trusted it is judged again as every row is.
 */
export const lookedAt = createLookedAt((node, version) =>
    clientFor(node.workspaceId).lookAt(node, version),
);
authClient.store.subscribe((state, previous) => {
    if (state.unlockedUserId !== previous.unlockedUserId) lookedAt.clear();
});
deviceSession.onSignedOut(() => lookedAt.clear());

/*
 * Family folders each have a Drive client of their own (lib/families/spaces.ts, loaded
 * with the family pages), registered here by workspace so code that holds a
 * node reaches the client that lists, checks and writes it without importing
 * the families layer. Anything never registered is this account's own Drive;
 * a family folder forgotten here throws rather than falling back to it
 * (lib/drive/space-registry.ts).
 */
const spaces = createSpaceRegistry<DriveClient>(() => driveClient);
export const registerSpace = spaces.register;
export const clientFor = spaces.clientFor;
export const clientHere = spaces.clientHere;
export const clientOfNode = spaces.clientOfNode;
/* The family a family folder's workspace belongs to; null for this account's own Drive and shares. */
export const groupOfSpace = spaces.groupOf;
/* Why nothing may be added to `folder` now, or null: checked before any upload, folder or move into it. */
export const refuseWrite = spaces.refuseWrite;
/* Why nothing in a family folder may be changed now; undefined for a workspace never registered here. */
export const refuseChange = spaces.refuseChange;
/*
 * The same where only an explicit yes counts: outside the account's own drive (`own`), one that was never
 * registered here refuses too, as a family folder's whose family hasn't been checked in this tab.
 */
export const refusedIn = (workspaceId: string, own = driveClient.workspace?.workspaceId) =>
    workspaceId === own ? null : spaces.refuseUnlessTold(workspaceId);
/* The same by a check of its family made now (lib/drive/transfers/held-files.ts). */
export const refusedNow = spaces.refusedNow;
/* Whether this person may share `node`, by its family's member list asked for now (always, outside a family). */
export const mayShareNow = (node: Pick<DriveNode, 'workspaceId'>) =>
    spaces.mayShareNow(node.workspaceId);
/* Who isn't in a family folder's family any more, by its member list asked for now: for its managers' devices. */
export const goneNow = spaces.goneNow;
/*
 * Whether a folder is in someone else's drive, reached through a share: neither this account's own
 * workspace nor a family folder's, open here or forgotten. Not known while Drive is shut.
 */
export function inShare(target: { workspaceId: string }) {
    const own = driveClient.drawnWorkspace?.workspaceId;
    return own !== undefined && target.workspaceId !== own && !spaces.has(target.workspaceId);
}
/*
 * Why `node` may not be moved into `destination` now: the destination's write state or the node's
 * own folder's, read again right before each item of a move goes, not once for the selection.
 */
export function moveRefusal(
    node: Pick<DriveNode, 'workspaceId'>,
    destination: Pick<DriveNode, 'id' | 'keyEpoch' | 'workspaceId' | 'parentKeyEpoch' | 'parentId'>,
) {
    return spaces.refuseWrite(destination) ?? spaces.refuseChange(node.workspaceId) ?? null;
}
/*
 * The client to change something in `workspaceId` through, once its write state now allows it: a
 * family folder this device may no longer write (or whose family is no longer accepted here)
 * throws its refusal before anything is sealed or sent, whatever a menu offered earlier.
 */
export function writableClientFor(workspaceId: string) {
    const refused = spaces.refuseChange(workspaceId);
    if (refused) throw new Error(refused);
    return spaces.clientFor(workspaceId);
}
/*
 * Asked where a request really leaves, which may be a while after it was pressed (a key change, news on its way): the
 * session it began in still stands, and changes are still taken there. Closing the dialog it was pressed in takes
 * nothing back: it goes on, and a toast says how it went, a failure too.
 */
export const stillWanted = (stands: () => boolean, workspaceId: string) => () => {
    if (!stands()) throw new Error('Unlock your account first.');
    const refused = spaces.refuseChange(workspaceId);
    if (refused) throw new Error(refused);
};
/* Whether that refusal is only a family folder's key change still on its way to `folder`: adds wait. */
export const waitsForKeyChange = spaces.waitsForKeyChange;
/* A family folder's family synced again while an upload waits out its key change. */
export const refreshKeyChange = spaces.refreshKeyChange;
/* After a lock or a sign-out: every family folder's client forgets what it opened, as the personal one does. */
export const closeSpaces = spaces.closeAll;
/* What the families layer stops with them: its walks' retries (lib/families/spaces.ts). */
export const onSpacesClosed = spaces.onClose;
/* That alone, the clients left open: a sign-out starting, before the device's stores go. */
export const stopSpaces = spaces.stopAll;
/* A family wiped from this device, or a folder it no longer has: its client goes, and stays gone. */
export const forgetSpace = spaces.forget;
/* A family folder drawn from the device while its family is checked (lib/families/device-families.ts). */
export const keepDeviceSpace = spaces.keepDevice;
export const dropDeviceSpace = spaces.dropDevice;
export const pruneSpaces = spaces.prune;
/* Told which: what was read through it (listings, tags, thumbnails) goes too (components/drive/drive-shell.tsx). */
export const onSpaceForgotten = spaces.onForget;
/* What a family's check came to, for the runs of its Trash (lib/families/spaces.ts). */
export const familyChecked = spaces.checked;
/* Every family folder registered here, for search and Recent across them (lib/drive/everywhere.ts). */
export const spaceEntries = spaces.entries;
/* Whether what was read of a workspace since may be shown now; told when the answer may have changed. */
export const holdSpace = spaces.hold;
/* Whether what is open over an item there may stay (lib/drive/closes-with-folder.ts). */
export const folderStands = spaces.stands;
export const onSpacesChanged = spaces.subscribe;

/* Shown while a key change walks a family folder: adding to a folder it has not reached waits. */
export const FINISHING_KEY_CHANGE = 'Updating this folder…';

export const driveKeys = {
    all: ['drive'] as const,
    shared: ['drive', 'shared'] as const,
    mine: ['drive', 'mine'] as const,
    open: (userId: string) => ['drive', 'open', userId] as const,
    folder: folderKey,
    trash: ['drive', 'trash'] as const,
    versions: (nodeId: string) => ['drive', 'versions', nodeId] as const,
    versionTime: (workspaceId: string) => ['drive', 'version-time', workspaceId] as const,
};

/* How long a drive keeps earlier versions. Whose drive it isn't isn't told. */
export const versionTimeQueryOptions = (workspaceId: string) =>
    queryOptions({
        queryKey: driveKeys.versionTime(workspaceId),
        queryFn: () => driveApi.versionTime(workspaceId),
        ...goesWhenRefused,
    });

/*
 * Opens the workspace in the worker for drawing: from the copy this device kept when it has one,
 * the server's confirming it behind (DriveClient.open), and on a first open makes the root.
 */
export const driveOpenQueryOptions = (userId: string) =>
    queryOptions({
        queryKey: driveKeys.open(userId),
        queryFn: () => driveClient.open(userId),
        staleTime: Infinity,
        gcTime: Infinity,
        retry: false,
    });

/*
 * The catalogue answers first when it can, so a folder draws before the server
 * is asked: as the server has it as of this session (DriveClient.settledListing),
 * never a copy on the device the feed has yet to confirm. `workspaceId` names a
 * family folder's workspace, whose client lists it; without it, this account's
 * own Drive does (shares included).
 */
export const folderQueryOptions = (folderId: string, workspaceId?: string | null) =>
    queryOptions({
        queryKey: driveKeys.folder(folderId),
        // With what a write answered that this read may not know yet (lib/drive/listing-cache.ts).
        queryFn: async () => {
            const asked = listingAsked();
            return withConfirmed(
                folderId,
                asked,
                await clientFor(workspaceId).listFolder(folderId),
            );
        },
        placeholderData: () => clientHere(workspaceId)?.settledListing(folderId) ?? undefined,
        staleTime: 15_000,
        retry: 1,
    });
/*
 * A folder by a request of its own, for what must not miss anything that is there by now (files about
 * to go into it): the query's own fetch joins one already on its way, asked for who knows when.
 */
export const listFolderNow = (folderId: string, workspaceId?: string | null) =>
    readBeside(folderId, async () => clientFor(workspaceId).listFolder(folderId));
/*
 * The folder page's own list, and only it: drawn from the device's copy even before the feed
 * confirms it (DriveClient.localListing), which the page shows and takes no action on until it
 * is settled (useFolderFirst).
 */
export const deviceFolderQueryOptions = (folderId: string, workspaceId?: string | null) =>
    queryOptions({
        ...folderQueryOptions(folderId, workspaceId),
        placeholderData: () =>
            clientHere(workspaceId)?.localListing(folderId) ??
            // A family folder whose own client has only just opened: what the device drew stays.
            spaces.deviceFor(workspaceId)?.localListing(folderId) ??
            undefined,
    });

/* A number for each object seen, so a listing's revision says which rows it holds as they are. */
const objectNumbers = new WeakMap<object, number>();
let objectsNumbered = 0;
function numberOf(value: object) {
    let number = objectNumbers.get(value);
    if (number === undefined) objectNumbers.set(value, (number = ++objectsNumbered));
    return number;
}
/*
 * What the device lists for a folder, as a value that changes whenever any row of it does: the
 * catalogue files a new object for every change (a row opened again, renamed, moved, checked).
 */
function listingRevision(client: DriveClient, folderId: string) {
    const listing = client.localListing(folderId);
    if (!listing) return null;
    return [listing.folder, ...listing.ancestors, ...listing.children].map(numberOf).join(',');
}

/*
 * The folder a page shows, opened first by its client's catalogue build, and what the device
 * lists for it (docs/fast-open-design.md): the page renders again as that changes, so the
 * placeholder above draws the device's rows, as they now are, while the server's listing is on
 * its way. Answers whether the rows it lists are settled (DriveClient.rowSettled): this
 * session's pull at the server's head and taken in, and none of them waiting to open again for
 * a change it brought. Until then they are only the device's.
 */
export function useFolderFirst(folderId: string, workspaceId?: string | null) {
    let client: DriveClient;
    try {
        client = clientFor(workspaceId);
    } catch {
        // A family folder forgotten here: its page says so, and nothing is opened for it.
        client = driveClient;
    }
    const device = spaces.deviceFor(workspaceId);
    useEffect(() => {
        client.want({ folder: folderId });
        device?.want({ folder: folderId });
    }, [client, device, folderId]);
    useSyncExternalStore(
        device?.subscribeCatalogue ?? client.subscribeCatalogue,
        () => (device ? listingRevision(device, folderId) : null),
        () => null,
    );
    useSyncExternalStore(
        client.subscribeCatalogue,
        () => listingRevision(client, folderId),
        () => null,
    );
    return useSyncExternalStore(
        client.subscribeCatalogue,
        () => client.settledListing(folderId) !== null,
        () => false,
    );
}

/* Home's Recent, opened first by every catalogue it reads: one's own and each family folder's. */
export function wantRecent(limit: number) {
    for (const client of [driveClient, ...spaces.clients()]) client.want({ recent: limit });
}

/* What others shared with this person, keys opened; refreshed on every visit. */
export const sharedQueryOptions = queryOptions({
    queryKey: driveKeys.shared,
    queryFn: () => driveClient.mountShares(true),
    staleTime: 15_000,
    retry: 1,
});

/*
 * An item this person shares out as its family folder's client opens it, once that folder is open here;
 * as it is while the folder isn't, or when it can't be opened.
 */
export async function openOutgoing(node: DriveNode): Promise<DriveNode> {
    if (groupOfSpace(node.workspaceId) === null) return node;
    const client = clientFor(node.workspaceId);
    try {
        // Registered by a page that only lists the family's folders, it isn't open yet. A folder drawn
        // from this device's copy stays as it is.
        const userId = authClient.store.getState().unlockedUserId;
        if (userId && client !== spaces.deviceFor(node.workspaceId)) await client.open(userId);
        if (!askedToOpen.has(client)) askedToOpen.set(client, new Set());
        askedToOpen.get(client)!.add(node.id);
        return await client.openShared(node);
    } catch {
        return node;
    }
}
/* Which outgoing items each family folder's client was asked to open, whatever came of it. */
const askedToOpen = new WeakMap<DriveClient, Set<string>>();
/*
 * Whether an outgoing item without a name is one its family folder's client, here by now, was never asked
 * for. What this device's copy of the folder can't name waits for that client.
 */
function unasked(node: DriveNode) {
    if (!node.openError || groupOfSpace(node.workspaceId) === null) return false;
    const client = clientFor(node.workspaceId);
    return client !== spaces.deviceFor(node.workspaceId) && !askedToOpen.get(client)?.has(node.id);
}

/* The outgoing items among `nodes` that no name came with, each opened by its family folder's client. */
async function openedOutgoing(nodes: DriveNode[]) {
    const opened = new Map<string, DriveNode>();
    for (const node of nodes)
        if (node.openError && !opened.has(node.id)) opened.set(node.id, await openOutgoing(node));
    // Again for a folder that opened here while the others were asked.
    for (const node of nodes)
        if (unasked(opened.get(node.id) ?? node)) opened.set(node.id, await openOutgoing(node));
    return opened;
}
/*
 * What this person shares is often read before the family folders it is in are open here: as one opens,
 * the lists are read again if a row of it still has no name, and only then.
 */
export function watchOutgoing(queryClient: QueryClient) {
    return onSpacesChanged(() => {
        const lists = queryClient.getQueriesData<
            { shares: { node: DriveNode }[]; links: { node: DriveNode }[] } | { node: DriveNode }[]
        >({ queryKey: driveKeys.mine });
        const nameless = lists.some(
            ([, list]) =>
                list &&
                (Array.isArray(list) ? list : [...list.shares, ...list.links]).some(({ node }) =>
                    unasked(node),
                ),
        );
        if (nameless) void queryClient.invalidateQueries({ queryKey: driveKeys.mine });
    });
}

/* What this account shares out: by account and by link. */
/*
 * Everything this person shares. Every share, link and revocation made here
 * refreshes it at once, so it is kept for minutes rather than refetched on every
 * folder that shows who can open its rows.
 */
export const mySharingQueryOptions = queryOptions({
    queryKey: driveKeys.mine,
    queryFn: async () => {
        const mine = await driveClient.mySharing();
        // This account's own client holds no family folder's keys: what is shared from one is opened
        // through that folder's client, or it has neither a name nor a kind here.
        const named = await openedOutgoing([...mine.shares, ...mine.links].map(({ node }) => node));
        const as = <T extends { node: DriveNode }>(entry: T) => ({
            ...entry,
            node: named.get(entry.node.id) ?? entry.node,
        });
        return { shares: mine.shares.map(as), links: mine.links.map(as) };
    },
    staleTime: 5 * 60_000,
});

/*
 * The links this person made that let people add files, each with its folder and title ('' for none,
 * null where it doesn't open): kept apart, since nobody can open anything with one. Under `mine`, so
 * that whatever refreshes that refreshes these.
 */
export const myAddLinksQueryOptions = queryOptions({
    queryKey: [...driveKeys.mine, 'add'],
    queryFn: async () => {
        const links = await driveClient.myAddLinks();
        const titles = await driveClient
            .addLinkTitles(links.map((link) => ({ workspaceId: link.node.workspaceId, link })))
            .catch(() => links.map(() => null));
        // Last: a family folder that opens after it finds the list here (`watchOutgoing`).
        const nodes = await openedOutgoing(links.map(({ node }) => node));
        return links.map((link, at) => ({
            ...link,
            node: nodes.get(link.node.id) ?? link.node,
            title: titles[at] ?? null,
        }));
    },
    staleTime: 5 * 60_000,
});

/* My files' Trash, as the one Trash view reads a place's (lib/drive/trash-place.ts). */
export const trashQueryOptions: TrashPlace['query'] = {
    queryKey: driveKeys.trash,
    queryFn: async () => ({ items: await driveClient.listTrash(), unopened: false }),
    staleTime: 15_000,
    retry: 1,
};

/* Recent, search and tags read the catalogue, which otherwise waits for the next feed poll. */
function catchUpCatalogues() {
    return Promise.all(
        [driveClient, ...spaces.clients()].map((client) => client.catchUp().catch(() => {})),
    ).then(() => {});
}

async function invalidateListings(queryClient: QueryClient, folderIds: (string | null)[]) {
    const ids = new Set(folderIds.filter((id): id is string => id !== null));
    await Promise.all([
        ...Array.from(ids, (id) =>
            queryClient.invalidateQueries({ queryKey: driveKeys.folder(id) }),
        ),
        queryClient.invalidateQueries({ queryKey: driveKeys.trash }),
        // Whatever changed a folder may have changed how much room is used: the sidebar meter.
        queryClient.invalidateQueries({ queryKey: ['auth', 'storage'] }),
    ]);
}

/* After a change: the folders that show the node, and the trash, are stale. */
export async function invalidateFolders(queryClient: QueryClient, ...folderIds: (string | null)[]) {
    await invalidateListings(queryClient, folderIds);
    void catchUpCatalogues();
}

/* What a write changes beside its folder's rows: Recent, search and tags (the feed), and room used. */
export function settleAfterWrite(queryClient: QueryClient, { storage = true } = {}) {
    if (storage) void queryClient.invalidateQueries({ queryKey: ['auth', 'storage'] });
    void catchUpCatalogues();
}

/*
 * The same, settling only once the listings were fetched again and the catalogue
 * has caught up: from then on they say themselves what a view was showing ahead
 * of them (rows trashed or put back from it).
 */
export async function refreshFolders(queryClient: QueryClient, ...folderIds: (string | null)[]) {
    await invalidateListings(queryClient, folderIds);
    await catchUpCatalogues();
}

/*
 * After a restore: what this person shares, fetched now even with no page
 * showing it, so a row put back reads who can open it at once instead of
 * "Only you" until the feed's next poll, and By me opens on fresh data.
 */
export function refreshSharing(queryClient: QueryClient) {
    return queryClient.invalidateQueries({ queryKey: driveKeys.mine, refetchType: 'all' });
}

/* Trash and Undo for a selection, sent through the Drive client of each item's workspace (lib/drive/trash-batch.ts). */
// Each request's `refuse` (the session too, `heldToSession`) asked again where it leaves.
const trashParts: Omit<TrashParts, 'purge'> = {
    trash: (workspaceId, nodeIds, beforeSend) =>
        clientFor(workspaceId).trashMany(workspaceId, nodeIds, beforeSend),
    restore: (workspaceId, nodeIds, beforeSend) =>
        clientFor(workspaceId).restoreMany(workspaceId, nodeIds, beforeSend),
    ancestorsOf: (node) => clientFor(node.workspaceId).ancestorsOf(node.id),
    // The family folder's write state now, not when the selection was offered its menu.
    refuse: (workspaceId) => spaces.refuseChange(workspaceId) ?? null,
};
/* A run of one Trash's requests, held to the session now, and to the family as it stands (lib/drive/trash-place.ts): My files' (null), or a family's. */
export const beginTrash = (groupId: string | null) =>
    trashRun(
        spaces,
        groupId === null
            ? { groupId, workspaceId: driveClient.workspace?.workspaceId ?? null }
            : { groupId },
        sessionNow(),
    );
// Each held to the session it began in (`stands`, sessionNow), an Undo to its trash's: a busy
// request is sent again a second later, by then perhaps after a sign-out or a lock.
export async function trashNodes(
    nodes: DriveNode[],
    stands: () => boolean,
    onMoved?: (ids: string[]) => void,
) {
    const parts = heldToSession(trashParts, stands);
    // First of all, before anything is read of what is to go (lib/drive/as-shown.ts).
    const { left, held } = await asShown(nodes, {
        clientFor,
        refuse: parts.refuse,
        above: parts.ancestorsOf,
    });
    const result = await trashBatch(left, parts, onMoved);
    return { ...result, error: result.error ?? held[0]?.error ?? null };
}
export function restoreNodes(
    nodes: DriveNode[],
    stands: () => boolean,
    onBack?: (back: DriveNode[]) => void,
) {
    return restoreBatch(nodes, heldToSession(trashParts, stands), onBack);
}

/*
 * A selection without what its own folders already bring: Home lists a folder and a file inside it
 * side by side, and moving both would take the file out of the folder again.
 */
export const outermost = (nodes: DriveNode[]) =>
    outermostOf(nodes, (node) => {
        try {
            return clientFor(node.workspaceId).ancestorsOf(node.id);
        } catch {
            // A family folder forgotten here: the action itself says so.
            return [];
        }
    });

/*
 * Whether this device knows an item to be in the Trash by now: itself, or with a folder above it, whose
 * going doesn't show on what is in it. Asked before a file is read or sent long after it was picked.
 */
export function trashedNow({ id, workspaceId }: Pick<DriveNode, 'id' | 'workspaceId'>) {
    const client = clientFor(workspaceId);
    return [client.catalogued(id), ...client.ancestorsOf(id)].some((node) => node?.trashedAt);
}

/* A row's file as it is now, where the row may be from before a save made here (lib/drive/saved-here.ts). */
export const fileNow = (node: DriveNode) =>
    asSaved(node, (asked) => clientFor(asked.workspaceId).nodeNow(asked));

/*
 * Copies `nodes` into `destination`, each under a name free in that folder, and
 * refreshes the folders that changed. Reports items made so far, and 0 right before the first. `rowOf`: which
 * version of each goes in, asked right before it does; as a rule the one there is now. `checked`: they were, with
 * others of the same act (checkedAhead), as `rowOf` has them.
 */
export async function copyInto(
    queryClient: QueryClient,
    nodes: DriveNode[],
    destination: DriveNode,
    onProgress?: (done: number) => void,
    rowOf: (node: DriveNode) => Promise<DriveNode> = fileNow,
    checked?: Awaited<ReturnType<DriveClient['checkAhead']>>,
    /* Whoever waits where the drive has no room yet (making-room.ts). */
    room?: RoomWait,
) {
    // A family folder this device may not write, or one a key change has not reached yet.
    const refused = refuseWrite(destination);
    if (refused) throw new Error(refused);
    const listing = await queryClient.fetchQuery(
        folderQueryOptions(destination.id, destination.workspaceId),
    );
    const names = copyNames(
        nodes.map((node) => node.name),
        new Set(listing.children.map((child) => child.name)),
    );
    // All of them before the first is made (checkAhead).
    const client = clientFor(destination.workspaceId);
    const rows: DriveNode[] = [];
    if (checked) rows.push(...nodes);
    else for (const node of nodes) rows.push(await rowOf(node));
    const ahead = checked ?? (await client.checkAhead(rows, undefined, () => notCancelled(room)));
    const waits = room && {
        ...room,
        async still() {
            const now = refuseWrite(destination);
            if (now) throw new Error(now);
            await room.still?.();
        },
    };
    let done = 0;
    try {
        if (!checked) onProgress?.(0);
        for (const [at, node] of rows.entries()) {
            const before = done;
            notCancelled(room);
            await client.copyTree(
                await rowOf(node),
                destination,
                names[at]!,
                (made) => {
                    done = before + made;
                    onProgress?.(done);
                },
                ahead,
                waits,
            );
        }
    } catch (error) {
        // In someone else's drive a refusal is about the share, or its owner's room.
        const words = inShare(destination) ? sharedRefusal(error) : null;
        if (words) throw new Error(words, { cause: error });
        // Of an album the ones that are in are no part of the next try.
        throw checked ? error : halfway(error, done, ahead.items);
    } finally {
        await invalidateFolders(queryClient, destination.id);
    }
    return done;
}

/* Folders first, then names the way a person expects them ordered. */
const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
export function sortNodes(nodes: DriveNode[]) {
    return [...nodes].sort((a, b) => {
        if (a.kind !== b.kind) return a.kind === 'folder' ? -1 : 1;
        return collator.compare(a.name, b.name);
    });
}

// Lives in lib/platform/format, which public pages load without the drive client; re-exported here.
export { nextName } from '@/lib/drive/free-name';
export { formatBytes } from '@/lib/platform/format';
export { isNetworkFailure, OFFLINE_WORDS };

/*
 * Dates as the phones say them: "Today, 14:08", "Yesterday", "29 Sept", and the year
 * only when it isn't this one, "29 Sept 2025". Day and month are written the en-GB
 * way on every client; the time keeps the person's own 12 or 24 hour clock.
 */
const dayFormat = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short' });
const dayYearFormat = new Intl.DateTimeFormat('en-GB', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
});
const timeFormat = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });

function parse(iso: string | null | undefined) {
    if (!iso) return null;
    const date = new Date(iso);
    return Number.isNaN(date.getTime()) ? null : date;
}

/* "29 Sept", or "29 Sept 2025" in another year: for "on", "until" and "ends". */
export function formatDay(iso: string | null | undefined) {
    const date = parse(iso);
    if (!date) return '';
    return date.getFullYear() === new Date().getFullYear()
        ? dayFormat.format(date)
        : dayYearFormat.format(date);
}

/* "14:08", or "2:08 pm", as the person's clock reads. */
export function formatTime(iso: string | null | undefined) {
    const date = parse(iso);
    return date ? timeFormat.format(date) : '';
}

/*
 * When something happened, for lists and facts: "Today, 14:08", "Yesterday", then
 * a day. `lower` is for the middle of a sentence: "Added today, 14:08".
 */
export function formatWhen(iso: string | null | undefined, { lower = false } = {}) {
    const date = parse(iso);
    if (!date) return '';
    const now = new Date();
    const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
    const relative =
        date.toDateString() === now.toDateString()
            ? `Today, ${timeFormat.format(date)}`
            : date.toDateString() === yesterday.toDateString()
              ? 'Yesterday'
              : null;
    if (!relative) return formatDay(iso);
    return lower ? relative[0]!.toLowerCase() + relative.slice(1) : relative;
}

const weekdayFormat = new Intl.DateTimeFormat(undefined, { weekday: 'long' });
/*
 * How long ago, as Home says it after a verb: "just now", "10 min ago", "today", "yesterday",
 * "Monday" within the week, then the day ("29 Sept"). `now` is the caller's, so a list that keeps
 * the minutes current passes the same one to every row.
 */
export function formatAgo(iso: string | null | undefined, now: number) {
    const date = parse(iso);
    if (!date) return '';
    const minutes = Math.floor((now - date.getTime()) / 60_000);
    // A clock a little behind the server's: just now, never "in 2 min".
    if (minutes < 1 && minutes > -60) return 'just now';
    if (minutes >= 1 && minutes < 60) return `${minutes} min ago`;
    const today = new Date(now);
    const day = new Date(date.getFullYear(), date.getMonth(), date.getDate());
    const midnight = new Date(today.getFullYear(), today.getMonth(), today.getDate());
    // Rounded: a day with a clock change in it is 23 or 25 hours long.
    const days = Math.round((midnight.getTime() - day.getTime()) / 86_400_000);
    if (days === 0) return 'today';
    if (days === 1) return 'yesterday';
    if (days > 1 && days < 7) return weekdayFormat.format(date);
    return formatDay(iso);
}

/* What a folder list is ordered by, as on the phone apps. */
export type SortKey = 'name' | 'modified' | 'size' | 'kind';
export type SortOrder = { key: SortKey; ascending: boolean };
export const SORT_KEYS: readonly SortKey[] = ['name', 'modified', 'size', 'kind'];
export const DEFAULT_SORT: SortOrder = { key: 'name', ascending: true };

/*
 * Folders first whichever key is chosen, as every drive does it; equal values fall back to the name.
 * Kind groups files by their type (fileKindRank: alphabetical by kind, Other last). Reversed, the
 * kinds go the other way and the names within each stay A to Z, as on the phones; folders are one
 * kind, so a folder named "Photos.zip" stays with the folders, by name.
 */
export function sortNodesBy(nodes: DriveNode[], order: SortOrder) {
    const ranks =
        order.key === 'kind'
            ? new Map(
                  nodes.map((node) => [node, node.kind === 'folder' ? 0 : fileKindRank(node.name)]),
              )
            : null;
    const value = (node: DriveNode) => {
        if (ranks) return ranks.get(node)!;
        if (order.key === 'modified') return Date.parse(lastChanged(node)) || 0;
        const size = nodeSize(node);
        return size === null || Number.isNaN(size) ? 0 : size;
    };
    return [...nodes].sort((a, b) => {
        if (a.kind !== b.kind) return a.kind === 'folder' ? -1 : 1;
        const primary = order.key === 'name' ? 0 : value(a) - value(b);
        if (ranks)
            return (order.ascending ? primary : -primary) || collator.compare(a.name, b.name);
        const result = primary !== 0 ? primary : collator.compare(a.name, b.name);
        return order.ascending ? result : -result;
    });
}

/* The size a file shows: what its version envelope sealed, else what its metadata says. */
/*
 * An item's name as the person sees it: their top folder is "My files",
 * whatever it is stored as; a family folder's top folder is its own name.
 */
export function displayName(node: Pick<DriveNode, 'name' | 'parentId'> & { workspaceId?: string }) {
    return node.parentId === null && !(node.workspaceId && spaces.has(node.workspaceId))
        ? ROOT_LABEL
        : node.name;
}

export function nodeSize(node: DriveNode) {
    if (node.kind !== 'file') return null;
    return contentSize(node) ?? node.metadata?.size ?? NaN;
}

export function driveError(error: unknown) {
    if (!(error instanceof Error)) return 'Please try again.';
    return isNetworkFailure(error.message) ? OFFLINE_WORDS : keyChangeWords(error.message);
}

/* Where the catalogue build is, for search results and the sidebar to follow. */
const idleCatalogue = { phase: 'idle', pulled: 0, opened: 0, error: null } as const;
export function useCatalogueState(client: DriveClient = driveClient) {
    return useSyncExternalStore(
        client.subscribeCatalogue,
        () => client.catalogueState,
        () => idleCatalogue,
    );
}

/*
 * Search and Recent over one's own Drive and every family folder opened on this device
 * (lib/drive/everywhere.ts): a family folder's hits and rows merge in as its catalogue builds.
 */
export function searchEverywhere(
    query: string,
    limit: number,
    kindOf?: (node: DriveNode) => NodeKind | null,
) {
    return searchAcross(driveClient, spaces.entries(), query, limit, kindOf);
}
export function recentEverywhere(
    limit: number,
    keep?: (node: DriveNode) => boolean,
    fresher?: DriveNode[],
) {
    return recentAcrossSpaces(driveClient, spaces.entries(), limit, keep, fresher);
}
/* What others added to the family folders open on this device (`addedAcross`). */
export function addedByOthers(madeBy: (node: DriveNode) => string | null, limit: number) {
    return addedAcross(spaces.entries(), madeBy, limit);
}
/* Every catalogue's records judged again, one's own and each family folder's (`recheckAcross`). */
export function recheckAllIntegrity() {
    lookedAt.judgeAgain();
    return recheckAcross(driveClient, spaces.entries());
}
/* Which family folders search may read changed (a sync accepted, forked, or lost a key). */
export const familyFoldersChanged = spaces.changed;
/* Families whose folders are being opened for search and Recent (lib/families/spaces.ts openForSearch). */
const familiesOpening = new Set<string>();
export function familyFoldersOpening(groupId: string, opening: boolean) {
    if (opening) familiesOpening.add(groupId);
    else familiesOpening.delete(groupId);
    bumpCatalogues();
}
/* Whether search or Recent may still grow: an empty answer is then "not yet", not "no matches". */
export function searchBuilding() {
    return buildingAcross(driveClient, spaces.entries(), familiesOpening.size > 0);
}
/* What search couldn't get ready (`failedAcross`), and another try at it. */
export function searchFailures() {
    return failedAcross(driveClient, spaces.entries());
}
export function retrySearch(ownWorkspaceId: string) {
    for (const { workspaceId } of searchFailures()) {
        const at = workspaceId ?? ownWorkspaceId;
        // How it went is the catalogue's state to say.
        void clientFor(at)
            .buildCatalogue(at)
            .catch(() => {});
    }
}
/* The family folder a node is in, with its family's name; null for one's own Drive and shares. */
export function familySpaceOf(node: Pick<DriveNode, 'workspaceId'>) {
    return spaces.entries().find((entry) => entry.workspaceId === node.workspaceId) ?? null;
}
/*
 * What this device may do in the family folder a node is in, wherever the node is shown (Home,
 * search): its folder's write state, and whether a key change has yet to reach the folder it sits
 * in. Null for one's own Drive and shares (lib/drive/space-registry.ts familyAccess).
 */
export function familyAccessOf(node: Pick<DriveNode, 'id' | 'workspaceId' | 'parentId'>) {
    if (!spaces.has(node.workspaceId)) return null;
    let parent: DriveNode | undefined;
    try {
        // Root first, the node's parent last, as its family folder's catalogue knows them.
        const above = spaces.clientFor(node.workspaceId).ancestorsOf(node.id).at(-1);
        parent = node.parentId && above?.id === node.parentId ? above : undefined;
    } catch {
        // A family folder forgotten here: read-only, which familyAccess says without a parent.
    }
    return spaces.familyAccess(node, parent);
}
/* The folders above a node, top first, as words ("My files", or the family and its folder). */
export function placeOf(node: DriveNode) {
    const space = familySpaceOf(node);
    return pathOf(space?.client ?? driveClient, node, space);
}

/* Bumped whenever any catalogue (one's own, a family folder's) or the set of family folders changes. */
let cataloguesVersion = 0;
const versionWatchers = new Set<() => void>();
let unwire: (() => void) | null = null;
function bumpCatalogues() {
    cataloguesVersion++;
    for (const watcher of versionWatchers) watcher();
}
function wireCatalogues() {
    let perSpace: (() => void)[] = [];
    const rewire = () => {
        for (const stop of perSpace) stop();
        perSpace = spaces.entries().map((entry) => entry.client.subscribeCatalogue(bumpCatalogues));
    };
    rewire();
    const own = driveClient.subscribeCatalogue(bumpCatalogues);
    const registry = spaces.subscribe(() => {
        rewire();
        bumpCatalogues();
    });
    return () => {
        own();
        registry();
        for (const stop of perSpace) stop();
    };
}
function subscribeCatalogues(watcher: () => void) {
    versionWatchers.add(watcher);
    unwire ??= wireCatalogues();
    return () => {
        versionWatchers.delete(watcher);
        if (versionWatchers.size === 0) {
            unwire?.();
            unwire = null;
        }
    };
}
/* For a view that reads every catalogue (searchEverywhere, recentEverywhere): it renders again as any changes. */
export function useCataloguesVersion() {
    return useSyncExternalStore(
        subscribeCatalogues,
        () => cataloguesVersion,
        () => 0,
    );
}
