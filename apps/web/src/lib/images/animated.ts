/*
 * Whether an image's bytes hold more than one picture to show in turn: an animated WebP, an
 * animated PNG (APNG), a GIF of several frames, or a HEIF image sequence. The image module decodes
 * one frame and writes one, so cleaning such a file (docs/editing-design.md, "As built: cleaned
 * share copies") would keep only its first frame; it is refused instead, by what the bytes say and
 * never by the name or type. Reads only the container's own structure, bounded by the bytes; a
 * file cut short is taken for animated when what was read already says so, else for still (the
 * decoder then refuses it as damaged). Pure, so the phones' twins are held to the same cases.
 */

const ascii = (bytes: Uint8Array, at: number, length: number) =>
    String.fromCharCode(...bytes.subarray(at, at + length));
const u32be = (bytes: Uint8Array, at: number) =>
    ((bytes[at]! << 24) | (bytes[at + 1]! << 16) | (bytes[at + 2]! << 8) | bytes[at + 3]!) >>> 0;
const u32le = (bytes: Uint8Array, at: number) =>
    (bytes[at]! | (bytes[at + 1]! << 8) | (bytes[at + 2]! << 16) | (bytes[at + 3]! << 24)) >>> 0;

const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

export function isAnimated(bytes: Uint8Array): boolean {
    if (bytes.length >= 12 && ascii(bytes, 0, 4) === 'RIFF' && ascii(bytes, 8, 4) === 'WEBP')
        return webpAnimated(bytes);
    if (bytes.length >= 8 && PNG.every((value, i) => bytes[i] === value)) return pngAnimated(bytes);
    if (bytes.length >= 6 && ascii(bytes, 0, 4) === 'GIF8') return gifFrames(bytes) > 1;
    if (bytes.length >= 12 && ascii(bytes, 4, 4) === 'ftyp') return heifSequence(bytes);
    return false;
}

/* The extended header's animation flag, or an animation frame chunk anywhere. */
function webpAnimated(bytes: Uint8Array) {
    for (let at = 12; at + 8 <= bytes.length;) {
        const type = ascii(bytes, at, 4);
        const size = u32le(bytes, at + 4);
        if (type === 'VP8X' && at + 9 <= bytes.length && (bytes[at + 8]! & 0x02) !== 0) return true;
        if (type === 'ANIM' || type === 'ANMF') return true;
        at += 8 + size + (size & 1);
    }
    return false;
}

/* An animation control chunk (acTL) before the first image data. */
function pngAnimated(bytes: Uint8Array) {
    for (let at = 8; at + 8 <= bytes.length;) {
        const length = u32be(bytes, at);
        const type = ascii(bytes, at + 4, 4);
        if (type === 'acTL') return true;
        if (type === 'IDAT' || type === 'IEND') return false;
        at += 12 + length;
    }
    return false;
}

/* How many image descriptors a GIF holds, walking its blocks; stops counting past two. */
function gifFrames(bytes: Uint8Array) {
    let at = 13;
    if (bytes.length < 13) return 0;
    if (bytes[10]! & 0x80) at += 3 * (1 << ((bytes[10]! & 0x07) + 1));
    let frames = 0;
    const skipSubBlocks = () => {
        while (at < bytes.length) {
            const size = bytes[at]!;
            at += 1;
            if (size === 0) return;
            at += size;
        }
    };
    while (at < bytes.length && frames < 2) {
        const block = bytes[at]!;
        if (block === 0x3b) break;
        if (block === 0x21) {
            at += 2;
            skipSubBlocks();
        } else if (block === 0x2c) {
            frames++;
            if (at + 10 > bytes.length) break;
            const flags = bytes[at + 9]!;
            at += 10;
            if (flags & 0x80) at += 3 * (1 << ((flags & 0x07) + 1));
            at += 1;
            skipSubBlocks();
        } else break;
    }
    return frames;
}

/* At most this many compatible brands are read; a longer list is taken for a sequence. */
const MAX_BRANDS = 64;
const SEQUENCE_BRANDS = ['msf1', 'hevs', 'avis'];

/*
 * A HEIF file whose brands say it is an image sequence (msf1, hevs, avis), not a still. Each brand
 * is compared where it lies, never collected, and only so many are read: a file claiming more is
 * refused rather than walked.
 */
function heifSequence(bytes: Uint8Array) {
    const size = Math.min(u32be(bytes, 0), bytes.length);
    if (SEQUENCE_BRANDS.includes(ascii(bytes, 8, 4))) return true;
    let read = 0;
    for (let at = 16; at + 4 <= size; at += 4) {
        if (++read > MAX_BRANDS) return true;
        if (SEQUENCE_BRANDS.includes(ascii(bytes, at, 4))) return true;
    }
    return false;
}

