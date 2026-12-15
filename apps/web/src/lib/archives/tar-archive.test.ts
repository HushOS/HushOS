// @vitest-environment node
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateRawSync, gzipSync, inflateRawSync } from 'node:zlib';
import { Gunzip } from 'fflate';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import table from '../../../../../e2e/fixtures/archives/tar/tar.json';
import {
    entry,
    pax,
    streamedTarFile,
    TAR_DIR,
    TAR_FIXTURES,
    writeTarFixture,
} from '../../../../../e2e/fixtures/archives/make-tar';
import { TarArchive, type GzipEngine } from './tar-archive';
import { TAR_LIMITS } from './tar-format';
import { crc32, type ZipError } from './zip-format';

/*
 * Every tar fixture as tar.json says, the table the Rust core is held to as well
 * (crates/hushos-core/src/tools/tar/tests.rs): the list, each file's bytes by SHA-256, links,
 * special files and entries HushOS can't open, or the refusal of the whole archive. A tar.gz is
 * held to it through each decoder on its own (fflate's) and through the order the worker tries them
 * (the platform's DecompressionStream, then fflate), so a fallback that stopped working, or a check
 * fflate leaves out, fails here.
 */

type Item = { path: string; kind: string; size: number | null; sha256?: string };
type Case = { list: Item[] | { refused: string }; hidden: number };
const cases = table.fixtures as unknown as Record<string, Case>;

const large = mkdtempSync(join(tmpdir(), 'hushos-tar-'));
afterAll(() => rmSync(large, { recursive: true, force: true }));

function pathOf(name: string) {
    const fixture = TAR_FIXTURES.find((item) => item.name === name)!;
    return fixture.large ? writeTarFixture(name, large) : join(TAR_DIR, name);
}

/* The bytes as a source, counting what is read. */
function sourceOf(bytes: Uint8Array) {
    const counted = { read: 0 };
    return {
        counted,
        source: {
            size: bytes.length,
            read: async (offset: number, length: number) => {
                counted.read += Math.min(length, bytes.length - offset);
                return bytes.subarray(offset, offset + length);
            },
        },
    };
}

const open = (bytes: Uint8Array, engines?: GzipEngine[]) =>
    TarArchive.open(sourceOf(bytes).source, engines);
const codeOf = (error: unknown) => (error as ZipError).code ?? String(error);
const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const KINDS = (archive: TarArchive) => archive.entries.map((entry) => [entry.path, entry.kind]);

const ENGINES: Record<string, GzipEngine[] | undefined> = {
    'as the worker tries them': undefined,
    'fflate alone': ['fflate'],
};

describe('every tar fixture, as tar.json says', () => {
    it('covers every committed fixture', () => {
        expect(Object.keys(cases).sort()).toEqual(
            TAR_FIXTURES.filter((item) => !item.large)
                .map((item) => item.name)
                .sort(),
        );
    });

    for (const [name, expected] of Object.entries(cases))
        for (const [how, engines] of Object.entries(ENGINES)) {
            if (!name.endsWith('.gz') && engines) continue;
            it(`${name}, ${how}`, async () => {
                const bytes = new Uint8Array(readFileSync(pathOf(name)));
                let archive: TarArchive;
                try {
                    archive = await open(bytes, engines);
                } catch (error) {
                    expect(Array.isArray(expected.list), `${name} was refused`).toBe(false);
                    expect(codeOf(error)).toBe((expected.list as { refused: string }).refused);
                    return;
                }
                expect(Array.isArray(expected.list), `${name} should be refused`).toBe(true);
                const list = expected.list as Item[];
                expect(KINDS(archive)).toEqual(list.map((item) => [item.path, item.kind]));
                expect(archive.hidden).toBe(expected.hidden);
                for (const [index, item] of list.entries()) {
                    const entry = archive.entries[index]!;
                    if (item.size !== null) expect(entry.size, item.path).toBe(item.size);
                    if (item.kind === 'link')
                        await expect(archive.preview(index, 1e9)).rejects.toMatchObject({
                            code: 'link',
                        });
                    if (item.kind === 'unsupported')
                        await expect(archive.download(index, () => {})).rejects.toMatchObject({
                            code: 'method',
                        });
                    if (item.kind !== 'file' || !item.sha256) continue;
                    // Read twice, as the viewer and a download read it: the same bytes.
                    const nested = archive.listed[index]!.nested;
                    if (!nested)
                        expect(sha256(await archive.preview(index, 1e9)), item.path).toBe(
                            item.sha256,
                        );
                    const pieces: Uint8Array[] = [];
                    await archive.download(index, (chunk) => void pieces.push(chunk));
                    expect(sha256(Buffer.concat(pieces)), item.path).toBe(item.sha256);
                }
                // An entry of a tar.gz has no range of its own: read by stream, never as stored.
                if (archive.engine)
                    expect(
                        archive.listed.every(
                            (item) => !item.stored && item.packed === bytes.length,
                        ),
                    ).toBe(true);
                else
                    expect(
                        archive.listed
                            .filter((item) => archive.entries[item.index]!.kind === 'file')
                            .every((item) => item.stored),
                    ).toBe(true);
                archive.close();
            });
        }
});

