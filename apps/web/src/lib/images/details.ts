import { crc32 } from '@/lib/archives/zip-format';
import type { Span } from './heif';
import { exifBlock, pngIdat, riffChunks } from './location';

/*
 * What an edited image keeps of its photo's details (docs/editing-design.md, section 2, "Location
 * and camera details"): the date, the camera and the place, in an EXIF block written here from a
 * list of tags, never the source's block with parts cut out. A camera's block embeds pictures of the
 * photo as it was taken (IFD1's thumbnail, the previews in a MakerNote), so whatever isn't on the
 * list, and every byte between the values, never reaches an edited image, whose crop or redaction it
 * would undo. XMP, IPTC and the rest aren't EXIF and are never read. The result is encoded with
 * nothing but its colour profile, and the block put into it afterwards (`addExif`), so libvips never
 * writes EXIF of its own.
 *
 * Two steps, so nothing reads EXIF twice: `readDetails` takes a block to its listed tags as checked,
 * typed values, and `keptExif` writes those as the block an edit keeps.
 *
 * The web's twin of the core's image_details.rs (`image_edit_exif`) and `image_add_exif`, held to the
 * same bytes by e2e/fixtures/images/edit/details/details.json and fuzzed against it (differential.ts
 * --target details).
 */

/* The largest block read: what a PNG, WebP or HEIF may hold past a JPEG's one segment. */
const SOURCE_MAX = 1024 * 1024;
/* The most entries a directory may have. */
const ENTRIES_MAX = 512;

const BYTE = 1;
const ASCII = 2;
const SHORT = 3;
const LONG = 4;
const RATIONAL = 5;
const UNDEFINED = 7;
const SRATIONAL = 10;
/* Exif 3's own type for UTF-8 text, and TIFF's for a directory. */
const UTF8 = 129;
const IFD = 13;

/*
 * What a tag may hold. `text`: ASCII (or UTF-8) to its first NUL, no control characters, at most
 * `size` bytes written, its NUL included; a longer one is left out, never cut. The others: exactly
 * `size` values, SHORT or LONG (`whole`), RATIONAL or SRATIONAL (`ratio`), or BYTE.
 */
type Kept = readonly [tag: number, kind: 'text' | 'whole' | 'ratio' | 'byte', size: number];

export const COPYRIGHT = 0x8298;
export const LATITUDE = 0x02;
export const LONGITUDE = 0x04;
export const TO_LATITUDE = 0x14;
export const TO_LONGITUDE = 0x16;
const EXIF_POINTER = 0x8769;
const GPS_POINTER = 0x8825;
const INTEROP_POINTER = 0xa005;
const MAKER_NOTE = 0x927c;
const AREA_NAME = 0x1c;
const POINT = [LATITUDE, LONGITUDE, TO_LATITUDE, TO_LONGITUDE];
/* StripOffsets, FreeOffsets, TileOffsets, SubIFDs, and the tables of an old JPEG. */
const ELSEWHERE = [0x0111, 0x0120, 0x0144, 0x014a, 0x0207, 0x0208, 0x0209];

/*
 * The tags kept, each directory's in order. Not here, and so never kept: IFD1 (the thumbnail),
 * MakerNote, UserComment and GPS's processing method and area (UNDEFINED, whatever an app put
 * there), anything that describes the source's own pixels (ColorSpace, YCbCrPositioning,
 * SubjectArea, the focal plane's resolution), ImageUniqueID, and any tag not known here.
 */
const IMAGE: readonly Kept[] = [
    [0x010e, 'text', 2048], // ImageDescription
    [0x010f, 'text', 256], // Make
    [0x0110, 'text', 256], // Model
    [0x011a, 'ratio', 1], // XResolution
    [0x011b, 'ratio', 1], // YResolution
    [0x0128, 'whole', 1], // ResolutionUnit
    [0x0131, 'text', 256], // Software
    [0x0132, 'text', 32], // DateTime
    [0x013b, 'text', 1024], // Artist
    [COPYRIGHT, 'text', 1024],
];

/* How the source's pixels are stored: read, never kept. */
const ORIENTATION: readonly Kept[] = [[0x0112, 'whole', 1]];

