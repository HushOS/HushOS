/*
 * What a HEIC or AVIF carries besides its pixels: the primary image's colour profile (its `colr`
 * property) and its Exif block (an item of type `Exif`). The browser decodes the pixels and drops
 * both, so the image module reads them here and puts them back on what it encodes
 * (docs/file-tools-design.md, feature (e): "keeps the source's EXIF ... and keeps the colour
 * profile").
 *
 * The file can come from anyone, so the walk is bounded: at most BOXES_MAX boxes at any level, at
 * most ITEMS_MAX entries in a table, and every field read only when it lies inside its box. A
 * profile or Exif block past BLOCK_MAX, or one outside the file, is left out rather than read.
 * Pure; it runs in the image worker.
 */

export const BOXES_MAX = 1_024;
export const ITEMS_MAX = 4_096;
/* The most extents `iloc` may list across all its items: zero-width fields could otherwise make millions of steps of a few bytes. */
const EXTENTS_MAX = 4_096;
const BLOCK_MAX = 1024 * 1024;

export type HeifExtras = {
    /* The ICC profile of a `prof` or `rICC` colour property. */
    icc: Uint8Array | null;
    /* Display P3 primaries, by an `nclx` property or the profile's own description. */
    wide: boolean;
    /* "Exif\0\0" and the TIFF structure, as JPEG's APP1 holds it (libvips's exif-data). */
    exif: Uint8Array | null;
};

export type Box = { type: string; start: number; end: number };

const NONE: HeifExtras = { icc: null, wide: false, exif: null };

export function boxes(bytes: Uint8Array, view: DataView, start: number, end: number): Box[] | null {
    const out: Box[] = [];
    for (let at = start; at < end;) {
        if (out.length >= BOXES_MAX || at + 8 > end) return null;
        let size = view.getUint32(at);
        let header = 8;
        if (size === 1) {
            if (at + 16 > end) return null;
            size = view.getUint32(at + 8) * 2 ** 32 + view.getUint32(at + 12);
            header = 16;
        } else if (size === 0) size = end - at;
        if (size < header || at + size > end) return null;
        out.push({
            type: String.fromCharCode(
                bytes[at + 4]!,
                bytes[at + 5]!,
                bytes[at + 6]!,
                bytes[at + 7]!,
            ),
            start: at + header,
            end: at + size,
        });
        at += size;
    }
    return out;
}

/* Reads unsigned big-endian fields inside one box, failing (null) past its end. */
class Fields {
    constructor(
        private view: DataView,
        public at: number,
        private end: number,
    ) {}
    uint(size: number): number | null {
        if (size === 0) return 0;
        if (this.at + size > this.end) return null;
        let value = 0;
        for (let i = 0; i < size; i++) value = value * 256 + this.view.getUint8(this.at + i);
        this.at += size;
        return value;
    }
}

export function heifExtras(bytes: Uint8Array): HeifExtras {
    try {
        return walk(bytes);
    } catch {
        return NONE;
    }
}

function walk(bytes: Uint8Array): HeifExtras {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const top = boxes(bytes, view, 0, bytes.length);
    const meta = top?.find((box) => box.type === 'meta');
    if (!meta || meta.start + 4 > meta.end) return NONE;
    const inner = boxes(bytes, view, meta.start + 4, meta.end);
    if (!inner) return NONE;
    const find = (type: string) => inner.find((box) => box.type === type);
    const pitm = find('pitm');
    if (!pitm) return NONE;
    const pitmFields = new Fields(view, pitm.start + 4, pitm.end);
    const primary = pitmFields.uint(bytes[pitm.start] === 0 ? 2 : 4);
    if (primary === null) return NONE;

    let icc: Uint8Array | null = null;
    let wide = false;
    for (const colr of primaryProperties(bytes, view, find('iprp'), primary, ['colr'])) {
        if (colr.start + 4 > colr.end) continue;
        const kind = String.fromCharCode(...bytes.subarray(colr.start, colr.start + 4));
        if ((kind === 'prof' || kind === 'rICC') && !icc) {
            const length = colr.end - colr.start - 4;
            if (length > 128 && length <= BLOCK_MAX) {
                icc = bytes.slice(colr.start + 4, colr.end);
                wide ||= describesDisplayP3(icc);
            }
        } else if (kind === 'nclx' && colr.start + 6 <= colr.end) {
            // ITU-T H.273 colour primaries 12: SMPTE EG 432-1, Display P3's.
            wide ||= view.getUint16(colr.start + 4) === 12;
        }
    }
    return { icc, wide, exif: exifBlock(bytes) };
}

