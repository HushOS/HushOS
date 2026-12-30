import { lastChanged, contentSize, type DriveNode } from '@hushos/drive/client';
import { copySignatureForms } from '@hushos/drive/trust';
import type { QueryClient } from '@tanstack/react-query';
import { authClient } from '@/lib/auth/auth-client';
import { deviceSession } from '@/lib/account/device-session';
import { attributesFor, coverOnceUp } from '@/lib/drive/album-cover';
import { checkedAhead, signedAs } from '@/lib/drive/checked';
import { halfway } from '@/lib/drive/halfway';
import {
    clientFor,
    driveClient,
    fileNow,
    folderQueryOptions,
    invalidateFolders,
    trashedNow,
} from '@/lib/drive/drive';
import { freeNames } from '@/lib/drive/free-name';
import { openReader, readAll } from '@/lib/viewers/previews';
import { SignedOutError, type EnqueueInput, type MemoryFile } from '@hushos/drive/transfers';
import { forgetStashed, stashBytes } from '@/lib/drive/transfers/stash';
import { thumbnailBytes } from '@/lib/viewers/thumbnails';
import { transfers } from '@/lib/drive/transfers/transfers';
import { orStopped } from '@/lib/platform/or-stopped';

/*
 * "Save a copy to my Drive": what a person keeps of something shared with
 * them, by account or by link. A copy out of a share must never carry the
 * sharer's key, so this is a re-encryption: each file is read through the
 * share's key on this device and queued as an ordinary upload under the
 * person's own folder, fresh keys and all. Folders are walked and recreated.
 * Files are read whole first, so very large ones are refused rather than
 * held in memory, and only so many at once (@hushos/drive/copy-room). The bytes
 * are also stashed, sealed, in the browser's private storage, because a copy has
 * no file on disk to ask for again after a reload.
 *
 * Each copy is signed by where it came from (docs/integrity-design.md, "Saved
 * copies"): from a link, the saved statements, files and folders alike; from
 * a share or one's own drive, the ordinary ones for what verified and the
 * re-sealed ones for anything else, so a copy of an Unverified item keeps
 * its warning and a copy of a verified one carries none. That is checked anew
 * as each is copied, and one whose check can't run now isn't copied: asking
 * again is cheap, and re-sealed it would keep the mark for good.
 */

export const SAVE_COPY_MAX_BYTES = 256 * 1024 * 1024;

/*
 * What a copy or a move took when it began: the session's generation and the account that
 * was unlocked. Its bytes are that account's; they are stashed only for it and queued only
 * while it is still the same session. Someone signing out and another (or the same) person
 * signing in while the bytes were read leaves nothing behind.
 */
export type CopyStart = { generation: number; account: string | null };
export function copyStart(): CopyStart {
    return {
        generation: deviceSession.generation(),
        account: authClient.store.getState().unlockedUserId,
    };
}
const stillCurrent = (start: CopyStart) =>
    deviceSession.open() &&
    deviceSession.generation() === start.generation &&
    authClient.store.getState().unlockedUserId === start.account;

/*
 * Stashes a copy's bytes, sealed for the account it began for, and queues it. Checked before
 * the stash, during it (stash.ts), and after; a stash already written for a copy that is then
 * refused is deleted. Throws SignedOutError when the session changed. `still` is the last question
 * before it is queued, and throws where it may not be after all. `stop`: as in queueFileCopy.
 */
export async function queueCopy(
    start: CopyStart,
    bytes: Uint8Array,
    input: EnqueueInput,
    still?: () => Promise<unknown>,
    stop?: AbortSignal,
) {
    if (!start.account || !stillCurrent(start)) throw new SignedOutError();
    const account = start.account;
    const stash = await stashBytes(bytes, { account, current: () => stillCurrent(start), stop });
    try {
        stop?.throwIfAborted();
        if (still) await orStopped(still(), stop);
        if (!stillCurrent(start)) throw new SignedOutError();
        return transfers.enqueue([{ ...input, stash: stash ?? undefined }], start)[0]!;
    } catch (error) {
        if (stash) await forgetStashed(stash).catch(() => {});
        throw error;
    }
}

/*
 * A file's bytes as they go up again: from memory, never a Blob the browser could page to disk, with the
 * source's own thumbnail, so nothing renders one from the plaintext.
 */
function memoryFileOf(
    node: DriveNode,
    name: string,
    bytes: Uint8Array<ArrayBuffer>,
    thumbnail: MemoryFile['thumbnail'],
): MemoryFile {
    return {
        kind: 'memory',
        name,
        size: bytes.byteLength,
        type: node.metadata?.mime ?? '',
        lastModified: Date.parse(lastChanged(node)) || Date.now(),
        parts: [bytes],
        thumbnail,
    };
}

/* What a file will take of the room for copies; one whose size isn't known, as much as is ever read. */
const roomOf = (node: DriveNode) => contentSize(node) ?? SAVE_COPY_MAX_BYTES;
export type FileCopy = Pick<EnqueueInput, 'parent' | 'signAs' | 'move'> & {
    node: DriveNode;
    name: string;
    /* Asked again once the file is read, which may take minutes too: throws where it may not go after all. */
    still?: () => Promise<unknown>;
};
/*
 * One file, read whole, encrypted again under the destination's keys and queued: what every copy and move
 * out of a space goes through. It is read once there is room for it beside those still going up
 * (@hushos/drive/copy-room), which may take minutes, so `resolve` says only then what is copied and
 * whether it still may be; and again after another wait, where the file is larger by then than it was
 * listed. Its record's attributes come along, every key this client doesn't know included. `stop`: nobody wants
 * it any more. Whatever this waits for ends then, its room is free for others, and nothing is queued.
 */