const CAMERA: readonly Kept[] = [
    [0x829a, 'ratio', 1], // ExposureTime
    [0x829d, 'ratio', 1], // FNumber
    [0x8822, 'whole', 1], // ExposureProgram
    [0x8827, 'whole', 1], // PhotographicSensitivity (ISO)
    [0x8830, 'whole', 1], // SensitivityType
    [0x8831, 'whole', 1], // StandardOutputSensitivity
    [0x8832, 'whole', 1], // RecommendedExposureIndex
    [0x8833, 'whole', 1], // ISOSpeed
    [0x9003, 'text', 32], // DateTimeOriginal
    [0x9004, 'text', 32], // DateTimeDigitized
    [0x9010, 'text', 16], // OffsetTime
    [0x9011, 'text', 16], // OffsetTimeOriginal
    [0x9012, 'text', 16], // OffsetTimeDigitized
    [0x9201, 'ratio', 1], // ShutterSpeedValue
    [0x9202, 'ratio', 1], // ApertureValue
    [0x9203, 'ratio', 1], // BrightnessValue
    [0x9204, 'ratio', 1], // ExposureBiasValue
    [0x9205, 'ratio', 1], // MaxApertureValue
    [0x9206, 'ratio', 1], // SubjectDistance
    [0x9207, 'whole', 1], // MeteringMode
    [0x9208, 'whole', 1], // LightSource
    [0x9209, 'whole', 1], // Flash
    [0x920a, 'ratio', 1], // FocalLength
    [0x9290, 'text', 16], // SubSecTime
    [0x9291, 'text', 16], // SubSecTimeOriginal
    [0x9292, 'text', 16], // SubSecTimeDigitized
    [0xa215, 'ratio', 1], // ExposureIndex
    [0xa217, 'whole', 1], // SensingMethod
    [0xa402, 'whole', 1], // ExposureMode
    [0xa403, 'whole', 1], // WhiteBalance
    [0xa404, 'ratio', 1], // DigitalZoomRatio
    [0xa405, 'whole', 1], // FocalLengthIn35mmFilm
    [0xa406, 'whole', 1], // SceneCaptureType
    [0xa407, 'whole', 1], // GainControl
    [0xa40c, 'whole', 1], // SubjectDistanceRange
    [0xa430, 'text', 256], // CameraOwnerName
    [0xa431, 'text', 256], // BodySerialNumber
    [0xa432, 'ratio', 4], // LensSpecification
    [0xa433, 'text', 256], // LensMake
    [0xa434, 'text', 256], // LensModel
    [0xa435, 'text', 256], // LensSerialNumber
];

const PLACE: readonly Kept[] = [
    [0x00, 'byte', 4], // GPSVersionID
    [0x01, 'text', 8], // GPSLatitudeRef
    [LATITUDE, 'ratio', 3],
    [0x03, 'text', 8], // GPSLongitudeRef
    [LONGITUDE, 'ratio', 3],
    [0x05, 'byte', 1], // GPSAltitudeRef
    [0x06, 'ratio', 1], // GPSAltitude
    [0x07, 'ratio', 3], // GPSTimeStamp
    [0x08, 'text', 64], // GPSSatellites
    [0x09, 'text', 8], // GPSStatus
    [0x0a, 'text', 8], // GPSMeasureMode
    [0x0b, 'ratio', 1], // GPSDOP
    [0x0c, 'text', 8], // GPSSpeedRef
    [0x0d, 'ratio', 1], // GPSSpeed
    [0x0e, 'text', 8], // GPSTrackRef
    [0x0f, 'ratio', 1], // GPSTrack
    [0x10, 'text', 8], // GPSImgDirectionRef
    [0x11, 'ratio', 1], // GPSImgDirection
    [0x12, 'text', 64], // GPSMapDatum
    [0x13, 'text', 8], // GPSDestLatitudeRef
    [TO_LATITUDE, 'ratio', 3],
    [0x15, 'text', 8], // GPSDestLongitudeRef
    [TO_LONGITUDE, 'ratio', 3],
    [0x17, 'text', 8], // GPSDestBearingRef
    [0x18, 'ratio', 1], // GPSDestBearing
    [0x19, 'text', 8], // GPSDestDistanceRef
    [0x1a, 'ratio', 1], // GPSDestDistance
    [0x1d, 'text', 32], // GPSDateStamp
    [0x1e, 'whole', 1], // GPSDifferential
    [0x1f, 'ratio', 1], // GPSHPositioningError
];

/* How many bytes one of each TIFF type has; UTF8's (129) is Exif 3's. */
const TYPE_SIZES: Record<number, number> = {
    1: 1,
    2: 1,
    3: 2,
    4: 4,
    5: 8,
    6: 1,
    7: 1,
    8: 2,
    9: 4,
    10: 8,
    11: 4,
    12: 8,
    13: 4,
    129: 1,
};

