import { withAlbum } from '@hushos/drive/album';
import { THUMBNAIL_MAX_BYTES } from '@hushos/crypto/drive';
import { contentSize, type DriveNode } from '@hushos/drive/client';
import { plannedSize } from '@hushos/drive/transfers';
import type { QueryClient } from '@tanstack/react-query';
import { signedAs } from '@/lib/drive/checked';
import {
    clientFor,
    copyInto,
    fileNow,
    folderQueryOptions,
    invalidateFolders,
    refuseWrite,
} from '@/lib/drive/drive';
import { copyNames } from '@/lib/drive/free-name';
import { copyStart, memoryFileOf, queueCopy, SAVE_COPY_MAX_BYTES } from '@/lib/drive/save-copy';
import { openReader, readAll } from '@/lib/viewers/previews';

/*
 * Adding photos to a family's album (docs/photos-design.md 4.3). Each stays where it is, and the album gets
 * a file of its own: a family has its own keys, so one from another drive is read here, in the version
 * HushOS has now, encrypted again and uploaded, as any copy is; within one family folder the server
 * copies it. A copy opens with the original's own content key, so into an album that people outside the
 * family can open too it is encrypted again (docs/drive-design.md). Either way it counts in full, so what
 * it will use is worked out first and said.
 */

export type Adding = {
    /* What goes in: the photos, and what stands behind them (a Live Photo's video). */
    nodes: DriveNode[];
    /* How many photos those are. */
    count: number;
    /* What they will take of the family's space, as the server counts it. */
    bytes: number;
    /* Left out: already in the album, too large to encrypt again here, or not open on this device. */
    there: number;
    large: number;
    closed: number;
};

/* Where photos go: whose space, and whether somebody outside the family can open what is there. */
export type Into = { workspaceId: string; outside: boolean };
/* Whether the server can copy it, stored bytes and all; anything else is encrypted again here. */
const isNear = (node: DriveNode, into: Into) =>
    node.workspaceId === into.workspaceId && !into.outside;

/* `album`: null for one still to be made. `gone`: what went in already, which is said no more (`addToAlbum`). */
export async function whatToAdd(
    queryClient: QueryClient,
    photos: readonly DriveNode[],
    whole: (photos: readonly DriveNode[]) => DriveNode[],
    into: Into & { album: DriveNode | null },
    gone: ReadonlySet<string> = new Set(),
): Promise<Adding> {
    const adding: Adding = { nodes: [], count: 0, bytes: 0, there: 0, large: 0, closed: 0 };
    const isThere = into.album
        ? await thereAlready(queryClient, whole(photos), into.album)
        : () => false;
    for (const photo of photos) {
        // Each half by itself: an album may have a Live Photo's picture without its video.
        const left = whole([photo]).filter(({ id }) => !gone.has(id));
        const files = left.filter((file) => !isThere(file));
        const sizes = files.map(contentSize);
        if (!left.length) continue;
        if (!files.length) adding.there++;
        else if (sizes.includes(null)) adding.closed++;
        else if (files.some((file, at) => !isNear(file, into) && sizes[at]! > SAVE_COPY_MAX_BYTES))
            adding.large++;
        else {
            adding.nodes.push(...files);
            adding.count++;
            for (const file of files) adding.bytes += chargedFor(file, into);
        }
    }
    return adding;
}
/* Whether what goes in is still what was said: somebody may have added one of the photos meanwhile. */
export const sameAdding = (a: Adding, b: Adding) =>
    a.count === b.count &&
    a.bytes === b.bytes &&
    a.nodes.length === b.nodes.length &&
    a.nodes.every(({ id, currentVersion }, at) => {
        const other = b.nodes[at]!;
        return id === other.id && currentVersion?.id === other.currentVersion?.id;
    });
/*
 * About what files from this device will take: a preview is made as each goes up, so the largest there can
 * be is counted. Never less than what they do take.
 */
export const aboutStored = (files: readonly Pick<File, 'size'>[]) =>
    files.reduce((sum, { size }) => sum + plannedSize(size, THUMBNAIL_MAX_BYTES), 0);
/* A copy takes what the original does; one encrypted again what an upload of it will, its preview with it. */
const chargedFor = (node: DriveNode, into: Into) =>
    isNear(node, into)
        ? Number(node.currentVersion!.ciphertextSize)
        : plannedSize(contentSize(node)!, node.content?.thumbnailBytes ?? 0);