describe('a tar.gz of several gzip members', () => {
    it('lists completely, whatever the platform’s stream makes of the second member', async () => {
        const bytes = new Uint8Array(readFileSync(pathOf('multi.tar.gz')));
        const archive = await open(bytes);
        expect(archive.entries.map((entry) => entry.path)).toEqual(
            (cases['multi.tar.gz']!.list as Item[]).map((item) => item.path),
        );
    });

    it('lists completely through fflate when the platform’s stream stops after a member', async () => {
        // A DecompressionStream that ends quietly at the first member's end, as Chromium's once
        // did: what it brought out has no tar end block, so the listing is made again by fflate.
        const real = globalThis.DecompressionStream;
        class FirstMember extends TransformStream<Uint8Array, Uint8Array> {
            // gzip only: a runtime without the raw format, whose fallback must not need it.
            constructor(format: string) {
                if (format !== 'gzip') throw new TypeError(`Unsupported format: ${format}`);
                let done = false;
                const gunzip = new Gunzip();
                gunzip.onmember = () => (done = true);
                super({
                    transform(chunk, out) {
                        if (done) return;
                        gunzip.ondata = (data) => {
                            if (!done) out.enqueue(data);
                        };
                        gunzip.push(chunk);
                    },
                });
            }
        }
        globalThis.DecompressionStream = FirstMember as unknown as typeof DecompressionStream;
        try {
            const bytes = new Uint8Array(readFileSync(pathOf('multi.tar.gz')));
            const archive = await open(bytes, ['native', 'fflate']);
            expect(archive.entries.map((entry) => entry.path)).toEqual(
                (cases['multi.tar.gz']!.list as Item[]).map((item) => item.path),
            );
        } finally {
            globalThis.DecompressionStream = real;
        }
    });

    it('lists completely with no DecompressionStream at all, and still refuses padding', async () => {
        const real = globalThis.DecompressionStream;
        // A runtime without it: TarArchive picks fflate, and nothing of the fallback may need it.
        (globalThis as { DecompressionStream?: unknown }).DecompressionStream = undefined;
        try {
            for (const name of ['multi.tar.gz', 'basic.tar.gz', 'headers.tar.gz']) {
                const archive = await open(new Uint8Array(readFileSync(pathOf(name))));
                expect(
                    archive.entries.map((entry) => entry.path),
                    name,
                ).toEqual((cases[name]!.list as Item[]).map((item) => item.path));
            }
            const padded = new Uint8Array(readFileSync(pathOf('empty-member-padded.tar.gz')));
            await expect(open(padded)).rejects.toMatchObject({ code: 'damaged' });
            // A gzip header, then zeros: a non-final stored block of nothing whose length check
            // fails, which fflate's Gunzip calls a finished, empty member (found by the differential).
            const cut = new Uint8Array(35);
            cut.set([0x1f, 0x8b, 8]);
            await expect(open(cut)).rejects.toMatchObject({ code: 'damaged' });
        } finally {
            globalThis.DecompressionStream = real;
        }
    });

    it('refuses padding where the runtime’s raw inflater takes bytes after a stream', async () => {
        const real = globalThis.DecompressionStream;
        // Node 22's deflate-raw: whatever follows the stream's end is dropped, never refused.
        // Called with `new`, the stream it returns is what `new` gives.
        function Lenient(format: CompressionFormat) {
            if (format !== 'deflate-raw') return new real(format);
            const parts: Uint8Array[] = [];
            return new TransformStream<Uint8Array, Uint8Array>({
                transform: (chunk) => void parts.push(chunk),
                flush: (out) =>
                    out.enqueue(
                        new Uint8Array(inflateRawSync(Buffer.concat(parts), { finishFlush: 2 })),
                    ),
            });
        }
        globalThis.DecompressionStream = Lenient as unknown as typeof DecompressionStream;
        try {
            const padded = new Uint8Array(readFileSync(pathOf('empty-member-padded.tar.gz')));
            for (const engines of [undefined, ['fflate'] as GzipEngine[]])
                await expect(open(padded, engines)).rejects.toMatchObject({ code: 'damaged' });
            // An archive that ends where it should still opens through the fallback.
            const archive = await open(new Uint8Array(readFileSync(pathOf('multi.tar.gz'))), [
                'fflate',
            ]);
            expect(archive.entries.map((entry) => entry.path)).toEqual(
                (cases['multi.tar.gz']!.list as Item[]).map((item) => item.path),
            );
        } finally {
            globalThis.DecompressionStream = real;
        }
    });

    it('reads the last member through the browser’s raw inflater, as strict as the core’s', async () => {
        // The padded empty member, its first byte made a final stored block (0x29) whose length
        // and complement are the zeros after it: fflate takes it, zlib (and the core) refuse it.
        const bytes = new Uint8Array(readFileSync(pathOf('empty-member-padded.tar.gz')));
        bytes[bytes.length - 13] = 0x29;
        await expect(open(bytes, ['fflate'])).rejects.toMatchObject({ code: 'damaged' });
    });

    it('scans a last member’s long comment in windows, not a read a byte', async () => {
        // Two members, the second with a 200 KiB comment in its header (FCOMMENT).
        const tar = readFileSync(join(TAR_DIR, 'basic.tar'));
        const rest = tar.subarray(1024);
        const trailer = new Uint8Array(8);
        new DataView(trailer.buffer).setUint32(0, crc32(rest), true);
        new DataView(trailer.buffer).setUint32(4, rest.length, true);
        const bytes = new Uint8Array(
            Buffer.concat([
                gzipSync(tar.subarray(0, 1024)),
                Uint8Array.from([0x1f, 0x8b, 8, 0x10, 0, 0, 0, 0, 0, 3]),
                Buffer.alloc(200 * 1024, 0x61),
                Uint8Array.of(0),
                deflateRawSync(rest),
                trailer,
            ]),
        );
        const { source } = sourceOf(bytes);
        let reads = 0;
        const counted = {
            size: source.size,
            read: (at: number, n: number) => (reads++, source.read(at, n)),
        };
        const archive = await TarArchive.open(counted, ['fflate']);
        expect(archive.entries.map((entry) => entry.path)).toEqual(
            (cases['basic.tar']!.list as Item[]).map((item) => item.path),
        );
        expect(reads).toBeLessThan(100);
    });

    it('is held to each member’s CRC and size, which fflate itself never checks', async () => {
        for (const name of ['bad-crc.tar.gz', 'bad-size.tar.gz']) {
            const bytes = new Uint8Array(readFileSync(pathOf(name)));
            await expect(open(bytes, ['fflate']), name).rejects.toMatchObject({ code: 'damaged' });
        }
        // A bad CRC in the first of two members, which only the check at the member's end finds.
        const first = new Uint8Array(gzipSync(BLOCK_OF_TAR));
        first[first.length - 6]! ^= 1;
        const two = Buffer.concat([first, gzipSync(Buffer.alloc(1024))]);
        await expect(open(new Uint8Array(two), ['fflate'])).rejects.toMatchObject({
            code: 'damaged',
        });
        await expect(open(new Uint8Array(two))).rejects.toMatchObject({ code: 'damaged' });
    });

    it('refuses even one byte after the last member, which fflate drops quietly', async () => {
        const good = new Uint8Array(readFileSync(pathOf('headers.tar.gz')));
        await open(good, ['fflate']);
        for (const extra of [[0x1f], [0, 0, 0]]) {
            const bytes = new Uint8Array([...good, ...extra]);
            await expect(open(bytes, ['fflate'])).rejects.toMatchObject({ code: 'damaged' });
            await expect(open(bytes)).rejects.toMatchObject({ code: 'damaged' });
        }
    });
});

