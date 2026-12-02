/*
 * The tar fixtures of docs/file-tools-design.md, section 7 (feature (g)): real malicious tar and
 * tar.gz archives, written block by block with a writer of our own, never through a library that
 * would clean a name, fix a size or skip a record. The small ones are committed in `tar/` beside
 * this file; the large ones (a 300 MiB entry to stream, 40 GiB of zeros) are written when a test
 * needs them.
 *
 *     bun e2e/fixtures/archives/make-tar.ts            # rewrite the committed fixtures in tar/
 *     bun e2e/fixtures/archives/make-tar.ts --large D  # write the large ones into D
 *
 * Every fixture is deterministic (fixed times, no names in the gzip headers), so a rewrite that
 * changes a committed file's bytes is a change to review. tar/tar.json says what HushOS must make
 * of each, by hand: the list, each file's bytes (their SHA-256 from what this script wrote) and
 * what extracting it makes, on the web (apps/web/src/lib/archives/tar-archive.test.ts) and in the
 * Rust core (crates/hushos-core/src/tools/tar/tests.rs). tar-fixtures.test.ts checks each fixture
 * is what it claims through Python's tarfile.
 */
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { constants, deflateRawSync, gzipSync } from 'node:zlib';

/* What a test looks for after a run: plaintext of an entry, which must never reach storage. */
export const TAR_CANARY = 'HUSHOS-CANARY-TAR-7c2d41';
const MiB = 1024 * 1024;
const GiB = 1024 * MiB;
const BLOCK = 512;

export const TAR_DIR = join(import.meta.dirname, 'tar');

const utf8 = (text: string) => new TextEncoder().encode(text);
const text = (body: string) => utf8(`${body}\n${TAR_CANARY}\n`);

function concat(parts: Uint8Array[]) {
    const out = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
    let at = 0;
    for (const part of parts) {
        out.set(part, at);
        at += part.length;
    }
    return out;
}

const TABLE = (() => {
    const table = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
        let c = n;
        for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
        table[n] = c >>> 0;
    }
    return table;
})();

function crc32(bytes: Uint8Array, crc = 0) {
    let c = ~crc >>> 0;
    for (let i = 0; i < bytes.length; i++) c = TABLE[(c ^ bytes[i]!) & 0xff]! ^ (c >>> 8);
    return ~c >>> 0;
}

/* Bytes that look like nothing, fixed by `seed` (make.ts's xorshift). */
function fixed(seed: number, length: number) {
    const out = new Uint8Array(length);
    let x = seed >>> 0 || 1;
    for (let i = 0; i < length; i++) {
        x ^= x << 13;
        x ^= x >>> 17;
        x ^= x << 5;
        out[i] = x & 0xff;
    }
    return out;
}

/* A 1x1 PNG, red. */
const PNG = Uint8Array.from(
    Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==',
        'base64',
    ),
);

// ---------------------------------------------------------------------------------------------
// The tar writer
// ---------------------------------------------------------------------------------------------

/* 2026-11-03 14:30:00 UTC. */
const MTIME = 1_793_716_200;

type Magic = 'posix' | 'gnu' | 'v7';

export type Header = {
    /* The name field's bytes (at most 100); `path` decides what is recorded for the table. */
    name: string | Uint8Array;
    type?: string;
    /* What the size field says; the data written is `data` (its length by default). */
    size?: number;
    /* The size field written as GNU's base-256. */
    base256?: boolean;
    data?: Uint8Array;
    mode?: number;
    mtime?: number;
    linkname?: string;
    prefix?: string;
    magic?: Magic;
    /* Bytes 345..500 as written (GNU's atime and ctime, or garbage where a v7 header has none). */
    tail?: Uint8Array;
    /* The checksum off by one. */
    badChecksum?: boolean;
    /* The data written with no padding after it (an archive that ends inside an entry). */
    unpadded?: boolean;
};

function field(out: Uint8Array, at: number, length: number, value: string | Uint8Array) {
    const bytes = typeof value === 'string' ? utf8(value) : value;
    if (bytes.length > length) throw new Error(`Field too long: ${bytes.length} > ${length}`);
    out.set(bytes, at);
}

/* `value` as `width - 1` octal digits and a NUL. */
const octal = (value: number, width: number) => `${value.toString(8).padStart(width - 1, '0')}\0`;

export function header(spec: Header) {
    const out = new Uint8Array(BLOCK);
    field(out, 0, 100, spec.name);
    field(out, 100, 8, octal(spec.mode ?? 0o644, 8));
    field(out, 108, 8, octal(1000, 8));
    field(out, 116, 8, octal(1000, 8));
    const size = spec.size ?? spec.data?.length ?? 0;
    if (spec.base256) {
        // GNU's base-256: the top bit of the first byte set, then the value big-endian.
        out[124] = 0x80;
        let value = BigInt(size);
        for (let i = 135; i > 124; i--) {
            out[i] = Number(value & 0xffn);
            value >>= 8n;
        }
    } else field(out, 124, 12, octal(size, 12));
    field(out, 136, 12, octal(spec.mtime ?? MTIME, 12));
    out[156] = (spec.type ?? '0').charCodeAt(0);
    if (spec.linkname) field(out, 157, 100, spec.linkname);
    const magic = spec.magic ?? 'posix';
    if (magic === 'posix') field(out, 257, 8, 'ustar\x0000');
    else if (magic === 'gnu') field(out, 257, 8, 'ustar  \0');
    if (magic !== 'v7') {
        field(out, 265, 32, 'hushos');
        field(out, 297, 32, 'hushos');
    }
    if (spec.prefix) field(out, 345, 155, spec.prefix);
    if (spec.tail) field(out, 345, 155, spec.tail);
    // The checksum over the header with its own field as spaces: six octal digits, NUL, space.
    out.fill(0x20, 148, 156);
    let sum = out.reduce((total, byte) => total + byte, 0);
    if (spec.badChecksum) sum += 1;
    field(out, 148, 8, `${sum.toString(8).padStart(6, '0')}\0 `);
    return out;
}

const padding = (length: number) => new Uint8Array((BLOCK - (length % BLOCK)) % BLOCK);

