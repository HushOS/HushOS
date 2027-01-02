import type { DriveNode } from '@hushos/drive/client';
import type { QueryClient } from '@tanstack/react-query';
import { useSyncExternalStore } from 'react';
import { sessionNow } from '@/lib/account/device-session';
import { authClient } from '@/lib/auth/auth-client';
import { isLeaving } from '@/lib/auth/auth-view';
import {
    clientFor,
    driveClient,
    spaceEntries,
    goneNow,
    groupOfSpace,
    invalidateFolders,
    nextName,
    onSpaceForgotten,
    onSpacesChanged,
    refusedIn,
} from '@/lib/drive/drive';
import { storageQueryOptions } from '@/lib/billing/queries';
import {
    createTakingIn,
    deleteEach,
    NO_ARRIVALS,
    unheard,
    type AsideFile,
    type TakingInParts,
} from '@/lib/drive/taking-in';
import { capabilitiesQueryOptions } from '@/lib/families/families-shell';
import { readPhoto } from '@/lib/images/photo-value';

/*
 * What came through links, taken into this person's folders and their families' while Drive is open
 * (lib/drive/taking-in.ts), by one tab at a time. Nothing where the server has no such links.
 */

let arrivals = NO_ARRIVALS;
const listeners = new Set<() => void>();
function subscribe(listener: () => void) {
    listeners.add(listener);
    return () => void listeners.delete(listener);
}
const takingIn = createTakingIn((now) => {
    arrivals = now;
    for (const listener of listeners) listener();
});
export const useArrivals = () =>
    useSyncExternalStore(
        subscribe,
        () => arrivals,
        () => NO_ARRIVALS,
    );
authClient.store.subscribe((state, previous) => {
    if (state.unlockedUserId === previous.unlockedUserId) return;
    takingIn.forget();
    kept.clear();
});

onSpaceForgotten((workspaceId) => takingIn.left(workspaceId));

const EVERY_MS = 60_000;

// A family folder that isn't open here refuses: `clientFor` would answer with this account's own drive.
export const useRefusedIn = (workspaceId: string) =>
    useSyncExternalStore(
        onSpacesChanged,
        () => refusedIn(workspaceId),
        () => null,
    );
// What was taken in before is known once the device's copy of the drive is whole.
const writable = (workspaceId: string) =>
    refusedIn(workspaceId) === null && clientFor(workspaceId).catalogueState.phase === 'ready';
const partsOf = (queryClient: QueryClient, stands: () => boolean): TakingInParts => ({
    stands,
    // Another family folder than one that may be changed here now is some other device's to see to.
    waiting: (after) => driveClient.waitingFiles(after, writable),
    writable,
    async folder({ workspaceId, folderId }) {
        const { folder, ancestors, children } = await clientFor(workspaceId).listFolder(folderId);
        return {
            folder,
            opens: [...ancestors, folder].every(({ openError }) => !openError),
            names: new Set(children.map(({ name }) => name)),
        };
    },
    openers: (folder) => clientFor(folder.workspaceId).whoCanOpen(folder),
    groupOf: groupOfSpace,
    decides: ({ workspaceId, madeById }) =>
        groupOfSpace(workspaceId) === null ||
        madeById === authClient.store.getState().unlockedUserId ||
        clientFor(workspaceId).manages(),
    prove: ({ file }) => driveClient.proveWaiting(file),
    takeIn: async (folder, files, audience, beforeSend) =>
        clientFor(folder.workspaceId).takeIn(
            folder,
            await Promise.all(
                files.map(async ({ file, name }) => ({
                    file: file.file,
                    name,
                    photo: await readPhoto({ name, type: file.opened.mime ?? '' }, null),
                })),
            ),
            audience,
            beforeSend,
        ),
    readBack: (workspaceId, files, beforeSend, again) =>
        clientFor(workspaceId).readBack(workspaceId, files, beforeSend, async (file, folderId) => {
            const at = await again(file, folderId);
            const type = file.sent.opened.mime ?? '';
            return at && { ...at, photo: await readPhoto({ name: at.name, type }, null) };
        }),
    freeName: nextName,
    landed: (folder) => void invalidateFolders(queryClient, folder.id),
});

/*
 * Keeps the list of each family folder's links that may be changed here (`tidyAddLinks`), every ten minutes.
 * What goes wrong with one is for the next time, or for another member's device.
 */
const LISTS_MS = 10 * 60_000;
const kept = new Map<string, number>();
async function keepLists(stands: () => boolean) {
    for (const { workspaceId } of spaceEntries()) {
        if (!stands()) return;
        if (!writable(workspaceId) || Date.now() - (kept.get(workspaceId) ?? 0) < LISTS_MS)
            continue;
        kept.set(workspaceId, Date.now());
        const client = clientFor(workspaceId);
        await client
            .tidyAddLinks(workspaceId, {
                gone: client.manages() ? () => goneNow(workspaceId) : undefined,
                beforeSend() {
                    if (!stands() || !writable(workspaceId))
                        throw new Error('This changed meanwhile.');
                },
            })
            .catch(unheard);
    }
}

/* One tab at a time. `asked` by the person: it waits for its turn, where a round of its own is skipped. */
async function round(queryClient: QueryClient, asked: boolean) {
    const session = sessionNow();
    const { addLinks } = await queryClient.fetchQuery(capabilitiesQueryOptions);
    if (!addLinks || !session()) return;
    const parts = partsOf(queryClient, () => session() && !isLeaving());
    const look = async () => {
        await takingIn.round(parts);
        await keepLists(parts.stands);
    };
    if (!navigator.locks) return look();
    await navigator.locks.request('taking-in', { ifAvailable: !asked }, async (lock) => {
        if (lock && parts.stands()) await look();
    });
}

/* Looks every minute and as the tab is shown, for as long as Drive is open. */
export function watchArrivals(queryClient: QueryClient) {
    let last = 0;
    const look = () => {
        if (document.visibilityState !== 'visible' || isLeaving()) return;
        if (driveClient.catalogueState.phase !== 'ready' || Date.now() - last < EVERY_MS) return;
        last = Date.now();
        // No answer: at the next look.
        void round(queryClient, false).catch(unheard);
    };
    const timer = window.setInterval(look, EVERY_MS / 10);
    document.addEventListener('visibilitychange', look);
    look();
    return () => {
        window.clearInterval(timer);
        document.removeEventListener('visibilitychange', look);
    };
}

/* What the person said of files that were set aside, and another go at once. */
export async function addAside(
    queryClient: QueryClient,
    files: readonly AsideFile[],
    folder?: Pick<DriveNode, 'id' | 'workspaceId'>,
) {
    if (folder) takingIn.choose(files, { workspaceId: folder.workspaceId, folderId: folder.id });
    else takingIn.agree(files);
    await round(queryClient, true);
}
export const deleteAside = (queryClient: QueryClient, files: readonly AsideFile[]) =>
    deleteEach(files, {
        stands: sessionNow(),
        refused: refusedIn,
        remove: (one, beforeSend) => clientFor(one.workspaceId).deleteWaiting(one.file, beforeSend),
        gone: (one) => {
            takingIn.gone([one]);
            // Its space is free again, and nothing in the feed says so.
            void queryClient.invalidateQueries({ queryKey: storageQueryOptions.queryKey });
        },
    });
