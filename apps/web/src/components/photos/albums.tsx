import type { DriveNode } from '@hushos/drive/client';
import type { QueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { cn } from 'cn';
import { ImageIcon } from 'lucide-react';
import { useEffect, useRef } from 'react';
import { scrollerOf } from '@/components/drive/virtual-list';
import { toast } from '@/components/ui/toast';
import { sessionNow } from '@/lib/account/device-session';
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
    front,
    className,
}: {
    /* Null for an album without photos. */
    versionId: string | null;
    /* The album it is on the front of (`useCovers`). */
    front?: string;
    className?: string;
}) {
    const url = usePicture(pictures, versionId ?? '');
    return (
        <span
            data-front={front}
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

/*
 * The pictures on the fronts of these, asked for ahead of all others: those in sight in the list this is
 * the ref of, and half as much again above and below, until the list goes. A family may have hundreds.
 */
export function useCovers<List extends HTMLElement>(photos: Photos, albums: readonly Album[]) {
    const list = useRef<List>(null);
    const letGo = useRef(() => {});
    useEffect(() => {
        const inSight = new Set<string>();
        function ask() {
            const covers = albums.flatMap(({ folder, cover }) =>
                cover !== null && inSight.has(folder.id) ? [cover] : [],
            );
            for (const client of photos.clients) client.want({ items: covers.map(photos.idAt) });
            letGo.current = pictures.want(covers.flatMap((photo) => photos.row(photo) ?? []));
        }
        const scroller = scrollerOf(list.current!);
        const watch = new IntersectionObserver(
            (seen) => {
                for (const { target, isIntersecting } of seen) {
                    const { front } = (target as HTMLElement).dataset;
                    if (isIntersecting) inSight.add(front!);
                    else inSight.delete(front!);
                }
                ask();
            },
            { root: scroller instanceof Window ? null : scroller, rootMargin: '50% 0px' },
        );
        for (const front of list.current!.querySelectorAll('[data-front]')) watch.observe(front);
        return () => watch.disconnect();
    }, [photos, albums]);
    useEffect(() => () => letGo.current(), []);
    return list;
}
export const coverOn = (photos: Photos, { cover }: Album) =>
    cover === null ? null : photos.at(cover).versionId;

export function AlbumsGrid({ photos, albums }: { photos: Photos; albums: readonly Album[] }) {
    const list = useCovers<HTMLUListElement>(photos, albums);
    return (
        <ul
            ref={list}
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
                        <PhotoSquare
                            versionId={coverOn(photos, album)}
                            front={album.folder.id}
                            className="rounded-xl"
                        />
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
    const here = sessionNow();
    try {
        await writableClientFor(album.workspaceId).chooseCover(album, photo);
        if (!here()) return;
        cue('success');
        toast.add({ type: 'success', title: 'Cover changed' });
    } catch (error) {
        if (!here()) return;
        cue('error');
        toast.add({
            type: 'error',
            title: 'Couldn’t change the cover',
            description: driveError(error),
        });
    }
    await invalidateFolders(queryClient, album.parentId, album.id);
}