/* A header and its data, padded to a whole block. */
export function entry(spec: Header) {
    const data = spec.data ?? new Uint8Array(0);
    return concat([header(spec), data, spec.unpadded ? new Uint8Array(0) : padding(data.length)]);
}

/* One pax record: its whole length in decimal (itself included), a space, key=value, a newline. */
function paxRecord(key: string, value: string | Uint8Array) {
    const body = concat([
        utf8(` ${key}=`),
        typeof value === 'string' ? utf8(value) : value,
        utf8('\n'),
    ]);
    let length = body.length + 1;
    while (String(length).length + body.length !== length)
        length = String(length).length + body.length;
    return concat([utf8(String(length)), body]);
}

export function pax(
    records: [string, string | Uint8Array][],
    type: 'x' | 'g' = 'x',
    name = 'PaxHeader',
) {
    const data = concat(records.map(([key, value]) => paxRecord(key, value)));
    return entry({ name, type, data });
}

/* A GNU long name (`L`) or long link name (`K`) record: the name and its NUL. */
function longName(type: 'L' | 'K', name: string) {
    return entry({
        name: '././@LongLink',
        type,
        data: concat([utf8(name), new Uint8Array(1)]),
        magic: 'gnu',
    });
}

/* The end of an archive: two zero blocks, then zeros to a 10 KiB record as tar writes it. */
function end(length: number) {
    const total = length + 2 * BLOCK;
    return new Uint8Array(2 * BLOCK + ((10_240 - (total % 10_240)) % 10_240));
}

function tar(parts: Uint8Array[]) {
    const body = concat(parts);
    return concat([body, end(body.length)]);
}

/* A file by its path: in the name field when it fits, else under a pax `path` (as GNU tar's posix format writes it). */
function file(path: string, data: Uint8Array, rest: Partial<Header> = {}) {
    const name = utf8(path);
    if (name.length <= 100) return entry({ name, data, ...rest });
    return concat([pax([['path', path]]), entry({ name: name.slice(0, 100), data, ...rest })]);
}

const dir = (path: string, rest: Partial<Header> = {}) =>
    entry({ name: path, type: '5', mode: 0o755, ...rest });

// ---------------------------------------------------------------------------------------------
// gzip
// ---------------------------------------------------------------------------------------------

/* One gzip member, as gzip -n writes it (no name, no time). */
const gzip = (bytes: Uint8Array) => new Uint8Array(gzipSync(bytes, { level: 9 }));

/* One gzip member with every optional header field set: FTEXT, FHCRC, FEXTRA, FNAME, FCOMMENT. */
function gzipWithHeaders(bytes: Uint8Array) {
    const head = concat([
        Uint8Array.from([0x1f, 0x8b, 8, 0x1f, 0, 0, 0, 0, 0, 3]),
        // FEXTRA: its length, then one subfield.
        Uint8Array.from([8, 0, 0x48, 0x4f, 4, 0, 1, 2, 3, 4]),
        utf8('archive.tar\0'),
        utf8('A comment the reader skips.\0'),
    ]);
    const hcrc = crc32(head) & 0xffff;
    const trailer = new Uint8Array(8);
    new DataView(trailer.buffer).setUint32(0, crc32(bytes), true);
    new DataView(trailer.buffer).setUint32(4, bytes.length % 2 ** 32, true);
    return concat([
        head,
        Uint8Array.from([hcrc & 0xff, hcrc >> 8]),
        new Uint8Array(deflateRawSync(bytes, { level: 9 })),
        trailer,
    ]);
}

/* `bytes` cut at `at` into gzip members, concatenated: what pigz and others write. */
function members(bytes: Uint8Array, at: number[]) {
    const cuts = [0, ...at, bytes.length];
    return concat(cuts.slice(1).map((cut, i) => gzip(bytes.subarray(cuts[i]!, cut))));
}

// ---------------------------------------------------------------------------------------------
// The table: what each fixture lists and what extracting it makes, by hand
// ---------------------------------------------------------------------------------------------

type Kind = 'file' | 'directory' | 'link' | 'special' | 'unsupported';
/* One listed entry: its path as stored, what it is, and for a file its size. */
type Listed = [path: string, kind: Kind, size?: number];

type Expect = {
    /* The list in archive order, or the refusal of the whole archive. */
    list: Listed[] | { refused: string };
    /* Mac resource files left out of the list. */
    hidden?: number;
    /*
     * Extraction: `ok` with the folders and files made (each file by the path it is saved under
     * and the archive path whose bytes it holds), what is left out and why, the Mac resource files
     * left out quietly and the deepest path's parts; or the run's refusal.
     */
    extract:
        | {
              outcome: 'ok';
              folders: string[];
              files: [saved: string, from: string][];
              left?: [string, string][];
              mac?: number;
              depth: number;
          }
        | { outcome: string };
};

/* Each fixture's regular files' bytes as written, by archive path: what the table's SHA-256s are of. */
let recording: Map<string, Uint8Array> | null = null;
const record = (path: string, data: Uint8Array) => {
    recording?.set(path, data);
    return data;
};
const rec = (path: string, body: string) => record(path, text(body));

// ---------------------------------------------------------------------------------------------
// The fixtures
// ---------------------------------------------------------------------------------------------

const LONG_PREFIX = `prefixed/${'folder-with-a-long-name-'.repeat(4)}`;
const APPLE_DOUBLE = Uint8Array.from([0, 5, 22, 7, 0, 2, 0, 0, ...utf8('Mac OS X        '), 0, 0]);

