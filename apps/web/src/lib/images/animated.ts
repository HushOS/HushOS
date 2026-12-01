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

/* A HEIF file whose brands say it is an image sequence (msf1, hevs, avis), not a still. */
function heifSequence(bytes: Uint8Array) {
    const size = Math.min(u32be(bytes, 0), bytes.length);
    const brands = new Set<string>();
    brands.add(ascii(bytes, 8, 4));
    for (let at = 16; at + 4 <= size; at += 4) brands.add(ascii(bytes, at, 4));
    return ['msf1', 'hevs', 'avis'].some((brand) => brands.has(brand));
}
