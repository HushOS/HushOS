import { withAlbum } from '@hushos/drive/album';
import { THUMBNAIL_MAX_BYTES } from '@hushos/crypto/drive';
import { contentSize, type DriveNode } from '@hushos/drive/client';
import { plannedSize } from '@hushos/drive/transfers';
import type { QueryClient } from '@tanstack/react-query';
import { checkedAhead, signedAs } from '@/lib/drive/checked';
import {
    clientFor,
    copyInto,
    fileNow,
    folderQueryOptions,
    invalidateFolders,
    refuseWrite,
    trashedNow,
} from '@/lib/drive/drive';
import { copyNames } from '@/lib/drive/free-name';
import { notCancelled, type RoomWait } from '@hushos/drive/making-room';
import { copyStart, queueFileCopy, SAVE_COPY_MAX_BYTES } from '@/lib/drive/save-copy';

/*
 * Adding photos to a family's album (docs/photos-design.md 4.3). Each stays where it is, and the album gets
 * a file of its own. Within one space the server copies it, whoever can open the album: the copy points at
 * the same stored file (docs/drive-design.md, Copy within a workspace). A family has its own keys, so one
 * from another space is read here, encrypted again and uploaded, as any copy is. Either way it counts in
 * full, so what goes in, and what that takes, is worked out first and said; and then that goes in and
 * nothing else, or it is said again.
 */

export type Adding = {
    /* What goes in: the photos, and what stands behind them (a Live Photo's video). */
    nodes: DriveNode[];
    /* Each photo's own of them, by id. */
    photos: string[][];
    /* How many photos those are. */
    count: number;
    /* What they will take of the family's space, as the server counts it. */
    bytes: number;
    /* Left out: already in the album, too large to encrypt again here, or not open on this device. */
    there: number;
    /* The same photo as another of them, which goes in for both. */
    twice: number;
    large: number;
    closed: number;
    /* Every file that was looked at, by its version now; those that are gone are not in it. */
    versions: Versions;
    /* Whether any has another version than the person has seen, or is gone. */
    changed: boolean;
};
export type Versions = ReadonlyMap<string, string | undefined>;
export const versionsOf = (files: readonly DriveNode[]): Versions =>
    new Map(files.map(({ id, currentVersion }) => [id, currentVersion?.id]));

/* Whether the server can copy it, stored bytes and all; anything else is encrypted again here. */
const isNear = (node: DriveNode, into: Into) => node.workspaceId === into.workspaceId;
type Into = Pick<DriveNode, 'workspaceId'>;
/* What went into the album already, by its id: in the version that went, whatever it holds by now. */
export type Gone = ReadonlyMap<string, DriveNode>;

/*
 * The file as it is now: a row picked a while ago may be of a version that somebody has replaced since, in
 * this tab, which the server is asked about, or elsewhere, which the feed has said. Null once it is gone,
 * itself or with a folder above it.
 */
async function rowNow(node: DriveNode): Promise<DriveNode | null> {
    const row = clientFor(node.workspaceId).catalogued(node.id);
    return row && !trashedNow(row) ? fileNow(row) : null;
}
const rowsNow = async (nodes: readonly DriveNode[]) =>
    (await Promise.all(nodes.map(rowNow))).filter((node) => node !== null);

/*
 * A question about each file, asked of the server at most every few seconds: files the server copies go
 * within moments of each other, and one that waited its turn for longer is asked about anew. `ask` throws
 * where the answer stops everything.
 */
const LATELY_MS = 2_000;
export function lately(ask: () => Promise<void>) {
    let asked = -Infinity;
    return async () => {
        const now = performance.now();
        if (now - asked < LATELY_MS) return;
        await ask();
        asked = now;
    };
}

export const ADDING_CHANGED = 'What goes in has changed.';
/* What was said of a photo no longer holds: it has another version now, or is gone. It didn't go in. */
export class AddingChanged extends Error {
    override name = 'AddingChanged';
    constructor() {
        super(ADDING_CHANGED);
    }
}
/* The very version that was said, by its row now, whose name and details may have changed since. */
async function asSaid(said: DriveNode) {
    const now = await rowNow(said);
    if (now?.currentVersion?.id !== said.currentVersion?.id) throw new AddingChanged();
    return now!;
}

/*
 * `into`: the album's space, and the album, null for one still to be made. `gone`: what went in already,
 * which is said no more (`addToAlbum`). `known`: the files in the versions the person has seen, as picked or
 * as last said, so that another one is never said as if it were theirs.
 */
