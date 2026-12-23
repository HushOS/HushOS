import { crc32 } from '@/lib/archives/zip-format';
import { tiffParts } from './details';
import { boxes, heifMetadata, type Span } from './heif';
import { IPTC_PLACES, XMP_PLACES } from './location';
import { hasLocation, samsungBlocks, XmpReader } from './photo-info';

/*
 * A photo's location taken out where it stands: the bytes that tell one are overwritten in a copy of the
 * file and nothing else moves, so its date, its camera and all of its pixels stay as they were. Null where
 * that can't be done, or can't be shown to have been.
 *
 * - Only what is known to be a place is written over, whole: a GPS directory and what it points at, the
 *   properties and records with a place, a Samsung phone's network. Never a part whose meaning isn't known.
 * - No byte of it may be anybody else's: of another value, a thumbnail, a picture.
 * - The copy is read again with `hasLocation`: one that is damaged, or has anything that isn't known, still
 *   may have a location.
 * - What was found is looked for in the whole copy, whatever names it there.
 */
export async function blankLocation(photo: Uint8Array): Promise<Uint8Array | null> {
    const plan = new Plan(photo);
    try {
        blankPicture(plan, photo, false);
    } catch (error) {
        if (error instanceof Stays) return null;
        throw error;
    }
    const copy = plan.done();
    return (await hasLocation(copy)) || holdsAny(copy, plan.told) ? null : copy;
}

/* It can't be taken out where it stands. */
class Stays extends Error {}

/* What is to be written, and where: the photo itself is only read, and every part given here is a part of it. */
class Plan {
    /* The places that were found, as they were written. */
    readonly told: Uint8Array[] = [];
    private readonly writes: { at: number; bytes: Uint8Array }[] = [];
    /* A PNG's chunks, each with its checksum to be made again. */
    private readonly chunks: Span[] = [];
    constructor(private readonly photo: Uint8Array) {}

    get count() {
        return this.writes.length;
    }

    private at(part: Uint8Array) {
        return part.byteOffset - this.photo.byteOffset;
    }

    write(part: Uint8Array, bytes: Uint8Array) {
        this.writes.push({ at: this.at(part), bytes });
    }

    fill(part: Uint8Array, byte: number) {
        this.write(part, new Uint8Array(part.length).fill(byte));
    }

    chunk(part: Uint8Array) {
        this.chunks.push([this.at(part), this.at(part) + part.length]);
    }

    /* A name, in each of the ways a file may have it. */
    tell(value: string) {
        const name = value.trim();
        if (name.length < TOLD_MIN) return;
        const units = Array.from({ length: name.length }, (_, at) => name.charCodeAt(at));
        this.told.push(new TextEncoder().encode(name));
        this.told.push(Uint8Array.from(units.flatMap((unit) => [unit & 255, unit >> 8])));
        this.told.push(Uint8Array.from(units.flatMap((unit) => [unit >> 8, unit & 255])));
        // A letter for a byte, as in older files.
        if (units.some((unit) => unit > 127) && units.every((unit) => unit < 256))
            this.told.push(Uint8Array.from(units));
    }

    done() {
        const copy = this.photo.slice();
        for (const { at, bytes } of this.writes) copy.set(bytes, at);
        for (const [start, end] of this.chunks)
            viewOf(copy).setUint32(end - 4, crc32(copy.subarray(start + 4, end - 4)));
        return copy;
    }
}

/* Shorter ones are in every photo by chance. */
const TOLD_MIN = 4;

const ascii = (bytes: Uint8Array, at: number, length: number) =>
    String.fromCharCode(...bytes.subarray(at, at + length));
const viewOf = (bytes: Uint8Array) =>
    new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
const utf8 = new TextDecoder();
const SPACE = 0x20;

const overlap = (some: readonly Span[], others: readonly Span[]) =>
    some.some(([start, end]) => others.some(([from, to]) => start < to && from < end));

/* Whether any of `values` is anywhere in `bytes`: in one pass, by each one's first two bytes. */
export function holdsAny(bytes: Uint8Array, values: readonly Uint8Array[]) {
    const byStart = new Map<number, Uint8Array[]>();
    const starts = new Uint8Array(0x10000);
    for (const value of values) {
        const start = (value[0]! << 8) | value[1]!;
        starts[start] = 1;
        byStart.set(start, [...(byStart.get(start) ?? []), value]);
    }
    if (byStart.size === 0) return false;
    for (let at = 0, last = bytes[0]!; at + 1 < bytes.length; at++) {
        const start = (last << 8) | (last = bytes[at + 1]!);
        if (starts[start] === 0) continue;
        for (const value of byStart.get(start)!) {
            let index = 2;
            while (index < value.length && bytes[at + index] === value[index]) index++;
            if (index === value.length) return true;
        }
    }
    return false;
}