/* An ordinary ustar archive: folders, an implied folder, empty ones, names in the prefix field. */
function basicTar() {
    return tar([
        dir('docs/'),
        file('docs/readme.txt', rec('docs/readme.txt', 'Read me. This entry is in a tar.')),
        file('docs/._readme.txt', APPLE_DOUBLE),
        file(
            'docs/notes/todo.md',
            rec('docs/notes/todo.md', '# To do\n\n- browse tar\n'.repeat(80)),
        ),
        dir('empty/'),
        file('empty.txt', record('empty.txt', new Uint8Array(0))),
        file('pixel.png', record('pixel.png', PNG)),
        file('café/naïve.txt', rec('café/naïve.txt', 'A name in UTF-8.')),
        entry({
            name: 'inside.txt',
            prefix: LONG_PREFIX,
            data: rec(`${LONG_PREFIX}/inside.txt`, 'Its folders are in the prefix field.'),
        }),
        entry({ name: 'old.txt', type: '\0', data: rec('old.txt', 'Type NUL is a file.') }),
        entry({ name: 'contig.bin', type: '7', data: rec('contig.bin', 'Type 7 is a file.') }),
        // A plain tar inside, not gzipped: the committed bytes stay the same whichever zlib wrote them.
        file('inner.tar', record('inner.tar', tar([file('a.txt', text('inner'))]))),
        file('notes.txt', rec('notes.txt', 'Dated by its header.'), { mtime: 1_700_000_000 }),
    ]);
}

const BASIC_LIST: Listed[] = [
    ['docs/', 'directory'],
    ['docs/readme.txt', 'file'],
    ['docs/._readme.txt', 'file'],
    ['docs/notes/todo.md', 'file'],
    ['empty/', 'directory'],
    ['empty.txt', 'file'],
    ['pixel.png', 'file'],
    ['café/naïve.txt', 'file'],
    [`${LONG_PREFIX}/inside.txt`, 'file'],
    ['old.txt', 'file'],
    ['contig.bin', 'file'],
    ['inner.tar', 'file'],
    ['notes.txt', 'file'],
];

const BASIC_EXTRACT: Expect['extract'] = {
    outcome: 'ok',
    folders: ['docs', 'docs/notes', 'empty', 'café', 'prefixed', LONG_PREFIX],
    files: [
        ['docs/readme.txt', 'docs/readme.txt'],
        ['docs/notes/todo.md', 'docs/notes/todo.md'],
        ['empty.txt', 'empty.txt'],
        ['pixel.png', 'pixel.png'],
        ['café/naïve.txt', 'café/naïve.txt'],
        [`${LONG_PREFIX}/inside.txt`, `${LONG_PREFIX}/inside.txt`],
        ['old.txt', 'old.txt'],
        ['contig.bin', 'contig.bin'],
        ['inner.tar', 'inner.tar'],
        ['notes.txt', 'notes.txt'],
    ],
    mac: 1,
    depth: 3,
};

/* pax: a long path, a size the ustar field doesn't say, a global record that changes nothing, a sparse file. */
function paxTar() {
    const long = `pax/${'long-'.repeat(40)}name.txt`;
    const sized = record('sized.bin', fixed(11, 1234));
    return tar([
        pax([
            ['path', long],
            ['mtime', '1700000000.5'],
            ['comment', 'ignored'],
        ]),
        entry({ name: long.slice(0, 100), data: rec(long, 'Named by its pax path.') }),
        // The ustar size field says nothing; the pax size says 1,234 bytes follow.
        pax([['size', '1234']]),
        entry({ name: 'sized.bin', size: 0, data: sized }),
        // A global record: ignored, so the next entry keeps its own name.
        pax([['path', 'global-should-not-apply.txt']], 'g', 'GlobalHead'),
        file('after-global.txt', rec('after-global.txt', 'Its own name, not the global one.')),
        pax([['path', 'unicode/日本語.txt']]),
        entry({
            name: 'unicode/???.txt',
            data: rec('unicode/日本語.txt', 'Named in UTF-8 by pax.'),
        }),
        pax([['linkpath', '/etc/passwd']]),
        entry({ name: 'paxlink', type: '2' }),
        // GNU's pax sparse format 1.0: a regular entry whose data is a map, then the pieces.
        pax([
            ['GNU.sparse.major', '1'],
            ['GNU.sparse.minor', '0'],
            ['GNU.sparse.name', 'sparse-pax.bin'],
            ['GNU.sparse.realsize', '1048576'],
        ]),
        entry({
            name: 'GNUSparseFile.0/sparse-pax.bin',
            data: concat([utf8('1\n0\n512\n'), new Uint8Array(504), fixed(12, 512)]),
        }),
        file('last.txt', rec('last.txt', 'After the sparse one.')),
    ]);
}

const PAX_LONG = `pax/${'long-'.repeat(40)}name.txt`;

/* GNU: long names and link names, a base-256 size, an old GNU header whose prefix field is its times. */
function gnuTar() {
    const long = `gnu/${'long'.repeat(50)}.txt`;
    const times = utf8(`${octal(MTIME, 12)}${octal(MTIME, 12)}`);
    return tar([
        longName('L', long),
        entry({
            name: long.slice(0, 99),
            data: rec(long, 'Named by a GNU long name.'),
            magic: 'gnu',
        }),
        longName('K', 'a'.repeat(150)),
        entry({ name: 'gnulink', type: '2', linkname: 'a'.repeat(99), magic: 'gnu' }),
        entry({
            name: 'b256.txt',
            base256: true,
            data: rec('b256.txt', 'A size in base 256.'),
            magic: 'gnu',
        }),
        entry({
            name: 'plain-gnu.txt',
            tail: times,
            data: rec('plain-gnu.txt', 'No prefix here.'),
            magic: 'gnu',
        }),
        longName('L', 'gnu/ünïcödé.txt'),
        entry({
            name: 'gnu/unicode.txt',
            data: rec('gnu/ünïcödé.txt', 'A long name in UTF-8.'),
            magic: 'gnu',
        }),
    ]);
}

/* A v7 header: no magic, so bytes 257 on are not a prefix; a folder as a file with a trailing slash. */
function v7Tar() {
    return tar([
        entry({ name: 'v7/dir/', type: '\0', magic: 'v7', tail: utf8('IGNORED-PREFIX') }),
        entry({
            name: 'v7/file.txt',
            type: '\0',
            magic: 'v7',
            tail: utf8('IGNORED-PREFIX'),
            data: rec('v7/file.txt', 'A v7 file.'),
        }),
        entry({
            name: Uint8Array.from([...utf8('latin1-'), 0xe9, ...utf8('.txt')]),
            type: '\0',
            magic: 'v7',
            data: rec('latin1-é.txt', 'A name in Latin-1.'),
        }),
        // Bytes 0x80 and 0x9f: ISO-8859-1's C1 controls (saved as `_`), never Windows-1252's `€` and `Ÿ`.
        entry({
            name: Uint8Array.from([...utf8('c1-'), 0x80, 0x9f, ...utf8('.txt')]),
            type: '\0',
            magic: 'v7',
            data: rec('c1-\u0080\u009f.txt', 'C1 controls in Latin-1.'),
        }),
    ]);
}

