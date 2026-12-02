import { COPYRIGHT, LATITUDE, LONGITUDE, readDetails, type Value } from './details';
import { heifMetadata, heifSize } from './heif';
import { exifBlock, locationBesideExif, tiffHasGps } from './location';

/*
 * Photo details in Info (docs/editing-design.md, "As built: photo details in Info"): when, where and
 * with what a JPEG, PNG, WebP or HEIF was taken. The web's twin of the core's photo_info.rs, held to
 * the same values by e2e/fixtures/images/info/info.json and fuzzed against it (differential.ts
 * --target details).
 *
 * Read by range, never the whole of a large photo: the container is walked by its own lengths and
 * only its metadata kept, as a small stand-in of the file (`Skim`) that the readers an edit uses take
 * as they take the file: `exifBlock` and `readDetails` for EXIF, location.ts for a place anywhere
 * else. Nothing here parses EXIF itself.
 */

/* What one read asks for at least: a camera's metadata is inside the first. */
const WINDOW = 256 * 1024;
/* The largest single piece of metadata read, and the most of them all together. */
const ITEM_MAX = 1024 * 1024;
const SKIM_MAX = 8 * 1024 * 1024;
/* The most read of one file, whatever it claims: past it there may be more that isn't read. */
const READ_MAX = 32 * 1024 * 1024;
/* The most segments, chunks or boxes walked. */
const STEPS_MAX = 4096;
/* The largest HEIF `meta` box read, and the furthest into a HEIF its metadata may lie. */
const META_MAX = 4 * 1024 * 1024;
const REACH_MAX = 64 * 1024 * 1024;

/*
 * Where a photo says it was taken: nowhere; a point, in millionths of a degree, north and east
 * positive, within the earth; or perhaps somewhere HushOS doesn't read (XMP, IPTC, a PNG's packed
 * text, a GPS directory that isn't as EXIF has it, or metadata past what is read).
 */
export type PhotoPlace = { latitudeE6: number; longitudeE6: number } | 'unread' | null;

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
};

export type PhotoReader = {
    size: number;
    read(offset: number, length: number): Promise<Uint8Array>;
};

/*
 * A photo's details, read through `reader` by range. Rejects as a read does (offline, closed); a file
 * that isn't a photo, or whose metadata can't be read, has none.
 */
export async function readPhotoInfo(reader: PhotoReader): Promise<PhotoInfo> {
    return described(await skim(reader));
}

/* A place's coordinates as text, latitude first: "51.507361, -0.127500". */
export const coordinatesText = (place: { latitudeE6: number; longitudeE6: number }) =>
    `${degrees(place.latitudeE6)}, ${degrees(place.longitudeE6)}`;

/*
 * OpenStreetMap at a place, with a pin. Null outside the earth: built from the checked numbers, never
 * from text out of the file.
 */
