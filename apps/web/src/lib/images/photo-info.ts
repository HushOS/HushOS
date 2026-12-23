import {
    COPYRIGHT,
    LATITUDE,
    LONGITUDE,
    readDetails,
    TO_LATITUDE,
    TO_LONGITUDE,
    type PhotoDetails,
    type Value,
} from './details';
import { heifBoxesKnown, heifMetadata, heifSize, type Span } from './heif';
import { findsLocation, IPTC_PLACES } from './location';

/*
 * Photo details in Info (docs/editing-design.md, "As built: photo details in Info"): when, where and
 * with what a JPEG, PNG, WebP or HEIF was taken. The web's twin of the core's photo_info.rs, held to
 * the same values by e2e/fixtures/images/info/info.json and fuzzed against it (differential.ts
 * --target details).
 *
 * Read by range: the container is walked by its own lengths, and only its metadata kept. A photo is
 * said to name no place only when all of it was walked and all of it is known (`Walk.clean`), which
 * takes a JPEG without one to its last byte; anything else may name one. EXIF itself is read by
 * `readDetails`, as an edit reads it.
 */

/* What one read asks for at least: a camera's metadata is inside the first. */
const WINDOW = 256 * 1024;
/* The largest single piece of metadata read. */
const ITEM_MAX = 1024 * 1024;
/* The largest XMP packet put together of a JPEG's segments, and the most of a HEIF's items read. */
const PACKET_MAX = 8 * 1024 * 1024;
/* The most read of one file, whatever it claims: past it there may be more that isn't read. */
const READ_MAX = 32 * 1024 * 1024;
/* The most segments, chunks or boxes walked. */
const STEPS_MAX = 4096;
/* The most names read of one XMP packet. */
const XMP_NAMES_MAX = 10_000;
/* The largest HEIF `meta` box read. */
const META_MAX = 4 * 1024 * 1024;

/*
 * Where a photo says it was taken: nowhere, all of it walked and all of it known; a point; or perhaps
 * somewhere HushOS doesn't read (XMP, IPTC, a PNG's packed text, a GPS directory that isn't as EXIF
 * has it, or anything that was skipped, can't be read or isn't known).
 */
export type PhotoPlace = PhotoPoint | 'unread' | null;

/* In millionths of a degree, north and east positive, within the earth. */
export type PhotoPoint = { latitudeE6: number; longitudeE6: number };

/*
 * What a photo says of itself, each only when it does (null otherwise). Texts are one line, without
 * control or direction characters.
 */
export type PhotoInfo = {
    /* "2026-11-30T16:20:05": the photo's own local time, whatever zone it is read in. */
    taken: string | null;
    /* That time's offset, "+01:00", when the photo recorded one. */
    takenOffset: string | null;
    camera: string | null;
    lens: string | null;
    /* "1/250 s · f/1.8 · ISO 64 · 6.8 mm", those it has. */
    exposure: string | null;
    /* Upright, as it is shown. */
    width: number | null;
    height: number | null;
    software: string | null;
    author: string | null;
    copyright: string | null;
    caption: string | null;
    place: PhotoPlace;
    /* Where the camera was going, or what it was pointed at, when the photo recorded it. */
    destination: PhotoPoint | null;
    /*
     * Its coordinates are in a datum (GPSMapDatum) that isn't WGS 84, a map's: the same numbers are another
     * place there, so no map is opened at them.
     */
    offMap: boolean;
};

export type PhotoReader = {
    size: number;
    read(offset: number, length: number): Promise<Uint8Array>;
};

/*
 * A photo's details, read through `reader` by range. Rejects as a read does (offline, closed); a file
 * that isn't a photo, or whose metadata can't be read, has none, and may name a place. `most`: how much
 * of it may be read, more than of one far away where its bytes are here.
 */
export async function readPhotoInfo(reader: PhotoReader, most = READ_MAX): Promise<PhotoInfo> {
    return described(await look(reader, false, most));
}

/*
 * Whether a picture may carry a location in any of the metadata an edit drops: the twin of the core's
 * `image_has_location`, held to the same table (e2e/fixtures/images/edit/edit.json, `locations`). It is
 * found where one usually is, or not all of the picture could be read and is known to name none; all of
 * its bytes are here, so all of them may be read. A GPS directory in any EXIF block, another beside the
 * picture's own or a thumbnail's, counts, though it says no more than how high it was. Conservative by
 * design: a false yes asks a question, a false no leaves a place in a shared file's history.
 */
export async function hasLocation(bytes: Uint8Array) {
    if (findsLocation(bytes)) return true;
    const { clean, hasGps } = await look(readerOf(bytes), false, Infinity);
    return !clean || hasGps;
}

/* A place's coordinates as text, latitude first: "51.507361, -0.127500". */
export const coordinatesText = (place: PhotoPoint) =>
    `${degrees(place.latitudeE6)}, ${degrees(place.longitudeE6)}`;

/*
 * OpenStreetMap at a place, with a pin. Null outside the earth: built from the checked numbers, never
 * from text out of the file.
 */
export function mapAddress({ latitudeE6, longitudeE6 }: PhotoPoint) {
    const inside = (e6: number, most: number) => Number.isInteger(e6) && Math.abs(e6) <= most;
    if (!inside(latitudeE6, 90_000_000) || !inside(longitudeE6, 180_000_000)) return null;
    const [latitude, longitude] = [degrees(latitudeE6), degrees(longitudeE6)];
    return `https://www.openstreetmap.org/?mlat=${latitude}&mlon=${longitude}#map=16/${latitude}/${longitude}`;
}

function degrees(e6: number) {
    const all = Math.abs(e6);
    const whole = Math.floor(all / 1e6);
    return `${e6 < 0 ? '-' : ''}${whole}.${String(all - whole * 1e6).padStart(6, '0')}`;
}

/* Reading by range */

const NOTHING = new Uint8Array(0);

/* The file a window at a time: what is asked for, and what is likely asked for next with it. */
class Window {
    private start = 0;
    private bytes: Uint8Array = new Uint8Array(0);
    private spent = 0;
    constructor(
        private readonly reader: PhotoReader,
        private readonly most: number,
    ) {}
    /* Whether more was asked for than is read of one file. */
    get over() {
        return this.spent > this.most;
    }
    get size() {
        return this.reader.size;
    }
    /* `length` bytes at `at`; null when the file ends before them, or too much was read already. */
    async get(at: number, length: number): Promise<Uint8Array | null> {
        const end = at + length;
        if (end > this.size) return null;
        if (at < this.start || end > this.start + this.bytes.length) {
            const wanted = Math.min(Math.max(length, WINDOW), this.size - at);
            this.spent += wanted;
            if (this.over) {
                this.spent = Infinity;
                return null;
            }
            this.bytes = await this.reader.read(at, wanted);
            this.start = at;
        }
        const piece = this.bytes.subarray(at - this.start, end - this.start);
        return piece.length === length ? piece : null;
    }
    /* What is at hand from `at` on, two bytes of it at least but at the file's end. */
    private async run(at: number): Promise<Uint8Array> {
        const least = Math.min(2, this.size - at);
        if (least <= 0 || !(await this.get(at, least))) return NOTHING;
        return this.bytes.subarray(at - this.start);
    }
    /* Where the first byte after `at` that isn't a zero is: nothing says anything in between. */
    async pastZeros(at: number): Promise<number> {
        for (;;) {
            const run = await this.run(at);
            if (run.length === 0) return this.size;
            const found = run.findIndex((byte) => byte !== 0);
            if (found >= 0) return at + found;
            at += run.length;
        }
    }
    /* Where a JPEG's scan, its pixels begun at `at`, ends: the next marker that isn't part of it. */
    async pastScan(at: number): Promise<number> {
        while (at + 1 < this.size) {
            const run = await this.run(at);
            if (run.length < 2) return this.size;
            for (
                let i = run.indexOf(0xff);
                i >= 0 && i + 1 < run.length;
                i = run.indexOf(0xff, i + 1)
            ) {
                const next = run[i + 1]!;
                if (next !== 0 && (next < 0xd0 || next > 0xd7)) return at + i;
            }
            // The last byte again, with what follows it.
            at += run.length - 1;
        }
        return this.size;
    }
}