type Entry = { tag: number; type: number; count: number; at: number };
type Directory = { start: number; end: number; entries: Entry[] };

/* The types each kind of number may come in. */
const NUMBERS = { byte: [BYTE], whole: [SHORT, LONG], ratio: [RATIONAL, SRATIONAL] } as const;
type NumberType = (typeof NUMBERS)[keyof typeof NUMBERS][number];

/* A listed tag's value, checked against the list; `type` is TIFF's. */
export type Value =
    /*
     * Without its closing NUL; a copyright's two parts are parted by one. UTF8 only for one that isn't
     * all ASCII, from a field of that type: written as ASCII, a reader would take its bytes for Latin-1.
     */
    | { tag: number; type: typeof ASCII | typeof UTF8; text: Uint8Array }
    /* RATIONAL and SRATIONAL as each one's numerator and denominator, in turn. */
    | { tag: number; type: NumberType; numbers: number[] }
    /* ExifVersion's. */
    | { tag: number; type: typeof UNDEFINED; version: string };

/*
 * What a photo says of itself: the listed tags of IFD0 (`image`), the Exif directory (`camera`) and
 * the GPS one (`place`), each in tag order, and how its pixels are stored (`orientation`, 1 to 8; 1
 * when it doesn't say), which an edit never keeps: its pixels are upright.
 */
export type PhotoDetails = {
    image: Value[];
    camera: Value[];
    place: Value[];
    orientation: number;
    /* Something in it may name a place that isn't in `place` (`Block.placeUnread`). */
    placeUnread: boolean;
    /* Its GPS directory has something in it, listed here or not: how high it was taken, say. */
    hasGps: boolean;
    /* The JPEG in IFD1: empty when it isn't in the block whole. */
    thumbnail: Uint8Array | null;
    /* Its GPS directory names a datum that isn't WGS 84, or that can't be read. */
    otherDatum: boolean;
};

const NOWHERE: Directory = { start: 0, end: 0, entries: [] };

/* A block that can't be read safely: dropped whole. */
class Unreadable extends Error {}

class Block {
    private readonly view: DataView;
    private readonly little: boolean;
    constructor(private readonly bytes: Uint8Array) {
        this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        this.little = bytes[0] === 0x49;
    }

    private u16(at: number) {
        if (at + 2 > this.bytes.length) throw new Unreadable();
        return this.view.getUint16(at, this.little);
    }

    u32(at: number) {
        if (at + 4 > this.bytes.length) throw new Unreadable();
        return this.view.getUint32(at, this.little);
    }

    /*
     * The directory at `start`, past the header and whole inside the block; its link to the next one
     * (IFD1, the thumbnail's) is never read.
     */
    directory(start: number): Directory {
        const count = this.u16(start);
        const end = start + 2 + count * 12;
        if (start < 8 || count > ENTRIES_MAX || end > this.bytes.length) throw new Unreadable();
        const entries = Array.from({ length: count }, (_, index) => {
            const at = start + 2 + index * 12;
            return {
                tag: this.u16(at),
                type: this.u16(at + 2),
                count: this.u32(at + 4),
                // Where its value (or the value's offset) is in the block.
                at: at + 8,
            };
        });
        return { start, end, entries };
    }

    /* The directory `tag` points at: an empty one where there is no pointer, or one of 0 (TIFF's "none"). */
    pointed(from: Directory, tag: number): Directory {
        const entry = from.entries.find((each) => each.tag === tag);
        if (!entry) return NOWHERE;
        if ((entry.type !== LONG && entry.type !== IFD) || entry.count !== 1)
            throw new Unreadable();
        const start = this.u32(entry.at);
        return start === 0 ? NOWHERE : this.directory(start);
    }

    /*
     * Where an entry's value, `size` bytes, is in the block: in the entry when it fits its four, else
     * where they point; null past the block.
     */
    private value(entry: Entry, size: number) {
        const start = size <= 4 ? entry.at : this.u32(entry.at);
        return start + size <= this.bytes.length ? start : null;
    }

    /* The directory's values on the list, as the list has them, in its order. The first entry of a tag is the one read. */
    keep(from: Directory, list: readonly Kept[]): Value[] {
        return list.flatMap(([tag, kind, size]) => {
            const entry = from.entries.find((each) => each.tag === tag);
            if (!entry) return [];
            return (
                (kind === 'text' ? this.text(entry, size) : this.numbers(entry, kind, size)) ?? []
            );
        });
    }

