// @vitest-environment node
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import table from '../../../../../e2e/fixtures/archives/compress.json';
import { extractFiles, openForExtraction } from '@/lib/extract/engine';
import { planPaths } from '@/lib/extract/plan';
import { measure, write, type FileRead } from './engine';
import { COMPRESS_LIMITS, compressPlan, CompressRefused, type CompressItem } from './format';

/*
 * Compress's two passes as the worker runs them, over files in memory: the stored zip of the shared
 * table byte for byte; a folder of mixed files round trip through our own extraction and through
 * Python's zipfile and `unzip -t`; what is stored and what deflated; files read again past what is
 * kept; and a file that comes out different the second time failing before the zip is whole.
 */

const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const MiB = 1024 * 1024;

/* The zip for `items` with each file's bytes (by item), every read counted by item. */
async function compose(
    items: CompressItem[],
    contents: (Uint8Array | null)[],
    { keepBytes = COMPRESS_LIMITS.keepBytes, pieceBytes = COMPRESS_LIMITS.pieceBytes } = {},
    second?: (Uint8Array | null)[],
) {
    const plan = compressPlan(items);
    const reads = new Map<number, number>();
    let pass = 1;
    const readOf =
        (index: number): FileRead =>
        async (offset, length) => {
            const item = plan.entries[index]!.item;
            reads.set(item, (reads.get(item) ?? 0) + 1);
            const bytes = (pass === 2 && second ? second : contents)[item]!;
            return bytes.slice(offset, offset + length);
        };
    const measuring = await measure(plan.entries, readOf, { keepBytes });
    pass = 2;
    const pieces: Uint8Array[] = [];
    let error: unknown = null;
    let length = 0;
    try {
        length = await write(
            plan.entries,
            measuring,
            readOf,
            async (piece) => {
                pieces.push(piece);
            },
            { pieceBytes },
        );
    } catch (caught) {
        error = caught;
    }
    const zip = new Uint8Array(pieces.reduce((sum, piece) => sum + piece.length, 0));
    let at = 0;
    for (const piece of pieces) {
        zip.set(piece, at);
        at += piece.length;
    }
    return { zip, pieces, reads, length, error, measuring };
}

/* What our own extraction makes of a zip: its folders, and each file's path and bytes. */
async function extracted(zip: Uint8Array) {
    const { archive, plan } = await openForExtraction({
        size: zip.length,
        read: async (offset, length) => zip.subarray(offset, offset + length),
    });
    expect(plan.left).toEqual([]);
    const paths = planPaths(plan);
    const files: [string, Uint8Array][] = [];
    await extractFiles(archive, plan, null, async (file, bytes) => {
        files.push([paths.files[file]!, bytes]);
    });
    return { folders: paths.folders, files };
}

/* Each central directory entry's name and method, read from the bytes. */
function methods(zip: Uint8Array) {
    const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
    const end = zip.length - 22;
    const count = view.getUint16(end + 10, true);
    let at = view.getUint32(end + 16, true);
    const out: [string, number][] = [];
    for (let i = 0; i < count; i++) {
        expect(view.getUint32(at, true)).toBe(0x02014b50);
        const name = view.getUint16(at + 28, true);
        const extra = view.getUint16(at + 30, true);
        out.push([
            new TextDecoder().decode(zip.subarray(at + 46, at + 46 + name)),
            view.getUint16(at + 10, true),
        ]);
        at += 46 + name + extra;
    }
    return out;
}

