/*
 * A result's bytes handed to its upload as they are made, in order, rather than held whole: an
 * extracted file too large to hold (apps/web/src/lib/extract). The size is declared up front, as
 * an upload's begin needs it; the producer pushes pieces, and the upload engine (transfers.ts)
 * takes each when it has room, moves it into the crypto worker, and lets it go once the store has
 * the chunks it covers. Every piece carries its own `release`, called exactly once when the upload
 * no longer needs it (stored, or the upload ended), so whoever counts the bytes held (the tools'
 * budget) counts only what is held.
 *
 * Never more than the declared size, never fewer: a push past it is refused, and the last bytes
 * count only once the producer `end`s, saying they checked out. A feed is read once: an upload that
 * must start over after taking a piece can't, and fails.
 */

import { CHUNK_SIZE } from '@hushos/crypto/drive';

type Piece = { bytes: Uint8Array; release: () => void };
type Waiting = Piece & { taken: () => void; refused: (error: Error) => void };

export class UploadFeed {
    #queue: Waiting[] = [];
    /*
     * Taken by the upload and not yet let go of, each with its length and where it ends in the
     * file (its bytes moved to the crypto worker, so detached here).
     */
    #held: { release: () => void; length: number; end: number }[] = [];
    #pushed = 0;
    #taken = 0;
    #ended = false;
    #failure: Error | null = null;
    #closed = false;
    #wake: (() => void) | null = null;

    constructor(readonly size: number) {
        if (!Number.isSafeInteger(size) || size < 0)
            throw new RangeError(`A feed's size must be a whole number, not ${size}.`);
    }

    /* Whether the upload took any of it: a feed taken from can't be read again. */
    get started() {
        return this.#taken > 0;
    }

    /* Bytes the upload took and has not let go of, and bytes pushed and waiting for it. */
    get holding() {
        let bytes = 0;
        for (const piece of this.#held) bytes += piece.length;
        for (const piece of this.#queue) bytes += piece.bytes.byteLength;
        return bytes;
    }

    /*
     * The next piece, in order: settles once the upload took it. Refused (and `release`d) past the
     * declared size, or once the feed failed or closed.
     */
    push(bytes: Uint8Array, release: () => void): Promise<void> {
        if (this.#closed || this.#failure || this.#ended) {
            release();
            return Promise.reject(this.#failure ?? new Error('This upload was stopped.'));
        }
        if (this.#pushed + bytes.byteLength > this.size) {
            release();
            const error = new Error('More bytes came than this file declared.');
            this.fail(error);
            return Promise.reject(error);
        }
        const start = this.#pushed;
        this.#pushed += bytes.byteLength;
        const pieces = split(bytes, start, release);
        return new Promise<void>((taken, refused) => {
            pieces.forEach((piece, i) =>
                this.#queue.push({
                    ...piece,
                    // Taken once its last part is: the producer's next push waits for all of it.
                    taken: i === pieces.length - 1 ? taken : () => {},
                    refused,
                }),
            );
            this.#poke();
        });
    }

    /* Every byte is pushed and checked out: the upload may complete. Fewer than declared fails it. */
    end() {
        if (this.#closed || this.#failure || this.#ended) return;
        if (this.#pushed !== this.size) {
            this.fail(new Error('Fewer bytes came than this file declared.'));
            return;
        }
        this.#ended = true;
        this.#poke();
    }

    /* The producer failed: the upload fails with it, and nothing of it completes. */
    fail(error: Error) {
        if (this.#closed || this.#failure) return;
        this.#failure = error;
        for (const piece of this.#queue.splice(0)) {
            piece.release();
            piece.refused(error);
        }
        this.#poke();
    }

    /*
     * The upload's side: the next piece once one is pushed, or null once every byte was taken and
     * the producer ended. Throws once the feed failed or closed.
     */
    async take(): Promise<Uint8Array | null> {
        for (;;) {
            if (this.#failure) throw this.#failure;
            if (this.#closed) throw new Error('This upload was stopped.');
            const next = this.#queue.shift();
            if (next) {
                this.#taken += next.bytes.byteLength;
                this.#held.push({
                    release: next.release,
                    length: next.bytes.byteLength,
                    end: this.#taken,
                });
                next.taken();
                return next.bytes;
            }
            if (this.#ended && this.#taken === this.size) return null;
            await new Promise<void>((resolve) => (this.#wake = resolve));
        }
    }

    /* The store has every byte below `offset`: the pieces wholly below it are let go of. */
    trim(offset: number) {
        while (this.#held.length && this.#held[0]!.end <= offset) this.#held.shift()!.release();
    }

    /* The upload is over, however it ended: whatever is held or waiting is let go of, and pushes refused. */
    close() {
        if (this.#closed) return;
        this.#closed = true;
        for (const piece of this.#held.splice(0)) piece.release();
        const stopped = this.#failure ?? new Error('This upload was stopped.');
        for (const piece of this.#queue.splice(0)) {
            piece.release();
            piece.refused(stopped);
        }
        this.#poke();
    }

    #poke() {
        const wake = this.#wake;
        this.#wake = null;
        wake?.();
    }
}

/*
 * A piece longer than a chunk, cut at the file's chunk boundaries (views, no copy). The upload holds
 * a few chunks at a time and lets go of whole pieces only, so one longer than that window (the
 * whole of a 32 MiB file in one push) would fill it and never drain: no piece wholly stored, no
 * room to take the end. Its `release` runs once, when the last of its parts is let go of.
 */
function split(bytes: Uint8Array, start: number, release: () => void): Piece[] {
    if (bytes.byteLength <= CHUNK_SIZE) return [{ bytes, release }];
    const pieces: Uint8Array[] = [];
    for (let at = 0; at < bytes.byteLength;) {
        const next = Math.min(
            bytes.byteLength,
            (Math.floor((start + at) / CHUNK_SIZE) + 1) * CHUNK_SIZE - start,
        );
        pieces.push(bytes.subarray(at, next));
        at = next;
    }
    let left = pieces.length;
    const part = () => {
        left -= 1;
        if (left === 0) release();
    };
    return pieces.map((piece) => ({ bytes: piece, release: part }));
}