/* One file in a tar: a header block, its data, and the end. */
const BLOCK_OF_TAR = (() => {
    const tar = readFileSync(join(TAR_DIR, 'basic.tar'));
    return new Uint8Array(tar.subarray(0, 2048));
})();

describe('the platform’s decoder', () => {
    it('is charged each piece before it is fed, however soon its output comes', async () => {
        // A DecompressionStream that hands out a write's output before the write settles, as Bun's
        // does: what came out is held to 200 times what went in, never to what went in before.
        const real = globalThis.DecompressionStream;
        class Eager extends TransformStream<Uint8Array, Uint8Array> {
            constructor() {
                const gunzip = new Gunzip();
                super({
                    transform(chunk, out) {
                        gunzip.ondata = (data) => out.enqueue(data);
                        gunzip.push(chunk);
                    },
                    flush(out) {
                        gunzip.ondata = (data) => out.enqueue(data);
                        gunzip.push(new Uint8Array(0), true);
                    },
                });
            }
        }
        globalThis.DecompressionStream = Eager as unknown as typeof DecompressionStream;
        try {
            // About 90:1, and a first write's output is past a MiB.
            const bytes = new Uint8Array(readFileSync(pathOf('compressible.tar.gz')));
            const archive = await open(bytes, ['native']);
            expect(archive.entries.map((entry) => entry.path)).toEqual(['a.bin']);
        } finally {
            globalThis.DecompressionStream = real;
        }
    });

    it('reads the stream to its end before refusing the tar inside, so a bomb is called a bomb', async () => {
        // The platform's decoder hands back a little at a time: the tar's broken first header comes long
        // before 1 MiB has come out. The core meets them in that order too, and reads on.
        const bytes = new Uint8Array(readFileSync(pathOf('zeros-bad-header.tar.gz')));
        await expect(open(bytes, ['native'])).rejects.toMatchObject({ code: 'gzip-ratio' });
        // A tar refused with nothing wrong in its stream is still damaged, the stream read to its end.
        await expect(
            open(new Uint8Array(gzipSync(readFileSync(pathOf('checksum.tar')))), ['native']),
        ).rejects.toMatchObject({ code: 'damaged' });
    });
});