const ascii = (bytes: Uint8Array, at: number, length: number) =>
    String.fromCharCode(...bytes.subarray(at, at + length));
const latin = (text: string) => Uint8Array.from(text, (letter) => letter.charCodeAt(0));
const be32 = (b: Uint8Array, at: number) =>
    ((b[at]! << 24) | (b[at + 1]! << 16) | (b[at + 2]! << 8) | b[at + 3]!) >>> 0;
const le32 = (b: Uint8Array, at: number) =>
    (b[at]! | (b[at + 1]! << 8) | (b[at + 2]! << 16) | (b[at + 3]! << 24)) >>> 0;

const PNG = '\x89PNG\r\n\x1a\n';
const startsWith = (bytes: Uint8Array, text: string) => ascii(bytes, 0, text.length) === text;

function joined(...parts: readonly Uint8Array[]) {
    const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
    let at = 0;
    for (const part of parts) {
        out.set(part, at);
        at += part.length;
    }
    return out;
}

/* What the walk found. */
type Found = {
    header: Uint8Array;
    details: PhotoDetails | null;
    clean: boolean;
    /* An EXIF block it met, a thumbnail's too, has something in its GPS directory. */
    hasGps: boolean;
};

const readerOf = (bytes: Uint8Array): PhotoReader => ({
    size: bytes.length,
    read: (offset, length) => Promise.resolve(bytes.subarray(offset, offset + length)),
});

/*
 * Whether a whole JPEG inside a photo, its thumbnail, is known to name no place: it may have EXIF and XMP of
 * its own. Its place wouldn't be the photo's, so it is never shown.
 */
async function readThumbnail(jpeg: Uint8Array) {
    if (jpeg[0] !== 0xff || jpeg[1] !== 0xd8 || jpeg[2] !== 0xff)
        return { namesNoPlace: false, hasGps: false };
    const { clean, details, hasGps } = await look(readerOf(jpeg), true);
    const has = (tag: number) => valueOf(details?.place ?? [], tag) !== undefined;
    const named = [LATITUDE, LONGITUDE, TO_LATITUDE, TO_LONGITUDE].some(has);
    return { namesNoPlace: clean && !named, hasGps };
}

/* `inner`: a picture inside another, a thumbnail, which isn't looked into for one of its own. */
async function look(reader: PhotoReader, inner = false, most = READ_MAX): Promise<Found> {
    const walk = new Walk(new Window(reader, most), inner);
    const head = (await walk.window.get(0, Math.min(reader.size, 16))) ?? NOTHING;
    // Whether the walk got to the end of the file, everything in its place.
    let ended = false;
    if (head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) ended = await walk.jpeg();
    else if (startsWith(head, PNG)) ended = await walk.png();
    else if (startsWith(head, 'RIFF') && ascii(head, 8, 4) === 'WEBP') ended = await walk.webp();
    else if (ascii(head, 4, 4) === 'ftyp') ended = await walk.heif();
    if (!ended || walk.window.over) walk.unknown();
    return walk;
}

/* A photo's container walked from its start, for what it says of itself. */
class Walk implements Found {
    /* The little of the file that says how large the picture is. */
    header: Uint8Array = NOTHING;
    /* The picture's own EXIF was found, and what it says when it can be read. */
    private hasExif = false;
    details: PhotoDetails | null = null;
    /* An XMP packet a JPEG carries in many segments: whose it is, how long it is and what there is of it. */
    private extended: { whose: string; all: number; parts: Uint8Array[]; length: number } | null =
        null;
    /*
     * All of the file so far is known, and none of it could name a place but what is in `details`.
     * Only a walk that ends here at the end of the file may say there is none: whatever is skipped,
     * too large, in pieces that don't fit, unreadable or not known goes through `unknown`.
     */
    clean = true;
    hasGps = false;
    constructor(
        readonly window: Window,
        private readonly inner: boolean,
    ) {}

    /* There is something here that isn't read, so it may name a place. */
    unknown() {
        this.clean = false;
    }

    /* `length` bytes at `at` (copied out of the window), as metadata is read: never more than ITEM_MAX. */
    private async item(at: number, length: number) {
        const found = length > ITEM_MAX ? null : await this.window.get(at, length);
        if (!found) this.unknown();
        return found?.slice() ?? null;
    }

    /* Whether a picture in this one is known to name no place. One inside another isn't looked into. */
    private async thumbnailNamesNoPlace(jpeg: Uint8Array) {
        if (this.inner) return false;
        const { namesNoPlace, hasGps } = await readThumbnail(jpeg);
        this.hasGps ||= hasGps;
        return namesNoPlace;
    }

    /* An EXIF block: the picture's `own`, or another one beside it, whose place isn't this picture's. */
    private async exif(tiff: Uint8Array, own: boolean) {
        const details = readDetails(isTiff(tiff) ? tiff : null);
        if (own) {
            this.hasExif = true;
            this.details = details;
        }
        if (!details) return this.unknown();
        this.hasGps ||= details.hasGps;
        const has = (tag: number) => valueOf(details.place, tag) !== undefined;
        const unread = [[LATITUDE, LONGITUDE] as const, [TO_LATITUDE, TO_LONGITUDE] as const].some(
            ([north, east]) =>
                (has(north) || has(east)) && (!own || !coordinates(details.place, north, east)),
        );
        // The JPEG beside a camera's block, in nearly every photo: walked like any other.
        const { thumbnail } = details;
        const bare = !thumbnail || (await this.thumbnailNamesNoPlace(thumbnail));
        if (unread || details.placeUnread || !bare) this.unknown();
    }

    private xmp(packet: Uint8Array) {
        if (!xmpNamesNoPlace(packet)) this.unknown();
    }

    /* The picture's own EXIF was read, and says where. */
    private get placed() {
        return (
            this.details !== null && coordinates(this.details.place, LATITUDE, LONGITUDE) !== null
        );
    }

    /* Whether reading on can't change what is said of the place. */
    private get decided() {
        return !this.clean || this.placed;
    }

