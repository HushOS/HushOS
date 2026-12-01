import type { CompressEntry } from './format';

/*
 * What the page and Compress's tools worker say to each other (docs/file-tools-design.md, feature
 * (f)). The worker holds no keys: it reads the files through one source, the selection's files one
 * after another at their offsets in the plan's order (source.ts), and hands back first what it
 * measured (SIZES, as JSON, under the budget like any result), from which the page works out the
 * zip's length itself; then the zip (ZIP) in pieces of exactly `pieceBytes` but the last, which the
 * page holds to that length. Imports nothing at run time.
 */

export type CompressInput = {
    entries: CompressEntry[];
    keepBytes: number;
    pieceBytes: number;
};

/* The first result: each entry's method and packed length, as JSON. Never a name a file can have (`#` and a word). */
export const SIZES = '#sizes';
/* Each piece of the zip after it. */
export const ZIP = '#zip';
/* At most this many bytes of sizes: 20,000 entries of a boolean and a number. */
export const SIZES_MAX_BYTES = 1024 * 1024;

export type Sizes = { stored: boolean[]; packed: number[] };
