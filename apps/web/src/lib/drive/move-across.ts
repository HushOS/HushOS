import { contentSize, type DriveNode } from '@hushos/drive/client';
import type { QueryClient } from '@tanstack/react-query';
import { driveApi } from '@/lib/drive/drive-api';
import { attributesFor, coverOnceUp } from '@/lib/drive/album-cover';
import { checkedAhead, signedAs } from '@/lib/drive/checked';
import { halfway } from '@/lib/drive/halfway';
import {
    clientFor,
    driveOpenQueryOptions,
    fileNow,
    moveRefusal,
    folderQueryOptions,
    inShare,
    invalidateFolders,
    refuseWrite,
} from '@/lib/drive/drive';
import { copyNames, freeNames } from '@/lib/drive/free-name';
import { SHARE_STAYS } from '@/lib/drive/shared-folder';
import { familiesSyncQueryOptions } from '@/lib/families/families';
import { standing } from '@/lib/families/families-keys';
import { activeFamily, familiesQueryOptions } from '@/lib/families/families-shell';
import { copyStart, queueFileCopy, SAVE_COPY_MAX_BYTES } from '@/lib/drive/save-copy';
import { openArea } from '@/lib/families/spaces';
import { onAccountTransferEvent } from '@/lib/drive/transfers/account-events';

/*
 * Moving between a person's own files and their family's folders
 * (docs/families-shared-pool.md 3.8). Each is a workspace with keys of its
 * own, and the server copies only within one, so a move across them is done
 * here: each file is read whole and decrypted on this device, queued as an
 * upload under the destination's keys (the server never sees a byte of
 * plaintext). The upload names its source (`moveOf`), and the server deletes
 * the source in the transaction that completes it, or fails the move `stale` and
 * keeps the source if it changed: there is never a moment with both or neither.
 * Where both sides draw from one pool the copy is charged only what it adds, so
 * a full family can move files; across two (billing off, no live plan) it needs
 * the destination's room, as an upload does.
 *
 * What only a family's manager may move out, anyone in it may copy out instead: the
 * same walk, with nothing named and nothing deleted.
 *
 * Loaded with the move dialog only: it brings the families layer with it.
 */

/* Where a move can go: My files, and each folder of the person's family. */
export type MovePlace = {
    workspaceId: string;
    rootId: string;
    name: string;
    family: { groupId: string; name: string } | null;
};

/*
 * My files and the family's folders, each opened so the dialog can list it. A
 * folder whose keys this device couldn't open, or whose top folder isn't there
 * yet, is left out: nothing could be moved into it here.
 */
export async function movePlaces(queryClient: QueryClient, userId: string): Promise<MovePlace[]> {
    const mine = await queryClient.fetchQuery(driveOpenQueryOptions(userId));
    const places: MovePlace[] = [
        { workspaceId: mine.workspaceId, rootId: mine.root.id, name: 'My files', family: null },
    ];
    const family = activeFamily(await queryClient.fetchQuery(familiesQueryOptions(userId)));
    if (!family) return places;
    await queryClient.fetchQuery(familiesSyncQueryOptions(userId));
    for (const state of standing(family.id)?.areas ?? []) {
        if (!state.view.root || !state.opened) continue;
        try {
            const { root } = await openArea(userId, family.id, state);
            places.push({
                workspaceId: state.workspaceId,
                rootId: root.id,
                name: state.name ?? 'Family folder',
                family: { groupId: family.id, name: family.name },
            });
        } catch {
            /* Not openable on this device now: not offered. */
        }
    }
    return places;
}

/* Files are read whole into memory to be encrypted again, as a saved copy is. */
export const MOVE_MAX_BYTES = SAVE_COPY_MAX_BYTES;

/*
 * Moves `nodes` (all in one workspace) into `destination`, in another one:
 * folders are made there (they hold no bytes), each file is queued as an upload
 * of its re-encrypted copy, and a source folder goes once everything in it has
 * moved. Every file is checked for size before anything is made. Returns how
 * many files were queued.
 */
export const moveAcross = (
    queryClient: QueryClient,
    nodes: DriveNode[],
    destination: DriveNode,
    options: Options = {},
) => sendAcross(queryClient, nodes, destination, options, false);

