import type { DriveNode } from '@hushos/drive/client';
import { useQuery, type QueryClient } from '@tanstack/react-query';
import { useSyncExternalStore } from 'react';
import { sessionNow } from '@/lib/account/device-session';
import { authClient } from '@/lib/auth/auth-client';
import { isLeaving } from '@/lib/auth/auth-view';
import {
    clientFor,
    driveClient,
    driveKeys,
    groupOfSpace,
    invalidateFolders,
    nextName,
    refuseChange,
} from '@/lib/drive/drive';
import {
    createTakingIn,
    NO_ARRIVALS,
    type Arrivals,
    type AsideFile,
    type TakingInParts,
} from '@/lib/drive/taking-in';
import { capabilitiesQueryOptions } from '@/lib/families/families-shell';
import { readPhoto } from '@/lib/images/photo-value';

/*
 * What came through this person's links, taken into their folders while Drive is open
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
    if (state.unlockedUserId !== previous.unlockedUserId) takingIn.forget();
});

const EVERY_MS = 60_000;

function writable(workspaceId: string) {
    const own = workspaceId === driveClient.workspace?.workspaceId;
    // Undefined for a family folder that isn't open here: `clientFor` would answer with this account's own.
    if (!own && refuseChange(workspaceId) !== null) return false;
    // What was taken in before is known once the device's copy of the drive is whole.
    return clientFor(workspaceId).catalogueState.phase === 'ready';
}
const partsOf = (queryClient: QueryClient, stands: () => boolean): TakingInParts => ({
    stands,
    waiting: (after) => driveClient.waitingFiles(after),
    writable,
    async folder({ workspaceId, folderId }) {
        const { folder, children } = await clientFor(workspaceId).listFolder(folderId);
        return { folder, names: new Set(children.map(({ name }) => name)) };
    },
    openers: (folder) => clientFor(folder.workspaceId).whoCanOpen(folder),
    groupOf: groupOfSpace,
    prove: ({ file }) => driveClient.proveWaiting(file),
    takeIn: async (folder, files, audience) =>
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
        ),
    freeName: nextName,
    landed: (folder) => void invalidateFolders(queryClient, folder.id),
});

/* One tab at a time. `asked` by the person: it waits for its turn, where a round of its own is skipped. */
async function round(queryClient: QueryClient, asked: boolean) {
    const { addLinks } = await queryClient.fetchQuery(capabilitiesQueryOptions);
    if (!addLinks) return;
    const session = sessionNow();
    const parts = partsOf(queryClient, () => session() && !isLeaving());
    if (!navigator.locks) return takingIn.round(parts);
    await navigator.locks.request('taking-in', { ifAvailable: !asked }, async (lock) => {
        if (lock && parts.stands()) await takingIn.round(parts);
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
        void round(queryClient, false).catch(() => {});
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
export async function deleteAside(files: readonly AsideFile[]) {
    for (const one of files) {
        await clientFor(one.workspaceId).deleteWaiting(one.file);
        takingIn.gone([one]);
    }
}
/*
 * How many files wait, by the folder of their link, for what is said before something is deleted that
 * takes them with it: they can be opened by nobody else. Nothing while it isn't known.
 */
export function useWaiting(asked = true) {
    const capabilities = useQuery(capabilitiesQueryOptions);
    return useQuery({
        queryKey: [...driveKeys.all, 'waiting'],
        queryFn: () => driveClient.waitingCounts(),
        enabled: asked && capabilities.data?.addLinks === true,
        staleTime: 15_000,
        retry: 1,
    }).data;
}
export const waitingWords = (files: number, sent: string) =>
    `${files} ${files === 1 ? 'file' : 'files'} sent through ${sent} ${files === 1 ? 'isn’t' : 'aren’t'} added yet and ${files === 1 ? 'is' : 'are'} deleted too.`;

/* Of a folder: those for it, and those its links brought. */
export const asideIn = ({ aside }: Arrivals, folderId: string) =>
    aside.filter((one) => one.linkFolderId === folderId || one.folderId === folderId);
