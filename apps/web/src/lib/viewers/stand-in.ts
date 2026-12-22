import type { DriveNode } from '@hushos/drive/client';
import { useEffect, useState } from 'react';
import { nodeSize } from '@/lib/drive/drive';
import { servedMime } from '@/lib/viewers/previews';
import { THUMBNAIL_EDGES, useHeldThumbnail } from '@/lib/viewers/thumbnails';

/*
 * The thumbnail that stands where a photo or a PDF's first page is about to be: the one the list
 * already shows, of this very version (thumbnails are kept by version id). It is only borrowed from
 * lib/viewers/thumbnails.ts, so it goes with it, at a lock, a sign-out or when a family folder is let go.
 */
export type StandIn = {
    url: string;
    /* The picture's own size, or where `atLeast` the smallest it can be. A PDF's: only the shape counts. */
    width: number;
    height: number;
    atLeast: boolean;
};

/*
 * How large the real picture is, from its thumbnail: nothing sealed with the file says it, and a
 * stand-in drawn at a guess would jump when the picture comes. A thumbnail that was never scaled down is
 * the picture's size. Of any other the file's length says the least the picture can have: a photo at its
 * best quality takes no more than two bytes a pixel, and a picture packed without loss no more than eight.
 */
export function pictureSize(
    thumbnail: { width: number; height: number },
    bytes: number,
    mime: string,
): Omit<StandIn, 'url'> | null {
    const { width, height } = thumbnail;
    // An SVG may have no size of its own; its thumbnail then has a made-up one.
    if (!width || !height || mime.startsWith('image/svg')) return null;
    if (!THUMBNAIL_EDGES.includes(Math.max(width, height)))
        return { width, height, atLeast: false };
    const perPixel = /^image\/(jpe?g|webp|avif|hei[cf])$/.test(mime) ? 2 : 8;
    const scale = Math.max(1, Math.sqrt(bytes / perPixel / (width * height)));
    return { width: width * scale, height: height * scale, atLeast: true };
}

/* The stand-in for a file about to open; undefined for the moment it takes to decode, null where there is none. */
export function useStandIn(
    node: DriveNode | null,
    kind: 'image' | 'pdf',
): StandIn | null | undefined {
    const url = useHeldThumbnail(node);
    const bytes = node ? (nodeSize(node) ?? 0) : 0;
    const mime = node && kind === 'image' ? servedMime(node, 'image') : '';
    const [seen, setSeen] = useState<{ url: string; standIn: StandIn | null } | null>(null);
    useEffect(() => {
        if (!url) return;
        let active = true;
        const image = new Image();
        image.src = url;
        image.decode().then(
            () => {
                if (!active) return;
                const { naturalWidth: width, naturalHeight: height } = image;
                const size =
                    kind === 'pdf'
                        ? { width, height, atLeast: true }
                        : pictureSize({ width, height }, bytes, mime);
                setSeen({ url, standIn: size && { url, ...size } });
            },
            () => active && setSeen({ url, standIn: null }),
        );
        return () => {
            active = false;
        };
    }, [url, kind, bytes, mime]);
    if (!url) return null;
    return seen?.url === url ? seen.standIn : undefined;
}