/* The same as copies: whoever makes them wrote them, and they take their whole size where they go. */
export const copyAcross = (
    queryClient: QueryClient,
    nodes: DriveNode[],
    destination: DriveNode,
    options: Pick<Options, 'onProgress'> = {},
) => sendAcross(queryClient, nodes, destination, options, true);

type Options = {
    onProgress?: (done: number) => void;
    /* Told of the very tree that is about to go, before anything of it is made. Throws where it may not. */
    ahead?: (childrenOf: (folder: DriveNode) => Promise<DriveNode[]>) => Promise<void>;
    /*
     * Each folder moved with one of `nodes`, with the one made for it, once the move has gone through:
     * every file landed and the old folder is in the Trash. Never for one whose old folder stays, so
     * neither for a move that failed partway nor for one a reload finished (removeWhenMoved).
     */
    onMoved?: (folders: { from: DriveNode; to: DriveNode }[]) => void;
};

async function sendAcross(
    queryClient: QueryClient,
    picked: DriveNode[],
    destination: DriveNode,
    options: Options,
    copies: boolean,
) {
    // Asked here, not only of what the picker offered: an editor could trash the original in its
    // owner's drive once its copy stood here.
    if (inShare(destination) || picked.some(inShare)) throw new Error(SHARE_STAYS);
    // A sign-out while this reads and seals the bytes means none of it is kept afterwards.
    const start = copyStart();
    const into = clientFor(destination.workspaceId);
    const listing = await queryClient.fetchQuery(
        folderQueryOptions(destination.id, destination.workspaceId),
    );
    const taken = listing.children.map((child) => child.name);
    // A copy is of what is there now: a newer version may be too large where the one listed wasn't.
    const nodes: DriveNode[] = [];
    for (const node of picked) nodes.push(copies ? await fileNow(node) : node);
    const free = freeNames(taken);
    // Named as copies are everywhere, a Live Photo's two halves alike.
    const names = copies
        ? copyNames(
              nodes.map((node) => node.name),
              taken,
          )
        : null;
    let done = 0;
    const tick = () => {
        done += 1;
        options.onProgress?.(done);
    };

    // Again before each item: a family sync may have changed either end meanwhile.
    function refuse(node: DriveNode, parent: DriveNode) {
        const refused = copies ? refuseWrite(parent) : moveRefusal(node, parent);
        if (refused) throw new Error(refused);
    }

    async function moveFile(listed: DriveNode, parent: DriveNode, name: string) {
        const id = await queueFileCopy(start, listed, async () => {
            refuse(listed, parent);
            // A move is of the file as it was listed; a copy, of the file as it is.
            const node = copies ? await fileNow(listed) : listed;
            const version = node.currentVersion;
            if (!version)
                throw new Error(
                    `“${node.name}” has no content yet, so it can’t ${copies ? 'be copied' : 'move'}.`,
                );
            return {
                node,
                parent,
                name,
                // Signed as the person moving it, as a copy is: a family folder's writer
                // becomes the mover (docs/families-shared-pool.md 3.8).
                signAs: await signedAs(node, ahead.wait),
                ...(!copies && {
                    move: {
                        of: {
                            workspaceId: node.workspaceId,
                            nodeId: node.id,
                            versionId: version.id,
                            // As it was listed: renamed or moved since, it stays where it is.
                            ...(node.changeSeq !== null && { changeSeq: node.changeSeq }),
                        },
                    },
                }),
            };
        });
        tick();
        return id;
    }

    /* Returns the uploads queued for `node` and everything in it, and notes each folder made for one. */
    async function moveTree(
        node: DriveNode,
        parent: DriveNode,
        name: string,
        folders: { from: DriveNode; to: DriveNode }[],
    ): Promise<string[]> {
        if (node.kind === 'file') return [await moveFile(node, parent, name)];
        refuse(node, parent);
        const [made] = await into.createFolderPath(parent, [name], {
            signAs: (await signedAs(node, ahead.wait)).metadata,
            attributes: attributesFor(node),
        });
        folders.push({ from: node, to: made! });
        tick();
        const queued: string[] = [];
        for (const child of await ahead.children(node)) {
            const moved = await moveTree(child, made!, child.name, folders);
            if (child.kind === 'file') coverOnceUp(node, made!, child, moved[0]!);
            queued.push(...moved);
        }
        return queued;
    }

    // Who wrote it and every file's size first: a move that stops halfway for one of them leaves a mess.
    const ahead = await checkedAhead(nodes);
    // What may not go comes first: a file too large in a folder that stays stops nothing else.
    await options.ahead?.(ahead.children);
    for (const node of nodes) await refuseLarge(node, ahead.children, copies);
    try {
        for (const [at, node] of nodes.entries()) {
            const name = names?.[at] ?? free.next(node.name);
            const folders: { from: DriveNode; to: DriveNode }[] = [];
            if (copies || node.kind === 'file') {
                await moveTree(node, destination, name, folders);
                continue;
            }
            const landing = watchUploads();
            try {
                const queued = await moveTree(node, destination, name, folders);
                landing.allOf(queued, () =>
                    removeEmptied(queryClient, node, folders, () => options.onMoved?.(folders)),
                );
            } catch (error) {
                landing.stop();
                throw error;
            }
        }
    } catch (error) {
        throw halfway(error, done, ahead.items);
    } finally {
        await invalidateFolders(queryClient, destination.id);
    }
    return done;
}

