import { ZipError, type ZipEntry } from './zip-format';

/*
 * Reading a tar's list of contents (docs/file-tools-design.md, section 1 (g) and section 3): our
 * own parser, read forward a header at a time, from a plain tar by range or from a tar.gz as it is
 * decompressed (tar-archive.ts). Pure and dependency-free: it runs in the archive's tools worker
 * and in the page's tests, and its twin is crates/hushos-core/src/tools/tar.rs, held to the same
 * behaviour by e2e/fixtures/archives/tar and its tar.json. Change one, change both.
 *
 * - ustar, pax (`x` per entry: `path`, `size`, `mtime`, `linkpath`; `g` global records are skipped
 *   and change nothing) and GNU long names (`L`, `K`), base-256 numbers, and the header checksum
 *   on every block. The prefix field is a prefix only under the POSIX magic (`ustar\0`): in a GNU
 *   header those bytes are its times, in a v7 header nothing.
 * - Pax and long-name records are capped at 1 MiB, so a record can't be made to hold memory.
 * - Strict where readers disagree: a link, device, FIFO or folder whose size says data follows is
 *   refused (some readers skip that data, some read it as the next headers, so two readers would
 *   see different archives), as are a bad checksum, a malformed pax record, a record with no entry
 *   after it, and an archive that ends inside an entry.
 * - Hard and symbolic links, devices and FIFOs are listed and never opened or extracted; GNU sparse
 *   entries (`S`, or pax's GNU.sparse keys) and multi-volume ones (`M`, `V`) are listed as entries
 *   HushOS can't open, and stop an extraction. Every other type is a file, as POSIX says.
 */

const MiB = 1024 * 1024;
const GiB = 1024 * MiB;
export const BLOCK = 512;

export const TAR_LIMITS = {
    /* The most entries listed, as for a zip. */
    entries: 100_000,
    /* The largest pax or long-name record read. */
    recordBytes: MiB,
    /*
     * The most name and record bytes a listing holds in all: every pax, long-name and long-link
     * record (pending ones included) and every ustar name. Past it the archive is refused as
     * `directory-too-large`, before more is read. 100,000 entries with GNU tar's pax records
     * (a path and three times each) take about 15 MiB.
     */
    metadataBytes: 32 * MiB,
    /* What a tar.gz may decompress to while it is listed. */
    gzipBytes: 32 * GiB,
    /* 200:1 on the gzip stream as a whole, once 1 MiB has come out. */
    ratio: 200,
    ratioFrom: MiB,
    /* Compressed input that brings out nothing: a header or stream built to be held, not decoded. */
    quietBytes: MiB,
    /* A tar listed past this size first shows the large-file card. */
    cardBytes: 512 * MiB,
};

/* What reads the archive forward: a plain tar by range, a tar.gz as it is decompressed. */
export interface TarInput {
    /* How far into the tar (decompressed, for a tar.gz) reading has come. */
    readonly position: number;
    /* The next `length` bytes, fewer only at the end. */
    read(length: number): Promise<Uint8Array>;
    /* Moves past the next `length` bytes, returning how many there were (fewer only at the end). */
    skip(length: number): Promise<number>;
}

export type TarKind = 'file' | 'directory' | 'link' | 'special' | 'unsupported';

/* Each listed entry's own tar facts, beside its record for the list (`ZipEntry`, which the listing shares with zips). */
export type TarEntry = ZipEntry & { kind: TarKind };

/* An entry HushOS can't read (sparse, multi-volume): `supportOf` says `method` for it. */
export const UNSUPPORTED_METHOD = 0xffff;

const strictUtf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/*
 * Each byte as the code point of the same number: ISO-8859-1 itself, as the core decodes it.
 * Never TextDecoder('latin1'), which is Windows-1252 (0x80 would be `€`, a control on the phones).
 */
function latin1(bytes: Uint8Array) {
    let out = '';
    for (let i = 0; i < bytes.length; i += 8192)
        out += String.fromCharCode(...bytes.subarray(i, i + 8192));
    return out;
}

/* A name's bytes: UTF-8 when they are, else Latin-1. */
export function decodeTarName(bytes: Uint8Array) {
    try {
        return strictUtf8.decode(bytes);
    } catch {
        return latin1(bytes);
    }
}

/* The bytes of a field up to its first NUL. */
function cString(block: Uint8Array, at: number, length: number) {
    const field = block.subarray(at, at + length);
    const nul = field.indexOf(0);
    return nul < 0 ? field : field.subarray(0, nul);
}

const damaged = () => new ZipError('damaged');

/*
 * A numeric field: octal digits after optional spaces, ended by a space or NUL (all blank is 0),
 * or GNU's base-256 (the first byte's top bit set). Null when it is neither, or negative, or past
 * what a JavaScript number holds exactly.
 */
