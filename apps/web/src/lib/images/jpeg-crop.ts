/*
 * A JPEG cropped without re-encoding (docs/editing-design.md, section 2, "The engine": "a crop-only
 * edit of a JPEG is lossless (whole-block crop) where the crop box allows it"). libvips can't do it,
 * so this does what jpegtran's -crop does, for the JPEGs phones and cameras write: baseline or
 * extended sequential Huffman, 8-bit, one interleaved scan (or one component), with or without
 * restart markers. The entropy-coded data is decoded to its DCT coefficients, the blocks inside
 * the crop are kept as they are, and they are coded again with Huffman tables made for them: the
 * pixels are the source's, bit for bit, never decoded and encoded again.
 *
 * Only where nothing outside the crop survives: its left and top edges on the block grid (an MCU,
 * 16 pixels for a 4:2:0 photo), and its right and bottom edges on the grid too or at the image's own
 * edge. A partial block at a cut edge would carry up to 15 pixels of what was cropped away inside
 * the file, invisible but there, so such a crop is re-encoded instead (the editor snaps its box to
 * the grid for these JPEGs, so it rarely is).
 *
 * The output keeps only the colour profile's bytes; everything else in it is written here from the
 * values that decide how the pixels decode: the quantization tables the picture uses, Adobe's colour
 * transform, a fresh JFIF header. No segment of the source is copied, so nothing rides along in one (a
 * longer APP14, an unused table): no EXIF, XMP, IPTC, comments, JFIF thumbnail or trailing pictures
 * (MPF); the details an edit keeps are written into it afterwards (details.ts). A JPEG with an EXIF orientation other than upright is never cropped here:
 * its edit turns the pixels, which a whole-block crop can't.
 *
 * Anything it doesn't take (progressive, arithmetic, 12-bit, several scans, a damaged stream) is
 * null, and the edit goes through libvips. Runs in the image worker; pure, so tested in Node.
 */
import { declaredProfile } from './icc';

export type JpegGrid = {
    /* The block grid a lossless crop keeps to: the MCU's size in pixels. */
    width: number;
    height: number;
    /* The picture's size, as the frame header says. */
    imageWidth: number;
    imageHeight: number;
};

type Component = { id: number; h: number; v: number; tq: number; td: number; ta: number };
type Huffman = { maxcode: Int32Array; valptr: Int32Array; mincode: Int32Array; values: Uint8Array };

/* What an APP2 carries of a colour profile at most, after its name and number. */
const ICC_PART = 65_519;
const ICC_NAME = Array.from('ICC_PROFILE\0', (letter) => letter.charCodeAt(0));

type Parsed = {
    /* The colour profile whole, or null. */
    profile: Uint8Array | null;
    /* Adobe's colour transform (APP14), or null without one. */
    adobe: number | null;
    /* Each quantization table as DQT writes it, its precision and id first, by id. */
    quantization: Map<number, Uint8Array>;
    frame: { marker: number; width: number; height: number; components: Component[] };
    hmax: number;
    vmax: number;
    restart: number;
    /* Whether it had a JFIF header: written again only then (with Adobe's, JFIF would change how it decodes). */
    jfif: boolean;
    scan: { components: Component[]; start: number };
    dc: (Huffman | null)[];
    ac: (Huffman | null)[];
};

class NotTaken extends Error {}

const u16 = (bytes: Uint8Array, at: number) => (bytes[at]! << 8) | bytes[at + 1]!;

function huffman(counts: Uint8Array, values: Uint8Array): Huffman {
    const maxcode = new Int32Array(18).fill(-1);
    const valptr = new Int32Array(17);
    const mincode = new Int32Array(17);
    let code = 0;
    let k = 0;
    for (let length = 1; length <= 16; length++) {
        const count = counts[length - 1]!;
        valptr[length] = k;
        mincode[length] = code;
        code += count;
        k += count;
        maxcode[length] = count ? code - 1 : -1;
        code <<= 1;
    }
    maxcode[17] = 0x7fffffff;
    if (k > values.length) throw new NotTaken();
    return { maxcode, valptr, mincode, values };
}