    /*
     * Every segment before the scan and, only where nothing so far could name a place, all after it: the
     * pixels are walked to their end, where a phone puts a second picture (walked too) or a video.
     */
    async jpeg(): Promise<boolean> {
        let at = 2;
        let first = true;
        for (let step = 0; step < STEPS_MAX; step++) {
            const head = await this.window.get(at, 2);
            if (!head || head[0] !== 0xff) return false;
            const marker = head[1]!;
            if (marker === 0xff) at += 1;
            else if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) at += 2;
            else if (marker === 0xd9) {
                this.extendedEnds();
                const end = at + 2;
                at = await this.window.pastZeros(end);
                if (at === this.window.size) return true;
                const next = await this.window.get(at, 3);
                if (!next || next[0] !== 0xff || next[1] !== 0xd8 || next[2] !== 0xff) {
                    const rest = await this.item(end, this.window.size - end);
                    return !!rest && samsungNamesNoPlace(rest);
                }
                at += 2;
                first = false;
            } else if (marker < 0x02 || marker === 0xd8) return false;
            else {
                const size = await this.window.get(at + 2, 2);
                const length = size ? (size[0]! << 8) | size[1]! : 0;
                if (length < 2) return false;
                if (marker === 0xda) {
                    this.extendedEnds();
                    if (this.decided) return false;
                    at = await this.window.pastScan(at + 2 + length);
                } else {
                    await this.segment(marker, at + 4, length - 2, first);
                    at += 2 + length;
                }
            }
        }
        return false;
    }

    private async segment(marker: number, at: number, length: number, first: boolean) {
        const name = (await this.window.get(at, Math.min(length, XMP_EXTENSION.length)))?.slice();
        const named = (...names: string[]) =>
            name !== undefined && names.some((each) => startsWith(name, each));
        if (isFrame(marker)) {
            if (first && this.header.length === 0 && length >= 5) {
                const frame = (await this.window.get(at - 4, 9)) ?? NOTHING;
                this.header = joined(Uint8Array.of(0xff, 0xd8), frame);
            }
            return;
        }
        // Tables, what is to come of the picture, and a comment: text without a place of its own.
        if (marker === 0xc4 || marker === 0xcc || marker === 0xfe) return;
        if (marker >= 0xdb && marker <= 0xdf) return;
        if (marker === 0xe0 && named('JFIF\0')) return;
        // A thumbnail of plain pixels, with a palette or without; 0x10 is a whole JPEG.
        if (marker === 0xe0 && named('JFXX\0\x11', 'JFXX\0\x13')) return;
        if (marker === 0xe1 && named('Exif\0\0')) {
            const body = await this.item(at + 6, length - 6);
            if (body) await this.exif(body, first && !this.hasExif);
        } else if (marker === 0xe1 && named(XMP)) {
            const body = await this.item(at + XMP.length, length - XMP.length);
            if (body) this.xmp(body);
        } else if (marker === 0xe1 && named(XMP_EXTENSION)) {
            const body = await this.item(at, length);
            if (body) this.extend(body.subarray(XMP_EXTENSION.length));
        } else if (marker === 0xed && named('Photoshop 3.0\0')) {
            const body = await this.item(at + 14, length - 14);
            const bare = (jpeg: Uint8Array) => this.thumbnailNamesNoPlace(jpeg);
            if (body && !(await photoshopNamesNoPlace(body, bare))) this.unknown();
        } else if (!(
            (marker === 0xe2 && named('ICC_PROFILE\0', 'MPF\0', 'urn:iso:std:iso:ts:21496:-1\0')) ||
            // Apple's gain curve: numbers.
            (marker === 0xea && named('AROT\0\0')) ||
            (marker === 0xec && named('Ducky')) ||
            (marker === 0xed && named('Adobe_CM\0')) ||
            (marker === 0xee && named('Adobe'))
        ))
            this.unknown();
    }

    /* A part of a packet in many segments: whose it is (32 bytes), how long it is and where this part goes. */
    private extend(body: Uint8Array) {
        if (body.length < 40) return this.unknown();
        const [whose, all, at] = [ascii(body, 0, 32), be32(body, 32), be32(body, 36)];
        const part = body.subarray(40);
        this.extended ??= { whose, all, parts: [], length: 0 };
        const begun = this.extended;
        const fits = at === begun.length && at + part.length <= Math.min(all, PACKET_MAX);
        if (fits) {
            begun.parts.push(part);
            begun.length += part.length;
        }
        if (!fits || begun.whose !== whose || begun.all !== all) this.unknown();
    }

    private extendedEnds() {
        const begun = this.extended;
        this.extended = null;
        if (!begun) return;
        if (begun.length === begun.all) this.xmp(joined(...begun.parts));
        else this.unknown();
    }

    /*
     * Every chunk, by its length, until its place is known: what it says may be after its pixels, which many
     * encoders write in chunks of a few KiB, so such a file without a place is read whole and one of a
     * single chunk isn't.
     */
    async png(): Promise<boolean> {
        let at = 8;
        for (let step = 0; step < STEPS_MAX; step++) {
            if (this.header.length > 0 && this.placed) return false;
            const head = await this.window.get(at, 8);
            if (!head) return false;
            const length = be32(head, 0);
            const kind = ascii(head, 4, 4);
            if (kind === 'IEND') {
                const end = at + 12 + length;
                const { size } = this.window;
                return end <= size && (await this.window.pastZeros(end)) === size;
            }
            if (kind === 'IHDR' && this.header.length === 0 && length < 64) {
                const chunk = (await this.window.get(at, 12 + length)) ?? NOTHING;
                this.header = joined(latin(PNG), chunk);
            } else if (kind === 'eXIf') {
                const tiff = await this.item(at + 8, length);
                if (tiff) await this.exif(tiff, !this.hasExif);
            } else if (kind === 'tEXt' || kind === 'zTXt' || kind === 'iTXt')
                await this.pngText(kind, at + 8, length);
            else if (!PNG_PLAIN.has(kind)) this.unknown();
            at += 12 + length;
        }
        return false;
    }

    private async pngText(kind: string, at: number, length: number) {
        const head = (await this.window.get(at, Math.min(length, 80))) ?? NOTHING;
        const nul = head.indexOf(0);
        const keyword = ascii(head, 0, nul < 0 ? head.length : nul);
        if (PNG_WORDS.has(keyword)) return;
        // An XMP packet as it is, in text that isn't packed; any other text is another program's.
        const packed = kind === 'zTXt' || keyword !== 'XML:com.adobe.xmp';
        const body = packed ? null : await this.item(at, length);
        if (!body) return this.unknown();
        let packet = body.subarray(keyword.length + 1);
        if (kind === 'iTXt') {
            // International text: whether it is packed and how, then a language and a translated keyword.
            const language = packet.indexOf(0, 2);
            const word = language < 0 ? -1 : packet.indexOf(0, language + 1);
            if (packet.length < 2 || packet[0] !== 0 || word < 0) return this.unknown();
            packet = packet.subarray(word + 1);
        }
        this.xmp(packet);
    }

    /* Every chunk, by its header: none of the pixels are read. */
    async webp(): Promise<boolean> {
        const { size } = this.window;
        const length = await this.window.get(4, 4);
        const said = length ? le32(length, 0) : 0;
        const end = 8 + said + (said & 1);
        let at = 12;
        for (let step = 0; step < STEPS_MAX; step++) {
            if (at === end) return end <= size && (await this.window.pastZeros(end)) === size;
            const head = (await this.window.get(at, 8))?.slice();
            if (!head) return false;
            const length = le32(head, 4);
            const kind = ascii(head, 0, 4);
            if (this.header.length === 0) {
                // The first chunk's first ten bytes hold the size.
                const first = await this.window.get(at, 8 + Math.min(length, 10));
                this.header = joined(latin('RIFF\0\0\0\0WEBP'), first ?? NOTHING);
            }
            if (kind === 'EXIF') {
                const body = await this.item(at + 8, length);
                const tiff = body && startsWith(body, 'Exif\0\0') ? body.subarray(6) : body;
                if (tiff) await this.exif(tiff, !this.hasExif);
            } else if (kind === 'XMP ') {
                const packet = await this.item(at + 8, length);
                if (packet) this.xmp(packet);
            } else if (kind === 'ANMF') {
                // A frame: where it goes, then chunks of its own.
                at += 8 + 16;
                continue;
            } else if (!['VP8X', 'VP8 ', 'VP8L', 'ALPH', 'ANIM', 'ICCP'].includes(kind))
                this.unknown();
            at += 8 + length + (length & 1);
        }
        return false;
    }

    /* Every box, by its header, then what `meta` lists that isn't a picture, wherever in the file it is. */
    async heif(): Promise<boolean> {
        const { size } = this.window;
        let at = 0;
        let meta: { from: number; bytes: Uint8Array } | null = null;
        for (let step = 0; step < STEPS_MAX && at !== size; step++) {
            const header = Math.min(16, size - at);
            const head = header < 8 ? null : await this.window.get(at, header);
            if (!head) break;
            const kind = ascii(head, 4, 4);
            const short = be32(head, 0);
            let length = short === 0 ? size - at : short;
            if (short === 1) length = header === 16 ? be32(head, 8) * 2 ** 32 + be32(head, 12) : 0;
            if (length < (short === 1 ? 16 : 8) || length > size - at) break;
            if (kind === 'meta' && !meta && length <= META_MAX) {
                const bytes = await this.window.get(at, length);
                if (!bytes) break;
                meta = { from: at, bytes: bytes.slice() };
            } else if (kind === 'sefd') {
                const least = short === 1 ? 16 : 8;
                const body = await this.item(at + least, length - least);
                if (body && !samsungNamesNoPlace(body)) this.unknown();
            } else if (!['ftyp', 'mdat', 'free', 'skip'].includes(kind)) this.unknown();
            at += length;
        }
        // Cut short: what `meta` says is still said, never that there is nothing else.
        if (meta) await this.heifItems(meta.from, meta.bytes);
        return meta !== null && at === size;
    }

    /* `meta`, the box whole, `from` there in the file. */
    private async heifItems(from: number, meta: Uint8Array) {
        this.header = meta;
        const found = heifMetadata(meta, from, this.window.size);
        if (!found) return this.unknown();
        if (!found.whole || !heifBoxesKnown(meta)) this.unknown();
        let read = 0;
        // The picture's own EXIF first, so that another's is told from it.
        const items = found.items.filter((item) => item !== found.exif);
        for (const item of found.exif ? [found.exif, ...items] : items) {
            if (HEIF_PICTURES.has(item.type)) continue;
            const { spans } = item;
            const length = (spans ?? []).reduce((sum, [start, end]) => sum + end - start, 0);
            read += length;
            const parts: Uint8Array[] = [];
            // In the order it is listed, wherever each part is.
            if (read <= PACKET_MAX)
                for (const [start, end] of spans ?? [])
                    parts.push((await this.window.get(start, end - start))?.slice() ?? NOTHING);
            const body = joined(...parts);
            if (!spans || body.length !== length) this.unknown();
            else if (item.type === 'mime') {
                if (!item.isXmp) this.unknown();
                this.xmp(body);
            } else {
                // Where the block starts, past what is before it.
                const skip = body.length < 4 ? body.length : 4 + be32(body, 0);
                await this.exif(body.subarray(Math.min(skip, body.length)), item === found.exif);
            }
        }
    }
}

