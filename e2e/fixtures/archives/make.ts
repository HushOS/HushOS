/*
 * The archive fixtures of docs/file-tools-design.md, section 7: real malicious zips, written byte
 * by byte with a writer of our own, never through a library that would clean a name or fix a
 * size. The small ones are committed beside this file; the large ones (a central directory of
 * 65 MiB, 100,001 entries, 1 GiB and 5 GiB of zeros, a 300 MiB file to stream) are written when a
 * test needs them.
 *
 *     bun e2e/fixtures/archives/make.ts            # rewrite the committed fixtures here
 *     bun e2e/fixtures/archives/make.ts --large D  # write the large ones into D
 *
 * Every fixture is deterministic (fixed times, salts and ZipCrypto headers), so a rewrite that
 * changes a committed file's bytes is a change to review. expected.json beside this file says
 * what HushOS must make of each, on the web and in the Rust core alike; fixtures.test.ts checks
 * each fixture is what it claims through Python's zipfile and bsdtar.
 */
import { createCipheriv, createHash, createHmac, pbkdf2Sync } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { constants, deflateRawSync, inflateRawSync } from 'node:zlib';

/* What a test looks for after a run: plaintext of an inflated entry, which must never reach storage. */
export const CANARY = 'HUSHOS-CANARY-ZIP-5b1e9c';
export const PASSWORD = 'correct horse battery';
const MiB = 1024 * 1024;
const GiB = 1024 * MiB;

// ---------------------------------------------------------------------------------------------
// CRC-32
// ---------------------------------------------------------------------------------------------

const TABLE = (() => {
    const table = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
        let c = n;
        for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
        table[n] = c >>> 0;
    }
    return table;
})();

export function crc32(bytes: Uint8Array, crc = 0) {
    let c = ~crc >>> 0;
    for (let i = 0; i < bytes.length; i++) c = TABLE[(c ^ bytes[i]!) & 0xff]! ^ (c >>> 8);
    return ~c >>> 0;
}

/* The CRC-32 of `length` zero bytes, by doubling: 5 GiB of zeros without touching 5 GiB. */
function crc32Zeros(length: number) {
    // a(x) * b(x) modulo the polynomial, reflected (zlib's multmodp).
    const multiply = (a: number, b: number) => {
        let m = 0x80000000;
        let p = 0;
        for (;;) {
            if (a & m) {
                p ^= b;
                if ((a & (m - 1)) === 0) break;
            }
            m >>>= 1;
            b = b & 1 ? (b >>> 1) ^ 0xedb88320 : b >>> 1;
        }
        return p >>> 0;
    };
    // x^(2^k) modulo the polynomial, for k in 0..31.
    const powers: number[] = [];
    let p = 0x40000000; // x^1
    for (let k = 0; k < 32; k++) {
        powers.push(p);
        p = multiply(p, p);
    }
    // The operator for `bits` zero bits applied to `crc`.
    const shift = (crc: number, bits: number) => {
        let op = 0x80000000; // x^0
        let k = 0;
        while (bits > 0) {
            if (bits % 2) op = multiply(powers[k % 32]!, op);
            bits = Math.floor(bits / 2);
            k++;
        }
        return multiply(op, crc);
    };
    // crc(A || B) = shift(crc(A), len B) ^ crc(B); doubling zeros from one block.
    const block = 1 << 16;
    const crcBlock = crc32(new Uint8Array(block));
    let crc = 0;
    let done = 0;
    let unit = crcBlock;
    let unitLength = block;
    let remaining = Math.floor(length / block);
    // Binary decomposition of the number of whole blocks.
    while (remaining > 0) {
        if (remaining % 2) {
            crc = (shift(crc, unitLength * 8) ^ unit) >>> 0;
            done += unitLength;
        }
        unit = (shift(unit, unitLength * 8) ^ unit) >>> 0;
        unitLength *= 2;
        remaining = Math.floor(remaining / 2);
    }
    const rest = length - done;
    return rest ? crc32(new Uint8Array(rest), crc) : crc;
}

// ---------------------------------------------------------------------------------------------
// Payloads
// ---------------------------------------------------------------------------------------------

const utf8 = (text: string) => new TextEncoder().encode(text);

function deflate(bytes: Uint8Array) {
    return new Uint8Array(deflateRawSync(bytes, { level: 9 }));
}

/*
 * A raw deflate stream of `length` zeros, of about length / 1,000 bytes: one full-flushed block
 * of 1 MiB of zeros (its own history, so it can be repeated), repeated, then a final empty block.
 */