/* The file's markers up to its one scan, or NotTaken. */
function parse(bytes: Uint8Array): Parsed {
    if (bytes[0] !== 0xff || bytes[1] !== 0xd8) throw new NotTaken();
    const icc: Uint8Array[] = [];
    let adobe: number | null = null;
    const quantization = new Map<number, Uint8Array>();
    const dc: (Huffman | null)[] = [null, null, null, null];
    const ac: (Huffman | null)[] = [null, null, null, null];
    let frame: Parsed['frame'] | null = null;
    let restart = 0;
    let jfif = false;
    let at = 2;
    for (;;) {
        if (at + 4 > bytes.length || bytes[at] !== 0xff) throw new NotTaken();
        const marker = bytes[at + 1]!;
        if (marker === 0xff) {
            // Fill bytes before a marker.
            at += 1;
            continue;
        }
        if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7))
            throw new NotTaken();
        const length = u16(bytes, at + 2);
        if (length < 2 || at + 2 + length > bytes.length) throw new NotTaken();
        const body = bytes.subarray(at + 4, at + 2 + length);
        if (marker === 0xc0 || marker === 0xc1) {
            if (frame || body[0] !== 8) throw new NotTaken();
            const count = body[5]!;
            if (count !== 1 && count !== 3 && count !== 4) throw new NotTaken();
            if (body.length < 6 + 3 * count) throw new NotTaken();
            const components: Component[] = [];
            for (let i = 0; i < count; i++) {
                const sampling = body[7 + 3 * i]!;
                const h = sampling >> 4;
                const v = sampling & 15;
                if (h < 1 || h > 4 || v < 1 || v > 4) throw new NotTaken();
                components.push({ id: body[6 + 3 * i]!, h, v, tq: body[8 + 3 * i]!, td: 0, ta: 0 });
            }
            frame = { marker, height: u16(body, 1), width: u16(body, 3), components };
            if (!frame.width || !frame.height) throw new NotTaken();
        } else if (
            (marker >= 0xc2 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8) ||
            marker === 0xdc
        ) {
            // Progressive, lossless, hierarchical or arithmetic (its conditioning, 0xCC, too), or
            // a DNL height: not cropped here.
            throw new NotTaken();
        } else if (marker === 0xc4) {
            let p = 0;
            while (p < body.length) {
                const kind = body[p]! >> 4;
                const index = body[p]! & 15;
                if (kind > 1 || index > 3 || p + 17 > body.length) throw new NotTaken();
                const counts = body.subarray(p + 1, p + 17);
                const total = counts.reduce((sum, count) => sum + count, 0);
                if (p + 17 + total > body.length) throw new NotTaken();
                const table = huffman(counts, body.slice(p + 17, p + 17 + total));
                (kind === 0 ? dc : ac)[index] = table;
                p += 17 + total;
            }
        } else if (marker === 0xdb) {
            for (let p = 0; p < body.length;) {
                const size = body[p]! >> 4 === 0 ? 64 : 128;
                const id = body[p]! & 15;
                if (body[p]! >> 4 > 1 || id > 3 || p + 1 + size > body.length) throw new NotTaken();
                quantization.set(id, body.subarray(p, p + 1 + size));
                p += 1 + size;
            }
        } else if (marker === 0xdd) {
            if (body.length < 2) throw new NotTaken();
            restart = u16(body, 0);
        } else if (marker === 0xda) {
            if (!frame) throw new NotTaken();
            const count = body[0]!;
            if (body.length < 4 + 2 * count) throw new NotTaken();
            const components: Component[] = [];
            for (let i = 0; i < count; i++) {
                const id = body[1 + 2 * i]!;
                const component = frame.components.find((c) => c.id === id);
                if (!component || components.includes(component)) throw new NotTaken();
                component.td = body[2 + 2 * i]! >> 4;
                component.ta = body[2 + 2 * i]! & 15;
                if (component.td > 3 || component.ta > 3) throw new NotTaken();
                components.push(component);
            }
            const ss = body[1 + 2 * count]!;
            const se = body[2 + 2 * count]!;
            const approximation = body[3 + 2 * count]!;
            // One scan of every component, the whole spectrum, no successive approximation.
            if (count !== frame.components.length || ss !== 0 || se !== 63 || approximation !== 0)
                throw new NotTaken();
            const hmax = Math.max(...frame.components.map((c) => c.h));
            const vmax = Math.max(...frame.components.map((c) => c.v));
            if (frame.components.some((c) => !quantization.has(c.tq))) throw new NotTaken();
            return {
                profile: wholeProfile(icc),
                adobe,
                quantization,
                frame,
                hmax,
                vmax,
                restart,
                jfif,
                scan: { components, start: at + 2 + length },
                dc,
                ac,
            };
        } else if (marker === 0xe0 && body.length >= 5 && ascii(body, 0, 5) === 'JFIF\0') {
            jfif = true;
        } else if (marker === 0xe2 && isIcc(body)) {
            icc.push(body);
        } else if (marker === 0xee && body.length >= 12 && ascii(body, 0, 5) === 'Adobe') {
            adobe = body[11]!;
        }
        // Everything else (APPn, COM, JFIF and its thumbnail, MPF) is left out.
        at += 2 + length;
    }
}