/* Links and special files, left out and named; a file "through" the link is an ordinary path. */
function linksTar() {
    return tar([
        entry({ name: 'link', type: '2', linkname: '/etc/passwd', mode: 0o777 }),
        file('link/evil.txt', rec('link/evil.txt', 'Through the link, inside the folder.')),
        entry({ name: 'hard', type: '1', linkname: 'regular.txt' }),
        entry({ name: 'chardev', type: '3' }),
        entry({ name: 'blockdev', type: '4' }),
        entry({ name: 'fifo', type: '6' }),
        file('regular.txt', rec('regular.txt', 'Regular.')),
        file('setuid', rec('setuid', 'Its setuid bit is ignored.'), { mode: 0o4755 }),
        entry({ name: 'dirlink/', type: '2', linkname: '/etc' }),
    ]);
}

/* extract-paths.zip's names, in the same order, then two that only a tar can say. */
const PATH_NAMES = [
    '../evil.txt',
    'ok/../../escape.txt',
    '..\\win-escape.txt',
    '/etc/passwd',
    '\\rooted.txt',
    'C:\\Windows\\win.ini',
    'd:relative.txt',
    '\\\\server\\share\\unc.txt',
    '//server/share/unc2.txt',
    'dir\\sub\\back.txt',
    './dot/./file.txt',
    'twice//slashes.txt',
    'CON.txt',
    'lpt1',
    'com9.log',
    'PRN',
    'bidi\u202Egnp.exe',
    'iso\u2067late.txt',
    'tab\there.txt',
    ' spaced .txt ',
    '.hidden',
    'é-nfd.txt'.normalize('NFD'),
    'é-nfd.txt'.normalize('NFC'),
    `${'x'.repeat(300)}.txt`,
    `${Array.from({ length: 32 }, (_, i) => `p${i}`).join('/')}/deep.txt`,
    `${Array.from({ length: 31 }, (_, i) => `q${i}`).join('/')}/ok.txt`,
    'question?.txt',
    `${'x'.repeat(300)}.txt`,
];

function pathsTar() {
    return tar([
        ...PATH_NAMES.map((name) => file(name, record(name, text(name)))),
        // A pax path that climbs out, on a header whose own name looks safe.
        pax([['path', '../pax-escape.txt']]),
        entry({ name: 'safe-looking.txt', data: rec('../pax-escape.txt', 'pax climbs out') }),
        // A GNU long name that climbs out.
        longName('L', 'long/../../escape-long.txt'),
        entry({
            name: 'long-name.txt',
            data: rec('long/../../escape-long.txt', 'GNU climbs out'),
            magic: 'gnu',
        }),
    ]);
}

const Q31 = Array.from({ length: 31 }, (_, i) => `q${i}`);
const PATHS_EXTRACT: Expect['extract'] = {
    outcome: 'ok',
    folders: [
        'dir',
        'dir/sub',
        'dot',
        'twice',
        ...Q31.map((_, i) => Q31.slice(0, i + 1).join('/')),
    ],
    files: [
        ['dir/sub/back.txt', 'dir\\sub\\back.txt'],
        ['dot/file.txt', './dot/./file.txt'],
        ['twice/slashes.txt', 'twice//slashes.txt'],
        ['_CON.txt', 'CON.txt'],
        ['_lpt1', 'lpt1'],
        ['_com9.log', 'com9.log'],
        ['_PRN', 'PRN'],
        ['bidi_gnp.exe', 'bidi\u202Egnp.exe'],
        ['iso_late.txt', 'iso\u2067late.txt'],
        ['tab_here.txt', 'tab\there.txt'],
        ['spaced .txt', ' spaced .txt '],
        ['.hidden', '.hidden'],
        ['é-nfd.txt', 'é-nfd.txt'.normalize('NFD')],
        ['é-nfd (2).txt', 'é-nfd.txt'.normalize('NFC')],
        [`${'x'.repeat(251)}.txt`, `${'x'.repeat(300)}.txt`],
        [`${Q31.join('/')}/ok.txt`, `${Q31.join('/')}/ok.txt`],
        ['question_.txt', 'question?.txt'],
        [`${'x'.repeat(247)} (2).txt`, `${'x'.repeat(300)}.txt#2`],
    ],
    left: [
        ['../evil.txt', 'unsafe-path'],
        ['ok/../../escape.txt', 'unsafe-path'],
        ['..\\win-escape.txt', 'unsafe-path'],
        ['/etc/passwd', 'unsafe-path'],
        ['\\rooted.txt', 'unsafe-path'],
        ['C:\\Windows\\win.ini', 'unsafe-path'],
        ['d:relative.txt', 'unsafe-path'],
        ['\\\\server\\share\\unc.txt', 'unsafe-path'],
        ['//server/share/unc2.txt', 'unsafe-path'],
        [`${Array.from({ length: 32 }, (_, i) => `p${i}`).join('/')}/deep.txt`, 'too-deep'],
        ['../pax-escape.txt', 'unsafe-path'],
        ['long/../../escape-long.txt', 'unsafe-path'],
    ],
    depth: 32,
};

/* A GNU sparse entry (`S`), which stops an extraction, beside an ordinary file. */
function sparseTar() {
    // The sparse map in the old GNU header: one piece of 512 bytes at 0, real size 4096.
    const tail = new Uint8Array(155);
    tail.set(utf8(octal(0, 12)), 386 - 345);
    tail.set(utf8(octal(512, 12)), 398 - 345);
    tail.set(utf8(octal(4096, 12)), 483 - 345);
    return tar([
        entry({ name: 'sparse.bin', type: 'S', magic: 'gnu', tail, data: fixed(13, 512) }),
        file('ok.txt', rec('ok.txt', 'Beside the sparse one.')),
    ]);
}

