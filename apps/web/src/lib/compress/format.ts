import { nameKey, numbered } from '@/lib/extract/plan';

/*
 * Compress's plan and zip layout (docs/file-tools-design.md, feature (f)): pure, imported by the page
 * (the plan, the room, the length it holds the worker to) and by the tools worker (the bytes). The
 * twin of crates/hushos-core/src/tools/compress.rs, held to the same plans and bytes by
 * e2e/fixtures/archives/compress.json. Change one, change both.
 *
 * - The plan: the selection as walked, each item after its folder, becomes the zip's entries in that
 *   order, a directory entry for every folder (empty ones kept). Names are Drive's, NFC, a backslash
 *   made `_` (a zip separates with `/` only); a name a sibling took first (case aside, as every
 *   client's next-name compares) takes the next number. At most 10,000 entries, files and folders
 *   together (what our extraction opens), and 1 GiB.
 * - The method by name: images, audio, video, archives, PDF and Office files are stored; the rest is
 *   deflated, and stored after all when deflating didn't make it smaller.
 * - The layout is fixed so the zip's length follows from the sizes alone, because an upload's begin
 *   declares its exact size: CRC and sizes in the local header (no data descriptors), UTF-8 names
 *   flagged, the MS-DOS time as local time and the Unix time in an extended-timestamp field, Unix
 *   modes. Under the caps nothing reaches ZIP64's thresholds, so none is written, and a layout that
 *   would need one is refused. No password, ever.
 */

const MiB = 1024 * 1024;
const GiB = 1024 * MiB;

export const COMPRESS_LIMITS = {
    files: 10_000,
    folders: 10_000,
    /* Files and folders together: every one is an entry, and both extractors open at most this many. */
    items: 10_000,
    inputBytes: GiB,
    /* Past this many bytes of files, the dialog asks first. */
    cardFrom: 256 * MiB,
    /* Files whose bytes the worker keeps between its two passes, rather than reading them again, in all. */
    keepBytes: 64 * MiB,
    /* Read, packed and handed to CompressionStream at a time: the same pieces on both passes. */
    readBytes: 4 * MiB,
    /* The zip comes to the page in pieces of exactly this many bytes but the last: an upload's chunk. */
    pieceBytes: 8 * MiB,
    /* A zip of at most this many bytes is held whole for its upload (one result's limit); a longer one streams. */
    holdBytes: 256 * MiB,
};

export type CompressItem = {
    /* The item's folder: an earlier item that is a folder; null for the items selected. */
    parent: number | null;
    name: string;
    folder: boolean;
    size: number;
    modifiedMillis: number | null;
    /* The device's offset from UTC at that time, in seconds, for the MS-DOS time. */
    offsetSeconds: number;
};

export type CompressEntry = {
    item: number;
    /* A folder's without the trailing slash. */
    path: string;
    folder: boolean;
    size: number;
    stored: boolean;
    /* MS-DOS date << 16 | time. */
    dos: number;
    /* The Unix time beside it, when there is one that fits. */
    mtime: number | null;
};

export type CompressPlan = {
    entries: CompressEntry[];
    files: number;
    folders: number;
    total: number;
    /* The zip's length were every file stored: the most it can be, and the room asked for. */
    most: number;
};

export class CompressRefused extends Error {
    constructor(readonly code: string) {
        super(code);
    }
}

/* Both readers refuse a central directory past this (zip-format.ts, archive.rs). */
const DIRECTORY_MAX_BYTES = 16 * MiB;
/* And an entry declaring more than 200:1 once it declares over 1 MiB (extract's plan, the viewer). */
export const RATIO = 200;
export const RATIO_FROM = MiB;

const STORED = new Set([
    // Images
    'jpg',
    'jpeg',
    'jpe',
    'jfif',
    'png',
    'gif',
    'webp',
    'heic',
    'heif',
    'avif',
    'jxl',
    // Audio
    'mp3',
    'm4a',
    'm4b',
    'aac',
    'ogg',
    'oga',
    'opus',
    'flac',
    'wma',
    'amr',
    // Video
    'mp4',
    'm4v',
    'mov',
    'mkv',
    'webm',
    'avi',
    'wmv',
    '3gp',
    'flv',
    'mpg',
    'mpeg',
    'ts',
    // Archives
    'zip',
    'gz',
    'tgz',
    'bz2',
    'xz',
    'zst',
    '7z',
    'rar',
    'lz',
    'lzma',
    'br',
    'jar',
    'apk',
    'ipa',
    'dmg',
    // Documents
    'pdf',
    'epub',
    'docx',
    'xlsx',
    'pptx',
    'docm',
    'xlsm',
    'pptm',
    'odt',
    'ods',
    'odp',
    'pages',
    'numbers',
    'key',
    // Fonts
    'woff',
    'woff2',
]);

/* Whether a file of this name is stored rather than deflated: compressed already, by its extension. */
export function storedByName(name: string) {
    const dot = name.lastIndexOf('.');
    return dot > 0 && STORED.has(name.slice(dot + 1).toLowerCase());
}