const ascii = (bytes: Uint8Array, at: number, length: number) =>
    String.fromCharCode(...bytes.subarray(at, at + length));
/* The profile its APP2 segments hold, as its header declares it; not taken when they don't add up to one. */
function wholeProfile(parts: Uint8Array[]) {
    if (!parts.length) return null;
    const ordered = parts.slice().sort((a, b) => a[12]! - b[12]!);
    if (ordered.some((part, i) => part[12] !== i + 1 || part[13] !== parts.length))
        throw new NotTaken();
    const whole = new Uint8Array(ordered.reduce((sum, part) => sum + part.length - 14, 0));
    let at = 0;
    for (const part of ordered) {
        whole.set(part.subarray(14), at);
        at += part.length - 14;
    }
    const profile = declaredProfile(whole);
    if (!profile) throw new NotTaken();
    return profile;
}

const isIcc = (body: Uint8Array) => body.length > 14 && ascii(body, 0, 12) === 'ICC_PROFILE\0';

/*
 * The grid a JPEG would be cropped to losslessly, or null when it isn't one this crops (or its EXIF
 * orientation isn't upright: its edit turns the pixels). Reads only the markers.
 */
export function jpegGrid(bytes: Uint8Array, orientation: number): JpegGrid | null {
    if (orientation !== 1) return null;
    try {
        const parsed = parse(bytes);
        const single = parsed.frame.components.length === 1;
        return {
            width: single ? 8 : 8 * parsed.hmax,
            height: single ? 8 : 8 * parsed.vmax,
            imageWidth: parsed.frame.width,
            imageHeight: parsed.frame.height,
        };
    } catch (error) {
        if (error instanceof NotTaken) return null;
        throw error;
    }
}

export type Crop = { left: number; top: number; width: number; height: number };

/* The largest crop kept block for block: 48 megapixels, about 140 MiB of coefficients at 4:2:0. */
export const LOSSLESS_MAX_PIXELS = 48_000_000;

/* Whether a crop keeps to the grid: every cut edge on it, an uncut right or bottom edge the image's own. */
export function onGrid(grid: JpegGrid, crop: Crop) {
    const right = crop.left + crop.width;
    const bottom = crop.top + crop.height;
    return (
        crop.width >= 1 &&
        crop.height >= 1 &&
        crop.left % grid.width === 0 &&
        crop.top % grid.height === 0 &&
        right <= grid.imageWidth &&
        bottom <= grid.imageHeight &&
        (right === grid.imageWidth || right % grid.width === 0) &&
        (bottom === grid.imageHeight || bottom % grid.height === 0)
    );
}