/* A volume label and a multi-volume continuation (`V`, `M`), which stop an extraction. */
function multivolumeTar() {
    return tar([
        entry({ name: 'Volume 2', type: 'V', magic: 'gnu' }),
        entry({ name: 'continued.bin', type: 'M', magic: 'gnu', data: fixed(14, 700) }),
        file('ok.txt', rec('ok.txt', 'Beside the continuation.')),
    ]);
}

/*
 * A sparse entry where the plan would leave it out (a Mac resource folder) and a multi-volume
 * continuation at a path outside the folder: either still stops the run, wherever it sits.
 */
function sparseHiddenTar() {
    const tail = new Uint8Array(155);
    tail.set(utf8(octal(0, 12)), 386 - 345);
    tail.set(utf8(octal(512, 12)), 398 - 345);
    tail.set(utf8(octal(4096, 12)), 483 - 345);
    return tar([
        entry({ name: '__MACOSX/sparse.bin', type: 'S', magic: 'gnu', tail, data: fixed(15, 512) }),
        entry({ name: '../continued.bin', type: 'M', magic: 'gnu', data: fixed(16, 300) }),
        file('ok.txt', rec('ok.txt', 'Beside the hidden sparse one.')),
    ]);
}

/* A good entry, then a header whose checksum is off by one. */
function checksumTar() {
    return tar([
        file('a.txt', text('good')),
        entry({ name: 'b.txt', data: text('bad header'), badChecksum: true }),
    ]);
}

/* A header that says 10,000 bytes, and an archive that ends after 100 of them. */
function truncatedTar() {
    return concat([
        file('a.txt', text('first')),
        entry({ name: 'cut.bin', size: 10_000, data: fixed(15, 100), unpadded: true }),
    ]);
}

/*
 * A symbolic link whose size says a block follows, and in that block a header: a reader that
 * skips a link's size and one that doesn't see different archives. Refused.
 */
function linkSizeTar() {
    const smuggled = entry({
        name: 'smuggled.txt',
        data: text('Only a reader that ignores the size sees me.'),
    });
    return tar([
        entry({
            name: 'link',
            type: '2',
            linkname: 'target',
            size: smuggled.length,
            data: smuggled,
        }),
        file('after.txt', text('after')),
    ]);
}

/* A pax record whose length says more than it holds. */
function paxBadTar() {
    const data = utf8('99 path=short.txt\n');
    return tar([entry({ name: 'PaxHeader', type: 'x', data }), file('short.txt', text('short'))]);
}

/* Only the end blocks: lists empty, and extracting it makes nothing. */
const emptyTar = () => new Uint8Array(10_240);

/*
 * 2 MiB of text that gzips about 70:1 (4 KiB that look like nothing, over and over): under the
 * 200:1 ratio, so what stops it is the record's cap, not the stream's.
 */
const hugeText = () => Buffer.from(fixed(21, 2048)).toString('hex').repeat(512);

/* A pax record of 2 MiB, past the 1 MiB cap. */
function paxHugeTarGz() {
    return gzip(tar([pax([['comment', hugeText()]]), file('after.txt', text('after'))]));
}

/* A GNU long name of 2 MiB, past the 1 MiB cap. */
function longNameHugeTarGz() {
    return gzip(
        tar([longName('L', hugeText()), entry({ name: 'x', data: text('x'), magic: 'gnu' })]),
    );
}

/* 100 MiB of zeros, about 100 KB gzipped: past 200:1 once 1 MiB has come out. */
function zerosTarGz() {
    return gzip(tar([entry({ name: 'zeros.bin', data: new Uint8Array(100 * MiB) })]));
}

/*
 * The same bomb behind a header whose checksum is off by one: the tar refuses at its first header,
 * the stream only after 1 MiB has come out. Both clients read the stream to its end before
 * refusing the tar, so the bomb is what they report, whichever they meet first.
 */
function zerosBadHeaderTarGz() {
    return gzip(
        tar([entry({ name: 'zeros.bin', data: new Uint8Array(100 * MiB), badChecksum: true })]),
    );
}

/* A small archive, the base of the gzip fixtures that are about the gzip. */
function smallTar() {
    return tar([
        dir('small/'),
        file('small/one.txt', rec('small/one.txt', 'One.')),
        file('small/two.txt', rec('small/two.txt', 'Two.')),
    ]);
}

const SMALL_LIST: Listed[] = [
    ['small/', 'directory'],
    ['small/one.txt', 'file'],
    ['small/two.txt', 'file'],
];
const SMALL_EXTRACT: Expect['extract'] = {
    outcome: 'ok',
    folders: ['small'],
    files: [
        ['small/one.txt', 'small/one.txt'],
        ['small/two.txt', 'small/two.txt'],
    ],
    depth: 2,
};

function badCrcTarGz() {
    const out = gzip(smallTar());
    out[out.length - 8]! ^= 0x5a;
    return out;
}

function badSizeTarGz() {
    const out = gzip(smallTar());
    out[out.length - 1]! ^= 0x01;
    return out;
}

/* basic.tar as multi.tar.gz cuts it, its middle member's deflate data replaced: its CRC and size still right. */
function middleMember(deflated: (bytes: Uint8Array) => Uint8Array) {
    const all = basicTar();
    const middle = all.subarray(700, 3_000);
    const trailer = new Uint8Array(8);
    new DataView(trailer.buffer).setUint32(0, crc32(middle), true);
    new DataView(trailer.buffer).setUint32(4, middle.length, true);
    return concat([
        gzip(all.subarray(0, 700)),
        Uint8Array.from([0x1f, 0x8b, 8, 0, 0, 0, 0, 0, 0, 3]),
        deflated(middle),
        trailer,
        gzip(all.subarray(3_000)),
    ]);
}

/* A stored block whose length isn't what its complement says. zlib refuses it; fflate read the length alone. */
const memberStoredTarGz = () =>
    middleMember((bytes) =>
        concat([
            Uint8Array.from([1, bytes.length & 0xff, bytes.length >> 8, 0, 0]),
            new Uint8Array(bytes),
        ]),
    );

