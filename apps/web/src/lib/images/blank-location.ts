import { crc32 } from '@/lib/archives/zip-format';
import { placeSpans, readDetails } from './details';
import { boxes, heifMetadata, type Span } from './heif';
import { IPTC_PLACES } from './location';
import {
    hasLocation,
    PNG_PLAIN,
    samsungBlocks,
    XMP_KNOWN,
    xmpNamesNoPlace,
    XmpReader,
} from './photo-info';

/*
 * A photo's location taken out where it stands: every byte that tells one is overwritten in a copy of the
 * file and nothing else moves, so its date, its camera and all of its pixels stay as they were.
 *
 * Each part of the file (a segment, a chunk, an item) is read by itself with `hasLocation`, and one that is
 * known to name no place is left as it is. What decides isn't what was blanked but `hasLocation` on the
 * result: a file that is damaged, or has anything more that isn't known, still has one, and there is no copy.
 */
export async function blankLocation(photo: Uint8Array): Promise<Uint8Array | null> {
    const copy = photo.slice();
    try {
        const places = await blankPicture(copy, false);
        if (await hasLocation(copy)) return null;
        // One that is somewhere else in it too, where no reader looks.
        return places.some((place) => indexOf(copy, place) >= 0) ? null : copy;
    } catch (error) {
        if (error instanceof Stays) return null;
        throw error;
    }
}

/* It can't be taken out where it stands. */
class Stays extends Error {}

/* The coordinates that were taken out, as they were written. */
type Places = Uint8Array[];

const ascii = (bytes: Uint8Array, at: number, length: number) =>
    String.fromCharCode(...bytes.subarray(at, at + length));
const latin = (text: string) => Uint8Array.from(text, (letter) => letter.charCodeAt(0));
const viewOf = (bytes: Uint8Array) =>
    new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
const SPACE = 0x20;

function joined(...parts: readonly Uint8Array[]) {
    const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
    let at = 0;
    for (const part of parts) {
        out.set(part, at);
        at += part.length;
    }
    return out;
}

function indexOf(bytes: Uint8Array, wanted: Uint8Array) {
    for (let at = bytes.indexOf(wanted[0]!); at >= 0; at = bytes.indexOf(wanted[0]!, at + 1))
        if (wanted.every((byte, index) => bytes[at + index] === byte)) return at;
    return -1;
}

/* `inner`: a thumbnail, which isn't looked into for one of its own. */
async function blankPicture(bytes: Uint8Array, inner: boolean): Promise<Places> {
    if (ascii(bytes, 0, 3) === '\xff\xd8\xff') return blankJpeg(bytes, inner);
    if (ascii(bytes, 0, 8) === PNG) return blankPng(bytes);
    if (ascii(bytes, 0, 4) === 'RIFF' && ascii(bytes, 8, 4) === 'WEBP') return blankWebp(bytes);
    if (ascii(bytes, 4, 4) === 'ftyp') return blankHeif(bytes);
    throw new Stays();
}

/* A part of a file by itself, as a file of its kind that is nothing else. */
const jpegOf = (...segments: readonly Uint8Array[]) =>
    joined(latin('\xff\xd8'), ...segments, latin('\xff\xd9'));
const PNG = '\x89PNG\r\n\x1a\n';
const pngOf = (chunk: Uint8Array) => joined(latin(PNG), chunk, latin('\0\0\0\0IEND\0\0\0\0'));
function webpOf(chunk: Uint8Array) {
    const file = joined(latin('RIFF\0\0\0\0WEBP'), chunk, new Uint8Array(chunk.length & 1));
    viewOf(file).setUint32(4, file.length - 8, true);
    return file;
}
/* A chunk of any length, as EXIF beside a picture may be. */
function pngWith(kind: string, body: Uint8Array) {
    const chunk = joined(latin(`\0\0\0\0${kind}`), body, new Uint8Array(4));
    viewOf(chunk).setUint32(0, body.length);
    return pngOf(chunk);
}

/* EXIF */

