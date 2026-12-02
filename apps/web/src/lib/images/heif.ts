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

type Box = { type: string; start: number; end: number };

const NONE: HeifExtras = { icc: null, wide: false, exif: null };

function boxes(bytes: Uint8Array, view: DataView, start: number, end: number): Box[] | null {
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
    for (const colr of primaryProperties(bytes, view, find('iprp'), primary, 'colr')) {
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

/* The primary image's stored size (`ispe`), and whether it is turned a quarter to be shown (`irot`). */
export function heifSize(bytes: Uint8Array) {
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
    const [ispe] = primaryProperties(bytes, view, iprp, primary, 'ispe');
    const [irot] = primaryProperties(bytes, view, iprp, primary, 'irot');
    if (!ispe || ispe.start + 12 > ispe.end) return null;
    return {
        width: view.getUint32(ispe.start + 4),
        height: view.getUint32(ispe.start + 8),
        turned: irot !== undefined && irot.start < irot.end && (bytes[irot.start]! & 1) === 1,
    };
}

/* The `type` properties the item `primary` is associated with, in `ipma`'s order. */
function primaryProperties(
    bytes: Uint8Array,
    view: DataView,
    iprp: Box | undefined,
    primary: number,
    type: string,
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
            if (property?.type === type) found.push(property);
        }
    }
    return found;
}

/* A part of the file, from its first byte to past its last. */
export type Span = readonly [start: number, end: number];

/*
 * Where a HEIF keeps its metadata: the spans that hold the primary image's `Exif` item (the one whose
 * `cdsc` reference in `iref` names the primary item, so in a collection another picture's camera or
 * place never comes along) and every `mime` item (XMP), from `iloc`, in the file or in `idat`.
 * `bytes`: the file, or its part up to the end of `meta` (photo-info.ts reads no more at first);
 * `size`: the whole file's. `lost`: a `mime` item whose place couldn't be worked out, or past the bound.
 */
export function heifMetadata(
    bytes: Uint8Array,
    size: number,
): { exif: Span[] | null; mime: Span[][]; lost: boolean } | null {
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
    const entriesStart = iinf.start + 4 + (bytes[iinf.start] === 0 ? 2 : 4);
    if (primary === null || entriesStart > iinf.end) return null;
    const exifItems = new Set<number>();
    const mimeItems: number[] = [];
    for (const infe of boxes(bytes, view, entriesStart, iinf.end) ?? []) {
        if (infe.type !== 'infe' || infe.start + 4 > infe.end) continue;
        const version = bytes[infe.start]!;
        if (version < 2) continue;
        const fields = new Fields(view, infe.start + 4, infe.end);
        const id = fields.uint(version === 2 ? 2 : 4);
        if (id === null || fields.uint(2) === null || fields.at + 4 > infe.end) continue;
        const type = String.fromCharCode(...bytes.subarray(fields.at, fields.at + 4));
        if (type === 'Exif') exifItems.add(id);
        else if (type === 'mime') mimeItems.push(id);
    }
    const idat = find('idat');
    const spans = (id: number) => itemSpans(bytes, view, iloc, idat, id, size);
    const exifId = describing(bytes, view, inner, exifItems, primary);
    const mime = mimeItems.map(spans);
    return {
        exif: exifId === null ? null : spans(exifId),
        mime: mime.filter((item) => item !== null),
        lost: mime.includes(null),
    };
}

/* The primary image's `Exif` item, as libvips's exif-data. */
function exifBlock(bytes: Uint8Array): Uint8Array | null {
    const spans = heifMetadata(bytes, bytes.length)?.exif;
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

/* The spans of the file an item's data is in, at most BLOCK_MAX of them together; null when they can't be told. */
function itemSpans(
    bytes: Uint8Array,
    view: DataView,
    iloc: Box,
    idat: Box | undefined,
    id: number,
    size: number,
): Span[] | null {
    if (iloc.start + 4 > iloc.end) return null;
    const version = bytes[iloc.start]!;
    if (version > 2) return null;
    const fields = new Fields(view, iloc.start + 4, iloc.end);
    const sizes1 = fields.uint(1);
    const sizes2 = fields.uint(1);
    if (sizes1 === null || sizes2 === null) return null;
    const offsetSize = sizes1 >> 4;
    const lengthSize = sizes1 & 15;
    const baseSize = sizes2 >> 4;
    const indexSize = version === 0 ? 0 : sizes2 & 15;
    const valid = (size: number) => size === 0 || size === 4 || size === 8;
    if (![offsetSize, lengthSize, baseSize, indexSize].every(valid)) return null;
    const items = fields.uint(version < 2 ? 2 : 4);
    if (items === null || items > ITEMS_MAX) return null;
    let extentsSeen = 0;
    for (let item = 0; item < items; item++) {
        const itemId = fields.uint(version < 2 ? 2 : 4);
        const method = version === 0 ? 0 : (fields.uint(2) ?? -1) & 15;
        const reference = fields.uint(2);
        const base = fields.uint(baseSize);
        const extents = fields.uint(2);
        if (itemId === null || reference === null || base === null || extents === null) return null;
        extentsSeen += extents;
        if (extentsSeen > EXTENTS_MAX) return null;
        const wanted = itemId === id;
        const parts: [number, number][] = [];
        for (let extent = 0; extent < extents; extent++) {
            if (fields.uint(indexSize) === null) return null;
            const offset = fields.uint(offsetSize);
            const length = fields.uint(lengthSize);
            if (offset === null || length === null) return null;
            // Another item's extents are stepped over, never kept.
            if (wanted) parts.push([base + offset, length]);
        }
        if (itemId !== id) continue;
        // In the file (0) or in `idat` (1); a reference to another file or item is not followed.
        if (reference !== 0 || (method !== 0 && method !== 1)) return null;
        const [origin, limit] = method === 0 ? [0, size] : idat ? [idat.start, idat.end] : [0, 0];
        let total = 0;
        const out: Span[] = [];
        for (const [offset, length] of parts) {
            const start = origin + offset;
            total += length;
            if (start < origin || start + length > limit || total > BLOCK_MAX) return null;
            out.push([start, start + length]);
        }
        return out;
    }
    return null;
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