describe('bombs and caps', () => {
    afterEach(() => {
        TAR_LIMITS.recordBytes = 1024 * 1024;
        TAR_LIMITS.gzipBytes = 32 * 1024 ** 3;
    });

    it(
        'stops 40 GiB of zeros at the ratio, having read almost nothing',
        { timeout: 120_000 },
        async () => {
            const bytes = new Uint8Array(readFileSync(pathOf('bomb-40g.tar.gz')));
            for (const engines of [undefined, ['fflate'] as GzipEngine[]]) {
                const { source, counted } = sourceOf(bytes);
                await expect(TarArchive.open(source, engines)).rejects.toMatchObject({
                    code: 'gzip-ratio',
                });
                expect(counted.read).toBeLessThan(4 * 1024 * 1024);
            }
        },
    );

    it('refuses a pax record or long name past 1 MiB, and only for that', async () => {
        for (const name of ['pax-huge.tar.gz', 'longname-huge.tar.gz']) {
            const bytes = new Uint8Array(readFileSync(pathOf(name)));
            await expect(open(bytes), name).rejects.toMatchObject({ code: 'damaged' });
            // Allowed 4 MiB, the same archive lists: the cap is what refused it.
            TAR_LIMITS.recordBytes = 4 * 1024 * 1024;
            expect((await open(bytes)).entries.length, name).toBe(1);
            TAR_LIMITS.recordBytes = 1024 * 1024;
        }
    });

    it(
        'holds no more than 32 MiB of names and records in all, each record within its own cap',
        { timeout: 120_000 },
        async () => {
            // 1 MiB less a little of path a record: under the record cap each, past the total together.
            const path = (n: number) => `${n}/${'p'.repeat(1024 * 1024 - 64)}`;
            const many = (count: number) =>
                new Uint8Array(
                    Buffer.concat([
                        ...Array.from({ length: count }, (_, n) =>
                            Buffer.concat([pax([['path', path(n)]]), entry({ name: `f${n}` })]),
                        ),
                        Buffer.alloc(1024),
                    ]),
                );
            expect((await open(many(30))).entries.length).toBe(30);
            await expect(open(many(34))).rejects.toMatchObject({ code: 'directory-too-large' });
            // Records waiting for their entry count too: 34 in a row, then one entry.
            const pending = new Uint8Array(
                Buffer.concat([
                    ...Array.from({ length: 34 }, (_, n) => pax([[`key${n}`, path(n)]])),
                    entry({ name: 'last.txt' }),
                    Buffer.alloc(1024),
                ]),
            );
            await expect(open(pending)).rejects.toMatchObject({ code: 'directory-too-large' });
        },
    );

    it(
        'refuses a tar.gz that decompresses past the listing’s cap',
        { timeout: 120_000 },
        async () => {
            const bytes = new Uint8Array(readFileSync(pathOf('stream.tar.gz')));
            TAR_LIMITS.gzipBytes = 64 * 1024 * 1024;
            await expect(open(bytes)).rejects.toMatchObject({ code: 'directory-too-large' });
            await expect(open(bytes, ['fflate'])).rejects.toMatchObject({
                code: 'directory-too-large',
            });
        },
    );

    it('refuses compressed input that brings nothing out (a gzip name of 8 MiB)', async () => {
        // A valid gzip of nothing (an empty final block, a trailer of zeros) under an 8 MiB name:
        // without the rule it lists, empty; with it, the name is refused a MiB or so in, by each
        // decoder the worker tries.
        const bytes = Buffer.concat([
            Buffer.from([0x1f, 0x8b, 8, 0x08, 0, 0, 0, 0, 0, 3]),
            Buffer.from('n'.repeat(8 * 1024 * 1024)),
            Buffer.from([0, 0x03, 0x00]),
            Buffer.alloc(8),
        ]);
        for (const engines of [undefined, ['fflate'] as GzipEngine[]]) {
            const { source, counted } = sourceOf(new Uint8Array(bytes));
            await expect(TarArchive.open(source, engines)).rejects.toMatchObject({
                code: 'damaged',
            });
            expect(counted.read).toBeLessThan(4 * 1024 * 1024);
        }
        // The same with a short name lists: an empty archive.
        const short = Buffer.concat([
            Buffer.from([0x1f, 0x8b, 8, 0x08, 0, 0, 0, 0, 0, 3]),
            Buffer.from('n'.repeat(1000)),
            Buffer.from([0, 0x03, 0x00]),
            Buffer.alloc(8),
        ]);
        expect((await open(new Uint8Array(short), ['fflate'])).entries).toEqual([]);
    });
});