/*
 * The primary image's size as it is shown: its `ispe`, then its crop (`clap`) and its quarter turns (`irot`)
 * in the order `ipma` has them.
 */
export function heifSize(bytes: Uint8Array): { width: number; height: number } | null {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const meta = boxes(bytes, view, 0, bytes.length)?.find((box) => box.type === 'meta');
    if (!meta || meta.start + 4 > meta.end) return null;
    const inner = boxes(bytes, view, meta.start + 4, meta.end);
    const pitm = inner?.find((box) => box.type === 'pitm');
    const iprp = inner?.find((box) => box.type === 'iprp');
    if (!pitm) return null;
    const primary = new Fields(view, pitm.start + 4, pitm.end).uint(
        bytes[pitm.start] === 0 ? 2 : 4,
    );
    if (primary === null) return null;
    const properties = primaryProperties(bytes, view, iprp, primary, ['ispe', 'clap', 'irot']);
    const ispe = properties.find((property) => property.type === 'ispe');
    if (!ispe || ispe.start + 12 > ispe.end) return null;
    let width = view.getUint32(ispe.start + 4);
    let height = view.getUint32(ispe.start + 8);
    for (const { type, start, end } of properties) {
        if (type === 'irot' && start < end && (bytes[start]! & 1) === 1)
            [width, height] = [height, width];
        if (type !== 'clap' || start + 32 > end) continue;
        // Four fractions, its width and height and where its middle is, all there and the whole of it inside
        // the picture; to the nearest pixel.
        const side = (at: number, most: number) => {
            const [n, d] = [view.getUint32(at), view.getUint32(at + 4)];
            // How far its middle is from the picture's, either way.
            const [off, by] = [Math.abs(view.getInt32(at + 16)), view.getUint32(at + 20)];
            const inside =
                d > 0 &&
                by > 0 &&
                2n * BigInt(off) * BigInt(d) <= BigInt(by) * (BigInt(most) * BigInt(d) - BigInt(n));
            return (inside && Math.floor((2 * n + d) / (2 * d))) || null;
        };
        const [across, down] = [side(start, width), side(start + 8, height)];
        if (across !== null && down !== null) [width, height] = [across, down];
    }
    return { width, height };
}

/* The properties of `types` the item `primary` is associated with, in `ipma`'s order. */
function primaryProperties(
    bytes: Uint8Array,
    view: DataView,
    iprp: Box | undefined,
    primary: number,
    types: readonly string[],
): Box[] {
    if (!iprp) return [];
    const parts = boxes(bytes, view, iprp.start, iprp.end);
    const ipco = parts?.find((box) => box.type === 'ipco');
    const ipma = parts?.find((box) => box.type === 'ipma');
    if (!ipco || !ipma) return [];
    const properties = boxes(bytes, view, ipco.start, ipco.end);
    if (!properties || ipma.start + 8 > ipma.end) return [];
    const version = bytes[ipma.start]!;
    const wideIndex = (bytes[ipma.start + 3]! & 1) === 1;
    const fields = new Fields(view, ipma.start + 4, ipma.end);
    const entries = fields.uint(4);
    if (entries === null || entries > ITEMS_MAX) return [];
    const found: Box[] = [];
    for (let entry = 0; entry < entries; entry++) {
        const item = fields.uint(version < 1 ? 2 : 4);
        const count = fields.uint(1);
        if (item === null || count === null) return found;
        for (let i = 0; i < count; i++) {
            const association = fields.uint(wideIndex ? 2 : 1);
            if (association === null) return found;
            if (item !== primary) continue;
            const property = properties[(association & (wideIndex ? 0x7fff : 0x7f)) - 1];
            if (property && types.includes(property.type)) found.push(property);
        }
    }
    return found;
}

