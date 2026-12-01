/*
 * What the page and the extraction's tools worker say to each other (docs/file-tools-design.md,
 * feature (d)). The worker holds no keys; it reads the archive by range through the page and hands
 * back first the plan (MANIFEST, as JSON bytes, under the budget like any result), then each
 * planned file in turn, named by its place in the plan. The page checks every one against the
 * plan (make.ts, ExtractLedger) and trusts nothing else it says. Imports nothing.
 */

/* `format`: what the archive's name says it is (lib/archives/format.ts); a zip when not said. */
export type ExtractInput =
    /* A viewer's look for the dialog: what the archive holds and whether `password` opens it. */
    | { kind: 'inspect'; password: string | null; format?: 'zip' | 'tar' }
    | { kind: 'extract'; password: string | null; format?: 'zip' | 'tar' };

export type InspectSummary = {
    files: number;
    folders: number;
    total: number;
    depth: number;
    left: number;
    mac: number;
    /* `none`: nothing kept is locked; `needed`: no password given; `ok` or `wrong`: the one given. */
    password: 'none' | 'needed' | 'ok' | 'wrong';
};

/* The first result of an extraction: the plan, as JSON. Never a name a file can have (`#` and a word). */
export const MANIFEST = '#plan';
/* At most this many bytes of plan: 10,000 files and 10,000 folders of 255-byte names, the summary's 200-character paths. */
export const MANIFEST_MAX_BYTES = 32 * 1024 * 1024;

export type Manifest = {
    folders: { parent: number; name: string }[];
    files: { folder: number; name: string; size: number; modified: number | null }[];
    left: { path: string; reason: 'link' | 'special' | 'unsafe-path' | 'too-deep' }[];
    mac: number;
    depth: number;
    total: number;
};