export async function whatToAdd(
    queryClient: QueryClient,
    picked: readonly DriveNode[],
    whole: (photos: readonly DriveNode[]) => DriveNode[],
    into: Into & { album: DriveNode | null },
    known: Versions,
    gone: Gone = new Map(),
): Promise<Adding> {
    // Each half by itself: an album may have a Live Photo's picture without its video.
    const halves = await Promise.all(
        picked.map(async (photo) => {
            const files = await rowsNow(whole([photo]));
            // A photo that is gone leaves no video or RAW behind to go in for it.
            return files.some(({ id }) => id === photo.id) ? files : [];
        }),
    );
    const versions = versionsOf(halves.flat());
    const looked = new Set([...known.keys(), ...versions.keys()]);
    const changed = [...looked].some((id) => !gone.has(id) && known.get(id) !== versions.get(id));
    const none = { count: 0, bytes: 0, there: 0, twice: 0, large: 0, closed: 0 };
    const adding: Adding = { nodes: [], photos: [], ...none, versions, changed };
    const inside = into.album ? await inIt(queryClient, into.album) : [];
    const went = [...gone.values()];
    const those = await sameFiles(
        halves.flat().filter(({ id }) => !gone.has(id)),
        inside,
        went,
    );
    const isThere = (file: DriveNode) =>
        (into.album !== null && file.parentId === into.album.id) || those.has('there', file);
    those.add('there', inside);
    // What went in at an earlier try may not be listed there yet.
    those.add('picked', went);
    for (const all of halves) {
        const left = all.filter(({ id }) => !gone.has(id));
        const missing = left.filter((file) => !isThere(file));
        const files = missing.filter((file) => !those.has('picked', file));
        const sizes = files.map(contentSize);
        if (!left.length) continue;
        if (!missing.length) adding.there++;
        else if (!files.length) adding.twice++;
        else if (sizes.includes(null)) adding.closed++;
        else if (files.some((file, at) => !isNear(file, into) && sizes[at]! > SAVE_COPY_MAX_BYTES))
            adding.large++;
        else {
            adding.nodes.push(...files);
            adding.photos.push(files.map(({ id }) => id));
            those.add('picked', files);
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
 * Tells which of `asked` are the same file as another of them or as one of `others`: by the stored bytes, or
 * by the fingerprint. A fingerprint counts only where this account sealed it: anyone who may write to the
 * album could have put another photo's on theirs. `add` notes some under a word, and `has` says whether one
 * of those is the same as `file`.
 */
async function sameFiles(asked: readonly DriveNode[], ...others: (readonly DriveNode[])[]) {
    const lists = [asked, ...others].map((some) => some.filter(({ kind }) => kind === 'file'));
    const files = lists.flat();
    const sizes = new Map<number | null, number>();
    for (const size of files.map(contentSize)) sizes.set(size, (sizes.get(size) ?? 0) + 1);
    // Only those of one size can be, and an album may have thousands that are of none that is asked about.
    const wanted = new Set(asked.map(contentSize).filter((size) => sizes.get(size)! > 1));
    const alike = lists.map((some) => some.filter((file) => wanted.has(contentSize(file))));
    // Each list by itself: one that went in and was moved there since is in two, in two versions.
    const known = new Map(
        (await Promise.all(alike.map(fingerprints))).flatMap((some) => [...some]),
    );
    const marks = ({ currentVersion }: DriveNode) =>
        [currentVersion?.objectId, known.get(currentVersion?.id)].filter(
            (mark) => mark !== undefined,
        );
    const noted = { there: new Set<string>(), picked: new Set<string>() };
    return {
        add(where: keyof typeof noted, some: readonly DriveNode[]) {
            for (const mark of some.flatMap(marks)) noted[where].add(mark);
        },
        has: (where: keyof typeof noted, file: DriveNode) =>
            marks(file).some((mark) => noted[where].has(mark)),
    };
}
/* As the server has it now: others may be adding too. */
async function inIt(queryClient: QueryClient, album: DriveNode) {
    const options = folderQueryOptions(album.id, album.workspaceId);
    return (await queryClient.fetchQuery({ ...options, staleTime: 0 })).children;
}
/* By version. No two of one file in `files`: a client's answer (`openPhotos`) goes by the file. */
async function fingerprints(files: readonly DriveNode[]) {
    const found = new Map<string | undefined, string>();
    for (const workspaceId of new Set(files.map((file) => file.workspaceId))) {
        const those = files.filter((file) => file.workspaceId === workspaceId);
        const said = await clientFor(workspaceId).openPhotos(those);
        for (const [at, photo] of said.entries())
            if (photo?.state === 'open' && photo.own && photo.details.fingerprint)
                found.set(those[at]!.currentVersion?.id, photo.details.fingerprint);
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
 * Puts in `nodes`, as `whatToAdd` said them: each in the version that was said, or AddingChanged. `gone`:
 * what already went into it, which a second try after an error leaves out: nothing goes in twice, or is
 * counted twice. `stands` throws where it may not go on (who can see the album, `lately`): asked before each,
 * since the ones before it may take minutes, and once more when it is read. Returns whether anything of it
 * still has to go up.
 */
export async function addToAlbum(
    queryClient: QueryClient,
    nodes: readonly DriveNode[],
    album: DriveNode,
    gone: Map<string, DriveNode>,
    stands: () => Promise<void>,
    onProgress: (done: number) => void,
    room?: RoomWait,
) {
    // A sign-out while this reads and encrypts means none of it is kept afterwards.
    const start = copyStart();
    const refused = refuseWrite(album);
    if (refused) throw new Error(refused);
    const left = nodes.filter(({ id }) => !gone.has(id));
    const near = left.filter((node) => isNear(node, album));
    const far = left.filter((node) => !isNear(node, album));
    // All of them before the first goes in.
    const ahead = await checkedAhead(left);
    const went = (node: DriveNode) => {
        gone.set(node.id, node);
        onProgress(gone.size);
    };
    const still = async () => {
        await stands();
        const refused = refuseWrite(album);
        if (refused) throw new Error(refused);
        if (trashedNow(album)) throw new Error(`“${album.name}” is no longer there.`);
    };
    const rowOf = async (said: DriveNode) => {
        await still();
        return asSaid(said);
    };
    if (near.length)
        await copyInto(
            queryClient,
            near,
            album,
            (done) => went(near[done - 1]!),
            rowOf,
            ahead,
            room && { ...room, still },
        );
    if (!far.length) return nodes.some((node) => !isNear(node, album));
    const children = await inIt(queryClient, album);
    const names = copyNames(
        far.map(({ name }) => name),
        children.map(({ name }) => name),
    );
    for (const [at, said] of far.entries()) {
        notCancelled(room);
        await queueFileCopy(start, said, async () => {
            const node = await rowOf(said);
            const signAs = await signedAs(node, ahead.wait);
            return { node, parent: album, name: names[at]!, signAs, still: () => rowOf(said) };
        });
        went(said);
    }
    return true;
}
