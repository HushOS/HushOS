/*
 * The JPEG segment cutter (docs/file-tools-design.md, feature (b)): what a picture needs, and
 * nothing that says where or with what it was taken. A PDF reader shows no image metadata, so
 * a location riding along inside a PDF would be invisible to the person who shares it.
 *
 * It walks every segment, between the scans of a progressive JPEG too, and keeps the frame
 * header, the tables, the restart interval and the scans, each as long as what it holds and no
 * longer, plus two application segments: APP0 `JFIF` (rewritten without its thumbnail) and APP14
 * `Adobe` (how CMYK is stored).
 * Every other application segment (EXIF, XMP, IPTC, MPF, makers' own) and every comment is cut,
 * and so is anything after the end of the image (a second picture, as MPF files carry). The
 * scans are copied unchanged, so the picture is the same to the bit.
 *
 * The colour profile (APP2 `ICC_PROFILE`) is cut too and handed over on its own: the PDF says what
 * colours an image is in, and a reader asks it, not the JPEG.
 *
 * The orientation the first EXIF block names is read before it goes, so the page can turn the
 * picture instead of re-encoding it.
 *
 * Its twin is `cut_jpeg` in crates/hushos-core/src/tools/images_pdf.rs; both are held to
 * e2e/fixtures/images/expected.json, whose expected outputs make.py works out on its own, and fuzzed
 * against each other (lib/images/differential.ts --target jpeg). Pure: it runs in the PDF tools worker.
 */

import { declaredProfile } from '@/lib/images/icc';

export type JpegRefusal = 'damaged' | 'unsupported';

export class JpegRefused extends Error {
    constructor(readonly code: JpegRefusal) {
        super(code);
        this.name = 'JpegRefused';
    }
}

export type CutJpeg = {
    bytes: Uint8Array;
    /* As stored, before the orientation. */
    width: number;
    height: number;
    /* 1 (grey), 3 (colour) or 4 (CMYK). */
    components: 1 | 3 | 4;
    /* The EXIF orientation, 1 to 8; 1 when there is none or it can't be read. */
    orientation: number;
    /* An APP14 Adobe segment was kept. */
    adobe: boolean;
    /* Its colour profile, when it has a whole one that fits it. */
    icc: Uint8Array | null;
};

const startsWith = (bytes: Uint8Array, prefix: string) => {
    if (bytes.length < prefix.length) return false;
    for (let i = 0; i < prefix.length; i++) if (bytes[i] !== prefix.charCodeAt(i)) return false;
    return true;
};

/* What is kept of an application segment or comment, by marker and identifier. */
function keeps(marker: number, payload: Uint8Array) {
    if (marker === 0xe0) return startsWith(payload, 'JFIF\0');
    if (marker === 0xee) return startsWith(payload, 'Adobe');
    return false;
}

/*
 * How many codes a Huffman table has, by how many it has of each length, 1 to 16 bits; null for a table there
 * can't be: more codes than symbols a byte names, or as many of a length as it has left or more (the code of
 * ones alone is no symbol's, and libjpeg takes no table with one).
 */
function codesOf(lengths: Uint8Array): number | null {
    let codes = 0;
    let left = 1;
    for (const count of lengths) {
        left = left * 2 - count;
        codes += count;
        if (left < 1) return null;
    }
    return codes <= 256 ? codes : null;
}

/*
 * How much of a picture's own segment is what it holds, by its marker: a frame's and a scan's components (as many
 * as the frame's `components` at most), the restart interval, whole tables one after another. Less than it says
 * where something was put after them; null when it doesn't hold even one.
 */
function held(marker: number, payload: Uint8Array, components: number): number | null {
    const whole = (size: number) => (size <= payload.length ? size : null);
    if (marker >= 0xc0 && marker <= 0xc2) return whole(6 + 3 * (payload[5] ?? 0));
    if (marker === 0xdd) return whole(2);
    if (marker === 0xda) {
        const count = payload[0] ?? 0;
        return count >= 1 && count <= components ? whole(4 + 2 * count) : null;
    }
    let at = 0;
    while (at < payload.length) {
        const [kind, id] = [payload[at]! >> 4, payload[at]! & 15];
        if (kind > 1 || id > 3) break;
        let size = 1 + 64 * (kind + 1);
        if (marker === 0xc4) {
            const codes = codesOf(payload.subarray(at + 1, at + 17));
            if (codes === null) break;
            size = 17 + codes;
        }
        if (at + size > payload.length) break;
        at += size;
    }
    return at || null;
}