class Bits {
    private at: number;
    private buffer = 0;
    private count = 0;
    /* A marker met inside the data: the reader gives zeros from there, as decoders do. */
    marker = 0;
    constructor(
        private readonly bytes: Uint8Array,
        start: number,
    ) {
        this.at = start;
    }
    bit(): number {
        if (this.count === 0) {
            let byte = 0;
            if (!this.marker && this.at < this.bytes.length) {
                byte = this.bytes[this.at++]!;
                if (byte === 0xff) {
                    const next = this.bytes[this.at];
                    if (next === 0x00) this.at++;
                    else {
                        // A marker where data should be: damaged here, never padded silently.
                        throw new NotTaken();
                    }
                }
            } else throw new NotTaken();
            this.buffer = byte;
            this.count = 8;
        }
        this.count--;
        return (this.buffer >> this.count) & 1;
    }
    bits(n: number) {
        let value = 0;
        for (let i = 0; i < n; i++) value = (value << 1) | this.bit();
        return value;
    }
    decode(table: Huffman) {
        let code = this.bit();
        let length = 1;
        while (code > table.maxcode[length]!) {
            code = (code << 1) | this.bit();
            length++;
            if (length > 16) throw new NotTaken();
        }
        const index = table.valptr[length]! + code - table.mincode[length]!;
        if (index >= table.values.length) throw new NotTaken();
        return table.values[index]!;
    }
    /* At a restart: the rest of this byte dropped, then RSTn expected. */
    restart(expected: number) {
        this.count = 0;
        if (this.bytes[this.at] !== 0xff || this.bytes[this.at + 1] !== 0xd0 + expected)
            throw new NotTaken();
        this.at += 2;
    }
}

const extend = (value: number, size: number) =>
    value < 1 << (size - 1) ? value - (1 << size) + 1 : value;

/* Per component, its blocks per row and per column in the scan (padded to whole MCUs when interleaved). */
function blockGrid(parsed: Parsed) {
    const { frame, hmax, vmax } = parsed;
    const mcusAcross = Math.ceil(frame.width / (8 * hmax));
    const mcusDown = Math.ceil(frame.height / (8 * vmax));
    const single = frame.components.length === 1;
    return frame.components.map((c) =>
        single
            ? {
                  across: Math.ceil(Math.ceil((frame.width * c.h) / hmax) / 8),
                  down: Math.ceil(Math.ceil((frame.height * c.v) / vmax) / 8),
              }
            : { across: mcusAcross * c.h, down: mcusDown * c.v },
    );
}

/*
 * The JPEG cut to `crop` without re-encoding a pixel, or null when this can't (see above). The
 * source's own bytes are only read.
 */
export function cropJpeg(bytes: Uint8Array, crop: Crop, orientation: number): Uint8Array | null {
    try {
        const grid = jpegGrid(bytes, orientation);
        if (!grid || !onGrid(grid, crop)) return null;
        // The kept blocks are held as coefficients (two bytes each, up to three a pixel): a larger
        // crop goes through libvips, whose memory is planned.
        if (crop.width * crop.height > LOSSLESS_MAX_PIXELS) return null;
        return cropParsed(bytes, parse(bytes), crop);
    } catch (error) {
        if (error instanceof NotTaken || error instanceof RangeError) return null;
        throw error;
    }
}