/* `inner`: a thumbnail, which isn't looked into for one of its own. */
function blankPicture(plan: Plan, bytes: Uint8Array, inner: boolean) {
    if (ascii(bytes, 0, 3) === '\xff\xd8\xff') blankJpeg(plan, bytes, inner);
    else if (inner) throw new Stays();
    else if (ascii(bytes, 0, 8) === '\x89PNG\r\n\x1a\n') blankPng(plan, bytes);
    else if (ascii(bytes, 0, 4) === 'RIFF' && ascii(bytes, 8, 4) === 'WEBP') blankWebp(plan, bytes);
    else if (ascii(bytes, 4, 4) === 'ftyp') blankHeif(plan, bytes);
    else throw new Stays();
}

/*
 * EXIF: the GPS directory, left without an entry, and all its entries point at become zeros, and so in the
 * thumbnail's own. A maker's note is another maker's words, whose values may be anywhere: one that names a
 * place stays, and so the photo.
 */
function blankTiff(plan: Plan, tiff: Uint8Array, inner: boolean) {
    const parts = tiffParts(tiff);
    if (!parts) throw new Stays();
    const { places, told, others, thumbnail } = parts;
    const pictures = thumbnail ? [thumbnail] : [];
    if (overlap(places, [...others, ...pictures])) throw new Stays();
    for (const span of places) plan.fill(tiff.subarray(...span), 0);
    for (const span of told) {
        const value = tiff.slice(...span);
        // Nothing but zeros is all over a file.
        if (value.length >= TOLD_MIN && value.some((byte) => byte !== 0)) plan.told.push(value);
    }
    if (!thumbnail || inner) return;
    const before = plan.count;
    blankPicture(plan, tiff.subarray(...thumbnail), true);
    if (plan.count > before && overlap(pictures, others)) throw new Stays();
}

/* The properties that are a place, and the words people file a photo under, which often are one ("Places|Nice"). */
const PLACES = new Map<string, readonly string[]>([
    ...XMP_PLACES,
    ['http://purl.org/dc/elements/1.1/', ['coverage', 'subject']],
    ['http://ns.adobe.com/lightroom/1.0/', ['hierarchicalSubject', 'weightedFlatSubject']],
]);
/* How high, when and how a place was found is as well, but says none by itself: not looked for elsewhere. */
const GPS = /^GPS/;
const EXIF_SPACE = 'http://ns.adobe.com/exif/1.0/';

/* XMP: each property that is a place becomes spaces, an element with all that is in it. */
function blankXmp(plan: Plan, packet: Uint8Array) {
    // A letter for a byte, so that where it is in the text is where it is in the packet.
    const reader = new XmpReader(new TextDecoder('latin1').decode(packet));
    if (!reader.names()) throw new Stays();
    let past = 0;
    for (const { space, name, start, end } of reader.parts.sort((a, b) => a.start - b.start)) {
        const names = PLACES.get(space)?.includes(name) ?? false;
        if (start < past || !(names || (space === EXIF_SPACE && GPS.test(name)))) continue;
        past = end;
        const part = packet.subarray(start, end);
        plan.fill(part, SPACE);
        if (names)
            for (const value of valuesIn(utf8.decode(part))) {
                plan.tell(value);
                plan.tell(unescaped(value));
            }
    }
}

/* XML's five names for a sign, and its numbers for any. */
const SIGNS = new Map([
    ['amp', '&'],
    ['lt', '<'],
    ['gt', '>'],
    ['quot', '"'],
    ['apos', "'"],
]);
const unescaped = (text: string) =>
    text.replace(/&(?:#x([\da-f]{1,6})|#(\d{1,7})|(\w+));/gi, (all, hex, decimal, sign) => {
        if (sign) return SIGNS.get(sign) ?? all;
        const code = hex ? parseInt(hex, 16) : Number(decimal);
        return code <= 0x10ffff ? String.fromCodePoint(code) : all;
    });