/*
 * A TIFF block: its GPS directory, left without an entry, what its entries point at and a maker's note that
 * may name a place become zeros. Its other values are read before and after, since a block may point at one
 * from two sides; a thumbnail that has a place of its own is a picture like any other.
 */
async function blankTiff(tiff: Uint8Array, inner = false): Promise<Places> {
    const before = readDetails(tiff);
    const found = placeSpans(tiff);
    if (!before || !found) throw new Stays();
    const places = coordinatesIn(tiff, found.coordinates);
    for (const [start, end] of found.places) tiff.fill(0, start, end);
    const after = readDetails(tiff);
    if (!after || !sameBut(before, after)) throw new Stays();
    if (!found.thumbnail) return places;
    const thumbnail = tiff.subarray(...found.thumbnail);
    if (inner || !(await hasLocation(thumbnail))) return places;
    return [...places, ...(await blankPicture(thumbnail, true))];
}

/* Those that aren't all zeros, which a file is full of. */
const coordinatesIn = (tiff: Uint8Array, spans: readonly Span[]) =>
    spans.map((span) => tiff.slice(...span)).filter((value) => value.some((byte) => byte > 1));

const sameBut = (a: NonNullable<ReturnType<typeof readDetails>>, b: typeof a) =>
    a.orientation === b.orientation &&
    JSON.stringify([a.image, a.camera]) === JSON.stringify([b.image, b.camera]) &&
    a.thumbnail?.length === b.thumbnail?.length &&
    (a.thumbnail?.every((byte, index) => byte === b.thumbnail![index]) ?? true);

/* XMP */

const NO_XMP = '<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"/>';

/*
 * A packet: each property that isn't known to name no place becomes spaces, keywords among them, an element
 * with all that is in it. One that can't be read is emptied whole.
 */
function blankXmp(packet: Uint8Array) {
    // A letter for a byte, so that where it is in the text is where it is in the packet.
    const reader = new XmpReader(new TextDecoder('latin1').decode(packet));
    if (reader.names())
        for (const { space, name, start, end } of reader.parts)
            if (!XMP_KNOWN.get(space)?.has(name)) packet.fill(SPACE, start, end);
    if (xmpNamesNoPlace(packet)) return;
    if (packet.length < NO_XMP.length) throw new Stays();
    packet.fill(SPACE).set(latin(NO_XMP));
}

/* IPTC and what else Photoshop writes */

async function blankPhotoshop(resources: Uint8Array): Promise<Places> {
    const view = viewOf(resources);
    const places: Places = [];
    for (let at = 0; ascii(resources, at, 4) === '8BIM' && at + 12 <= resources.length;) {
        const name = 1 + resources[at + 6]!;
        const data = at + 6 + name + (name & 1) + 4;
        if (data > resources.length) break;
        const size = view.getUint32(data - 4);
        const body = resources.subarray(data, data + size);
        if (body.length < size) break;
        const id = view.getUint16(at + 4);
        if (id === 0x0404) blankIptc(body);
        // A thumbnail: 28 bytes, then the picture.
        const picture = body.subarray(28);
        if ((id === 0x0409 || id === 0x040c) && (await hasLocation(picture)))
            places.push(...(await blankPicture(picture, true).catch(emptiedLater)));
        at = data + size + (size & 1);
    }
    return places;
}

/* What still has a place after this goes whole (`blankJpeg`). */
function emptiedLater(error: unknown): Places {
    if (error instanceof Stays) return [];
    throw error;
}

/* Its records without those that name a place, moved up inside it, then zeros. */
function blankIptc(records: Uint8Array) {
    const kept: Uint8Array[] = [];
    let at = 0;
    while (at + 5 <= records.length && records[at] === 0x1c) {
        const size = (records[at + 3]! << 8) | records[at + 4]!;
        // One with a longer length, or cut, isn't read: the whole goes.
        if (size >= 0x8000 || at + 5 + size > records.length) return;
        const record = records.slice(at, at + 5 + size);
        if (record[1] !== 2 || !IPTC_PLACES.has(record[2]!)) kept.push(record);
        at += record.length;
    }
    const left = joined(...kept, records.slice(at));
    records.fill(0).set(left);
}

