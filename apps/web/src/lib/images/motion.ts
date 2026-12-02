/*
 * Whether a photo carries a video beside its picture (a motion photo), told by its bytes alone, for
 * cleaning (docs/editing-design.md, "As built: cleaned share copies"): cleaning keeps the picture,
 * so such a file is refused, never made a still. Moving images (several frames) are the image
 * editor's `isAnimated` (animation.ts), which cleaning asks as well. Pure, so the phones' twins are
 * held to the same fixtures.
 */

const ascii = (bytes: Uint8Array, at: number, length: number) =>
    String.fromCharCode(...bytes.subarray(at, at + length));
const u32be = (bytes: Uint8Array, at: number) =>
    ((bytes[at]! << 24) | (bytes[at + 1]! << 16) | (bytes[at + 2]! << 8) | bytes[at + 3]!) >>> 0;
/* At most this many top-level boxes of a HEIF file are read. */
const MAX_BOXES = 64;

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
    for (let boxes = 0; boxes < MAX_BOXES && at + 8 <= bytes.length; boxes++) {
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