/* A part of the file, from its first byte to past its last. */
export type Span = readonly [start: number, end: number];

export type HeifItem = {
    type: string;
    /*
     * For an `Exif` or a `mime` item, the spans of the file it is in, in order: null when they can't be
     * worked out, or are past the bound.
     */
    spans: Span[] | null;
    /* A `mime` item that is an XMP packet as it is, not packed. */
    isXmp: boolean;
};

/*
 * What a HEIF lists: every item, and the primary image's `Exif` (the one whose `cdsc` reference in `iref`
 * names the primary item, so in a collection another picture's camera or place never comes along).
 * `bytes`: the file, or its `meta` box alone (photo-info.ts reads no more at first), `from` there in the
 * file; `size`: the whole file's, which every span lies within. `whole`: the list was read to its end,
 * every entry of it.
 */
export function heifMetadata(
    bytes: Uint8Array,
    from: number,
    size: number,
): {
    items: HeifItem[];
    exif: HeifItem | null;
    whole: boolean;
    /* Every part of the file that any item is in, those of `spans` among them: null unless all can be told. */
    extents: Span[] | null;
} | null {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const meta = boxes(bytes, view, 0, bytes.length)?.find((box) => box.type === 'meta');
    if (!meta || meta.start + 4 > meta.end) return null;
    const inner = boxes(bytes, view, meta.start + 4, meta.end);
    const find = (type: string) => inner?.find((box) => box.type === type);
    const pitm = find('pitm');
    const iinf = find('iinf');
    const iloc = find('iloc');
    if (!inner || !pitm || !iinf || !iloc || iinf.start + 4 > iinf.end) return null;
    const primary = new Fields(view, pitm.start + 4, pitm.end).uint(
        bytes[pitm.start] === 0 ? 2 : 4,
    );
    const counted = new Fields(view, iinf.start + 4, iinf.end);
    const listed = counted.uint(bytes[iinf.start] === 0 ? 2 : 4);
    if (primary === null || listed === null) return null;
    const idat = find('idat');
    const entries = boxes(bytes, view, counted.at, iinf.end);
    let whole = entries?.length === listed;
    const items: (HeifItem & { id: number })[] = [];
    for (const infe of entries ?? []) {
        // A full box: one that doesn't hold its fields names no item.
        const version = infe.start + 4 > infe.end ? 0 : bytes[infe.start]!;
        const fields = new Fields(view, infe.start + 4, infe.end);
        const id = fields.uint(version === 2 ? 2 : 4);
        if (
            infe.type !== 'infe' ||
            version < 2 ||
            id === null ||
            fields.uint(2) === null ||
            fields.at + 4 > infe.end
        ) {
            whole = false;
            continue;
        }
        const rest = bytes.subarray(fields.at, infe.end);
        const type = latin1(rest.subarray(0, 4));
        // Its name, its type and how it is packed, each to its NUL.
        const [, kind, encoding] = latin1(rest.subarray(4)).split('\0');
        items.push({
            id,
            type,
            spans: null,
            isXmp: kind === 'application/rdf+xml' && !encoding,
        });
    }
    // Where those two kinds are, all of them in one reading of the table.
    const placed = itemSpans(bytes, view, iloc, idat, from, size);
    for (const item of items)
        if (item.type === 'Exif' || item.type === 'mime')
            item.spans = placed.small.get(item.id) ?? null;
    const exif = items.filter((item) => item.type === 'Exif');
    const id = describing(bytes, view, inner, new Set(exif.map((item) => item.id)), primary);
    return { items, exif: exif.find((item) => item.id === id) ?? null, whole, extents: placed.all };
}

