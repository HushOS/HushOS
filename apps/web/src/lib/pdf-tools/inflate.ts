import {
    decodePDFRawStream,
    PDFArray,
    PDFDict,
    PDFName,
    PDFNull,
    PDFRawStream,
    type PDFObject,
} from '@cantoo/pdf-lib';
import { Unzlib } from 'fflate';

/*
 * Streams decoded with a bound (docs/file-tools-design.md, feature (c)). pdf-lib's own decoders have
 * none: its Flate decoder inflates a whole deflate block before it hands anything back, and one block
 * can hold gigabytes, so reading its output a piece at a time bounds nothing. Flate goes through
 * fflate here instead, fed a KiB at a time (one push makes at most about a MiB, as png.ts does), and
 * stops as soon as the output passes the bound; it takes and refuses what pdf-lib's decoder does. pdf-lib's other decoders make a few hundred bytes a
 * block and are read through in pieces. The core's twin is lopdf's own bounded decoding.
 */

/* A stream that would decode past what it was allowed. */
export class TooInflated extends Error {
    constructor() {
        super('A stream unpacks past its bound.');
        this.name = 'TooInflated';
    }
}

/* Compressed input fed to the inflater at a time, and output read from pdf-lib's decoders at a time. */
const FEED = 1024;
const PIECE = 64 * 1024;

function join(parts: Uint8Array[], length: number) {
    const out = new Uint8Array(length);
    let at = 0;
    for (const part of parts) {
        out.set(part, at);
        at += part.length;
    }
    return out;
}

/* fflate's inflater state, as far as telling whether the last deflate block has been read. */
type InflaterState = { s?: { f?: number; l?: unknown } };

/*
 * zlib data inflated as pdf-lib's Flate decoder takes it: refused unless its last deflate block is read
 * (pdf-lib's decoder fails on one cut short, and a page whose content can't be read is never pruned as if
 * it drew nothing), its checksum and anything after the last block not looked at. Fed a KiB at a time and
 * no further once the last block is read: fflate keeps what it hasn't consumed and copies it with every
 * new piece, so feeding it padding after the end would cost time squared in the padding.
 */
function inflate(input: Uint8Array, limit: number) {
    const parts: Uint8Array[] = [];
    let made = 0;
    const inflater = new Unzlib((chunk) => {
        made += chunk.length;
        if (made > limit) throw new TooInflated();
        if (chunk.length) parts.push(chunk);
    });
    // The last block read: its final bit seen, and no block left open.
    const state = (inflater as unknown as InflaterState).s;
    const ended = () => Boolean(state?.f) && !state?.l;
    for (let at = 0; at < input.length && !ended(); at += FEED)
        inflater.push(input.subarray(at, at + FEED), false);
    // A stream too short to start on (fflate waits for six bytes) or without its checksum: the last push
    // drops four bytes it takes for a checksum, so four of its own go there.
    if (!ended()) inflater.push(new Uint8Array(4), true);
    if (!ended()) throw new Error('A Flate stream ends before its last block.');
    return join(parts, made);
}

/* One filter of pdf-lib's other than Flate, read through in pieces. */
function decodeOne(
    source: PDFDict,
    input: Uint8Array,
    filter: PDFName,
    params: PDFObject | undefined,
    limit: number,
) {
    const dict = PDFDict.withContext(source.context);
    dict.set(PDFName.of('Filter'), filter);
    if (params instanceof PDFDict) dict.set(PDFName.of('DecodeParms'), params);
    const stream = decodePDFRawStream(PDFRawStream.of(dict, input));
    const parts: Uint8Array[] = [];
    let made = 0;
    for (;;) {
        const piece = stream.getBytes(PIECE);
        if (piece.length === 0) break;
        made += piece.length;
        if (made > limit) throw new TooInflated();
        parts.push(new Uint8Array(piece));
    }
    return join(parts, made);
}

/*
 * `stream`'s content decoded through each of its filters in turn, every step held to `limit` bytes:
 * TooInflated past it, any other error when a filter can't decode it.
 */
export function boundedDecode(stream: PDFRawStream, limit: number): Uint8Array {
    const { dict } = stream;
    const filter = dict.lookup(PDFName.of('Filter'));
    const params = dict.lookup(PDFName.of('DecodeParms'));
    const filters =
        filter instanceof PDFName
            ? [filter]
            : filter instanceof PDFArray
              ? filter.asArray().map((item) => dict.context.lookup(item))
              : [];
    if (
        filter !== undefined &&
        filter !== PDFNull &&
        !(filter instanceof PDFName) &&
        !(filter instanceof PDFArray)
    )
        throw new Error('A stream’s /Filter is neither a name nor an array.');
    let data = stream.contents;
    if (filters.length === 0 && data.length > limit) throw new TooInflated();
    filters.forEach((each, index) => {
        if (!(each instanceof PDFName)) throw new Error('A stream’s filter is not a name.');
        const param = params instanceof PDFArray ? dict.context.lookup(params.get(index)) : params;
        data =
            each === PDFName.of('FlateDecode')
                ? inflate(data, limit)
                : decodeOne(dict, data, each, param, limit);
    });
    return data;
}