/*
 * Which of these the album has: that very file, one with the same stored bytes, or one with the same
 * fingerprint. A fingerprint counts only where this account sealed it: anyone who may write to the album
 * could have put another photo's on theirs.
 */
async function thereAlready(
    queryClient: QueryClient,
    photos: readonly DriveNode[],
    album: DriveNode,
) {
    const children = await inIt(queryClient, album);
    const files = children.filter(({ kind }) => kind === 'file');
    const stored = new Set(files.map(({ currentVersion }) => currentVersion?.objectId));
    const sizes = new Set(files.map(contentSize));
    const alike = photos.filter((photo) => sizes.has(contentSize(photo)));
    const those = new Set(alike.map(contentSize));
    const [here, there] = await Promise.all([
        fingerprints(alike),
        fingerprints(files.filter((file) => those.has(contentSize(file)))),
    ]);
    const known = new Set(there.values());
    return (photo: DriveNode) => {
        const fingerprint = here.get(photo.id);
        return (
            photo.parentId === album.id ||
            stored.has(photo.currentVersion?.objectId) ||
            (fingerprint !== undefined && known.has(fingerprint))
        );
    };
}
/* As the server has it now: others may be adding too. */
async function inIt(queryClient: QueryClient, album: DriveNode) {
    const options = folderQueryOptions(album.id, album.workspaceId);
    return (await queryClient.fetchQuery({ ...options, staleTime: 0 })).children;
}
async function fingerprints(files: readonly DriveNode[]) {
    const found = new Map<string, string>();
    for (const workspaceId of new Set(files.map((file) => file.workspaceId))) {
        const those = files.filter((file) => file.workspaceId === workspaceId);
        const said = await clientFor(workspaceId).openPhotos(those);
        for (const [at, photo] of said.entries())
            if (photo?.state === 'open' && photo.own && photo.details.fingerprint)
                found.set(those[at]!.id, photo.details.fingerprint);
    }
    return found;
}

/* Makes an album, empty, in a family's folder. */
export async function makeAlbum(queryClient: QueryClient, folder: DriveNode, name: string) {
    const refused = refuseWrite(folder);
    if (refused) throw new Error(refused);
    const client = clientFor(folder.workspaceId);
    // News from another device is on its way in: a new folder goes after it.
    await client.awaitFeed(folder.workspaceId);
    const [album] = await client.createFolderPath(folder, [name], { attributes: withAlbum() });
    await invalidateFolders(queryClient, folder.id);
    return album!;
}

/*
 * `gone`: what already went into it, which a second try after an error leaves out: nothing goes in twice, or
 * is counted twice. Returns whether anything of it still has to go up.
 */
export async function addToAlbum(
    queryClient: QueryClient,
    nodes: readonly DriveNode[],
    album: DriveNode,
    outside: boolean,
    gone: Set<string>,
    onProgress: (done: number) => void,
) {
    // A sign-out while this reads and encrypts means none of it is kept afterwards.
    const start = copyStart();
    const refused = refuseWrite(album);
    if (refused) throw new Error(refused);
    const left = nodes.filter(({ id }) => !gone.has(id));
    const into = { workspaceId: album.workspaceId, outside };
    const near = left.filter((node) => isNear(node, into));
    const far = left.filter((node) => !isNear(node, into));
    const went = (node: DriveNode) => {
        gone.add(node.id);
        onProgress(gone.size);
    };
    if (near.length) await copyInto(queryClient, near, album, (done) => went(near[done - 1]!));
    if (!far.length) return nodes.some((node) => !isNear(node, into));
    const children = await inIt(queryClient, album);
    const names = copyNames(
        far.map(({ name }) => name),
        children.map(({ name }) => name),
    );
    for (const [at, listed] of far.entries()) {
        const node = await fileNow(listed);
        const signAs = await signedAs(node);
        const reader = openReader(node, true);
        try {
            const { bytes, truncated } = await readAll(reader, SAVE_COPY_MAX_BYTES);
            if (truncated || bytes.byteLength !== contentSize(node))
                throw new Error(`“${node.name}” couldn’t be read whole.`);
            const name = names[at]!;
            await queueCopy(start, bytes, {
                file: await memoryFileOf(node, name, bytes),
                parent: album,
                name,
                origin: 'copy',
                signAs,
                attributes: node.metadata?.attributes,
                photo: (await clientFor(node.workspaceId).photoOf(node)) ?? undefined,
            });
        } finally {
            await reader.close();
        }
        went(listed);
    }
    return true;
}
