import {
    centralHeader,
    COMPRESS_LIMITS,
    CompressRefused,
    crc32,
    endRecord,
    localHeader,
    RATIO,
    RATIO_FROM,
    zipLength,
    type CompressEntry,
    type Measured,
} from './format';

/*
 * Compress's work, as the tools worker runs it (compress.tool-worker.ts) and the tests run it: two
 * passes over the files, because the upload is begun at the zip's exact length and every sealed
 * chunk is bound to the file's chunk count, so the length must be known before the first byte goes.
 *
 * - `measure`: each file read once, a piece at a time, for its CRC-32 and, when deflated, its packed
 *   length (CompressionStream('deflate-raw'), the output counted and thrown away); stored after all
 *   when deflating didn't make it smaller. A file's bytes are kept for the second pass while they fit
 *   `keepBytes`; the rest is read again.
 * - `write`: the zip in order, each file read again (or taken from what was kept) and packed again
 *   in the same pieces, held at the byte to what `measure` found, its CRC checked at its end; then
 *   the directory. The zip goes to `emit` in pieces of exactly `pieceBytes` but the last, never a
 *   byte past its length, and nothing after a file that came out different.
 */

/* A file's bytes by range: the run's one source, each file at its offset in it. */
export type FileRead = (offset: number, length: number) => Promise<Uint8Array>;

type Pack = { crc: number; packed: number };

/*
 * One file packed: read `readBytes` at a time from offset 0, its CRC-32 over them, and what the zip
 * holds handed to `out`: the bytes as they are when stored, else raw deflate.
 */
async function pack(
    size: number,
    stored: boolean,
    read: FileRead,
    out: (bytes: Uint8Array) => void | Promise<void>,
    moved: () => void,
): Promise<Pack> {
    let crc = 0;
    let handed = 0;
    if (stored) {
        for (let offset = 0; offset < size;) {
            const piece = await read(offset, Math.min(COMPRESS_LIMITS.readBytes, size - offset));
            if (!piece.length) throw new CompressRefused('changed');
            offset += piece.length;
            crc = crc32(crc, piece);
            handed += piece.length;
            moved();
            await out(piece);
        }
        return { crc, packed: handed };
    }
    const stream = new CompressionStream('deflate-raw');
    const writer = stream.writable.getWriter();
    const reader = stream.readable.getReader();
    let failed: unknown = null;
    const draining = (async () => {
        for (;;) {
            const { done, value } = await reader.read();
            if (done) return;
            handed += value.length;
            await out(value);
        }
    })().catch((error: unknown) => {
        failed = error;
        // Cancelling the readable side errors the writable one, so a write waiting for room (nobody
        // reads any more) is let go of rather than left hanging.
        void reader.cancel(error).catch(() => {});
        throw error;
    });
    try {
        for (let offset = 0; offset < size;) {
            const piece = await read(offset, Math.min(COMPRESS_LIMITS.readBytes, size - offset));
            if (!piece.length) throw new CompressRefused('changed');
            offset += piece.length;
            crc = crc32(crc, piece);
            moved();
            if (failed) throw failed;
            await writer.write(piece as Uint8Array<ArrayBuffer>);
        }
        await writer.close();
    } catch (error) {
        await reader.cancel(error).catch(() => {});
        await writer.abort(error).catch(() => {});
        await draining.catch(() => {});
        throw failed ?? error;
    }
    await draining;
    return { crc, packed: handed };
}

export type Measuring = {
    measured: Measured[];
    /* Each kept file's pieces, by entry. */
    kept: Map<number, Uint8Array[]>;
};

/*
 * The first pass: every file measured, in order. `readOf` gives entry `index`'s reads; `progress`
 * hears files measured of all.
 */
