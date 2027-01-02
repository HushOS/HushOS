import { CryptoError } from '../primitives/errors';
import {
    CHUNK_SIZE,
    CHUNK_TAG_BYTES,
    chunkCount,
    chunkRange,
    ciphertextSize,
    contentLength,
    thumbnailRange,
    validObjectSize,
} from './drive';

/*
 * Where a stored file's bytes are when it is stored in several pieces, each
 * with an address of its own: which bytes of which piece a chunk, a thumbnail
 * or a range of the plain file is.
 *
 * The twin of the core's stored_pieces.rs;
 * crates/hushos-core/fixtures/stored-pieces-cases.json holds both to one
 * answer. The server says how it cut the file, and a reader takes any cut that
 * is one: the pieces in order from the first byte to the last, nothing missing
 * or twice, and no chunk in two of them. How large a piece is and how many
 * there are is the server's own matter, and may be another the next time it is
 * asked. So a page keeps its place in the whole file, never in a piece.
 */

/* A piece as the server's answer has it: decimal numbers as text. Fields this doesn't know are passed over. */
export type StoredPiece = { from: string; bytes: string };
/* Bytes of one piece, counted from the piece's own beginning, both ends in. */
export type PieceRange = { piece: number; start: number; end: number };
/* The chunk a byte of the plain file is in, and what of it to use once it is opened: `skip` bytes over, then `take`. */
export type PlainPart = PieceRange & { index: number; skip: number; take: number };

export type StoredPieces = {
    /* Where a sealed chunk is, the last with the thumbnail behind it: always in one piece. */
    chunk(index: number): PieceRange;
    /* Where thumbnailRange's window is: in one piece as well, as the last chunk of several is longer. */
    thumbnail(): PieceRange;
    /* The first chunk of `length` bytes from `offset` in the plain file; what is left is asked for again. */
    plain(offset: number, length: number): PlainPart;
};

/* Why a file came without its list of hashes. A word this release doesn't know says no more than that none is here. */
export function hashesLeftOut(word: string): 'ask-alone' | 'none' {
    return word === 'ask-alone' ? word : 'none';
}

/* A decimal number written the one way it is written. */
function decimal(text: unknown) {
    const number = Number(text);
    if (!Number.isSafeInteger(number) || number < 0 || String(number) !== text) throw unreadable();
    return number;
}
const unreadable = () => new CryptoError('HushOS answered with something this app can’t read.');
const outside = () => new CryptoError("These bytes aren't in the file.");

const SEALED_CHUNK = CHUNK_SIZE + CHUNK_TAG_BYTES;
/* Each piece's first byte in the whole file, and the one after its last. Throws unless they run on, chunk by chunk. */
function laidOut(pieces: readonly StoredPiece[]) {
    const found: { from: number; end: number }[] = [];
    let end = 0;
    for (const piece of pieces) {
        const from = decimal(piece.from);
        const bytes = decimal(piece.bytes);
        if (from !== end || bytes === 0 || from % SEALED_CHUNK !== 0) throw unreadable();
        end = from + bytes;
        found.push({ from, end });
    }
    if (!found.length) throw unreadable();
    return found;
}

/*
 * Where these bytes of the whole file are, whatever its sizes are said to be: for a record that may not be the file's
 * (stored-file.ts). Cut off where the piece ends, and null behind the last one. What a right record asks for is never
 * in two.
 */
export function bytesAt(pieces: readonly StoredPiece[], start: number, end: number) {
    const found = laidOut(pieces);
    const piece = found.findIndex((each) => each.from <= start && start < each.end);
    const at = found[piece];
    return at && { piece, start: start - at.from, end: Math.min(end + 1, at.end) - 1 - at.from };
}

/* Throws unless the pieces are the whole of an object of so many bytes and chunks, in order, and no chunk is in two. */
export function wholeObject(chunks: number, objectBytes: number, pieces: readonly StoredPiece[]) {
    // Sizes a row gives may not go together either.
    if (!validObjectSize(objectBytes, chunks)) throw unreadable();
    const found = laidOut(pieces);
    const last = found.at(-1)!;
    // The thumbnail belongs to the last chunk: no piece begins behind that one.
    if (last.from / SEALED_CHUNK >= chunks || last.end !== objectBytes) throw unreadable();
    return found;
}
/* The same of a file by its sizes. */
export function storedPieces(
    file: { suite: number; plaintextSize: number; thumbnailBytes: number },
    pieces: readonly StoredPiece[],
): StoredPieces {
    const { suite, plaintextSize, thumbnailBytes } = file;
    const chunks = chunkCount(contentLength(suite, plaintextSize, thumbnailBytes));
    const objectBytes = ciphertextSize(suite, plaintextSize, thumbnailBytes);
    const found = wholeObject(chunks, objectBytes, pieces);

    const locate = (range: { start: number; end: number }) => {
        const piece = found.findIndex(({ from, end }) => from <= range.start && range.end < end);
        const at = found[piece];
        if (!at) throw outside();
        return { piece, start: range.start - at.from, end: range.end - at.from };
    };
    const chunk = (index: number) =>
        locate(chunkRange(suite, plaintextSize, thumbnailBytes, index));
    return {
        chunk,
        thumbnail: () => locate(thumbnailRange(suite, plaintextSize, thumbnailBytes)),
        plain(offset, length) {
            if (![offset, length].every(Number.isSafeInteger)) throw outside();
            if (offset < 0 || length < 1 || length > plaintextSize - offset) throw outside();
            const index = Math.floor(offset / CHUNK_SIZE);
            const skip = offset % CHUNK_SIZE;
            const take = Math.min(length, CHUNK_SIZE - skip);
            return { index, ...chunk(index), skip, take };
        },
    };
}

/* Where a file is: at one address, or in suite 4 in pieces with one each (AddressView, packages/drive/src/api.ts). */
export type FileAddress = { url: string } | { pieces: readonly (StoredPiece & { url: string })[] };
/* The address and the bytes there of a chunk, by its number, or of the thumbnail's window. */
export function placeOf(
    file: { suite: number; plaintextSize: number; thumbnailBytes: number },
    address: FileAddress,
    part: number | 'thumbnail',
) {
    if ('url' in address) {
        const { suite, plaintextSize, thumbnailBytes } = file;
        const range =
            part === 'thumbnail'
                ? thumbnailRange(suite, plaintextSize, thumbnailBytes)
                : chunkRange(suite, plaintextSize, thumbnailBytes, part);
        return { url: address.url, range };
    }
    const stored = storedPieces(file, address.pieces);
    const { piece, ...range } = part === 'thumbnail' ? stored.thumbnail() : stored.chunk(part);
    return { url: address.pieces[piece]!.url, range };
}