/*
 * A block of literals alone, in codes of its own, whose distance codes don't add up (two of two
 * bits, of four). Nothing uses them, so a reader that doesn't count them brings out the right
 * bytes, as fflate did; zlib refuses the block ("invalid distances set").
 */
const memberTablesTarGz = () =>
    middleMember((bytes) => {
        const out: number[] = [];
        let used = 0;
        const bit = (value: number) => {
            if (used % 8 === 0) out.push(0);
            out[out.length - 1]! |= value << (used++ % 8);
        };
        // A number goes lowest bit first, a code highest bit first.
        const number = (value: number, width: number) => {
            for (let i = 0; i < width; i++) bit((value >> i) & 1);
        };
        const code = (value: number, width: number) => {
            for (let i = width - 1; i >= 0; i--) bit((value >> i) & 1);
        };
        // The last block, with codes of its own: 257 literals and lengths, 2 distances, 16 code lengths.
        number(1, 1);
        number(2, 2);
        number(257 - 257, 5);
        number(2 - 1, 5);
        number(16 - 4, 4);
        // The lengths of the codes the next lengths are written in, in deflate's order: 8 in one bit, 2 and 9 in two.
        const order = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2];
        for (const length of order)
            number(length === 8 ? 1 : length === 2 || length === 9 ? 2 : 0, 3);
        // Bytes 0 to 254 in eight bits, 255 and the end in nine: whole. Two distances in two bits: not.
        for (let i = 0; i < 255; i++) code(0b0, 1);
        for (let i = 0; i < 2; i++) code(0b11, 2);
        for (let i = 0; i < 2; i++) code(0b10, 2);
        for (const byte of bytes)
            if (byte < 255) code(byte, 8);
            else code(0b111111110, 9);
        code(0b111111111, 9);
        return Uint8Array.from(out);
    });

const trailingTarGz = () => concat([gzip(smallTar()), utf8('junk after the gzip stream')]);
const zeroPaddedTarGz = () => concat([gzip(smallTar()), new Uint8Array(512)]);
/*
 * A last member of nothing (its trailer all zeros), then three zero bytes: fflate drops up to
 * three bytes after a member, and the file's last eight are zeros as that member's trailer would be.
 */
const emptyMemberPaddedTarGz = () =>
    concat([gzip(smallTar()), gzip(new Uint8Array(0)), new Uint8Array(3)]);

/* A folder by its trailing slash alone (type 0) whose size says a block of data follows. */
function dirSizeTar() {
    return tar([
        entry({ name: 'folder/', data: text('Hidden in a folder.') }),
        file('after.txt', text('after')),
    ]);
}

/* 1.5 MiB that gzips about 90:1: within the ratio, but a first write brings out more than a MiB. */
function compressibleTarGz() {
    const data = new Uint8Array(1536 * 1024);
    for (let i = 0; i < data.length; i += 256) {
        data[i] = (i / 256) & 0xff;
        data[i + 1] = (i >> 16) & 0xff;
    }
    return gzip(tar([file('a.bin', record('a.bin', data))]));
}

function truncatedTarGz() {
    const whole = gzip(basicTar());
    return whole.subarray(0, Math.floor(whole.length * 0.6));
}

// ---------------------------------------------------------------------------------------------
// Large, written at test time
// ---------------------------------------------------------------------------------------------

export const STREAMED_MIB = 300;
/*
 * MiB `n` of the streamed file: the canary, `n` big-endian, then 4 KiB that look like nothing, over
 * and over, each 4 KiB numbered at its head, so a part sent twice or out of order changes the
 * file's SHA-256 and the whole stream gzips about 40:1 (under the 200:1 a tar.gz is held to).
 */
export function streamedBlock(n: number) {
    const block = new Uint8Array(MiB);
    const seed = fixed(77, 4096);
    const view = new DataView(block.buffer);
    for (let at = 0; at < MiB; at += seed.length) {
        block.set(seed, at);
        // 64 bytes of its own at the head of each 4 KiB, from its number.
        let x = (n * 256 + at / 4096 + 1) >>> 0;
        for (let k = 0; k < 16; k++) {
            x ^= x << 13;
            x ^= x >>> 17;
            x ^= x << 5;
            view.setUint32(at + 4 * k, x >>> 0, false);
        }
    }
    const canary = utf8(TAR_CANARY);
    block.set(canary, 0);
    view.setUint32(canary.length, n, false);
    return block;
}
let streamedDigest: string | null = null;
export function streamedTarFile() {
    if (!streamedDigest) {
        const hash = createHash('sha256');
        for (let i = 0; i < STREAMED_MIB; i++) hash.update(streamedBlock(i));
        streamedDigest = hash.digest('hex');
    }
    return { path: 'big/stream.bin', size: STREAMED_MIB * MiB, sha256: streamedDigest };
}

function streamTar() {
    const pieces: Uint8Array[] = [
        dir('big/'),
        header({ name: 'big/stream.bin', size: STREAMED_MIB * MiB }),
    ];
    for (let i = 0; i < STREAMED_MIB; i++) pieces.push(streamedBlock(i));
    pieces.push(file('small.txt', text('Beside a file too large to hold.')));
    return tar(pieces);
}

/* Gzipped as one deflate stream, a MiB at a time (zlib's own window over the whole). */
function streamTarGz() {
    return gzip(streamTar());
}

/*
 * 40 GiB of zeros as a tar.gz of about 40 MB: a header declaring 40 GiB (base 256), then the same
 * gzip member of 1 GiB of zeros forty times over, then the end. The 200:1 ratio stops it at once.
 */
