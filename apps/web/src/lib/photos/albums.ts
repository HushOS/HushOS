import { coverOf, isAlbum } from '@hushos/drive/album';
import type { DriveNode } from '@hushos/drive/client';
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

export const photosWord = (count: number) => (count === 1 ? '1 photo' : `${count} photos`);
