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

/* The picture at `url` where the browser has it already, on show somewhere or not let go of yet; else null. */
export function atHand(url: string) {
    const image = new Image();
    image.src = url;
    return image.complete && image.naturalWidth > 0 ? image : null;
}

/*
 * The stand-in for a file about to open; undefined for the moment it takes to decode, null where there is
 * none. Null too while one that came only later decodes: a spinner is up by then, and stays until it can
 * give way to the thumbnail, with no empty window between them.
 */
export function useStandIn(
    node: DriveNode | null,
    kind: 'image' | 'pdf',
): StandIn | null | undefined {
    const url = useHeldThumbnail(node);
    const bytes = node ? (nodeSize(node) ?? 0) : 0;
    const mime = node && kind === 'image' ? servedMime(node, 'image') : '';
    const standInOf = (image: HTMLImageElement) => {
        const { naturalWidth: width, naturalHeight: height, src } = image;
        const size =
            kind === 'pdf'
                ? { width, height, atLeast: true }
                : pictureSize({ width, height }, bytes, mime);
        return { url: src, standIn: size && { url: src, ...size } };
    };
    const [atOnce] = useState(url !== null);
    const [seen, setSeen] = useState<{ url: string; standIn: StandIn | null } | null>(() => {
        // On show in the list already: the viewer's first frame can have it too.
        const image = url === null ? null : atHand(url);
        return image && standInOf(image);
    });
    const known = seen?.url === url;
    useEffect(() => {
        if (!url || known) return;
        let active = true;
        const image = new Image();
        image.src = url;
        image.decode().then(
            () => active && setSeen(standInOf(image)),
            () => active && setSeen({ url, standIn: null }),
        );
        return () => {
            active = false;
        };
        // What the size is worked out from is the version's, as the thumbnail's URL is.
        // oxlint-disable-next-line react-hooks/exhaustive-deps
    }, [url, known]);
    if (!url) return null;
    if (seen?.url === url) return seen.standIn;
    return atOnce ? undefined : null;
}
