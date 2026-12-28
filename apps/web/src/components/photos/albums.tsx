import type { DriveNode } from '@hushos/drive/client';
import type { QueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { cn } from 'cn';
import { ImageIcon } from 'lucide-react';
import { useEffect } from 'react';
import { toast } from '@/components/ui/toast';
import { driveError, invalidateFolders, writableClientFor } from '@/lib/drive/drive';
import { photosWord, type Album } from '@/lib/photos/albums';
import { pictures } from '@/lib/photos/photos';
import { usePicture } from '@/lib/photos/pictures';
import type { Photos } from '@/lib/photos/timeline';
import { cue } from '@/lib/platform/sounds';

/* A family's albums (docs/photos-design.md 4.3): the photo on each one's front, its name, how many are in it. */

/* A photo as a plain square: on an album's front, and where one is chosen. */
export function PhotoSquare({
    versionId,
    className,
}: {
    /* Null for an album without photos. */
    versionId: string | null;
    className?: string;
}) {
    const url = usePicture(pictures, versionId ?? '');
    return (
        <span
            className={cn(
                'flex aspect-square items-center justify-center overflow-hidden bg-muted',
                className,
            )}
        >
            {url ? (
                <img
                    src={url}
                    alt=""
                    draggable={false}
                    decoding="async"
                    className="size-full object-cover"
                />
            ) : (
                <ImageIcon
                    aria-hidden="true"
                    className="size-2/5 max-w-9 stroke-[1.75] text-muted-foreground"
                />
            )}
        </span>
    );
}

/* The pictures on the fronts of these, asked for ahead of all others. */
export function useCovers(photos: Photos, albums: readonly Album[]) {
    useEffect(() => {
        const covers = albums.flatMap(({ cover }) => (cover === null ? [] : [cover]));
        for (const client of photos.clients) client.want({ items: covers.map(photos.idAt) });
        pictures.want(covers.flatMap((photo) => photos.row(photo) ?? []));
    }, [photos, albums]);
}
export const coverOn = (photos: Photos, { cover }: Album) =>
    cover === null ? null : photos.at(cover).versionId;

export function AlbumsGrid({ photos, albums }: { photos: Photos; albums: readonly Album[] }) {
    useCovers(photos, albums);
    return (
        <ul
            aria-label="Albums"
            className="grid grid-cols-2 gap-x-4 gap-y-5 px-5 pt-1 pb-8 sm:px-8 md:grid-cols-[repeat(auto-fill,minmax(10.5rem,1fr))] md:gap-x-5 md:gap-y-6"
        >
            {albums.map((album) => (
                <li key={album.folder.id} className="min-w-0">
                    <Link
                        from="/app/photos"
                        to="/app/photos"
                        search={{ of: 'family', album: album.folder.id }}
                        className="group/album flex flex-col rounded-xl outline-none focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-solid focus-visible:outline-ring"
                    >
                        <PhotoSquare versionId={coverOn(photos, album)} className="rounded-xl" />
                        <span className="mt-2 truncate text-[15px] leading-snug font-semibold group-hover/album:underline">
                            {album.folder.name}
                        </span>
                        <span className="text-[13px] leading-snug text-muted-foreground">
                            {photosWord(album.count)}
                        </span>
                    </Link>
                </li>
            ))}
        </ul>
    );
}

/* Puts a photo on an album's front, for everyone who sees the album. */
export async function changeCover(queryClient: QueryClient, album: DriveNode, photo: string) {
    try {
        await writableClientFor(album.workspaceId).chooseCover(album, photo);
        cue('success');
        toast.add({ type: 'success', title: 'Cover changed' });
    } catch (error) {
        cue('error');
        toast.add({
            type: 'error',
            title: 'Couldn’t change the cover',
            description: driveError(error),
        });
    }
    await invalidateFolders(queryClient, album.parentId, album.id);
}