/*
 * The zip's name before the next free number: "<name>.zip" for one item; for several, the folder
 * they are in, or "HushOS files.zip" at the top of the Drive, as a download of the selection is named.
 */
export function compressZipName(items: readonly string[], folder: string | null) {
    const base = items.length === 1 ? items[0]! : folder;
    if (!base) return 'HushOS files.zip';
    // Drive takes 255 code points: room for ".zip" and the next free number (" (9999)") a save may add.
    return `${Array.from(base).slice(0, ZIP_NAME_BASE_MAX).join('')}.zip`;
}

/* The most code points of a generated zip's name before ".zip". */
export const ZIP_NAME_BASE_MAX = 255 - 4 - 8;

/* Whether `name` is one Drive takes as a file's name (checkName): 1 to 255 code points, no slash or control, not "." or "..". */
export function zipNameValid(name: string) {
    const count = Array.from(name).length;
    return (
        count >= 1 &&
        count <= 255 &&
        name !== '.' &&
        name !== '..' &&
        !Array.from(name).some((char) => {
            const code = char.codePointAt(0)!;
            return char === '/' || code < 0x20 || (code >= 0x7f && code <= 0x9f);
        })
    );
}

const zipName = (name: string) => name.normalize('NFC').replaceAll('\\', '_');

const FIRST_DOS = ((1 << 5) | 1) * 0x10000;

/* MS-DOS date and time of `millis` at `offsetSeconds` from UTC: before 1980 (or none) is 1980-01-01 00:00, after 2107 its last second. */
export function dosTime(millis: number | null, offsetSeconds: number) {
    if (millis === null) return FIRST_DOS;
    const local = new Date((Math.floor(millis / 1000) + offsetSeconds) * 1000);
    const year = local.getUTCFullYear();
    if (year < 1980) return FIRST_DOS;
    if (year > 2107) return ((127 << 9) | (12 << 5) | 31) * 0x10000 + ((23 << 11) | (59 << 5) | 29);
    const date = ((year - 1980) << 9) | ((local.getUTCMonth() + 1) << 5) | local.getUTCDate();
    const time =
        (local.getUTCHours() << 11) |
        (local.getUTCMinutes() << 5) |
        Math.floor(local.getUTCSeconds() / 2);
    return date * 0x10000 + time;
}

/* The device's offset from UTC at `millis`, in seconds: what the MS-DOS time is written in. */
export const localOffset = (millis: number) => -new Date(millis).getTimezoneOffset() * 60;

/* The plan for the selection, or CompressRefused: empty, too-many-files, too-many-folders, too-many-items, too-large, damaged. */
export function compressPlan(items: readonly CompressItem[]): CompressPlan {
    if (!items.length) throw new CompressRefused('empty');
    const entries: CompressEntry[] = [];
    let files = 0;
    let folders = 0;
    let total = 0;
    const paths: string[] = [];
    // Per folder (by item, -1 for the top), the names taken and the next number to try for each.
    const taken = new Set<string>();
    const next = new Map<string, number>();
    // The central directory's bytes so far: both readers refuse one past 16 MiB, so the plan does first.
    let directory = 0;
    items.forEach((item, index) => {
        if (item.parent !== null && (item.parent >= index || !items[item.parent]?.folder))
            throw new CompressRefused('damaged');
        if (item.folder) {
            if (++folders > COMPRESS_LIMITS.folders) throw new CompressRefused('too-many-folders');
        } else {
            if (++files > COMPRESS_LIMITS.files) throw new CompressRefused('too-many-files');
            total += item.size;
            if (total > COMPRESS_LIMITS.inputBytes) throw new CompressRefused('too-large');
        }
        if (files + folders > COMPRESS_LIMITS.items) throw new CompressRefused('too-many-items');
        let name = zipName(item.name);
        if (!name) throw new CompressRefused('damaged');
        const scope = `${item.parent ?? -1}/`;
        const key = scope + nameKey(name);
        if (taken.has(key)) {
            for (let n = next.get(key) ?? 2; ; n++) {
                const candidate = numbered(name, n);
                if (!taken.has(scope + nameKey(candidate))) {
                    next.set(key, n + 1);
                    name = candidate;
                    break;
                }
            }
        }
        taken.add(scope + nameKey(name));
        const path = item.parent === null ? name : `${paths[item.parent]}/${name}`;
        paths.push(path);
        const seconds =
            item.modifiedMillis === null ? null : Math.floor(item.modifiedMillis / 1000);
        const mtime = seconds !== null && seconds >= 0 && seconds <= 0x7fffffff ? seconds : null;
        directory +=
            46 + utf8.encode(path).length + (item.folder ? 1 : 0) + (mtime === null ? 0 : 9);
        if (directory > DIRECTORY_MAX_BYTES) throw new CompressRefused('directory-too-large');
        entries.push({
            item: index,
            path,
            folder: item.folder,
            size: item.folder ? 0 : item.size,
            stored: item.folder || storedByName(name),
            dos: dosTime(item.modifiedMillis, item.offsetSeconds),
            mtime,
        });
    });
    const most = zipLength(
        entries,
        entries.map((entry) => entry.size),
    );
    return { entries, files, folders, total, most };
}

