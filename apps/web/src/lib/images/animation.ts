/*
 * Whether an image holds more than one frame (docs/editing-design.md, "As built: image editor"):
 * an animated WebP (VP8X's animation flag, or an ANIM or ANMF chunk), an animated PNG (an acTL
 * chunk), a GIF with more than one image, or a HEIF image sequence (a `moov` box, or a sequence
 * brand). The editor's save writes one frame, and cleaning a photo for sharing too, so such an image
 * is refused before anything is drawn, never edited as a still and its frames lost. Bounded walks over
 * the file's own bytes; a walk that reaches its bound before it could tell (more chunks or boxes than
 * it reads, a brand list longer than the part it reads) answers yes: refused, never taken for a still.
 */

const ascii = (bytes: Uint8Array, at: number, length: number) =>
    String.fromCharCode(...bytes.subarray(at, at + length));
const be32 = (b: Uint8Array, at: number) =>
    ((b[at]! << 24) | (b[at + 1]! << 16) | (b[at + 2]! << 8) | b[at + 3]!) >>> 0;
const le32 = (b: Uint8Array, at: number) =>
    (b[at]! | (b[at + 1]! << 8) | (b[at + 2]! << 16) | (b[at + 3]! << 24)) >>> 0;

/* How many chunks or boxes a walk reads before it gives up telling, and answers yes. */
const MAX_STEPS = 4096;

function webp(bytes: Uint8Array) {
    let at = 12;
    for (let seen = 0; at + 8 <= bytes.length; seen++) {
        if (seen === MAX_STEPS) return true;
        const kind = ascii(bytes, at, 4);
        const length = le32(bytes, at + 4);
        if (kind === 'VP8X' && at + 9 <= bytes.length && bytes[at + 8]! & 0x02) return true;
        if (kind === 'ANIM' || kind === 'ANMF') return true;
        at += 8 + length + (length & 1);
    }
    return false;
}

function png(bytes: Uint8Array) {
    let at = 8;
    for (let seen = 0; at + 8 <= bytes.length; seen++) {
        if (seen === MAX_STEPS) return true;
        const kind = ascii(bytes, at + 4, 4);
        if (kind === 'acTL') return true;
        if (kind === 'IDAT' || kind === 'IEND') return false;
        at += 12 + be32(bytes, at);
    }
    return false;
}

/* A second image descriptor (0x2C) after the first one's data: the blocks walked by their sizes. */
function gif(bytes: Uint8Array) {
    if (bytes.length < 13) return false;
    let at = 13;
    if (bytes[10]! & 0x80) at += 3 * (1 << ((bytes[10]! & 7) + 1));
    let images = 0;
    while (at < bytes.length) {
        const block = bytes[at]!;
        if (block === 0x3b) return false;
        if (block === 0x21) {
            at += 2;
        } else if (block === 0x2c) {
            images++;
            if (images > 1) return true;
            if (at + 10 > bytes.length) return false;
            const flags = bytes[at + 9]!;
            at += 10;
            if (flags & 0x80) at += 3 * (1 << ((flags & 7) + 1));
            at += 1;
        } else return false;
        // Sub-blocks to the terminator.
        while (at < bytes.length && bytes[at] !== 0) at += bytes[at]! + 1;
        at += 1;
    }
    return false;
}

/* The part of a HEIF file's ftyp box whose brands are read; a longer brand list answers yes. */
const BRANDS_READ = 256;

/*
 * A box's size and header length at `at`, as heif.ts reads them: 1 means a 64-bit size follows the
 * type, 0 runs to the end of the file. Null when the size can't be established (cut short, or past
 * what a number here holds): the caller then can't tell, and answers yes.
 */
function boxAt(bytes: Uint8Array, at: number) {
    const size = be32(bytes, at);
    if (size === 1) {
        if (at + 16 > bytes.length) return null;
        const wide = be32(bytes, at + 8) * 2 ** 32 + be32(bytes, at + 12);
        return Number.isSafeInteger(wide) ? { size: wide, header: 16 } : null;
    }
    if (size === 0) return { size: bytes.length - at, header: 8 };
    return { size, header: 8 };
}

function heif(bytes: Uint8Array) {
    const ftyp = boxAt(bytes, 0);
    if (!ftyp || ftyp.size > BRANDS_READ) return true;
    const end = Math.min(ftyp.size, bytes.length);
    const brands = ascii(bytes, ftyp.header, Math.max(0, end - ftyp.header));
    if (/msf1|hevs|avis/.test(brands)) return true;
    let at = 0;
    for (let seen = 0; at + 8 <= bytes.length; seen++) {
        if (seen === 1024) return true;
        const box = boxAt(bytes, at);
        if (!box) return true;
        if (ascii(bytes, at + 4, 4) === 'moov') return true;
        if (box.size < box.header) return false;
        at += box.size;
    }
    return false;
}

export function isAnimated(bytes: Uint8Array) {
    if (bytes.length >= 12 && ascii(bytes, 0, 4) === 'RIFF' && ascii(bytes, 8, 4) === 'WEBP')
        return webp(bytes);
    if (ascii(bytes, 0, 8) === '\x89PNG\r\n\x1a\n') return png(bytes);
    if (ascii(bytes, 0, 6) === 'GIF87a' || ascii(bytes, 0, 6) === 'GIF89a') return gif(bytes);
    if (bytes.length >= 8 && ascii(bytes, 4, 4) === 'ftyp') return heif(bytes);
    return false;
}
