// @vitest-environment node
import { createHash } from 'node:crypto';
import { deflateRawSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { crc32, FIXTURES, streamedFile, writeZip } from '../../../../../e2e/fixtures/archives/make';
import { codeOf, extractFiles, openForExtraction } from './engine';
import { EXTRACT_LIMITS } from './plan';

/*
 * The worker's side of a file too large to hold: it streams in pieces of exactly the piece size but
 * the last, byte for byte, and an entry that ends short, runs past its declared size or fails its
 * CRC is refused with its code without ever handing over its declared bytes in full, so the page
 * never has what it would need to complete the upload. The core holds its twin to the same
 * (crates/hushos-core/src/tools/extract/tests.rs).
 */

const sourceOf = (bytes: Uint8Array) => ({
    size: bytes.length,
    read: async (offset: number, length: number) => bytes.subarray(offset, offset + length),
});

/* What extracting `zip` hands on, per file, piece by piece; or the code it stops with. */
async function extract(zip: Uint8Array, sizes?: { hold: number; piece: number }) {
    const { archive, plan } = await openForExtraction(sourceOf(zip));
    const pieces: { file: number; bytes: Uint8Array }[] = [];
    try {
        await extractFiles(
            archive,
            plan,
            null,
            async (file, bytes) => {
                pieces.push({ file, bytes: bytes.slice() });
            },
            () => {},
            sizes,
        );
        return { outcome: 'ok', plan, pieces };
    } catch (error) {
        return { outcome: codeOf(error) ?? String(error), plan, pieces };
    }
}

/* make.ts's xorshift, for bytes that look like nothing. */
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

describe('a file too large to hold', () => {
    it(
        'streams past the old 256 MiB cap in pieces of the upload’s chunk, byte for byte',
        { timeout: 120_000 },
        async () => {
            const fixture = FIXTURES.find((item) => item.name === 'extract-stream.zip')!;
            const expected = streamedFile();
            expect(expected.size).toBeGreaterThan(EXTRACT_LIMITS.holdBytes);
            const made = await extract(fixture.build());
            expect(made.outcome).toBe('ok');
            const big = made.plan.files.findIndex((file) => file.name === 'stream.bin');
            const pieces = made.pieces.filter((piece) => piece.file === big);
            const hash = createHash('sha256');
            for (const [i, piece] of pieces.entries()) {
                // Every piece is the upload's chunk but the last: never the file at once.
                if (i < pieces.length - 1)
                    expect(piece.bytes.length).toBe(EXTRACT_LIMITS.pieceBytes);
                hash.update(piece.bytes);
            }
            expect(pieces.reduce((total, piece) => total + piece.bytes.length, 0)).toBe(
                expected.size,
            );
            expect(hash.digest('hex')).toBe(expected.sha256);
            // The small file beside it is held whole, as before.
            expect(made.pieces.filter((piece) => piece.file !== big)).toHaveLength(1);
        },
    );

    it('that lies about its size or CRC is refused, never handed over whole', async () => {
        // Three pieces and a half of a thousand bytes each.
        const data = fixed(5, 3_500);
        const packed = new Uint8Array(deflateRawSync(data));
        const crc = crc32(data);
        const cases = [
            // Declaring fewer bytes than the stream holds: refused at the byte past them.
            { name: 'long.bin', size: 3_000, crc, outcome: 'size' },
            // Declaring more than it holds: the stream ends short.
            { name: 'short.bin', size: 3_501, crc, outcome: 'short' },
            // The right size, the wrong CRC: found at the end, after every byte came.
            { name: 'crc.bin', size: data.length, crc: (crc ^ 1) >>> 0, outcome: 'crc' },
            // As it is: whole.
            { name: 'true.bin', size: data.length, crc, outcome: 'ok' },
        ];
        for (const lie of cases) {
            const zip = writeZip([
                { name: lie.name, method: 8, packed, size: lie.size, crc: lie.crc },
            ]);
            const made = await extract(zip, { hold: 0, piece: 1_000 });
            expect(made.outcome, lie.name).toBe(lie.outcome);
            const handed = Buffer.concat(made.pieces.map((piece) => piece.bytes));
            if (lie.outcome === 'ok') {
                expect(Buffer.compare(handed, data)).toBe(0);
                expect(made.pieces.map((piece) => piece.bytes.length)).toEqual([
                    1_000, 1_000, 1_000, 500,
                ]);
                continue;
            }
            // Never the declared bytes in full, and nothing that isn't the entry's own, in order.
            expect(handed.length, lie.name).toBeLessThan(lie.size);
            expect(Buffer.compare(handed, data.subarray(0, handed.length)), lie.name).toBe(0);
        }
    });
});
