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