export function readNumber(block: Uint8Array, at: number, length: number): number | null {
    const first = block[at]!;
    if (first & 0x80) {
        if (first === 0xff) return null;
        let value = first & 0x7f;
        for (let i = 1; i < length; i++) {
            value = value * 256 + block[at + i]!;
            if (value > Number.MAX_SAFE_INTEGER) return null;
        }
        return value;
    }
    let i = at;
    const end = at + length;
    while (i < end && block[i] === 0x20) i++;
    let value = 0;
    let digits = 0;
    for (; i < end; i++) {
        const byte = block[i]!;
        if (byte === 0 || byte === 0x20) break;
        if (byte < 0x30 || byte > 0x37) return null;
        value = value * 8 + (byte - 0x30);
        digits++;
        if (value > Number.MAX_SAFE_INTEGER) return null;
    }
    // After the terminator only spaces and NULs.
    for (; i < end; i++) if (block[i] !== 0 && block[i] !== 0x20) return null;
    return digits ? value : 0;
}

/* Whether the header's checksum matches its bytes, summed unsigned or (as old tars did) signed. */
export function checksumOk(block: Uint8Array) {
    const stored = readNumber(block, 148, 8);
    if (stored === null) return false;
    let unsigned = 0;
    let signed = 0;
    for (let i = 0; i < BLOCK; i++) {
        const byte = i >= 148 && i < 156 ? 0x20 : block[i]!;
        unsigned += byte;
        signed += byte > 127 ? byte - 256 : byte;
    }
    return stored === unsigned || stored === signed;
}

const isZero = (block: Uint8Array) => block.every((byte) => byte === 0);

type Pax = Map<string, string>;

/*
 * A pax record set: each `length key=value\n`, its length counting itself. Anything else, or a
 * record that runs past the data, is damage. An empty value deletes the key.
 */
export function readPax(data: Uint8Array, into: Pax = new Map()): Pax {
    let at = 0;
    while (at < data.length) {
        let length = 0;
        let i = at;
        while (i < data.length && data[i]! >= 0x30 && data[i]! <= 0x39) {
            length = length * 10 + (data[i]! - 0x30);
            if (length > data.length) throw damaged();
            i++;
        }
        if (i === at || data[i] !== 0x20 || length <= i - at + 1) throw damaged();
        const end = at + length;
        if (end > data.length || data[end - 1] !== 0x0a) throw damaged();
        const record = data.subarray(i + 1, end - 1);
        const equals = record.indexOf(0x3d);
        if (equals <= 0) throw damaged();
        const key = latin1(record.subarray(0, equals));
        const value = decodeTarName(record.subarray(equals + 1));
        if (value === '') into.delete(key);
        else into.set(key, value);
        at = end;
    }
    return into;
}

/* A pax size: decimal digits only, within a safe integer. */
function paxSize(value: string) {
    if (!/^[0-9]{1,16}$/.test(value)) throw damaged();
    const size = Number(value);
    if (!Number.isSafeInteger(size)) throw damaged();
    return size;
}

/* A pax time (seconds, maybe a fraction, maybe negative) in milliseconds. */
function paxTime(value: string) {
    if (!/^-?[0-9]{1,15}(\.[0-9]{0,9})?$/.test(value)) throw damaged();
    return Math.round(Number(value) * 1000);
}

const roundUp = (size: number) => Math.ceil(size / BLOCK) * BLOCK;

/* The next `length` bytes of the input, every one of them, or damage. */
async function readAll(input: TarInput, length: number) {
    const bytes = await input.read(length);
    if (bytes.length !== length) throw damaged();
    return bytes;
}

/* Past an entry's data and its padding: the data must all be there; padding cut short is the end. */
async function skipData(input: TarInput, size: number) {
    if ((await input.skip(size)) !== size) throw damaged();
    await input.skip(roundUp(size) - size);
}

/* A record (pax or long name): capped, read whole, its padding skipped. */
async function readRecord(input: TarInput, size: number) {
    if (size > TAR_LIMITS.recordBytes) throw damaged();
    const data = await readAll(input, size);
    await input.skip(roundUp(size) - size);
    return data;
}

const POSIX_MAGIC = [0x75, 0x73, 0x74, 0x61, 0x72, 0x00]; // "ustar\0"
const hasPosixMagic = (block: Uint8Array) =>
    POSIX_MAGIC.every((byte, i) => block[257 + i] === byte);

export type TarListing = {
    entries: TarEntry[];
    /* Whether the archive ended with its end-of-archive block (a zero block), or simply ran out at a header. */
    marked: boolean;
};

/*
 * Lists the archive from `input`: each entry's path, kind, size, time and where its data starts.
 * `onEntry` hears each, as it is found. Refusals are ZipErrors with the zip's codes, so the
 * viewer and the extraction say them as they say a zip's.
 */