/* The orientation an EXIF block's first image directory gives, if it gives one that makes sense. */
export function exifOrientation(tiff: Uint8Array): number | null {
    if (tiff.length < 8) return null;
    let little: boolean;
    if (tiff[0] === 0x49 && tiff[1] === 0x49) little = true;
    else if (tiff[0] === 0x4d && tiff[1] === 0x4d) little = false;
    else return null;
    const view = new DataView(tiff.buffer, tiff.byteOffset, tiff.byteLength);
    const u16 = (at: number) => (at + 2 <= tiff.length ? view.getUint16(at, little) : null);
    const u32 = (at: number) => (at + 4 <= tiff.length ? view.getUint32(at, little) : null);
    if (u16(2) !== 42) return null;
    const directory = u32(4);
    if (directory === null) return null;
    const entries = u16(directory);
    if (entries === null) return null;
    for (let index = 0; index < entries; index++) {
        const entry = directory + 2 + index * 12;
        const tag = u16(entry);
        if (tag === null) return null;
        if (tag !== 0x0112) continue;
        // SHORT, one value, held in the entry itself.
        if (u16(entry + 2) !== 3 || u32(entry + 4) !== 1) return null;
        const value = u16(entry + 8);
        return value !== null && value >= 1 && value <= 8 ? value : null;
    }
    return null;
}

/* Grows as segments are kept: never larger than the input plus an end marker. */
class Out {
    bytes: Uint8Array;
    length = 0;
    constructor(capacity: number) {
        this.bytes = new Uint8Array(capacity);
    }
    push(part: Uint8Array) {
        this.bytes.set(part, this.length);
        this.length += part.length;
    }
    pushBytes(...values: number[]) {
        for (const value of values) this.bytes[this.length++] = value;
    }
}

/* Cuts a JPEG's metadata without touching its picture; throws JpegRefused. */
export function cutJpeg(input: Uint8Array): CutJpeg {
    const damaged = () => new JpegRefused('damaged');
    const unsupported = () => new JpegRefused('unsupported');
    if (input.length < 4 || input[0] !== 0xff || input[1] !== 0xd8) throw damaged();
    const out = new Out(input.length + 2);
    out.pushBytes(0xff, 0xd8);
    let pos = 2;
    let frame: { width: number; height: number; components: 1 | 3 | 4 } | null = null;
    // undefined: no EXIF block met yet; null: the first one named no orientation.
    let orientation: number | null | undefined;
    let adobe = false;
    // The profile's chunks by number, as many as the first says; null once they can't add up to one.
    let profile: (Uint8Array | null)[] | null = [];
    let scanned = false;
    // The cut JPEG, ended with its end-of-image marker (one the file stopped short of is added).
    const ended = (): CutJpeg => {
        out.pushBytes(0xff, 0xd9);
        if (!frame) throw damaged();
        return {
            bytes: out.bytes.subarray(0, out.length),
            width: frame.width,
            height: frame.height,
            components: frame.components,
            orientation: orientation ?? 1,
            adobe,
            icc: profile && iccProfile(profile, frame.components),
        };
    };
    for (;;) {
        // Between segments: a marker, after any number of fill bytes. A file that stops here
        // after a scan keeps what is there.
        if (pos >= input.length) {
            if (scanned) return ended();
            throw damaged();
        }
        if (input[pos] !== 0xff) throw damaged();
        while (pos < input.length && input[pos] === 0xff) pos++;
        if (pos >= input.length) {
            if (scanned) return ended();
            throw damaged();
        }
        const marker = input[pos]!;
        pos++;
        if (marker === 0xd9) {
            // The end of the image; anything after it (a second picture) is cut.
            if (scanned) return ended();
            throw damaged();
        }
        if (marker === 0x00 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8))
            throw damaged();
        if (pos + 2 > input.length) throw damaged();
        const length = (input[pos]! << 8) | input[pos + 1]!;
        if (length < 2 || pos + length > input.length) throw damaged();
        const payload = input.subarray(pos + 2, pos + length);
        const segmentEnd = pos + length;
        let keep: boolean;
        if (marker >= 0xc0 && marker <= 0xc2) {
            if (frame || payload.length < 6) throw damaged();
            const precision = payload[0]!;
            const height = (payload[1]! << 8) | payload[2]!;
            const width = (payload[3]! << 8) | payload[4]!;
            const components = payload[5]!;
            if (
                precision !== 8 ||
                (components !== 1 && components !== 3 && components !== 4) ||
                height === 0
            )
                throw unsupported();
            if (width === 0) throw damaged();
            frame = { width, height, components };
            keep = true;
        } else if (
            // Lossless, hierarchical, arithmetic coding and their tables, and markers set apart
            // for extensions: real JPEGs, but not ones a PDF reader can be counted on to show.
            marker === 0xc3 ||
            (marker >= 0xc5 && marker <= 0xcf) ||
            marker === 0xdc ||
            marker === 0xde ||
            marker === 0xdf ||
            (marker >= 0xf0 && marker <= 0xfd)
        ) {
            throw unsupported();
        } else if (marker === 0xc4 || marker === 0xdb || marker === 0xdd) {
            keep = true;
        } else if (marker === 0xda) {
            if (!frame) throw damaged();
            keep = true;
        } else if ((marker >= 0xe0 && marker <= 0xef) || marker === 0xfe) {
            if (marker === 0xe1 && orientation === undefined && startsWith(payload, 'Exif\0\0')) {
                // The first EXIF block decides, as browsers decide; a broken one says upright.
                orientation = exifOrientation(payload.subarray(6));
            }
            // One too short to number a chunk is passed by. Nothing is collected past a chunk that doesn't fit.
            const chunk = marker === 0xe2 && !scanned && payload.length >= 14;
            if (chunk && profile && startsWith(payload, 'ICC_PROFILE\0') && !adds(profile, payload))
                profile = null;
            keep = keeps(marker, payload);
            if (keep && marker === 0xee) {
                // Adobe's marker, rewritten to its 12 bytes ("Adobe", version, two flags, the colour
                // transform): anything an application put after them goes. One too short goes whole.
                if (payload.length >= 12) {
                    adobe = true;
                    out.pushBytes(0xff, 0xee, 0x00, 0x0e);
                    out.push(payload.subarray(0, 12));
                }
                keep = false;
            }
            if (keep && marker === 0xe0) {
                // JFIF's header, rewritten to its 16 bytes with no thumbnail (a second picture the
                // page never shows): version, units and density kept. One too short to be JFIF goes.
                if (payload.length >= 14) {
                    out.pushBytes(0xff, 0xe0, 0x00, 0x10);
                    out.push(payload.subarray(0, 12));
                    out.pushBytes(0x00, 0x00);
                }
                keep = false;
            }
        } else {
            throw damaged();
        }
        if (keep) {
            const size = held(marker, payload, frame?.components ?? 0);
            if (size === null) throw damaged();
            out.pushBytes(0xff, marker, (size + 2) >> 8, (size + 2) & 0xff);
            out.push(payload.subarray(0, size));
        }
        pos = segmentEnd;
        if (marker !== 0xda) continue;
        // The scan's data, copied as it is up to the next marker: stuffed zeros and restart
        // markers are part of it; a fill byte before a marker is not.
        scanned = true;
        for (;;) {
            const found = input.indexOf(0xff, pos);
            if (found < 0) {
                out.push(input.subarray(pos));
                return ended();
            }
            out.push(input.subarray(pos, found));
            pos = found;
            if (pos + 1 >= input.length) return ended();
            const next = input[pos + 1]!;
            if (next === 0x00 || (next >= 0xd0 && next <= 0xd7)) {
                out.push(input.subarray(pos, pos + 2));
                pos += 2;
            } else if (next === 0xff) {
                pos += 1;
            } else break;
        }
    }
}

