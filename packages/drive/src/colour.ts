/*
 * A folder's colour. It lives in the folder's sealed metadata as the `colour`
 * attribute, always a lowercase `#rrggbb`, never a preset's name: a colour
 * outlives any change to the presets, and no client needs a list to read it.
 * Everyone who can open the folder sees it; anyone who can rename it can
 * change it. Clients draw it at their own lightness for each theme, so only
 * its hue and how vivid it is carry over.
 *
 * A folder with no colour, or one this client cannot read, is drawn in the
 * plain folder colour of the theme; a new folder starts that way. (The Rust
 * core keeps the twin of these rules: crates/hushos-core/src/drive/colour.rs.)
 */

export const COLOUR_ATTRIBUTE = 'colour';

/* The swatches offered for a folder, beside the plain folder colour. */
export const FOLDER_COLOURS = [
    '#70adfb',
    '#53c48e',
    '#f28881',
    '#aa9cf7',
    '#00c3cb',
    '#e488be',
    '#8fbb5f',
    '#e99355',
] as const;

/* The swatches' names, in FOLDER_COLOURS' order, for the pickers and screen readers. */
export const COLOUR_NAMES: Record<(typeof FOLDER_COLOURS)[number], string> = {
    '#70adfb': 'Blue',
    '#53c48e': 'Mint',
    '#f28881': 'Coral',
    '#aa9cf7': 'Violet',
    '#00c3cb': 'Teal',
    '#e488be': 'Pink',
    '#8fbb5f': 'Lime',
    '#e99355': 'Orange',
};

const COLOUR = /^#[0-9a-f]{6}$/;

export function isColour(value: unknown): value is string {
    return typeof value === 'string' && COLOUR.test(value);
}

/* A colour a person typed or picked, as it is stored, or null when it is not one. */
export function toColour(value: string): string | null {
    const lower = value.trim().toLowerCase();
    return COLOUR.test(lower) ? lower : null;
}

/* A folder's own colour, or null when it is drawn in the plain folder colour. */
export function folderColour(node: {
    metadata?: { attributes?: Record<string, string> } | null;
}): string | null {
    const own = node.metadata?.attributes?.[COLOUR_ATTRIBUTE];
    return isColour(own) ? own : null;
}

/*
 * A colour's OKLCH hue in degrees and how vivid it is, from 0 (grey) to 1 (as
 * vivid as the swatches), for drawing it at each theme's own lightness.
 */
export function colourHue(colour: string): { hue: number; strength: number } {
    const n = Number.parseInt(colour.slice(1), 16);
    const linear = (value: number) => {
        const c = value / 255;
        return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    };
    const r = linear((n >> 16) & 255);
    const g = linear((n >> 8) & 255);
    const b = linear(n & 255);
    const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
    const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
    const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
    const A = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s;
    const B = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s;
    return {
        hue: ((Math.atan2(B, A) * 180) / Math.PI + 360) % 360,
        strength: Math.min(1, Math.hypot(A, B) / 0.12),
    };
}

/*
 * What kind of file a name is, by its extension: the groups the type colours come in, and
 * what a folder list sorted by Kind groups its files by. In that list's order, alphabetical
 * by the kinds' names; a file of no listed type comes after them all, as Other. The Rust
 * core keeps the twin (colour.rs FileKind), and its tests read these tables.
 */
export const FILE_KINDS = [
    'archive',
    'audio',
    'code',
    'document',
    'image',
    'pdf',
    'presentation',
    'spreadsheet',
    'video',
] as const;
export type FileKind = (typeof FILE_KINDS)[number];

/*
 * A kind's type colour, the OKLCH hue its page mark's label (and, faintly, its sheet)
 * takes: documents blue, spreadsheets green, slides orange, PDF coral, pictures teal,
 * video pink, audio violet, archives yellow, code cyan.
 */
const KIND_HUES: Record<FileKind, number> = {
    archive: 85,
    audio: 290,
    code: 200,
    document: 255,
    image: 160,
    pdf: 25,
    presentation: 55,
    spreadsheet: 145,
    video: 345,
};

/* Each extension's kind. A type not listed keeps the plain ink label and sorts as Other. */
const FILE_TYPES: Record<string, FileKind> = {
    pdf: 'pdf',
    doc: 'document',
    docx: 'document',
    odt: 'document',
    rtf: 'document',
    txt: 'document',
    md: 'document',
    pages: 'document',
    xls: 'spreadsheet',
    xlsx: 'spreadsheet',
    ods: 'spreadsheet',
    csv: 'spreadsheet',
    tsv: 'spreadsheet',
    numbers: 'spreadsheet',
    ppt: 'presentation',
    pptx: 'presentation',
    odp: 'presentation',
    key: 'presentation',
    png: 'image',
    jpg: 'image',
    jpeg: 'image',
    heic: 'image',
    gif: 'image',
    webp: 'image',
    svg: 'image',
    mp4: 'video',
    mov: 'video',
    webm: 'video',
    mkv: 'video',
    mp3: 'audio',
    m4a: 'audio',
    wav: 'audio',
    flac: 'audio',
    zip: 'archive',
    gz: 'archive',
    tar: 'archive',
    '7z': 'archive',
    rar: 'archive',
    json: 'code',
    js: 'code',
    ts: 'code',
    html: 'code',
    css: 'code',
    py: 'code',
    rs: 'code',
};

/* A file name's kind, or null for a type with none of its own (Other). */
export function fileKind(name: string): FileKind | null {
    const dot = name.lastIndexOf('.');
    if (dot <= 0) return null;
    // ASCII letters only, as the core folds them: toLowerCase would also turn the Kelvin sign
    // into a k, and "deck.\u212Aey" would be a presentation here and Other on the phones.
    const extension = name.slice(dot + 1).replace(/[A-Z]/g, (letter) => letter.toLowerCase());
    // Own entries only: `file.constructor` is no type.
    return Object.hasOwn(FILE_TYPES, extension) ? FILE_TYPES[extension]! : null;
}

/* Where a file sits in a list sorted by Kind: its kind's place in FILE_KINDS, Other after them all. */
export function fileKindRank(name: string) {
    const kind = fileKind(name);
    return kind ? FILE_KINDS.indexOf(kind) : FILE_KINDS.length;
}

/* A file name's type colour as an OKLCH hue, or null for a type with none of its own. */
export function fileTypeHue(name: string): number | null {
    const kind = fileKind(name);
    return kind ? KIND_HUES[kind] : null;
}
