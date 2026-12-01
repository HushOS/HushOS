import type { DriveNode } from '@hushos/drive/client';
import { pdfable } from '@/lib/images-pdf/limits';

/*
 * Image conversion's rules (docs/file-tools-design.md, feature (e) and section 3, "Limits"): which
 * files convert, how much of them, what each result is called and how large it comes out. Pure,
 * so it is tested without a browser; the core holds the same rules for the phones
 * (`image_convert_*` in crates/hushos-core/src/tools/image_convert.rs), and
 * e2e/fixtures/images/convert.json holds both twins to one table.
 */

const MiB = 1024 * 1024;
/* Past this an image gets the large-file card first; past MAX_PIXELS or MAX_BYTES it isn't converted here. */
export const CONVERT_CARD_PIXELS = 24_000_000;
export const CONVERT_MAX_PIXELS = 100_000_000;
export const CONVERT_MAX_BYTES = 64 * MiB;
export const CONVERT_MAX_IMAGES = 200;

export type ConvertFormat = 'jpeg' | 'png' | 'webp';
export const FORMATS: readonly { value: ConvertFormat; label: string }[] = [
    { value: 'jpeg', label: 'JPEG' },
    { value: 'png', label: 'PNG' },
    { value: 'webp', label: 'WebP' },
];
export const MIME: Record<ConvertFormat, string> = {
    jpeg: 'image/jpeg',
    png: 'image/png',
    webp: 'image/webp',
};
const EXTENSION: Record<ConvertFormat, string> = { jpeg: 'jpg', png: 'png', webp: 'webp' };

/* The longest sides offered, besides the original size and a custom one. */
export const LONGEST_SIDES = [1024, 2048, 4096] as const;
/* A custom longest side: at least this, and never past what a JPEG can hold. */
export const LONGEST_MIN = 16;
export const LONGEST_MAX = 65_500;

/* Kinds Convert takes: the same images One PDF takes (JPEG, PNG, HEIC, WebP, AVIF, GIF, BMP). */
export const convertible = pdfable;

export type ConvertStage = 'fine' | 'offer' | 'ceiling';

/*
 * A selection before anything is read: past 200 images or one image past 64 MiB nothing is
 * converted here. The pixels are known only once each header is read (`pixelStage`).
 */
export function selectionStage(sizes: readonly number[]): ConvertStage {
    if (sizes.length > CONVERT_MAX_IMAGES || sizes.some((size) => size > CONVERT_MAX_BYTES))
        return 'ceiling';
    return 'fine';
}

/* The images' sizes as their headers say: past 100 megapixels refused, past 24 the card first; unread ones are left to the run. */
export function pixelStage(sizes: readonly ({ width: number; height: number } | null)[]) {
    let stage: ConvertStage = 'fine';
    for (const size of sizes) {
        if (!size) continue;
        const pixels = size.width * size.height;
        if (pixels > CONVERT_MAX_PIXELS) return 'ceiling';
        if (pixels > CONVERT_CARD_PIXELS) stage = 'offer';
    }
    return stage;
}

/*
 * The size an image comes out at, upright: its longest side brought down to `longest`, the other in
 * proportion, rounded to the nearest pixel and at least 1. Never enlarged: an image already within
 * `longest` (or no `longest`) keeps its size.
 */
export function convertSize(width: number, height: number, longest: number | null) {
    const side = Math.max(width, height);
    if (longest === null || side <= longest) return { width, height, resized: false };
    if (width >= height)
        return {
            width: longest,
            height: Math.max(1, Math.round((height * longest) / width)),
            resized: true,
        };
    return {
        width: Math.max(1, Math.round((width * longest) / height)),
        height: longest,
        resized: true,
    };
}

/* "IMG_0001.HEIC" as JPEG: "IMG_0001.jpg"; resized, "IMG_0001 (resized).jpg". The save path takes the next free one. */
export function convertedName(source: string, format: ConvertFormat, resized: boolean) {
    const dot = source.lastIndexOf('.');
    const base = (dot > 0 ? source.slice(0, dot) : source).trim() || 'Image';
    return `${base}${resized ? ' (resized)' : ''}.${EXTENSION[format]}`;
}

/* A custom longest side as typed: a whole number of pixels within bounds, or null. */
export function parseLongest(text: string) {
    if (!/^\d{1,6}$/.test(text.trim())) return null;
    const value = Number(text.trim());
    return value >= LONGEST_MIN && value <= LONGEST_MAX ? value : null;
}

/* Images from more than one folder (search results, Home): refused, never converted in part. */
export const MIXED_FOLDERS =
    'These images are in different folders. Convert images from one folder at a time.';

export function oneFolder(images: readonly DriveNode[]) {
    const [first] = images;
    return Boolean(
        first &&
        images.every(
            (node) => node.parentId === first.parentId && node.workspaceId === first.workspaceId,
        ),
    );
}