const latin1 = (bytes: Uint8Array) => {
    let text = '';
    for (const byte of bytes) text += String.fromCharCode(byte);
    return text;
};

/* A HEIF's boxes in `meta`, and the properties of its pictures, that hold no words. */
export const HEIF_PLAIN = [
    'hdlr',
    'pitm',
    'iinf',
    'iloc',
    'iref',
    'iprp',
    'idat',
    'dinf',
    'grpl',
    'free',
];
export const HEIF_PROPERTIES = [
    'hvcC',
    'av1C',
    'avcC',
    'vvcC',
    'ispe',
    'pixi',
    'colr',
    'irot',
    'imir',
    'clap',
    'pasp',
    'auxC',
    'clli',
    'mdcv',
    'amve',
    'cclv',
    'rloc',
    'lsel',
    'a1lx',
    'a1op',
];

/* Whether everything in `meta` (the box whole) is of a kind that says nothing in words. */
export function heifBoxesKnown(meta: Uint8Array) {
    const view = new DataView(meta.buffer, meta.byteOffset, meta.byteLength);
    const all = (start: number, end: number, known: readonly string[]) => {
        const found = boxes(meta, view, start, end);
        return found?.every((box) => known.includes(box.type)) ? found : null;
    };
    const outer = boxes(meta, view, 0, meta.length)?.[0];
    const inner = outer && all(outer.start + 4, outer.end, HEIF_PLAIN);
    return (
        inner?.every((iprp) => {
            if (iprp.type !== 'iprp') return true;
            const parts = all(iprp.start, iprp.end, ['ipco', 'ipma']);
            return !!parts?.every(
                (part) =>
                    part.type !== 'ipco' || all(part.start, part.end, HEIF_PROPERTIES) !== null,
            );
        }) ?? false
    );
}

/* The primary image's `Exif` item, as libvips's exif-data. */
function exifBlock(bytes: Uint8Array): Uint8Array | null {
    const spans = heifMetadata(bytes, 0, bytes.length)?.exif?.spans;
    if (!spans) return null;
    const payload = new Uint8Array(spans.reduce((sum, [start, end]) => sum + end - start, 0));
    let written = 0;
    for (const [start, end] of spans) {
        payload.set(bytes.subarray(start, end), written);
        written += end - start;
    }
    // The payload: a 32-bit offset from its end to the TIFF header (past any "Exif\0\0"), then the block.
    if (payload.length < 12) return null;
    const skip = new DataView(payload.buffer).getUint32(0);
    const tiffAt = 4 + skip;
    if (tiffAt + 8 > payload.length) return null;
    const order = String.fromCharCode(payload[tiffAt]!, payload[tiffAt + 1]!);
    if (order !== 'II' && order !== 'MM') return null;
    const tiff = payload.subarray(tiffAt);
    const block = new Uint8Array(6 + tiff.length);
    block.set([0x45, 0x78, 0x69, 0x66, 0, 0]);
    block.set(tiff, 6);
    return block;
}

/* Which of `items` a `cdsc` reference in `iref` says describes `primary`; null when none does. */
function describing(
    bytes: Uint8Array,
    view: DataView,
    inner: Box[],
    items: Set<number>,
    primary: number,
): number | null {
    const iref = inner.find((box) => box.type === 'iref');
    if (!iref || iref.start + 4 > iref.end || items.size === 0) return null;
    const width = bytes[iref.start] === 0 ? 2 : 4;
    for (const reference of boxes(bytes, view, iref.start + 4, iref.end) ?? []) {
        if (reference.type !== 'cdsc') continue;
        const fields = new Fields(view, reference.start, reference.end);
        const from = fields.uint(width);
        const count = fields.uint(2);
        if (from === null || count === null || !items.has(from)) continue;
        for (let i = 0; i < count; i++) if (fields.uint(width) === primary) return from;
    }
    return null;
}