async function refuseLarge(
    listed: DriveNode,
    childrenOf: (folder: DriveNode) => Promise<DriveNode[]>,
    copies: boolean,
): Promise<void> {
    if (listed.kind === 'file') {
        const node = copies ? await fileNow(listed) : listed;
        if (!node.currentVersion)
            throw new Error(
                `“${node.name}” has no content yet, so it can’t ${copies ? 'be copied' : 'move'}.`,
            );
        const size = contentSize(node);
        // No size: its version envelope didn't open here, so nothing can be read or moved.
        if (size === null)
            throw new Error(
                `“${node.name}” couldn’t be opened on this device, so it can’t ${copies ? 'be copied' : 'move'}.`,
            );
        if (size > MOVE_MAX_BYTES)
            throw new Error(
                `“${node.name}” is too large to ${copies ? 'copy' : 'move'} here. Download it, then upload it there.`,
            );
        return;
    }
    for (const child of await childrenOf(listed)) await refuseLarge(child, childrenOf, copies);
}

/*
 * A source folder goes to the Trash once every file queued from it has moved
 * and nothing is listed in it but folders that were made again (`moved`): one
 * that came in since was never moved, empty as it may be. Only to the Trash:
 * the listing leaves out what was trashed from inside it, and someone may add
 * a file between the look and the trash, so deleting it for good could take
 * files nobody moved. One whose move failed or was cancelled stays, with
 * whatever didn't move. Kept in this tab only: after a reload an emptied
 * folder stays.
 */
async function removeEmptied(
    queryClient: QueryClient,
    folder: DriveNode,
    moved: readonly { from: DriveNode }[],
    onMoved: () => void,
) {
    const again = new Set(moved.map(({ from }) => from.id));
    const client = clientFor(folder.workspaceId);
    const stack = [folder.id];
    while (stack.length) {
        const listing = await client.listFolder(stack.pop()!);
        for (const child of listing.children) {
            if (!again.has(child.id)) return;
            stack.push(child.id);
        }
    }
    await driveApi.trash(folder.workspaceId, folder.id);
    onMoved();
    await invalidateFolders(queryClient, folder.parentId);
}

/*
 * How the uploads of a move end, heard from before its first is queued: a large folder's first files are
 * through long before its last one is read. `then` runs once every one of them landed, and never where one
 * didn't. Until the move knows which are its own, how any upload ended is kept; after that, only theirs.
 */
function watchUploads() {
    const ended = new Map<string, boolean>();
    let ours: ReadonlySet<string> | null = null;
    let settle = () => {};
    const stop = onAccountTransferEvent(({ type, item }) => {
        const landed = type === 'done';
        if (!landed && type !== 'failed' && type !== 'cancelled' && type !== 'lost') return;
        if (ended.has(item.id) || ours?.has(item.id) === false) return;
        ended.set(item.id, landed);
        settle();
    });
    return {
        stop,
        allOf(queued: readonly string[], then: () => Promise<void>) {
            ours = new Set(queued);
            for (const id of ended.keys()) if (!ours.has(id)) ended.delete(id);
            settle = () => {
                const ends = queued.map((id) => ended.get(id));
                if (!ends.includes(false) && ends.includes(undefined)) return;
                stop();
                if (!ends.includes(false)) void then().catch(() => {});
            };
            settle();
        },
    };
}
