import { heifExtras } from './heif';

/*
 * Whether an image may carry a location, in any of the metadata an edit drops: the web's twin of
 * the core's `image_has_location` (crates/hushos-core/src/tools/image_edit.rs), held to the same
 * table (e2e/fixtures/images/edit/edit.json, `locations`) and fuzzed against it
 * (differential.ts --target location). Its EXIF (JPEG, PNG, WebP or HEIF, as the core's
 * `image_exif` reads it) points at a GPS directory with at least one entry; an XMP packet anywhere in
 * the file names GPS coordinates or a place; a JPEG's IPTC names a city, sub-location, state,
 * country or content location; or a PNG holds metadata this doesn't read (a compressed XMP packet, a
 * "Raw profile type" text), taken to hold one. Conservative by design: a false yes asks a question,
 * a false no leaves a place in a shared file's history. Imports only the HEIF reader, so it runs in
 * the image worker on the file's own bytes before anything is decoded.
 */

const ascii = (bytes: Uint8Array, at: number, length: number) =>
    String.fromCharCode(...bytes.subarray(at, at + length));
const be32 = (b: Uint8Array, at: number) =>
    ((b[at]! << 24) | (b[at + 1]! << 16) | (b[at + 2]! << 8) | b[at + 3]!) >>> 0;
const le32 = (b: Uint8Array, at: number) =>
    (b[at]! | (b[at + 1]! << 8) | (b[at + 2]! << 16) | (b[at + 3]! << 24)) >>> 0;

/* The TIFF of the first APP1 "Exif\0\0" before the first scan (the core's `jpeg_exif`). */
function jpegExif(bytes: Uint8Array): Uint8Array | null {
    let at = 2;
    while (at + 4 <= bytes.length) {
        if (bytes[at] !== 0xff) return null;
        const marker = bytes[at + 1]!;
        if (marker === 0xff) {
            at += 1;
            continue;
        }
        if (marker === 0xda || marker === 0xd9) return null;
        const length = (bytes[at + 2]! << 8) | bytes[at + 3]!;
        if (length < 2 || at + 2 + length > bytes.length) return null;
        if (marker === 0xe1 && length >= 8 && ascii(bytes, at + 4, 6) === 'Exif\0\0')
            return bytes.subarray(at + 10, at + 2 + length);
        at += 2 + length;
    }
    return null;
}

/* A PNG's chunks, by their lengths, at most 4,096 (the core's `png_chunks`). */
function pngChunks(bytes: Uint8Array) {
    const out: { kind: string; body: Uint8Array }[] = [];
    let at = 8;
    while (at + 12 <= bytes.length && out.length < 4096) {
        const end = at + 8 + be32(bytes, at);
        if (end + 4 > bytes.length) break;
        out.push({ kind: ascii(bytes, at + 4, 4), body: bytes.subarray(at + 8, end) });
        at = end + 4;
    }
    return out;
}

/* Where a PNG's first IDAT chunk starts, by the chunks' lengths (the core's `png_idat`); null for anything else. */
export function pngIdat(bytes: Uint8Array) {
    if (!startsWith(bytes, '\x89PNG\r\n\x1a\n')) return null;
    for (let at = 8; at + 12 <= bytes.length; at += 12 + be32(bytes, at))
        if (ascii(bytes, at + 4, 4) === 'IDAT') return at;
    return null;
}

/* A RIFF's chunks after its header, at most 4,096 (the core's `riff_chunks`). */
export function riffChunks(bytes: Uint8Array) {
    const out: { kind: string; body: Uint8Array }[] = [];
    let at = 12;
    while (at + 8 <= bytes.length && out.length < 4096) {
        const length = le32(bytes, at + 4);
        const end = at + 8 + length;
        if (end > bytes.length) break;
        out.push({ kind: ascii(bytes, at, 4), body: bytes.subarray(at + 8, end) });
        at = end + (length & 1);
    }
    return out;
}

const startsWith = (bytes: Uint8Array, text: string) => ascii(bytes, 0, text.length) === text;

/*
 * The image's EXIF block as stored, whatever its size (the core's `exif_block`): a PNG's or WebP's
 * isn't held to a JPEG segment. Null when there is none or it doesn't start as TIFF does.
 */