/* What a property says, in an attribute or between tags, without what is about its writing. */
const valuesIn = (xml: string) => [
    ...[...xml.matchAll(/([\w.:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)]
        .filter(([, name]) => !/^(?:xmlns|xml|rdf)(?::|$)/.test(name!))
        .map(([, , double, single]) => double ?? single!),
    ...[...xml.matchAll(/>([^<]+)</g)].map(([, text]) => text!),
];

/* Photoshop's resources: IPTC, and a thumbnail. */
function blankPhotoshop(plan: Plan, resources: Uint8Array, inner: boolean) {
    const view = viewOf(resources);
    for (let at = 0; ascii(resources, at, 4) === '8BIM' && at + 12 <= resources.length;) {
        const name = 1 + resources[at + 6]!;
        const data = at + 6 + name + (name & 1) + 4;
        if (data > resources.length) throw new Stays();
        const size = view.getUint32(data - 4);
        const body = resources.subarray(data, data + size);
        if (body.length < size) throw new Stays();
        const id = view.getUint16(at + 4);
        if (id === 0x0404) blankIptc(plan, body);
        // Its kind (1 for a JPEG), more of it to 20, its length, 4 bytes, then the picture.
        if (
            (id === 0x0409 || id === 0x040c) &&
            body.length >= 28 &&
            viewOf(body).getUint32(0) === 1
        )
            if (!inner)
                blankPicture(plan, body.subarray(28, 28 + viewOf(body).getUint32(20)), true);
        at = data + size + (size & 1);
    }
}

/* Its records without those that name a place, moved up inside it, then zeros. */
function blankIptc(plan: Plan, records: Uint8Array) {
    const kept: Uint8Array[] = [];
    let at = 0;
    let found = false;
    while (at + 5 <= records.length && records[at] === 0x1c) {
        const size = (records[at + 3]! << 8) | records[at + 4]!;
        // One with a longer length, or cut, isn't read.
        if (size >= 0x8000 || at + 5 + size > records.length) throw new Stays();
        const record = records.subarray(at, at + 5 + size);
        if (record[1] === 2 && IPTC_PLACES.has(record[2]!)) {
            found = true;
            // UTF-8, or a letter for a byte.
            const [name, words] = [record.subarray(5), utf8.decode(record.subarray(5))];
            plan.tell(words.includes('\ufffd') ? String.fromCharCode(...name) : words);
        } else kept.push(record);
        at += record.length;
    }
    if (records.subarray(at).some((byte) => byte !== 0)) throw new Stays();
    if (!found) return;
    const left = new Uint8Array(records.length);
    let to = 0;
    for (const record of kept) {
        left.set(record, to);
        to += record.length;
    }
    plan.write(records, left);
}

/* What a Samsung phone writes after a picture: the country of its network, three digits. */
function blankSamsung(plan: Plan, tail: Uint8Array) {
    for (const { kind, name, value } of samsungBlocks(tail) ?? [])
        if (kind === 0x0aa1_0000 && name === 'MCC_Data' && /^\d{3}$/.test(ascii(value, 0, 4)))
            plan.fill(value, 0);
}

/* The files */

function blankJpeg(plan: Plan, bytes: Uint8Array, inner: boolean) {
    for (let at = 2; ;) {
        if (bytes[at] !== 0xff) throw new Stays();
        const marker = bytes[at + 1]!;
        if (marker === 0xff) at += 1;
        else if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) at += 2;
        else if (marker === 0 || marker === 0xd8) throw new Stays();
        else if (marker === 0xd9) {
            const tail = bytes.subarray(at + 2);
            const next = tail.findIndex((byte) => byte !== 0);
            if (next < 0) return;
            if (ascii(tail, next, 3) !== '\xff\xd8\xff') return blankSamsung(plan, tail);
            at += 2 + next + 2;
        } else {
            const length = (bytes[at + 2]! << 8) | bytes[at + 3]!;
            const end = at + 2 + length;
            // Not a number past the end of the file.
            if (!(length >= 2 && end <= bytes.length)) throw new Stays();
            blankSegment(plan, bytes.subarray(at, end), inner);
            at = marker === 0xda ? pastScan(bytes, end) : end;
        }
    }
}

function blankSegment(plan: Plan, segment: Uint8Array, inner: boolean) {
    const after = (marker: number, name: string) =>
        segment[1] === marker && ascii(segment, 4, name.length) === name
            ? segment.subarray(4 + name.length)
            : null;
    const exif = after(0xe1, 'Exif\0\0');
    const xmp = after(0xe1, 'http://ns.adobe.com/xap/1.0/\0');
    const photoshop = after(0xed, 'Photoshop 3.0\0');
    if (exif) blankTiff(plan, exif, inner);
    else if (xmp) blankXmp(plan, xmp);
    else if (photoshop) blankPhotoshop(plan, photoshop, inner);
}

/* Where a scan, its pixels begun at `at`, ends: the next marker that isn't part of it. */
function pastScan(bytes: Uint8Array, at: number) {
    for (let from = bytes.indexOf(0xff, at); from >= 0; from = bytes.indexOf(0xff, from + 1)) {
        const next = bytes[from + 1];
        if (next !== 0 && next !== undefined && (next < 0xd0 || next > 0xd7)) return from;
    }
    throw new Stays();
}

function blankPng(plan: Plan, bytes: Uint8Array) {
    const view = viewOf(bytes);
    for (let at = 8; at + 12 <= bytes.length;) {
        const end = at + 12 + view.getUint32(at);
        if (end > bytes.length) throw new Stays();
        const kind = ascii(bytes, at + 4, 4);
        if (kind === 'IEND') return;
        const body = bytes.subarray(at + 8, end - 4);
        const packet = xmpIn(kind, body);
        const before = plan.count;
        if (kind === 'eXIf') blankTiff(plan, body, false);
        else if (packet) blankXmp(plan, packet);
        if (plan.count > before) plan.chunk(bytes.subarray(at, end));
        at = end;
    }
    throw new Stays();
}

/* An XMP packet in a PNG's text, when it isn't packed. */
function xmpIn(kind: string, body: Uint8Array) {
    const word = 'XML:com.adobe.xmp\0';
    if ((kind !== 'tEXt' && kind !== 'iTXt') || ascii(body, 0, word.length) !== word) return null;
    if (kind === 'tEXt') return body.subarray(word.length);
    if (body[word.length] !== 0) return null;
    // Whether it is packed and how, a language, a translated word.
    const language = body.indexOf(0, word.length + 2);
    const translated = language < 0 ? -1 : body.indexOf(0, language + 1);
    return translated < 0 ? null : body.subarray(translated + 1);
}

function blankWebp(plan: Plan, bytes: Uint8Array) {
    const view = viewOf(bytes);
    for (let at = 12; at + 8 <= bytes.length;) {
        const length = view.getUint32(at + 4, true);
        const end = at + 8 + length;
        if (end > bytes.length) throw new Stays();
        const kind = ascii(bytes, at, 4);
        const body = bytes.subarray(at + 8, end);
        if (kind === 'EXIF')
            blankTiff(plan, body.subarray(ascii(body, 0, 6) === 'Exif\0\0' ? 6 : 0), false);
        else if (kind === 'XMP ') blankXmp(plan, body);
        at = end + (length & 1);
    }
}

/*
 * The EXIF and XMP a HEIF lists, wherever in the file they are, and what a Samsung phone adds. One that is
 * written must be in the box that holds what is listed, and no byte of it in another item: a picture's, a
 * thumbnail's, a gain map's.
 */
function blankHeif(plan: Plan, bytes: Uint8Array) {
    const listed = heifMetadata(bytes, 0, bytes.length);
    const outer = boxes(bytes, viewOf(bytes), 0, bytes.length);
    if (!listed?.whole || !listed.extents || !outer) throw new Stays();
    const media = outer.filter((box) => box.type === 'mdat');
    for (const { type, isXmp, spans } of listed.items) {
        if (type !== 'Exif' && !isXmp) continue;
        // What is in more pieces is read of the first alone, and then again with the rest.
        const [span] = spans ?? [];
        if (!span) throw new Stays();
        const body = bytes.subarray(...span);
        const before = plan.count;
        if (isXmp) blankXmp(plan, body);
        // Where the block starts, past what is before it.
        else
            blankTiff(
                plan,
                body.subarray(4 + (body.length < 4 ? 0 : viewOf(body).getUint32(0))),
                false,
            );
        if (plan.count === before) continue;
        const inside = media.some(({ start, end }) => start <= span[0] && span[1] <= end);
        const others = listed.extents.filter((extent) => extent !== span);
        if (!inside || overlap([span], others)) throw new Stays();
    }
    for (const box of outer)
        if (box.type === 'sefd') blankSamsung(plan, bytes.subarray(box.start, box.end));
}