export async function queueFileCopy(
    start: CopyStart,
    listed: DriveNode,
    resolve: () => Promise<FileCopy>,
    stop?: AbortSignal,
) {
    const room = await transfers.roomForCopy(roomOf(listed), () => stillCurrent(start), stop);
    async function resolved() {
        const copy = await orStopped(resolve(), stop);
        // Its bytes can still be read there, and would be a file again somewhere else.
        if (trashedNow(copy.node)) throw new Error(`“${copy.node.name}” is no longer there.`);
        if (roomOf(copy.node) > SAVE_COPY_MAX_BYTES)
            throw new Error(`“${copy.node.name}” is too large to copy here. Download it instead.`);
        return copy;
    }
    try {
        let copy = await resolved();
        while (await room.fit(roomOf(copy.node))) copy = await resolved();
        const { node, name, still, ...into } = copy;
        const size = contentSize(node);
        const reader = openReader(node, true);
        try {
            const { bytes, truncated } = await orStopped(
                readAll(reader, SAVE_COPY_MAX_BYTES),
                stop,
            );
            // Part of a file must never stand for it, least of all in place of a moved one.
            if (truncated || (size !== null && bytes.byteLength !== size))
                throw new Error(`“${node.name}” couldn’t be read whole.`);
            // Both asked for before anything takes the bytes along: one that is stopped meanwhile leaves them nowhere.
            const thumbnail = await orStopped(thumbnailBytes(node), stop);
            const photo = await orStopped(clientFor(node.workspaceId).photoOf(node), stop);
            // Sealed to the stash first: the upload moves the bytes to the worker, after which this
            // page no longer holds them, and a reload goes on from there.
            const input: EnqueueInput = {
                ...into,
                file: memoryFileOf(node, name, bytes, thumbnail),
                name,
                origin: 'copy',
                attributes: node.metadata?.attributes,
                photo: photo ?? undefined,
                room,
            };
            return await queueCopy(start, bytes, input, still, stop);
        } finally {
            // It ends the reading at once, and is itself over only once the server answered.
            const closed = reader.close();
            if (stop?.aborted) closed.catch(() => {});
            else await closed;
        }
    } finally {
        // Let go of already where it was queued (EnqueueInput.room): the upload's bytes count from then on.
        room.release();
    }
}

export async function saveCopy(
    queryClient: QueryClient,
    nodes: DriveNode[],
    destination: DriveNode,
    source: 'link' | 'drive',
    onProgress?: (done: number) => void,
    /* As in queueFileCopy; no folder is made after it either. */
    stop?: AbortSignal,
) {
    // A sign-out while this reads and seals the bytes means none of it is kept afterwards.
    const start = copyStart();
    const listing = await queryClient.fetchQuery(folderQueryOptions(destination.id));
    const free = freeNames(listing.children.map((child) => child.name));
    let done = 0;
    const tick = () => {
        done += 1;
        onProgress?.(done);
    };
    // From a link everything is signed as saved from it, whatever it checks as.
    const formsOf = (node: DriveNode) =>
        source === 'link' ? copySignatureForms(node, source) : signedAs(node, ahead?.wait);
    async function saveFile(listed: DriveNode, into: DriveNode, name: string, from?: DriveNode) {
        const resolve = async () => {
            const node = source === 'drive' ? await fileNow(listed) : listed;
            return { node, parent: into, name, signAs: await formsOf(node) };
        };
        const upload = await queueFileCopy(start, listed, resolve, stop);
        if (from) coverOnceUp(from, into, listed, upload);
        tick();
    }
    async function saveTree(node: DriveNode, into: DriveNode, name: string, from?: DriveNode) {
        if (node.kind === 'file') return saveFile(node, into, name, from);
        const [made] = await driveClient.createFolderPath(into, [name], {
            signAs: (await formsOf(node)).metadata,
            attributes: attributesFor(node),
            // The last thing before it is sent.
            onMinted: () => stop?.throwIfAborted(),
        });
        tick();
        const children = ahead
            ? await ahead.children(node)
            : (await driveClient.listFolder(node.id)).children;
        for (const child of children) await saveTree(child, made!, child.name, node);
    }
    const rows: DriveNode[] = [];
    for (const node of nodes) rows.push(source === 'drive' ? await fileNow(node) : node);
    const ahead =
        source === 'drive' ? await checkedAhead(rows, () => stop?.throwIfAborted()) : null;
    try {
        // Checked, and none made yet: whoever stopped it meanwhile ends it here.
        onProgress?.(0);
        for (const node of rows) {
            const name = free.next(node.name);
            await saveTree(node, destination, name);
        }
    } catch (error) {
        throw ahead ? halfway(error, done, ahead.items) : error;
    } finally {
        await invalidateFolders(queryClient, destination.id);
    }
    return done;
}