function cropParsed(bytes: Uint8Array, parsed: Parsed, crop: Crop): Uint8Array {
    const { frame, hmax, vmax } = parsed;
    const components = frame.components;
    const single = components.length === 1;
    const grids = blockGrid(parsed);
    // The crop in blocks of each component: its first block and how many, across and down.
    const kept = components.map((c, i) => {
        const scaleX = single ? 1 : c.h / hmax;
        const scaleY = single ? 1 : c.v / vmax;
        const outWidth = Math.ceil(
            Math.ceil((crop.width * (single ? 1 : c.h)) / (single ? 1 : hmax)) / 8,
        );
        const outHeight = Math.ceil(
            Math.ceil((crop.height * (single ? 1 : c.v)) / (single ? 1 : vmax)) / 8,
        );
        // Interleaved: whole MCUs, so each component's blocks are its sampling times the MCUs.
        const mcusAcross = Math.ceil(crop.width / (8 * hmax));
        const mcusDown = Math.ceil(crop.height / (8 * vmax));
        const across = single ? outWidth : mcusAcross * c.h;
        const down = single ? outHeight : mcusDown * c.v;
        const left = (crop.left * scaleX) / 8;
        const top = (crop.top * scaleY) / 8;
        if (left + across > grids[i]!.across || top + down > grids[i]!.down) throw new NotTaken();
        return { left, top, across, down, blocks: new Int16Array(across * down * 64) };
    });

    // Decode every block in scan order, keeping those inside the crop.
    const bits = new Bits(bytes, parsed.scan.start);
    const predictors = new Int32Array(components.length);
    const coefficients = new Int16Array(64);
    const decodeBlock = (index: number, keep: Int16Array | null, offset: number) => {
        const c = components[index]!;
        const dcTable = parsed.dc[c.td];
        const acTable = parsed.ac[c.ta];
        if (!dcTable || !acTable) throw new NotTaken();
        coefficients.fill(0);
        const size = bits.decode(dcTable);
        if (size > 11) throw new NotTaken();
        const diff = size ? extend(bits.bits(size), size) : 0;
        predictors[index] = predictors[index]! + diff;
        coefficients[0] = predictors[index]!;
        for (let k = 1; k < 64;) {
            const symbol = bits.decode(acTable);
            const run = symbol >> 4;
            const length = symbol & 15;
            if (length === 0) {
                if (run === 15) {
                    k += 16;
                    continue;
                }
                break;
            }
            k += run;
            if (k > 63 || length > 10) throw new NotTaken();
            coefficients[k] = extend(bits.bits(length), length);
            k++;
        }
        if (keep) keep.set(coefficients, offset);
    };
    let sinceRestart = 0;
    let nextRestart = 0;
    const atMcu = () => {
        if (parsed.restart && sinceRestart === parsed.restart) {
            bits.restart(nextRestart);
            nextRestart = (nextRestart + 1) & 7;
            predictors.fill(0);
            sinceRestart = 0;
        }
        sinceRestart++;
    };
    if (single) {
        const g = grids[0]!;
        const k = kept[0]!;
        for (let row = 0; row < g.down; row++)
            for (let col = 0; col < g.across; col++) {
                atMcu();
                const inside =
                    col >= k.left &&
                    col < k.left + k.across &&
                    row >= k.top &&
                    row < k.top + k.down;
                decodeBlock(
                    0,
                    inside ? k.blocks : null,
                    ((row - k.top) * k.across + (col - k.left)) * 64,
                );
            }
    } else {
        const mcusAcross = Math.ceil(frame.width / (8 * hmax));
        const mcusDown = Math.ceil(frame.height / (8 * vmax));
        for (let my = 0; my < mcusDown; my++)
            for (let mx = 0; mx < mcusAcross; mx++) {
                atMcu();
                for (const [index, c] of components.entries()) {
                    const k = kept[index]!;
                    for (let v = 0; v < c.v; v++)
                        for (let h = 0; h < c.h; h++) {
                            const col = mx * c.h + h;
                            const row = my * c.v + v;
                            const inside =
                                col >= k.left &&
                                col < k.left + k.across &&
                                row >= k.top &&
                                row < k.top + k.down;
                            decodeBlock(
                                index,
                                inside ? k.blocks : null,
                                ((row - k.top) * k.across + (col - k.left)) * 64,
                            );
                        }
                }
            }
    }

    // Count the symbols the cropped blocks need, in the order they will be written.
    const tableOf = (index: number) => (index === 0 ? 0 : 1);
    const dcCounts = [new Uint32Array(257), new Uint32Array(257)];
    const acCounts = [new Uint32Array(257), new Uint32Array(257)];
    const walk = (emit: (index: number, block: Int16Array, offset: number) => void) => {
        if (single) {
            const k = kept[0]!;
            for (let i = 0; i < k.across * k.down; i++) emit(0, k.blocks, i * 64);
            return;
        }
        const mcusAcross = kept[0]!.across / components[0]!.h;
        const mcusDown = kept[0]!.down / components[0]!.v;
        for (let my = 0; my < mcusDown; my++)
            for (let mx = 0; mx < mcusAcross; mx++)
                for (const [index, c] of components.entries()) {
                    const k = kept[index]!;
                    for (let v = 0; v < c.v; v++)
                        for (let h = 0; h < c.h; h++)
                            emit(index, k.blocks, ((my * c.v + v) * k.across + mx * c.h + h) * 64);
                }
    };
    const sizeOf = (value: number) => {
        let magnitude = Math.abs(value);
        let size = 0;
        while (magnitude) {
            size++;
            magnitude >>= 1;
        }
        return size;
    };
    const symbols = (
        index: number,
        block: Int16Array,
        offset: number,
        previous: Int32Array,
        out: (table: 'dc' | 'ac', symbol: number, value: number, size: number) => void,
    ) => {
        const diff = block[offset]! - previous[index]!;
        previous[index] = block[offset]!;
        const dcSize = sizeOf(diff);
        out('dc', dcSize, diff, dcSize);
        let run = 0;
        for (let k = 1; k < 64; k++) {
            const value = block[offset + k]!;
            if (value === 0) {
                run++;
                continue;
            }
            while (run > 15) {
                out('ac', 0xf0, 0, 0);
                run -= 16;
            }
            const size = sizeOf(value);
            out('ac', (run << 4) | size, value, size);
            run = 0;
        }
        if (run > 0) out('ac', 0x00, 0, 0);
    };
    let previous = new Int32Array(components.length);
    walk((index, block, offset) =>
        symbols(index, block, offset, previous, (table, symbol) => {
            (table === 'dc' ? dcCounts : acCounts)[tableOf(index)]![symbol]!++;
        }),
    );
    const tables = {
        dc: dcCounts.map((counts) => optimalTable(counts)),
        ac: acCounts.map((counts) => optimalTable(counts)),
    };

    // Write the file: SOI, JFIF, the profile, Adobe's transform, the tables, the frame, the scan.
    const out = new Writer(bytes.length);
    out.bytes([0xff, 0xd8]);
    // A fresh JFIF header, never the source's (its thumbnail is of the whole picture).
    if (parsed.jfif)
        out.bytes([
            0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01,
            0x00, 0x01, 0x00, 0x00,
        ]);
    const segment = (marker: number, ...body: (Uint8Array | number[])[]) => {
        const length = 2 + body.reduce((sum, part) => sum + part.length, 0);
        out.bytes([0xff, marker, length >> 8, length & 255]);
        for (const part of body) out.bytes(part);
    };
    const profile = parsed.profile ?? new Uint8Array(0);
    const parts = Math.ceil(profile.length / ICC_PART);
    for (let i = 0; i < parts; i++)
        segment(0xe2, ICC_NAME, [i + 1, parts], profile.subarray(i * ICC_PART, (i + 1) * ICC_PART));
    // Version 100, both flags none: what Adobe's own encoders write, and only the transform matters.
    if (parsed.adobe !== null)
        segment(0xee, [0x41, 0x64, 0x6f, 0x62, 0x65, 0, 100, 0, 0, 0, 0, parsed.adobe]);
    for (const id of new Set(components.map((c) => c.tq)))
        segment(0xdb, parsed.quantization.get(id)!);
    const sof = [frame.marker === 0xc1 ? 0xc1 : 0xc0];
    const sofBody = [
        8,
        crop.height >> 8,
        crop.height & 255,
        crop.width >> 8,
        crop.width & 255,
        components.length,
    ];
    for (const c of components) sofBody.push(c.id, (c.h << 4) | c.v, c.tq);
    out.bytes([0xff, ...sof, (sofBody.length + 2) >> 8, (sofBody.length + 2) & 255, ...sofBody]);
    const used = single ? [0] : [0, 1];
    for (const kind of ['dc', 'ac'] as const)
        for (const index of used) {
            const table = tables[kind][index]!;
            const body = [(kind === 'dc' ? 0 : 0x10) | index, ...table.counts, ...table.values];
            out.bytes([0xff, 0xc4, (body.length + 2) >> 8, (body.length + 2) & 255, ...body]);
        }
    const sos = [components.length];
    for (const [index, c] of components.entries())
        sos.push(c.id, (tableOf(index) << 4) | tableOf(index));
    sos.push(0, 63, 0);
    out.bytes([0xff, 0xda, (sos.length + 2) >> 8, (sos.length + 2) & 255, ...sos]);
    previous = new Int32Array(components.length);
    walk((index, block, offset) =>
        symbols(index, block, offset, previous, (table, symbol, value, size) => {
            const code = tables[table][tableOf(index)]!.code;
            out.bits(code.codes[symbol]!, code.lengths[symbol]!);
            if (size) out.bits(value < 0 ? value + (1 << size) - 1 : value, size);
        }),
    );
    out.flush();
    out.bytes([0xff, 0xd9]);
    return out.done();
}