export function exifBlock(bytes: Uint8Array): Uint8Array | null {
    let tiff: Uint8Array | null = null;
    if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) tiff = jpegExif(bytes);
    else if (startsWith(bytes, '\x89PNG\r\n\x1a\n'))
        tiff = pngChunks(bytes).find((chunk) => chunk.kind === 'eXIf')?.body ?? null;
    else if (bytes.length >= 12 && startsWith(bytes, 'RIFF') && ascii(bytes, 8, 4) === 'WEBP') {
        const body = riffChunks(bytes).find((chunk) => chunk.kind === 'EXIF')?.body ?? null;
        tiff = body && startsWith(body, 'Exif\0\0') ? body.subarray(6) : body;
    } else if (bytes.length >= 8 && ascii(bytes, 4, 4) === 'ftyp') {
        const block = heifExtras(bytes).exif;
        tiff = block && block.length >= 6 ? block.subarray(6) : null;
    }
    if (!tiff || tiff.length < 8) return null;
    if (!startsWith(tiff, 'II*\0') && !startsWith(tiff, 'MM\0*')) return null;
    return tiff;
}

/* IFD0's GPS pointer (0x8825), and a directory there with at least one entry (the core's `tiff_has_gps`). */
function tiffHasGps(tiff: Uint8Array) {
    const little = tiff[0] === 0x49 && tiff[1] === 0x49;
    const u16 = (at: number) =>
        at >= 0 && at + 2 <= tiff.length
            ? little
                ? tiff[at]! | (tiff[at + 1]! << 8)
                : (tiff[at]! << 8) | tiff[at + 1]!
            : null;
    const u32 = (at: number) =>
        at >= 0 && at + 4 <= tiff.length ? (little ? le32(tiff, at) : be32(tiff, at)) : null;
    const ifd0 = u32(4);
    if (ifd0 === null) return false;
    const count = Math.min(u16(ifd0) ?? 0, 512);
    for (let entry = 0; entry < count; entry++) {
        const at = ifd0 + 2 + entry * 12;
        if (u16(at) !== 0x8825) continue;
        const gps = u32(at + 8);
        return gps !== null && (u16(gps) ?? 0) > 0;
    }
    return false;
}

const encoder = new TextEncoder();
const bytesOf = (text: string) => encoder.encode(text);

/* An XMP packet: its x:xmpmeta wrapper's namespace, or RDF's, by URI (prefixes are only aliases). */
const XMP_MARKS = [
    'adobe:ns:meta/',
    'http://www.w3.org/1999/02/22-rdf-syntax-ns#',
    'x:xmpmeta',
    'rdf:RDF',
].map(bytesOf);

/*
 * The namespaces whose properties hold a place, by URI, each with its place properties' local
 * names: GPS coordinates (EXIF's), a city, state or country (Photoshop's), a location (IPTC's).
 */
const XMP_PLACES = [
    [
        'http://ns.adobe.com/exif/1.0/',
        [
            'GPSLatitude',
            'GPSLongitude',
            'GPSDestLatitude',
            'GPSDestLongitude',
            'GPSAreaInformation',
        ],
    ],
    ['http://ns.adobe.com/photoshop/1.0/', ['City', 'State', 'Country']],
    ['http://iptc.org/std/Iptc4xmpCore/1.0/xmlns/', ['Location', 'CountryCode']],
    ['http://iptc.org/std/Iptc4xmpExt/2008-02-29/', ['LocationCreated', 'LocationShown']],
] as const;

function contains(haystack: Uint8Array, needle: Uint8Array) {
    const first = needle[0];
    if (first === undefined) return true;
    for (let at = haystack.indexOf(first); at >= 0; at = haystack.indexOf(first, at + 1)) {
        let i = 1;
        while (i < needle.length && haystack[at + i] === needle[i]) i++;
        if (i === needle.length) return true;
    }
    return false;
}

/* Whether there is an XMP packet in `bytes` (the core's `is_xmp`). */
export const isXmp = (bytes: Uint8Array) => XMP_MARKS.some((mark) => contains(bytes, mark));

/* A local name as XMP writes a property: after a prefix (`ps:City`) or as a default-namespace element (`<City`). */
const property = (bytes: Uint8Array, local: string) =>
    contains(bytes, bytesOf(`:${local}`)) || contains(bytes, bytesOf(`<${local}`));

/*
 * An XMP packet anywhere in the file, and a place property of one of the place namespaces,
 * whatever prefix the packet bound it to (the core's `xmp_location`).
 */
