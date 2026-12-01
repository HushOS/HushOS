// @vitest-environment node
import { deflateSync } from 'node:zlib';
import { PDFContext, PDFDict, PDFName, PDFRawStream } from '@cantoo/pdf-lib';
import { expect, test } from 'vitest';
import { boundedDecode, TooInflated } from './inflate';

/*
 * The bounded decoder takes what pdf-lib's own Flate decoder takes, so bounding inflation refuses no PDF
 * that read before: a stream without its checksum still decodes (some writers leave it off), one cut short
 * is refused, and one past the bound is refused before it is inflated whole.
 */

const context = PDFContext.create();
function stream(data: Uint8Array, filters: string[]) {
    const dict = PDFDict.withContext(context);
    dict.set(PDFName.of('Filter'), context.obj(filters.map((filter) => PDFName.of(filter))));
    return PDFRawStream.of(dict, data);
}

const text = new TextEncoder().encode('q 1 0 0 1 0 0 cm /Im1 Do Q\n'.repeat(4_000));

test('a stream without its checksum decodes as pdf-lib decodes it', () => {
    const whole = new Uint8Array(deflateSync(text));
    expect(boundedDecode(stream(whole, ['FlateDecode']), 1 << 20)).toEqual(text);
    const unchecked = whole.subarray(0, whole.length - 4);
    expect(boundedDecode(stream(unchecked, ['FlateDecode']), 1 << 20)).toEqual(text);
});

test('a stream cut short is refused, never handed on in part', () => {
    const whole = new Uint8Array(deflateSync(text));
    const cut = whole.subarray(0, whole.length >> 1);
    expect(() => boundedDecode(stream(cut, ['FlateDecode']), 1 << 20)).toThrow();
});

test('a stream past its bound is refused, through each of its filters', () => {
    const zeros = new Uint8Array(8 << 20);
    const twice = new Uint8Array(deflateSync(deflateSync(zeros)));
    expect(() => boundedDecode(stream(twice, ['FlateDecode', 'FlateDecode']), 4 << 20)).toThrow(
        TooInflated,
    );
    expect(boundedDecode(stream(twice, ['FlateDecode', 'FlateDecode']), 8 << 20)).toHaveLength(
        8 << 20,
    );
});

test('an empty filter array is no filter at all, as pdf-lib takes it', () => {
    expect(boundedDecode(stream(text, []), 1 << 20)).toEqual(text);
    // And still held to its bound.
    expect(() => boundedDecode(stream(text, []), 16)).toThrow(TooInflated);
});

test('a stream of its zlib header alone is refused, never read as empty content', () => {
    // pdf-lib's decoder fails on it; read as empty, a page's resources would be pruned to nothing.
    const header = new Uint8Array(deflateSync(text)).subarray(0, 2);
    expect(() => boundedDecode(stream(header, ['FlateDecode']), 1 << 20)).toThrow();
});

test('padding after the last block is not fed to the inflater', () => {
    // 8 MiB of padding after a complete stream: fed a KiB at a time, fflate would copy what it holds with
    // every piece, gigabytes in all, before the end of the data.
    const whole = new Uint8Array(deflateSync(text));
    const padded = new Uint8Array(whole.length + (8 << 20));
    padded.set(whole);
    const started = performance.now();
    expect(boundedDecode(stream(padded, ['FlateDecode']), 1 << 20)).toEqual(text);
    expect(performance.now() - started).toBeLessThan(1_000);
});