const isFrame = (marker: number) =>
    marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;

/* As the core's `is_tiff`: a block that starts as TIFF does. */
const isTiff = (bytes: Uint8Array) =>
    bytes.length >= 8 && (startsWith(bytes, 'II*\0') || startsWith(bytes, 'MM\0*'));

const XMP = 'http://ns.adobe.com/xap/1.0/\0';
const XMP_EXTENSION = 'http://ns.adobe.com/xmp/extension/\0';

/* A PNG's chunks that hold its picture, its colours or a date. */
export const PNG_PLAIN = new Set([
    'IHDR',
    'PLTE',
    'IDAT',
    'tRNS',
    'cHRM',
    'gAMA',
    'iCCP',
    'sBIT',
    'sRGB',
    'cICP',
    'mDCV',
    'cLLI',
    'bKGD',
    'hIST',
    'pHYs',
    'sPLT',
    'tIME',
    'oFFs',
    'sTER',
    'acTL',
    'fcTL',
    'fdAT',
    'iDOT',
    'orNT',
    'vpAg',
    'caNv',
]);

/* The keywords PNG gives text, and the dates ImageMagick adds: words of their own, without a place. */
export const PNG_WORDS = new Set([
    'Title',
    'Author',
    'Description',
    'Copyright',
    'Creation Time',
    'Software',
    'Disclaimer',
    'Warning',
    'Source',
    'Comment',
    'date:create',
    'date:modify',
    'date:timestamp',
]);

/*
 * A HEIF's items that are nothing but a picture's pixels, its thumbnails and gain maps among them, or put
 * together of them. Not `jpeg`: a whole file, with whatever it has in it.
 */
export const HEIF_PICTURES = new Set([
    'hvc1',
    'hev1',
    'av01',
    'avc1',
    'vvc1',
    'grid',
    'iovl',
    'iden',
    'tmap',
]);

/* What Samsung's phones write after a picture, by name, that is a time or their own mode's name. */
export const SAMSUNG_WORDS = new Set([
    'Image_UTC_Data',
    'Burst_Shot_Info',
    'Front_Cam_Selfie_Info',
    'Panorama_Shot_Info',
]);
const SAMSUNG_NAME_MAX = 64;

/*
 * What a Samsung phone writes after a picture, or in a HEIF's `sefd` box: blocks, each with its kind, a
 * name and a value, then a list of them ("SEFH", a version, how many; for each its kind, how far before
 * the list it is and how long), the list's length and "SEFT". Zeros before the first; everything else must
 * be one of the blocks, listed in the file's order. Null for anything else. `known`: by its name, which is
 * no name where it is a long one.
 */