/*
 * Huffman tables made for the symbols counted (JPEG Annex K.2): code lengths by Huffman's method
 * with the reserved all-ones code, held to 16 bits.
 */
function optimalTable(frequencies: Uint32Array) {
    const freq = Array.from(frequencies);
    // No symbol at all (a table nothing uses): one code, never written.
    if (!freq.some(Boolean)) freq[0] = 1;
    freq[256] = 1;
    const codesize = Array.from({ length: 257 }, () => 0);
    const others = Array.from({ length: 257 }, () => -1);
    for (;;) {
        // The least frequent (the highest symbol on a tie), then the next least.
        let c1 = -1;
        let v = Infinity;
        for (let i = 0; i <= 256; i++)
            if (freq[i]! && freq[i]! <= v) {
                v = freq[i]!;
                c1 = i;
            }
        let c2 = -1;
        v = Infinity;
        for (let i = 0; i <= 256; i++)
            if (freq[i]! && freq[i]! <= v && i !== c1) {
                v = freq[i]!;
                c2 = i;
            }
        if (c2 < 0) break;
        freq[c1] = freq[c1]! + freq[c2]!;
        freq[c2] = 0;
        codesize[c1]!++;
        while (others[c1]! >= 0) {
            c1 = others[c1]!;
            codesize[c1]!++;
        }
        others[c1] = c2;
        codesize[c2]!++;
        while (others[c2]! >= 0) {
            c2 = others[c2]!;
            codesize[c2]!++;
        }
    }
    const bits = Array.from({ length: 33 }, () => 0);
    for (let i = 0; i <= 256; i++) if (codesize[i]) bits[codesize[i]!]!++;
    for (let i = 32; i > 16; i--)
        while (bits[i]! > 0) {
            let j = i - 2;
            while (bits[j] === 0) j--;
            bits[i] = bits[i]! - 2;
            bits[i - 1]!++;
            bits[j + 1] = bits[j + 1]! + 2;
            bits[j]!--;
        }
    let last = 16;
    while (bits[last] === 0) last--;
    bits[last]!--;
    const values: number[] = [];
    for (let length = 1; length <= 32; length++)
        for (let symbol = 0; symbol < 256; symbol++)
            if (codesize[symbol] === length) values.push(symbol);
    const counts = bits.slice(1, 17);
    // The canonical codes, in the order of `values`.
    const codes = new Uint32Array(256);
    const lengths = new Uint8Array(256);
    let code = 0;
    let k = 0;
    for (let length = 1; length <= 16; length++) {
        for (let n = 0; n < counts[length - 1]!; n++) {
            codes[values[k]!] = code++;
            lengths[values[k]!] = length;
            k++;
        }
        code <<= 1;
    }
    return { counts, values, code: { codes, lengths } };
}