/*
 * Whether a photo carries a video beside its picture: a motion photo as a Pixel or a Samsung phone
 * writes one, a JPEG with a short MP4 after it (named in its XMP, GCamera:MotionPhoto or the older
 * MicroVideo set to 1, or marked by Samsung's MotionPhoto_Data trailer), or a HEIF one with its
 * video in an mpvd box. Cleaning keeps only the picture, and a replacement would delete the only
 * version with the video in it, so such a file is refused, never quietly made a still. Bounded by
 * the bytes: one pass over the JPEG's header segments, one search for each trailer mark.
 */
export function isMotionPhoto(bytes: Uint8Array): boolean {
    if (bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8) return jpegMotion(bytes);
    if (bytes.length >= 12 && ascii(bytes, 4, 4) === 'ftyp') return heifMotion(bytes);
    return false;
}

const XMP_SIGNATURE = 'http://ns.adobe.com/xap/1.0/\0';
const latin1 = new TextDecoder('latin1');
const VIDEO_BRANDS = new Set([
    'mp41',
    'mp42',
    'isom',
    'iso2',
    'iso4',
    'iso5',
    'iso6',
    'avc1',
    'qt  ',
]);

function jpegMotion(bytes: Uint8Array) {
    let at = 2;
    let scan = bytes.length;
    while (at + 4 <= bytes.length) {
        if (bytes[at] !== 0xff) break;
        const marker = bytes[at + 1]!;
        if (marker === 0xff) {
            at += 1;
            continue;
        }
        if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
            at += 2;
            continue;
        }
        if (marker === 0xda || marker === 0xd9) {
            scan = at;
            break;
        }
        const length = (bytes[at + 2]! << 8) | bytes[at + 3]!;
        const start = at + 4;
        const end = Math.min(at + 2 + length, bytes.length);
        if (
            marker === 0xe1 &&
            end - start > XMP_SIGNATURE.length &&
            ascii(bytes, start, XMP_SIGNATURE.length) === XMP_SIGNATURE &&
            xmpSaysMotion(latin1.decode(bytes.subarray(start, end)))
        )
            return true;
        if (length < 2) break;
        at += 2 + length;
    }
    // The video itself, after the picture: Samsung's mark, or an MP4 file's own header.
    return find(bytes, 'MotionPhoto_Data', scan) >= 0 || trailingVideo(bytes, scan);
}

/* GCamera:MotionPhoto="1", GCamera:MicroVideo="1", or either as an element, with any prefix. */
function xmpSaysMotion(xmp: string) {
    return /(?:MotionPhoto|MicroVideo)(?:="1"|>1<)/.test(xmp);
}

/* An ftyp box with a video brand, its size sane, anywhere from `from` on. */
function trailingVideo(bytes: Uint8Array, from: number) {
    for (
        let at = find(bytes, 'ftyp', Math.max(from, 4));
        at >= 0;
        at = find(bytes, 'ftyp', at + 1)
    ) {
        if (at + 8 > bytes.length) break;
        const size = u32be(bytes, at - 4);
        if (size >= 16 && size <= 4096 && VIDEO_BRANDS.has(ascii(bytes, at + 4, 4))) return true;
    }
    return false;
}

/* A HEIF motion photo keeps its video in a top-level mpvd box; only the first boxes are read. */
function heifMotion(bytes: Uint8Array) {
    let at = 0;
    for (let boxes = 0; boxes < MAX_BRANDS && at + 8 <= bytes.length; boxes++) {
        let size = u32be(bytes, at);
        if (ascii(bytes, at + 4, 4) === 'mpvd') return true;
        if (size === 1) {
            if (at + 16 > bytes.length) break;
            const high = u32be(bytes, at + 8);
            if (high !== 0) break;
            size = u32be(bytes, at + 12);
        }
        if (size === 0 || size < 8) break;
        at += size;
    }
    return false;
}

/* The first index at or after `from` where `text` (ASCII) lies in `bytes`, or -1. */
function find(bytes: Uint8Array, text: string, from: number) {
    const first = text.charCodeAt(0);
    for (let at = bytes.indexOf(first, from); at >= 0; at = bytes.indexOf(first, at + 1)) {
        if (at + text.length > bytes.length) return -1;
        let match = true;
        for (let i = 1; i < text.length; i++)
            if (bytes[at + i] !== text.charCodeAt(i)) {
                match = false;
                break;
            }
        if (match) return at;
    }
    return -1;
}