export function samsungBlocks(tail: Uint8Array) {
    const end = tail.length - 8;
    if (end < 12 || ascii(tail, end + 4, 4) !== 'SEFT') return null;
    const list = end - le32(tail, end);
    if (list < 0 || list + 12 > end || ascii(tail, list, 4) !== 'SEFH') return null;
    const count = le32(tail, list + 8);
    if (count === 0 || count * 12 !== end - list - 12) return null;
    let at = list - le32(tail, list + 16);
    if (at < 0 || at > list || tail.subarray(0, at).some((byte) => byte !== 0)) return null;
    const blocks: { kind: number; name: string; value: Uint8Array; known: boolean }[] = [];
    for (let entry = list + 12; entry < end; entry += 12) {
        const size = le32(tail, entry + 8);
        if (list - le32(tail, entry + 4) !== at || size < 8 || at + size > list) return null;
        const name = le32(tail, at + 4);
        if (le32(tail, at) !== le32(tail, entry) || name > size - 8) return null;
        const words = name > SAMSUNG_NAME_MAX ? '' : ascii(tail, at + 8, name);
        blocks.push({
            kind: le32(tail, at),
            name: words,
            value: tail.subarray(at + 8 + name, at + size),
            known: SAMSUNG_WORDS.has(words),
        });
        at += size;
    }
    return at === list ? blocks : null;
}

/*
 * One may be the network's country (`MCC_Data`), an app's own words or a video: only the ones known, and
 * those emptied, name no place.
 */
const samsungNamesNoPlace = (tail: Uint8Array) =>
    !!samsungBlocks(tail)?.every(({ value, known }) => known || value.every((byte) => byte === 0));

/*
 * The properties XMP may hold and still name no place, by their namespace, each matched exactly: what
 * iPhones, Pixels, Samsungs, Lightroom and Photoshop write in an ordinary photo. A place may be in any
 * other, and is in some of these namespaces' own (`dc:coverage`, `photoshop:City`, `exif:GPSLatitude`), as
 * it often is in keywords (`dc:subject`, `lr:hierarchicalSubject`). What a Google camera keeps for itself
 * (`hdrp_makernote`, `shot_log_data`) is taken as any maker's note is. e2e/fixtures/images/info/make_info.py
 * holds the same list, the core's and this one to it.
 */
export const XMP_KNOWN = new Map(
    (
        [
            [
                'http://www.w3.org/1999/02/22-rdf-syntax-ns#',
                `RDF Description Bag Seq Alt li about parseType resource value type ID nodeID`,
            ],
            ['adobe:ns:meta/', `xmpmeta xmptk`],
            ['http://www.w3.org/XML/1998/namespace', `lang`],
            ['http://purl.org/dc/elements/1.1/', `format creator rights title description`],
            [
                'http://ns.adobe.com/xap/1.0/',
                `CreateDate ModifyDate MetadataDate CreatorTool Rating Label`,
            ],
            ['http://ns.adobe.com/xap/1.0/rights/', `Marked WebStatement UsageTerms Owner`],
            [
                'http://ns.adobe.com/xap/1.0/mm/',
                `DocumentID InstanceID OriginalDocumentID PreservedFileName DerivedFrom History`,
            ],
            [
                'http://ns.adobe.com/xap/1.0/sType/ResourceRef#',
                `instanceID documentID originalDocumentID`,
            ],
            [
                'http://ns.adobe.com/xap/1.0/sType/ResourceEvent#',
                `action instanceID when softwareAgent changed parameters`,
            ],
            ['http://ns.adobe.com/xap/1.0/sType/Dimensions#', `w h unit`],
            ['http://ns.adobe.com/xmp/sType/Area#', `x y w h d unit`],
            ['http://ns.adobe.com/xmp/note/', `HasExtendedXMP`],
            [
                'http://ns.adobe.com/photoshop/1.0/',
                `DateCreated ColorMode ICCProfile LegacyIPTCDigest SidecarForExtension DocumentAncestors
        Credit Source AuthorsPosition CaptionWriter Headline Instructions`,
            ],
            [
                'http://ns.adobe.com/tiff/1.0/',
                `Make Model Orientation XResolution YResolution ResolutionUnit ImageWidth ImageLength
        BitsPerSample Compression PhotometricInterpretation SamplesPerPixel PlanarConfiguration
        YCbCrSubSampling YCbCrPositioning Software DateTime Artist Copyright ImageDescription
        NativeDigest`,
            ],
            [
                'http://ns.adobe.com/exif/1.0/',
                `ExifVersion FlashpixVersion ColorSpace ComponentsConfiguration CompressedBitsPerPixel
        PixelXDimension PixelYDimension UserComment DateTimeOriginal DateTimeDigitized
        ExposureTime FNumber ExposureProgram ISOSpeedRatings ShutterSpeedValue ApertureValue
        BrightnessValue ExposureBiasValue MaxApertureValue SubjectDistance MeteringMode
        LightSource Flash Fired Return Mode Function RedEyeMode FocalLength
        FocalPlaneXResolution FocalPlaneYResolution FocalPlaneResolutionUnit ExposureIndex
        SensingMethod FileSource SceneType CustomRendered ExposureMode WhiteBalance
        DigitalZoomRatio FocalLengthIn35mmFilm SceneCaptureType GainControl Contrast Saturation
        Sharpness SubjectDistanceRange ImageUniqueID NativeDigest`,
            ],
            [
                'http://cipa.jp/exif/1.0/',
                `PhotographicSensitivity SensitivityType StandardOutputSensitivity
        RecommendedExposureIndex CameraOwnerName BodySerialNumber LensSpecification LensMake
        LensModel LensSerialNumber OffsetTime OffsetTimeOriginal OffsetTimeDigitized`,
            ],
            [
                'http://ns.adobe.com/exif/1.0/aux/',
                `SerialNumber LensInfo Lens LensID LensSerialNumber ImageNumber ApproximateFocusDistance
        FlashCompensation Firmware OwnerName DistortionCorrectionAlreadyApplied
        LateralChromaticAberrationCorrectionAlreadyApplied VignetteCorrectionAlreadyApplied`,
            ],
            [
                'http://ns.adobe.com/hdr-gain-map/1.0/',
                `Version BaseRenditionIsHDR GainMapMin GainMapMax Gamma OffsetSDR OffsetHDR
        HDRCapacityMin HDRCapacityMax`,
            ],
            [
                'http://iptc.org/std/Iptc4xmpExt/2008-02-29/',
                `DigitalSourceType DigitalSourceFileType`,
            ],
            [
                'http://ns.google.com/photos/1.0/camera/',
                `MotionPhoto MotionPhotoVersion MotionPhotoPresentationTimestampUs MicroVideo
        MicroVideoVersion MicroVideoOffset MicroVideoPresentationTimestampUs SpecialTypeID
        hdrp_makernote HdrPlusMakernote shot_log_data`,
            ],
            ['http://ns.google.com/photos/1.0/container/', `Directory Item`],
            [
                'http://ns.google.com/photos/1.0/container/item/',
                `Mime Semantic Length Padding Label`,
            ],
            ['http://ns.apple.com/HDRGainMap/1.0/', `HDRGainMapVersion HDRGainMapHeadroom`],
            [
                'http://ns.apple.com/pixeldatainfo/1.0/',
                `AuxiliaryImageType NativeFormat StoredFormat`,
            ],
            [
                'http://ns.apple.com/faceinfo/1.0/',
                `AngleInfoRoll AngleInfoYaw ConfidenceLevel FaceID Timestamp`,
            ],
            [
                'http://www.metadataworkinggroup.com/schemas/regions/',
                `Regions RegionList AppliedToDimensions Area Type Name FocusUsage Extensions`,
            ],
            [
                'http://ns.adobe.com/camera-raw-settings/1.0/',
                `Version ProcessVersion WhiteBalance Temperature Tint Exposure2012 Contrast2012
        Highlights2012 Shadows2012 Whites2012 Blacks2012 Texture Clarity2012 Dehaze Vibrance
        Saturation IncrementalTemperature IncrementalTint ParametricShadows ParametricDarks
        ParametricLights ParametricHighlights ParametricShadowSplit ParametricMidtoneSplit
        ParametricHighlightSplit Sharpness SharpenRadius SharpenDetail SharpenEdgeMasking
        LuminanceSmoothing LuminanceNoiseReductionDetail LuminanceNoiseReductionContrast
        ColorNoiseReduction ColorNoiseReductionDetail ColorNoiseReductionSmoothness
        SplitToningShadowHue SplitToningShadowSaturation SplitToningHighlightHue
        SplitToningHighlightSaturation SplitToningBalance ColorGradeMidtoneHue
        ColorGradeMidtoneSat ColorGradeShadowLum ColorGradeMidtoneLum ColorGradeHighlightLum
        ColorGradeBlending ColorGradeGlobalHue ColorGradeGlobalSat ColorGradeGlobalLum
        AutoLateralCA LensProfileEnable LensProfileSetup LensProfileName LensProfileFilename
        LensProfileDigest LensProfileDistortionScale LensProfileVignettingScale
        LensManualDistortionAmount VignetteAmount VignetteMidpoint DefringePurpleAmount
        DefringePurpleHueLo DefringePurpleHueHi DefringeGreenAmount DefringeGreenHueLo
        DefringeGreenHueHi PerspectiveUpright PerspectiveVertical PerspectiveHorizontal
        PerspectiveRotate PerspectiveAspect PerspectiveScale PerspectiveX PerspectiveY
        GrainAmount GrainSize GrainFrequency PostCropVignetteAmount PostCropVignetteMidpoint
        PostCropVignetteFeather PostCropVignetteRoundness PostCropVignetteStyle
        PostCropVignetteHighlightContrast ShadowTint RedHue RedSaturation GreenHue
        GreenSaturation BlueHue BlueSaturation OverrideLookVignette ToneCurveName2012
        ToneCurvePV2012 ToneCurvePV2012Red ToneCurvePV2012Green ToneCurvePV2012Blue
        CameraProfile CameraProfileDigest HasSettings CropTop CropLeft CropBottom CropRight
        CropAngle CropConstrainToWarp HasCrop AlreadyApplied RawFileName Look Name Amount UUID
        SupportsAmount SupportsMonochrome SupportsOutputReferred Copyright Group Parameters
        ConvertToGrayscale LookTable HDREditMode CurveRefineSaturation HueAdjustmentRed
        HueAdjustmentOrange HueAdjustmentYellow HueAdjustmentGreen HueAdjustmentAqua
        HueAdjustmentBlue HueAdjustmentPurple HueAdjustmentMagenta SaturationAdjustmentRed
        SaturationAdjustmentOrange SaturationAdjustmentYellow SaturationAdjustmentGreen
        SaturationAdjustmentAqua SaturationAdjustmentBlue SaturationAdjustmentPurple
        SaturationAdjustmentMagenta LuminanceAdjustmentRed LuminanceAdjustmentOrange
        LuminanceAdjustmentYellow LuminanceAdjustmentGreen LuminanceAdjustmentAqua
        LuminanceAdjustmentBlue LuminanceAdjustmentPurple LuminanceAdjustmentMagenta`,
            ],
        ] as const
    ).map(([space, names]) => [space as string, new Set(names.split(/\s+/))]),
);
export const RDF = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#';