/*
 * Every item `iloc` places, by its id (the first entry of one), until the table can't be read further: the
 * spans of the file its data is in, in the file itself or in `idat` (`small`: at most BLOCK_MAX of them
 * together); null when they can't be told. `all`: every item's, null unless each one's can. `from`: where
 * `bytes` is in the file, `size` bytes long.
 */
function itemSpans(
    bytes: Uint8Array,
    view: DataView,
    iloc: Box,
    idat: Box | undefined,
    from: number,
    size: number,
): { small: Map<number, Span[] | null>; all: Span[] | null } {
    const small = new Map<number, Span[] | null>();
    const out: { small: typeof small; all: Span[] | null } = { small, all: null };
    let all: Span[] | null = [];
    const version = bytes[iloc.start]!;
    if (iloc.start + 4 > iloc.end || version > 2) return out;
    const fields = new Fields(view, iloc.start + 4, iloc.end);
    const sizes1 = fields.uint(1);
    const sizes2 = fields.uint(1);
    if (sizes1 === null || sizes2 === null) return out;
    const offsetSize = sizes1 >> 4;
    const lengthSize = sizes1 & 15;
    const baseSize = sizes2 >> 4;
    const indexSize = version === 0 ? 0 : sizes2 & 15;
    const valid = (size: number) => size === 0 || size === 4 || size === 8;
    if (![offsetSize, lengthSize, baseSize, indexSize].every(valid)) return out;
    const items = fields.uint(version < 2 ? 2 : 4);
    if (items === null || items > ITEMS_MAX) return out;
    let extentsSeen = 0;
    for (let item = 0; item < items; item++) {
        const id = fields.uint(version < 2 ? 2 : 4);
        const method = version === 0 ? 0 : (fields.uint(2) ?? -1) & 15;
        const reference = fields.uint(2);
        const base = fields.uint(baseSize);
        const extents = fields.uint(2);
        if (id === null || reference === null || base === null || extents === null) return out;
        extentsSeen += extents;
        if (extentsSeen > EXTENTS_MAX) return out;
        // In the file (0) or in `idat` (1); a reference to another file or item is not followed.
        const here = reference === 0 && (method === 0 || (method === 1 && idat !== undefined));
        const [origin, limit] =
            method === 1 && idat ? [from + idat.start, from + idat.end] : [0, size];
        let spans: Span[] | null = here ? [] : null;
        let total = 0;
        for (let extent = 0; extent < extents; extent++) {
            if (fields.uint(indexSize) === null) return out;
            const offset = fields.uint(offsetSize);
            const length = fields.uint(lengthSize);
            if (offset === null || length === null) return out;
            const start = origin + base + offset;
            total += length;
            if (start + length > limit) spans = null;
            spans?.push([start, start + length]);
        }
        if (spans) all?.push(...spans);
        else all = null;
        if (!small.has(id)) small.set(id, total > BLOCK_MAX ? null : spans);
    }
    return { small, all };
}

/* Whether an ICC profile's description (`desc`, v2 text or v4 multi-localised) names Display P3. */
export function describesDisplayP3(icc: Uint8Array) {
    if (icc.length < 132) return false;
    const view = new DataView(icc.buffer, icc.byteOffset, icc.byteLength);
    const tags = Math.min(view.getUint32(128), 256);
    for (let i = 0; i < tags; i++) {
        const at = 132 + i * 12;
        if (at + 12 > icc.length) return false;
        if (view.getUint32(at) !== 0x64657363) continue; // 'desc'
        const offset = view.getUint32(at + 4);
        const size = Math.min(view.getUint32(at + 8), 1024);
        if (offset + size > icc.length) return false;
        const tag = icc.subarray(offset, offset + size);
        // ASCII in a v2 `desc`, UTF-16BE in a v4 `mluc`: both read as the letters with zeros left out.
        const text = String.fromCharCode(...tag.filter((byte) => byte !== 0));
        return /Display P3/i.test(text);
    }
    return false;
}