    /* Where the directory after `from` is; 0, TIFF's "none", for a block that ends before it says. */
    private next({ end }: Directory) {
        return end + 4 > this.bytes.length ? 0 : this.u32(end);
    }

    /* IFD1, the thumbnail's; null where it is none, or can't be read. */
    private second(first: Directory) {
        const start = this.next(first);
        if (start === 0) return null;
        try {
            return this.directory(start);
        } catch (error) {
            if (error instanceof Unreadable) return null;
            throw error;
        }
    }

    /* The JPEG IFD1 points at (JPEGInterchangeFormat and its length): empty when it isn't in the block whole. */
    thumbnail(first: Directory): Uint8Array | null {
        const span = this.thumbnailSpan(first);
        return span && this.bytes.slice(...span);
    }

    /* Where it is in the block: of no length when that isn't in it whole. */
    private thumbnailSpan(first: Directory): Span | null {
        const entries = this.second(first)?.entries ?? [];
        const at = entries.find((entry) => entry.tag === 0x0201);
        const size = entries.find((entry) => entry.tag === 0x0202);
        if (!at) return null;
        const value = (entry: Entry | undefined) =>
            entry?.type === LONG && entry.count === 1 ? this.u32(entry.at) : null;
        const [start, length] = [value(at), value(size)];
        if (start === null || length === null || start + length > this.bytes.length) return [0, 0];
        return [start, start + length];
    }

    /* `tiffParts`, of a block's own directories. */
    parts(first: Directory, exif: Directory, gps: Directory) {
        const places: Span[] = gps.entries.length ? [[gps.start, gps.end]] : [];
        const points: Span[] = [];
        const areas: Span[] = [];
        for (const entry of gps.entries) {
            const span = this.span(entry);
            if (span[1] > this.bytes.length) throw new Unreadable();
            places.push(span);
            if (entry.tag === AREA_NAME) areas.push(span);
            // Degrees, minutes and seconds.
            else if (POINT.includes(entry.tag) && span[1] - span[0] > 24) throw new Unreadable();
            else if (POINT.includes(entry.tag)) points.push(span);
        }
        const second = this.second(first);
        if (!second && this.next(first) !== 0) throw new Unreadable();
        const others: Span[] = [[0, 8]];
        for (const directory of [first, exif, second, this.pointed(exif, INTEROP_POINTER)]) {
            if (!directory?.entries.length) continue;
            // With the link after it.
            others.push([directory.start, directory.end + 4]);
            for (const entry of directory.entries) {
                // What these point at isn't in an entry: pixels, more directories, tables.
                if (ELSEWHERE.includes(entry.tag) || (entry.tag === 0x0201 && directory !== second))
                    throw new Unreadable();
                others.push(this.span(entry));
            }
        }
        return {
            places: once(places),
            points,
            areas,
            others,
            thumbnail: this.thumbnailSpan(first),
        };
    }

    /* Where an entry's value is, in the entry or where that points: it may be past the end of the block. */
    private span(entry: Entry): Span {
        const size = (TYPE_SIZES[entry.type] ?? NaN) * entry.count;
        if (Number.isNaN(size)) throw new Unreadable();
        const start = size <= 4 ? entry.at : this.u32(entry.at);
        return [start, start + size];
    }

    private note(entry: Entry) {
        if (entry.tag !== MAKER_NOTE) return false;
        const at = this.u32(entry.at);
        return noteNamesPlace(this.bytes.subarray(at, at + entry.count), this.little);
    }

    /*
     * Whether the GPS directory names a datum its coordinates are in that isn't a map's, WGS 84: not where it
     * says none, as most don't, and not for the ways that one is written.
     */
    otherDatum(gps: Directory) {
        const entry = gps.entries.find((each) => each.tag === 0x12);
        if (!entry) return false;
        const at =
            entry.type === ASCII && entry.count <= 64 ? this.value(entry, entry.count) : null;
        if (at === null) return true;
        const [text = ''] = String.fromCharCode(...this.bytes.subarray(at, at + entry.count)).split(
            '\0',
        );
        const name = text
            .replace(/[ \-_.]/g, '')
            .replace(/[a-z]/g, (letter) => letter.toUpperCase());
        return !['', 'WGS84', 'WGS1984', 'WORLDGEODETICSYSTEM1984', 'EPSG:4326'].includes(name);
    }