export async function listTar(input: TarInput): Promise<TarListing> {
    const entries: TarEntry[] = [];
    // What the records before an entry said of it.
    let pax: Pax = new Map();
    let longName: string | null = null;
    let pending = false;
    // The name and record bytes held so far: charged before a record is read, never after.
    let metadata = 0;
    const charge = (bytes: number) => {
        metadata += bytes;
        if (metadata > TAR_LIMITS.metadataBytes) throw new ZipError('directory-too-large');
    };
    for (;;) {
        const block = await input.read(BLOCK);
        if (block.length === 0) {
            if (pending) throw damaged();
            return { entries, marked: false };
        }
        if (block.length < BLOCK) throw damaged();
        if (isZero(block)) {
            if (pending) throw damaged();
            return { entries, marked: true };
        }
        if (!checksumOk(block)) throw damaged();
        const type = String.fromCharCode(block[156]!);
        const headerSize = readNumber(block, 124, 12);
        if (headerSize === null) throw damaged();
        switch (type) {
            case 'x':
                charge(headerSize);
                readPax(await readRecord(input, headerSize), pax);
                pending = true;
                continue;
            case 'g':
                // Global records change nothing here: read past, within the cap.
                readPax(await readRecord(input, headerSize));
                continue;
            case 'L':
                charge(headerSize);
                longName = decodeTarName(
                    cString(await readRecord(input, headerSize), 0, headerSize),
                );
                pending = true;
                continue;
            case 'K':
                charge(headerSize);
                await readRecord(input, headerSize);
                pending = true;
                continue;
        }
        const size = pax.has('size') ? paxSize(pax.get('size')!) : headerSize;
        let name: string;
        if (pax.has('path')) name = pax.get('path')!;
        else if (longName !== null) name = longName;
        else {
            const own = cString(block, 0, 100);
            const prefix = hasPosixMagic(block) ? cString(block, 345, 155) : new Uint8Array(0);
            charge(own.length + prefix.length);
            name = decodeTarName(prefix.length ? Uint8Array.from([...prefix, 0x2f, ...own]) : own);
        }
        let kind: TarKind;
        const sparse = [...pax.keys()].some((key) => key.startsWith('GNU.sparse.'));
        if (sparse) {
            kind = 'unsupported';
            if (pax.has('GNU.sparse.name')) name = pax.get('GNU.sparse.name')!;
        } else if (type === '1' || type === '2') kind = 'link';
        else if (type === '3' || type === '4' || type === '6') kind = 'special';
        else if (type === '5') kind = 'directory';
        else if (type === 'S' || type === 'M' || type === 'V') kind = 'unsupported';
        else kind = name.endsWith('/') ? 'directory' : 'file';
        // Data where none is allowed: some readers skip it, some read on from it. Refused.
        // A folder by its trailing slash alone is held to the same: its data would be skipped unseen.
        if (size !== 0 && (['1', '2', '3', '4', '5', '6'].includes(type) || kind === 'directory'))
            throw damaged();
        // An old GNU sparse header's extension blocks, after the header, outside its size.
        if (type === 'S' && block[482] !== 0) {
            let blocks = 0;
            for (;;) {
                const extension = await readAll(input, BLOCK);
                if (++blocks > TAR_LIMITS.recordBytes / BLOCK) throw damaged();
                if (extension[504] === 0) break;
            }
        }
        let mtime: number | null = null;
        if (pax.has('mtime')) mtime = paxTime(pax.get('mtime')!);
        else {
            const seconds = readNumber(block, 136, 12);
            mtime = seconds === null ? null : seconds * 1000;
        }
        if (mtime !== null && Math.abs(mtime) > 8.64e15) mtime = null;
        const offset = input.position;
        const directory = kind === 'directory';
        entries.push({
            index: entries.length,
            raw: new Uint8Array(0),
            path: name,
            directory,
            flags: 0,
            method: kind === 'unsupported' ? UNSUPPORTED_METHOD : 0,
            crc: 0,
            packed: size,
            size,
            offset,
            bound: offset + size,
            dos: 0,
            mtime,
            lock: 'none',
            aes: null,
            link: kind === 'link',
            special: kind === 'special',
            kind,
        });
        if (entries.length > TAR_LIMITS.entries) throw new ZipError('too-many-entries');
        await skipData(input, size);
        pax = new Map();
        longName = null;
        pending = false;
    }
}

/*
 * A plain tar read forward by range, a window at a time: headers close together cost one read,
 * and skipping an entry's data reads none of it. `read` is the archive's.
 */
export class RangeInput implements TarInput {
    #position = 0;
    #window: Uint8Array = new Uint8Array(0);
    #windowAt = 0;
    constructor(
        private readonly source: {
            size: number;
            read: (offset: number, length: number) => Promise<Uint8Array>;
        },
        private readonly windowBytes = 64 * 1024,
    ) {}

    get position() {
        return this.#position;
    }

    async read(length: number) {
        const end = Math.min(this.source.size, this.#position + length);
        const want = end - this.#position;
        if (want <= 0) return new Uint8Array(0);
        const from = this.#position - this.#windowAt;
        if (from < 0 || from + want > this.#window.length) {
            const take = Math.min(
                this.source.size - this.#position,
                Math.max(want, this.windowBytes),
            );
            this.#window = await this.source.read(this.#position, take);
            this.#windowAt = this.#position;
            if (this.#window.length < want) throw damaged();
        }
        const at = this.#position - this.#windowAt;
        this.#position = end;
        return this.#window.slice(at, at + want);
    }

    async skip(length: number) {
        const moved = Math.max(0, Math.min(length, this.source.size - this.#position));
        this.#position += moved;
        return moved;
    }
}