const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/* An XMP packet that can be read and has nothing in it but properties that name no place. */
export function xmpNamesNoPlace(packet: Uint8Array) {
    let text: string;
    try {
        text = utf8.decode(packet);
    } catch {
        return false;
    }
    const names = new XmpReader(text).names();
    return (
        !!names?.some(([space, name]) => space === RDF && name === 'RDF') &&
        names.every(([space, name]) => XMP_KNOWN.get(space)?.has(name))
    );
}

const NAME = /[^=<>/"' \t\r\n]+/y;
/* What gives an attribute its value, and the space after it. */
const VALUE = /[ \t\r\n]*=[ \t\r\n]*(?:"([^"]*)"|'([^']*)')[ \t\r\n]*/y;

/*
 * Reads a packet's names, and how far it got: each one it meets, a declaration too, is counted as it is read,
 * and it goes no further than XMP_NAMES_MAX of them.
 */
export class XmpReader {
    at = 0;
    read = 0;
    /* Where each name `names` gives is, with its value or all that is in its element: from its first letter to past its last. */
    readonly parts: { space: string; name: string; start: number; end: number }[] = [];

    /* Each attribute's value, and each text between two tags (of no name), in the packet's order. */
    readonly values: { space: string; name: string; start: number; end: number }[] = [];

    constructor(private readonly text: string) {}