    /*
     * Whether a place may be somewhere in the block besides `place`, the GPS directory's values as the
     * list has them: a latitude or longitude that isn't, the area's name, a tag of that directory not
     * known, a second directory for the first one's, a whole XMP, IPTC or Photoshop block in a tag,
     * directories of further pictures, or a maker's note that may name one (`noteNamesPlace`).
     */
    placeUnread(first: Directory, exif: Directory, gps: Directory, place: readonly Value[]) {
        const other = (entry: Entry) =>
            [0x014a, 0x02bc, 0x83bb, 0x8649, GPS_POINTER].includes(entry.tag);
        const twice = (tag: number) =>
            first.entries.filter((entry) => entry.tag === tag).length > 1;
        // IFD1, the thumbnail's, and whatever it links to.
        const thumbnail = () => {
            if (this.next(first) === 0) return false;
            const second = this.second(first);
            return (
                !second ||
                this.next(second) !== 0 ||
                second.entries.some((entry) => other(entry) || entry.tag === EXIF_POINTER)
            );
        };
        return (
            thumbnail() ||
            twice(GPS_POINTER) ||
            twice(EXIF_POINTER) ||
            first.entries.some((entry) => other(entry) && entry.tag !== GPS_POINTER) ||
            exif.entries.some((entry) => other(entry) || this.note(entry)) ||
            gps.entries.some(({ tag }) =>
                POINT.includes(tag)
                    ? !place.some((value) => value.tag === tag)
                    : // How the place was found, "GPS" or "CELLID", is no place; the area's name is.
                      tag === AREA_NAME || tag > 0x1f,
            )
        );
    }

    private numbers(entry: Entry, kind: 'whole' | 'ratio' | 'byte', size: number): Value | null {
        const types: readonly NumberType[] = NUMBERS[kind];
        const type = types.find((each) => each === entry.type);
        if (type === undefined || entry.count !== size) return null;
        const width = type === BYTE ? 1 : type === SHORT ? 2 : 4;
        // A rational is two numbers.
        const count = kind === 'ratio' ? size * 2 : size;
        const start = this.value(entry, count * width);
        if (start === null) return null;
        const numbers = Array.from({ length: count }, (_, index) => {
            const at = start + index * width;
            if (type === BYTE) return this.bytes[at]!;
            if (type === SHORT) return this.u16(at);
            return type === SRATIONAL ? this.u32(at) | 0 : this.u32(at);
        });
        return { tag: entry.tag, type, numbers };
    }

    /*
     * A text to its first NUL (a copyright to its second: the photographer's, then the editor's), so
     * nothing after it comes along.
     */
    private text(entry: Entry, most: number): Value | null {
        if (entry.type !== ASCII && entry.type !== UTF8) return null;
        const start = this.value(entry, entry.count);
        if (start === null) return null;
        const value = this.bytes.subarray(start, start + entry.count);
        const ending = (from: number) => {
            const nul = value.indexOf(0, from);
            return nul < 0 ? value.length : nul;
        };
        const first = ending(0);
        if (first === 0) return null;
        let end = first;
        if (entry.tag === COPYRIGHT && first + 1 < value.length) {
            const second = ending(first + 1);
            if (second > first + 1) end = second;
        }
        if (end >= most) return null;
        const text = value.slice(0, end);
        // Lines and tabs are text; any other control character isn't (the NUL between the two parts aside).
        const control = (byte: number) =>
            (byte < 32 && byte !== 0 && byte !== 9 && byte !== 10 && byte !== 13) || byte === 127;
        if (text.some(control)) return null;
        // A field of Exif 3's type that is all ASCII is written as ASCII, which every reader reads; a
        // field typed ASCII keeps its type and its bytes whatever they are, as its readers knew it.
        const utf8 = entry.type === UTF8 && text.some((byte) => byte > 127);
        return { tag: entry.tag, type: utf8 ? UTF8 : ASCII, text };
    }
}

/* Whether a directory in a maker's note has one of `places`, or can't be read. */
function named(note: Uint8Array, at: number, little: boolean, places: readonly number[]) {
    const view = new DataView(note.buffer, note.byteOffset, note.byteLength);
    if (at + 2 > note.length) return true;
    const count = view.getUint16(at, little);
    if (count > ENTRIES_MAX || at + 2 + count * 12 > note.length) return true;
    return Array.from({ length: count }, (_, index) =>
        view.getUint16(at + 2 + index * 12, little),
    ).some((tag) => places.includes(tag));
}

/*
 * Whether a maker's note may name a place: the travel mode's of a Panasonic, or a Leica made as one, the
 * nearest known place of a Nikon with GPS and the names of a Samsung camera's. By the tag alone: where its
 * value is differs by model. One of theirs that can't be read may; any other maker's note is taken to name
 * none, since every camera writes one and nothing would be without a warning.
 */
