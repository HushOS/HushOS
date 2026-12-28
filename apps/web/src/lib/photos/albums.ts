import { coverOf, isAlbum } from '@hushos/drive/album';
import type { DriveNode } from '@hushos/drive/client';
import type { QueryClient } from '@tanstack/react-query';
import { soon } from '@/lib/drive/backup-here';
import { folderQueryOptions } from '@/lib/drive/drive';
import type { Photos } from '@/lib/photos/timeline';

/*
 * A family's albums (docs/photos-design.md 4.3): its folders that say they are one, with the photos
 * directly in them. What stands in the album's own folders is theirs.
 */
export type Album = {
    folder: DriveNode;
    /* Whether it may be acted on yet (DriveClient.rowSettled). */
    settled: boolean;
    count: number;
    /* The photo on its front, by its place in the photos it was read from; null for an empty album. */
    cover: number | null;
};

const byName = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

/* Just made ones, still empty, come first; then by their newest photo. */
export function albumsOf(photos: Photos): Album[] {
    const inside = new Map<string, { folder: DriveNode; settled: boolean; photos: number[] }>();
    for (const client of photos.clients)
        for (const folder of client.recentNodes(
            (node) => node.kind === 'folder' && node.openError === null && isAlbum(node),
        ))
            inside.set(folder.id, {
                folder,
                settled: client.rowSettled(folder.id),
                photos: [],
            });
    if (!inside.size) return [];
    for (let photo = 0; photo < photos.count; photo++)
        inside.get(photos.folderOf(photo) ?? '')?.photos.push(photo);
    return [...inside.values()]
        .sort(
            (a, b) =>
                (a.photos[0] ?? -1) - (b.photos[0] ?? -1) ||
                byName.compare(a.folder.name, b.folder.name),
        )
        .map(({ folder, settled, photos: those }) => {
            const ids = those.map(photos.idAt);
            const cover = coverOf(folder, ids);
            return {
                folder,
                settled,
                count: those.length,
                cover: cover === null ? null : those[ids.indexOf(cover)]!,
            };
        });
}

/*
 * What goes to the Trash with an album besides the photos Photos shows of it: anything may be put in one from
 * Files, and a photo may hold something else by now than the version that is shown. As the server has it now;
 * null where that can't be read, or something in it doesn't open here.
 */
export async function besides(queryClient: QueryClient, { folder }: Album, photos: Photos) {
    const shown = Array.from({ length: photos.count }, (_, photo) => photo);
    const known = new Map(shown.map((photo) => [photos.idAt(photo), photos.at(photo).versionId]));
    // A Live Photo's video, and a RAW, go with their photo.
    const whole = photos.whole(shown.flatMap((photo) => photos.settled(photo) ?? []));
    for (const { id, currentVersion } of whole)
        if (currentVersion && !known.has(id)) known.set(id, currentVersion.id);
    const options = folderQueryOptions(folder.id, folder.workspaceId);
    const listing = await soon(queryClient.fetchQuery({ ...options, staleTime: 0 })).catch(
        () => null,
    );
    const others = listing?.children.filter(
        ({ id, currentVersion, openError }) =>
            openError !== null || !currentVersion || known.get(id) !== currentVersion.id,
    );
    return others?.every(({ openError }) => openError === null) ? others : null;
}
/* Said before those go too. */
export function besidesWords(others: readonly DriveNode[] | null) {
    if (!others?.length)
        return 'Everything in it goes to the Trash, also what Photos doesn’t show.';
    const more = others.length - 1;
    if (!more) return `“${others[0]!.name}” in it goes to the Trash too.`;
    return `“${others[0]!.name}” and ${more} other ${more === 1 ? 'item' : 'items'} in it go to the Trash too.`;
}

export const photosWord = (count: number) => (count === 1 ? '1 photo' : `${count} photos`);
