import type { PhotoDetails, PhotoPair, PhotoSpot, PhotoTaken } from './photo-details';

/*
 * The photo index (docs/photos-design.md 4.2): what Photos draws from before the tree is open, one for
 * each space on a device, a copy of what the tree says and never more than that. Laid out here; sealed in
 * photo-index-seal.ts. The format and its rules are written down for the phones beside the cases both are
 * held to: crates/hushos-core/fixtures/photo-index-cases.md and photo-index-cases.json.
 *
 * Nothing here is a secret, or needs one: the page holds the index open and writes into it as it goes.
 */

export const PHOTO_INDEX_LAYOUT = 1;
const HEAD_BYTES = 16;
export const PHOTO_ENTRY_BYTES = 80;
/* An index is a whole number of these: a locked device doesn't say how many photos it has. */
export const PHOTO_INDEX_STEP = 64 * 1024;

const KINDS = ['unknown', 'other', 'picture', 'video'] as const;
const TIMES = ['unknown', 'none', 'local', 'local-no-offset', 'utc'] as const;
const PLACES = ['unknown', 'none', 'at'] as const;
/* Those that say when: a state added later isn't one until this app knows it. */
const DATED = new Set<string | undefined>(['local', 'local-no-offset', 'utc']);
const PAIRS = ['unknown', 'none', 'live-still', 'live-video', 'raw', 'raw-jpeg'] as const;
/* Shown in the timeline, as last worked out from the tree: it hangs on more than the file (the rules). */
export const PHOTO_SHOWN = 1;
export const PHOTO_THUMBNAIL = 2;
export const PHOTO_EDITED = 4;
/* This account sealed what the entry says. */
export const PHOTO_OWN = 8;
/* In a family's index: one's own, and in Yours too (`photoInYours`). Worked out from the tree, as `PHOTO_SHOWN`. */
export const PHOTO_YOURS = 16;

export type PhotoEntry = {
    id: string;
    versionId: string;
    /* The number of the sealed details it was made from: with the version, whether the file changed since. */
    detailsVersion: number;
    kind: 'picture' | 'video';
    marks: number;
    /*
     * `at` is always a time: where the file has none, or it isn't known, when the file was last changed, in
     * milliseconds since 1970.
     */
    taken: PhotoTaken & { at: number };
    place: PhotoSpot;
    lengthMs: number | null;
    pair: PhotoPair;
};

/* Entries one after another, `count` of them; what is past them is nobody's. */
export type PhotoTable = { bytes: Uint8Array<ArrayBuffer>; count: number };

export const emptyPhotoTable = (): PhotoTable => ({ bytes: new Uint8Array(0), count: 0 });

