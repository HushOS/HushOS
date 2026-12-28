import { lastChanged, contentSize, type DriveNode } from '@hushos/drive/client';
import { copySignatureForms } from '@hushos/drive/trust';
import type { QueryClient } from '@tanstack/react-query';
import { authClient } from '@/lib/auth/auth-client';
import { deviceSession } from '@/lib/account/device-session';
import { attributesFor, coverOnceUp } from '@/lib/drive/album-cover';
import { signedAs } from '@/lib/drive/checked';
import { driveClient, fileNow, folderQueryOptions, invalidateFolders } from '@/lib/drive/drive';
import { freeNames } from '@/lib/drive/free-name';
import { openReader, readAll } from '@/lib/viewers/previews';
import { SignedOutError, type EnqueueInput, type MemoryFile } from '@hushos/drive/transfers';
import { forgetStashed, stashBytes } from '@/lib/drive/transfers/stash';
import { thumbnailBytes } from '@/lib/viewers/thumbnails';
import { transfers } from '@/lib/drive/transfers/transfers';

/*
 * "Save a copy to my Drive": what a person keeps of something shared with
 * them, by account or by link. A copy out of a share must never carry the
 * sharer's key, so this is a re-encryption: each file is read through the
 * share's key on this device and queued as an ordinary upload under the
 * person's own folder, fresh keys and all. Folders are walked and recreated.
 * Files are read whole first, so very large ones are refused rather than
 * held in memory. The bytes are also stashed, sealed, in the browser's private storage,
 * because a copy has no file on disk to ask for again after a reload.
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
 * refused is deleted. Throws SignedOutError when the session changed.
 */
export async function queueCopy(start: CopyStart, bytes: Uint8Array, input: EnqueueInput) {
    if (!start.account || !stillCurrent(start)) throw new SignedOutError();
    const account = start.account;
    const stash = await stashBytes(bytes, { account, current: () => stillCurrent(start) });
    if (!stillCurrent(start)) {
        if (stash) await forgetStashed(stash).catch(() => {});
        throw new SignedOutError();
    }
    try {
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
export async function memoryFileOf(
    node: DriveNode,
    name: string,
    bytes: Uint8Array<ArrayBuffer>,
): Promise<MemoryFile> {
    return {
        kind: 'memory',
        name,
        size: bytes.byteLength,
        type: node.metadata?.mime ?? '',
        lastModified: Date.parse(lastChanged(node)) || Date.now(),
        parts: [bytes],
        thumbnail: await thumbnailBytes(node),
    };
}

export async function saveCopy(
    queryClient: QueryClient,
    nodes: DriveNode[],
    destination: DriveNode,
    source: 'link' | 'drive',
    onProgress?: (done: number) => void,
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
        source === 'link' ? copySignatureForms(node, source) : signedAs(node);
    async function saveFile(listed: DriveNode, into: DriveNode, name: string, from?: DriveNode) {
        const node = source === 'drive' ? await fileNow(listed) : listed;
        const size = contentSize(node) ?? 0;
        if (size > SAVE_COPY_MAX_BYTES)
            throw new Error(`“${node.name}” is too large to copy here. Download it instead.`);
        const signAs = await formsOf(node);
        const reader = openReader(node, true);
        try {
            const { bytes } = await readAll(reader, SAVE_COPY_MAX_BYTES);
            const file = await memoryFileOf(node, name, bytes);
            // Sealed to the stash first: the upload moves the bytes to the worker, after which
            // this page no longer holds them.
            const upload = await queueCopy(start, bytes, {
                file,
                parent: into,
                name,
                origin: 'copy',
                signAs,
                // Its record's attributes come along, every key this client does not know included.
                attributes: node.metadata?.attributes,
                photo: (await driveClient.photoOf(node)) ?? undefined,
            });
            if (from) coverOnceUp(from, into, node, upload);
        } finally {
            await reader.close();
        }
        tick();
    }
    async function saveTree(node: DriveNode, into: DriveNode, name: string, from?: DriveNode) {
        if (node.kind === 'file') return saveFile(node, into, name, from);
        const [made] = await driveClient.createFolderPath(into, [name], {
            signAs: (await formsOf(node)).metadata,
            attributes: attributesFor(node),
        });
        tick();
        const children = await driveClient.listFolder(node.id);
        for (const child of children.children) await saveTree(child, made!, child.name, node);
    }
    try {
        for (const node of nodes) {
            const name = free.next(node.name);
            await saveTree(node, destination, name);
        }
    } finally {
        await invalidateFolders(queryClient, destination.id);
    }
    return done;
}