function deflatedZeros(length: number) {
    if (length % MiB) throw new Error('Whole MiB only.');
    const block = new Uint8Array(
        deflateRawSync(new Uint8Array(MiB), { level: 9, finishFlush: constants.Z_FULL_FLUSH }),
    );
    const count = length / MiB;
    const out = new Uint8Array(block.length * count + 2);
    for (let i = 0; i < count; i++) out.set(block, i * block.length);
    // A final fixed-Huffman block holding only its end: BFINAL 1, BTYPE 01, code 0000000.
    out.set([0x03, 0x00], block.length * count);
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
// Encryption: WinZip AES and traditional PKWARE (ZipCrypto)
// ---------------------------------------------------------------------------------------------

/* WinZip AE-x: salt, password verifier, AES-CTR (little-endian counter from 1), HMAC-SHA1 cut to 10 bytes. */
function aesEncrypt(data: Uint8Array, password: string, salt: Uint8Array) {
    const keyLength = 32;
    const derived = pbkdf2Sync(password, salt, 1000, keyLength * 2 + 2, 'sha1');
    const key = derived.subarray(0, keyLength);
    const macKey = derived.subarray(keyLength, keyLength * 2);
    const verifier = derived.subarray(keyLength * 2);
    const cipher = createCipheriv('aes-256-ecb', key, null).setAutoPadding(false);
    const out = new Uint8Array(data.length);
    const counter = new Uint8Array(16);
    for (let at = 0, block = 1; at < data.length; at += 16, block++) {
        let value = block;
        for (let i = 0; i < 8; i++) {
            counter[i] = value % 256;
            value = Math.floor(value / 256);
        }
        const stream = cipher.update(counter);
        for (let i = 0; i < 16 && at + i < data.length; i++)
            out[at + i] = data[at + i]! ^ stream[i]!;
    }
    const mac = createHmac('sha1', macKey).update(out).digest().subarray(0, 10);
    return concat([salt, verifier, out, mac]);
}

function zipCryptoEncrypt(data: Uint8Array, password: string, check: number, header: Uint8Array) {
    const keys = [0x12345678, 0x23456789, 0x34567890];
    const crcByte = (crc: number, byte: number) =>
        (TABLE[(crc ^ byte) & 0xff]! ^ (crc >>> 8)) >>> 0;
    const update = (byte: number) => {
        keys[0] = crcByte(keys[0]!, byte);
        keys[1] = (Math.imul((keys[1]! + (keys[0]! & 0xff)) >>> 0, 134775813) + 1) >>> 0;
        keys[2] = crcByte(keys[2]!, keys[1]! >>> 24);
    };
    const streamByte = () => {
        const temp = (keys[2]! | 2) >>> 0;
        return (Math.imul(temp, temp ^ 1) >>> 8) & 0xff;
    };
    for (const byte of utf8(password)) update(byte);
    const plain = concat([header.subarray(0, 11), Uint8Array.of(check), data]);
    const out = new Uint8Array(plain.length);
    for (let i = 0; i < plain.length; i++) {
        out[i] = plain[i]! ^ streamByte();
        update(plain[i]!);
    }
    return out;
}

// ---------------------------------------------------------------------------------------------
// The writer
// ---------------------------------------------------------------------------------------------

export type Spec = {
    /* The name in the central directory, as bytes or UTF-8 text. */
    name: string | Uint8Array;
    /* The local header's name when it differs (a fixture that lies). */
    localName?: string | Uint8Array;
    /* The entry's plaintext. */
    data?: Uint8Array;
    /* 0 stored, 8 deflated (compressed here); any other method needs `packed`. */
    method?: number;
    /* The bytes stored for the entry as they are, instead of compressing `data`. */
    packed?: Uint8Array;
    /* What `packed` inflates to, by size and SHA-256, when the script never holds it whole (the streamed file). */
    plain?: { size: number; sha256: string };
    /* What the headers declare, when it is not the truth. */
    crc?: number;
    size?: number;
    flags?: number;
    extra?: Uint8Array;
    localExtra?: Uint8Array;
    /* The local header's flags and declared size, when they lie (the central record keeps the truth). */
    localFlags?: number;
    localSize?: number;
    versionMadeBy?: number;
    externalAttributes?: number;
    comment?: Uint8Array;
    /* Sizes and offset through the ZIP64 extra field, in both headers. */
    zip64?: boolean;
    /* A data descriptor (with its signature) after the data, the local header's CRC and sizes zero. */
    descriptor?: boolean;
    /* The descriptor without its optional signature (12 or 20 bytes, not 16 or 24). */
    descriptorSignature?: boolean;
    /* Its sizes 8 bytes each (a ZIP64 descriptor); by default when `zip64`. Set apart, a descriptor that lies about its width. */
    descriptorWide?: boolean;
    /* Under `password` when given, else PASSWORD; as UTF-8 bytes, as Info-ZIP and 7-Zip take one. */
    encrypt?:
        | { kind: 'aes'; version: 1 | 2; password?: string }
        | { kind: 'zipcrypto'; password?: string };
    /* No local header or data of its own: the central record points at another entry's (by index). */
    sharesWith?: number;
};

export type ArchiveOptions = {
    /* The EOCD's counts and sizes as 0xFFFF / 0xFFFFFFFF, read from a ZIP64 record. */
    zip64Directory?: boolean;
    /* Bytes before the central directory: PKWARE's archive extra data record of a strong-encrypted directory. */
    beforeDirectory?: Uint8Array;
    /* The ZIP64 end record's version needed and extensible data (strong encryption). */
    zip64Version2?: Uint8Array;
};

const DOS_TIME = (14 << 11) | (30 << 5) | (0 >> 1); // 14:30:00
const DOS_DATE = ((2026 - 1980) << 9) | (11 << 5) | 3; // 2026-11-03

function concat(parts: Uint8Array[]) {
    const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
    let at = 0;
    for (const part of parts) {
        out.set(part, at);
        at += part.length;
    }
    return out;
}

class Bytes {
    parts: Uint8Array[] = [];
    length = 0;
    push(part: Uint8Array) {
        this.parts.push(part);
        this.length += part.length;
    }
    u8(n: number) {
        this.push(Uint8Array.of(n));
    }
    u16(n: number) {
        this.push(Uint8Array.of(n & 0xff, (n >>> 8) & 0xff));
    }
    u32(n: number) {
        const b = new Uint8Array(4);
        new DataView(b.buffer).setUint32(0, n >>> 0, true);
        this.push(b);
    }
    u64(n: number) {
        const b = new Uint8Array(8);
        new DataView(b.buffer).setBigUint64(0, BigInt(n), true);
        this.push(b);
    }
    done() {
        return concat(this.parts);
    }
}

const nameBytes = (name: string | Uint8Array) => (typeof name === 'string' ? utf8(name) : name);

export function field(id: number, body: Uint8Array) {
    const out = new Bytes();
    out.u16(id);
    out.u16(body.length);
    out.push(body);
    return out.done();
}

function zip64Field(values: number[]) {
    const body = new Bytes();
    for (const value of values) body.u64(value);
    return field(0x0001, body.done());
}

/* The Info-ZIP Unicode path field: version 1, the CRC-32 of the header's name, the UTF-8 name. */
export function unicodePath(headerName: Uint8Array, name: string, crc = crc32(headerName)) {
    const body = new Bytes();
    body.u8(1);
    body.u32(crc);
    body.push(utf8(name));
    return field(0x7075, body.done());
}

function aesField(version: 1 | 2, method: number) {
    const body = new Bytes();
    body.u16(version);
    body.push(utf8('AE'));
    body.u8(3); // AES-256
    body.u16(method);
    return field(0x9901, body.done());
}

/* A salt and ZipCrypto header per entry, fixed so a rewrite gives the same bytes. */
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

/*
 * What the last writeZip of a fixture's build put in each entry, while a build is recorded: an
 * extraction's expected bytes are these (EXTRACTS), never what a reader under test made of them.
 */
let recording: (Uint8Array | { size: number; sha256: string } | null)[] | null = null;

export function writeZip(specs: Spec[], options: ArchiveOptions = {}) {
    // The outer archive is written last: an archive built inside it (nested.zip's) is recorded over.
    if (recording) {
        recording.length = 0;
        for (const spec of specs) recording.push(spec.data ?? spec.plain ?? null);
    }
    const out = new Bytes();
    type Placed = {
        spec: Spec;
        name: Uint8Array;
        method: number;
        flags: number;
        crc: number;
        size: number;
        packedLength: number;
        offset: number;
        extra: Uint8Array;
    };
    const placed: Placed[] = [];
    specs.forEach((spec, index) => {
        const name = nameBytes(spec.name);
        const data = spec.data ?? new Uint8Array(0);
        const realCrc = crc32(data);
        let method = spec.method ?? (data.length ? 8 : 0);
        let packed =
            spec.packed ?? (method === 8 ? deflate(data) : method === 0 ? data : new Uint8Array(0));
        let flags = spec.flags ?? 0x800 * (typeof spec.name === 'string' ? 1 : 0);
        let extra = spec.extra ?? new Uint8Array(0);
        let localExtra = spec.localExtra ?? spec.extra ?? new Uint8Array(0);
        let crc = spec.crc ?? realCrc;
        if (spec.encrypt?.kind === 'aes') {
            const { version } = spec.encrypt;
            packed = aesEncrypt(packed, spec.encrypt.password ?? PASSWORD, fixed(index + 7, 16));
            const aes = aesField(version, method);
            extra = concat([extra, aes]);
            localExtra = concat([localExtra, aes]);
            method = 99;
            flags |= 1;
            if (version === 2) crc = 0;
        } else if (spec.encrypt?.kind === 'zipcrypto') {
            flags |= 1;
            packed = zipCryptoEncrypt(
                packed,
                spec.encrypt.password ?? PASSWORD,
                (crc >>> 24) & 0xff,
                fixed(index + 11, 12),
            );
        }
        if (spec.descriptor) flags |= 8;
        const size = spec.size ?? data.length;
        if (spec.sharesWith !== undefined) {
            const other = placed[spec.sharesWith]!;
            placed.push({ ...other, spec, name, flags, crc, size, extra });
            return;
        }
        const offset = out.length;
        const local = new Bytes();
        local.u32(0x04034b50);
        local.u16(spec.zip64 ? 45 : 20);
        local.u16(spec.localFlags ?? flags);
        local.u16(method);
        local.u16(DOS_TIME);
        local.u16(DOS_DATE);
        const zero = spec.descriptor;
        local.u32(zero ? 0 : crc);
        local.u32(zero ? 0 : spec.zip64 ? 0xffffffff : packed.length);
        local.u32(zero ? 0 : spec.zip64 ? 0xffffffff : (spec.localSize ?? size));
        const localName = nameBytes(spec.localName ?? spec.name);
        const localExtras = spec.zip64
            ? concat([zip64Field([size, packed.length]), localExtra])
            : localExtra;
        local.u16(localName.length);
        local.u16(localExtras.length);
        local.push(localName);
        local.push(localExtras);
        out.push(local.done());
        out.push(packed);
        if (spec.descriptor) {
            if (spec.descriptorSignature !== false) out.u32(0x08074b50);
            out.u32(crc);
            if (spec.descriptorWide ?? spec.zip64) {
                out.u64(packed.length);
                out.u64(size);
            } else {
                out.u32(packed.length);
                out.u32(size);
            }
        }
        placed.push({
            spec,
            name,
            method,
            flags,
            crc,
            size,
            packedLength: packed.length,
            offset,
            extra,
        });
    });
    const directoryOffset = out.length;
    // Counted as the directory's: its offset points at it, as PKWARE's strong encryption does.
    const before = options.beforeDirectory ?? new Uint8Array(0);
    out.push(before);
    const directory = new Bytes();
    for (const entry of placed) {
        const { spec } = entry;
        const big = spec.zip64;
        const extras = big
            ? concat([zip64Field([entry.size, entry.packedLength, entry.offset]), entry.extra])
            : entry.extra;
        const comment = spec.comment ?? new Uint8Array(0);
        directory.u32(0x02014b50);
        directory.u16(spec.versionMadeBy ?? (3 << 8) | 45);
        directory.u16(big ? 45 : 20);
        directory.u16(entry.flags);
        directory.u16(entry.method);
        directory.u16(DOS_TIME);
        directory.u16(DOS_DATE);
        directory.u32(entry.crc);
        directory.u32(big ? 0xffffffff : entry.packedLength);
        directory.u32(big ? 0xffffffff : entry.size);
        directory.u16(entry.name.length);
        directory.u16(extras.length);
        directory.u16(comment.length);
        directory.u16(0);
        directory.u16(0);
        directory.u32(spec.externalAttributes ?? (0o100644 << 16) >>> 0);
        directory.u32(big ? 0xffffffff : entry.offset);
        directory.push(entry.name);
        directory.push(extras);
        directory.push(comment);
    }
    const directoryBytes = directory.done();
    out.push(directoryBytes);
    const directorySize = before.length + directoryBytes.length;
    const count = placed.length;
    if (options.zip64Directory || options.zip64Version2) {
        const recordOffset = out.length;
        const extensible = options.zip64Version2 ?? new Uint8Array(0);
        out.u32(0x06064b50);
        out.u64(44 + extensible.length);
        out.u16((3 << 8) | (options.zip64Version2 ? 62 : 45));
        out.u16(options.zip64Version2 ? 62 : 45);
        out.u32(0);
        out.u32(0);
        out.u64(count);
        out.u64(count);
        out.u64(directorySize);
        out.u64(directoryOffset);
        out.push(extensible);
        out.u32(0x07064b50);
        out.u32(0);
        out.u64(recordOffset);
        out.u32(1);
    }
    const sentinel = options.zip64Directory || options.zip64Version2;
    out.u32(0x06054b50);
    out.u16(0);
    out.u16(0);
    out.u16(sentinel ? 0xffff : Math.min(count, 0xffff));
    out.u16(sentinel ? 0xffff : Math.min(count, 0xffff));
    out.u32(sentinel ? 0xffffffff : directorySize);
    out.u32(sentinel ? 0xffffffff : directoryOffset);
    out.u16(0);
    return out.done();
}

// ---------------------------------------------------------------------------------------------
// The fixtures
// ---------------------------------------------------------------------------------------------

const text = (body: string) => utf8(`${body}\n${CANARY}\n`);
const mode = (bits: number) => (bits << 16) >>> 0;
const unix = (bits: number) => ({ versionMadeBy: (3 << 8) | 20, externalAttributes: mode(bits) });

/* A short text with no run of 258 bytes, so its raw deflate stream is valid Deflate64 too. */
const DEFLATE64_TEXT = utf8(
    Array.from(
        { length: 40 },
        (_, i) => `line ${i}: the quick brown fox ${i * 7} jumps over the lazy dog ${i * 13}`,
    ).join('\n') + '\n',
);

function cp437Fixture() {
    // "café-ö.txt" in CP437: é is 0x82, ö is 0x94. No UTF-8 flag, and not valid UTF-8.
    const cp437 = Uint8Array.from([0x63, 0x61, 0x66, 0x82, 0x2d, 0x94, 0x2e, 0x74, 0x78, 0x74]);
    // The same name's bytes, carrying a Unicode path field that names it properly (CRC matches).
    const withUnicode = Uint8Array.from([0x6e, 0x61, 0x6d, 0x65, 0x82, 0x2e, 0x74, 0x78, 0x74]);
    // A Unicode path field whose CRC doesn't match its header's name: ignored.
    const staleUnicode = Uint8Array.from([0x6f, 0x6c, 0x64, 0x82, 0x2e, 0x74, 0x78, 0x74]);
    return writeZip([
        { name: cp437, data: utf8('cp437\n'), flags: 0 },
        {
            name: withUnicode,
            data: utf8('unicode path\n'),
            flags: 0,
            extra: unicodePath(withUnicode, 'Ünïcødé.txt'),
        },
        {
            name: staleUnicode,
            data: utf8('stale unicode path\n'),
            flags: 0,
            extra: unicodePath(staleUnicode, 'wrong.txt', 0x12345678),
        },
        // Valid UTF-8 without the flag: read as UTF-8.
        { name: utf8('naïve-utf8.txt'), data: utf8('utf-8, no flag\n'), flags: 0 },
        // The flag set: UTF-8.
        { name: '日本語.txt', data: utf8('flagged utf-8\n') },
    ]);
}

function namesFixture() {
    const nfc = 'é.txt'.normalize('NFC');
    const nfd = 'é.txt'.normalize('NFD');
    const deep = Array.from({ length: 40 }, (_, i) => `d${i}`).join('/') + '/deep.txt';
    const long = `${'x'.repeat(300)}.txt`;
    const names = [
        '../evil.txt',
        '../../etc/passwd',
        'a/../../b',
        'a\\..\\..\\b',
        '/abs.txt',
        '\\abs.txt',
        'C:\\win.txt',
        'C:evil.txt',
        '\\\\server\\share\\x',
        './a',
        'a//b',
        nfc,
        nfd,
        long,
        deep,
        'nul\u0000name.txt',
        'rtl\u202Etxt.exe',
        'CON',
        'aux.txt',
        'same',
        'same/inner.txt',
    ];
    return writeZip(names.map((name) => ({ name, data: utf8(`${name}\n`) })));
}

function macFixture() {
    return writeZip([
        { name: 'photo.jpg', data: PNG, method: 0 },
        { name: '__MACOSX/', data: new Uint8Array(0), externalAttributes: mode(0o40755) },
        { name: '__MACOSX/._photo.jpg', data: utf8('resource fork\n') },
        { name: 'folder/file.txt', data: utf8('file\n') },
        { name: 'folder/._file.txt', data: utf8('apple double\n') },
        // No original beside it: shown.
        { name: 'folder/._orphan', data: utf8('no original\n') },
    ]);
}

function basicFixture() {
    const notes = text('# Notes\n\nThe quick brown fox jumps over the lazy dog.\n'.repeat(40));
    return writeZip([
        { name: 'docs/', externalAttributes: mode(0o40755) },
        { name: 'docs/readme.txt', data: text('Read me. This entry is deflated.') },
        { name: 'docs/notes/todo.md', data: notes },
        { name: 'docs/stored.txt', data: text('This entry is stored.'), method: 0 },
        { name: 'pixel.png', data: PNG, method: 0 },
        { name: 'empty/', externalAttributes: mode(0o40755) },
        // A data descriptor after the data, as streaming writers leave it.
        { name: 'streamed.txt', data: text('Written with a data descriptor.'), descriptor: true },
        { name: 'deflate64.txt', data: DEFLATE64_TEXT, method: 9, packed: deflate(DEFLATE64_TEXT) },
    ]);
}

function nestedFixture() {
    const inner = writeZip([{ name: 'inner.txt', data: text('inside') }]);
    return writeZip([
        { name: 'inner.zip', data: inner, method: 0 },
        { name: 'outer.txt', data: text('outside') },
    ]);
}

function symlinkFixture() {
    return writeZip([
        { name: 'link', data: utf8('/etc/passwd'), method: 0, ...unix(0o120777) },
        { name: 'link/evil', data: utf8('through the link\n') },
    ]);
}

function methodsFixture() {
    const junk = utf8('not really compressed');
    return writeZip([
        { name: 'bzip2.bin', method: 12, packed: junk, size: 100 },
        { name: 'lzma.bin', method: 14, packed: junk, size: 100 },
        { name: 'zstd.bin', method: 93, packed: junk, size: 100 },
        { name: 'ppmd.bin', method: 98, packed: junk, size: 100 },
        { name: 'ok.txt', data: utf8('readable\n') },
    ]);
}

function aesFixture() {
    return writeZip([
        { name: 'secret.txt', data: text('AES-256, AE-2.'), encrypt: { kind: 'aes', version: 2 } },
        {
            name: 'secret-ae1.txt',
            data: text('AES-256, AE-1.'),
            encrypt: { kind: 'aes', version: 1 },
        },
        { name: 'plain.txt', data: utf8('not encrypted\n') },
    ]);
}

function aesFlippedFixture() {
    const zip = writeZip([
        {
            name: 'tampered.txt',
            data: text('Its authentication code is wrong.'),
            encrypt: { kind: 'aes', version: 2 },
        },
    ]);
    // The last byte of the entry's data is the last byte of its 10-byte authentication code.
    const view = new DataView(zip.buffer, zip.byteOffset);
    const nameLength = view.getUint16(26, true);
    const extraLength = view.getUint16(28, true);
    const packed = view.getUint32(18, true);
    zip[30 + nameLength + extraLength + packed - 1]! ^= 0x01;
    return zip;
}

function zipCryptoFixture() {
    return writeZip([
        { name: 'secret.txt', data: text('ZipCrypto.'), encrypt: { kind: 'zipcrypto' } },
        {
            name: 'stored-secret.txt',
            data: text('ZipCrypto, stored.'),
            method: 0,
            encrypt: { kind: 'zipcrypto' },
        },
    ]);
}

function badCrcFixture() {
    const data = text('The checksum in the headers is wrong.');
    return writeZip([{ name: 'bad-crc.txt', data, crc: (crc32(data) ^ 0xdeadbeef) >>> 0 }]);
}

function liesFixture() {
    // Declares 1 KiB, inflates to 100 MiB.
    return writeZip([
        {
            name: 'small.txt',
            size: 1024,
            method: 8,
            packed: deflatedZeros(100 * MiB),
            crc: crc32Zeros(100 * MiB),
        },
    ]);
}

function overlapFixture() {
    // zbsm's idea, plainly: one small deflated kernel that twenty central records all point at,
    // each declaring the 100 MiB it inflates to. 2 GiB declared through 100 KiB of shared data.
    const kernel = deflatedZeros(100 * MiB);
    const specs: Spec[] = [
        {
            name: 'kernel-00.bin',
            method: 8,
            packed: kernel,
            size: 100 * MiB,
            crc: crc32Zeros(100 * MiB),
        },
    ];
    for (let i = 1; i < 20; i++)
        specs.push({
            name: `kernel-${String(i).padStart(2, '0')}.bin`,
            sharesWith: 0,
            size: 100 * MiB,
            crc: crc32Zeros(100 * MiB),
        });
    return writeZip(specs);
}

function localMismatchFixture() {
    return writeZip([
        {
            name: 'shown.txt',
            localName: 'other.txt',
            data: utf8('the local header names another file\n'),
        },
        { name: 'fine.txt', data: utf8('fine\n') },
    ]);
}

function strongFixture() {
    // PKWARE strong encryption of the central directory: the ZIP64 end record is version 2 (its
    // extensible data says how the directory is encrypted) and the directory starts with an
    // archive decryption header after an archive extra data record. HushOS refuses it.
    const extensible = new Bytes();
    extensible.u16(0); // compression method of the directory
    extensible.u64(64); // compressed size
    extensible.u64(64); // original size
    extensible.u16(0x660e); // AES-128
    extensible.u16(128); // bit length
    extensible.u16(1); // flags
    extensible.u16(0x8004); // SHA-1
    extensible.u16(0);
    const archiveExtra = new Bytes();
    archiveExtra.u32(0x08064b50);
    archiveExtra.u32(16);
    archiveExtra.push(fixed(99, 16));
    return writeZip(
        [
            {
                name: 'hidden.txt',
                data: utf8('the list of contents is encrypted\n'),
                flags: 0x41 | 0x2000,
            },
        ],
        { zip64Version2: extensible.done(), beforeDirectory: archiveExtra.done() },
    );
}

// The large ones, written when a test needs them.

function zeros1GiB() {
    return writeZip([
        {
            name: 'zeros.bin',
            method: 8,
            packed: deflatedZeros(GiB),
            size: GiB,
            crc: crc32Zeros(GiB),
        },
    ]);
}

function zip64FiveGiB() {
    const size = 5 * GiB;
    return writeZip(
        [
            {
                name: 'zeros-5g.bin',
                method: 8,
                packed: deflatedZeros(size),
                size,
                crc: crc32Zeros(size),
                zip64: true,
            },
            { name: 'readme.txt', data: text('Beside five gibibytes of zeros.') },
        ],
        { zip64Directory: true },
    );
}

function entries100001() {
    const specs: Spec[] = [];
    for (let i = 0; i < 100_001; i++)
        specs.push({ name: `e/${String(i).padStart(6, '0')}`, method: 0 });
    return writeZip(specs, { zip64Directory: true });
}

/*
 * Exactly 65,535 empty stored entries named "0" to "65534", with no ZIP64 records: the end record's
 * counts are 0xffff, a count like any other, as Python's zipfile writes such an archive (5.6 MB, so
 * written when the tests run).
 */
function entries65535() {
    const specs: Spec[] = [];
    for (let i = 0; i < 65_535; i++) specs.push({ name: String(i), method: 0 });
    return writeZip(specs);
}

function directory65MiB() {
    // 1,100 records, each with a comment of 62,000 bytes: a real central directory of 65.1 MiB.
    const comment = new Uint8Array(62_000).fill(0x20);
    const specs: Spec[] = [];
    for (let i = 0; i < 1_100; i++)
        specs.push({ name: `c/${String(i).padStart(4, '0')}`, method: 0, comment });
    return writeZip(specs);
}

// Round 1 of the review: shapes where two readers could disagree, and the caps on listing.

/*
 * Two end records: the outer one, whose comment reaches the end of the file, names a directory
 * that lists report.txt as stored; inside that comment sits a second directory and end record
 * that list the same bytes as deflated (Fable's differential.zip). HushOS reads the first, on
 * every client: the stored bytes, as they are.
 */
function differentialFixture() {
    const p1 = utf8('PHONE VIEW: the core inflates this entry under a different central record.\n');
    const block1 = concat([
        Uint8Array.of(
            0,
            p1.length & 0xff,
            p1.length >> 8,
            ~p1.length & 0xff,
            (~p1.length >> 8) & 0xff,
        ),
        p1,
    ]);
    let data = new Uint8Array(0);
    for (let r = 6; r < 400; r++) {
        const block2 = new Uint8Array(deflateRawSync(new Uint8Array(r).fill(0x20), { level: 9 }));
        if (r === 5 + block2.length) {
            data = concat([block1, block2]);
            break;
        }
    }
    if (!data.length) throw new Error('No differential block.');
    const inflated = new Uint8Array(inflateRawSync(data));
    const name = utf8('report.txt');
    const header = (method: number, crc: number) => {
        const out = new Bytes();
        out.u32(0x04034b50);
        out.u16(20);
        out.u16(0);
        out.u16(method);
        out.u16(0);
        out.u16(0x5821);
        out.u32(crc);
        out.u32(data.length);
        out.u32(data.length);
        out.u16(name.length);
        out.u16(0);
        out.push(name);
        return out.done();
    };
    const central = (method: number, crc: number) => {
        const out = new Bytes();
        out.u32(0x02014b50);
        out.u16(20);
        out.u16(20);
        out.u16(0);
        out.u16(method);
        out.u16(0);
        out.u16(0x5821);
        out.u32(crc);
        out.u32(data.length);
        out.u32(data.length);
        out.u16(name.length);
        out.u16(0);
        out.u16(0);
        out.u16(0);
        out.u16(0);
        out.u32(0);
        out.u32(0);
        out.push(name);
        return out.done();
    };
    const end = (size: number, offset: number, comment: Uint8Array) => {
        const out = new Bytes();
        out.u32(0x06054b50);
        out.u16(0);
        out.u16(0);
        out.u16(1);
        out.u16(1);
        out.u32(size);
        out.u32(offset);
        out.u16(comment.length);
        out.push(comment);
        return out.done();
    };
    const body = concat([header(0, crc32(data)), data]);
    const cdA = central(0, crc32(data));
    const cdB = central(8, crc32(inflated));
    const posB = body.length + cdA.length + 22;
    const hidden = concat([cdB, end(cdB.length, posB, new Uint8Array(0)), Uint8Array.of(0)]);
    return concat([body, cdA, end(cdA.length, body.length, hidden)]);
}

/* Two entries with one name: each read from its own record. */
function duplicateFixture() {
    return writeZip([
        { name: 'same.txt', data: utf8('first copy\n'), method: 0 },
        { name: 'same.txt', data: utf8('second copy\n'), method: 0 },
        { name: 'other.txt', data: utf8('other\n'), method: 0 },
    ]);
}

/* Extra fields that are not what they say: one overruns the field area, a stray AES field on a plain entry, a one-byte timestamp. */
function oddExtrasFixture() {
    const overrun = concat([field(0x4242, new Uint8Array(2)).subarray(0, 4), utf8('xy')]);
    // The overrunning field claims 40 bytes and has 2.
    overrun[2] = 40;
    return writeZip([
        {
            name: 'overrun.txt',
            data: utf8('alpha\n'),
            method: 0,
            extra: overrun,
            localExtra: new Uint8Array(0),
        },
        {
            name: 'aes-field.txt',
            data: utf8('beta\n'),
            method: 0,
            extra: field(0x9901, Uint8Array.of(2, 0, 0x41, 0x45, 3, 8, 0)),
            localExtra: new Uint8Array(0),
        },
        {
            name: 'stamp.txt',
            data: utf8('gamma\n'),
            method: 0,
            extra: field(0x5455, Uint8Array.of(1)),
            localExtra: new Uint8Array(0),
        },
    ]);
}

/* A name that starts with a byte order mark: kept, so this is not the __MACOSX folder. */
function bomFixture() {
    return writeZip([{ name: '﻿__MACOSX/x.txt', data: utf8('bom\n'), method: 0 }]);
}

/* Local headers that disagree with their records: the data-descriptor flag only in the local header, and a local size that differs. */
function localFlagsFixture() {
    return writeZip([
        {
            name: 'descriptor.txt',
            data: utf8('the local header says a descriptor follows\n'),
            localFlags: 0x808,
        },
        { name: 'size.txt', data: utf8('the local header says another size\n'), localSize: 7 },
        { name: 'fine.txt', data: utf8('fine\n') },
    ]);
}

/* A stored entry whose CRC is wrong: refused when read, on the web as on the phones. */
function storedBadCrcFixture() {
    const data = text('Stored, with the wrong checksum.');
    return writeZip([
        { name: 'stored-bad-crc.txt', data, method: 0, crc: (crc32(data) ^ 0x5a5a5a5a) >>> 0 },
    ]);
}

/* Paths deep enough to cost a listing: 32,768 parts (the longest name a zip holds), 256 parts (listed), 257 (listed flat). */
function deepFixture() {
    return writeZip([
        { name: `${'a/'.repeat(32_767)}z`, data: utf8('x'), method: 0 },
        { name: `${'b/'.repeat(255)}z`, data: utf8('x'), method: 0 },
        { name: `${'c/'.repeat(256)}z`, data: utf8('x'), method: 0 },
    ]);
}

/* An entry that holds less than it declares. */
function shortFixture() {
    const data = utf8('fifty bytes or so, less than the record declares\n');
    return writeZip([{ name: 'short.txt', data, size: data.length + 100 }]);
}

/*
 * A local header whose extra field, as its length declares it, pushes the entry's data past the
 * next entry's header: the directory alone can't see it (stage one), opening the entry does.
 */
function localOverrunFixture() {
    const zip = writeZip([
        { name: 'overruns.txt', data: utf8('aaaa'), method: 0 },
        { name: 'next.txt', data: utf8('next\n'), method: 0 },
    ]);
    // The first local header's extra field length: 36 bytes that are really the next entry.
    zip[28] = 36;
    return zip;
}

/* Two entries either side of 200:1: about 150:1 opens, about 300:1 is refused, on every client. */
function ratioFixture() {
    const pattern = (zeros: number, length: number) => {
        const out = new Uint8Array(length);
        let x = 2463534242;
        for (let at = 0; at < length; at += zeros + 4) {
            for (let i = 0; i < 4 && at + i < length; i++) {
                x ^= x << 13;
                x ^= x >>> 17;
                x ^= x << 5;
                out[at + i] = x & 0xff;
            }
        }
        return out;
    };
    return writeZip([
        { name: 'under.bin', data: pattern(RATIO_UNDER_ZEROS, 8 * MiB) },
        { name: 'over.bin', data: pattern(RATIO_OVER_ZEROS, 8 * MiB) },
    ]);
}
export const RATIO_UNDER_ZEROS = 1400;
export const RATIO_OVER_ZEROS = 2900;

/* An empty ZipCrypto entry beside a real one: the password is tried on the one with bytes. */
function zipCryptoEmptyFixture() {
    return writeZip([
        { name: 'empty.txt', data: new Uint8Array(0), method: 0, encrypt: { kind: 'zipcrypto' } },
        {
            name: 'secret.txt',
            data: text('ZipCrypto, beside an empty entry.'),
            encrypt: { kind: 'zipcrypto' },
        },
    ]);
}

/* A 20 MiB compressible entry: what WebKit's DecompressionStream hands back in one piece. */
function compressibleFixture() {
    const lines = Array.from(
        { length: 20 * 1024 },
        (_, i) => `line ${i % 97}: ${'the quick brown fox '.repeat(48)}`.padEnd(1023, '.') + '\n',
    );
    return writeZip([{ name: 'compressible.txt', data: utf8(lines.join('')) }]);
}

// Round 2 of the review: Fable's shapes (scratchpad make_r2.ts), written by a second, looser writer
// that sets every field by hand, with fixed salts so a rewrite gives the same bytes.

type Raw = {
    /* As text (UTF-8), or as the bytes themselves. */
    name: string | Uint8Array;
    packed: Uint8Array;
    size: number;
    crc: number;
    method: number;
    flags?: number;
    localFlags?: number;
    centralExtra?: Uint8Array;
    localExtra?: Uint8Array;
};

function writeRaw(specs: Raw[], comment = new Uint8Array(0)) {
    const body: Uint8Array[] = [];
    const directory: Uint8Array[] = [];
    let at = 0;
    for (const spec of specs) {
        const name = typeof spec.name === 'string' ? utf8(spec.name) : spec.name;
        const flags = spec.flags ?? 0;
        const localFlags = spec.localFlags ?? flags;
        const centralExtra = spec.centralExtra ?? new Uint8Array(0);
        const localExtra = spec.localExtra ?? centralExtra;
        // A data descriptor in the local header's flags: zeros there, the values after the data.
        const descriptor = (localFlags & 8) !== 0;
        const local = new Bytes();
        local.u32(0x04034b50);
        local.u16(20);
        local.u16(localFlags);
        local.u16(spec.method);
        local.u16(0x6000);
        local.u16(0x5821);
        local.u32(descriptor ? 0 : spec.crc);
        local.u32(descriptor ? 0 : spec.packed.length);
        local.u32(descriptor ? 0 : spec.size);
        local.u16(name.length);
        local.u16(localExtra.length);
        local.push(name);
        local.push(localExtra);
        local.push(spec.packed);
        if (descriptor) {
            local.u32(0x08074b50);
            local.u32(spec.crc);
            local.u32(spec.packed.length);
            local.u32(spec.size);
        }
        const bytes = local.done();
        const central = new Bytes();
        central.u32(0x02014b50);
        central.u16(20);
        central.u16(20);
        central.u16(flags);
        central.u16(spec.method);
        central.u16(0x6000);
        central.u16(0x5821);
        central.u32(spec.crc);
        central.u32(spec.packed.length);
        central.u32(spec.size);
        central.u16(name.length);
        central.u16(centralExtra.length);
        central.u16(0);
        central.u16(0);
        central.u16(0);
        central.u32(0);
        central.u32(at);
        central.push(name);
        central.push(centralExtra);
        directory.push(central.done());
        body.push(bytes);
        at += bytes.length;
    }
    const dir = concat(directory);
    const end = new Bytes();
    end.u32(0x06054b50);
    end.u16(0);
    end.u16(0);
    end.u16(specs.length);
    end.u16(specs.length);
    end.u32(dir.length);
    end.u32(at);
    end.u16(comment.length);
    return concat([...body, dir, end.done(), comment]);
}

// Round 3: Fable's shapes (scratchpad make_r3.ts), and two passwords in one archive.

/* An end record's signature, then 20 zeros: the shape a reader scanning for it finds. */
const signature = (value: number) => {
    const out = new Bytes();
    out.u32(value);
    out.push(new Uint8Array(20));
    return out.done();
};

/*
 * An end record planted in an entry's name. zip.js reads each entry from a one-entry archive the
 * worker writes from its record (zip-archive.ts): the planted record's comment reaches that
 * archive's end, and its directory's offset and size point at the record itself, so a reader
 * that scans for the end finds two. Both entries open, on every client.
 */
function nameEndRecordFixture() {
    const packed = FOX_PACKED();
    const prefix = utf8('planted-');
    const suffix = utf8('.txt');
    const nameLength = prefix.length + 22 + suffix.length;
    // Where the worker's one-entry archive puts its directory: header, name, data, then its gap.
    const span = 30 + nameLength + packed.length + 65_557 + 64;
    const planted = new Bytes();
    planted.u32(0x06054b50);
    planted.u16(0);
    planted.u16(0);
    planted.u16(1);
    planted.u16(1);
    planted.u32(46 + prefix.length);
    planted.u32(span);
    planted.u16(suffix.length + 20 + 22);
    return writeRaw([
        {
            name: concat([prefix, planted.done(), suffix]),
            packed,
            size: FOX.length,
            crc: crc32(FOX),
            method: 8,
        },
        { name: 'plain.txt', packed, size: FOX.length, crc: crc32(FOX), method: 8 },
    ]);
}

/* The directory's signatures elsewhere: in a local extra field, in names, in the archive's comment. */
function signaturesFixture() {
    const packed = FOX_PACKED();
    const entry = (name: string | Uint8Array, localExtra?: Uint8Array): Raw => ({
        name,
        packed,
        size: FOX.length,
        crc: crc32(FOX),
        method: 8,
        centralExtra: new Uint8Array(0),
        localExtra,
    });
    return writeRaw(
        [
            entry(
                'extra.txt',
                field(
                    0x4242,
                    concat([signature(0x06054b50), signature(0x07064b50), signature(0x06064b50)]),
                ),
            ),
            entry(
                concat([
                    utf8('locator-'),
                    signature(0x07064b50),
                    signature(0x06064b50),
                    utf8('.txt'),
                ]),
            ),
            entry(
                concat([
                    utf8('central-'),
                    signature(0x02014b50),
                    signature(0x04034b50),
                    utf8('.txt'),
                ]),
            ),
        ],
        concat([
            utf8('a comment holding '),
            signature(0x06054b50).subarray(0, 4),
            utf8(' and more'),
        ]),
    );
}

/* The second password of `twoPasswordsFixture`. */
export const SECOND_PASSWORD = 'second password';

/*
 * Two entries locked with two passwords: an unlock aimed at the second one with its own password
 * opens; the same password tried from the smallest entry, the first, is wrong.
 */
function twoPasswordsFixture() {
    const first = aesAt(FOX, 3, 601);
    const second = aesAt(concat([FOX, FOX]), 3, 602, SECOND_PASSWORD);
    const locked = (name: string, bytes: Uint8Array, size: number): Raw => ({
        name,
        packed: bytes,
        size,
        crc: 0,
        method: 99,
        flags: 1,
        centralExtra: aesFieldAt(2, 3, 0),
    });
    return writeRaw([
        locked('first.txt', first.bytes, FOX.length),
        locked('second.txt', second.bytes, FOX.length * 2),
    ]);
}

/*
 * One locked entry that declares 256 MiB of zeros in about 256 KB, past the declared ratio: an
 * unlock never inflates it to probe the password (a 16 MiB stream could declare gigabytes), and
 * reads only its password check.
 */
function lockedRatioFixture() {
    const size = 256 * MiB;
    const encrypted = aesAt(deflatedZeros(size), 3, 701);
    return writeRaw([
        {
            name: 'zeros.bin',
            packed: encrypted.bytes,
            size,
            crc: 0,
            method: 99,
            flags: 1,
            centralExtra: aesFieldAt(2, 3, 8),
        },
    ]);
}

/*
 * AES entries that are all empty: none has bytes, but each carries its keyed authentication code,
 * so the right password opens the archive and a wrong one doesn't.
 */
function aesEmptyFixture() {
    const locked = (name: string, version: 1 | 2, seed: number): Raw => ({
        name,
        packed: aesAt(new Uint8Array(0), 3, seed).bytes,
        size: 0,
        crc: 0,
        method: 99,
        flags: 1,
        centralExtra: aesFieldAt(version, 3, 0),
    });
    return writeRaw([locked('empty-ae2.txt', 2, 801), locked('empty-ae1.txt', 1, 802)]);
}

/*
 * One ZipCrypto entry an unlock can't prove: 2 MiB of zeros in about 2 KB, past the declared
 * ratio, so a password is tried on its one check byte alone. UNPROVEN_PASSWORD is a wrong
 * password that byte passes (1 in 256 do): the unlock holds it, and the download that then
 * reads damage lets it go and asks again (`password-unproven`).
 */
const UNPROVEN_DATA = () => new Uint8Array(2 * MiB);
function unprovenFixture() {
    return writeZip([
        { name: 'zeros.bin', data: UNPROVEN_DATA(), method: 8, encrypt: { kind: 'zipcrypto' } },
    ]);
}

/*
 * The right password on a locked entry that can't prove it: 2 MiB of zeros past the declared
 * ratio (an unlock reads its check byte alone), with a CRC that doesn't match. Its first download
 * lets the password go (`password-unproven`); typed again, the same password is kept and the next
 * download says the damage (`crc`), rather than asking again without end.
 */
function unprovableDamagedFixture() {
    const data = UNPROVEN_DATA();
    return writeZip([
        {
            name: 'zeros.bin',
            data,
            method: 8,
            // The top byte kept: it is the check byte, which the right password passes.
            crc: (crc32(data) ^ 0x00a5a5a5) >>> 0,
            encrypt: { kind: 'zipcrypto' },
        },
    ]);
}

/*
 * Locked entries that are all empty ZipCrypto ones, beside a plain one: their one check byte is
 * all an unlock can try, so it does, and the password is held unproven.
 */
function zipCryptoEmptyOnlyFixture() {
    return writeZip([
        { name: 'readme.txt', data: text('Plain, beside empty locked entries.') },
        { name: 'empty.txt', data: new Uint8Array(0), method: 0, encrypt: { kind: 'zipcrypto' } },
        { name: 'empty-2.txt', data: new Uint8Array(0), encrypt: { kind: 'zipcrypto' } },
    ]);
}

/*
 * A password past ASCII, a 4-byte character in it: its UTF-8 bytes key both ciphers, as Info-ZIP's
 * `zip -P` and 7-Zip write them (never a string's UTF-16 code units, under which "café" opened
 * only as "cafÃ©").
 */
export const NON_ASCII_PASSWORD = 'café 🔑';
function nonAsciiPasswordFixture() {
    return writeZip([
        {
            name: 'zipcrypto.txt',
            data: text('ZipCrypto, under a password past ASCII.'),
            encrypt: { kind: 'zipcrypto', password: NON_ASCII_PASSWORD },
        },
        {
            name: 'aes.txt',
            data: text('AES-256, under a password past ASCII.'),
            encrypt: { kind: 'aes', version: 1, password: NON_ASCII_PASSWORD },
        },
    ]);
}

/*
 * Data descriptors at each of their four widths, each entry right after the last's: 12 bytes (no
 * signature), 16 (signed), 20 (ZIP64 sizes, no signature) and 24 (both). All fit exactly.
 */
function descriptorsFixture() {
    const at = (name: string, signature: boolean, zip64: boolean) => ({
        name,
        data: text(
            `A data descriptor of ${(signature ? 4 : 0) + (zip64 ? 20 : 12)} bytes after it.`,
        ),
        descriptor: true,
        descriptorSignature: signature,
        zip64,
    });
    return writeZip([
        at('twelve.txt', false, false),
        at('sixteen.txt', true, false),
        at('twenty.txt', false, true),
        at('twenty-four.txt', true, true),
    ]);
}

/*
 * ZIP64 entries whose local headers promise 8-byte descriptor sizes, followed by descriptors of
 * 4-byte sizes, and the next entry right after: the descriptor each header promises runs 8 bytes
 * into the next entry. Signed and unsigned.
 */
function descriptorOverlapFixture() {
    const short = (name: string, signature: boolean) => ({
        name,
        data: text('Its descriptor is shorter than its local header promises.'),
        descriptor: true,
        descriptorSignature: signature,
        descriptorWide: false,
        zip64: true,
    });
    return writeZip([
        short('signed.bin', true),
        { name: 'after-signed.txt', data: text('Right after a signed descriptor.') },
        short('unsigned.bin', false),
        { name: 'after-unsigned.txt', data: text('Right after an unsigned descriptor.') },
    ]);
}

/*
 * `data` with 4 bytes appended so its CRC-32 is `target`. The CRC is affine in the appended bits,
 * so the 4 bytes solve 32 linear equations over GF(2).
 */
function forceCrc(data: Uint8Array, target: number) {
    const tail = (bytes: number) =>
        crc32(
            concat([
                data,
                Uint8Array.of(
                    bytes & 0xff,
                    (bytes >>> 8) & 0xff,
                    (bytes >>> 16) & 0xff,
                    bytes >>> 24,
                ),
            ]),
        );
    const base = tail(0);
    // Each appended bit's effect on the CRC, then elimination for the bits that make `target`.
    const rows = Array.from({ length: 32 }, (_, bit) => ({
        effect: (tail(2 ** bit) ^ base) >>> 0,
        bits: (2 ** bit) >>> 0,
    }));
    let want = (target ^ base) >>> 0;
    let chosen = 0;
    for (let bit = 31; bit >= 0; bit--) {
        const mask = (2 ** bit) >>> 0;
        const pivot = rows.findIndex((row) => (row.effect & mask) !== 0);
        if (pivot < 0) continue;
        const [row] = rows.splice(pivot, 1);
        for (const other of rows)
            if ((other.effect & mask) !== 0) {
                other.effect = (other.effect ^ row!.effect) >>> 0;
                other.bits = (other.bits ^ row!.bits) >>> 0;
            }
        if ((want & mask) !== 0) {
            want = (want ^ row!.effect) >>> 0;
            chosen = (chosen ^ row!.bits) >>> 0;
        }
    }
    const out = concat([
        data,
        Uint8Array.of(chosen & 0xff, (chosen >>> 8) & 0xff, (chosen >>> 16) & 0xff, chosen >>> 24),
    ]);
    if (crc32(out) !== target >>> 0) throw new Error('The CRC could not be forced.');
    return out;
}

/*
 * A data descriptor without its signature, whose CRC is the signature's own bytes (0x08074b50),
 * and the next entry right after it: read as signed it would need 4 bytes more and overlap the
 * next entry; its CRC and size say it has no signature, and it fits.
 */
function descriptorCrcFixture() {
    return writeZip([
        {
            name: 'crc-is-signature.txt',
            data: forceCrc(utf8('Its CRC is the descriptor signature: '), 0x08074b50),
            method: 0,
            descriptor: true,
            descriptorSignature: false,
        },
        { name: 'next.txt', data: text('Right after it.') },
    ]);
}

/* A plain file named __MACOSX at the top: anyone's file, shown; what is under a folder of that name stays hidden. */
function macosxNameFixture() {
    return writeZip([
        { name: '__MACOSX', data: utf8('a file, not the resource folder\n'), method: 0 },
        { name: 'note.txt', data: utf8('note\n') },
        { name: '__MACOSX/._note.txt', data: utf8('resource fork\n') },
        // Deeper than the 256 parts listed as folders: still a Mac resource entry, hidden, never flat at the top.
        { name: `__MACOSX/${'d/'.repeat(300)}._deep.txt`, data: utf8('resource fork\n') },
    ]);
}

/* The first of "wrong 0", "wrong 1", … whose decrypted check byte is `unprovenFixture`'s. */
export const UNPROVEN_PASSWORD = (() => {
    const check = (crc32(UNPROVEN_DATA()) >>> 24) & 0xff;
    const header = zipCryptoEncrypt(new Uint8Array(0), PASSWORD, check, fixed(11, 12));
    for (let n = 0; ; n++) {
        const candidate = `wrong ${n}`;
        const keys = [0x12345678, 0x23456789, 0x34567890];
        const crcByte = (crc: number, byte: number) =>
            (TABLE[(crc ^ byte) & 0xff]! ^ (crc >>> 8)) >>> 0;
        const update = (byte: number) => {
            keys[0] = crcByte(keys[0]!, byte);
            keys[1] = (Math.imul((keys[1]! + (keys[0]! & 0xff)) >>> 0, 134775813) + 1) >>> 0;
            keys[2] = crcByte(keys[2]!, keys[1]! >>> 24);
        };
        for (const byte of utf8(candidate)) update(byte);
        let last = 0;
        for (const byte of header) {
            const temp = (keys[2]! | 2) >>> 0;
            last = byte ^ ((Math.imul(temp, temp ^ 1) >>> 8) & 0xff);
            update(last);
        }
        if (last === check) return candidate;
    }
})();

/* WinZip AES at any strength, the salt fixed by `seed`. */
function aesAt(data: Uint8Array, strength: 1 | 2 | 3, seed: number, password = PASSWORD) {
    const keyLength = [16, 24, 32][strength - 1]!;
    const salt = fixed(seed, [8, 12, 16][strength - 1]!);
    const derived = pbkdf2Sync(password, salt, 1000, keyLength * 2 + 2, 'sha1');
    const cipher = createCipheriv(
        `aes-${keyLength * 8}-ecb`,
        derived.subarray(0, keyLength),
        null,
    ).setAutoPadding(false);
    const out = new Uint8Array(data.length);
    const counter = new Uint8Array(16);
    for (let at = 0, block = 1; at < data.length; at += 16, block++) {
        let value = block;
        for (let i = 0; i < 8; i++) {
            counter[i] = value % 256;
            value = Math.floor(value / 256);
        }
        const stream = cipher.update(counter);
        for (let i = 0; i < 16 && at + i < data.length; i++)
            out[at + i] = data[at + i]! ^ stream[i]!;
    }
    const mac = createHmac('sha1', derived.subarray(keyLength, keyLength * 2))
        .update(out)
        .digest()
        .subarray(0, 10);
    return {
        bytes: concat([salt, derived.subarray(keyLength * 2), out, mac]),
        dataAt: salt.length + 2,
    };
}

function aesFieldAt(version: number, strength: number, method: number) {
    return field(
        0x9901,
        Uint8Array.of(version, 0, 0x41, 0x45, strength, method & 0xff, method >> 8),
    );
}

const FOX = utf8('The quick brown fox jumps over the lazy dog. '.repeat(40) + '\n');
const FOX_PACKED = () => new Uint8Array(deflateRawSync(FOX, { level: 9 }));

/* Bytes after a deflate stream's end, inside the entry's declared size: refused on every client. */
function trailingFixture() {
    return writeRaw([
        {
            name: 'trailing.txt',
            packed: concat([FOX_PACKED(), utf8('JUNK AFTER THE END')]),
            size: FOX.length,
            crc: crc32(FOX),
            method: 8,
        },
    ]);
}

/* A deflate stream cut before its final block. */
function truncatedFixture() {
    const p = utf8('cut before the end of the stream\n');
    const block = Uint8Array.of(
        0,
        p.length & 0xff,
        p.length >> 8,
        ~p.length & 0xff,
        (~p.length >> 8) & 0xff,
    );
    return writeRaw([
        {
            name: 'truncated.txt',
            packed: concat([block, p]),
            size: p.length,
            crc: crc32(p),
            method: 8,
        },
    ]);
}

/* The UTF-8 flag only in the local header, and only in the central record: both refused. */
function utf8FlagFixture() {
    const packed = FOX_PACKED();
    return writeRaw([
        {
            name: 'local-only.txt',
            packed,
            size: FOX.length,
            crc: crc32(FOX),
            method: 8,
            flags: 0,
            localFlags: 0x800,
        },
        {
            name: 'central-only.txt',
            packed,
            size: FOX.length,
            crc: crc32(FOX),
            method: 8,
            flags: 0x800,
            localFlags: 0,
        },
        { name: 'both.txt', packed, size: FOX.length, crc: crc32(FOX), method: 8, flags: 0x800 },
    ]);
}

/* 12 MiB of zeros, then 1 MiB of noise: about 12:1 in all, 1,000:1 at the start. Opens: only the declared ratio counts. */
function frontLoadedFixture() {
    const data = new Uint8Array(13 * MiB);
    data.set(fixed(4242, MiB), 12 * MiB);
    return writeRaw([
        {
            name: 'front-loaded.bin',
            packed: new Uint8Array(deflateRawSync(data, { level: 9 })),
            size: data.length,
            crc: crc32(data),
            method: 8,
        },
    ]);
}

/* Stored data that ends in an end record whose comment reaches the end of a one-entry archive: opens as the stored bytes it is. */
function ambiguousFixture() {
    const name = 'ambiguous.bin';
    const tail = 46 + name.length + 22;
    const body = utf8('ordinary bytes before a planted end record ');
    const span = 30 + name.length + body.length + 22;
    const fake = new Bytes();
    fake.u32(0x06054b50);
    fake.u16(0);
    fake.u16(0);
    fake.u16(1);
    fake.u16(1);
    fake.u32(46 + name.length);
    fake.u32(span);
    fake.u16(tail);
    const data = concat([body, fake.done()]);
    return writeRaw([{ name, packed: data, size: data.length, crc: crc32(data), method: 0 }]);
}

/*
 * A locked entry too short for its 12-byte header, smallest so an unlock tries it first: damaged,
 * on every client, never a wrong password, so the unlock goes on to the whole entry after it.
 */
function lockedShortFixture() {
    const whole = zipCryptoEncrypt(FOX, PASSWORD, crc32(FOX) >>> 24, fixed(311, 12));
    const locked = (name: string, packed: Uint8Array): Raw => ({
        name,
        packed,
        size: FOX.length,
        crc: crc32(FOX),
        method: 0,
        flags: 1,
    });
    return writeRaw([locked('short.txt', whole.slice(0, 11)), locked('fox.txt', whole)]);
}

/* ZipCrypto with a data descriptor's check byte (from the time) and stored; AES at every strength, AE-1 and AE-2, stored and deflated. */
function ciphersFixture() {
    const packed = FOX_PACKED();
    const specs: Raw[] = [
        {
            name: 'zc-descriptor.txt',
            packed: zipCryptoEncrypt(packed, PASSWORD, 0x60, fixed(301, 12)),
            size: FOX.length,
            crc: crc32(FOX),
            method: 8,
            flags: 9,
            localFlags: 9,
        },
        {
            name: 'zc-stored.txt',
            packed: zipCryptoEncrypt(FOX, PASSWORD, crc32(FOX) >>> 24, fixed(302, 12)),
            size: FOX.length,
            crc: crc32(FOX),
            method: 0,
            flags: 1,
        },
    ];
    let seed = 400;
    for (const strength of [1, 2, 3] as const)
        for (const version of [1, 2])
            for (const method of [0, 8]) {
                const encrypted = aesAt(method ? packed : FOX, strength, seed++);
                specs.push({
                    name: `aes${strength}-ae${version}-m${method}.txt`,
                    packed: encrypted.bytes,
                    size: FOX.length,
                    crc: version === 1 ? crc32(FOX) : 0,
                    method: 99,
                    flags: 1,
                    centralExtra: aesFieldAt(version, strength, method),
                });
            }
    return writeRaw(specs);
}

/* AES gone wrong: a flipped byte (deflated and stored), AE-1 with a wrong CRC, another password, no AES field in the local header or one unlike the central. */
function aesTamperedFixture() {
    const flippedDeflated = aesAt(FOX_PACKED(), 3, 501);
    flippedDeflated.bytes[flippedDeflated.dataAt + 5]! ^= 1;
    const flippedStored = aesAt(FOX, 3, 502);
    flippedStored.bytes[flippedStored.dataAt + 5]! ^= 1;
    const ok = aesAt(FOX, 3, 503);
    const entry = (name: string, packed: Uint8Array, extra: Partial<Raw> = {}): Raw => ({
        name,
        packed,
        size: FOX.length,
        crc: 0,
        method: 99,
        flags: 1,
        centralExtra: aesFieldAt(2, 3, 0),
        ...extra,
    });
    return writeRaw([
        // An unlock tries the two tampered ones first (smallest, then first listed) and must go past
        // them to ok.txt, the third and the last it may try.
        entry('flipped-deflated.txt', flippedDeflated.bytes, { centralExtra: aesFieldAt(2, 3, 8) }),
        entry('flipped-stored.txt', flippedStored.bytes),
        entry('ok.txt', ok.bytes),
        entry('ae1-bad-crc.txt', aesAt(FOX, 3, 504).bytes, {
            crc: 0x12345678,
            centralExtra: aesFieldAt(1, 3, 0),
        }),
        entry('other-password.txt', aesAt(FOX, 3, 505, 'another password').bytes),
        entry('local-no-aes-field.txt', ok.bytes, { localExtra: new Uint8Array(0) }),
        // A local AES field that names another real method, key strength or AE version than the
        // central one: each describes another entry.
        entry('local-aes-method.txt', ok.bytes, { localExtra: aesFieldAt(2, 3, 8) }),
        entry('local-aes-strength.txt', ok.bytes, { localExtra: aesFieldAt(2, 1, 0) }),
        entry('local-aes-version.txt', ok.bytes, { localExtra: aesFieldAt(1, 3, 0) }),
    ]);
}

/* Sizes that disagree with the data: stored longer and shorter, an empty deflated entry, deflated one byte more and one less. */
function sizesFixture() {
    const packed = FOX_PACKED();
    return writeRaw([
        {
            name: 'stored-longer.txt',
            packed: FOX,
            size: FOX.length - 10,
            crc: crc32(FOX.subarray(0, FOX.length - 10)),
            method: 0,
        },
        {
            name: 'stored-shorter.txt',
            packed: FOX,
            size: FOX.length + 10,
            crc: crc32(FOX),
            method: 0,
        },
        { name: 'empty-deflated.txt', packed: Uint8Array.of(3, 0), size: 0, crc: 0, method: 8 },
        { name: 'one-more.txt', packed, size: FOX.length + 1, crc: crc32(FOX), method: 8 },
        {
            name: 'one-less.txt',
            packed,
            size: FOX.length - 1,
            crc: crc32(FOX.subarray(0, FOX.length - 1)),
            method: 8,
        },
    ]);
}

/*
 * 50,000 entries of 42 parts, each under a folder of its own (`<n>/a/a/…/f`): 2,050,000 folders
 * in a 6.6 MiB directory, past the 2,000,000 a listing makes, so it is refused on every client.
 */
function folders2MFixture() {
    const specs: Spec[] = [];
    for (let i = 0; i < 50_000; i++)
        specs.push({ name: `${i.toString(16)}/${'a/'.repeat(40)}f`, data: utf8('x'), method: 0 });
    return writeZip(specs);
}

/* 1,000 entries of 256 parts, 256,000 in all: every one listed in its folder, none flat. */
function wideFixture() {
    const specs: Spec[] = [];
    for (let i = 0; i < 1_000; i++)
        specs.push({
            name: `${Array.from({ length: 255 }, (_, d) => `p${d}`).join('/')}/f${i}`,
            data: utf8('x'),
            method: 0,
        });
    return writeZip(specs);
}

// Extraction (feature (d)): the tree recreated, and every path, link and bomb rule of section 3.

/* Unicode names, empty folders, folders named twice, case twins, a nested archive, file and folder clashes. */
function extractTreeFixture() {
    const inner = writeZip([{ name: 'inner.txt', data: text('inside the nested archive') }]);
    const dir = (name: string) => ({ name, externalAttributes: mode(0o40755) });
    return writeZip([
        dir('Photos/'),
        { name: 'Photos/beach.txt', data: text('beach') },
        // The same folder spelled in another case: one folder, the first spelling kept.
        { name: 'photos/sunset.txt', data: text('sunset') },
        { name: 'Readme.txt', data: text('readme, first') },
        // A file whose name differs only in case: the next number.
        { name: 'README.TXT', data: text('readme, second') },
        { name: 'Ελληνικά/σημειώσεις.txt', data: text('greek') },
        // Empty folders, two levels.
        dir('日本/空/'),
        { name: '🙂.txt', data: text('emoji') },
        { name: 'empty-file.txt', data: new Uint8Array(0), method: 0 },
        { name: 'stored.txt', data: text('stored, not deflated'), method: 0 },
        // An archive inside stays a file, never opened.
        { name: 'inner.zip', data: inner, method: 0 },
        // A file and a folder of the same name: the folder keeps it.
        { name: 'notes', data: text('a file called notes') },
        { name: 'notes/today.txt', data: text('today') },
        { name: 'trailing. ', data: text('trailing dot and space') },
        { name: 'note:1.txt', data: text('a colon, not a drive') },
        // A folder by its MS-DOS attribute alone (made on Windows, no trailing slash).
        { name: 'dosdir', versionMadeBy: 20, externalAttributes: 0x10, method: 0 },
        // A file before the folder entry that holds it.
        { name: 'later/deep/file.txt', data: text('before its folder') },
        dir('later/'),
    ]);
}

/* Every path rule: refusals, separators, device names, invisible characters, edges, NFC twins, length, depth. */
function extractPathsFixture() {
    const long = `${'x'.repeat(300)}.txt`;
    const names = [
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
        long,
        `${Array.from({ length: 32 }, (_, i) => `p${i}`).join('/')}/deep.txt`,
        `${Array.from({ length: 31 }, (_, i) => `q${i}`).join('/')}/ok.txt`,
        'question?.txt',
        long,
    ];
    return writeZip(names.map((name) => ({ name, data: text(name) })));
}

/* Links and special files are left out and named; a later entry "through" a link is an ordinary path. */
function extractLinksFixture() {
    return writeZip([
        { name: 'link', data: utf8('/etc/passwd'), method: 0, ...unix(0o120777) },
        { name: 'link/evil.txt', data: text('through the link'), ...unix(0o100644) },
        { name: 'dirlink/', data: utf8('/etc'), method: 0, ...unix(0o120755) },
        { name: 'fifo', method: 0, ...unix(0o010644) },
        { name: 'chardev', method: 0, ...unix(0o020644) },
        { name: 'blockdev', method: 0, ...unix(0o060644) },
        { name: 'socket', method: 0, ...unix(0o140755) },
        { name: 'regular.txt', data: text('regular'), ...unix(0o100644) },
        { name: 'run.sh', data: text('#!/bin/sh\necho hi'), ...unix(0o100755) },
        // Permissions and setuid are ignored: a file.
        { name: 'setuid', data: text('setuid bit'), ...unix(0o104755) },
    ]);
}

/* A good file first, so it uploads, then a folder and a file whose CRC is wrong: the run fails after making something. */
function extractLateCrcFixture() {
    const bad = text('Its checksum is wrong.');
    return writeZip([
        {
            name: 'first.txt',
            data: text('The first file, extracted before the failure.'.repeat(400)),
        },
        { name: 'later/', externalAttributes: mode(0o40755) },
        { name: 'later/bad.txt', data: bad, crc: (crc32(bad) ^ 0x1badb002) >>> 0 },
    ]);
}

/* 400 files, each 26 folders deep under a folder of its own: 10,400 folders from 400 entries, past 10,000. */
function extractFoldersFixture() {
    const levels = Array.from({ length: 25 }, (_, i) => `l${i}`).join('/');
    return writeZip(
        Array.from({ length: 400 }, (_, i) => ({
            name: `${i}/${levels}/f.txt`,
            data: i === 0 ? text('first') : utf8('x'),
            method: 0,
        })),
    );
}

/* Names that start with dots: kept as they are, `..hidden` and `...` too (never `.` or `..`). */
function extractDotfilesFixture() {
    return writeZip([
        { name: '.gitignore', data: text('node_modules/') },
        { name: '.git/config', data: text('[core]') },
        { name: '..hidden', data: text('two dots') },
        { name: '...', data: text('three dots') },
        { name: 'a/.env', data: text('KEY=value') },
    ]);
}

/*
 * The right password on the file kept, another on a smaller Mac resource entry beside it: the
 * password is tried on the kept file first, so the entry left out never makes it look wrong.
 */
function extractMacPasswordFixture() {
    return writeZip([
        {
            name: '__MACOSX/._secret.txt',
            data: utf8('apple double'),
            method: 0,
            encrypt: { kind: 'aes', version: 2, password: 'another password' },
        },
        {
            name: 'secret.txt',
            data: text('The file kept, under the right password. '.repeat(20)),
            encrypt: { kind: 'aes', version: 2 },
        },
    ]);
}

// The large ones.

/* 10,001 empty entries: one past the extraction's count. */
function extractEntriesFixture() {
    const specs: Spec[] = [];
    for (let i = 0; i < 10_001; i++)
        specs.push({ name: `e/${String(i).padStart(5, '0')}`, method: 0 });
    return writeZip(specs);
}

/* 17 entries of 256 MiB of zeros: 4.25 GiB together, past the total. */
function extractTotalFixture() {
    const packed = deflatedZeros(256 * MiB);
    const crc = crc32Zeros(256 * MiB);
    return writeZip(
        Array.from({ length: 17 }, (_, i) => ({
            name: `z/${String(i).padStart(2, '0')}.bin`,
            method: 8,
            packed,
            size: 256 * MiB,
            crc,
        })),
    );
}

/*
 * One file of 300 MiB, past what an extraction holds whole (256 MiB), so it streams: 4 KiB that look
 * like nothing, over and over, the canary and the MiB's own number at the head of each MiB, deflated
 * a MiB at a time to about 4 MiB (some 70:1, under 200:1).
 * Written when the test runs, never committed. `streamedFile` is what extracting it must make.
 */
const STREAMED_MIB = 300;
/*
 * MiB `n` of the streamed file: the canary at its head, then `n` (four bytes, big-endian), so a part
 * sent twice, dropped or out of order changes the file's SHA-256; the rest 4 KiB that look like
 * nothing, over and over.
 */
function streamedBlock(n: number) {
    const block = new Uint8Array(MiB);
    const seed = fixed(77, 4096);
    for (let at = 0; at < MiB; at += seed.length) block.set(seed, at);
    // The canary at the head of every MiB: the plaintext checks look for it in what was streamed too.
    const canary = utf8(CANARY);
    block.set(canary, 0);
    new DataView(block.buffer).setUint32(canary.length, n, false);
    return block;
}
let streamedDigest: string | null = null;
export function streamedFile() {
    if (!streamedDigest) {
        const hash = createHash('sha256');
        for (let i = 0; i < STREAMED_MIB; i++) hash.update(streamedBlock(i));
        streamedDigest = hash.digest('hex');
    }
    return { path: 'big/stream.bin', size: STREAMED_MIB * MiB, sha256: streamedDigest };
}
function extractStreamFixture() {
    const pieces: Uint8Array[] = [];
    let crc = 0;
    for (let i = 0; i < STREAMED_MIB; i++) {
        const block = streamedBlock(i);
        pieces.push(
            new Uint8Array(
                deflateRawSync(block, { level: 9, finishFlush: constants.Z_FULL_FLUSH }),
            ),
        );
        crc = crc32(block, crc);
    }
    // A final fixed-Huffman block holding only its end, as deflatedZeros ends.
    pieces.push(Uint8Array.from([0x03, 0x00]));
    const packed = new Uint8Array(pieces.reduce((total, piece) => total + piece.length, 0));
    let at = 0;
    for (const piece of pieces) {
        packed.set(piece, at);
        at += piece.length;
    }
    return writeZip([
        {
            name: 'big/stream.bin',
            method: 8,
            packed,
            size: STREAMED_MIB * MiB,
            crc,
            plain: { size: STREAMED_MIB * MiB, sha256: streamedFile().sha256 },
        },
        { name: 'small.txt', data: text('Beside a file too large to hold.') },
    ]);
}

/*
 * Nine entries declaring 250 MiB each (2.2 GiB) through 1.4 MB of bytes each, under 200:1: within
 * every cap, past a new account's 2 GiB, so the room check refuses it before anything is made. The
 * bytes are never inflated (they aren't a real deflate stream).
 */
function extractRoomyFixture() {
    return writeZip(
        Array.from({ length: 9 }, (_, i) => ({
            name: `big/${i}.bin`,
            method: 8,
            packed: fixed(900 + i, 1_400_000),
            size: 250 * MiB,
            crc: 0,
        })),
    );
}

/*
 * What extracting each fixture makes, on the web (apps/web/src/lib/extract/fixtures.test.ts) and in
 * the core (crates/hushos-core/src/tools/extract/tests.rs). `ok`: the folders and files made inside
 * the new folder, each file from the entry at its place in the fixture's last writeZip (its bytes
 * hashed from what this script wrote), and what is left out with its reason. Anything else is the
 * run's refusal code, before anything is made or while inflating. `password`: extracted with
 * PASSWORD; `withoutPassword` and `wrongPassword` what the run says without it and with another.
 */
export type ExtractCase =
    | {
          outcome: 'ok';
          password?: true;
          withoutPassword?: string;
          wrongPassword?: string;
          folders: string[];
          files: [path: string, from: number][];
          left?: [path: string, reason: string][];
          mac?: number;
          depth: number;
      }
    | { outcome: string; password?: true };

const unsafe = (path: string): [string, string] => [path, 'unsafe-path'];

export const EXTRACTS: Record<string, ExtractCase> = {
    'basic.zip': {
        outcome: 'ok',
        folders: ['docs', 'docs/notes', 'empty'],
        files: [
            ['docs/readme.txt', 1],
            ['docs/notes/todo.md', 2],
            ['docs/stored.txt', 3],
            ['pixel.png', 4],
            ['streamed.txt', 6],
            ['deflate64.txt', 7],
        ],
        depth: 3,
    },
    'names.zip': {
        outcome: 'ok',
        folders: ['a', 'same'],
        files: [
            ['a (2)', 9],
            ['a/b', 10],
            ['é.txt', 11],
            ['é (2).txt', 12],
            [`${'x'.repeat(251)}.txt`, 13],
            ['nul_name.txt', 15],
            ['rtl_txt.exe', 16],
            ['_CON', 17],
            ['_aux.txt', 18],
            ['same (2)', 19],
            ['same/inner.txt', 20],
        ],
        left: [
            unsafe('../evil.txt'),
            unsafe('../../etc/passwd'),
            unsafe('a/../../b'),
            unsafe('a\\..\\..\\b'),
            unsafe('/abs.txt'),
            unsafe('\\abs.txt'),
            unsafe('C:\\win.txt'),
            unsafe('C:evil.txt'),
            unsafe('\\\\server\\share\\x'),
            [`${Array.from({ length: 40 }, (_, i) => `d${i}`).join('/')}/deep.txt`, 'too-deep'],
        ],
        depth: 2,
    },
    'cp437.zip': {
        outcome: 'ok',
        folders: [],
        files: [
            ['café-ö.txt', 0],
            ['Ünïcødé.txt', 1],
            ['oldé.txt', 2],
            ['naïve-utf8.txt', 3],
            ['日本語.txt', 4],
        ],
        depth: 1,
    },
    'mac.zip': {
        outcome: 'ok',
        folders: ['folder'],
        files: [
            ['photo.jpg', 0],
            ['folder/file.txt', 3],
            // No original beside it: kept, its leading dot with it.
            ['folder/._orphan', 5],
        ],
        mac: 2,
        depth: 2,
    },
    'nested.zip': {
        outcome: 'ok',
        folders: [],
        files: [
            ['inner.zip', 0],
            ['outer.txt', 1],
        ],
        depth: 1,
    },
    'symlink.zip': {
        outcome: 'ok',
        folders: ['link'],
        files: [['link/evil', 1]],
        left: [['link', 'link']],
        depth: 2,
    },
    'duplicate.zip': {
        outcome: 'ok',
        folders: [],
        files: [
            ['same.txt', 0],
            ['same (2).txt', 1],
            ['other.txt', 2],
        ],
        depth: 1,
    },
    'aes.zip': {
        outcome: 'ok',
        password: true,
        withoutPassword: 'password',
        wrongPassword: 'wrong-password',
        folders: [],
        files: [
            ['secret.txt', 0],
            ['secret-ae1.txt', 1],
            ['plain.txt', 2],
        ],
        depth: 1,
    },
    'zipcrypto.zip': {
        outcome: 'ok',
        password: true,
        withoutPassword: 'password',
        wrongPassword: 'wrong-password',
        folders: [],
        files: [
            ['secret.txt', 0],
            ['stored-secret.txt', 1],
        ],
        depth: 1,
    },
    // A second entry under another password: the run fails at it, after the first.
    'two-passwords.zip': { outcome: 'wrong-password', password: true },
    'aes-flipped.zip': { outcome: 'wrong-password', password: true },
    'declares-1k.zip': { outcome: 'size' },
    'short.zip': { outcome: 'short' },
    'bad-crc.zip': { outcome: 'crc' },
    'stored-bad-crc.zip': { outcome: 'crc' },
    'local-mismatch.zip': { outcome: 'local' },
    'local-overrun.zip': { outcome: 'overlap' },
    'overlap.zip': { outcome: 'overlap' },
    'ratio.zip': { outcome: 'ratio' },
    'methods.zip': { outcome: 'method' },
    'strong.zip': { outcome: 'encrypted-directory' },
    // Every entry deeper than 32 parts: nothing to extract.
    'deep.zip': { outcome: 'empty' },
    'extract-tree.zip': {
        outcome: 'ok',
        folders: [
            'Photos',
            'Ελληνικά',
            '日本',
            '日本/空',
            'notes',
            'dosdir',
            'later',
            'later/deep',
        ],
        files: [
            ['Photos/beach.txt', 1],
            ['Photos/sunset.txt', 2],
            ['Readme.txt', 3],
            ['README (2).TXT', 4],
            ['Ελληνικά/σημειώσεις.txt', 5],
            ['🙂.txt', 7],
            ['empty-file.txt', 8],
            ['stored.txt', 9],
            ['inner.zip', 10],
            ['notes (2)', 11],
            ['notes/today.txt', 12],
            ['trailing', 13],
            ['note_1.txt', 14],
            ['later/deep/file.txt', 16],
        ],
        depth: 3,
    },
    'extract-paths.zip': {
        outcome: 'ok',
        folders: [
            'dir',
            'dir/sub',
            'dot',
            'twice',
            ...Array.from({ length: 31 }, (_, i) =>
                Array.from({ length: i + 1 }, (_, d) => `q${d}`).join('/'),
            ),
        ],
        files: [
            ['dir/sub/back.txt', 9],
            ['dot/file.txt', 10],
            ['twice/slashes.txt', 11],
            ['_CON.txt', 12],
            ['_lpt1', 13],
            ['_com9.log', 14],
            ['_PRN', 15],
            ['bidi_gnp.exe', 16],
            ['iso_late.txt', 17],
            ['tab_here.txt', 18],
            ['spaced .txt', 19],
            ['.hidden', 20],
            ['é-nfd.txt', 21],
            ['é-nfd (2).txt', 22],
            [`${'x'.repeat(251)}.txt`, 23],
            [`${Array.from({ length: 31 }, (_, i) => `q${i}`).join('/')}/ok.txt`, 25],
            ['question_.txt', 26],
            [`${'x'.repeat(247)} (2).txt`, 27],
        ],
        left: [
            unsafe('../evil.txt'),
            unsafe('ok/../../escape.txt'),
            unsafe('..\\win-escape.txt'),
            unsafe('/etc/passwd'),
            unsafe('\\rooted.txt'),
            unsafe('C:\\Windows\\win.ini'),
            unsafe('d:relative.txt'),
            unsafe('\\\\server\\share\\unc.txt'),
            unsafe('//server/share/unc2.txt'),
            [`${Array.from({ length: 32 }, (_, i) => `p${i}`).join('/')}/deep.txt`, 'too-deep'],
        ],
        depth: 32,
    },
    'extract-links.zip': {
        outcome: 'ok',
        folders: ['link'],
        files: [
            ['link/evil.txt', 1],
            ['regular.txt', 7],
            ['run.sh', 8],
            ['setuid', 9],
        ],
        left: [
            ['link', 'link'],
            ['dirlink/', 'link'],
            ['fifo', 'special'],
            ['chardev', 'special'],
            ['blockdev', 'special'],
            ['socket', 'special'],
        ],
        depth: 2,
    },
    // Leading dots are kept (owner, 2026-11-29): Drive's names may start with one.
    'extract-dotfiles.zip': {
        outcome: 'ok',
        folders: ['.git', 'a'],
        files: [
            ['.gitignore', 0],
            ['.git/config', 1],
            ['..hidden', 2],
            ['...', 3],
            ['a/.env', 4],
        ],
        depth: 2,
    },
    // A Mac resource entry under another password, smaller, so an unlock over the whole list tries it first.
    'extract-mac-password.zip': {
        outcome: 'ok',
        password: true,
        withoutPassword: 'password',
        wrongPassword: 'wrong-password',
        folders: [],
        files: [['secret.txt', 1]],
        mac: 1,
        depth: 1,
    },
    'extract-late-crc.zip': { outcome: 'crc' },
    'extract-folders.zip': { outcome: 'too-many-folders' },
    'extract-entries.zip': { outcome: 'too-many-entries' },
    'extract-total.zip': { outcome: 'too-large' },
    'extract-roomy.zip': { outcome: 'ok-but-no-room' },
    // Past what is held whole: the big file streams (written when a test runs, never committed).
    'extract-stream.zip': {
        outcome: 'ok',
        folders: ['big'],
        files: [
            ['big/stream.bin', 0],
            ['small.txt', 1],
        ],
        depth: 2,
    },
    // No cap on one entry (it streams): 1 GiB of zeros is refused for its declared ratio.
    'zeros-1g.zip': { outcome: 'ratio' },
    'entries-100001.zip': { outcome: 'too-many-entries' },
    'zip64-5g.zip': { outcome: 'too-large' },
};

/* The table as extract.json holds it: each expected file with its size and SHA-256, from the bytes this script wrote. */
export function extractTable() {
    const fixtures: Record<string, unknown> = {};
    for (const [name, expected] of Object.entries(EXTRACTS)) {
        if (expected.outcome !== 'ok' || !('files' in expected)) {
            fixtures[name] = expected;
            continue;
        }
        const fixture = FIXTURES.find((item) => item.name === name);
        if (!fixture) throw new Error(`No fixture ${name}.`);
        recording = [];
        fixture.build();
        const data = recording;
        recording = null;
        fixtures[name] = {
            ...expected,
            left: expected.left ?? [],
            mac: expected.mac ?? 0,
            files: expected.files.map(([path, from]) => {
                const bytes = data[from];
                if (!bytes && bytes !== null) throw new Error(`${name}: no entry ${from}.`);
                if (bytes && !(bytes instanceof Uint8Array)) return { path, ...bytes };
                const own = bytes ?? new Uint8Array(0);
                return {
                    path,
                    size: own.length,
                    sha256: createHash('sha256').update(own).digest('hex'),
                };
            }),
        };
    }
    return {
        about: "What extracting each fixture in this folder makes (docs/file-tools-design.md, feature (d)), on the web (apps/web/src/lib/extract/fixtures.test.ts) and in the core (crates/hushos-core/src/tools/extract/tests.rs). `ok`: the folders and files made inside the new folder (paths joined by /), each file's size and SHA-256 from the bytes make.ts wrote, the entries left out with why (their paths as the summary shows them), the Mac resource files left out quietly, and the deepest path's parts. Any other outcome is the run's refusal: before anything is made (the caps, the paths, the password) or while inflating (the entry's damage). `ok-but-no-room` plans, and is refused by the room check alone. `password`: extracted with the table's password; `withoutPassword` and `wrongPassword`: what the run says without one and with another. Written by make.ts; never edit by hand.",
        password: PASSWORD,
        fixtures,
    };
}

export type Fixture = { name: string; large: boolean; build: () => Uint8Array };

export const FIXTURES: Fixture[] = [
    { name: 'basic.zip', large: false, build: basicFixture },
    { name: 'names.zip', large: false, build: namesFixture },
    { name: 'cp437.zip', large: false, build: cp437Fixture },
    { name: 'mac.zip', large: false, build: macFixture },
    { name: 'nested.zip', large: false, build: nestedFixture },
    { name: 'symlink.zip', large: false, build: symlinkFixture },
    { name: 'methods.zip', large: false, build: methodsFixture },
    { name: 'aes.zip', large: false, build: aesFixture },
    { name: 'aes-flipped.zip', large: false, build: aesFlippedFixture },
    { name: 'zipcrypto.zip', large: false, build: zipCryptoFixture },
    { name: 'bad-crc.zip', large: false, build: badCrcFixture },
    { name: 'declares-1k.zip', large: false, build: liesFixture },
    { name: 'overlap.zip', large: false, build: overlapFixture },
    { name: 'local-mismatch.zip', large: false, build: localMismatchFixture },
    { name: 'strong.zip', large: false, build: strongFixture },
    { name: 'differential.zip', large: false, build: differentialFixture },
    { name: 'duplicate.zip', large: false, build: duplicateFixture },
    { name: 'odd-extras.zip', large: false, build: oddExtrasFixture },
    { name: 'bom.zip', large: false, build: bomFixture },
    { name: 'local-flags.zip', large: false, build: localFlagsFixture },
    { name: 'stored-bad-crc.zip', large: false, build: storedBadCrcFixture },
    { name: 'deep.zip', large: false, build: deepFixture },
    { name: 'short.zip', large: false, build: shortFixture },
    { name: 'local-overrun.zip', large: false, build: localOverrunFixture },
    { name: 'ratio.zip', large: false, build: ratioFixture },
    { name: 'zipcrypto-empty.zip', large: false, build: zipCryptoEmptyFixture },
    { name: 'trailing.zip', large: false, build: trailingFixture },
    { name: 'truncated.zip', large: false, build: truncatedFixture },
    { name: 'utf8-flag.zip', large: false, build: utf8FlagFixture },
    { name: 'ambiguous.zip', large: false, build: ambiguousFixture },
    { name: 'ciphers.zip', large: false, build: ciphersFixture },
    { name: 'aes-tampered.zip', large: false, build: aesTamperedFixture },
    { name: 'sizes.zip', large: false, build: sizesFixture },
    { name: 'name-eocd.zip', large: false, build: nameEndRecordFixture },
    { name: 'signatures.zip', large: false, build: signaturesFixture },
    { name: 'two-passwords.zip', large: false, build: twoPasswordsFixture },
    { name: 'locked-ratio.zip', large: false, build: lockedRatioFixture },
    { name: 'aes-empty.zip', large: false, build: aesEmptyFixture },
    { name: 'unproven.zip', large: false, build: unprovenFixture },
    { name: 'unprovable-damaged.zip', large: false, build: unprovableDamagedFixture },
    { name: 'zipcrypto-empty-only.zip', large: false, build: zipCryptoEmptyOnlyFixture },
    { name: 'non-ascii-password.zip', large: false, build: nonAsciiPasswordFixture },
    { name: 'descriptors.zip', large: false, build: descriptorsFixture },
    { name: 'descriptor-overlap.zip', large: false, build: descriptorOverlapFixture },
    { name: 'descriptor-crc.zip', large: false, build: descriptorCrcFixture },
    { name: 'macosx-name.zip', large: false, build: macosxNameFixture },
    { name: 'locked-short.zip', large: false, build: lockedShortFixture },
    { name: 'extract-tree.zip', large: false, build: extractTreeFixture },
    { name: 'extract-paths.zip', large: false, build: extractPathsFixture },
    { name: 'extract-links.zip', large: false, build: extractLinksFixture },
    { name: 'extract-late-crc.zip', large: false, build: extractLateCrcFixture },
    { name: 'extract-dotfiles.zip', large: false, build: extractDotfilesFixture },
    { name: 'extract-mac-password.zip', large: false, build: extractMacPasswordFixture },
    { name: 'extract-folders.zip', large: false, build: extractFoldersFixture },
    { name: 'extract-entries.zip', large: true, build: extractEntriesFixture },
    { name: 'extract-total.zip', large: true, build: extractTotalFixture },
    { name: 'extract-roomy.zip', large: true, build: extractRoomyFixture },
    { name: 'extract-stream.zip', large: true, build: extractStreamFixture },
    { name: 'front-loaded.zip', large: true, build: frontLoadedFixture },
    { name: 'wide.zip', large: true, build: wideFixture },
    { name: 'folders-2m.zip', large: true, build: folders2MFixture },
    { name: 'compressible.zip', large: true, build: compressibleFixture },
    { name: 'zeros-1g.zip', large: true, build: zeros1GiB },
    { name: 'zip64-5g.zip', large: true, build: zip64FiveGiB },
    { name: 'entries-100001.zip', large: true, build: entries100001 },
    { name: 'entries-65535.zip', large: true, build: entries65535 },
    { name: 'directory-65m.zip', large: true, build: directory65MiB },
];

export const FIXTURE_DIR = import.meta.dirname;

/* Writes one fixture into `dir` (the large ones only where asked), returning its path. */
export function writeFixture(name: string, dir: string) {
    const fixture = FIXTURES.find((item) => item.name === name);
    if (!fixture) throw new Error(`No fixture ${name}.`);
    mkdirSync(dir, { recursive: true });
    const path = join(dir, name);
    writeFileSync(path, fixture.build());
    return path;
}

if (import.meta.main) {
    const large = process.argv.indexOf('--large');
    if (large >= 0) {
        const dir = process.argv[large + 1];
        if (!dir) throw new Error('Where to? --large <dir>');
        for (const fixture of FIXTURES.filter((item) => item.large))
            console.log(writeFixture(fixture.name, dir));
    } else {
        for (const fixture of FIXTURES.filter((item) => !item.large))
            console.log(writeFixture(fixture.name, FIXTURE_DIR));
        writeFileSync(
            join(FIXTURE_DIR, 'extract.json'),
            `${JSON.stringify(extractTable(), null, 4)}\n`,
        );
        console.log(join(FIXTURE_DIR, 'extract.json'));
    }
}