function bomb40GiB() {
    const zeros = new Uint8Array(
        deflateRawSync(new Uint8Array(MiB), { level: 9, finishFlush: constants.Z_FULL_FLUSH }),
    );
    const raw = new Uint8Array(zeros.length * 1024 + 2);
    for (let i = 0; i < 1024; i++) raw.set(zeros, i * zeros.length);
    raw.set([0x03, 0x00], zeros.length * 1024);
    const trailer = new Uint8Array(8);
    // The CRC of 1 GiB of zeros: zlib's, by its own combine (computed once here, by streaming).
    let crc = 0;
    const mib = new Uint8Array(MiB);
    for (let i = 0; i < 1024; i++) crc = crc32(mib, crc);
    new DataView(trailer.buffer).setUint32(0, crc, true);
    new DataView(trailer.buffer).setUint32(4, 0, true);
    const member = concat([Uint8Array.from([0x1f, 0x8b, 8, 0, 0, 0, 0, 0, 2, 3]), raw, trailer]);
    const head = gzip(header({ name: 'zeros.bin', size: 40 * GiB, base256: true }));
    return concat([head, ...Array.from({ length: 40 }, () => member), gzip(new Uint8Array(1024))]);
}

// ---------------------------------------------------------------------------------------------
// The list of fixtures and their table
// ---------------------------------------------------------------------------------------------

export type TarFixture = { name: string; large: boolean; build: () => Uint8Array; expect?: Expect };

const BASIC: Expect = { list: BASIC_LIST, hidden: 1, extract: BASIC_EXTRACT };
const SMALL: Expect = { list: SMALL_LIST, extract: SMALL_EXTRACT };
const refused = (code: string): Expect => ({ list: { refused: code }, extract: { outcome: code } });

export const TAR_FIXTURES: TarFixture[] = [
    { name: 'basic.tar', large: false, build: basicTar, expect: BASIC },
    { name: 'basic.tar.gz', large: false, build: () => gzip(basicTar()), expect: BASIC },
    // Cut inside a header and inside a file's data: three members, as pigz writes several.
    {
        name: 'multi.tar.gz',
        large: false,
        build: () => members(basicTar(), [700, 3_000]),
        expect: BASIC,
    },
    {
        name: 'headers.tar.gz',
        large: false,
        build: () => gzipWithHeaders(smallTar()),
        expect: SMALL,
    },
    {
        name: 'pax.tar',
        large: false,
        build: paxTar,
        expect: {
            list: [
                [PAX_LONG, 'file'],
                ['sized.bin', 'file', 1234],
                ['after-global.txt', 'file'],
                ['unicode/日本語.txt', 'file'],
                ['paxlink', 'link'],
                ['sparse-pax.bin', 'unsupported'],
                ['last.txt', 'file'],
            ],
            extract: { outcome: 'method' },
        },
    },
    {
        name: 'gnu.tar',
        large: false,
        build: gnuTar,
        expect: {
            list: [
                [`gnu/${'long'.repeat(50)}.txt`, 'file'],
                ['gnulink', 'link'],
                ['b256.txt', 'file'],
                ['plain-gnu.txt', 'file'],
                ['gnu/ünïcödé.txt', 'file'],
            ],
            extract: {
                outcome: 'ok',
                folders: ['gnu'],
                files: [
                    [`gnu/${'long'.repeat(50)}.txt`, `gnu/${'long'.repeat(50)}.txt`],
                    ['b256.txt', 'b256.txt'],
                    ['plain-gnu.txt', 'plain-gnu.txt'],
                    ['gnu/ünïcödé.txt', 'gnu/ünïcödé.txt'],
                ],
                left: [['gnulink', 'link']],
                depth: 2,
            },
        },
    },
    {
        name: 'v7.tar',
        large: false,
        build: v7Tar,
        expect: {
            list: [
                ['v7/dir/', 'directory'],
                ['v7/file.txt', 'file'],
                ['latin1-é.txt', 'file'],
                ['c1-\u0080\u009f.txt', 'file'],
            ],
            extract: {
                outcome: 'ok',
                folders: ['v7', 'v7/dir'],
                files: [
                    ['v7/file.txt', 'v7/file.txt'],
                    ['latin1-é.txt', 'latin1-é.txt'],
                    ['c1-__.txt', 'c1-\u0080\u009f.txt'],
                ],
                depth: 2,
            },
        },
    },
    {
        name: 'links.tar',
        large: false,
        build: linksTar,
        expect: {
            list: [
                ['link', 'link'],
                ['link/evil.txt', 'file'],
                ['hard', 'link'],
                ['chardev', 'special'],
                ['blockdev', 'special'],
                ['fifo', 'special'],
                ['regular.txt', 'file'],
                ['setuid', 'file'],
                ['dirlink/', 'link'],
            ],
            extract: {
                outcome: 'ok',
                folders: ['link'],
                files: [
                    ['link/evil.txt', 'link/evil.txt'],
                    ['regular.txt', 'regular.txt'],
                    ['setuid', 'setuid'],
                ],
                left: [
                    ['link', 'link'],
                    ['hard', 'link'],
                    ['chardev', 'special'],
                    ['blockdev', 'special'],
                    ['fifo', 'special'],
                    ['dirlink/', 'link'],
                ],
                depth: 2,
            },
        },
    },
    {
        name: 'paths.tar',
        large: false,
        build: pathsTar,
        expect: {
            list: [
                ...PATH_NAMES.map((name): Listed => [name, 'file']),
                ['../pax-escape.txt', 'file'],
                ['long/../../escape-long.txt', 'file'],
            ],
            extract: PATHS_EXTRACT,
        },
    },
    {
        name: 'sparse.tar',
        large: false,
        build: sparseTar,
        expect: {
            list: [
                ['sparse.bin', 'unsupported'],
                ['ok.txt', 'file'],
            ],
            extract: { outcome: 'method' },
        },
    },
    {
        name: 'sparse-hidden.tar',
        large: false,
        build: sparseHiddenTar,
        expect: {
            list: [
                ['__MACOSX/sparse.bin', 'unsupported'],
                ['../continued.bin', 'unsupported'],
                ['ok.txt', 'file'],
            ],
            hidden: 1,
            extract: { outcome: 'method' },
        },
    },
    {
        name: 'multivolume.tar',
        large: false,
        build: multivolumeTar,
        expect: {
            list: [
                ['Volume 2', 'unsupported'],
                ['continued.bin', 'unsupported'],
                ['ok.txt', 'file'],
            ],
            extract: { outcome: 'method' },
        },
    },
    {
        name: 'empty.tar',
        large: false,
        build: emptyTar,
        expect: { list: [], extract: { outcome: 'empty' } },
    },
    { name: 'checksum.tar', large: false, build: checksumTar, expect: refused('damaged') },
    { name: 'truncated.tar', large: false, build: truncatedTar, expect: refused('damaged') },
    { name: 'link-size.tar', large: false, build: linkSizeTar, expect: refused('damaged') },
    { name: 'pax-bad.tar', large: false, build: paxBadTar, expect: refused('damaged') },
    { name: 'pax-huge.tar.gz', large: false, build: paxHugeTarGz, expect: refused('damaged') },
    {
        name: 'longname-huge.tar.gz',
        large: false,
        build: longNameHugeTarGz,
        expect: refused('damaged'),
    },
    { name: 'zeros.tar.gz', large: false, build: zerosTarGz, expect: refused('gzip-ratio') },
    {
        name: 'zeros-bad-header.tar.gz',
        large: false,
        build: zerosBadHeaderTarGz,
        expect: refused('gzip-ratio'),
    },
    { name: 'bad-crc.tar.gz', large: false, build: badCrcTarGz, expect: refused('damaged') },
    { name: 'bad-size.tar.gz', large: false, build: badSizeTarGz, expect: refused('damaged') },
    {
        name: 'member-stored.tar.gz',
        large: false,
        build: memberStoredTarGz,
        expect: refused('damaged'),
    },
    {
        name: 'member-tables.tar.gz',
        large: false,
        build: memberTablesTarGz,
        expect: refused('damaged'),
    },
    { name: 'trailing.tar.gz', large: false, build: trailingTarGz, expect: refused('damaged') },
    {
        name: 'zero-padded.tar.gz',
        large: false,
        build: zeroPaddedTarGz,
        expect: refused('damaged'),
    },
    {
        name: 'empty-member-padded.tar.gz',
        large: false,
        build: emptyMemberPaddedTarGz,
        expect: refused('damaged'),
    },
    { name: 'dir-size.tar', large: false, build: dirSizeTar, expect: refused('damaged') },
    {
        name: 'compressible.tar.gz',
        large: false,
        build: compressibleTarGz,
        expect: {
            list: [['a.bin', 'file']],
            extract: { outcome: 'ok', folders: [], files: [['a.bin', 'a.bin']], depth: 1 },
        },
    },
    { name: 'truncated.tar.gz', large: false, build: truncatedTarGz, expect: refused('damaged') },
    { name: 'stream.tar', large: true, build: streamTar },
    { name: 'stream.tar.gz', large: true, build: streamTarGz },
    { name: 'bomb-40g.tar.gz', large: true, build: bomb40GiB },
];

