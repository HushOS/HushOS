import { isAlbum } from '@hushos/drive/album';
import type { DriveNode } from '@hushos/drive/client';
import type { QueryClient } from '@tanstack/react-query';
import { askCollision, type CollisionDecision } from '@/lib/drive/transfers/collisions';
import { placeTakesWrites } from '@/lib/drive/queued-writes';
import {
    clientFor,
    folderQueryOptions,
    inShare,
    invalidateFolders,
    listFolderNow,
    nextName,
    refusedNow,
    refuseWrite,
    spaceEntries,
    waitsForKeyChange,
} from '@/lib/drive/drive';
import { freeNames } from '@/lib/drive/free-name';
import { readBeside } from '@/lib/drive/listing-cache';
import { passing } from '@hushos/drive/api';
import { nameKey } from '@hushos/drive/protocol';
import { authClient } from '@/lib/auth/auth-client';
import { deviceSession, sessionNow } from '@/lib/account/device-session';
import { holdPageWhile } from '@/lib/platform/leave-guard';
import type { Dropped } from '@/lib/drive/transfers/dropped-files';
import { addOnceReady, folderNow, NotYet, type HeldPlace } from '@/lib/drive/transfers/held-files';
import { sayWaiting } from '@/lib/drive/wait-notice';
import { sharedFolderNow, transfers } from '@/lib/drive/transfers/transfers';
import { markUpload } from '@/lib/drive/transfers/upload-marks';
import { makeSharedFolders } from '@/lib/drive/shared-folder';
import { DESTINATION_CHANGED, type EnqueueInput } from '@hushos/drive/transfers';
import { wellFormed } from '@hushos/crypto/drive';

/* A file on its way up, and the name it goes under. */
export type QueuedFile = { file: File; name: string };

/*
 * From dropped or picked files to queued uploads. A dropped folder merges into
 * what is already there: at every depth, a folder of the same name is reused and
 * only a missing one is made (empty ones too, when the drop says so). A file whose
 * name already exists in its destination, at any depth, waits for the person to
 * choose: replace (that file's next version), keep both under another name, or
 * skip. Files with free names start at once. `still` is asked right before they do, and throws where they may
 * not after all.
 */