/* Puts one ICC chunk with those before it; false for one that isn't numbered 1 to the same count, or comes twice. */
function adds(chunks: (Uint8Array | null)[], payload: Uint8Array) {
    const [seq, total] = [payload[12]!, payload[13]!];
    if (chunks.length === 0) for (let i = 0; i < total; i++) chunks.push(null);
    if (total !== chunks.length || seq === 0 || seq > total || chunks[seq - 1]) return false;
    chunks[seq - 1] = payload.subarray(14);
    return true;
}

/* The first `length` bytes of the chunks one after another, zeros where they end before. */
function first(chunks: Uint8Array[], length: number) {
    const bytes = new Uint8Array(length);
    let at = 0;
    for (const chunk of chunks) {
        const part = chunk.subarray(0, length - at);
        bytes.set(part, at);
        at += part.length;
    }
    return bytes;
}

/*
 * The colour profile a JPEG's APP2 `ICC_PROFILE` segments hold before its first scan, when the PDF may use it as
 * the image's colour space: every chunk there, the profile whole as its header declares it (icc.ts: without
 * whatever comes after it), and its colour space (`GRAY`, `RGB `, `CMYK`) matching the image's components. Null
 * otherwise, and the writer uses the device space.
 */
function iccProfile(chunks: (Uint8Array | null)[], components: number): Uint8Array | null {
    if (!chunks.every((chunk) => chunk !== null)) return null;
    // Only what it declares is copied: a file can hold megabytes after it, and the PDF keeps the buffer to its end.
    const length = new DataView(first(chunks, 4).buffer).getUint32(0);
    if (length > chunks.reduce((sum, chunk) => sum + chunk.length, 0)) return null;
    const profile = declaredProfile(first(chunks, length));
    const space = profile && String.fromCharCode(...profile.subarray(16, 20));
    const n = space === 'GRAY' ? 1 : space === 'RGB ' ? 3 : space === 'CMYK' ? 4 : 0;
    return n === components ? profile : null;
}