class Writer {
    private buffer: Uint8Array;
    private length = 0;
    private acc = 0;
    private count = 0;
    constructor(hint: number) {
        this.buffer = new Uint8Array(Math.max(1024, hint));
    }
    private grow(more: number) {
        if (this.length + more <= this.buffer.length) return;
        const bigger = new Uint8Array(Math.max(this.buffer.length * 2, this.length + more));
        bigger.set(this.buffer.subarray(0, this.length));
        this.buffer = bigger;
    }
    bytes(values: ArrayLike<number>) {
        this.grow(values.length);
        this.buffer.set(values, this.length);
        this.length += values.length;
    }
    private byte(value: number) {
        this.grow(2);
        this.buffer[this.length++] = value;
        if (value === 0xff) this.buffer[this.length++] = 0x00;
    }
    bits(value: number, count: number) {
        for (let i = count - 1; i >= 0; i--) {
            this.acc = (this.acc << 1) | ((value >> i) & 1);
            this.count++;
            if (this.count === 8) {
                this.byte(this.acc);
                this.acc = 0;
                this.count = 0;
            }
        }
    }
    /* The last byte padded with ones, as the standard asks. */
    flush() {
        if (this.count) this.bits((1 << (8 - this.count)) - 1, 8 - this.count);
    }
    done() {
        return this.buffer.slice(0, this.length);
    }
}
