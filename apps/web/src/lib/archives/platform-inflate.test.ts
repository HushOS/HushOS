// @vitest-environment node
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { inflateRawSync } from 'node:zlib';
import { configure } from '@zip.js/zip.js/lib/zip-core-native.js';
import { afterEach, describe, expect, it } from 'vitest';
import { FIXTURE_DIR, writeZip } from '../../../../../e2e/fixtures/archives/make';
import { ZipArchive } from './zip-archive';

/*
 * Which decoder a zip's entries go through: the platform's where it is as strict as the core,
 * zip.js's own elsewhere, with one answer either way. The platform's stands in here (Node's own
 * differs by version); the browsers' is e2e/archives.spec.ts's.
 */

const real = globalThis.DecompressionStream;
function platform(Decoder: unknown) {
    globalThis.DecompressionStream = Decoder as typeof DecompressionStream;
    // zip.js keeps the one it found when it loaded.
    configure({ DecompressionStream: Decoder as typeof DecompressionStream });
}
afterEach(() => platform(real));

/*
 * A raw deflate decoder, strict about bytes after the end or not, counting the streams asked of it
 * and the longest piece written to one.
 */
function decoder(strict: boolean) {
    const made = { count: 0, longest: 0 };
    function Decoder(format: string) {
        if (format !== 'deflate-raw') throw new TypeError(`Unsupported format: ${format}`);
        made.count++;
        const parts: Uint8Array[] = [];
        return new TransformStream<Uint8Array, Uint8Array>({
            transform(chunk) {
                made.longest = Math.max(made.longest, chunk.length);
                parts.push(chunk.slice());
            },
            flush(out) {
                const packed = Buffer.concat(parts);
                const { buffer, engine } = inflateRawSync(packed, { info: true }) as unknown as {
                    buffer: Buffer;
                    engine: { bytesWritten: number };
                };
                if (strict && engine.bytesWritten < packed.length)
                    throw new TypeError('Junk found after end of compressed data.');
                if (buffer.length) out.enqueue(new Uint8Array(buffer));
            },
        });
    }
    return { Decoder, made };
}

const read = (name: string, path: string) =>
    readFrom(new Uint8Array(readFileSync(join(FIXTURE_DIR, name))), path);

async function readFrom(bytes: Uint8Array, path: string) {
    const archive = await ZipArchive.open({
        size: bytes.length,
        read: async (offset, length) => bytes.slice(offset, offset + length),
    });
    const entry = archive.entries.find((item) => item.path === path)!;
    return new TextDecoder().decode(await archive.preview(entry.index, 1 << 20));
}

describe('the decoder a zip’s entries go through', () => {
    it('is the platform’s where it refuses bytes after the end', async () => {
        const { Decoder, made } = decoder(true);
        platform(Decoder);
        await expect(read('basic.zip', 'docs/readme.txt')).resolves.toContain('Read me.');
        // One to ask it, one for the entry.
        expect(made.count).toBe(2);
        await expect(read('trailing.zip', 'trailing.txt')).rejects.toMatchObject({
            code: 'damaged',
        });
        // No platform decodes Deflate64: that one still opens, through zip.js's own.
        const before = made.count;
        await expect(read('basic.zip', 'deflate64.txt')).resolves.not.toBe('');
        expect(made.count).toBe(before);
    });

    it('is handed 16 KiB at a time, which bounds what one write can make', async () => {
        const { Decoder, made } = decoder(true);
        platform(Decoder);
        const text = Array.from({ length: 100_000 }, (_, i) => i).join(' ');
        const zip = writeZip([{ name: 'numbers.txt', data: Buffer.from(text), method: 8 }]);
        expect(zip.length).toBeGreaterThan(128 * 1024);
        await expect(readFrom(zip, 'numbers.txt')).resolves.toBe(text);
        expect(made.longest).toBe(16 * 1024);
    });

    it('is never one that takes bytes after the end, which the core refuses', async () => {
        const { Decoder, made } = decoder(false);
        platform(Decoder);
        await expect(read('trailing.zip', 'trailing.txt')).rejects.toMatchObject({
            code: 'damaged',
        });
        await expect(read('basic.zip', 'docs/readme.txt')).resolves.toContain('Read me.');
        expect(made.count).toBe(1);
    });

    it('is zip.js’s own where the platform has none for raw deflate', async () => {
        platform(function Gzip(format: string) {
            throw new TypeError(`Unsupported format: ${format}`);
        });
        await expect(read('basic.zip', 'docs/readme.txt')).resolves.toContain('Read me.');
        platform(undefined);
        await expect(read('basic.zip', 'docs/readme.txt')).resolves.toContain('Read me.');
    });
});