export function noteNamesPlace(note: Uint8Array, little: boolean) {
    const head = String.fromCharCode(...note.subarray(0, 18));
    const travel = [0x67, 0x69, 0x6b, 0x6d, 0x6f, 0x80];
    if (head.startsWith('Panasonic')) return named(note, 12, little, travel);
    if (head.startsWith('LEICA\0\0\0')) return named(note, 8, little, travel);
    if (head.startsWith('LEICA CAMERA AG\0')) return named(note, 18, little, travel);
    if (head.startsWith('Nikon\0\x02')) {
        // A block of its own, with its own order.
        const own = head.startsWith('II*\0', 10);
        if ((!own && !head.startsWith('MM\0*', 10)) || note.length < 18) return true;
        const at = new DataView(note.buffer, note.byteOffset).getUint32(14, own);
        return named(note.subarray(10), at, own, [0x39]);
    }
    // Its first entry, a version of "0100", tells it from others that begin with a directory.
    const version = head.slice(2, 14);
    const own = version === '\x01\0\x07\0\x04\0\0\x000100';
    return (own || version === '\0\x01\0\x07\0\0\0\x040100') && named(note, 0, own, [0x30, 0x31]);
}

const overlap = (a: Directory, b: Directory) => a.start < b.end && b.start < a.end;

/*
 * A block's listed tags (`source` as `exifBlock` finds it; there may be none), or null when it can't
 * be read safely: a directory outside it, with more than 512 entries or overlapping another (a
 * cycle), or a block past 1 MiB. A value that isn't as the list has it (its type, its count, its
 * place in the block) is left out alone.
 */
export function readDetails(source: Uint8Array | null): PhotoDetails | null {
    if (!source || source.length > SOURCE_MAX) return null;
    try {
        const block = new Block(source);
        const first = block.directory(block.u32(4));
        const exif = block.pointed(first, EXIF_POINTER);
        const gps = block.pointed(first, GPS_POINTER);
        // A directory that is, or runs into, another: a cycle, or a block made to be read two ways.
        if (overlap(first, exif) || overlap(first, gps) || overlap(exif, gps)) return null;
        const image = block.keep(first, IMAGE);
        const camera = block.keep(exif, CAMERA);
        let place = block.keep(gps, PLACE);
        const placeUnread = block.placeUnread(first, exif, gps, place);
        const [stored] = block.keep(first, ORIENTATION);
        const turned =
            stored && 'numbers' in stored && stored.type === SHORT ? stored.numbers[0]! : 1;
        // A version alone says nothing of a place.
        if (place.every((value) => value.tag === 0)) place = [];
        const orientation = turned >= 1 && turned <= 8 ? turned : 1;
        const thumbnail = block.thumbnail(first);
        const otherDatum = block.otherDatum(gps);
        const hasGps = gps.entries.length > 0;
        return { image, camera, place, orientation, placeUnread, hasGps, thumbnail, otherDatum };
    } catch (error) {
        if (error instanceof Unreadable) return null;
        throw error;
    }
}

/* The same bytes as so few spans, in order. */
function once(spans: readonly Span[]) {
    const out: Span[] = [];
    for (const [start, end] of [...spans].sort((a, b) => a[0] - b[0])) {
        if (start === end) continue;
        const last = out.at(-1);
        if (last && start <= last[1]) out[out.length - 1] = [last[0], Math.max(last[1], end)];
        else out.push([start, end]);
    }
    return out;
}

/*
 * What each part of a block is: `places`, its GPS directory and all that points at, no byte twice; among them
 * `points`, the latitudes and longitudes, and `areas`, an area's name with how it is written; `others`, its
 * header, every other directory and what those point at; `thumbnail`, which may have a place of its own. Null
 * for a block `readDetails` can't read, or one where that can't be said of every part: a value of no type
 * there is, or one that says where to look on.
 */
export function tiffParts(source: Uint8Array) {
    if (source.length > SOURCE_MAX) return null;
    try {
        const block = new Block(source);
        const first = block.directory(block.u32(4));
        const exif = block.pointed(first, EXIF_POINTER);
        return block.parts(first, exif, block.pointed(first, GPS_POINTER));
    } catch (error) {
        if (error instanceof Unreadable) return null;
        throw error;
    }
}