/* What a Samsung phone writes after a picture: the network's country, an app's own words. Not a video, or another picture. */
const SAMSUNG_VALUE_MAX = 16 * 1024;
function blankSamsung(tail: Uint8Array) {
    for (const { value, known } of samsungBlocks(tail) ?? []) {
        if (known) continue;
        if (value.length > SAMSUNG_VALUE_MAX) throw new Stays();
        value.fill(0);
    }
}

/* The files */

async function blankJpeg(bytes: Uint8Array, inner: boolean): Promise<Places> {
    const places: Places = [];
    // The segments of a packet that one can't hold, until the picture's scan or its end.
    let extended: Uint8Array[] = [];
    const extendedEnds = async () => {
        if (extended.length && (await hasLocation(jpegOf(...extended)))) extended.forEach(empty);
        extended = [];
    };
    for (let at = 2; ;) {
        if (bytes[at] !== 0xff) throw new Stays();
        const marker = bytes[at + 1]!;
        if (marker === 0xff) at += 1;
        else if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) at += 2;
        else if (marker === 0 || marker === 0xd8) throw new Stays();
        else if (marker === 0xd9) {
            await extendedEnds();
            const tail = bytes.subarray(at + 2);
            const next = tail.findIndex((byte) => byte !== 0);
            if (next < 0) return places;
            if (ascii(tail, next, 3) !== '\xff\xd8\xff') {
                blankSamsung(tail);
                return places;
            }
            at += 2 + next + 2;
        } else {
            const length = (bytes[at + 2]! << 8) | bytes[at + 3]!;
            const end = at + 2 + length;
            // Not a number past the end of the file.
            if (!(length >= 2 && end <= bytes.length)) throw new Stays();
            const segment = bytes.subarray(at, end);
            if (marker === 0xda) {
                await extendedEnds();
                at = pastScan(bytes, end);
                continue;
            }
            if (isExtended(segment)) extended.push(segment);
            else if (await hasLocation(jpegOf(segment)))
                places.push(...(await blankSegment(segment, inner)));
            at = end;
        }
    }
}

const isExtended = (segment: Uint8Array) =>
    segment[1] === 0xe1 && ascii(segment, 4, 35) === 'http://ns.adobe.com/xmp/extension/\0';

async function blankSegment(segment: Uint8Array, inner: boolean): Promise<Places> {
    const named = (marker: number, name: string) =>
        segment[1] === marker && ascii(segment, 4, name.length) === name;
    if (named(0xe1, 'Exif\0\0')) return blankTiff(segment.subarray(10), inner);
    let places: Places = [];
    const xmp = 'http://ns.adobe.com/xap/1.0/\0';
    if (named(0xe1, xmp)) blankXmp(segment.subarray(4 + xmp.length));
    else if (named(0xed, 'Photoshop 3.0\0')) places = await blankPhotoshop(segment.subarray(18));
    if (!(await hasLocation(jpegOf(segment)))) return places;
    // Another program's: content credentials, a drone's or a heat camera's own. Any other is part of the picture.
    if (segment[1]! < 0xe0 || segment[1]! > 0xef) throw new Stays();
    empty(segment);
    return places;
}

/* A segment as a comment of the same length that says nothing. */
function empty(segment: Uint8Array) {
    segment[1] = 0xfe;
    segment.fill(SPACE, 4);
}

/* Where a scan, its pixels begun at `at`, ends: the next marker that isn't part of it. */
function pastScan(bytes: Uint8Array, at: number) {
    for (let from = bytes.indexOf(0xff, at); from >= 0; from = bytes.indexOf(0xff, from + 1)) {
        const next = bytes[from + 1];
        if (next !== 0 && next !== undefined && (next < 0xd0 || next > 0xd7)) return from;
    }
    throw new Stays();
}

