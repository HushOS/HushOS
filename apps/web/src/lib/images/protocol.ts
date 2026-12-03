import type { EditOp } from './edit-ops';
import type { JpegGrid } from './jpeg-crop';
import type { ConvertFormat } from './limits';

/*
 * What the page tells the image worker (images.tool-worker.ts) and what it hands back. Kept apart
 * from the worker, so the page imports none of its code.
 */

/* The dialog's look: each image's stored size from its header (no decoding, no WebAssembly). */
export type LookInput = { mode: 'look' };
export type LookSummary = { sizes: ({ width: number; height: number } | null)[] };

export type ConvertInput = {
    mode: 'convert';
    /* The images' names, in order: each result is named after its own (convertedName). */
    names: string[];
    format: ConvertFormat;
    /* The longest side asked for; null keeps each image's size. Never enlarged. */
    longest: number | null;
    /* Remove location and camera details: only the colour profile is kept. */
    strip: boolean;
    /*
     * Refuse a moving image (`animated:<index>`) rather than keep its first frame: a photo cleaned
     * for sharing must be all of what was there (clean-copy.ts). Absent for Convert, which says so.
     */
    stillOnly?: boolean;
    maxPixels: number;
    /* Each result's thumbnail: its longest side and most bytes, as the upload's own are made. */
    thumbnail: { edge: number; maxBytes: number };
};

/* What came out of each image, in order: its size, and whether it was made smaller. */
export type ConvertSummary = { images: { width: number; height: number; resized: boolean }[] };

/*
 * The results, two an image in order: its thumbnail first (THUMBNAIL, at most the asked bytes; an
 * empty one when none could be made), then the converted image under the name the page gave it.
 */
export const THUMBNAIL = '\u0000thumbnail';

/* The WebAssembly module's key in the start message's `modules`. */
export const VIPS_MODULE = 'vips';

/*
 * The image editor (docs/editing-design.md, section 2). `edit-open` reads the image once for the
 * editor's screen: its upright size and what the editor needs to know of it, and one result, the
 * screen's copy (PREVIEW). `edit` renders the recorded operations at full resolution and hands back
 * two results, as a conversion does: the thumbnail (THUMBNAIL), then the image under `name`.
 */
export type EditOpenInput = { mode: 'edit-open'; maxPixels: number; edge: number };
export type EditKind = 'jpeg' | 'png' | 'webp' | 'heif';
export type EditOpenSummary = {
    width: number;
    height: number;
    kind: EditKind;
    alpha: boolean;
    location: boolean;
    /* It has a video beside its picture: its details are never removed, which would lose it. */
    motion: boolean;
    /* The block grid a crop alone keeps to for a lossless JPEG crop; null where none can be. */
    grid: JpegGrid | null;
};
export const PREVIEW = '\u0000preview';

export type EditInput = {
    mode: 'edit';
    ops: EditOp[];
    /* Remove location and camera details; else the result keeps the EXIF details.ts rebuilds. */
    removeDetails: boolean;
    /* The file being written has no video beside its picture, whatever the source has (a new file saved from it). */
    still: boolean;
    /* The source's own format; a HEIC's is JPEG. */
    format: ConvertFormat;
    name: string;
    maxPixels: number;
    thumbnail: { edge: number; maxBytes: number };
};
export type EditSummary = { width: number; height: number; lossless: boolean };