/* A value as TIFF writes it: its count and its bytes, big-endian. */
function packed(value: Value) {
    if ('text' in value) {
        const bytes = new Uint8Array(value.text.length + 1);
        bytes.set(value.text);
        return { count: bytes.length, bytes };
    }
    if ('version' in value) {
        const bytes = Uint8Array.from(value.version, (digit) => digit.charCodeAt(0));
        return { count: bytes.length, bytes };
    }
    const { type, numbers } = value;
    const width = type === BYTE ? 1 : type === SHORT ? 2 : 4;
    const bytes = new Uint8Array(numbers.length * width);
    const view = new DataView(bytes.buffer);
    numbers.forEach((number, index) => {
        if (width === 1) view.setUint8(index, number);
        else if (width === 2) view.setUint16(index * 2, number);
        else view.setUint32(index * 4, number);
    });
    const ratio = type === RATIONAL || type === SRATIONAL;
    return { count: ratio ? numbers.length / 2 : numbers.length, bytes };
}

/* A value's bytes after its directory, at an even length; none when it fits its entry. */
const outside = (bytes: Uint8Array) => (bytes.length > 4 ? bytes.length + (bytes.length & 1) : 0);

const directoryLength = (values: readonly Value[]) =>
    6 + values.reduce((sum, value) => sum + 12 + outside(packed(value).bytes), 0);

const byTag = (a: Value, b: Value) => a.tag - b.tag;

/*
 * The EXIF an edited image of `width` by `height` carries when its details are kept: `source` (the
 * block as `exifBlock` finds it) rebuilt from its listed tags (`readDetails`), with the orientation
 * upright and the pixel dimensions the result's. A TIFF structure for `addExif`, big-endian whatever
 * the source's order. Null when there is nothing to keep.
 */
export function keptExif(source: Uint8Array | null, width: number, height: number) {
    const details = readDetails(source);
    if (!details) return null;
    const { image, camera, place } = details;
    return image.length || camera.length || place.length ? rebuilt(details, width, height) : null;
}

/* The same from the image's own bytes (the core's `image_edit_exif`). */
export const editExif = (image: Uint8Array, width: number, height: number) =>
    keptExif(exifBlock(image), width, height);

function rebuilt(details: PhotoDetails, width: number, height: number) {
    const long = (tag: number, value: number): Value => ({ tag, type: LONG, numbers: [value] });
    // Orientation: upright, as the pixels are.
    const image: Value[] = [...details.image, { tag: 0x0112, type: SHORT, numbers: [1] }];
    // ExifVersion: 3.0 only where a field has the type it brought.
    const kept = [details.image, details.camera, details.place].flat();
    const version = kept.some((value) => value.type === UTF8) ? '0300' : '0232';
    const camera: Value[] = [
        ...details.camera,
        { tag: 0x9000, type: UNDEFINED, version },
        long(0xa002, width), // PixelXDimension
        long(0xa003, height), // PixelYDimension
    ];
    camera.sort(byTag);
    const { place } = details;
    // The Exif and GPS directories start where IFD0 and its values end, their pointers (12 bytes each) included.
    const cameraAt = 8 + directoryLength(image) + (place.length ? 24 : 12);
    image.push(long(EXIF_POINTER, cameraAt));
    if (place.length) image.push(long(GPS_POINTER, cameraAt + directoryLength(camera)));
    image.sort(byTag);

    const directories = place.length ? [image, camera, place] : [image, camera];
    const out = new Uint8Array(
        directories.reduce((sum, values) => sum + directoryLength(values), 8),
    );
    const view = new DataView(out.buffer);
    out.set([0x4d, 0x4d, 0, 0x2a, 0, 0, 0, 8]);
    let at = 8;
    for (const values of directories) {
        view.setUint16(at, values.length);
        at += 2;
        // The values that don't fit in their entries, after the entries and "no next directory".
        let valuesAt = at + 12 * values.length + 4;
        for (const value of values) {
            const { count, bytes } = packed(value);
            view.setUint16(at, value.tag);
            view.setUint16(at + 2, value.type);
            view.setUint32(at + 4, count);
            if (bytes.length > 4) {
                view.setUint32(at + 8, valuesAt);
                out.set(bytes, valuesAt);
                valuesAt += outside(bytes);
            } else out.set(bytes, at + 8);
            at += 12;
        }
        at = valuesAt;
    }
    return out;
}

const be32 = (value: number) => {
    const bytes = new Uint8Array(4);
    new DataView(bytes.buffer).setUint32(0, value);
    return bytes;
};