export async function enqueueDropped(
    queryClient: QueryClient,
    folder: DriveNode,
    dropped: Dropped,
    knownChildren: DriveNode[],
    still?: () => Promise<void>,
) {
    markUpload('upload:picked');
    // Names as the platform gives them may hold a lone surrogate (a Windows file's): each one
    // well formed first, so it lands with U+FFFD in its place, and matches what is already there.
    const files = dropped.files.map((entry) => ({
        ...entry,
        name: wellFormed(entry.file.name),
        path: entry.path.map(wellFormed),
    }));
    const droppedFolders = dropped.folders.map((path) => path.map(wellFormed));
    // A sign-out while folders are made or a collision is asked about queues none of this.
    const from = { generation: deviceSession.generation() };
    // A family folder that may not be written now takes nothing. One a key change has not reached
    // yet (docs/groups-server.md 8) takes files, which wait in the queue until it has; folders the
    // drop makes there wait here first, since a new folder is wrapped under its parent's key.
    const needsFolders = droppedFolders.length > 0 || files.some((entry) => entry.path.length);
    if (needsFolders) folder = await untilWritable(queryClient, folder);
    else refuseUnlessWaiting(folder);
    // What each destination already holds: a folder made by this drop is empty, and any other is
    // listed once when first needed, by the server now: a folder of the dropped name on screen may
    // have moved since, to somewhere shared with other people, and its files would follow it there.
    // With no folder to find, the top folder's is known; an album's names are read afresh all the same,
    // since nobody is asked about one that is taken.
    const listings = new Map<string, DriveNode[]>(
        needsFolders || isAlbum(folder) ? [] : [[folder.id, knownChildren]],
    );
    const madeHere = new Set<string>();
    const childrenOf = async (parent: DriveNode) => {
        if (madeHere.has(parent.id)) return [];
        let children = listings.get(parent.id);
        if (!children) {
            const ask = () => listFolderNow(parent.id, parent.workspaceId);
            const listing = await ask().catch((error: unknown) => {
                // Asked once more where it had no answer, as every listing is.
                if (!passing(error)) throw error;
                return ask();
            });
            if (
                listing.folder.id !== parent.id ||
                listing.folder.workspaceId !== parent.workspaceId
            )
                throw new Error(DESTINATION_CHANGED);
            children = listing.children.filter((child) => child.parentId === parent.id);
            listings.set(parent.id, children);
        }
        return children;
    };
    // Every folder the drop needs, each prefix included, parents before children.
    const paths = new Set<string>();
    for (const path of [...files.map((entry) => entry.path), ...droppedFolders])
        for (let depth = 1; depth <= path.length; depth++)
            paths.add(path.slice(0, depth).join('/'));
    const ordered = [...paths].sort((a, b) => a.split('/').length - b.split('/').length);
    const parents = new Map<string, DriveNode>([['', folder]]);
    let createdAny = false;
    for (const key of ordered) {
        const segments = key.split('/');
        const parent = parents.get(segments.slice(0, -1).join('/')) ?? folder;
        const name = segments.at(-1)!;
        const same = (await childrenOf(parent)).find(
            (child) => child.kind === 'folder' && child.name === name,
        );
        if (same) {
            // A folder already there may be one a key change has not reached yet: its files wait
            // in the queue, and folders made inside it wait here.
            const deeper = ordered.some((other) => other.startsWith(`${key}/`));
            parents.set(key, deeper ? await untilWritable(queryClient, same) : same);
            if (!deeper) refuseUnlessWaiting(same);
            continue;
        }
        // Queued work: news from another device, or a key change of this tab's, is waited for.
        await placeTakesWrites(parent.workspaceId);
        const [created] = await makeFolders(parent, [name]);
        madeHere.add(created!.id);
        parents.set(key, created!);
        createdAny = true;
    }
    if (createdAny) await invalidateFolders(queryClient, folder.id);
    // Names match whatever their case or spelling, as the phones and the "keep both" names already do:
    // "notes.txt" arriving where "Notes.txt" lives is the same file, so it asks.
    const existing = new Map<string, Map<string, DriveNode>>();
    for (const parent of new Set(files.map((entry) => parents.get(entry.path.join('/')) ?? folder)))
        existing.set(
            parent.id,
            new Map(
                (await childrenOf(parent))
                    .filter((child) => child.kind === 'file')
                    .map((child) => [nameKey(child.name), child]),
            ),
        );
    // Names claimed by this drop so far, per folder, so neither a second file of the same name
    // nor a "keep both" name can land on one already given out.
    const claimed = new Map<string, { taken: Set<string>; free: ReturnType<typeof freeNames> }>();
    const namesIn = (parent: DriveNode) => {
        let names = claimed.get(parent.id);
        if (!names) {
            const taken = new Set(existing.get(parent.id)?.keys() ?? []);
            names = { taken, free: freeNames(taken) };
            claimed.set(parent.id, names);
        }
        return names;
    };
    const free: (EnqueueInput & QueuedFile)[] = [];
    const collisions: {
        input: EnqueueInput & QueuedFile;
        replaces: DriveNode;
    }[] = [];
    for (const entry of files) {
        const parent = parents.get(entry.path.join('/')) ?? folder;
        const input = { file: entry.file, parent, handle: entry.handle, name: entry.name };
        const replaces = existing.get(parent.id)?.get(nameKey(entry.name));
        // Into an album a photo only ever goes as a new file, wherever it is added from: the one of its
        // name may be open to people the album isn't, and phones count from IMG_0001 again and again.
        if (replaces && !isAlbum(parent)) {
            collisions.push({ input, replaces });
            continue;
        }
        // Two same-named files with nothing in the folder to clash with (dragged from a search
        // window, say) land as "name" and "name (2)", as on the phones.
        const { taken, free: names } = namesIn(parent);
        const name = names.next(entry.name);
        taken.add(name);
        free.push({ ...input, name });
    }
    const queued: QueuedFile[] = [];
    const enqueue = (inputs: (EnqueueInput & QueuedFile)[]) => {
        transfers.enqueue(inputs, from);
        for (const { file, name } of inputs) queued.push({ file, name });
    };
    await still?.();
    enqueue(free);
    // A file in someone else's drive may be this person's only to view, in a folder they may add to.
    const viewOnly = new Set<DriveNode>();
    for (const parent of new Set(collisions.map(({ input }) => input.parent))) {
        if (!inShare(parent)) continue;
        const { roles } = await sharedFolderNow({
            workspaceId: parent.workspaceId,
            folderId: parent.id,
        });
        for (const { input, replaces } of collisions)
            if (input.parent === parent && !roles.editor(replaces)) viewOnly.add(replaces);
    }
    // "Do the same for the others": Replace leaves out those that can't be, which are asked about.
    let standing = null as CollisionDecision | null;
    let besideStanding = null as CollisionDecision | null;
    for (const [index, { input, replaces }] of collisions.entries()) {
        const { taken, free: names } = namesIn(input.parent);
        const replaceable = !viewOnly.has(replaces);
        const settled: CollisionDecision | null =
            replaceable || standing?.action !== 'replace' ? standing : besideStanding;
        const decision: CollisionDecision =
            settled ??
            (await askCollision({
                fileName: input.name,
                folderName: input.parent.name,
                suggested: nextName(input.name, taken),
                taken,
                remaining: collisions
                    .slice(index + 1)
                    .filter((other) => !standing || viewOnly.has(other.replaces)).length,
                replaceable,
            }));
        if (decision.all && !settled) {
            if (standing) besideStanding = decision;
            else standing = decision;
        }
        if (decision.action === 'skip') continue;
        if (decision.action === 'replace') {
            // A new version goes under the file's own key: one a key change has not reached
            // waits in the queue too.
            refuseUnlessWaiting(replaces);
            enqueue([{ ...input, replaces }]);
            continue;
        }
        // A standing "keep both" names each later file itself; a chosen name applies once.
        const name = decision.all ? names.next(input.name) : decision.name;
        names.hold(name);
        taken.add(name);
        enqueue([{ ...input, name }]);
    }
    return queued;
}