export function mapAddress({
    latitudeE6,
    longitudeE6,
}: {
    latitudeE6: number;
    longitudeE6: number;
}) {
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

/* The file a window at a time: what is asked for, and what is likely asked for next with it. */
class Window {
    private start = 0;
    private bytes: Uint8Array = new Uint8Array(0);
    private spent = 0;
    constructor(private readonly reader: PhotoReader) {}
    /* Whether more was asked for than is read of one file. */
    get over() {
        return this.spent > READ_MAX;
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
}

/*
 * A photo's metadata as a small file of its kind, without its pixels. `lost`: there is metadata that
 * could name a place and wasn't read (too large, or not found again).
 */
type Skim = { file: Uint8Array; lost: boolean };

class Pieces {
    lost = false;
    private readonly all: Uint8Array[];
    private length: number;
    constructor(head: Uint8Array) {
        this.all = [head];
        this.length = head.length;
    }
    /* A piece kept (copied out of its window), unless there is too much already. */
    keep(piece: Uint8Array) {
        if (this.length + piece.length > SKIM_MAX) this.lost = true;
        else {
            this.all.push(piece.slice());
            this.length += piece.length;
        }
    }
    done(): Skim {
        const file = new Uint8Array(this.length);
        let at = 0;
        for (const piece of this.all) {
            file.set(piece, at);
            at += piece.length;
        }
        return { file, lost: this.lost };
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

async function skim(reader: PhotoReader): Promise<Skim> {
    const window = new Window(reader);
    const { file, lost } = await walked(window);
    return { file, lost: lost || window.over };
}

async function walked(window: Window): Promise<Skim> {
    const head = (await window.get(0, Math.min(window.size, 16))) ?? new Uint8Array(0);
    if (head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return skimJpeg(window);
    if (ascii(head, 0, 8) === PNG) return skimPng(window);
    if (ascii(head, 0, 4) === 'RIFF' && ascii(head, 8, 4) === 'WEBP') return skimWebp(window);
    if (ascii(head, 4, 4) === 'ftyp') return skimHeif(window);
    return { file: new Uint8Array(0), lost: false };
}

const isFrame = (marker: number) =>
    marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;

/* The frame header, and every APP1 and APP13 before the scan. */
async function skimJpeg(window: Window): Promise<Skim> {
    const out = new Pieces(Uint8Array.of(0xff, 0xd8));
    let at = 2;
    for (let step = 0; step < STEPS_MAX; step++) {
        const head = await window.get(at, 4);
        if (!head || head[0] !== 0xff) return out.done();
        const marker = head[1]!;
        if (marker === 0xff) {
            at += 1;
            continue;
        }
        const length = (head[2]! << 8) | head[3]!;
        if (marker === 0xda || marker === 0xd9 || length < 2) return out.done();
        if (marker === 0xe1 || marker === 0xed || isFrame(marker)) {
            const segment = await window.get(at, 2 + length);
            if (!segment) return out.done();
            out.keep(segment);
        }
        at += 2 + length;
    }
    out.lost = true;
    return out.done();
}

const PNG_SAYS = new Set(['IHDR', 'eXIf', 'tEXt', 'zTXt', 'iTXt']);

/*
 * A PNG's chunks that say anything, before its image data and after it. Image data in one large chunk
 * is stepped over; in many (an encoder's few KiB each) the file's last part is read, which holds the
 * last of them, and the chunks found in it again.
 */
async function skimPng(window: Window): Promise<Skim> {
    const out = new Pieces(latin(PNG));
    let at = 8;
    for (let step = 0; step < STEPS_MAX; step++) {
        const head = await window.get(at, 8);
        if (!head) return out.done();
        const length = be32(head, 0);
        const kind = ascii(head, 4, 4);
        if (kind === 'IEND') return out.done();
        if (kind === 'IDAT' && length < ITEM_MAX) {
            const from = Math.max(at, window.size - length - WINDOW);
            const tail = (await window.get(from, window.size - from)) ?? new Uint8Array(0);
            pngTail(out, tail, from === at);
            return out.done();
        }
        if (PNG_SAYS.has(kind)) {
            if (length > ITEM_MAX) out.lost = true;
            else {
                const chunk = await window.get(at, 12 + length);
                if (!chunk) return out.done();
                out.keep(chunk);
            }
        }
        at += 12 + length;
    }
    out.lost = true;
    return out.done();
}

/*
 * The chunks of a PNG's last part: from its start when a chunk is known to begin there, or the first
 * "IDAT" in it whose chunks lead to the file's end.
 */
function pngTail(out: Pieces, tail: Uint8Array, begins: boolean) {
    const chunk = (at: number) => {
        if (at + 4 > tail.length) return null;
        const end = at + 12 + be32(tail, at);
        return end <= tail.length ? { kind: ascii(tail, at + 4, 4), end } : null;
    };
    const leads = (start: number) => {
        for (let at = start, found = chunk(at); found; at = found.end, found = chunk(at))
            if (found.kind === 'IEND') return true;
        return false;
    };
    const starts: number[] = [];
    for (let at = 4; !begins && at + 4 <= tail.length && starts.length < 64; at++)
        if (tail[at] === 0x49 && ascii(tail, at, 4) === 'IDAT') starts.push(at - 4);
    const start = begins ? 0 : starts.find(leads);
    if (start === undefined) {
        // More after the image data than was read.
        out.lost = true;
        return;
    }
    for (let at = start, found = chunk(at); found && found.kind !== 'IEND'; found = chunk(at)) {
        if (found.kind !== 'IHDR' && PNG_SAYS.has(found.kind))
            out.keep(tail.subarray(at, found.end));
        at = found.end;
    }
}

/* A WebP's `EXIF` and `XMP ` chunks, and the start of its first one, which holds its size. */
async function skimWebp(window: Window): Promise<Skim> {
    const out = new Pieces(latin('RIFF\0\0\0\0WEBP'));
    let at = 12;
    for (let step = 0; step < STEPS_MAX; step++) {
        const head = await window.get(at, 8);
        if (!head) return out.done();
        const length = le32(head, 4);
        const kind = head.slice(0, 4);
        const says = ['EXIF', 'XMP '].includes(ascii(kind, 0, 4));
        // Never the first chunk's pixels: its first ten bytes hold the size.
        const wanted = says ? length : Math.min(length, 10);
        if (says && length > ITEM_MAX) out.lost = true;
        else if (says || step === 0) {
            const body = await window.get(at + 8, wanted);
            if (!body) return out.done();
            const chunk = new Uint8Array(8 + wanted + (wanted & 1));
            chunk.set(kind);
            new DataView(chunk.buffer).setUint32(4, wanted, true);
            chunk.set(body, 8);
            out.keep(chunk);
        }
        at += 8 + length + (length & 1);
    }
    out.lost = true;
    return out.done();
}

/*
 * A HEIF with only its `meta` box and the items in it that say anything, each where it is in the
 * file, as `iloc` names them.
 */
async function skimHeif(window: Window): Promise<Skim> {
    let file = new Uint8Array(0);
    const place = (at: number, bytes: Uint8Array) => {
        if (file.length < at + bytes.length) {
            const longer = new Uint8Array(at + bytes.length);
            longer.set(file);
            file = longer;
        }
        file.set(bytes, at);
    };
    let at = 0;
    for (let step = 0; step < 1024; step++) {
        const header = Math.min(16, window.size - at);
        if (header < 8 || at > REACH_MAX) return { file, lost: at > REACH_MAX };
        const head = (await window.get(at, header))?.slice();
        if (!head) return { file, lost: false };
        const short = be32(head, 0);
        const length =
            short === 0
                ? window.size - at
                : short === 1
                  ? header === 16
                      ? be32(head, 8) * 2 ** 32 + be32(head, 12)
                      : 0
                  : short;
        if (length < (short === 1 ? 16 : 8) || length > window.size - at)
            return { file, lost: false };
        if (ascii(head, 4, 4) !== 'meta') {
            place(at, head.subarray(0, length));
            at += length;
            continue;
        }
        if (length > META_MAX) return { file, lost: true };
        const meta = await window.get(at, length);
        if (!meta) return { file, lost: false };
        place(at, meta);
        // A box's length of 0 runs to the file's end: the walk below must see it end here.
        if (short === 0) return { file, lost: true };
        const found = heifMetadata(file, window.size);
        if (!found) return { file, lost: false };
        let { lost } = found;
        let total = 0;
        for (const [start, end] of [...(found.exif ?? []), ...found.mime.flat()]) {
            total += end - start;
            if (end > REACH_MAX || total > META_MAX) {
                lost = true;
                continue;
            }
            const bytes = await window.get(start, end - start);
            if (bytes) place(start, bytes);
        }
        return { file, lost };
    }
    return { file, lost: false };
}

/* What it says */

function described({ file, lost }: Skim): PhotoInfo {
    const block = exifBlock(file);
    const details = readDetails(block);
    const { image, camera, place } = details ?? { image: [], camera: [], place: [] };
    const heif = ascii(file, 4, 4) === 'ftyp';
    const stored = storedSize(file, heif);
    // A HEIF's own rotation is what is shown, whatever its EXIF says.
    const sideways = heif ? stored?.turned : (details?.orientation ?? 1) >= 5;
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
    const at = coordinates(place);
    // A block that can't be read, and points at a place, says as much as one whose place can't.
    const unread =
        lost ||
        (details ? details.placeUnread : block !== null && tiffHasGps(block)) ||
        place.some(({ tag }) => tag === LATITUDE || tag === LONGITUDE) ||
        locationBesideExif(file);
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
        place: at ?? (unread ? 'unread' : null),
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
function coordinates(tags: readonly Value[]) {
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
    const latitudeE6 = side(LATITUDE, 'NS', 90);
    const longitudeE6 = side(LONGITUDE, 'EW', 180);
    return latitudeE6 === null || longitudeE6 === null ? null : { latitudeE6, longitudeE6 };
}

/* An image's stored size from its header, and whether a HEIF turns it a quarter to show it. */
function storedSize(file: Uint8Array, heif: boolean) {
    const size = heif ? heifSize(file) : flatSize(file);
    return size && size.width > 0 && size.height > 0 ? size : null;
}

function flatSize(file: Uint8Array): { width: number; height: number; turned?: boolean } | null {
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