/*
 * `encoded` (what the image module or the lossless crop made: a JPEG, PNG or WebP with no EXIF) with
 * `exif` put in, where the core's `image_add_exif` puts it: an APP1 after a JPEG's JFIF header, an
 * eXIf chunk before a PNG's image data, an EXIF chunk in an extended WebP. Null for anything else.
 */
export function addExif(encoded: Uint8Array, exif: Uint8Array): Uint8Array | null {
    if (encoded[0] === 0xff && encoded[1] === 0xd8) {
        const jfif = encoded[2] === 0xff && encoded[3] === 0xe0;
        const at = jfif ? 4 + ((encoded[4]! << 8) | encoded[5]!) : 2;
        const length = exif.length + 8;
        if (at > encoded.length || length > 0xffff) return null;
        // APP1, "Exif\0\0".
        const marker = [0xff, 0xe1, length >> 8, length & 255, 0x45, 0x78, 0x69, 0x66, 0, 0];
        return spliced(encoded, at, marker, exif, []);
    }
    const idat = pngIdat(encoded);
    if (idat !== null) {
        const chunk = new Uint8Array(4 + exif.length);
        chunk.set([0x65, 0x58, 0x49, 0x66]); // eXIf
        chunk.set(exif, 4);
        return spliced(encoded, idat, be32(exif.length), chunk, be32(crc32(chunk)));
    }
    if (encoded[0] === 0x52 && encoded[8] === 0x57) return webpWithExif(encoded, exif);
    return null;
}

function spliced(
    bytes: Uint8Array,
    at: number,
    before: ArrayLike<number>,
    body: Uint8Array,
    after: ArrayLike<number>,
) {
    const added = before.length + body.length + after.length;
    const out = new Uint8Array(bytes.length + added);
    out.set(bytes.subarray(0, at));
    out.set(before, at);
    out.set(body, at + before.length);
    out.set(after, at + before.length + body.length);
    out.set(bytes.subarray(at), at + added);
    return out;
}

/*
 * A WebP rewritten as an extended one (the core's `webp_extended`): VP8X with its flags, the profile,
 * the image's own chunks, then EXIF. Only those of the encoder's chunks are written again.
 */
function webpWithExif(encoded: Uint8Array, exif: Uint8Array) {
    const chunks = riffChunks(encoded);
    const find = (kind: string) => chunks.find((chunk) => chunk.kind === kind)?.body;
    const icc = find('ICCP');
    const extended = find('VP8X');
    const lossless = find('VP8L');
    const lossy = find('VP8 ');
    let width: number;
    let height: number;
    let alpha = find('ALPH') !== undefined;
    if (lossless && lossless.length >= 5) {
        const bits =
            (lossless[1]! | (lossless[2]! << 8) | (lossless[3]! << 16) | (lossless[4]! << 24)) >>>
            0;
        width = (bits & 0x3fff) + 1;
        height = ((bits >>> 14) & 0x3fff) + 1;
        // Bit 28: the image uses alpha.
        alpha ||= (bits & 0x10000000) !== 0;
    } else if (lossy && lossy.length >= 10) {
        width = (lossy[6]! | (lossy[7]! << 8)) & 0x3fff;
        height = (lossy[8]! | (lossy[9]! << 8)) & 0x3fff;
    } else return null;
    const u24 = (value: number) => [value & 255, (value >> 8) & 255, (value >> 16) & 255];
    const flags = (icc ? 0x20 : 0) | (alpha ? 0x10 : 0) | 0x08;
    const size = extended ? [...extended.subarray(4, 10)] : [...u24(width - 1), ...u24(height - 1)];
    const picture = chunks.filter(({ kind }) => ['ALPH', 'VP8 ', 'VP8L'].includes(kind));
    const parts = [
        { kind: 'VP8X', body: Uint8Array.of(flags, 0, 0, 0, ...size) },
        ...(icc ? [{ kind: 'ICCP', body: icc }] : []),
        ...picture,
        { kind: 'EXIF', body: exif },
    ];
    const out = new Uint8Array(
        parts.reduce((sum, { body }) => sum + 8 + body.length + (body.length & 1), 12),
    );
    const view = new DataView(out.buffer);
    const name = (text: string, at: number) =>
        out.set(
            Array.from(text, (character) => character.charCodeAt(0)),
            at,
        );
    name('RIFF', 0);
    view.setUint32(4, out.length - 8, true);
    name('WEBP', 8);
    let at = 12;
    for (const { kind, body } of parts) {
        name(kind, at);
        view.setUint32(at + 4, body.length, true);
        out.set(body, at + 8);
        at += 8 + body.length + (body.length & 1);
    }
    return out;
}