/*
 * The same for files given to a folder whose page still waits for it (held-files.ts): into that
 * folder, once a check made now says they may go there. Until they are in the queue, or let go of,
 * leaving the page asks first: nothing else has them.
 */
export function enqueueOnceReady(
    queryClient: QueryClient,
    place: HeldPlace,
    gathered: Promise<Dropped>,
) {
    const holds = sessionNow();
    const release = holdPageWhile(holds);
    return addOnceReady(gathered, {
        holds,
        // A sign-out heard from another tab shuts the session before anything here locks.
        onSession: (listener) => {
            const stops = [
                authClient.store.subscribe(listener),
                deviceSession.onSignedOut(listener),
            ];
            return () => stops.forEach((stop) => stop());
        },
        // The words of every other write that waits for its place to catch up.
        say: () => sayWaiting(''),
        look: (wanted) =>
            folderNow(
                place,
                {
                    spaceOf: (folderId) =>
                        spaceEntries().find(({ client }) => client.knows(folderId))?.workspaceId ??
                        null,
                    refusedNow,
                    list: async (folderId, workspaceId) => {
                        if (!clientFor(workspaceId).drawnWorkspace) throw new NotYet();
                        return listFolderNow(folderId, workspaceId);
                    },
                    inShare,
                    sharedNow: async ({ workspaceId, id }) => {
                        const at = { workspaceId, folderId: id };
                        return readBeside(id, async () => {
                            return (await sharedFolderNow(at, { fresh: true })).listing;
                        });
                    },
                    refuseWrite,
                    waitsForKeyChange,
                },
                wanted,
            ),
        add: ({ folder, children }, dropped) =>
            enqueueDropped(queryClient, folder, dropped, children),
    }).finally(release);
}

/* A refusal that is not only a key change on its way (which the queue waits out) stops the drop. */
function refuseUnlessWaiting(target: DriveNode) {
    const refused = refuseWrite(target);
    if (refused && !waitsForKeyChange(target)) throw new Error(refused);
}

const KEY_CHANGE_RECHECK_MS = 5_000;
/* How long a drop's new folders wait for a key change before the drop gives up and says so. */
const KEY_CHANGE_GIVE_UP_MS = 10 * 60_000;
/* Folders made in one that may be written (untilWritable): in someone else's drive, by its own rules. */
export function makeFolders(parent: DriveNode, names: string[]) {
    const make = (into: DriveNode) => clientFor(into.workspaceId).createFolderPath(into, names);
    return inShare(parent)
        ? makeSharedFolders(parent, make, async () => (await lookAgain(parent)).parent)
        : make(parent);
}
const lookAgain = (folder: DriveNode) =>
    sharedFolderNow({ workspaceId: folder.workspaceId, folderId: folder.id }, { fresh: true });

/*
 * `folder` once a family folder's key change has reached it (its key epoch at
 * the walk's target, read afresh) or the walk is over: what a new folder needs
 * before it is wrapped under its key. Any other refusal stops at once. One in someone else's drive
 * is looked up as it is now, and refused there when this person may no longer add to it.
 */
export async function untilWritable(queryClient: QueryClient, folder: DriveNode) {
    if (inShare(folder))
        return (await sharedFolderNow({ workspaceId: folder.workspaceId, folderId: folder.id }))
            .parent;
    let current = folder;
    const giveUpAt = Date.now() + KEY_CHANGE_GIVE_UP_MS;
    for (;;) {
        const refused = refuseWrite(current);
        if (!refused) return current;
        if (!waitsForKeyChange(current)) throw new Error(refused);
        if (Date.now() > giveUpAt)
            throw new Error(
                'This folder is being updated, so its folders weren’t made. Try again later.',
            );
        await new Promise((resolve) => setTimeout(resolve, KEY_CHANGE_RECHECK_MS));
        // The parent's listing names the folder with its key epoch as it is now.
        const fresh = await queryClient.fetchQuery({
            ...folderQueryOptions(current.id, current.workspaceId),
            staleTime: 0,
        });
        // Only this folder, in its workspace, is waited for: a listing naming another is no answer.
        if (fresh.folder.id !== current.id || fresh.folder.workspaceId !== current.workspaceId)
            throw new Error(DESTINATION_CHANGED);
        current = fresh.folder;
    }
}