const utf8 = new TextEncoder();
const nameOf = (entry: CompressEntry) => utf8.encode(entry.folder ? `${entry.path}/` : entry.path);
const extraLength = (entry: CompressEntry) => (entry.mtime === null ? 0 : 9);

/* The zip's exact length when each entry's data is `packed[i]` bytes; too-large where a field would need ZIP64. */
export function zipLength(entries: readonly CompressEntry[], packed: readonly number[]) {
    if (entries.length !== packed.length || entries.length >= 0xffff)
        throw new CompressRefused('too-large');
    let offset = 0;
    let directory = 0;
    entries.forEach((entry, i) => {
        const name = nameOf(entry).length;
        if (name > 0xffff || packed[i]! >= 0xffffffff || entry.size >= 0xffffffff)
            throw new CompressRefused('too-large');
        offset += 30 + name + extraLength(entry) + packed[i]!;
        directory += 46 + name + extraLength(entry);
    });
    if (offset >= 0xffffffff || directory >= 0xffffffff) throw new CompressRefused('too-large');
    return offset + directory + 22;
}

/* What the first pass found of an entry: its CRC-32, whether it is stored, and its data's length. */
export type Measured = { crc: number; stored: boolean; packed: number };

function header(entry: CompressEntry, measured: Measured, central: number | null) {
    const name = nameOf(entry);
    const extra = extraLength(entry);
    const fixed = central === null ? 30 : 46;
    const out = new Uint8Array(fixed + name.length + extra);
    const view = new DataView(out.buffer);
    let at = 0;
    const u16 = (value: number) => {
        view.setUint16(at, value, true);
        at += 2;
    };
    const u32 = (value: number) => {
        view.setUint32(at, value >>> 0, true);
        at += 4;
    };
    u32(central === null ? 0x04034b50 : 0x02014b50);
    // Made by Unix (3), version 2.0: the external attributes are Unix modes.
    if (central !== null) u16(0x0314);
    u16(20);
    u16(0x0800);
    u16(measured.stored ? 0 : 8);
    u16(entry.dos & 0xffff);
    u16(Math.floor(entry.dos / 0x10000));
    u32(measured.crc);
    u32(measured.packed);
    u32(entry.size);
    u16(name.length);
    u16(extra);
    if (central !== null) {
        u16(0);
        u16(0);
        u16(0);
        // 0644 files; 0755 folders, with MS-DOS's directory bit for readers that look only at that.
        u32(entry.folder ? 0o040755 * 0x10000 + 0x10 : 0o100644 * 0x10000);
        u32(central);
    }
    out.set(name, at);
    at += name.length;
    if (entry.mtime !== null) {
        u16(0x5455);
        u16(5);
        out[at++] = 1;
        u32(entry.mtime);
    }
    return out;
}

export const localHeader = (entry: CompressEntry, measured: Measured) =>
    header(entry, measured, null);
export const centralHeader = (entry: CompressEntry, measured: Measured, offset: number) =>
    header(entry, measured, offset);

export function endRecord(count: number, directory: number, offset: number) {
    const out = new Uint8Array(22);
    const view = new DataView(out.buffer);
    view.setUint32(0, 0x06054b50, true);
    view.setUint16(8, count, true);
    view.setUint16(10, count, true);
    view.setUint32(12, directory, true);
    view.setUint32(16, offset, true);
    return out;
}

/* CRC-32 (IEEE), by slicing eight bytes at a time. */
const TABLES = (() => {
    const tables = Array.from({ length: 8 }, () => new Int32Array(256));
    for (let n = 0; n < 256; n++) {
        let c = n;
        for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
        tables[0]![n] = c;
    }
    for (let n = 0; n < 256; n++)
        for (let t = 1; t < 8; t++)
            tables[t]![n] = tables[0]![tables[t - 1]![n]! & 0xff]! ^ (tables[t - 1]![n]! >>> 8);
    return tables;
})();

/* The CRC-32 of what came before (`crc`, 0 to start) and `bytes`. */
export function crc32(crc: number, bytes: Uint8Array) {
    const [t0, t1, t2, t3, t4, t5, t6, t7] = TABLES as [
        Int32Array,
        Int32Array,
        Int32Array,
        Int32Array,
        Int32Array,
        Int32Array,
        Int32Array,
        Int32Array,
    ];
    let c = ~crc;
    let i = 0;
    const length = bytes.length;
    for (; i + 8 <= length; i += 8) {
        c ^= bytes[i]! | (bytes[i + 1]! << 8) | (bytes[i + 2]! << 16) | (bytes[i + 3]! << 24);
        c =
            t7[c & 0xff]! ^
            t6[(c >>> 8) & 0xff]! ^
            t5[(c >>> 16) & 0xff]! ^
            t4[c >>> 24]! ^
            t3[bytes[i + 4]!]! ^
            t2[bytes[i + 5]!]! ^
            t1[bytes[i + 6]!]! ^
            t0[bytes[i + 7]!]!;
    }
    for (; i < length; i++) c = t0[(c ^ bytes[i]!) & 0xff]! ^ (c >>> 8);
    return ~c >>> 0;
}