describe('a large entry', () => {
    for (const name of ['stream.tar', 'stream.tar.gz'])
        it(
            `${name}: downloads byte for byte a piece at a time, never whole`,
            { timeout: 300_000 },
            async () => {
                const bytes = new Uint8Array(readFileSync(pathOf(name)));
                const archive = await open(bytes);
                const index = archive.entries.findIndex((entry) => entry.path === 'big/stream.bin');
                const want = streamedTarFile();
                expect(archive.entries[index]!.size).toBe(want.size);
                // Too large for a preview's limit: refused before a byte is read.
                await expect(archive.preview(index, 64 * 1024 * 1024)).rejects.toMatchObject({
                    code: 'too-large',
                });
                const hash = createHash('sha256');
                let largest = 0;
                await archive.download(index, (chunk) => {
                    largest = Math.max(largest, chunk.length);
                    hash.update(chunk);
                });
                expect(hash.digest('hex')).toBe(want.sha256);
                expect(largest).toBeLessThanOrEqual(1024 * 1024);
                // A plain tar's entry is read by range where it lies; a tar.gz's has no range.
                if (archive.engine) await expect(archive.span(index)).rejects.toBeTruthy();
                else expect(await archive.span(index)).toEqual({ offset: 1024, size: want.size });
            },
        );

    it(
        'stops a read when asked, and the next read starts afresh',
        { timeout: 300_000 },
        async () => {
            const bytes = new Uint8Array(readFileSync(pathOf('stream.tar.gz')));
            const archive = await open(bytes);
            const index = archive.entries.findIndex((entry) => entry.path === 'big/stream.bin');
            const stop = new AbortController();
            let seen = 0;
            await expect(
                archive.download(
                    index,
                    (chunk) => {
                        seen += chunk.length;
                        if (seen > 8 * 1024 * 1024) stop.abort();
                    },
                    stop.signal,
                ),
            ).rejects.toBeTruthy();
            expect(seen).toBeLessThan(16 * 1024 * 1024);
            const small = archive.entries.findIndex((entry) => entry.path === 'small.txt');
            const text = new TextDecoder().decode(await archive.preview(small, 1e6));
            expect(text).toContain('Beside a file too large to hold.');
        },
    );
});

describe('reading a tar.gz’s files in order', () => {
    it('decompresses the archive once to list it and once for every file, not once a file', async () => {
        const bytes = new Uint8Array(readFileSync(pathOf('basic.tar.gz')));
        const { source, counted } = sourceOf(bytes);
        const archive = await TarArchive.open(source);
        const listed = counted.read;
        counted.read = 0;
        const files = archive.entries.filter((entry) => entry.kind === 'file');
        for (const entry of files) await archive.download(entry.index, () => {});
        expect(files.length).toBeGreaterThan(5);
        expect(counted.read).toBeLessThanOrEqual(listed);
        // Back to an earlier file: a new stream from the start, the right bytes.
        const first = files[0]!;
        const want = (table.fixtures['basic.tar.gz'].list as Item[])[first.index]!.sha256;
        expect(sha256(await archive.preview(first.index, 1e6))).toBe(want);
    });
});