    /*
     * Every element and attribute of the packet, each with its namespace. Null for anything XMP isn't written
     * with that could make one read as another: a declaration of its own words, an attribute without a
     * namespace, a prefix that isn't declared in or above its tag, or is declared as two, or elements that
     * don't close; and for more names than are read.
     */
    names(): [space: string, name: string][] | null {
        const { text } = this;
        const spaces = new Map([['xml', 'http://www.w3.org/XML/1998/namespace']]);
        // The namespace of an element without a prefix, in each element that is open; first, outside them all.
        const open = [''];
        // The elements that are open, each as its part.
        const within: (typeof this.parts)[number][] = [];
        let after = 0;
        for (
            this.at = text.indexOf('<');
            this.at >= 0;
            this.at = text.indexOf('<', (after = this.at))
        ) {
            if (after < this.at)
                this.values.push({ space: '', name: '', start: after, end: this.at });
            this.at += 1;
            const next = text[this.at];
            if (next === '?' || next === '/') {
                const end = next === '?' ? '?>' : '>';
                const at = text.indexOf(end, this.at + 1);
                if (at < 0) return null;
                this.at = at + end.length;
                if (next === '/') {
                    open.pop();
                    const closes = within.pop();
                    if (closes) closes.end = this.at;
                }
                if (open.length === 0) return null;
                continue;
            }
            const start = this.at - 1;
            const element = this.name();
            if (element === null) return null;
            let around = open.at(-1)!;
            const named: { name: string; start: number; end: number; value: Span }[] = [];
            while (' \t\r\n'.includes(text[this.at] ?? '>')) this.at++;
            while (text[this.at] !== '/' && text[this.at] !== '>') {
                const from = this.at;
                const name = this.name();
                VALUE.lastIndex = this.at;
                const given = name === null ? null : VALUE.exec(text);
                if (name === null || !given) return null;
                this.at = VALUE.lastIndex;
                const value = given[1] ?? given[2]!;
                if (name === 'xmlns') around = value;
                else if (name.startsWith('xmlns:')) {
                    const prefix = name.slice('xmlns:'.length);
                    if ((spaces.get(prefix) ?? value) !== value) return null;
                    spaces.set(prefix, value);
                } else {
                    const at = given.index + given[0].search(/["']/) + 1;
                    named.push({ name, start: from, end: this.at, value: [at, at + value.length] });
                }
            }
            const closed = text[this.at] === '/';
            if (closed) this.at++;
            if (text[this.at] !== '>') return null;
            this.at += 1;
            const whole = { space: around, name: element, start, end: this.at };
            if (!closed) {
                open.push(around);
                within.push(whole);
            }
            const inSpace = (name: string) => {
                const colon = name.indexOf(':');
                const space = colon < 0 ? undefined : spaces.get(name.slice(0, colon));
                return space === undefined ? null : { space, name: name.slice(colon + 1) };
            };
            for (const { name, value, ...span } of named) {
                const found = inSpace(name);
                if (!found) return null;
                this.parts.push({ ...found, ...span });
                this.values.push({ ...found, start: value[0], end: value[1] });
            }
            const found = element.includes(':') ? inSpace(element) : whole;
            if (!found) return null;
            this.parts.push(Object.assign(whole, found));
        }
        return open.length === 1 ? this.parts.map(({ space, name }) => [space, name]) : null;
    }

    /* What is next as a name, counted. */
    private name() {
        this.read += 1;
        if (this.read > XMP_NAMES_MAX) return null;
        NAME.lastIndex = this.at;
        const name = NAME.exec(this.text)?.[0] ?? null;
        this.at += name?.length ?? 0;
        return name;
    }
}

/*
 * Photoshop's image resources ("8BIM", an id, a padded name, a size, padded data), read to their end: IPTC
 * without a place, no EXIF or XMP of their own, and a thumbnail (28 bytes, then the picture) that is `bare`
 * of one.
 */
async function photoshopNamesNoPlace(
    resources: Uint8Array,
    bare: (jpeg: Uint8Array) => Promise<boolean>,
) {
    let at = 0;
    while (ascii(resources, at, 4) === '8BIM') {
        if (at + 7 > resources.length) return false;
        const id = (resources[at + 4]! << 8) | resources[at + 5]!;
        const name = 1 + resources[at + 6]!;
        const data = at + 6 + name + (name & 1) + 4;
        if (data > resources.length) return false;
        const size = be32(resources, data - 4);
        if (data + size > resources.length) return false;
        if (id >= 0x0422 && id <= 0x0424) return false;
        const body = resources.subarray(data, data + size);
        if (id === 0x0404 && !iptcNamesNoPlace(body)) return false;
        if (id === 0x0409 || id === 0x040c) {
            // Its kind, 0 for pixels or 1 for a JPEG, and how many bytes of one there are.
            const kind = body.length < 4 ? 2 : be32(body, 0);
            if (kind > 1 || (kind === 1 && body.length < 28)) return false;
            const length = kind === 1 ? be32(body, 20) : 0;
            if (kind === 1 && body.length < 28 + length) return false;
            if (kind === 1 && !(await bare(body.subarray(28, 28 + length)))) return false;
        }
        at = data + size + (size & 1);
    }
    return resources.subarray(at).every((byte) => byte === 0);
}

function iptcNamesNoPlace(records: Uint8Array) {
    let at = 0;
    while (at + 5 <= records.length && records[at] === 0x1c) {
        const [record, dataset] = [records[at + 1]!, records[at + 2]!];
        const size = (records[at + 3]! << 8) | records[at + 4]!;
        // An extended dataset (its size's top bit set) isn't read.
        if (size >= 0x8000 || at + 5 + size > records.length) return false;
        if (record === 2 && size > 0 && IPTC_PLACES.has(dataset)) return false;
        at += 5 + size;
    }
    return records.subarray(at).every((byte) => byte === 0);
}

/* What it says */

function described({ header, details, clean }: Found): PhotoInfo {
    const { image, camera, place } = details ?? { image: [], camera: [], place: [] };
    const heif = header[0] !== 0xff && ascii(header, 4, 4) === 'meta';
    const stored = storedSize(header, heif);
    // A HEIF's own crop and rotation are what is shown, whatever its EXIF says.
    const sideways = !heif && (details?.orientation ?? 1) >= 5;
    const size =
        stored && sideways ? { width: stored.height, height: stored.width } : (stored ?? null);
    const taken = [
        [0x9003, 0x9011],
        [0x9004, 0x9012],
    ]
        .map(([date, offset]) => {
            const time = localTime(words(camera, date!));
            return time ? { time, offset: zone(words(camera, offset!)) } : null;
        })
        .find((found) => found !== null);
    return {
        taken: taken?.time ?? null,
        takenOffset: taken?.offset ?? null,
        camera: cameraName(text(image, 0x010f), text(image, 0x0110)),
        lens: text(camera, 0xa434),
        exposure: exposure(camera),
        width: size?.width ?? null,
        height: size?.height ?? null,
        software: text(image, 0x0131),
        author: text(image, 0x013b),
        copyright: copyright(image),
        caption: text(image, 0x010e),
        place: coordinates(place, LATITUDE, LONGITUDE) ?? (clean ? null : 'unread'),
        destination: coordinates(place, TO_LATITUDE, TO_LONGITUDE),
        offMap: details?.otherDatum ?? false,
    };
}

const valueOf = (tags: readonly Value[], tag: number) => tags.find((value) => value.tag === tag);

function words(tags: readonly Value[], tag: number) {
    const value = valueOf(tags, tag);
    return value && 'text' in value ? value.text : null;
}

const text = (tags: readonly Value[], tag: number) => shown(words(tags, tag));

type Ranges = readonly (readonly [first: number, last: number])[];
/* Every kind of space and line end there is (Unicode's White_Space). */
const SPACES: Ranges = [
    [0x09, 0x0d],
    [0x20, 0x20],
    [0x85, 0x85],
    [0xa0, 0xa0],
    [0x1680, 0x1680],
    [0x2000, 0x200a],
    [0x2028, 0x2029],
    [0x202f, 0x202f],
    [0x205f, 0x205f],
    [0x3000, 0x3000],
];
/*
 * Control and direction characters, and the invisible ones that mark other text. Not the zero-width
 * joiner and non-joiner, which Persian, Hindi and emoji are written with.
 */
const UNSEEN: Ranges = [
    [0x00, 0x1f],
    [0x7f, 0x9f],
    [0xad, 0xad],
    [0x61c, 0x61c],
    [0x180e, 0x180e],
    [0x200b, 0x200b],
    [0x200e, 0x200f],
    [0x202a, 0x202e],
    [0x2060, 0x206f],
    [0xfeff, 0xfeff],
    [0xfff9, 0xfffb],
    [0xe0000, 0xe007f],
];
const within = (ranges: Ranges, point: number) =>
    ranges.some(([first, last]) => point >= first && point <= last);

/*
 * A text as it is shown: UTF-8, or Latin-1 where it isn't; on one line; without control, invisible or
 * direction characters, which could make it read as something else or turn what follows it.
 */
function shown(bytes: Uint8Array | null) {
    if (!bytes) return null;
    let decoded: string;
    try {
        decoded = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    } catch {
        decoded = String.fromCharCode(...bytes);
    }
    let line = '';
    for (const character of decoded) {
        const point = character.codePointAt(0)!;
        if (within(SPACES, point)) line += line && !line.endsWith(' ') ? ' ' : '';
        else if (!within(UNSEEN, point)) line += character;
    }
    return line.trimEnd() || null;
}

/* The photographer's and the editor's, whichever are there. */
function copyright(tags: readonly Value[]) {
    const bytes = words(tags, COPYRIGHT);
    if (!bytes) return null;
    const nul = bytes.indexOf(0);
    const parts = nul < 0 ? [bytes] : [bytes.subarray(0, nul), bytes.subarray(nul + 1)];
    return parts.map(shown).filter(Boolean).join(', ') || null;
}

/* "Canon EOS R6", not "Canon Canon EOS R6": the maker before the model unless the model starts with it. */
function cameraName(make: string | null, model: string | null) {
    if (!make || !model) return model ?? make;
    const first = (name: string) =>
        name.split(' ')[0]!.replace(/[A-Z]/g, (letter) => letter.toLowerCase());
    return first(make) === first(model) ? model : `${make} ${model}`;
}

/* EXIF's "2026:11:30 16:20:05" as "2026-11-30T16:20:05"; null for a date or time there isn't. */
function localTime(bytes: Uint8Array | null) {
    const written = bytes && bytes.length === 19 ? ascii(bytes, 0, 19) : '';
    const parts = /^(\d{4})([:-])(\d\d)\2(\d\d) (\d\d):(\d\d):(\d\d)$/.exec(written);
    if (!parts) return null;
    const [year, month, day, hour, minute, second] = [1, 3, 4, 5, 6, 7].map((i) =>
        Number(parts[i]),
    ) as [number, number, number, number, number, number];
    const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
    const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
    if (!days || year === 0 || day < 1 || day > days) return null;
    if (hour > 23 || minute > 59 || second > 59) return null;
    return `${parts[1]}-${parts[3]}-${parts[4]}T${parts[5]}:${parts[6]}:${parts[7]}`;
}

/* "+01:00", as recorded; "Z" is "+00:00". */
function zone(bytes: Uint8Array | null) {
    const written = bytes && bytes.length <= 6 ? ascii(bytes, 0, 6) : '';
    if (written === 'Z') return '+00:00';
    const parts = /^[+-](\d\d):(\d\d)$/.exec(written);
    return parts && Number(parts[1]) <= 14 && Number(parts[2]) <= 59 ? written : null;
}

type Ratio = readonly [n: number, d: number];

/* A ratio above zero, its two parts. */
function ratio(tags: readonly Value[], tag: number): Ratio | null {
    const value = valueOf(tags, tag);
    if (!value || !('numbers' in value) || value.numbers.length !== 2) return null;
    const [n, d] = value.numbers as [number, number];
    return n > 0 && d > 0 ? [n, d] : null;
}

/* To a tenth, a half up; the tenth left out when it is none. Whole numbers throughout. */
function tenths([n, d]: Ratio) {
    const all = Math.floor((n * 20 + d) / (2 * d));
    return all % 10 === 0 ? String(all / 10) : `${Math.floor(all / 10)}.${all % 10}`;
}

/* The shutter as cameras write it: "1/250 s", "0.3 s", "30 s". */
function shutter([n, d]: Ratio) {
    return n >= d || (n * 10 >= d * 3 && d % n !== 0)
        ? `${tenths([n, d])} s`
        : `1/${Math.floor((d * 2 + n) / (2 * n))} s`;
}

function exposure(tags: readonly Value[]) {
    const whole = (tag: number) => {
        const value = valueOf(tags, tag);
        return value && 'numbers' in value ? value.numbers[0]! : null;
    };
    // 65,535 in the first says the speed is past it, in one of the others.
    const first = whole(0x8827);
    const iso =
        first === null || first === 65_535
            ? (whole(0x8832) ?? whole(0x8833) ?? whole(0x8831) ?? first)
            : first;
    const time = ratio(tags, 0x829a);
    const stop = ratio(tags, 0x829d);
    const length = ratio(tags, 0x920a);
    return (
        [
            time && shutter(time),
            stop && `f/${tenths(stop)}`,
            iso && `ISO ${iso}`,
            length && `${tenths(length)} mm`,
        ]
            .filter(Boolean)
            .join(' · ') || null
    );
}

/*
 * The place in millionths of a degree: each side's degrees, minutes and seconds, and the letter that
 * says which half of the earth it is in. Null unless every part is there and it is on the earth.
 */
function coordinates(tags: readonly Value[], north: number, east: number): PhotoPoint | null {
    const side = (tag: number, letters: string, most: number) => {
        const value = valueOf(tags, tag);
        // RATIONAL (5): a place below zero is a letter's to say, never a sign's.
        if (!value || !('numbers' in value) || value.type !== 5) return null;
        const [dn, dd, mn, md, sn, sd] = value.numbers as [
            number,
            number,
            number,
            number,
            number,
            number,
        ];
        if (dd === 0 || md === 0 || sd === 0) return null;
        const [minutes, seconds] = [mn / md, sn / sd];
        const all = dn / dd + minutes / 60 + seconds / 3600;
        if (minutes > 60 || seconds > 60 || all > most) return null;
        // The letter's tag is just before the side's.
        const written = words(tags, tag - 1);
        const letter = written ? ascii(written, 0, 1).toUpperCase() : '';
        if (letter === '' || !letters.includes(letter)) return null;
        const e6 = Math.floor(all * 1e6 + 0.5);
        return letter === letters[1] && e6 !== 0 ? -e6 : e6;
    };
    const latitudeE6 = side(north, 'NS', 90);
    const longitudeE6 = side(east, 'EW', 180);
    return latitudeE6 === null || longitudeE6 === null ? null : { latitudeE6, longitudeE6 };
}

/* An image's size from its header: as stored, or for a HEIF as shown. */
function storedSize(file: Uint8Array, heif: boolean) {
    const size = heif ? heifSize(file) : flatSize(file);
    return size && size.width > 0 && size.height > 0 ? size : null;
}

function flatSize(file: Uint8Array): { width: number; height: number } | null {
    if (ascii(file, 0, 8) === PNG)
        return file.length >= 28 && ascii(file, 12, 4) === 'IHDR' && be32(file, 8) >= 8
            ? { width: be32(file, 16), height: be32(file, 20) }
            : null;
    if (ascii(file, 0, 4) === 'RIFF') return webpSize(file);
    for (let at = 2; at + 9 <= file.length; at += 2 + ((file[at + 2]! << 8) | file[at + 3]!))
        if (isFrame(file[at + 1]!))
            return {
                width: (file[at + 7]! << 8) | file[at + 8]!,
                height: (file[at + 5]! << 8) | file[at + 6]!,
            };
    return null;
}

function webpSize(file: Uint8Array) {
    if (file.length < 30) return null;
    const kind = ascii(file, 12, 4);
    if (kind === 'VP8X')
        return { width: 1 + (le32(file, 24) & 0xffffff), height: 1 + (le32(file, 26) >>> 8) };
    if (kind === 'VP8L' && file[20] === 0x2f) {
        const bits = le32(file, 21);
        return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
    }
    if (kind === 'VP8 ')
        return {
            width: (file[26]! | (file[27]! << 8)) & 0x3fff,
            height: (file[28]! | (file[29]! << 8)) & 0x3fff,
        };
    return null;
}