/* A standard unzip's word on the zip: Python's zipfile (each file's method and SHA-256) and `unzip -t`. */
function standardReaders(zip: Uint8Array) {
    const dir = mkdtempSync(join(tmpdir(), 'hushos-compress-'));
    try {
        const path = join(dir, 'made.zip');
        writeFileSync(path, zip);
        const script =
            'import hashlib,json,sys,zipfile\nz=zipfile.ZipFile(sys.argv[1])\nassert z.testzip() is None\nprint(json.dumps({i.filename:[i.compress_type,hashlib.sha256(z.read(i)).hexdigest()] for i in z.infolist()}))';
        const python = spawnSync('python3', ['-I', '-c', script, path], { encoding: 'utf8' });
        expect(python.status, python.stderr).toBe(0);
        const unzip = spawnSync('unzip', ['-t', path], { encoding: 'utf8' });
        // unzip is on every Mac and CI runner; where it isn't, Python's word stands alone.
        if (!unzip.error) expect(unzip.status, unzip.stdout + unzip.stderr).toBe(0);
        return JSON.parse(python.stdout) as Record<string, [number, string]>;
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
}

const item = (parent: number | null, name: string, size: number, folder = false): CompressItem => ({
    parent,
    name,
    folder,
    size,
    modifiedMillis: folder ? null : 1_717_236_000_000,
    offsetSeconds: 0,
});

/* make.ts's xorshift: bytes that look like nothing and don't deflate. */
function noise(seed: number, length: number) {
    let x = seed || 1;
    const out = new Uint8Array(length);
    for (let i = 0; i < length; i++) {
        x ^= x << 13;
        x ^= x >>> 17;
        x ^= x << 5;
        out[i] = x & 0xff;
    }
    return out;
}

it('writes a zip of stored entries byte for byte as the shared table has it', async () => {
    for (const each of table.zips) {
        const contents = each.contents.map((content) =>
            content === null ? null : new Uint8Array(Buffer.from(content, 'base64')),
        );
        const { zip, length, error } = await compose(each.items as CompressItem[], contents);
        expect(error).toBeNull();
        expect(length).toBe(each.length);
        expect(sha(zip)).toBe(each.sha256);
    }
});

describe('a folder of mixed files', async () => {
    const text = new TextEncoder().encode(
        'HUSHOS-CANARY-ZIP-5b1e9c the same line again and again\n'.repeat(4_000),
    );
    // A JPEG by its name, though its bytes would deflate well: stored all the same.
    const photo = new Uint8Array(50_000).fill(0x61);
    const random = noise(7, 70_000);
    const items = [
        item(null, 'Mixed', 0, true),
        item(0, 'notes.txt', text.length),
        item(0, 'photo.jpg', photo.length),
        item(0, 'empty', 0, true),
        item(0, 'Ünïcode ✓', 0, true),
        item(4, 'noise.txt', random.length),
        item(4, 'zero.md', 0),
    ];
    const contents = [null, text, photo, null, null, random, new Uint8Array(0)];
    const { zip, error, length } = await compose(items, contents);

    it('is exactly the length the upload was begun at, the text deflated', () => {
        expect(error).toBeNull();
        expect(zip.length).toBe(length);
        expect(zip.length).toBeLessThan(text.length + photo.length + random.length);
    });

    it('stores what is compressed already and what deflating made no smaller', () => {
        expect(methods(zip)).toEqual([
            ['Mixed/', 0],
            ['Mixed/notes.txt', 8],
            ['Mixed/photo.jpg', 0],
            ['Mixed/empty/', 0],
            ['Mixed/Ünïcode ✓/', 0],
            ['Mixed/Ünïcode ✓/noise.txt', 0],
            ['Mixed/Ünïcode ✓/zero.md', 0],
        ]);
    });

    it('round-trips byte for byte through our own extraction, empty folders included', async () => {
        const { folders, files } = await extracted(zip);
        expect(folders).toEqual(['Mixed', 'Mixed/empty', 'Mixed/Ünïcode ✓']);
        expect(files.map(([path, bytes]) => [path, sha(bytes)])).toEqual([
            ['Mixed/notes.txt', sha(text)],
            ['Mixed/photo.jpg', sha(photo)],
            ['Mixed/Ünïcode ✓/noise.txt', sha(random)],
            ['Mixed/Ünïcode ✓/zero.md', sha(new Uint8Array(0))],
        ]);
    });

    it('reads back byte for byte through a standard unzip', () => {
        const read = standardReaders(zip);
        expect(read['Mixed/notes.txt']).toEqual([8, sha(text)]);
        expect(read['Mixed/photo.jpg']).toEqual([0, sha(photo)]);
        expect(read['Mixed/Ünïcode ✓/noise.txt']).toEqual([0, sha(random)]);
        expect(read['Mixed/empty/']).toEqual([0, sha(new Uint8Array(0))]);
        expect(read['Mixed/Ünïcode ✓/zero.md']).toEqual([0, sha(new Uint8Array(0))]);
    });
});

it('reads a file again only past what may be kept, and the zip is the same either way', async () => {
    const a = new TextEncoder().encode('first file, deflated\n'.repeat(30_000));
    const b = new TextEncoder().encode('second file, deflated too\n'.repeat(30_000));
    const items = [item(null, 'a.txt', a.length), item(null, 'b.txt', b.length)];
    const readsOf = (reads: Map<number, number>) => [reads.get(0), reads.get(1)];
    const kept = await compose(items, [a, b]);
    const pieces = (size: number) => Math.ceil(size / COMPRESS_LIMITS.readBytes);
    // Everything kept: each file read once.
    expect(readsOf(kept.reads)).toEqual([pieces(a.length), pieces(b.length)]);
    // Room for the first only: the second is read twice.
    const tight = await compose(items, [a, b], { keepBytes: a.length });
    expect(readsOf(tight.reads)).toEqual([pieces(a.length), 2 * pieces(b.length)]);
    expect(sha(tight.zip)).toBe(sha(kept.zip));
    const { files } = await extracted(tight.zip);
    expect(files.map(([path, bytes]) => [path, sha(bytes)])).toEqual([
        ['a.txt', sha(a)],
        ['b.txt', sha(b)],
    ]);
});

it('hands the zip over in pieces of exactly the piece size but the last', async () => {
    const big = noise(3, 3 * MiB + 17);
    const { pieces, length, error } = await compose([item(null, 'big.mp4', big.length)], [big], {
        keepBytes: 0,
        pieceBytes: MiB,
    });
    expect(error).toBeNull();
    expect(pieces.slice(0, -1).every((piece) => piece.length === MiB)).toBe(true);
    expect(pieces.reduce((sum, piece) => sum + piece.length, 0)).toBe(length);
    expect(pieces.at(-1)!.length).toBe(length - (pieces.length - 1) * MiB);
});

describe('a file that comes out different the second time', () => {
    it('fails at its end for a changed byte, the zip never whole', async () => {
        const first = new TextEncoder().encode('the bytes measured\n'.repeat(5_000));
        const second = first.slice();
        second[40_000]! ^= 1;
        const { zip, length, error } = await compose(
            [item(null, 'a.txt', first.length)],
            [first],
            { keepBytes: 0 },
            [second],
        );
        expect(error).toBeInstanceOf(CompressRefused);
        expect((error as CompressRefused).code).toBe('changed');
        const most = compressPlan([item(null, 'a.txt', first.length)]).most;
        expect(zip.length).toBeLessThan(length || most);
    });

    it('fails for a stored file of the same size with one byte changed, by its CRC', async () => {
        // A JPEG, stored by its name: its size can't tell, only its CRC can.
        const first = new Uint8Array(40_000).fill(7);
        const second = first.slice();
        second[20_000] = 8;
        const items = [item(null, 'a.jpg', first.length)];
        const { zip, length, error } = await compose(
            items,
            [first],
            { keepBytes: 0, pieceBytes: 1024 },
            [second],
        );
        expect((error as CompressRefused).code).toBe('changed');
        expect(zip.length).toBeLessThan(length || compressPlan(items).most);
    });

    it('fails at the byte past what was measured, never handing more over', async () => {
        // Text that deflates well the first time, and noise of the same length the second; a stored file after it.
        const first = new TextEncoder().encode('x'.repeat(200_000));
        const second = noise(9, first.length);
        const after = noise(5, 100_000);
        const { pieces, error, measuring } = await compose(
            [item(null, 'a.txt', first.length), item(null, 'b.mp4', after.length)],
            [first, after],
            { keepBytes: 0, pieceBytes: 1024 },
            [second, after],
        );
        expect((error as CompressRefused).code).toBe('changed');
        const handed = pieces.reduce((sum, piece) => sum + piece.length, 0);
        // The header and at most what was measured of the data: never into the room of the file after it.
        expect(handed).toBeLessThanOrEqual(30 + 'a.txt'.length + 9 + measuring.measured[0]!.packed);
    });
});

it('stores a file that would deflate past the readers’ ratio, so our own extraction opens the zip', async () => {
    // 2 MiB of one byte deflates about 1000:1; extraction refuses more than 200:1 past 1 MiB.
    const zeros = new Uint8Array(2 * MiB);
    const text = new TextEncoder().encode(
        Array.from(
            { length: 60_000 },
            (_, i) => `line ${i}, deflating well but not past 200:1\n`,
        ).join(''),
    );
    const { zip, error } = await compose(
        [item(null, 'zeros.txt', zeros.length), item(null, 'text.txt', text.length)],
        [zeros, text],
    );
    expect(error).toBeNull();
    expect(methods(zip)).toEqual([
        ['zeros.txt', 0],
        ['text.txt', 8],
    ]);
    const { files } = await extracted(zip);
    expect(files.map(([path, bytes]) => [path, sha(bytes)])).toEqual([
        ['zeros.txt', sha(zeros)],
        ['text.txt', sha(text)],
    ]);
});

it('makes a zip of 10,000 entries, files and folders together, that our own extraction opens, and plans none past it', async () => {
    // 100 folders of 99 files each: 10,000 entries, every folder one of them.
    const items: CompressItem[] = [];
    for (let f = 0; f < 100; f++) {
        const folder = items.push(item(null, `d${f}`, 0, true)) - 1;
        for (let i = 0; i < 99; i++) items.push(item(folder, `${i}.txt`, 0));
    }
    const { zip, error } = await compose(
        items,
        items.map((each) => (each.folder ? null : new Uint8Array())),
    );
    expect(error).toBeNull();
    const { folders, files } = await extracted(zip);
    expect(folders.length + files.length).toBe(10_000);
    // One more file is an entry our extraction would refuse the whole zip for.
    expect(() => compressPlan([...items, item(0, 'one more.txt', 0)])).toThrow(
        new CompressRefused('too-many-items'),
    );
});