const HEX = Array.from({ length: 256 }, (_, byte) => byte.toString(16).padStart(2, '0'));
function hexAt(bytes: Uint8Array, at: number, length: number) {
    let out = '';
    for (let index = at; index < at + length; index++) out += HEX[bytes[index]!];
    return out;
}
function uuidAt(bytes: Uint8Array, at: number) {
    const hex = hexAt(bytes, at, 16);
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
function putHex(bytes: Uint8Array, at: number, text: string) {
    const hex = text.replaceAll('-', '');
    if (!/^[0-9a-f]{32}$/.test(hex)) throw new Error('Not an id.');
    for (let index = 0; index < 16; index++)
        bytes[at + index] = Number.parseInt(hex.slice(index * 2, index * 2 + 2), 16);
}
const viewOf = ({ bytes }: PhotoTable) =>
    new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

export const photoIdAt = ({ bytes }: PhotoTable, slot: number) =>
    uuidAt(bytes, slot * PHOTO_ENTRY_BYTES);
export const photoMarksAt = ({ bytes }: PhotoTable, slot: number) =>
    bytes[slot * PHOTO_ENTRY_BYTES + 37]!;
export function setPhotoMarks({ bytes }: PhotoTable, slot: number, marks: number) {
    bytes[slot * PHOTO_ENTRY_BYTES + 37] = marks;
}

/* Whether the entry was made from this very version and these very details. */
export function photoStillAt(
    table: PhotoTable,
    slot: number,
    versionId: string,
    detailsVersion: number,
) {
    const at = slot * PHOTO_ENTRY_BYTES;
    return (
        viewOf(table).getUint32(at + 32) === detailsVersion &&
        uuidAt(table.bytes, at + 16) === versionId
    );
}

export function photoAt(table: PhotoTable, slot: number): PhotoEntry {
    const { bytes } = table;
    const at = slot * PHOTO_ENTRY_BYTES;
    const view = viewOf(table);
    // What this app doesn't know reads as not known.
    const time = TIMES[bytes[at + 38]!] ?? 'unknown';
    const place = PLACES[bytes[at + 39]!] ?? 'unknown';
    const pair = PAIRS[bytes[at + 50]!] ?? 'unknown';
    const moment = Number(view.getBigInt64(at + 40));
    return {
        id: uuidAt(bytes, at),
        versionId: uuidAt(bytes, at + 16),
        detailsVersion: view.getUint32(at + 32),
        kind: bytes[at + 36] === KINDS.indexOf('video') ? 'video' : 'picture',
        marks: bytes[at + 37]!,
        taken:
            time === 'local'
                ? { state: time, at: moment, offsetMinutes: view.getInt16(at + 48) }
                : { state: time, at: moment },
        place:
            place === 'at'
                ? {
                      state: place,
                      latitudeE6: view.getInt32(at + 52),
                      longitudeE6: view.getInt32(at + 56),
                  }
                : { state: place },
        lengthMs: view.getUint32(at + 60) || null,
        pair:
            pair === 'unknown' || pair === 'none'
                ? { state: pair }
                : { state: pair, id: hexAt(bytes, at + 64, 16) },
    };
}

/* Writes `entry` at `slot`, one of the table's or the next after them; the table grows as it must. */
export function putPhoto(table: PhotoTable, slot: number, entry: PhotoEntry) {
    if (slot > table.count) throw new Error('No such place in the index.');
    const at = slot * PHOTO_ENTRY_BYTES;
    if (table.bytes.length < at + PHOTO_ENTRY_BYTES) {
        const grown = new Uint8Array(Math.max(table.bytes.length * 2, PHOTO_INDEX_STEP));
        grown.set(table.bytes);
        table.bytes = grown;
    }
    table.count = Math.max(table.count, slot + 1);
    const { bytes } = table;
    const view = viewOf(table);
    const { taken, place, pair } = entry;
    bytes.fill(0, at, at + PHOTO_ENTRY_BYTES);
    putHex(bytes, at, entry.id);
    putHex(bytes, at + 16, entry.versionId);
    view.setUint32(at + 32, entry.detailsVersion);
    bytes[at + 36] = KINDS.indexOf(entry.kind);
    bytes[at + 37] = entry.marks;
    bytes[at + 38] = TIMES.indexOf(taken.state);
    bytes[at + 39] = PLACES.indexOf(place.state);
    view.setBigInt64(at + 40, BigInt(taken.at));
    if (taken.state === 'local') view.setInt16(at + 48, taken.offsetMinutes);
    bytes[at + 50] = PAIRS.indexOf(pair.state);
    if (place.state === 'at') {
        view.setInt32(at + 52, place.latitudeE6);
        view.setInt32(at + 56, place.longitudeE6);
    }
    view.setUint32(at + 60, entry.lengthMs ?? 0);
    if ('id' in pair) putHex(bytes, at + 64, pair.id);
}

/* Takes the entry at `slot` out: the last one takes its place, and is answered by the slot it had. */
export function dropPhoto(table: PhotoTable, slot: number) {
    const last = table.count - 1;
    if (slot < last)
        table.bytes.copyWithin(
            slot * PHOTO_ENTRY_BYTES,
            last * PHOTO_ENTRY_BYTES,
            (last + 1) * PHOTO_ENTRY_BYTES,
        );
    table.count = last;
    return last;
}

const sizeFor = (count: number) =>
    Math.ceil((HEAD_BYTES + count * PHOTO_ENTRY_BYTES) / PHOTO_INDEX_STEP) * PHOTO_INDEX_STEP;

/*
 * The bytes that are sealed: a head, the entries, and zeros up to the next step. `earlierKeys`: how many
 * of the account's earlier keys PHOTO_OWN was worked out with.
 */
export function packPhotoIndex({ bytes, count }: PhotoTable, earlierKeys = 0) {
    const out = new Uint8Array(sizeFor(count));
    out[0] = PHOTO_INDEX_LAYOUT;
    out[8] = earlierKeys;
    new DataView(out.buffer).setUint32(4, count);
    out.set(bytes.subarray(0, count * PHOTO_ENTRY_BYTES), HEAD_BYTES);
    return out;
}

/*
 * The entries of an opened index; null for one of another layout, of a length its head doesn't make, or with one
 * photo in it twice.
 */
export function unpackPhotoIndex(body: Uint8Array): (PhotoTable & { earlierKeys: number }) | null {
    if (body.length < HEAD_BYTES || body[0] !== PHOTO_INDEX_LAYOUT) return null;
    const count = new DataView(body.buffer, body.byteOffset).getUint32(4);
    if (body.length !== sizeFor(count)) return null;
    const bytes = body.slice(HEAD_BYTES, HEAD_BYTES + count * PHOTO_ENTRY_BYTES);
    const view = viewOf({ bytes, count });
    const seen = new Set<string>();
    for (let slot = 0; slot < count; slot++) {
        const at = slot * PHOTO_ENTRY_BYTES;
        // A letter for every two bytes: 50,000 ids are read here before anything is drawn.
        let id = '';
        for (let part = 0; part < 16; part += 2)
            id += String.fromCharCode(view.getUint16(at + part));
        seen.add(id);
    }
    if (seen.size !== count) return null;
    return {
        bytes,
        count,
        earlierKeys: body[8]!,
    };
}

/*
 * What a camera writes, by name or by type: JPEG, HEIC and RAW. Those are in the timeline as they are; any
 * other picture, also of a format nobody here has heard of, only once it says when it was taken.
 */
const words = (list: string) => new Set(list.split(' '));
const CAMERA = words(
    'jpg jpeg jpe jfif heic heif hif dng cr2 cr3 crw nef nrw arw srf sr2 raf orf rw2 pef srw x3f raw rwl iiq 3fr erf',
);
const CAMERA_TYPES = words(
    'jpeg jpg pjpeg heic heif heic-sequence heif-sequence dng x-adobe-dng x-canon-cr2 x-canon-cr3 x-canon-crw x-nikon-nef x-nikon-nrw x-sony-arw x-sony-srf x-sony-sr2 x-fuji-raf x-olympus-orf x-panasonic-rw2 x-panasonic-raw x-pentax-pef x-samsung-srw x-sigma-x3f x-leica-rwl x-phaseone-iiq x-hasselblad-3fr x-epson-erf',
);
export function needsDate(name: string, mime: string | null) {
    const dot = name.lastIndexOf('.');
    const [family, type = ''] = (mime ?? '').toLowerCase().split('/');
    return !(
        (dot > 0 && CAMERA.has(name.slice(dot + 1).toLowerCase())) ||
        (family === 'image' && CAMERA_TYPES.has(type))
    );
}

/* A picture or a video in the tree, as its row and its sealed details have it. */
export type PhotoFile = {
    id: string;
    versionId: string;
    detailsVersion: number;
    kind: 'picture' | 'video';
    /* When the file was last changed, as its sealed details say; when its version was made, where they don't. */
    changedAt: number;
    thumbnail: boolean;
    /* Its `photo` value, opened (photo.ts); null where it has none, or one that doesn't open here. */
    said: { details: PhotoDetails; own: boolean } | null;
};
/* All an entry says of the file itself; `photoShown` says whether it's in the timeline. */
export function photoEntryOf({ said, kind, changedAt, ...file }: PhotoFile): PhotoEntry {
    const taken = said?.details.taken ?? { state: 'unknown' };
    return {
        id: file.id,
        versionId: file.versionId,
        detailsVersion: file.detailsVersion,
        kind,
        marks:
            (file.thumbnail ? PHOTO_THUMBNAIL : 0) |
            (said?.details.edited ? PHOTO_EDITED : 0) |
            (said?.own ? PHOTO_OWN : 0),
        taken: 'at' in taken ? taken : { state: taken.state, at: changedAt },
        place: said?.details.place ?? { state: 'unknown' },
        lengthMs: kind === 'video' ? (said?.details.lengthMs ?? null) : null,
        pair: said?.details.pair ?? { state: 'unknown' },
    };
}

/* What of a file's place in the tree says whether it's in the timeline: never kept, always asked again. */
export type PhotoStanding = {
    name: string;
    mime: string | null;
    folderId: string;
    /* Below a folder a phone of this person's backs up to, at any depth. */
    backedUp: boolean;
    /* Right in an album (packages/drive/src/album.ts). */
    album: boolean;
};
/*
 * Whether a family's photo is in Yours too, by its marks: one's own is, unless it was put into an album,
 * where it is a copy of what Yours has. Null for one whose row isn't open yet: as it was kept.
 */
export function photoInYours(marks: number, stands: PhotoStanding | null) {
    if (!stands) return (marks & PHOTO_YOURS) !== 0;
    return (marks & PHOTO_OWN) !== 0 && (!stands.album || stands.backedUp);
}
/*
 * Which of a table's photos are in the timeline, in the order of its entries. Of a Live Photo's two
 * files, and of a RAW and its JPEG, the picture every app can show stands for both, where both are in
 * one folder: the same id in another folder is no pair (photo.ts). Null for one whose row isn't open yet:
 * it stays as it was kept.
 */
export function photosShown(table: PhotoTable, standing: readonly (PhotoStanding | null)[]) {
    const { bytes } = table;
    const pairOf = (slot: number) => PAIRS[bytes[slot * PHOTO_ENTRY_BYTES + 50]!];
    const key = (slot: number, half: string) =>
        `${half} ${standing[slot]!.folderId} ${hexAt(bytes, slot * PHOTO_ENTRY_BYTES + 64, 16)}`;
    const halves = new Set<string>();
    for (let slot = 0; slot < table.count; slot++) {
        const pair = standing[slot] ? pairOf(slot) : 'unknown';
        if (pair === 'live-still' || pair === 'raw-jpeg') halves.add(key(slot, pair));
    }
    return standing.map((stands, slot) => {
        if (!stands) return (photoMarksAt(table, slot) & PHOTO_SHOWN) !== 0;
        const { name, mime, backedUp, album } = stands;
        const pair = pairOf(slot);
        if (pair === 'live-video' && halves.has(key(slot, 'live-still'))) return false;
        if (pair === 'raw' && halves.has(key(slot, 'raw-jpeg'))) return false;
        const at = slot * PHOTO_ENTRY_BYTES;
        const dated = DATED.has(TIMES[bytes[at + 38]!]);
        return (
            bytes[at + 36] === KINDS.indexOf('video') ||
            dated ||
            backedUp ||
            album ||
            !needsDate(name, mime)
        );
    });
}

/* A file as the index read it: what it says holds for this version and these details, and for no other. */
export type PhotoHalf = Pick<PhotoEntry, 'id' | 'versionId' | 'detailsVersion'>;
/* All files of one pair's number: the pictures, and the videos or RAWs that stand hidden behind them. */
export type PhotoPairing = { shown: readonly PhotoHalf[]; hidden: readonly PhotoHalf[] };

/*
 * The pair each picture is in, by its id: a Live Photo's, or a JPEG's with its RAW. A copy of both has the
 * number of the first, and a number says nothing across folders: which of them belong together is for
 * whoever has the rows to say.
 */
export function photoPairings(table: PhotoTable): ReadonlyMap<string, PhotoPairing> {
    const { bytes } = table;
    const pairings = new Map<string, { shown: PhotoHalf[]; hidden: PhotoHalf[] }>();
    for (let slot = 0; slot < table.count; slot++) {
        const pair = PAIRS[bytes[slot * PHOTO_ENTRY_BYTES + 50]!];
        const picture = pair === 'live-still' || pair === 'raw-jpeg';
        const behind = pair === 'live-video' || pair === 'raw';
        if (!picture && !(behind && !(photoMarksAt(table, slot) & PHOTO_SHOWN))) continue;
        const kind = pair === 'live-still' || pair === 'live-video' ? 'live' : 'raw';
        const key = `${kind} ${hexAt(bytes, slot * PHOTO_ENTRY_BYTES + 64, 16)}`;
        const pairing = pairings.get(key) ?? { shown: [], hidden: [] };
        pairings.set(key, pairing);
        const { id, versionId, detailsVersion } = photoAt(table, slot);
        pairing[picture ? 'shown' : 'hidden'].push({ id, versionId, detailsVersion });
    }
    const byPicture = new Map<string, PhotoPairing>();
    for (const pairing of pairings.values())
        if (pairing.hidden.length) for (const { id } of pairing.shown) byPicture.set(id, pairing);
    return byPicture;
}

/* How far, in minutes east, this device's clock is from UTC at a moment. */
export type Zone = (at: number) => number;
export const deviceZone: Zone = (at) => -new Date(at).getTimezoneOffset();

/* A month as its photos stand in the order: `first` is where they begin. */
export type PhotoMonth = { year: number; month: number; first: number; count: number };
export type Timeline = {
    /* Which of the tables each photo is in, and where in it; newest first. */
    source: Uint8Array;
    slot: Uint32Array;
    months: PhotoMonth[];
};

/*
 * The photos of several indexes in order, and how many each month has: one pass over what is held, so
 * a jump to any year reads nothing more. A photo stands at what the camera's clock said where it was
 * taken; at what this device's clock said then, where only the moment itself is known. `wanted`: the marks
 * an entry must have to be in.
 */
export function timelineOf(
    tables: readonly { table: PhotoTable; wanted: number }[],
    zone: Zone = deviceZone,
): Timeline {
    let most = 0;
    for (const { table } of tables) most += table.count;
    const shown = new Float64Array(most);
    const source = new Uint8Array(most);
    const slot = new Uint32Array(most);
    let found = 0;
    for (const [at, { table, wanted }] of tables.entries()) {
        const view = viewOf(table);
        for (let index = 0; index < table.count; index++) {
            const entry = index * PHOTO_ENTRY_BYTES;
            if ((table.bytes[entry + 37]! & wanted) !== wanted) continue;
            const moment = Number(view.getBigInt64(entry + 40));
            const state = TIMES[table.bytes[entry + 38]!];
            const said = state === 'local' || state === 'local-no-offset';
            shown[found] = said ? moment : moment + zone(moment) * 60_000;
            source[found] = at;
            slot[found++] = index;
        }
    }
    // By id where two are of one moment (a burst), so that every device has them in one order.
    const byId = (a: number, b: number) => {
        const [one, two] = [tables[source[a]!]!.table.bytes, tables[source[b]!]!.table.bytes];
        const [from, to] = [slot[a]! * PHOTO_ENTRY_BYTES, slot[b]! * PHOTO_ENTRY_BYTES];
        for (let index = 0; index < 16; index++) {
            const by = one[from + index]! - two[to + index]!;
            if (by) return by;
        }
        return 0;
    };
    const order = Uint32Array.from({ length: found }, (_, index) => index).sort(
        (a, b) => shown[b]! - shown[a]! || byId(a, b),
    );
    const months: PhotoMonth[] = [];
    let begins = Infinity;
    for (let first = 0; first < found; first++) {
        const at = shown[order[first]!]!;
        if (at < begins) {
            const day = new Date(at);
            const [year, month] = [day.getUTCFullYear(), day.getUTCMonth()];
            // By fields: Date.UTC takes the years 0 to 99 for the 1900s.
            begins = new Date(0).setUTCFullYear(year, month, 1);
            months.push({ year, month: month + 1, first, count: 0 });
        }
        months.at(-1)!.count++;
    }
    return {
        source: Uint8Array.from(order, (index) => source[index]!),
        slot: Uint32Array.from(order, (index) => slot[index]!),
        months,
    };
}