export function writeTarFixture(name: string, dir: string) {
    const fixture = TAR_FIXTURES.find((item) => item.name === name);
    if (!fixture) throw new Error(`No fixture ${name}.`);
    mkdirSync(dir, { recursive: true });
    const path = join(dir, name);
    writeFileSync(path, fixture.build());
    return path;
}

const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

/* The table, each file's size and SHA-256 from the bytes the fixture's build recorded. */
export function tarTable() {
    const fixtures: Record<string, unknown> = {};
    for (const fixture of TAR_FIXTURES) {
        if (!fixture.expect) continue;
        recording = new Map();
        fixture.build();
        const data = recording;
        recording = null;
        // A path written twice is told apart by `#2`.
        const bytesOf = (path: string) => {
            const own = data.get(path.replace(/#2$/, ''));
            if (!own) throw new Error(`${fixture.name}: no bytes recorded for ${path}.`);
            return own;
        };
        const { list, hidden, extract } = fixture.expect;
        fixtures[fixture.name] = {
            list: Array.isArray(list)
                ? list.map(([path, kind, size]) => {
                      if (kind !== 'file') return { path, kind, size: size ?? null };
                      const own = data.get(path);
                      // A file whose bytes aren't the table's business (a Mac resource file) gives its size only.
                      if (!own) return { path, kind, size: size ?? null };
                      return { path, kind, size: own.length, sha256: sha256(own) };
                  })
                : list,
            hidden: hidden ?? 0,
            extract:
                extract.outcome === 'ok' && 'files' in extract
                    ? {
                          ...extract,
                          left: (extract.left ?? []).map(([path, reason]) => ({ path, reason })),
                          mac: extract.mac ?? 0,
                          files: extract.files.map(([path, from]) => {
                              const own = bytesOf(from);
                              return { path, size: own.length, sha256: sha256(own) };
                          }),
                      }
                    : extract,
        };
    }
    return {
        about: "What HushOS makes of each tar fixture in this folder (docs/file-tools-design.md, feature (g)), on the web (apps/web/src/lib/archives/tar-archive.test.ts, apps/web/src/lib/extract/tar.test.ts) and in the core (crates/hushos-core/src/tools/tar/tests.rs). `list`: every entry in archive order, by its path as stored (pax and GNU long names applied), as a file, directory, link, special file (a device or FIFO) or an entry HushOS can't open (sparse, multi-volume), each file's size and SHA-256 from the bytes make-tar.ts wrote; or the refusal of the whole archive. `hidden`: Mac resource files the list leaves out. `extract`: as extract.json, the folders and files the new folder holds, what is left out and why, the Mac resource files left out quietly and the deepest path's parts; or the run's refusal. Written by make-tar.ts; never edit by hand.",
        canary: TAR_CANARY,
        fixtures,
    };
}

if (import.meta.main) {
    const large = process.argv.indexOf('--large');
    if (large >= 0) {
        const dir = process.argv[large + 1];
        if (!dir) throw new Error('Where to? --large <dir>');
        for (const fixture of TAR_FIXTURES.filter((item) => item.large))
            console.log(writeTarFixture(fixture.name, dir));
    } else {
        for (const fixture of TAR_FIXTURES.filter((item) => !item.large))
            console.log(writeTarFixture(fixture.name, TAR_DIR));
        writeFileSync(join(TAR_DIR, 'tar.json'), `${JSON.stringify(tarTable(), null, 4)}\n`);
        console.log(join(TAR_DIR, 'tar.json'));
    }
}