export function xmpLocation(bytes: Uint8Array) {
    return (
        isXmp(bytes) &&
        XMP_PLACES.some(
            ([namespace, names]) =>
                contains(bytes, bytesOf(namespace)) && names.some((name) => property(bytes, name)),
        )
    );
}

/* IPTC datasets of record 2 that name a place: content location (26, 27), city (90), sub-location (92), state (95), country (100, 101). */
export const IPTC_PLACES = new Set([26, 27, 90, 92, 95, 100, 101]);

export function iptcPlace(records: Uint8Array) {
    let at = 0;
    while (at + 5 <= records.length) {
        if (records[at] !== 0x1c) return false;
        const record = records[at + 1]!;
        const dataset = records[at + 2]!;
        const size = (records[at + 3]! << 8) | records[at + 4]!;
        // An extended dataset can't be read here: taken to name a place.
        if (size & 0x8000) return true;
        if (record === 2 && IPTC_PLACES.has(dataset) && size > 0) return true;
        at += 5 + size;
    }
    return false;
}

export function photoshopIptcPlace(resources: Uint8Array) {
    let at = 0;
    let seen = 0;
    while (at + 12 <= resources.length && seen < 1024) {
        seen++;
        if (ascii(resources, at, 4) !== '8BIM') return false;
        const id = (resources[at + 4]! << 8) | resources[at + 5]!;
        const name = resources[at + 6]!;
        const sizeAt = at + 6 + 1 + name + ((1 + name) & 1);
        if (sizeAt + 4 > resources.length) return false;
        const size = be32(resources, sizeAt);
        const dataAt = sizeAt + 4;
        if (dataAt + size > resources.length) return false;
        if (id === 0x0404 && iptcPlace(resources.subarray(dataAt, dataAt + size))) return true;
        at = dataAt + size + (size & 1);
    }
    return false;
}

function jpegIptcLocation(bytes: Uint8Array) {
    if (bytes[0] !== 0xff || bytes[1] !== 0xd8) return false;
    let at = 2;
    while (at + 4 <= bytes.length) {
        if (bytes[at] !== 0xff) return false;
        const marker = bytes[at + 1]!;
        if (marker === 0xff) {
            at += 1;
            continue;
        }
        if (marker === 0xda || marker === 0xd9) return false;
        const length = (bytes[at + 2]! << 8) | bytes[at + 3]!;
        if (length < 2 || at + 2 + length > bytes.length) return false;
        const body = bytes.subarray(at + 4, at + 2 + length);
        if (
            marker === 0xed &&
            ascii(body, 0, 14) === 'Photoshop 3.0\0' &&
            photoshopIptcPlace(body.subarray(14))
        )
            return true;
        at += 2 + length;
    }
    return false;
}

export function pngUnreadMetadata(bytes: Uint8Array) {
    if (!startsWith(bytes, '\x89PNG\r\n\x1a\n')) return false;
    let at = 8;
    let seen = 0;
    while (at + 12 <= bytes.length && seen < 4096) {
        seen++;
        const end = at + 8 + be32(bytes, at);
        if (end + 4 > bytes.length) return false;
        const kind = ascii(bytes, at + 4, 4);
        const body = bytes.subarray(at + 8, end);
        if (kind === 'tEXt' || kind === 'zTXt' || kind === 'iTXt') {
            const nul = body.indexOf(0);
            const keyword = ascii(body, 0, nul < 0 ? body.length : nul);
            if (keyword.startsWith('Raw profile type')) return true;
            if (keyword === 'XML:com.adobe.xmp') {
                const compressed =
                    kind === 'zTXt' || (kind === 'iTXt' && body[keyword.length + 1] === 1);
                if (compressed) return true;
            }
        }
        at = end + 4;
    }
    return false;
}

/* The places besides EXIF a location may be in: XMP, a JPEG's IPTC, a PNG's text this doesn't read. */
const locationBesideExif = (bytes: Uint8Array) =>
    xmpLocation(bytes) || jpegIptcLocation(bytes) || pngUnreadMetadata(bytes);

export function hasLocation(bytes: Uint8Array) {
    // The EXIF block whole, however large: its directories are walked within it.
    const tiff = exifBlock(bytes);
    return (tiff !== null && tiffHasGps(tiff)) || locationBesideExif(bytes);
}