async function blankPng(bytes: Uint8Array): Promise<Places> {
    const view = viewOf(bytes);
    const places: Places = [];
    for (let at = 8; at + 12 <= bytes.length;) {
        const end = at + 12 + view.getUint32(at);
        if (end > bytes.length) throw new Stays();
        const kind = ascii(bytes, at + 4, 4);
        if (kind === 'IEND') return places;
        if (!PNG_PLAIN.has(kind) && (await hasLocation(pngOf(bytes.subarray(at, end))))) {
            const body = bytes.subarray(at + 8, end - 4);
            const packet = kind === 'eXIf' ? null : xmpIn(kind, body);
            if (kind === 'eXIf') places.push(...(await blankTiff(body)));
            else if (packet) blankXmp(packet);
            else {
                // Packed, or another program's. A kind in capitals is part of the picture.
                const words = 'Comment\0';
                if (body.length < words.length || kind < 'a') throw new Stays();
                bytes.set(latin('tEXt'), at + 4);
                body.fill(SPACE).set(latin(words));
            }
            view.setUint32(end - 4, crc32(bytes.subarray(at + 4, end - 4)));
        }
        at = end;
    }
    throw new Stays();
}

/* An XMP packet in a PNG's text, when it isn't packed. */
function xmpIn(kind: string, body: Uint8Array) {
    const word = 'XML:com.adobe.xmp\0';
    if (ascii(body, 0, word.length) !== word) return null;
    if (kind === 'tEXt') return body.subarray(word.length);
    if (kind !== 'iTXt' || body[word.length] !== 0) return null;
    // Whether it is packed and how, a language, a translated word.
    const language = body.indexOf(0, word.length + 2);
    const translated = language < 0 ? -1 : body.indexOf(0, language + 1);
    return translated < 0 ? null : body.subarray(translated + 1);
}

async function blankWebp(bytes: Uint8Array): Promise<Places> {
    const view = viewOf(bytes);
    const places: Places = [];
    for (let at = 12; at + 8 <= bytes.length;) {
        const length = view.getUint32(at + 4, true);
        const end = at + 8 + length;
        if (end > bytes.length) throw new Stays();
        const kind = ascii(bytes, at, 4);
        if (await hasLocation(webpOf(bytes.subarray(at, end)))) {
            const body = bytes.subarray(at + 8, end);
            const head = ascii(body, 0, 6) === 'Exif\0\0' ? 6 : 0;
            if (kind === 'EXIF') places.push(...(await blankTiff(body.subarray(head))));
            else if (kind === 'XMP ') blankXmp(body);
            else throw new Stays();
        }
        at = end + (length & 1);
    }
    return places;
}

/* What a HEIF lists that isn't a picture, wherever in the file it is, and what a Samsung phone adds. */
async function blankHeif(bytes: Uint8Array): Promise<Places> {
    const listed = heifMetadata(bytes, 0, bytes.length);
    if (!listed) throw new Stays();
    // Two that share a byte: what one loses, the other does.
    const spans = listed.items.flatMap((item) => item.spans ?? []).sort((a, b) => a[0] - b[0]);
    if (spans.some(([start], index) => index > 0 && start < spans[index - 1]![1]))
        throw new Stays();
    const places: Places = [];
    for (const item of listed.items) {
        if (!item.spans || (item.type === 'mime' && !item.isXmp)) continue;
        const body = joined(...item.spans.map((span) => bytes.subarray(...span)));
        if (item.type === 'mime') {
            if (xmpNamesNoPlace(body)) continue;
            blankXmp(body);
        } else {
            // Where the block starts, past what is before it.
            const tiff = body.subarray(body.length < 4 ? 0 : 4 + viewOf(body).getUint32(0));
            if (!(await hasLocation(pngWith('eXIf', tiff)))) continue;
            places.push(...(await blankTiff(tiff)));
        }
        let from = 0;
        for (const [start, end] of item.spans) {
            bytes.set(body.subarray(from, from + end - start), start);
            from += end - start;
        }
    }
    for (const box of boxes(bytes, viewOf(bytes), 0, bytes.length) ?? [])
        if (box.type === 'sefd') blankSamsung(bytes.subarray(box.start, box.end));
    return places;
}