export async function measure(
    entries: readonly CompressEntry[],
    readOf: (index: number) => FileRead,
    {
        keepBytes = COMPRESS_LIMITS.keepBytes,
        progress = () => {},
        moved = () => {},
    }: {
        keepBytes?: number;
        progress?: (done: number, of: number) => void;
        moved?: () => void;
    } = {},
): Promise<Measuring> {
    const measured: Measured[] = [];
    const kept = new Map<number, Uint8Array[]>();
    let keptBytes = 0;
    const files = entries.filter((entry) => !entry.folder).length;
    let done = 0;
    for (const [index, entry] of entries.entries()) {
        if (entry.folder) {
            measured.push({ crc: 0, stored: true, packed: 0 });
            continue;
        }
        const keep = keptBytes + entry.size <= keepBytes;
        const pieces: Uint8Array[] = [];
        const read = readOf(index);
        const { crc, packed } = await pack(
            entry.size,
            entry.stored,
            async (offset, length) => {
                const piece = await read(offset, length);
                if (keep) pieces.push(piece);
                return piece;
            },
            () => {},
            moved,
        );
        if (keep) {
            kept.set(index, pieces);
            keptBytes += entry.size;
        }
        measured.push(
            // Stored when deflating didn't make it smaller, and when it made it smaller than both readers
            // take (more than 200:1 once over 1 MiB), so HushOS opens what it wrote.
            entry.stored ||
                packed >= entry.size ||
                (entry.size > RATIO_FROM && entry.size > RATIO * packed)
                ? { crc, stored: true, packed: entry.size }
                : { crc, stored: false, packed },
        );
        progress(++done, files);
    }
    return { measured, kept };
}

/* The zip's length from what was measured: what the page works out too, and holds the pieces to. */
export const lengthOf = (entries: readonly CompressEntry[], measured: readonly Measured[]) =>
    zipLength(
        entries,
        measured.map((each) => each.packed),
    );

/* Collects bytes into pieces of exactly `pieceBytes`, handing each on as it fills; never past `length`. */
class Pieces {
    #current: Uint8Array;
    #at = 0;
    #written = 0;

    constructor(
        readonly length: number,
        readonly pieceBytes: number,
        readonly emit: (piece: Uint8Array) => Promise<void>,
    ) {
        this.#current = new Uint8Array(Math.min(pieceBytes, length));
    }

    get position() {
        return this.#written + this.#at;
    }

    async put(bytes: Uint8Array) {
        if (this.position + bytes.length > this.length) throw new CompressRefused('changed');
        let offset = 0;
        while (offset < bytes.length) {
            const take = Math.min(this.#current.length - this.#at, bytes.length - offset);
            this.#current.set(bytes.subarray(offset, offset + take), this.#at);
            this.#at += take;
            offset += take;
            if (this.#at === this.#current.length) {
                const full = this.#current;
                this.#written += full.length;
                this.#current = new Uint8Array(
                    Math.min(this.pieceBytes, this.length - this.#written),
                );
                this.#at = 0;
                await this.emit(full);
            }
        }
    }
}

/*
 * The second pass: the zip, every entry in order then the directory, to `emit` a piece at a time.
 * Each file not kept is read again through `readOf`; a file that packs to other bytes than
 * `measured` says fails, at the byte past what was measured or at its end for its CRC.
 */
export async function write(
    entries: readonly CompressEntry[],
    { measured, kept }: Measuring,
    readOf: (index: number) => FileRead,
    emit: (piece: Uint8Array) => Promise<void>,
    {
        pieceBytes = COMPRESS_LIMITS.pieceBytes,
        progress = () => {},
        moved = () => {},
    }: {
        pieceBytes?: number;
        progress?: (done: number, of: number) => void;
        moved?: () => void;
    } = {},
) {
    const length = lengthOf(entries, measured);
    const out = new Pieces(length, pieceBytes, emit);
    const offsets: number[] = [];
    for (const [index, entry] of entries.entries()) {
        const found = measured[index]!;
        offsets.push(out.position);
        await out.put(localHeader(entry, found));
        if (entry.folder) continue;
        const pieces = kept.get(index);
        kept.delete(index);
        let next = 0;
        const read: FileRead = pieces
            ? async () => {
                  const piece = pieces[next];
                  pieces[next++] = new Uint8Array(0);
                  if (!piece) throw new CompressRefused('changed');
                  return piece;
              }
            : readOf(index);
        let handed = 0;
        const { crc, packed } = await pack(
            entry.size,
            found.stored,
            read,
            async (bytes) => {
                handed += bytes.length;
                if (handed > found.packed) throw new CompressRefused('changed');
                await out.put(bytes);
            },
            moved,
        );
        if (crc !== found.crc || packed !== found.packed) throw new CompressRefused('changed');
        progress(index + 1, entries.length);
    }
    const start = out.position;
    for (const [index, entry] of entries.entries())
        await out.put(centralHeader(entry, measured[index]!, offsets[index]!));
    await out.put(endRecord(entries.length, out.position - start, start));
    if (out.position !== length) throw new CompressRefused('changed');
    return length;
}
